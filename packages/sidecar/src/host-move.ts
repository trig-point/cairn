import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { NEEDS_WEB_ADDRESS } from "@cairn/contract";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { retryConnect } from "@cairn/contract/connect-retry";
import { isMoveReplaced, movePlanDigest, MOVE_PLAN_VALID_MILLISECONDS, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS, readHostMove, readMoveYes, readSavedMoveView, saveMoveYes } from "@cairn/contract/host-move";
import { HOST_MOVE_SWITCH_STEP, MOVE_DETAILS_UNREADABLE, MOVE_JOURNAL_UNREADABLE, MOVE_LINE_MAX_LENGTH, MOVE_PLAN_UNREADABLE, MOVE_REQUEST_TIMEOUT_MILLISECONDS, MOVE_STOP_API_PATH, MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveStopSchema, moveYesSchema, type MovePlan, type MoveProgress, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";
import { readRecordEntries, UnreadableHostFile, type HostRecordEntry } from "@cairn/contract/host-record";
import type { HostInstallMode } from "@cairn/contract/install-config";
import { programRunSeenAt, readProgramRun, readRoleMoveDecision, ROLE_MOVE_RUN, roleMoveStarted, saveRoleMoveDecision, type ProgramRun, type ProgramRunReading } from "@cairn/contract/program-run";
import { describeLockRefusal, protectInstallLock, resolveRoleMoveLockPath, tryTakeRunLock } from "@cairn/host-service";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import { readSettingsJson, replySettings, savesFromPage } from "./settings-http.ts";

export type HostMoveRoute = (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined) => boolean;

type HostMoveOptions = Readonly<{
  hostMode: HostInstallMode;
  /** The public address of the web app; beside it only the host's own page gives a yes. */
  origin: string | undefined;
  environment: ConfigEnvironment;
  now?: () => number;
  onDiagnostic: (message: string) => void;
}>;

/** Between 0 and `limit` old. A time in the future is a wrong one, and must not stretch the limit. */
const isWithin = (age: number, limit: number) => age >= 0 && age < limit;

class UnreadableMoveJournal extends Error {}
class UnreadableMoveDetails extends Error {}
const stepLabel = (name: string) => name.replaceAll("-", " ").replace(/^./u, letter => letter.toUpperCase());
const moveReference = ({ id, startedAt }: ProgramRun) => ({ id, startedAt });

function moveProgress(run: ProgramRun, role: "host" | "gateways"): MoveProgress {
  return {
    switchBegun: role === "host" && run.steps.some(({ name, state }) => name === HOST_MOVE_SWITCH_STEP && state !== "waiting"),
    ...(roleMoveStarted(run) ? { started: true as const } : {}),
    end: run.end === "completed" ? "moved" : run.end === "went-back" ? "stayed" : null,
    ...(run.reason === null ? {} : { reason: run.reason.slice(0, MOVE_LINE_MAX_LENGTH) }),
    ...(run.agentsWithoutHandoff === undefined ? {} : { agentsWithoutHandoff: [...run.agentsWithoutHandoff] }),
    ...(run.summary === undefined ? {} : { summary: { ...run.summary,
      ...(run.summary.stoppedAtStep === undefined ? {} : { stoppedAtStep: stepLabel(run.summary.stoppedAtStep).slice(0, MOVE_LINE_MAX_LENGTH) }) } }),
    steps: run.steps.map(({ name, state, reason }) => ({
      label: stepLabel(name).slice(0, MOVE_LINE_MAX_LENGTH),
      state: reason !== null ? "failed" : state === "begun" || state === "undoing" ? "now" : state === "finished" ? "done" : state,
      ...(reason === null ? {} : { detail: reason.slice(0, MOVE_LINE_MAX_LENGTH) }),
    })),
  };
}

function hostHandoff(entry: HostRecordEntry | undefined, journal: ProgramRunReading): Extract<MoveView, { kind: "handoff" }> | undefined {
  if (entry === undefined || entry.previousMachine === null || entry.how === "setup" || entry.outcome === "open") return undefined;
  if (journal.kind === "run" && Date.parse(journal.run.startedAt) > Date.parse(entry.at)) return undefined;
  const matchesAt = (run: ProgramRun): boolean => {
    const { recordAt } = run;
    if (recordAt !== undefined) return typeof recordAt === "string" && Date.parse(recordAt) === Date.parse(entry.at);
    return run.steps.some(({ name, at }) => name === "wait-for-yes" && at !== null && Date.parse(at) >= Date.parse(entry.at));
  };
  const run = journal.kind === "run" && journal.run.id === `host-${String(entry.number)}` && Date.parse(journal.run.startedAt) <= Date.parse(entry.at)
    && matchesAt(journal.run) ? journal.run : undefined;
  const progress = run === undefined ? (entry.outcome === "done" || entry.outcome === "went-back"
    ? { steps: [], switchBegun: entry.outcome === "done", end: entry.outcome === "done" ? "moved" as const : "stayed" as const } : undefined)
    : moveProgress(run, "host");
  return { kind: "handoff", from: entry.previousMachine, to: entry.machine, at: entry.at, pending: progress?.end == null,
    ...(progress === undefined ? {} : { progress }), ...(run === undefined ? {} : { run: moveReference(run) }) };
}

async function givenView(plan: MovePlan, agreedAt: string, journal: ProgramRunReading, environment: ConfigEnvironment, clock: () => number,
  expectedId?: string): Promise<MoveView> {
  const run = journal.kind === "run" && (expectedId === undefined ? journal.run.id.startsWith(`${plan.role}-`) : journal.run.id === expectedId)
    && Date.parse(journal.run.startedAt) <= Date.parse(plan.madeAt) && Date.parse(journal.run.startedAt) <= Date.parse(agreedAt) ? journal.run : undefined;
  const seen = run === undefined ? undefined : await programRunSeenAt(ROLE_MOVE_RUN, environment);
  return { kind: "given", plan, at: agreedAt, programSilent: run?.end != null ? false
    : seen === undefined || !isWithin(clock() - seen, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS),
    ...(run === undefined ? {} : { progress: moveProgress(run, plan.role), run: moveReference(run) }) };
}

async function viewWithoutPlan(journal: ProgramRunReading, handoff: Extract<MoveView, { kind: "handoff" }> | undefined,
  entry: HostRecordEntry | undefined, environment: ConfigEnvironment, clock: () => number, onDiagnostic: (message: string) => void): Promise<MoveView> {
  const saved = await readSavedMoveView(environment).catch((error: unknown) => {
    if (!(error instanceof UnreadableHostFile)) throw error;
    if (journal.kind !== "run" && handoff === undefined) throw new UnreadableMoveDetails("Can't read the retained move view", { cause: error });
    onDiagnostic(`move view failed: ${describeFailure(error)}`);
    return undefined;
  });
  const savedHostNumber = saved?.plan.role === "host" ? /^host-(\d+)$/u.exec(saved.runId)?.[1] : undefined;
  if (handoff !== undefined && (saved === undefined || Date.parse(handoff.at) > Date.parse(saved.at)
    || (savedHostNumber !== undefined && entry !== undefined && Number(savedHostNumber) < entry.number))) return handoff;
  if (saved !== undefined && journal.kind === "run" && journal.run.id === saved.runId
    && Date.parse(journal.run.startedAt) <= Date.parse(saved.plan.madeAt)) {
    const sameRecord = journal.run.recordAt === undefined || journal.run.recordAt === saved.at;
    const accepted = sameRecord && saved.accepted === true;
    if (accepted) return givenView(saved.plan, saved.at, journal, environment, clock, saved.runId);
  }
  if (handoff !== undefined) return handoff;
  if (journal.kind === "run") {
    const role = journal.run.id.startsWith("gateways-") ? "gateways" : "host";
    const seen = journal.run.end === null ? await programRunSeenAt(ROLE_MOVE_RUN, environment) : undefined;
    return { kind: "journal", role, progress: moveProgress(journal.run, role), run: moveReference(journal.run),
      ...(journal.run.end === null ? { programSilent: seen === undefined || !isWithin(clock() - seen, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS),
        yesAccepted: journal.run.steps.some(({ name, state, reason }) => name === "wait-for-yes" && state === "finished" && reason === null) } : {}) };
  }
  return { kind: "none" };
}

async function hostEntries(environment: ConfigEnvironment, onDiagnostic: (message: string) => void): Promise<readonly HostRecordEntry[] | undefined> {
  try {
    return await readRecordEntries(environment);
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    onDiagnostic(`move record failed: ${describeFailure(error)}`);
    return undefined;
  }
}

function isHandoffPlan(plan: MovePlan, handoff: Extract<MoveView, { kind: "handoff" }> | undefined): boolean {
  return handoff !== undefined && plan.role === "host" && plan.from.nodeId === handoff.from && plan.to.nodeId === handoff.to
    && Date.parse(plan.madeAt) <= Date.parse(handoff.at);
}

function withHandoffProgress(view: MoveView, handoff: Extract<MoveView, { kind: "handoff" }> | undefined, matches: boolean): MoveView {
  return view.kind === "given" && matches && handoff?.progress?.end != null
    ? { ...view, programSilent: false, progress: handoff.progress } : view;
}

/** What is known about a move. The move program waits for the saved yes by itself; nothing here starts it. */
async function readMoveView(environment: ConfigEnvironment, clock: () => number, onDiagnostic: (message: string) => void): Promise<MoveView> {
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (journal.kind === "unreadable") throw new UnreadableMoveJournal(`Can't read ${journal.path}: ${journal.cause}`);
  const entries = await hostEntries(environment, onDiagnostic);
  const view = await describeMove(journal, entries, environment, clock, onDiagnostic);
  if (view.kind === "none" || view.kind === "handoff" || journal.kind !== "run") return view;
  const { run } = journal;
  const reference = moveReference(run);
  const goingBack = run.direction !== "forward" || await readRoleMoveDecision(run, environment) === "go-back";
  if (goingBack && (view.kind === "ready" || view.kind === "waiting")) {
    const progressView = await viewWithoutPlan(journal, undefined, undefined, environment, clock, onDiagnostic);
    return entries === undefined ? { ...progressView, recordUnreadable: true } : progressView;
  }
  if (view.kind === "given" && view.run === undefined) return view;
  const stop = !goingBack && entries !== undefined && stopRefusal(run, entries) === undefined ? reference : undefined;
  return { ...view, run: reference, stop };
}

function stopRefusal(run: ProgramRun, entries: readonly HostRecordEntry[]): "too-late" | "changed" | undefined {
  const entry = entries.findLast(({ role, number }) => `${role}-${String(number)}` === run.id);
  if (isMoveReplaced(run.id, entries)) return "changed";
  if (roleMoveStarted(run) || entry?.outcome === "started" || entry?.outcome === "done") return "too-late";
  if (run.end !== null || run.direction !== "forward" || run.steps.some(({ ahead }) => ahead !== undefined)) return "changed";
  return undefined;
}

async function describeMove(journal: ProgramRunReading, entries: readonly HostRecordEntry[] | undefined, environment: ConfigEnvironment, clock: () => number,
  onDiagnostic: (message: string) => void): Promise<MoveView> {
  const move = await readHostMove(environment);
  const entry = entries?.findLast(({ role }) => role === "host");
  const recordUnreadable = entries === undefined;
  const handoff = hostHandoff(entry, journal);
  if (move === undefined || (journal.kind === "run" && Date.parse(journal.run.startedAt) > Date.parse(move.plan.madeAt))) {
    const view = await viewWithoutPlan(journal, handoff, entry, environment, clock, onDiagnostic);
    return recordUnreadable ? { ...view, recordUnreadable: true } : view;
  }
  const { plan, seenAt, lastRefusal, checkFailed } = move;
  const digest = movePlanDigest(plan);
  const yes = await readMoveYes(environment);
  const matchesHandoff = isHandoffPlan(plan, handoff);
  if (matchesHandoff && handoff?.pending === true) return handoff;
  // Taken after both reads, so a sign of life written during them is not in the future.
  const now = clock();
  const programSilent = !isWithin(now - Date.parse(seenAt), MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS);
  if (yes?.digest === digest || matchesHandoff) {
    const agreedAt = yes?.digest === digest ? yes.at : handoff!.at;
    const view = await givenView(plan, agreedAt, journal, environment, clock, matchesHandoff ? `host-${String(entry!.number)}` : undefined);
    const shown = withHandoffProgress(view, handoff, matchesHandoff);
    return recordUnreadable ? { ...shown, recordUnreadable: true } : shown;
  }
  if (recordUnreadable) return { kind: "waiting", plan, reason: "check-failed", because: "The host record can't be read", recordUnreadable: true };
  if (checkFailed !== undefined && isWithin(now - Date.parse(checkFailed.at), MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS)) return { kind: "waiting", plan, reason: "check-failed", because: checkFailed.reason };
  if (programSilent) return { kind: "waiting", plan, reason: "program-silent" };
  const age = now - Date.parse(plan.madeAt);
  if (!isWithin(age, MOVE_PLAN_VALID_MILLISECONDS)) return { kind: "waiting", plan, reason: "time-over" };
  return { kind: "ready", plan, digest, validForMilliseconds: MOVE_PLAN_VALID_MILLISECONDS - age, ...(lastRefusal === undefined ? {} : { lastRefusal }) };
}

/** Why this yes doesn't count, or undefined. `view` is what is true now, `digest` the plan that was on the screen. */
function yesRefusal(view: MoveView, digest: string): MoveYesRefusal["refused"] | undefined {
  switch (view.kind) {
    case "none": return "changed";
    case "journal": return view.yesAccepted === true ? "already-given" : "changed";
    case "handoff": return "changed";
    case "given": return "already-given";
    case "waiting": return view.reason;
    case "ready": return view.digest === digest ? undefined : "changed";
  }
}

/** For the log. A JSON error quotes the file, so only the kind of failure is named. */
function describeFailure(error: unknown): string {
  const { path, cause = error } = error as { path?: unknown; cause?: unknown };
  const { code } = cause as NodeJS.ErrnoException;
  const kind = cause instanceof SyntaxError ? "not valid JSON" : code ?? "not private or not in the expected form";
  return `${typeof path === "string" ? basename(path) : "move files"}: ${kind}`;
}

/** Only a signed-in operator can agree to a move or ask it to go back. */
export function createHostMoveRoute({ hostMode, origin, environment, now = Date.now, onDiagnostic }: HostMoveOptions): HostMoveRoute {
  let yesQueue = Promise.resolve();
  async function giveYes(request: IncomingMessage, response: ServerResponse, operatorAccess: VerifiedOperatorAccess): Promise<void> {
    const yes = moveYesSchema.safeParse(await readSettingsJson(request));
    if (!yes.success) return replySettings(response, 400, { error: "Send the plan's digest" });
    const { digest } = yes.data;
    const view = await readMoveView(environment, now, onDiagnostic);
    const refused = yesRefusal(view, digest);
    if (view.kind !== "ready" || refused !== undefined) return replySettings(response, 409, { refused: refused ?? "changed", view } satisfies MoveYesRefusal);
    if (!isLiveOperator({ operatorAccess })) return replySettings(response, 403, { error: "Operator sign-in required" });
    const at = new Date(now()).toISOString();
    await saveMoveYes({ digest, by: operatorAccess.email, how: "button", at }, environment);
    // Not read again: the yes counts from here on, whatever happens to the plan's file.
    replySettings(response, 200, { kind: "given", plan: view.plan, at, programSilent: false, run: view.run, stop: view.stop } satisfies MoveView);
  }

  async function stopMove(request: IncomingMessage, response: ServerResponse, operatorAccess: VerifiedOperatorAccess): Promise<void> {
    const stop = moveStopSchema.safeParse(await readSettingsJson(request));
    if (!stop.success) return replySettings(response, 400, { error: "Send the move shown on the page" });
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    const path = resolveRoleMoveLockPath(environment, "decision");
    const held = await retryConnect(() => tryTakeRunLock(path, "Stop move"), result => result.kind === "busy" ? "busy" : undefined,
      { signal: disconnected.signal, budgetMilliseconds: MOVE_REQUEST_TIMEOUT_MILLISECONDS / 2 });
    if (held.kind === "busy") return replySettings(response, 409, { result: "busy" });
    if (held.kind !== "held") {
      onDiagnostic(`move decision lock failed: ${describeLockRefusal(held)}`);
      return replySettings(response, 503, { result: "unavailable" });
    }
    try {
      if (disconnected.signal.aborted) return;
      await protectInstallLock(path);
      const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
      if (journal.kind === "unreadable") throw new UnreadableMoveJournal(`Can't read ${journal.path}: ${journal.cause}`);
      if (journal.kind !== "run" || journal.run.id !== stop.data.id || journal.run.startedAt !== stop.data.startedAt) {
        return replySettings(response, 409, { result: "changed" });
      }
      const refusal = stopRefusal(journal.run, await readRecordEntries(environment));
      if (refusal !== undefined) return replySettings(response, 409, { result: refusal });
      if (disconnected.signal.aborted) return;
      if (!isLiveOperator({ operatorAccess })) return replySettings(response, 403, { error: "Operator sign-in required" });
      await saveRoleMoveDecision(journal.run, "go-back", environment);
      replySettings(response, 200, { result: "accepted" });
    } finally {
      held.lock.release();
    }
  }

  async function queueYes(request: IncomingMessage, response: ServerResponse, operatorAccess: VerifiedOperatorAccess): Promise<void> {
    const previous = yesQueue;
    const next = Promise.withResolvers<void>();
    yesQueue = next.promise;
    await previous;
    try { await giveYes(request, response, operatorAccess); } finally { next.resolve(); }
  }

  async function handle(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const identity = await verifier?.verify(request.headers);
    const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    if (operatorAccess === undefined || !isLiveOperator({ operatorAccess }) || request.headers.authorization !== undefined) {
      return replySettings(response, 403, { error: "Operator sign-in required" });
    }
    if (request.url === MOVE_VIEW_API_PATH && request.method === "GET") return replySettings(response, 200, await readMoveView(environment, now, onDiagnostic));
    if (request.url === MOVE_YES_API_PATH && request.method === "POST" && await savesFromPage(request, origin === undefined ? [] : [origin], verifier)) {
      if (hostMode === "local") return replySettings(response, 403, { error: NEEDS_WEB_ADDRESS });
      return queueYes(request, response, operatorAccess);
    }
    if (request.url === MOVE_STOP_API_PATH && request.method === "POST" && await savesFromPage(request, origin === undefined ? [] : [origin], verifier)) {
      return stopMove(request, response, operatorAccess);
    }
    replySettings(response, 403, { error: "Move request refused" });
  }

  return (request, response, verifier) => {
    if (request.url !== MOVE_VIEW_API_PATH && request.url !== MOVE_YES_API_PATH && request.url !== MOVE_STOP_API_PATH) return false;
    void handle(request, response, verifier).catch((error: unknown) => {
      onDiagnostic(`move request failed: ${describeFailure(error)}`);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: error instanceof UnreadableMoveJournal
        ? MOVE_JOURNAL_UNREADABLE : error instanceof UnreadableMoveDetails ? MOVE_DETAILS_UNREADABLE : MOVE_PLAN_UNREADABLE });
    });
    return true;
  };
}
