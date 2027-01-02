import type { IncomingMessage, ServerResponse } from "node:http";
import { isInconclusiveCheckAnswer, LIFT_STOP, TAKE_BACK_LIFT, SWITCH_MERGE_STOPS, SWITCH_START_STOPS, githubPullRequestRequestSchema, pullRequestReasonText, type TrackedWorkLiftedStopsResultMessage } from "@cairn/contract";
import {
  LIFTED_STOPS_API_PATH, LIFT_PULL_REQUEST_API_PATH, LIFT_STOP_API_PATH, LIFT_TICKET_API_PATH, MERGE_STOPS_SWITCH_API_PATH, START_STOPS_SWITCH_API_PATH, TAKE_BACK_LIFT_API_PATH,
  liftRequestSchema, mergeStopsSwitchRequestSchema, mergeReasonsLeft, mergeStopReasonsOf, reasonsLeft, startStopsSwitchRequestSchema, stopReasonKey, stopReasonOf, takeBackRequestSchema,
  type Lift, type LiftedStops, type MergeReason, type MergeStopEntry, type MergeStopSubject, type PullRequestStops, type StartReason, type StartStopSubject, type TicketStops,
} from "@cairn/contract/lifted-stops";
import { normalizeTicketKey } from "@cairn/contract/tracked-work";
import { listedAgents, roleOf } from "./agent-chain.ts";
import { checkNamedDirector } from "./named-director.ts";
import { isCurrentLane } from "./operator-asks.ts";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import { digestOf, stopDigest, type LiftedStopStore } from "./lifted-stops.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { LiftedStopsRoute } from "./sidecar.ts";
import { checkPersonRequest, personCheckCompleted, personWriteRefusal } from "./person-check-http.ts";
import { directLoopbackRequest } from "./lane-count-http.ts";
import { readSettingsJson, replySettings, savesCredentialsFromPage } from "./settings-http.ts";
import { START_JUDGE_LIMITS, stopText, type ReadStartReasons, type StartReasons, type StartUnreadKind } from "./tracked-work-judge-start.ts";
import type { FreshPullReading, ReadPullNow } from "./tracked-work-read-pull.ts";
import type { mergeSwitchTarget } from "./pull-request-merge-check.ts";
import type { ReadinessStartStore } from "./readiness-start-store.ts";

/** The stops list shows tickets whose newest judged start is this young. */
const WAITING_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_WAITING_PULLS = 200;
const PULL_NUMBER = /^[1-9][0-9]{0,9}$/u;

type WaitingPullRequest = LiftedStops["waitingPullRequests"][number];
type WaitingPullEntry = Readonly<{ item: WaitingPullRequest; recordedAtMs: number }>;

/** Tracks waiting pull requests from fresh host readings so Stops and `lifted_stops` list them beside tickets. */
export class WaitingPullRequests {
  readonly #now: () => number;
  readonly #entries = new Map<string, WaitingPullEntry>();

  public constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  public record(repository: string, number: number, reading: FreshPullReading): void {
    if (reading.kind !== "reading") return;
    const requested = repository.toLowerCase();
    const canonical = (reading.repository ?? repository).toLowerCase();
    this.#entries.delete(`${requested}#${number}`);
    this.#entries.delete(`${canonical}#${number}`);
    if ((reading.state !== undefined && reading.state !== "OPEN") || reading.mayMerge.answer === "may-merge") return;
    this.#store(`${canonical}#${number}`, {
      repository: canonical,
      number,
      targetBranch: reading.branch,
      commit: reading.commit.toLowerCase(),
      reasons: reading.mayMerge.reasons.map(({ missing }) => missing),
      factsAt: reading.mayMerge.factsAt,
    });
  }

  public updateAfterLift(subject: MergeStopSubject, remaining: readonly MergeReason[], factsAt: string): void {
    const canonical = subject.repository.toLowerCase();
    const key = `${canonical}#${subject.number}`;
    this.#entries.delete(key);
    if (remaining.length === 0) return;
    this.#store(key, {
      repository: canonical,
      number: subject.number,
      targetBranch: subject.targetBranch,
      commit: subject.commit.toLowerCase(),
      reasons: remaining.map(({ missing }) => missing),
      factsAt,
    });
  }

  public markWaiting(subject: MergeStopSubject, reasons: readonly string[], factsAt: string): void {
    const canonical = subject.repository.toLowerCase();
    const key = `${canonical}#${subject.number}`;
    const existing = this.#entries.get(key)?.item;
    if (
      existing !== undefined
      && (existing.commit !== subject.commit.toLowerCase() || existing.targetBranch !== subject.targetBranch)
    ) return;
    this.#entries.delete(key);
    this.#store(key, {
      repository: canonical,
      number: subject.number,
      targetBranch: subject.targetBranch,
      commit: subject.commit.toLowerCase(),
      reasons: [...reasons],
      factsAt,
    });
  }

  public list(sinceMs = this.#now() - WAITING_MS): WaitingPullRequest[] {
    const kept: WaitingPullRequest[] = [];
    for (const [key, entry] of this.#entries) {
      if (entry.recordedAtMs < sinceMs) this.#entries.delete(key);
      else kept.push(entry.item);
    }
    return kept.reverse();
  }

  #store(key: string, item: WaitingPullRequest): void {
    this.#entries.set(key, { item, recordedAtMs: this.#now() });
    if (this.#entries.size > MAX_WAITING_PULLS) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
  }
}

type Options = Readonly<{
  /** The public address of the web app; a write from any other page is refused. */
  origin: string | undefined;
  store: LiftedStopStore;
  reasons: () => ReadStartReasons | undefined;
  starts: Pick<ReadinessStartStore, "waitingTickets" | "liftsStarted">;
  /** Host-only pull request lookup (`omitLinear: true`), independent of Linear. */
  mergeSwitchTarget?: ((repository: string, enabled: boolean) => ReturnType<typeof mergeSwitchTarget>) | undefined;
  readPull?: (() => ReadPullNow | undefined) | undefined;
  waitingPulls?: Pick<WaitingPullRequests, "list" | "updateAfterLift" | "markWaiting"> | undefined;
  waitingPullRequests?: (() => readonly WaitingPullRequest[]) | undefined;
  /** Triggered asynchronously after storing or taking back a merge lift so the host answers again at once. */
  onMergeLiftChanged?: ((subject: MergeStopSubject) => Promise<FreshPullReading | void> | FreshPullReading | void) | undefined;
  now?: () => number;
  deadline?: () => AbortSignal;
  onDiagnostic: (message: string) => void;
}>;

const UNREAD: Readonly<Record<StartUnreadKind, string>> = {
  connection: "Linear isn't connected for this team", ticket: "The ticket could not be read", "ticket-not-found": "Linear has no such ticket",
  blockers: "The blockers could not be read", plan: "The plan could not be read", "plan-link": "The plan's link could not be read",
  "earlier-tickets": "The earlier tickets could not be read", "no-time": "Reading took too long", description: "The description could not be read",
  "earlier-task": "An earlier task could not be read", "plan-not-ready": "The plan shows the task as not ready",
  lifts: "The lifted stops could not be read",
};

function isUnreadMergeReason(reason: MergeReason): boolean {
  if (reason.kind === "required-checks-not-read" || reason.kind === "checks-not-read" || reason.kind === "pr-size-not-read"
    || reason.kind === "readiness" || reason.kind === "design-decision-not-read" || reason.kind === "verification-packet") return true;
  if (reason.kind === "required-check" && reason.check !== undefined && isInconclusiveCheckAnswer(reason.check.answer)) return true;
  if (reason.kind === "repair-check" && reason.repair?.result === "not-read") return true;
  return reason.kind === "review"
    && (reason.openHolds === undefined || reason.unrecordedRuns === undefined || reason.reviewState === "not-read" || reason.missing === "Could not read the head review");
}

function classifyMergeHolds(left: readonly MergeReason[]): Readonly<{ holds: PullRequestStops["holds"]; unread: string[] }> {
  const holds: PullRequestStops["holds"] = [];
  const unread: string[] = [];
  const seenHolds = new Set<string>();
  const seenUnread = new Set<string>();
  const addHold = (hold: PullRequestStops["holds"][number]) => {
    const key = JSON.stringify([hold.text, hold.liftable]);
    if (!seenHolds.has(key)) {
      seenHolds.add(key);
      holds.push(hold);
    }
  };
  for (const reason of left) {
    if (isUnreadMergeReason(reason)) {
      if (!seenUnread.has(reason.missing)) {
        seenUnread.add(reason.missing);
        unread.push(reason.missing);
      }
      continue;
    }
    const mapped = mergeStopReasonsOf(reason);
    if (mapped.length === 0) addHold({ text: reason.missing, liftable: false });
    else for (const entry of mapped) addHold({ text: entry.text, liftable: true });
  }
  return { holds, unread };
}

/** Null when the starts can't be read, can't tell, or the lift is for a merge stop. */
function agentStarted(started: ReturnType<Options["starts"]["liftsStarted"]>, lift: Lift): boolean | null {
  if (lift.subject.kind !== "start" || started === undefined) return null;
  return started.has(lift.id) ? started.get(lift.id)! : false;
}

function listLiftedStops(
  store: LiftedStopStore,
  starts: Options["starts"],
  waitingPullRequests: Options["waitingPullRequests"],
  now: number,
  onError: (error: unknown) => void,
): LiftedStops {
  const waiting = starts.waitingTickets(now - WAITING_MS);
  let lifts: Lift[] = [];
  let mergeStops: LiftedStops["mergeStops"];
  let liftsState: LiftedStops["liftsState"] = "read";
  try {
    lifts = store.list().reverse();
  } catch (error: unknown) {
    liftsState = "not-read";
    onError(error);
  }
  try { mergeStops = store.listMergeStops(); } catch (error) { onError(error); }
  const started = liftsState === "read" ? starts.liftsStarted(lifts) : undefined;
  return {
    starts: waiting.state,
    liftsState,
    startStops: store.startStops(),
    ...(mergeStops?.length && { mergeStops }),
    waiting: waiting.rows.map(({ ticket, outcome, holding, unread, refused, workBegan }) => {
      const { left } = liftsState === "read"
        ? reasonsLeft(holding, lifts.filter((lift) => lift.subject.kind === "start" && lift.ticket === ticket))
        : { left: holding };
      return { ticket, outcome, refused, workBegan, reasons: (left.length === 0 ? holding : left).map(stopText),
        liftedSince: liftsState === "read" && !unread && holding.length > 0 && left.length === 0 };
    }),
    waitingPullRequests: [...(waitingPullRequests?.() ?? [])],
    lifts: lifts.map((lift) => ({ ...lift, agentStarted: agentStarted(started, lift) })),
  };
}

/** The named director or an orchestrator, asking from its own pane. */
export function mayReadLiftedStops(context: RouterHandlerContext, paneId: string, ports: Parameters<typeof checkNamedDirector>[2]): boolean {
  if (context.laneNodeId === undefined || !isCurrentLane(context)) return false;
  if (!("refused" in checkNamedDirector(context, paneId, ports))) return true;
  return ports.feed.getRoster({ completedOnly: true })
    .some((entry) => entry.nodeId === context.laneNodeId && entry.message.paneId === paneId && roleOf(listedAgents([entry])[0]!) === "orchestrator");
}

/** `tracked-work.lifted-stops.get`: the director and the orchestrators read the list. No message lifts or takes back. */
export function liftedStopsDisposition({ store, starts, waitingPullRequests, mayRead, onError }: Readonly<{
  store: LiftedStopStore;
  starts: Options["starts"];
  waitingPullRequests?: Options["waitingPullRequests"];
  mayRead: (context: RouterHandlerContext, paneId: string) => boolean;
  onError: (error: unknown) => void;
}>): RouterDispositionTable["tracked-work.lifted-stops.get"] {
  return { kind: "handler", handle({ requestId, paneId }, context) {
    const reply = (result: TrackedWorkLiftedStopsResultMessage["result"]) =>
      context.send({ type: "tracked-work.lifted-stops.result", requestId, result } satisfies TrackedWorkLiftedStopsResultMessage);
    if (!mayRead(context, paneId)) return reply({ kind: "error", code: "not-allowed" });
    try {
      reply({ kind: "list", json: JSON.stringify(listLiftedStops(store, starts, waitingPullRequests, Date.now(), onError)) });
    } catch (error: unknown) {
      onError(error);
      reply({ kind: "error", code: "unavailable" });
    }
  } };
}

function sameMergeSubject(subject: MergeStopSubject | undefined, repository: string, shown: MergeStopSubject): subject is MergeStopSubject {
  return subject !== undefined && subject.repository === repository && subject.number === shown.number
    && subject.targetBranch === shown.targetBranch && subject.commit === shown.commit.toLowerCase();
}

function parsePullQuery(query: URLSearchParams): Readonly<{ repository: string; number: number }> | undefined {
  const numberText = query.get("number") ?? "";
  if (!PULL_NUMBER.test(numberText)) return undefined;
  const parsed = githubPullRequestRequestSchema.safeParse({ repository: query.get("repository") ?? "", number: Number(numberText) });
  return parsed.success ? { repository: parsed.data.repository.toLowerCase(), number: parsed.data.number } : undefined;
}

export function createLiftedStopsRoute(options: Options): LiftedStopsRoute {
  const { store, origin } = options;
  const now = options.now ?? Date.now;

  async function readTicket(ticket: string, view: "stops" | "lift"): Promise<{ facts: StartReasons; subject: StartStopSubject | undefined }> {
    const read = options.reasons();
    if (read === undefined) throw new Error("tracked work is not up");
    const facts = await read(ticket, (options.deadline ?? (() => AbortSignal.timeout(START_JUDGE_LIMITS.ms)))(), view);
    return { facts, subject: facts.issue === undefined ? undefined : { kind: "start", ...facts.issue } };
  }

  /** What holds now, what was lifted, and what could not be read. */
  function judge(ticket: string, { facts, subject }: Awaited<ReturnType<typeof readTicket>>) {
    const held = facts.reasons.filter(({ holds }) => holds);
    const { left, lifted } = reasonsLeft(held, subject === undefined ? [] : store.list(subject));
    const liftable = (reason: StartReason) => subject !== undefined && stopReasonOf(reason) !== undefined;
    const view: TicketStops = {
      ticket, ...subject === undefined ? {} : { subject, digest: stopDigest(subject, left) },
      holds: left.map((reason) => ({ text: stopText(reason), liftable: liftable(reason) })),
      unread: facts.unread.map(({ kind }) => UNREAD[kind]),
      ...(facts.advisories === undefined ? {} : { advisories: [...facts.advisories] }),
      lifted: [...new Set(lifted.map(({ lift }) => lift))],
    };
    return { view, left, canLift: left.some(liftable) };
  }

  function judgePullRequest(repository: string, number: number, reading: FreshPullReading): Readonly<{
    view: PullRequestStops; subject: MergeStopSubject | undefined; entries: MergeStopEntry[];
    rawReasons: readonly MergeReason[]; factsAt: string; canLift: boolean;
  }> {
    if (reading.kind === "not-read") {
      const reasonText = reading.reason === "busy" ? "Host is busy, try again" : pullRequestReasonText(reading.reason);
      return { view: { repository, number, holds: [], unread: [reasonText], lifted: [] },
        subject: undefined, entries: [], rawReasons: [], factsAt: "", canLift: false };
    }
    if (reading.kind === "changed") {
      return { view: { repository, number, holds: [], unread: ["Changed while reading, check again"], lifted: [] },
        subject: undefined, entries: [], rawReasons: [], factsAt: "", canLift: false };
    }
    const canonical = (reading.repository ?? repository).toLowerCase();
    if (reading.state !== undefined && reading.state !== "OPEN") {
      return { view: { repository: canonical, number, holds: [], unread: ["Pull request is closed"], lifted: [] },
        subject: undefined, entries: [], rawReasons: [], factsAt: "", canLift: false };
    }
    const subject: MergeStopSubject = {
      kind: "merge", repository: canonical, number, targetBranch: reading.branch, commit: reading.commit.toLowerCase(),
    };
    const rawReasons = reading.rawReasons ?? reading.mayMerge.reasons;
    const { left, entries, lifted } = mergeReasonsLeft(rawReasons, store.list(subject));
    const { holds, unread } = classifyMergeHolds(left);
    const view: PullRequestStops = {
      repository: canonical, number, subject,
      digest: digestOf(subject, entries.map(({ reason }) => reason)),
      holds, unread, lifted: [...new Set(lifted.map(({ lift }) => lift))],
    };
    return { view, subject, entries, rawReasons, factsAt: reading.mayMerge.factsAt, canLift: entries.length > 0 };
  }

  async function reanswerMerge(subject: MergeStopSubject, action: "lift" | "take-back"): Promise<void> {
    try {
      const outcome = options.onMergeLiftChanged !== undefined
        ? await options.onMergeLiftChanged(subject)
        : await options.readPull?.()?.(subject.repository, subject.number);
      if (outcome !== undefined && outcome.kind !== "reading") {
        const detail = outcome.kind === "not-read" ? `: ${outcome.reason}` : "";
        options.onDiagnostic(`merge stop re-answer after ${action} for ${subject.repository}#${subject.number} returned ${outcome.kind}${detail}`);
      }
    } catch (error: unknown) {
      options.onDiagnostic(`merge stop re-answer after ${action} for ${subject.repository}#${subject.number} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  type Guard = (action: string, fields: object, save: (live: () => boolean) => void | Promise<void>) => Promise<void>;

  async function liftStart(
    sent: Readonly<{ ticket: string; subject: StartStopSubject; digest: string; why: string }>,
    response: ServerResponse,
    access: VerifiedOperatorAccess,
    guard: Guard,
  ): Promise<void> {
    const ticket = normalizeTicketKey(sent.ticket);
    if (ticket === undefined) return replySettings(response, 400, { error: "Give a reason of 1 to 1000 characters" });
    const { subject: shown, digest, why } = sent;
    return guard(LIFT_STOP, sent, async live => {
      const read = await readTicket(ticket, "lift");
      const { view, left, canLift } = judge(ticket, read);
      const { subject } = read;
      const changed = () => replySettings(response, 409, { refused: "changed", view });
      if (subject === undefined || subject.issueId !== shown.issueId || subject.connectionId !== shown.connectionId) return changed();
      // A second click shows the digest of a lift in force; anything else that differs has changed.
      const currentDecisions = new Set(read.facts.reasons.filter(reason => reason.kind === "design-decision" && reason.holds)
        .map(reason => stopReasonKey(stopReasonOf(reason)!)));
      const again = store.list(subject).find((each) => each.takenBack === undefined
        && each.reasons.every(({ reason }) => reason.kind !== "design-decision" || currentDecisions.has(stopReasonKey(reason)))
        && digestOf(subject, each.reasons.map(({ reason }) => reason)) === digest);
      if (again === undefined && (!canLift || view.digest !== digest)) return changed();
      if (!live()) return replySettings(response, 403, personWriteRefusal);
      const stored = again ?? store.lift({ subject, ticket, why, by: access.email, reasons: left });
      if (stored === undefined) return changed();
      replySettings(response, 200, { lift: stored });
    });
  }

  async function liftMerge(
    sent: Readonly<{ subject: MergeStopSubject; digest: string; why: string }>,
    response: ServerResponse,
    access: VerifiedOperatorAccess,
    guard: Guard,
  ): Promise<void> {
    return guard(LIFT_STOP, sent, async live => {
      const read = options.readPull?.();
      if (read === undefined) return replySettings(response, 503, { error: "Pull request stops can't be read" });
      const shown = sent.subject;
      const repository = shown.repository.toLowerCase();
      const reading = await read(repository, shown.number);
      if (reading.kind === "not-read") return replySettings(response, 503, { error: "Pull request stops can't be read" });
      const { view, subject, entries, rawReasons, factsAt, canLift } = judgePullRequest(repository, shown.number, reading);
      const changed = () => replySettings(response, 409, { refused: "changed", view });
      if (!sameMergeSubject(subject, repository, shown)) return changed();
      // A second click shows the digest of a lift in force; anything else that differs has changed.
      const current = new Set(rawReasons.flatMap(mergeStopReasonsOf).map(({ reason }) => stopReasonKey(reason)));
      const again = store.list(subject).find((each) => each.takenBack === undefined
        && each.reasons.every(({ reason }) => current.has(stopReasonKey(reason)))
        && digestOf(subject, each.reasons.map(({ reason }) => reason)) === sent.digest);
      if (again === undefined && (!canLift || view.digest !== sent.digest)) return changed();
      if (!live()) return replySettings(response, 403, personWriteRefusal);
      const stored = again ?? store.liftMerge({ subject, why: sent.why, by: access.email, entries });
      if (stored === undefined) return changed();
      if (again === undefined) {
        const remaining = mergeReasonsLeft(rawReasons, store.list(subject)).left;
        options.waitingPulls?.updateAfterLift(subject, remaining, factsAt);
        void reanswerMerge(subject, "lift");
      }
      replySettings(response, 200, { lift: stored });
    });
  }

  async function lift(request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess, guard: Guard): Promise<void> {
    const sent = liftRequestSchema.safeParse(await readSettingsJson(request));
    if (!sent.success) return replySettings(response, 400, { error: "Give a reason of 1 to 1000 characters" });
    return "ticket" in sent.data ? liftStart(sent.data, response, access, guard) : liftMerge(sent.data, response, access, guard);
  }

  async function takeBack(request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess, guard: Guard): Promise<void> {
    const sent = takeBackRequestSchema.safeParse(await readSettingsJson(request));
    if (!sent.success) return replySettings(response, 400, { error: "Name the lift" });
    return guard(TAKE_BACK_LIFT, sent.data, live => {
      if (!live()) return replySettings(response, 403, personWriteRefusal);
      const outcome = store.takeBackWithStatus(sent.data.id, access.email);
      if (outcome === undefined) return replySettings(response, 404, { error: "No such lift" });
      if (outcome.changed && outcome.lift.subject.kind === "merge") {
        if (options.readPull?.() !== undefined) {
          options.waitingPulls?.markWaiting(outcome.lift.subject, outcome.lift.reasons.map(({ text }) => text), new Date(now()).toISOString());
        }
        void reanswerMerge(outcome.lift.subject, "take-back");
      }
      replySettings(response, 200, { lift: outcome.lift });
    });
  }

  async function switchStartStops(request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess, guard: Guard): Promise<void> {
    const sent = startStopsSwitchRequestSchema.safeParse(await readSettingsJson(request));
    if (!sent.success) return replySettings(response, 400, { error: "Say whether start stops are on or off" });
    return guard(SWITCH_START_STOPS, sent.data, live => {
      if (!live()) return replySettings(response, 403, personWriteRefusal);
      const startStops = store.setStartStops(sent.data.enabled, access.email);
      replySettings(response, 200, { startStops });
    });
  }

  async function readPullRequestStops(query: URLSearchParams, response: ServerResponse): Promise<void> {
    const pull = parsePullQuery(query);
    if (pull === undefined) return replySettings(response, 400, { error: "Give a pull request as owner/name and number" });
    const read = options.readPull?.();
    if (read === undefined) return replySettings(response, 503, { error: "Pull request stops can't be read" });
    replySettings(response, 200, judgePullRequest(pull.repository, pull.number, await read(pull.repository, pull.number)).view);
  }

  function handleGet(url: Readonly<{ path: string; query: URLSearchParams }>, response: ServerResponse): Promise<void> | undefined {
    if (url.path === LIFTED_STOPS_API_PATH) {
      const reportError = (error: unknown) => options.onDiagnostic(`lifted stops could not be read: ${error instanceof Error ? error.message : String(error)}`);
      const waitingPulls = options.waitingPullRequests ?? (options.waitingPulls === undefined ? undefined : () => options.waitingPulls!.list());
      replySettings(response, 200, listLiftedStops(store, options.starts, waitingPulls, now(), reportError));
      return Promise.resolve();
    }
    if (url.path === LIFT_TICKET_API_PATH) {
      const ticket = normalizeTicketKey(url.query.get("key") ?? "");
      if (ticket === undefined) {
        replySettings(response, 400, { error: "Give a ticket key" });
        return Promise.resolve();
      }
      return readTicket(ticket, "stops").then((read) => replySettings(response, 200, judge(ticket, read).view));
    }
    if (url.path === LIFT_PULL_REQUEST_API_PATH) return readPullRequestStops(url.query, response);
    return undefined;
  }

  function handlePost(path: string, request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess, guard: Guard): Promise<void> | undefined {
    if (path === LIFT_STOP_API_PATH) return lift(request, response, access, guard);
    if (path === TAKE_BACK_LIFT_API_PATH) return takeBack(request, response, access, guard);
    if (path === START_STOPS_SWITCH_API_PATH) return switchStartStops(request, response, access, guard);
    return undefined;
  }

  async function switchMergeStops(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const allowed = origin === undefined ? [] : [origin];
    if (request.method !== "POST" || !await savesCredentialsFromPage(request, allowed, verifier)) return replySettings(response, 403, { error: "Request refused" });
    const sent = mergeStopsSwitchRequestSchema.safeParse(await readSettingsJson(request));
    if (!sent.success) return replySettings(response, 400, { error: "Give a repository and whether merge stops are on or off" });
    const target = await options.mergeSwitchTarget?.(sent.data.repository, sent.data.enabled);
    if (!target || "error" in target) return replySettings(response, target ? 409 : 503, target ?? { error: "GitHub repository could not be read" });
    const fields = { repositoryId: target.repositoryId, enabled: sent.data.enabled };
    const checked = await checkPersonRequest(request, verifier, SWITCH_MERGE_STOPS, fields, (live) => {
      if (!live()) return Promise.resolve(replySettings(response, 403, personWriteRefusal));
      store.setMergeStops(fields.repositoryId, fields.enabled, target.repository);
      return Promise.resolve(replySettings(response, 200, { mergeStops: fields }));
    }, allowed);
    if (!personCheckCompleted(checked)) replySettings(response, 403, personWriteRefusal);
  }

  async function handle(request: IncomingMessage, response: ServerResponse, url: Readonly<{ path: string; query: URLSearchParams }>, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const identity = await verifier?.verify(request.headers);
    const access = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    // The host's own token and a lane's credential arrive as Authorization, which every program on a machine can hold.
    if (access === undefined || !isLiveOperator({ operatorAccess: access }) || request.headers.authorization !== undefined) {
      return replySettings(response, 403, { error: "Operator sign-in required" });
    }
    if (request.method === "GET") {
      const handled = handleGet(url, response);
      if (handled !== undefined) return handled;
    }
    if (url.path === MERGE_STOPS_SWITCH_API_PATH) return switchMergeStops(request, response, verifier);
    const local = verifier?.localSignIn === true;
    const writeOrigin = local ? verifier.ownOrigin?.() : origin;
    if (request.method === "POST" && writeOrigin !== undefined && request.headers.origin === writeOrigin
      && (!local || (verifier.localPersonCheck === true && directLoopbackRequest(request, { originCheckedSeparately: true })))) {
      const guard: Guard = async (action, fields, save) => {
        if (!isLiveOperator({ operatorAccess: access })) return replySettings(response, 403, { error: "Operator sign-in required" });
        const checked = await checkPersonRequest(request, verifier, action, fields,
          live => Promise.resolve(save(() => live() && isLiveOperator({ operatorAccess: access }))), [writeOrigin]);
        if (!personCheckCompleted(checked)) replySettings(response, 403, personWriteRefusal);
      };
      const posted = handlePost(url.path, request, response, access, guard);
      if (posted !== undefined) return posted;
    }
    replySettings(response, 403, { error: "Request refused" });
  }

  const paths = new Set([LIFTED_STOPS_API_PATH, LIFT_TICKET_API_PATH, LIFT_PULL_REQUEST_API_PATH, LIFT_STOP_API_PATH, TAKE_BACK_LIFT_API_PATH, START_STOPS_SWITCH_API_PATH, MERGE_STOPS_SWITCH_API_PATH]);
  return (request, response, verifier) => {
    const [path = "", query] = (request.url ?? "").split("?", 2);
    if (!paths.has(path)) return false;
    void handle(request, response, { path, query: new URLSearchParams(query) }, verifier).catch((error: unknown) => {
      options.onDiagnostic(`lifted stops request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Stops can't be read" });
    });
    return true;
  };
}
