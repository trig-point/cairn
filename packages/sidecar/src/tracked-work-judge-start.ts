import { earlierTasks, planKeelTasks, type KeelMember } from "@cairn/contract/keel";
import { reasonsLeft, type Lift, type StartReason } from "@cairn/contract/lifted-stops";
import { KEEL_NOT_FOUND, type ExternalRef, type KeelSource, type WorkflowCategory } from "@cairn/contract/tracked-work";
import type { LeaseScheduler } from "./lease/index.ts";
import type { chooseTicketConnection, TicketRead } from "./linear-ticket-lookup.ts";
import type { GitHubMergeReader } from "./tracked-work-github.ts";
import type { EarlierStart, Worked } from "./start-earlier-work.ts";
import { linearUuid } from "./tracked-work-keys.ts";
import { readsOutsideTickets, type OutsideTicket, type OutsideTicketReader } from "./tracked-work-outside-tickets.ts";
import { isOpen } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** Counted from the start's acceptance; what is not read by then is "not read". */
export const START_JUDGE_LIMITS = Object.freeze({ running: 4, waiting: 100, ms: 10_000 });

export type StartUnreadKind = "connection" | "ticket" | "ticket-not-found" | "blockers" | "description" | "plan" | "plan-link"
  | "plan-not-ready" | "earlier-task" | "earlier-tickets" | "lifts" | "no-time";
type StartUnread = Readonly<{ kind: StartUnreadKind; [detail: string]: string }>;
/** What a judged start could not read; the judge adds causes of its own. */
type JudgedUnread = Readonly<{ kind: string; [detail: string]: string }>;
/** Every reason a ticket has now and every source that could not be read. Nothing is recorded. */
export type StartReasons = Readonly<{
  issue?: Readonly<{ connectionId: string; issueId: string }>;
  /** The key, the current one and the earlier ones. */
  keys: readonly string[];
  status?: WorkflowCategory;
  factsAt: number;
  reasons: readonly StartReason[];
  unread: readonly StartUnread[];
  advisories?: readonly string[];
  /** The ticket's own read did not answer, so keys it had before may be missing. */
  earlierKeysUnknown?: true;
}>;
export type ReadStartReasons = (key: string, signal: AbortSignal, view?: "stops" | "lift") => Promise<StartReasons>;

type Choice = ReturnType<typeof chooseTicketConnection>;
type Chosen = Exclude<Choice, { refusal: string }>;
export type StartReasonsOptions = Readonly<{
  store: () => TrackedWorkStore | undefined;
  choose: (teamKey: string) => Choice;
  github: Pick<GitHubMergeReader, "readPlansNow"> | undefined;
  decisionStops?: ((ticket: Readonly<{ connectionId: string; issueId: string; title: string; updatedAt: string; description: string | null | undefined }>) =>
    { reasons: StartReason[]; advisories: string[] }) | undefined;
  cachedDecisionAdvice?: ((key: string) => string[]) | undefined;
  now?: () => number;
  diagnostics: (message: unknown) => void;
}>;
type Found = { reasons: StartReason[]; unread: StartUnread[] };
type Read = <Value>(cause: StartUnread, work: () => Promise<Value> | Value) => Promise<Value | undefined>;

export function stopText(reason: StartReason): string {
  switch (reason.kind) {
    case "plan-task": return `Waits for ${reason.ticket ?? `task ${reason.task}`} in the plan ${reason.change}`;
    case "blocker": return `Blocked by ${reason.ticket}`;
    case "wait": return `Waits for: ${reason.words}`;
    case "finished": return "The ticket is finished";
    case "design-decision": return reason.words === undefined ? `Against decision ${reason.decisionId}: ${reason.line}`
      : `${JSON.stringify(reason.words)} (${reason.saidAt?.slice(0, 10) ?? reason.decisionId}) conflicts with ${JSON.stringify(reason.line)}`;
  }
}

/** One sentence naming every reason that still holds and where the operator can lift them. */
export function ticketWaitsText(ticket: string, reasons: readonly StartReason[]): string {
  const max = 3999 - " (not dispatched)".length;
  const clauses = reasons.flatMap((reason) => {
    switch (reason.kind) {
      case "blocker": return [`blocked by ${reason.ticket}`];
      case "plan-task": return [`waits for ${reason.ticket ?? `task ${reason.task}`} of its plan`];
      case "wait": return [`waits for ${reason.words}`];
      case "finished": return [];
      case "design-decision": return [stopText(reason)];
    }
  });
  const decisions = reasons.filter(reason => reason.kind === "design-decision");
  if (decisions.length > 0) {
    const suffix = ". Change the ticket or bring the proposed change to the operator.";
    const prefix = `${ticket} can't start yet: `;
    const limit = max - prefix.length - suffix.length;
    const width = Math.max(0, Math.floor(limit / decisions.length / 2) - 32);
    const shorten = (words: string) => words.length > width ? words.slice(0, width) + "…" : words;
    const detail = decisions.map(reason => stopText({ ...reason, line: shorten(reason.line),
      ...(reason.words === undefined ? {} : { words: shorten(reason.words) }) })).join("; ");
    return prefix + detail.slice(0, limit) + suffix;
  }
  return `${ticket} can't start yet: ${clauses.join("; ")}. The operator can let it start under Stops on Operator asks.`.slice(0, max);
}

/** Every holding reason of a saved judgment (including ones lifted at judgment time, so the last look's lifts decide). */
export function holdingReasons(reasons: readonly Readonly<Record<string, string>>[]): StartReason[] {
  return reasons
    .filter((reason) => reason.kind !== "finished")
    .map((reason) => ({ ...Object.fromEntries(Object.entries(reason).filter(([name]) => name !== "liftId" && name !== "liftedBy")), holds: true }) as unknown as StartReason);
}

/** Ends a read with the judgment's time, also one that ignores its signal. */
function within<Value>(signal: AbortSignal, work: Promise<Value>): Promise<Value> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new Error("out of time", { cause: signal.reason }));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

type PlanFetch = Promise<Readonly<{ tasks: readonly PlanTask[]; where: Readonly<{ repository: string; change: string }> }> | undefined>;
type SharedPlanRead = (source: KeelSource, signal: AbortSignal) => PlanFetch;

/** Concurrent judgments on the same plan share one in-flight GitHub read so a burst does not queue behind itself. */
function createSharedPlanRead(github: Pick<GitHubMergeReader, "readPlansNow"> | undefined): SharedPlanRead {
  const inFlight = new Map<string, { promise: PlanFetch; waiters: number; abort: AbortController }>();
  return (source, signal) => {
    if (signal.aborted) return Promise.reject(new Error("out of time", { cause: signal.reason }));
    if (github === undefined) return Promise.reject(new Error("plans are not read on this host"));
    const key = JSON.stringify([source.repository.toLowerCase(), source.changeId, source.ref ?? "HEAD"]);
    let entry = inFlight.get(key);
    if (entry === undefined) {
      const abort = new AbortController();
      const promise: PlanFetch = github.readPlansNow([source], abort.signal).then(([readResult]) => {
        const fetched = readResult!();
        if (fetched.outcome === "failed" && fetched.failure === KEEL_NOT_FOUND) return undefined;
        if (fetched.outcome !== "read") throw new Error(fetched.outcome === "failed" ? fetched.failure : fetched.outcome);
        return { tasks: fetched.snapshot.tasks, where: { repository: source.repository, change: source.changeId } };
      }).finally(() => { if (inFlight.get(key)?.abort === abort) inFlight.delete(key); });
      entry = { promise, waiters: 0, abort };
      inFlight.set(key, entry);
    }
    entry.waiters += 1;
    const current = entry;
    const onAbort = () => {
      if (--current.waiters <= 0) {
        if (inFlight.get(key) === current) inFlight.delete(key);
        current.abort.abort();
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    return within(signal, current.promise).finally(() => { signal.removeEventListener("abort", onAbort); });
  };
}

/** Each fact is read on its own, so one failure never hides a hold that another source shows. */
export function createStartReasons(options: StartReasonsOptions): ReadStartReasons {
  const readPlanFile = createSharedPlanRead(options.github);
  return async (key, signal, view) => {
    const found: Found = { reasons: [], unread: [] };
    const factsAt = (options.now ?? Date.now)();
    const readInto = (into: Found): Read => async <Value>(cause: StartUnread, work: () => Promise<Value> | Value) => {
      try {
        return await within(signal, Promise.resolve().then<Value>(work));
      } catch (error: unknown) {
        into.unread.push(signal.aborted ? { kind: "no-time", source: cause.kind } : cause);
        options.diagnostics(`Whether ${key} may start could not be read (${cause.kind}): ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    };
    const read = readInto(found);
    const cached = () => view === "stops" ? { advisories: options.cachedDecisionAdvice?.(key) ?? [] } : {};
    const chosen = options.choose(key.slice(0, key.lastIndexOf("-")));
    if ("refusal" in chosen) return { keys: [key], factsAt, reasons: [], unread: [{ kind: "connection", why: chosen.refusal }], ...cached() };
    const reading = readOwn(chosen, key, found, read, signal);
    const ticket = await read({ kind: "ticket" }, () => chosen.reader.readTicket(key, signal, true));
    // The plan needs only the ticket's own read, so a slow read of the blockers never costs it.
    const planned: Found = { reasons: [], unread: [] };
    const planning = ticket?.kind === "read" && isOpen(ticket.ticket.status.category)
      ? readPlan(options, readPlanFile, chosen, ticket, [...new Set([key, ticket.ticket.key, ...ticket.earlierKeys])], planned, readInto(planned), signal) : undefined;
    const own = await reading;
    const keys = [...new Set([key, ...own ? [own.key] : [], ...ticket?.kind === "read" ? [ticket.ticket.key, ...ticket.earlierKeys] : []])];
    const directId = view !== undefined && ticket?.kind === "read" ? ticket.issueId : undefined;
    const conflict = directId !== undefined && own !== undefined && own?.issueId !== directId;
    const issueId = conflict ? undefined : own?.issueId ?? directId;
    const issue = issueId === undefined ? {} : { issue: { connectionId: chosen.scope.holder, issueId } };
    if (conflict) found.unread.push({ kind: "ticket" });
    if (ticket?.kind !== "read") return { ...withoutTicket(ticket, own, { ...issue, keys, factsAt }, found),
      ...(ticket?.kind !== "not-found" && (own == null || isOpen(own.category)) ? cached() : {}) };
    const { category } = ticket.ticket.status;
    if (!isOpen(category)) return finished(issue, keys, factsAt, category);
    ownStart(ticket, chosen.scope.holder, own === undefined, found);
    await planning;
    found.reasons.push(...planned.reasons);
    found.unread.push(...planned.unread);
    const decisions = view !== undefined && !conflict && ticket.issueId !== undefined ? options.decisionStops?.({
      connectionId: chosen.scope.holder, issueId: ticket.issueId, ...ticket.ticket, description: ticket.description,
    }) : undefined;
    if (decisions !== undefined) found.reasons.push(...decisions.reasons);
    return { ...issue, keys, factsAt, status: category, ...found,
      ...decisions?.advisories.length ? { advisories: decisions.advisories } : {} };
  };
}

/** What stands when the ticket's own read did not answer. */
function withoutTicket(ticket: Exclude<TicketRead, { kind: "read" }> | undefined, own: OutsideTicket | null | undefined,
  facts: Pick<StartReasons, "issue" | "keys" | "factsAt">, found: Found): StartReasons {
  if (ticket !== undefined) found.unread.push(ticket.kind === "not-found" ? { kind: "ticket-not-found" } : { kind: "ticket", why: ticket.kind });
  if (!own || ticket?.kind === "not-found") return { ...facts, ...found };
  // The blockers' read answered for the ticket itself, so what it says about it stands.
  if (!isOpen(own.category)) return finished(facts, facts.keys, facts.factsAt, own.category);
  descriptionWait(own.descriptionWait, found);
  return { ...facts, status: own.category, ...found, earlierKeysUnknown: true };
}

/** The ticket's own blockers, every page of them, and its issue ID. */
function readOwn({ scope, reader }: Chosen, key: string, found: Found, read: Read, signal: AbortSignal): Promise<OutsideTicket | null | undefined> {
  return read({ kind: "blockers" }, async () => {
    if (!readsOutsideTickets(reader)) throw new Error("the connection reads no blockers");
    const answer = (await reader.readTickets([key], signal)).reads.get(key);
    if (answer?.kind !== "answered" || answer.ticket?.blockedBy === undefined && answer.ticket !== null) throw new Error("blockers not read");
    for (const { issueId, identifier, category } of answer.ticket?.blockedBy ?? []) {
      if (isOpen(category)) found.reasons.push({ kind: "blocker", connectionId: scope.holder, issueId, ticket: identifier, holds: true });
    }
    return answer.ticket;
  });
}

const finished = (issue: Pick<StartReasons, "issue">, keys: readonly string[], factsAt: number, status: WorkflowCategory): StartReasons =>
  ({ ...issue, keys, factsAt, status, reasons: [{ kind: "finished", holds: false }], unread: [] });

function descriptionWait(words: string | null | undefined, found: Found): void {
  if (words === undefined) found.unread.push({ kind: "description" });
  else if (words !== null) found.reasons.push({ kind: "wait", words, where: "description", holds: true });
}

/** What came with the ticket itself: the wait its description starts with, and its blockers when the full read failed. */
function ownStart({ start }: Extract<TicketRead, { kind: "read" }>, connectionId: string, blockersFailed: boolean, found: Found): void {
  descriptionWait(start?.descriptionWait, found);
  if (!blockersFailed) return;
  for (const ticket of start?.blockers ?? []) found.reasons.push({ kind: "blocker", connectionId, ticket, holds: true });
}

/** Only the ticket's own project's plan holds it, found through the link that came with the ticket, on the board or not. */
function planAddress(store: TrackedWorkStore, connectionId: string, project: Extract<TicketRead, { kind: "read" }>["project"]): KeelSource | "none" | "unknown" {
  if (project === null) return "none";
  const item = store.listItems().find((candidate) => candidate.projectRef.connectionId === connectionId
    && ((candidate.canonicalProjectId ?? linearUuid(candidate.projectRef.externalId)) === linearUuid(project.id) || candidate.projectRef.externalId === project.slugId));
  if (item?.keelSource != null) return item.keelSource;
  const { link } = project;
  if (link.keelSource === undefined || link.keelLinkUnreadable === true) return "unknown";
  return link.keelSource ?? "none";
}

async function readPlan({ store, github }: StartReasonsOptions, readPlanFile: SharedPlanRead, { scope, reader }: Chosen,
  ticket: Extract<TicketRead, { kind: "read" }>, keys: readonly string[], found: Found, read: Read, signal: AbortSignal): Promise<void> {
  const plan = await read({ kind: "plan" }, async () => {
    const tracked = store();
    if (tracked === undefined || github === undefined) throw new Error("plans are not read on this host");
    const source = planAddress(tracked, scope.holder, ticket.project);
    if (source === "none") return undefined;
    if (source === "unknown") { found.unread.push({ kind: "plan-link" }); return undefined; }
    return await readPlanFile(source, signal);
  });
  if (plan === undefined) return;
  // Outside the plan's own read: the deadline must not end this while it still writes what it found.
  try {
    for (const held of plan.tasks.filter((task) => task.ticket !== null && keys.includes(task.ticket))) {
      await readTask(plan.tasks, held, { identifier: held.ticket!, category: ticket.ticket.status.category }, plan.where, reader, found, signal);
    }
  } catch (error: unknown) {
    found.unread.push({ kind: "plan", why: error instanceof Error ? error.message : String(error) });
  }
}

type PlanTask = Parameters<typeof planKeelTasks>[0][number];

/** Not ended by the deadline from outside: the read ends itself on the signal and keeps the batches that had come. */
async function readEarlier(asked: readonly string[], reader: Chosen["reader"], found: Found, signal: AbortSignal) {
  if (asked.length === 0) return undefined;
  let reads: Awaited<ReturnType<OutsideTicketReader["readTickets"]>>["reads"] | undefined;
  try {
    if (!readsOutsideTickets(reader)) throw new Error("the connection reads no earlier tickets");
    reads = (await reader.readTickets(asked, signal)).reads;
  } catch (error: unknown) {
    found.unread.push({ kind: "earlier-tickets", why: error instanceof Error ? error.message : String(error) });
  }
  if (signal.aborted && asked.some((identifier) => reads?.get(identifier)?.kind !== "answered")) found.unread.push({ kind: "no-time", source: "earlier-tickets" });
  return reads;
}

/** What holds one plan task that names the ticket. */
async function readTask(tasks: readonly PlanTask[], held: PlanTask, member: KeelMember, where: Readonly<{ repository: string; change: string }>,
  reader: Chosen["reader"], found: Found, signal: AbortSignal): Promise<void> {
    const earlier = earlierTasks(tasks, held.task);
    const asked = earlier.flatMap((task) => task.ticket ?? []);
    const hold = (task: PlanTask) => found.reasons.push({ kind: "plan-task", ...where, task: task.task, ...task.ticket === null ? {} : { ticket: task.ticket }, holds: true });
    // What the plan says by itself stands before Linear is asked about the earlier tickets.
    if (held.waitsFor !== undefined) found.reasons.push({ kind: "wait", words: held.waitsFor, where: "plan", ...where, task: held.task, holds: true });
    const alone = new Map(planKeelTasks(tasks, [member]).tasks.map(({ task, state }) => [task, state]));
    for (const task of earlier) if (task.ticket === null && alone.get(task.task) === "open") hold(task);
    const reads = await readEarlier(asked, reader, found, signal);
    const members = asked.flatMap((identifier): KeelMember[] => {
      const answer = reads?.get(identifier);
      return answer?.kind === "answered" && answer.ticket !== null ? [{ identifier, category: answer.ticket.category }] : [];
    });
    const planned = planKeelTasks(tasks, [member, ...members]);
    const states = new Map(planned.tasks.map(({ task, state }) => [task, state]));
    const open = earlier.filter((task) => states.get(task.task) === "open");
    for (const task of open) if (task.ticket !== null) hold(task);
    const unknown = earlier.filter((task) => states.get(task.task) === "unknown");
    for (const task of unknown) found.unread.push({ kind: "earlier-task", task: task.task });
    if (held.waitsFor === undefined && open.length === 0 && unknown.length === 0 && !planned.ready.includes(held.task)) found.unread.push({ kind: "plan-not-ready", task: held.task });
}

export type Verdict = Readonly<{ answer: "clear" | "waits" | "not-read"; wouldRefuse: boolean | null }>;

/** The one table of answers. `worked` counts when the ticket is in progress or a resumed conversation worked on it. */
export function startVerdict(facts: Pick<StartReasons, "status" | "reasons"> & Readonly<{ unread: readonly JudgedUnread[] }>, worked: Worked): Verdict {
  if (facts.reasons.some(({ kind }) => kind === "finished")) return { answer: "clear", wouldRefuse: false };
  const held = facts.reasons.some(({ holds }) => holds);
  if (held && !facts.unread.some(({ kind }) => kind === "lifts")) {
    // Without a status nothing says whether the ticket is finished or in work.
    if (facts.status === undefined) return { answer: "not-read", wouldRefuse: null };
    if (worked === "yes") return { answer: "waits", wouldRefuse: false };
    return worked === "no" ? { answer: "waits", wouldRefuse: true } : { answer: "not-read", wouldRefuse: null };
  }
  if (!held && facts.unread.length === 0) return { answer: "clear", wouldRefuse: false };
  return { answer: "not-read", wouldRefuse: worked === "yes" ? false : null };
}

type SessionReading = Readonly<{ kind: "ticket"; key: string }> | Readonly<{ kind: "none" | "unknown" }>;
type SessionHistory = Readonly<{ kind: "read"; rows: readonly Readonly<{ reading: SessionReading; firstSeenMs: number }>[] }> | Readonly<{ kind: "unavailable" }>;

/** Sources of work on a ticket before a start, never that start's own. */
export type EarlierWork = Readonly<{
  /** Required: a host without the record says "unread", never that nobody worked. */
  attempts: Readonly<{
    workedOn(start: EarlierStart): Worked;
    sessionWorkedOn(sessionId: string, start: EarlierStart): Worked | undefined;
  }>;
  sessions: Readonly<{
    forTickets(keys: readonly string[]): Readonly<{ kind: "read"; rows: readonly Readonly<{ firstSeenMs: number }>[] }> | Readonly<{ kind: "unavailable" }>;
    forSession(sessionId: string): SessionHistory;
  }>;
  starts: Readonly<{ workedOn(start: EarlierStart): Worked }>;
  /** Pull requests linked to the issue and opened before; asked last, because it spends Linear's budget. */
  pulls(issue: NonNullable<StartReasons["issue"]>, beforeMs: number, signal: AbortSignal): Promise<Worked>;
}>;

/** Whether a resumed conversation worked on any of these keys before the start. */
function sessionWorked(sources: EarlierWork, sessionId: string, start: EarlierStart,
  diagnostics: (message: unknown) => void): Worked {
  let history: SessionHistory = { kind: "unavailable" };
  try {
    history = sources.sessions.forSession(sessionId);
  } catch (error: unknown) {
    diagnostics(error);
  }
  const seen = history.kind === "read" ? history.rows.filter(({ firstSeenMs }) => firstSeenMs < start.beforeMs) : undefined;
  if (seen?.some(({ reading }) => reading.kind === "ticket" && start.keys.includes(reading.key))) return "yes";
  let fromAttempts: Worked | undefined;
  try {
    fromAttempts = sources.attempts.sessionWorkedOn(sessionId, start);
  } catch (error: unknown) {
    diagnostics(error);
    fromAttempts = "unread";
  }
  if (fromAttempts === "yes") return "yes";
  if (seen === undefined) return "unread";
  if (fromAttempts !== undefined) return fromAttempts;
  return seen.some(({ reading }) => reading.kind !== "unknown") ? "no" : "unread";
}

async function earlierWorkFor(sources: EarlierWork, start: StartToJudge, facts: StartReasons, signal: AbortSignal,
  diagnostics: (message: unknown) => void): Promise<Worked> {
  if (facts.status === undefined || !isOpen(facts.status)) return "no";
  const earlier: EarlierStart = { startId: start.startId, attemptId: start.attemptId, keys: facts.keys, beforeMs: start.acceptedMs };
  let worked: Worked = "no";
  if (start.resumeSessionId !== undefined) {
    worked = sessionWorked(sources, start.resumeSessionId, earlier, diagnostics);
    if (worked === "yes") return "yes";
    // A "no" asked under today's key alone proves nothing.
    if (worked === "no" && facts.earlierKeysUnknown) worked = "unread";
  }
  if (facts.status !== "started") return worked;
  const anyWorked = await workedBefore(sources, earlier, facts.issue, signal, diagnostics);
  if (anyWorked === "yes") return "yes";
  if (worked === "unread" || anyWorked === "unread" || facts.earlierKeysUnknown) return "unread";
  return "no";
}

/** One yes is enough; a source that can't tell makes the whole answer "unread", never "no". */
async function workedBefore(sources: EarlierWork, start: EarlierStart, issue: StartReasons["issue"], signal: AbortSignal,
  diagnostics: (message: unknown) => void): Promise<Worked> {
  let unread = false;
  // The host's own records answer at once; only Linear is held to the judgment's time.
  const asks: (() => Worked | Promise<Worked>)[] = [
    () => sources.attempts.workedOn(start),
    () => {
      const seen = sources.sessions.forTickets(start.keys);
      if (seen.kind !== "read") return "unread";
      return seen.rows.some(({ firstSeenMs }) => firstSeenMs < start.beforeMs) ? "yes" : "no";
    },
    () => sources.starts.workedOn(start),
    () => issue === undefined ? "unread" : within(signal, sources.pulls(issue, start.beforeMs, signal)),
  ];
  for (const ask of asks) {
    try {
      const answer = await ask();
      if (answer === "yes") return "yes";
      unread ||= answer === "unread";
    } catch (error: unknown) {
      unread = true;
      diagnostics(error);
    }
  }
  return unread ? "unread" : "no";
}

type LinkReader = Readonly<{ readLinks(issueIds: readonly string[], signal: AbortSignal, keepReserve?: boolean): Promise<ReadonlyMap<string, Readonly<{ outcome: string; snapshot?: Readonly<{ links: readonly Readonly<{ prRef: ExternalRef }>[] }> }>>> }>;

/** A pull request counts when the host has seen when it was opened; one without that time can't tell. */
export function linkedPullsBefore(store: () => TrackedWorkStore | undefined, reader: (connectionId: string) => LinkReader | undefined): EarlierWork["pulls"] {
  return async ({ connectionId, issueId }, beforeMs, signal) => {
    const tracked = store();
    const link = (await reader(connectionId)?.readLinks([issueId], signal, true))?.get(issueId);
    if (tracked === undefined || link?.outcome !== "read") return link?.outcome === "absent" ? "no" : "unread";
    let unread = false;
    for (const { prRef } of link.snapshot?.links ?? []) {
      const [opened] = [...tracked.listObservations("pr-status", prRef), ...tracked.listObservations("merge", prRef)]
        .flatMap(({ confirmed }) => (confirmed?.snapshot as { openedAt?: string } | null | undefined)?.openedAt ?? []);
      if (opened === undefined) unread = true;
      else if (Date.parse(opened) < beforeMs) return "yes";
    }
    return unread ? "unread" : "no";
  };
}

export type StartToJudge = Readonly<{ startId: string; attemptId: string | undefined; ticket: string; acceptedMs: number; resumeSessionId?: string | undefined }>;
export type Judgment = Readonly<{
  answer: Verdict["answer"]; wouldRefuse: boolean | null; factsAt: number;
  /** What holds, and that the ticket is finished. */
  reasons: readonly Readonly<Record<string, string>>[];
  unread: readonly JudgedUnread[];
  /** Kept in memory so a waiting start can recheck lifts right before refusing. */
  issue?: StartReasons["issue"] | undefined;
}>;

const recorded = (reason: StartReason) =>
  Object.fromEntries(Object.entries(reason).filter(([name, value]) => name !== "holds" && value !== undefined)) as Readonly<Record<string, string>>;

type StartJudgeOptions = Readonly<{
  reasons: () => ReadStartReasons | undefined;
  earlier: EarlierWork;
  /** The lifts of one ticket. A throw or missing issue ID marks lifts unread. */
  lifts?: ((issue: NonNullable<StartReasons["issue"]>) => readonly Lift[]) | undefined;
  save: (start: StartToJudge, judgment: Judgment) => void;
  schedule: LeaseScheduler;
  now?: () => number;
  diagnostics: (message: unknown) => void;
}>;

function readLifts(lifts: StartJudgeOptions["lifts"], issue: StartReasons["issue"],
  diagnostics: (message: unknown) => void): readonly Lift[] | "unread" {
  if (issue === undefined) return "unread";
  try {
    return lifts?.(issue) ?? [];
  } catch (error: unknown) {
    diagnostics(error);
    return "unread";
  }
}

async function judgeStart(options: StartJudgeOptions, now: () => number, start: StartToJudge, signal: AbortSignal): Promise<void> {
  const saveUnread = (kind: string) =>
    options.save(start, { answer: "not-read", wouldRefuse: null, factsAt: now(), reasons: [], unread: [{ kind }] });
  if (now() >= start.acceptedMs + START_JUDGE_LIMITS.ms) return saveUnread("no-time");
  const read = options.reasons();
  if (read === undefined) return saveUnread("not-available");
  const facts = await read(start.ticket, signal);
  const missing: JudgedUnread[] = [...facts.unread];
  const lifts = facts.reasons.some(({ holds }) => holds) ? readLifts(options.lifts, facts.issue, options.diagnostics) : [];
  if (lifts === "unread") missing.push({ kind: "lifts" });
  const { left, lifted } = reasonsLeft(facts.reasons, lifts === "unread" ? [] : lifts);
  const worked = left.some(({ holds }) => holds) || missing.length > 0
    ? await earlierWorkFor(options.earlier, start, facts, signal, options.diagnostics) : "no";
  if (worked === "unread") missing.push({ kind: "earlier-work" });
  const reasons = [
    ...left.filter(({ holds, kind }) => holds || kind === "finished").map(recorded),
    ...lifted.map(({ reason, lift }) => ({ ...recorded(reason), liftId: lift.id, liftedBy: lift.by })),
  ];
  options.save(start, {
    ...startVerdict({ ...facts, reasons: left, unread: missing }, worked),
    factsAt: facts.factsAt,
    reasons,
    unread: missing,
    ...(facts.issue === undefined ? {} : { issue: facts.issue }),
  });
}

/** Judges recorded starts, four at a time. A start whose time runs out while it waits is "not read", never dropped. */
export function createStartJudge(options: StartJudgeOptions): (start: StartToJudge) => void {
  const now = options.now ?? Date.now;
  const waiting: { start: StartToJudge; limit: AbortController; cancel: () => void }[] = [];
  let running = 0;
  const unread = (start: StartToJudge, kind: string) =>
    options.save(start, { answer: "not-read", wouldRefuse: null, factsAt: now(), reasons: [], unread: [{ kind }] });
  const next = () => {
    while (running < START_JUDGE_LIMITS.running && waiting.length > 0) {
      const { start, limit, cancel } = waiting.shift()!;
      running += 1;
      void judgeStart(options, now, start, limit.signal).catch((error: unknown) => {
        options.diagnostics(`The start on ${start.ticket} could not be judged: ${error instanceof Error ? error.message : String(error)}`);
        unread(start, "failed");
      }).finally(() => { running -= 1; cancel(); next(); });
    }
  };
  return (start) => {
    if (waiting.length >= START_JUDGE_LIMITS.waiting) return unread(start, "queue-full");
    const limit = new AbortController();
    const cancel = options.schedule(Math.max(0, start.acceptedMs + START_JUDGE_LIMITS.ms - now()), () => {
      limit.abort();
      const at = waiting.findIndex((entry) => entry.limit === limit);
      if (at >= 0) { waiting.splice(at, 1); unread(start, "no-time"); }
    });
    waiting.push({ start, limit, cancel });
    next();
  };
}
