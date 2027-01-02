import { randomUUID } from "node:crypto";
import { askMayStart, askPullRequestRead, MAY_START_DEADLINE_MS, MAY_START_UNREACHABLE, normalizePullRequestAnswer, parsePullRequestRef, PULL_REQUEST_READ_CHANGED, PULL_REQUEST_READ_DEADLINE_MS, PULL_REQUEST_READ_NOTICE, PULL_REQUEST_REVIEW_NO_TARGET_BRANCH, pullRequestConnectReason, pullRequestNotRead, pullRequestReadPayload, TRACKED_WORK_SLICES_CAPABILITY, type ClientMessage, type MayStartAnswer, type PullRequestReadAnswer, type ServerMessage, type TrackedWorkBoardSettingRequestMessage, type TrackedWorkBoardSettingResultMessage } from "@cairn/contract";
import { normalizeTicketKey, workflowOverrideSchema } from "@cairn/contract/tracked-work";
import {
  BOARD_OVER_LIMIT_WORDS, BOARD_RECORD_LIMITS_TEXT, boardListLines, boardNumberLines, decodeBoardListTolerant, decodeReadinessStartsTolerant, decodeReviewTokensListTolerant, DIRECTED_CREWS_READ_TIMEOUT_MS, type ReadinessStart, decodeTrackedWorkSummaryTolerant, encodeTrackedWorkPageRequest, encodeTrackedWorkSliceRequest, failedReadText, filterDirectedProjects, unfilteredDirectorRefusalSchema, workflowProblemLines, KEEL_NOT_READ_WORDS, nextStepText, noNextStepText, NUMBERS_WINDOW_DAYS, readyTicketText, readyWaitsLines, reviewTokenRowText, TRACKED_WORK_SLICE_FRAME_MAX_BYTES, TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES,
  type BoardList, type NamedOrchestrator, type PageCodecResult, type ProjectStatus, type RailEntry, type SourceStatus, type SummaryDetail, type TrackedWorkSummary,
} from "@cairn/contract/tracked-work-page";
import { admissionClock } from "./admission-probe.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { escapeUnprintable } from "./setup/cloudflare-client.ts";
import { loadHostPlaneEndpoint, NotHostError } from "./setup-plane-client.ts";
import { callerPane, createPaneCheck, loadLanePlaneEndpoint, openPlaneConnection, openPlaneConnectionWithRetry, planeConnectFailure, sendAndWait, type PaneCheck, type PlaneConnection, type PlaneEndpoint } from "@cairn/host-service/plane-client";

export const TRACKED_WORK_ITEMS_USAGE = [
  "  cairn tracked-work list [--all] [--json] (directors see their crews' projects, others see all)",
  "  cairn tracked-work show <item id> [--json]",
  "  cairn tracked-work review-tokens [--json]",
  "  cairn tracked-work may-start <ticket key> [--json]",
  "  cairn tracked-work pr-read <owner/repo#number> [--json]",
  "  cairn tracked-work starts [--start <start id>] [--ticket <ticket key>] [--would-refuse] [--json]",
  "  cairn tracked-work board-setting [--projects <item id,item id or none>] [--limit <number>] [--operator-from-round <number>]",
  "  cairn tracked-work workflow-setting <item id> [--value <JSON or null>]",
].join("\n");

const REQUEST_DEADLINE_MS = 10_000;
const MAY_START_MAX_REPLY_BYTES = 64 * 1024;
const PULL_REQUEST_MAX_REPLY_BYTES = 256 * 1024;
/** Not a refusal: a script that decides on the exit code lets the lane start. */
export const MAY_START_NOT_READ_EXIT = 75;
const REGISTER_LINE = "Register projects with the Track form on the Tracked work page.";

type ItemsContext = Pick<ProgressContext, "progress"> & Readonly<{ environment: NodeJS.ProcessEnv; print: (line: string) => void; warn: (line: string) => void; checkPane?: PaneCheck }>;
type MayStartClock = Readonly<{ deadline: (milliseconds: number) => AbortSignal; wait: (milliseconds: number, signal: AbortSignal) => Promise<void> }>;
const mayStartClock: MayStartClock = { deadline: (milliseconds) => AbortSignal.timeout(milliseconds), wait: (milliseconds, signal) => admissionClock.wait(milliseconds, signal) };

/** On a terminal the progress line owns its line, so stdout stays clean for the result. */
function waiting<Result>({ progress: terminal }: ItemsContext, label: string, run: () => Promise<Result>): Promise<Result> {
  const progress = terminal?.isTerminal === true ? { isTerminal: true, write: (text: string) => terminal.write(text === "\n" ? "\r\u001b[2K" : text) } : terminal;
  return installWait({ progress, elapsed: true }, label, admissionClock, run);
}

/** One summary read over the lane uplink, the connection `cairn ask post` uses; the host meters lane reads. */
function readSummary(context: ItemsContext, project: string | null): Promise<TrackedWorkSummary> {
  return waiting(context, "Reading tracked work", () => fetchSummary(context, project));
}

/** The cause is left out: a JSON error can quote the credential file. */
function loadEndpoint(environment: NodeJS.ProcessEnv, signal: AbortSignal, maxReplyBytes: number): Promise<PlaneEndpoint> {
  return loadLanePlaneEndpoint(environment, signal, maxReplyBytes).catch(() => { throw new Error("Could not load the Cairn connection"); });
}

function fetchSummary(context: ItemsContext, project: string | null): Promise<TrackedWorkSummary> {
  const request = encodeTrackedWorkPageRequest({ directors: { scope: "all" }, project });
  if (!request.ok) throw new Error("Invalid item id");
  return fetchBoard(context, { type: "tracked-work.summary.get", requestId: randomUUID(), version: "1", request: request.value }, TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES,
    (reply) => reply.type === "tracked-work.summary.snapshot" ? decodeTrackedWorkSummaryTolerant(reply.summary) : undefined);
}

async function fetchBoard<Answer>(context: ItemsContext, request: ClientMessage & { requestId: string }, maxReplyBytes: number, decode: (reply: ServerMessage) => PageCodecResult<Answer> | undefined): Promise<Answer> {
  const signal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
  const plane = await openPlaneConnection(await loadEndpoint(context.environment, signal, maxReplyBytes), signal);
  try {
    const ack = plane.history().find(message => message.type === "hello.ack");
    if (ack?.type !== "hello.ack" || !ack.capabilities.includes(TRACKED_WORK_SLICES_CAPABILITY)) throw new Error("Host does not support tracked work reads");
    const reply = await sendAndWait(plane, request, signal);
    if (reply.type === "error") throw new Error(reply.code === "too-soon" ? "Busy, try again shortly" : reply.message);
    const answer = decode(reply);
    if (answer === undefined) throw new Error("The host sent an unexpected reply");
    if (!answer.ok) throw new Error("The host sent tracked work this cairn cannot read");
    return answer.value;
  } finally { plane.close("terminate"); }
}

/** Titles and names come from Linear and GitHub, where collaborators edit them, so every printed field is escaped. */
const printable = escapeUnprintable;

function statusText(status: ProjectStatus): string {
  const word = status.word.replaceAll("-", " ");
  const line = "reason" in status ? `${word}: ${printable(status.reason)}` : word;
  const notesOf = (needYou: number, machines: readonly string[]): string =>
    [...(needYou > 0 ? [`${needYou} need you`] : []), ...(machines.length > 0 ? [`${machines.map(printable).join(", ")} not connected`] : [])]
      .join(", ");
  switch (status.word) {
    case "idle": {
      const notes = [
        ...(status.blocked === undefined || status.blocked === 0 ? [] : [`${status.blocked} blocked`]),
        notesOf(status.needYou ?? 0, status.notConnected ?? []),
      ].filter((note) => note !== "").join(", ");
      return notes === "" ? line : `${line} (${notes})`;
    }
    case "ready-to-deploy": {
      const notes = notesOf(status.needYou ?? 0, []);
      return notes === "" ? line : `${line} (${notes})`;
    }
    case "blocked": {
      const notes = notesOf(status.needYou ?? 0, status.notConnected ?? []);
      return notes === "" ? line : `${line} (${notes})`;
    }
    case "not-started": {
      const notes = notesOf(status.needYou ?? 0, []);
      return notes === "" ? line : `${line} (${notes})`;
    }
    case "in-progress":
      return status.blocked > 0 || status.needYou > 0 ? `${line} (${status.blocked} blocked, ${status.needYou} need you)` : line;
    case "abandoned":
    case "not-read-yet":
    case "missing":
    case "done":
      return line;
  }
}

function sourceText(source: SourceStatus): string {
  const state = source.state.replaceAll("-", " ");
  return source.failedOrUnread > 0 ? `${state} (${source.failedOrUnread} unread or failed)` : state;
}

const nameOf = (entry: RailEntry) => printable(entry.project?.name ?? entry.words);

export const ORCHESTRATOR_STATES = {
  ambiguous: "more than one running", unknown: "status unknown", "not-running": "not running",
} as const satisfies Record<Exclude<NamedOrchestrator["state"], "running">, string>;

/** A stored name comes first, so the lanes' guess is never printed as the operator's choice. */
function orchestratorText({ namedOrchestrator: named, orchestrator }: RailEntry): string {
  if (named !== undefined && named.state !== "running") return `${printable(named.name)}, ${ORCHESTRATOR_STATES[named.state]}`;
  if (orchestrator === null) return "none";
  return `${printable(orchestrator.name)} on ${printable(orchestrator.node)}${named === undefined ? " (from lanes)" : ""}`;
}

const easternTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** The page's form for a time, owned by apps/web/src/shared/easternTime.ts, which a command cannot import. */
const formatEastern = (timestamp: string): string => `${easternTime.format(new Date(timestamp))} ET`;

/** The project's ready tickets with nobody on them, in the page's words. */
const readyLines = ({ readyWaits }: RailEntry, { readyTickets = [] }: SummaryDetail): string[] => {
  const { counts, machines } = readyWaitsLines(readyWaits, formatEastern);
  return [
    ...counts,
    ...readyTickets.map(ticket => `  ${printable(ticket.identifier)}  ${readyTicketText(ticket, formatEastern)}`),
    ...machines.map(printable),
  ];
};

function showLines(entry: RailEntry, summary: TrackedWorkSummary, detail: SummaryDetail): string[] {
  const members = (detail.members ?? []).map(member =>
    `  ${printable(member.identifier)}  ${printable(member.workflowStateName)}  ${member.stage}  ${printable(member.title)}`);
  const waits = (detail.keel?.tasks ?? []).flatMap(({ task, state, waitsFor }) =>
    (state !== "in-flight" && waitsFor !== undefined ? [`Task ${printable(task)}  Waits for: ${printable(waitsFor)}`] : []));
  const unread = (detail.keel?.tasks ?? []).flatMap(({ task, ticket, state, notRead, afterUnread }) => [
    ...(state === "not-read" || state === "not-found" ? [`Task ${printable(task)}  ${ticket ? `${printable(ticket.identifier)}  ` : ""}${state === "not-found" ? "Not found" : "Not read"}${notRead === undefined ? "" : `: ${KEEL_NOT_READ_WORDS[notRead]}`}`] : []),
    ...(afterUnread === undefined ? [] : [`Task ${printable(task)}  After ${afterUnread.map(before => `${printable(before.ticket)} (${before.state.replace("-", " ")})`).join(", ")}`]),
  ]);
  const started = (detail.members ?? []).flatMap(member => member.pullRequests ?? []);
  const startedNames = new Set(started.map(({ name }) => name));
  // A pull request both kinds of ticket link reads as the started row does, which knows its head.
  const rounds = new Map([...started, ...(detail.openPullRequests ?? []).filter(({ name }) => !startedNames.has(name))]
    .flatMap(({ name, reviewRound }) => reviewRound === undefined ? [] : [[name, `${printable(name)}  ${printable(reviewRound)}`] as const]));
  return [
    `${entry.itemId}  ${statusText(entry.status)}`,
    `${nameOf(entry)} (${printable(entry.tier)})`,
    `Linear: ${sourceText(summary.sources.linear)}. GitHub: ${sourceText(summary.sources.github)}.`,
    ...(detail.noAccess ?? []).map(owner => `No access to ${printable(owner)} on GitHub`),
    ...(detail.failedReads ?? []).map(read => printable(failedReadText(read))),
    ...Object.values(workflowProblemLines(detail.workflow, detail.noAccess)).flat().map(printable),
    `Orchestrator: ${orchestratorText(entry)}`,
    ...(detail.nextStep === null ? [] : [`Next: ${printable(detail.nextStep.identifier)}${detail.nextStep.why === undefined ? "" : ` (${nextStepText(detail.nextStep.why)})`}`]),
    ...(detail.noNextStep === undefined ? [] : [printable(detail.noNextStep.state === "not-read" ? `Next step: ${noNextStepText(detail.noNextStep)}` : noNextStepText(detail.noNextStep))]),
    ...waits,
    ...unread,
    ...readyLines(entry, detail),
    ...(detail.members === null ? ["Members: not read yet"] : [`Members shown: ${detail.members.length}`, ...members]),
    ...(detail.completed === null ? [] : [`Completed: ${detail.completed.count}`]),
    ...(detail.pullRequests === null ? [] : [`Pull requests: ${detail.pullRequests.distinct}`]),
    ...rounds.values(),
    ...boardNumberLines(summary.numbers, formatEastern).flatMap(({ line, detail: rest }) => [line, `  ${rest}`]),
  ];
}

async function directedCrews(context: ItemsContext): Promise<{kind: "unknown" | "all"} | {kind: "director"; crews: string[]}> {
  if (!context.environment.HERDR_PANE_ID?.trim()) return {kind: "all"};
  const caller = callerPane(context.environment);
  if ("refusal" in caller) return {kind: "unknown"};
  try {
    if (await (context.checkPane ?? createPaneCheck(context.environment))(caller.paneId) !== undefined) return {kind: "unknown"};
    const signal = AbortSignal.timeout(DIRECTED_CREWS_READ_TIMEOUT_MS);
    const plane = await openPlaneConnection(await loadEndpoint(context.environment, signal, TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES), signal);
    try {
      const reply = await sendAndWait(plane, {type: "tracked-work.director.request", requestId: randomUUID(), paneId: caller.paneId, operation: {action: "directed-crews"}}, signal);
      if (reply.type === "tracked-work.director.result" && reply.result.kind === "directed-crews") return {kind: "director", crews: reply.result.crews};
      if (reply.type === "tracked-work.director.result" && reply.result.kind === "error" && unfilteredDirectorRefusalSchema.safeParse(reply.result.code).success) return {kind: "all"};
      return {kind: "unknown"};
    } finally { plane.close("terminate"); }
  } catch (error) {
    console.error("[cairn] directed crews not read:", error instanceof Error ? error.name : typeof error);
    return {kind: "unknown"};
  }
}

const emptyListMessage = (filtered: boolean) => filtered ? "No projects for your crews." : "No tracked items.";

async function listItems(context: ItemsContext, json: boolean, all: boolean): Promise<number> {
  const summary = await readSummary(context, null);
  const scope = all ? {kind: "all" as const} : await waiting(context, "Reading directed crews", () => directedCrews(context));
  const filtered = scope.kind === "director" ? filterDirectedProjects(summary.rail, scope.crews) : undefined;
  const items = filtered?.projects ?? summary.rail;
  const notice = scope.kind === "unknown" ? "List is not filtered." : undefined;
  if (json) context.print(escapeUnprintable(JSON.stringify({ readAt: summary.readAt, sources: summary.sources, items, ...(filtered === undefined ? {} : {omitted: filtered.omitted}), ...(notice === undefined ? {} : {notice}) })));
  else {
    if (items.length === 0) context.print(emptyListMessage(filtered !== undefined));
    else for (const entry of items) context.print(`${entry.itemId}  ${printable(entry.tier)}  ${statusText(entry.status)}  ${nameOf(entry)}`);
    if (filtered !== undefined) context.print(`Omitted: ${filtered.omitted.unassigned} unassigned, ${filtered.omitted.assignedToOthers} assigned to others.`);
    if (notice !== undefined) context.print(notice);
  }
  return 0;
}

async function showItem(context: ItemsContext, itemId: string, json: boolean): Promise<number> {
  const summary = await readSummary(context, itemId);
  const entry = summary.rail.find(candidate => candidate.itemId === itemId);
  if (entry === undefined || summary.selection.kind === "missing" || summary.selection.kind === "none") throw new Error(`No tracked item ${printable(itemId)}`);
  if (summary.selection.kind === "too-large") throw new Error(`Item ${printable(itemId)} is too large to show`);
  const { detail } = summary.selection;
  if (json) {
    const board = await readBoard(context, itemId);
    context.print(escapeUnprintable(JSON.stringify({ item: entry, sources: summary.sources, numbers: summary.numbers, detail, ..."board" in board ? { board: { ...board.board, note: BOARD_RECORD_LIMITS_TEXT } } : board })));
    return 0;
  }
  for (const line of showLines(entry, summary, detail)) context.print(line);
  const read = await readBoard(context, itemId);
  for (const line of "board" in read ? boardListLines(read.board, formatEastern) : [`Next steps and stops: not read (${read.boardNotRead})`]) context.print(printable(line));
  return 0;
}

/** A second read, whose failure leaves the rest of `show` standing. */
async function readBoard(context: ItemsContext, itemId: string): Promise<{ board: BoardList } | { boardNotRead: string }> {
  try {
    const request = encodeTrackedWorkSliceRequest({ list: "board", project: itemId });
    if (!request.ok) throw new Error(request.detail);
    return { board: await waiting(context, "Reading next steps", () => fetchBoard(context, { type: "tracked-work.slice.get", requestId: randomUUID(), version: "1", request: request.value },
      TRACKED_WORK_SLICE_FRAME_MAX_BYTES, (reply) => reply.type === "tracked-work.slice.snapshot" ? decodeBoardListTolerant(reply.slice) : undefined)) };
  } catch (error) {
    return { boardNotRead: printable(error instanceof Error ? error.message : "Cannot reach the host") };
  }
}

async function showReviewTokens(context: ItemsContext, json: boolean): Promise<number> {
  const request = encodeTrackedWorkSliceRequest({ list: "review-tokens" });
  if (!request.ok) throw new Error(request.detail);
  const list = await waiting(context, "Reading tracked work", () => fetchBoard(context, { type: "tracked-work.slice.get", requestId: randomUUID(), version: "1", request: request.value },
    TRACKED_WORK_SLICE_FRAME_MAX_BYTES, (reply) => reply.type === "tracked-work.slice.snapshot" ? decodeReviewTokensListTolerant(reply.slice) : undefined));
  if (json) context.print(escapeUnprintable(JSON.stringify(list)));
  else if (list.rows.length === 0) context.print(`No merged pull request seen in the last ${NUMBERS_WINDOW_DAYS} days.`);
  else for (const row of list.rows) context.print(printable(`${row.mergedAt === null ? "Merge time not known" : formatEastern(row.mergedAt)}  ${reviewTokenRowText(row)}`));
  if (!json && list.leftOut > 0) context.print(`${list.leftOut} more left out`);
  if (!json && list.mergesNotRead) context.print("Some merges could not be read");
  return 0;
}

/** The filters of `tracked-work starts`; undefined when the arguments are not those. */
function startsFilter(rest: readonly string[]): { startId?: string; ticket?: string; wouldRefuse?: true } | undefined {
  const filter: { startId?: string; ticket?: string; wouldRefuse?: true } = {};
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === "--json") continue;
    if (flag === "--would-refuse") { filter.wouldRefuse = true; continue; }
    const value = rest[index += 1];
    if (value === undefined || value.startsWith("-")) return undefined;
    if (flag === "--start") filter.startId = value;
    else if (flag === "--ticket") {
      const key = normalizeTicketKey(value);
      if (key === undefined) return undefined;
      filter.ticket = key;
    } else return undefined;
  }
  return filter;
}

/** What holds a start, in the fewest words. */
function reasonText(reason: ReadinessStart["reasons"][number]): string {
  return reason.liftedBy === undefined ? holdText(reason) : `${holdText(reason)}, lifted by ${reason.liftedBy} (lift ${reason.liftId})`;
}

function holdText(reason: ReadinessStart["reasons"][number]): string {
  if (reason.kind === "plan-task") return `waits for task ${reason.task}${reason.ticket === undefined ? "" : ` (${reason.ticket})`}`;
  if (reason.kind === "wait") return `waits for: ${reason.words}`;
  return reason.kind === "blocker" ? `blocked by ${reason.ticket}` : reason.kind;
}

function answerText({ answer, unreadCauses }: ReadinessStart): string {
  if (answer === "no-ticket") return "No ticket";
  const causes = unreadCauses.map(({ kind }) => kind).join(", ");
  if (answer === "not-read") return `not read (${causes})`;
  return causes === "" ? answer ?? "no answer yet" : `${answer ?? "no answer yet"} (not read: ${causes})`;
}

function startLine(row: ReadinessStart): string {
  const by = [row.via, row.requesterName, row.requesterNode].filter(part => part !== null).join(" ");
  return [formatEastern(row.startedAt), row.startId, `${row.agentName} on ${row.nodeId}`, row.ticket ?? "-", row.outcome ?? "open",
    answerText(row), ...(row.wouldRefuse === true ? ["would refuse"] : []), ...row.reasons.map(reasonText),
    ...(row.factsAt === null ? [] : [`facts ${formatEastern(row.factsAt)}`]), `by ${by}`].join("  ");
}

async function showStarts(context: ItemsContext, filter: NonNullable<ReturnType<typeof startsFilter>>, json: boolean): Promise<number> {
  const request = encodeTrackedWorkSliceRequest({ list: "starts", ...filter });
  if (!request.ok) throw new Error(request.detail);
  const list = await waiting(context, "Reading agent starts", () => fetchBoard(context, { type: "tracked-work.slice.get", requestId: randomUUID(), version: "1", request: request.value },
    TRACKED_WORK_SLICE_FRAME_MAX_BYTES, (reply) => reply.type === "tracked-work.slice.snapshot" ? decodeReadinessStartsTolerant(reply.slice) : undefined));
  if (json) context.print(escapeUnprintable(JSON.stringify(list)));
  else {
    if (list.state === "not-read") context.print("Agent starts can't be read");
    else if (list.rows.length === 0) context.print("No agent start recorded");
    for (const row of list.rows) context.print(printable(startLine(row)));
    if (list.leftOut > 0) context.print(`${list.leftOut} more left out`);
    if (list.lost > 0) context.print(`${list.lost} starts lost`);
    if (list.waiting > 0) context.print(`${list.waiting} writes waiting`);
    if (list.recordingSince[0] !== undefined) context.print(`Recording since ${formatEastern(list.recordingSince[0])}`);
  }
  return list.state === "read" ? 0 : 1;
}

function commandFailed(context: ItemsContext, error: unknown): number {
  context.warn(`cairn tracked-work: ${printable(error instanceof Error ? error.message : "Cannot reach the host")}`);
  return 1;
}

async function startsCommand(context: ItemsContext, rest: readonly string[]): Promise<number | undefined> {
  const filter = startsFilter(rest);
  if (filter === undefined) return undefined;
  try { return await showStarts(context, filter, rest.includes("--json")); }
  catch (error) { return commandFailed(context, error); }
}

async function readMayStart({ environment, warn }: ItemsContext, key: string, clock: MayStartClock): Promise<MayStartAnswer> {
  const signal = clock.deadline(MAY_START_DEADLINE_MS);
  const report = (error: unknown) => { warn(`cairn tracked-work: ${printable(error instanceof Error ? error.message : String(error))}`); };
  let plane: PlaneConnection;
  try {
    plane = await openPlaneConnectionWithRetry(await loadEndpoint(environment, signal, MAY_START_MAX_REPLY_BYTES), signal, { clock: { now: () => admissionClock.now(), wait: clock.wait } });
  } catch (error) {
    report(error);
    return MAY_START_UNREACHABLE;
  }
  try {
    return await askMayStart(() => sendAndWait(plane, { type: "tracked-work.may-start.get", requestId: randomUUID(), version: "1", key }, signal), clock.wait, signal, report);
  } finally { plane.close("terminate"); }
}

function mayStartText(answer: MayStartAnswer): string {
  switch (answer.kind) {
    case "ready": {
      const ready = answer.lifted === undefined ? "ready" : `ready, lifted by ${answer.lifted.by} (lift ${answer.lifted.id})`;
      return answer.first === undefined ? ready : `${ready}, but ${answer.first.ticket} comes first (${answer.first.title})`;
    }
    case "waits-for-task": return `waits for ${answer.ticket ?? `task ${answer.task}`} (${answer.title})`;
    case "design-decision": return answer.message;
    case "waits-for-event": return `waits for: ${answer.event}`;
    case "waits-for-blocker": return `waits for ${answer.blockers.join(", ")}`;
    case "not-in-plan": return `not in the plan: ${answer.repository} ${answer.file} on ${answer.ref ?? "the default branch"}`;
    case "no-project": return "has no project";
    case "project-not-on-board": return "project is not on the board";
    case "project-has-no-plan": return "project has no plan";
    case "not-read": return `not read: ${answer.reason}`;
    default: return answer.kind.replaceAll("-", " ");
  }
}

async function printMayStart(context: ItemsContext, key: string, json: boolean, clock: MayStartClock): Promise<number> {
  const answer = await waiting(context, "Reading the plan and Linear", () => readMayStart(context, key, clock));
  context.print(json ? escapeUnprintable(JSON.stringify({ key, ...answer })) : `${key}  ${printable(mayStartText(answer))}`);
  return answer.kind === "not-read" ? MAY_START_NOT_READ_EXIT : 0;
}

async function readPullRequest({ environment, warn }: ItemsContext, repository: string, number: number, clock: MayStartClock): Promise<PullRequestReadAnswer> {
  const signal = clock.deadline(PULL_REQUEST_READ_DEADLINE_MS);
  const report = (error: unknown) => { warn(`cairn tracked-work: ${printable(error instanceof Error ? error.message : String(error))}`); };
  let endpoint: PlaneEndpoint;
  try {
    endpoint = await loadEndpoint(environment, signal, PULL_REQUEST_MAX_REPLY_BYTES);
  } catch (error) {
    report(error);
    return pullRequestNotRead(pullRequestConnectReason("not-configured"));
  }
  let plane: PlaneConnection;
  try {
    plane = await openPlaneConnectionWithRetry(endpoint, signal, { clock: { now: () => admissionClock.now(), wait: clock.wait } });
  } catch (error) {
    report(error);
    return pullRequestNotRead(pullRequestConnectReason(planeConnectFailure(error)));
  }
  try {
    return await askPullRequestRead(
      () => sendAndWait(plane, { type: "tracked-work.pull-request.get", requestId: randomUUID(), version: "1", repository, number }, signal),
      clock.wait, signal, report);
  } finally { plane.close("terminate"); }
}

function pullChangedText({ firstCommit, lastCommit, firstBranch, lastBranch }: Extract<PullRequestReadAnswer, { kind: "changed" }>): string {
  const parts: string[] = [];
  if (firstCommit !== lastCommit) parts.push(`head commit moved from ${printable(firstCommit.slice(0, 7))} to ${printable(lastCommit.slice(0, 7))}`);
  if (firstBranch !== lastBranch) parts.push(`target branch moved from ${printable(firstBranch)} to ${printable(lastBranch)}`);
  return parts.length === 0 ? "pull request changed while reading" : parts.join(" and ");
}

const checkAnswerText = (answer: string): string => (answer === "from-queue" ? "comes from the merge queue" : answer);

function pullCheckLines({ required, checks }: Extract<PullRequestReadAnswer, { kind: "reading" }>): string[] {
  const checkLines = (items: readonly { name: string; app: number | null; answer: string; reason?: string | undefined }[]) =>
    items.map((check) => `  ${printable(check.name)}: ${checkAnswerText(check.answer)}${check.app === null ? "" : ` (app ${check.app})`}${check.reason === undefined ? "" : ` (${printable(check.reason)})`}`);
  if (required.kind === "not-read") {
    const conflict = checks.kind === "read" && checks.value.answer === "conflict" ? " (merge conflict)" : "";
    return [`Required checks: not read (${printable(required.reason)})${conflict}`];
  }
  if (checks.kind === "not-read") return [`Required checks: not read (${printable(checks.reason)}; list read ${formatEastern(required.readAt)})`];
  const times = `list read ${formatEastern(required.readAt)}, checked ${formatEastern(checks.readAt)}`;
  const queueText = checks.value.inQueue === true ? ", in the merge queue" : "";
  if (checks.value.answer === "conflict") {
    const unreadText = checks.value.listNotRead === undefined ? "" : `, list not read (${printable(checks.value.listNotRead)})`;
    return [`Required checks: merge conflict${queueText}${unreadText} (${times})`, ...checkLines(checks.value.checks ?? [])];
  }
  if (checks.value.answer === "nothing-required") {
    const mergeableText = checks.value.conflictUnknown === true ? ", mergeability unknown" : "";
    return [`Required checks: none required${queueText}${mergeableText} (${times})`];
  }
  return [`Required checks: ${checkAnswerText(checks.value.answer)}${queueText} (${times})`, ...checkLines(checks.value.checks)];
}

function pullReviewLine(review: Extract<PullRequestReadAnswer, { kind: "reading" }>["review"]): string {
  if (review.kind === "not-read") return `Review: not read (${printable(review.reason)})`;
  if (review.value.kind === "none-for-this-commit") {
    const older = review.value.olderCommit === null ? "" : `, older reviewed commit ${printable(review.value.olderCommit.slice(0, 7))}`;
    return `Review: none for this commit (read ${formatEastern(review.readAt)}${older})`;
  }
  const { round } = review.value;
  const branchText = round.targetBranch === null ? printable(round.note ?? PULL_REQUEST_REVIEW_NO_TARGET_BRANCH) : `target branch ${printable(round.targetBranch)}`;
  const parts = [
    `round ${round.number}`,
    branchText,
    `worst ${round.worst}`,
    ...(round.touches.length > 0 ? [`touches ${round.touches.join(", ")}`] : []),
    ...(round.missing !== undefined && round.missing.length > 0 ? [`missing ${printable(round.missing.join(", "))}`] : []),
    `read ${formatEastern(review.readAt)}`,
  ];
  return `Review: ${round.result} (${parts.join(", ")})`;
}

function pullTicketLines(ticket: Extract<PullRequestReadAnswer, { kind: "reading" }>["ticket"]): string[] {
  if (ticket.kind === "not-read") return [`Ticket: not read (${printable(ticket.reason)})`];
  if (ticket.value.kind === "no-stored-link") return [`Ticket: no stored link (read ${formatEastern(ticket.readAt)})`];
  const { link, state, otherLinksNotRead } = ticket.value;
  const storedKey = state.kind === "read" && state.value.key !== link.key ? ` (linked as ${printable(link.key)})` : "";
  const first = state.kind === "not-read"
    ? `Ticket: ${printable(link.key)} (link read ${formatEastern(link.readAt)}), not read (${printable(state.reason)})`
    : `Ticket: ${printable(state.value.key)}${storedKey} ${printable(state.value.status.name)} (${state.value.status.category}), ${printable(state.value.title)} (link read ${formatEastern(link.readAt)}, state read ${formatEastern(state.readAt)})`;
  return otherLinksNotRead === undefined ? [first] : [first, `  Other ticket links not read: ${printable(otherLinksNotRead)}`];
}

function pullRequestReadLines(repository: string, number: number, raw: PullRequestReadAnswer): string[] {
  const answer = normalizePullRequestAnswer(raw);
  const label = `${printable(repository)}#${number}`;
  if (answer.kind === "not-read") return [`${label}  not read: ${printable(answer.reason)}`, PULL_REQUEST_READ_NOTICE];
  if (answer.kind === "changed") return [`${label}  ${PULL_REQUEST_READ_CHANGED}: ${pullChangedText(answer)}.`, PULL_REQUEST_READ_NOTICE];
  if (answer.kind === "open-pull-requests") return [`${label}  No fresh reading`, PULL_REQUEST_READ_NOTICE];
  return [
    `${label}  commit ${printable(answer.commit)} -> ${printable(answer.branch)} (read ${formatEastern(answer.headReadAt)}, verified ${formatEastern(answer.verifiedAt)})`,
    ...pullCheckLines(answer),
    pullReviewLine(answer.review),
    ...pullTicketLines(answer.ticket),
    `Merge readiness: ${answer.mayMerge.answer === "may-merge" ? "may merge" : answer.mayMerge.answer === "inconclusive" ? "inconclusive" : "waits"} (read ${formatEastern(answer.mayMerge.factsAt)})`,
    ...answer.mayMerge.reviewNeed === undefined ? [] : [
      `  Review required: ${answer.mayMerge.reviewNeed.required} (${answer.mayMerge.reviewNeed.status})`,
      ...answer.mayMerge.reviewNeed.reasons.map((reason) => `    ${printable(reason)}`),
      ...answer.mayMerge.reviewNeed.achieved === undefined ? [] : [`  Review achieved: ${answer.mayMerge.reviewNeed.achieved}`],
      ...answer.mayMerge.reviewNeed.creditedBasis === undefined ? [] : [`  Review credited from: ${answer.mayMerge.reviewNeed.creditedBasis}`],
    ],
    ...answer.mayMerge.reasons.flatMap(({ missing, owner, findings }) => [
      `  ${printable(missing)} (${owner.replaceAll("-", " ")})`,
      ...findings?.map(({ summary, ticket }) => `    ${printable(ticket === undefined ? summary : `${summary} (${ticket})`)}`) ?? [],
    ]),
    ...answer.mayMerge.declaredWrong.map(({ id, by, reason }) => `  ${printable(id)} declared wrong by ${printable(by ?? "unknown")}. ${printable(reason)}`),
    ...answer.mayMerge.declinedHolds.map(({ reviewer, recordedBy, reason }) => `  ${printable(reviewer)} HOLD declined by ${printable(recordedBy ?? "unknown")}. ${printable(reason)}`),
    answer.mayMerge.note,
    `  Scope: risk=${answer.mayMerge.scope.riskLevel.state === "observed" ? answer.mayMerge.scope.riskLevel.value : answer.mayMerge.scope.riskLevel.state}, panel=${answer.mayMerge.scope.panelTier.state === "observed" ? answer.mayMerge.scope.panelTier.value : answer.mayMerge.scope.panelTier.state}, rounds=${answer.mayMerge.scope.roundsRun.state === "observed" ? answer.mayMerge.scope.roundsRun.value : answer.mayMerge.scope.roundsRun.state}, notProven=${answer.mayMerge.scope.notProven.length}`,
    PULL_REQUEST_READ_NOTICE,
  ];
}

async function printPullRequestRead(context: ItemsContext, repository: string, number: number, json: boolean, clock: MayStartClock): Promise<number> {
  const answer = await waiting(context, "Reading the pull request", () => readPullRequest(context, repository, number, clock));
  if (json) context.print(escapeUnprintable(JSON.stringify(pullRequestReadPayload(repository, number, answer))));
  else for (const line of pullRequestReadLines(repository, number, answer)) context.print(line);
  return answer.kind === "reading" ? 0 : MAY_START_NOT_READ_EXIT;
}

type BoardSetting = TrackedWorkBoardSettingResultMessage["setting"];
type BoardSettingChange = NonNullable<TrackedWorkBoardSettingRequestMessage["change"]>;

/** Undefined when an argument is unknown, repeated or has no usable value; no argument at all is a read. */
function boardSettingChange(options: readonly string[]): BoardSettingChange | "read" | undefined {
  const change: BoardSettingChange = {};
  for (let index = 0; index < options.length; index += 2) {
    const [option, value] = [options[index], options[index + 1]];
    if (value === undefined) return undefined;
    if (option === "--projects" && change.projects === undefined) {
      change.projects = value === "none" ? [] : value.split(",").map(itemId => itemId.trim());
      if (change.projects.includes("")) return undefined;
      continue;
    }
    const field = option === "--limit" ? "limit" : option === "--operator-from-round" ? "operatorFromRound" : undefined;
    if (field === undefined || change[field] !== undefined || !/^\d{1,9}$/u.test(value)) return undefined;
    change[field] = Number(value);
  }
  return options.length === 0 ? "read" : change;
}

const projectList = (itemIds: readonly string[]) => itemIds.length === 0 ? "none" : itemIds.map(printable).join(", ");

function boardSettingLines({ projects, skipped, listed, limit, operatorFromRound, unreadable, sequence, setAt, setBy, previous }: BoardSetting): string[] {
  const over = listed.slice(limit).filter(itemId => !skipped.includes(itemId));
  const author = setBy === null ? "unknown" : setBy.kind === "host-command" ? "command on the host" : printable(setBy.name ?? "director");
  return [
    `Projects: ${projectList(projects)}`,
    ...(skipped.length === 0 ? [] : [`Not tracked: ${projectList(skipped)}`]),
    ...(over.length === 0 ? [] : [`${BOARD_OVER_LIMIT_WORDS}: ${projectList(over)}`]),
    `Limit: ${limit}`,
    `Operator from round: ${operatorFromRound}`,
    ...(unreadable.length === 0 ? [] : [`Could not read: ${unreadable.join(", ")}`]),
    ...(sequence === null ? [] : [sequence === 0 ? "Never changed" : `Change ${sequence}: ${setAt === null ? "time unknown" : formatEastern(setAt)}, ${author}`]),
    // A fallback here would offer a command that switches projects off.
    ...(previous === null || previous.unreadable.length > 0 ? [] : [`Before: --projects ${previous.listed.length === 0 ? "none" : previous.listed.map(printable).join(",")} --limit ${previous.limit} --operator-from-round ${previous.operatorFromRound}`]),
  ];
}

async function sendHostSetting(context: ItemsContext, request: ClientMessage, reading: boolean): Promise<ServerMessage> {
  const endpoint = await loadHostPlaneEndpoint(context.environment, context.warn).catch((error: unknown) => {
    throw new Error(error instanceof NotHostError ? "Run this command on the host" : "Could not load the host's Cairn connection", { cause: error });
  });
  // Starts after the protected reads, which can take seconds on Windows.
  const signal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
  const plane = await openPlaneConnection(endpoint, signal);
  try {
    const reply = await sendAndWait(plane, request, signal)
      .catch((error: unknown) => { throw new Error(reading ? "The host did not answer" : "Not known if saved; read the setting again", { cause: error }); });
    if (reply.type === "error") throw new Error(reply.message);
    return reply;
  } finally { plane.close("terminate"); }
}

/** Over the host's own connection, which no lane has. */
async function boardSetting(context: ItemsContext, asked: BoardSettingChange | "read"): Promise<number> {
  const setting = await waiting(context, asked === "read" ? "Reading the board setting" : "Saving the board setting", async () => {
    const request: ClientMessage = { type: "tracked-work.board-setting.request", requestId: randomUUID(), ...(asked === "read" ? {} : { change: asked }) };
    const reply = await sendHostSetting(context, request, asked === "read");
    if (reply.type !== "tracked-work.board-setting.result") throw new Error("The host sent an unexpected reply");
    if (reply.setting.sequence === null) throw new Error("The host could not read the board setting");
    return reply.setting;
  });
  for (const line of boardSettingLines(setting)) context.print(line);
  return 0;
}

async function workflowSetting(context: ItemsContext, itemId: string, raw: string | undefined): Promise<number> {
  let value: ReturnType<typeof workflowOverrideSchema.parse> | null | undefined;
  if (raw !== undefined) {
    let input: unknown;
    try { input = JSON.parse(raw); } catch (error) { throw new Error("Value must be JSON", { cause: error }); }
    const parsed = workflowOverrideSchema.nullable().safeParse(input);
    if (!parsed.success) throw new Error("Invalid workflow setting", { cause: parsed.error });
    value = parsed.data;
  }
  const result = await waiting(context, "Reading or saving the workflow setting", async () => {
    const request: ClientMessage = { type: "tracked-work.workflow-setting.request", requestId: randomUUID(), itemId, ...(value === undefined ? {} : { value }) };
    const reply = await sendHostSetting(context, request, value === undefined);
    if (reply.type !== "tracked-work.workflow-setting.result") throw new Error("The host sent an unexpected reply");
    return { current: reply.current, previous: reply.previous };
  });
  context.print(escapeUnprintable(JSON.stringify(result)));
  return 0;
}

export type TrackedWorkItemsCommand =
  | Readonly<{ verb: "list"; json: boolean; all: boolean }>
  | Readonly<{ verb: "review-tokens"; json: boolean }>
  | Readonly<{ verb: "show"; itemId: string; json: boolean }>
  | Readonly<{ verb: "may-start"; key: string; json: boolean }>
  | Readonly<{ verb: "pr-read"; repository: string; number: number; json: boolean }>
  | Readonly<{ verb: "board-setting"; asked: BoardSettingChange | "read" }>;

/** Parses tracked-work item subcommands that share the single-operand or flag-only shape; undefined when invalid. */
export function parseTrackedWorkItemsCommand(args: readonly string[]): TrackedWorkItemsCommand | undefined {
  const [verb, ...rest] = args;
  if (verb === "board-setting") {
    const asked = boardSettingChange(rest);
    return asked === undefined ? undefined : { verb, asked };
  }
  if (verb !== "list" && verb !== "show" && verb !== "review-tokens" && verb !== "may-start" && verb !== "pr-read") {
    return undefined;
  }
  const json = rest.includes("--json");
  const all = verb === "list" && rest.includes("--all");
  const operands = rest.filter(argument => argument !== "--json" && !(verb === "list" && argument === "--all"));
  const expectedOperands = verb === "list" || verb === "review-tokens" ? 0 : 1;
  if (rest.filter(argument => argument === "--json").length > 1 || rest.filter(argument => argument === "--all").length > 1 || operands.length !== expectedOperands || operands.some(operand => operand.startsWith("-"))) {
    return undefined;
  }
  if (verb === "list") return { verb, json, all };
  if (verb === "review-tokens") return { verb, json };
  if (verb === "show") return { verb, itemId: operands[0]!, json };
  if (verb === "may-start") {
    const key = normalizeTicketKey(operands[0]!);
    return key === undefined ? undefined : { verb, key, json };
  }
  const parsed = parsePullRequestRef(operands[0]!);
  return parsed === undefined ? undefined : { verb, repository: parsed.repository, number: parsed.number, json };
}

/** Runs list, show, starts, review-tokens, may-start or board-setting, or points register at the web form; undefined means the arguments are not one of them. */
export async function runTrackedWorkItems(args: readonly string[], context: ItemsContext, clock: MayStartClock = mayStartClock): Promise<number | undefined> {
  const [verb, ...rest] = args;
  if (verb === "workflow-setting") {
    if (!rest[0] || rest[0].startsWith("-") || (rest.length !== 1 && (rest.length !== 3 || rest[1] !== "--value"))) return undefined;
    try { return await workflowSetting(context, rest[0], rest[2]); } catch (error) { return commandFailed(context, error); }
  }
  if (verb === "register") {
    context.warn(REGISTER_LINE);
    return 1;
  }
  if (verb === "starts") return startsCommand(context, rest);
  const parsed = parseTrackedWorkItemsCommand(args);
  if (parsed === undefined) return undefined;
  if (parsed.verb === "may-start") return printMayStart(context, parsed.key, parsed.json, clock);
  if (parsed.verb === "pr-read") return printPullRequestRead(context, parsed.repository, parsed.number, parsed.json, clock);
  try {
    if (parsed.verb === "board-setting") return await boardSetting(context, parsed.asked);
    if (parsed.verb === "review-tokens") return await showReviewTokens(context, parsed.json);
    return parsed.verb === "list" ? await listItems(context, parsed.json, parsed.all) : await showItem(context, parsed.itemId, parsed.json);
  } catch (error) {
    return commandFailed(context, error);
  }
}
