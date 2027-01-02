import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { MAY_START_LIMIT_MS, mayStartNotRead, type LinearTicketRefusal, type MayStartAnswer, type MayStartTicketFacts } from "@cairn/contract";
import { earlierTasks, planKeelTasks, type KeelMember } from "@cairn/contract/keel";
import { reasonsLeft, type Lift, type StartReason } from "@cairn/contract/lifted-stops";
import { KEEL_NOT_FOUND, scopeKey, type KeelSource, type RefreshResult, type StoredSnapshot, type TrackedItem } from "@cairn/contract/tracked-work";
import type { LeaseScheduler } from "./lease/index.ts";
import type { chooseTicketConnection, KeelLink, ProjectLinkReads, TicketProject, TicketRead } from "./linear-ticket-lookup.ts";
import type { KeptReads } from "./operator-lookup.ts";
import { keelFilePath, type GitHubMergeReader } from "./tracked-work-github.ts";
import { planDoubt, planNames, resolvePlan, ticketNaming, type HasTeam, type PlanDoubt, type TicketNaming } from "./tracked-work-plan-reading.ts";
import { linearUuid } from "./tracked-work-keys.ts";
import { readsOutsideTickets, type OutsideTicketReader } from "./tracked-work-outside-tickets.ts";
import { createStartReasons, stopText, ticketWaitsText, type StartReasonsOptions } from "./tracked-work-judge-start.ts";
import { descriptionWaitOf, judgeReadiness, type ReadinessFacts, type ReadinessVerdict } from "./tracked-work-readiness.ts";
import { keelSourceOf, newestConfirmed } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** Questions waiting for an answer at once, whoever asks. */
const MAY_START_IN_FLIGHT = 4;

type Choice = ReturnType<typeof chooseTicketConnection>;
type Plan = StoredSnapshot<"keel">;
type Task = Plan["tasks"][number];
/** Runs the host's own work, so the caller can charge its time and leave out the waiting. */
export type Meter = <Value>(work: () => Value) => Value;
/** `busy` when too many questions are being read. */
export type MayStart = (key: string, meter: Meter) => Promise<MayStartAnswer | "busy">;

const REFUSED: Readonly<Record<LinearTicketRefusal, string>> = {
  "not-ready": "Linear teams are not read yet",
  "not-connected": "No Linear connection has this team",
  "shared-team": "Two Linear workspaces have this team",
  "not-found": "Linear has no such ticket",
  quota: "Cairn's allowance for single Linear requests is used up",
  failed: "Linear could not be read",
  unavailable: "Linear is not available",
};

const limitWords = (reason: string | undefined): string | undefined => reason === "rate-limited" ? "Linear's rate limit is reached"
  : reason === "hourly-request-budget" || reason === "hourly-points-budget" ? REFUSED.quota : undefined;

export type MayStartOptions = Readonly<{
  store: () => TrackedWorkStore | undefined;
  choose: (teamKey: string) => Choice;
  /** Undefined when the host does not read GitHub. */
  github: Pick<GitHubMergeReader, "readPlansNow"> | undefined;
  /** Only aborts a connection's reads when it changes; no answer is shared or kept. */
  reads: KeptReads<MayStartAnswer>;
  shutdown: AbortSignal;
  schedule: LeaseScheduler;
  diagnostics: (message: unknown) => void;
  hasTeam: HasTeam;
  staleAfterMs: (connectionId: string) => number | null;
  decisionStops?: StartReasonsOptions["decisionStops"];
  lifts?: Readonly<{ list(): readonly Lift[] }> | undefined;
}>;

/** What the operator lifted of this ticket's own reasons, which the judgement takes as done. */
type Lifted = Readonly<{ reasons: readonly StartReason[]; left: readonly StartReason[]; by: Lift }>;

/**
 * Reads the ticket's reasons only when a lift names this key. A ticket asked under a new key after a team move keeps
 * waiting here; the judged start finds its lift by the issue.
 */
async function liftedOf(options: MayStartOptions, key: string, signal: AbortSignal): Promise<Lifted | "not-read" | undefined> {
  try {
    const lifts = options.lifts?.list().filter(({ takenBack }) => takenBack === undefined) ?? [];
    if (!lifts.some(({ subject, ticket }) => subject.kind === "start" && ticket === key)) return undefined;
    // Half the time at most, so the ticket's own hold can still be named. The read answers with what it has by then.
    const half = new AbortController();
    const cancel = options.schedule(MAY_START_LIMIT_MS / 2, () => half.abort());
    const { issue, reasons, unread } = await createStartReasons(options)(key, AbortSignal.any([signal, half.signal])).finally(cancel);
    if (issue === undefined) return "not-read";
    const mine = lifts.filter(({ subject }) => subject.kind === "start" && subject.connectionId === issue.connectionId && subject.issueId === issue.issueId);
    const coversPlan = mine.some(({ reasons }) => reasons.some(({ reason }) =>
      reason.kind === "plan-task" || reason.kind === "wait" && reason.where === "plan"));
    if (coversPlan && unread.some(({ kind, source }) => {
      const missing = kind === "no-time" ? source : kind;
      return missing === "plan" || missing === "plan-link" || missing === "earlier-tickets" || missing === "earlier-task"
        || missing === "ticket" || missing === "ticket-not-found";
    })) return "not-read";
    const { left, lifted } = reasonsLeft(reasons.filter(({ holds }) => holds), mine);
    const by = lifted.at(-1)?.lift;
    return by === undefined ? undefined : { reasons: lifted.map(({ reason }) => reason), left, by };
  } catch (error: unknown) {
    options.diagnostics(error);
    return undefined;
  }
}

/** The ticket's own blockers and description wait, without the lifted ones. */
function unliftedFacts(facts: NonNullable<OwnFacts>, lifted: Lifted): NonNullable<OwnFacts> {
  const blockers = new Set(lifted.reasons.flatMap((reason) => reason.kind === "blocker" ? [reason.ticket] : []));
  const words = new Set(lifted.reasons.flatMap((reason) => reason.kind === "wait" && reason.where === "description" ? [reason.words] : []));
  // What came with the ticket is only the first page of blockers. A lifted one proves that the full read succeeded.
  const open = lifted.left.flatMap((reason) => reason.kind === "blocker" ? [reason.ticket] : []);
  return {
    descriptionWait: facts.descriptionWait != null && words.has(facts.descriptionWait.words) ? null : facts.descriptionWait,
    blockers: blockers.size === 0 ? facts.blockers : open,
  };
}

/** A lifted plan task counts as finished, and a lifted wait of the held task is gone. */
function unliftedPlan(plan: Plan, held: Task, source: KeelSource, lifted: Lifted | undefined): Readonly<{ plan: Plan; held: Task }> {
  const here = (lifted?.reasons ?? []).flatMap((reason) =>
    (reason.kind === "plan-task" || reason.kind === "wait" && reason.where === "plan")
    && reason.repository === source.repository && reason.change === source.changeId ? [reason] : []);
  if (here.length === 0) return { plan, held };
  const done = (task: Task) => here.some((reason) => reason.kind === "plan-task" && reason.task === task.task && (reason.ticket ?? null) === task.ticket);
  const waited = here.some((reason) => reason.kind === "wait" && reason.task === held.task && reason.words === held.waitsFor);
  const { waitsFor, ...unheld } = held;
  const row: Task = waited || waitsFor === undefined ? unheld : held;
  const tasks = plan.tasks.map((task) => task === held ? row : done(task) ? { ...task, ticket: null, checked: true } : task);
  return { plan: { ...plan, tasks }, held: row };
}

/** Answers from the plan and Linear as they are now, never from a stored state, and stores nothing. */
export function createMayStart(options: MayStartOptions): MayStart {
  let running = 0;
  let asked = 0;
  return async (key, meter) => {
    const chosen = options.choose(key.slice(0, key.lastIndexOf("-")));
    if ("refusal" in chosen) return mayStartNotRead(limitWords(chosen.reason) ?? REFUSED[chosen.refusal]);
    if (running >= MAY_START_IN_FLIGHT) return "busy";
    const limit = new AbortController();
    const cancel = options.schedule(MAY_START_LIMIT_MS, () => limit.abort());
    running += 1;
    asked += 1;
    const known: Known = {};
    // Every way out that could not read something answers with the ticket's own hold instead, once that is known.
    const settle = (found: MayStartAnswer) => {
      const resolved = found.kind === "not-read" ? known.hold ?? found : found;
      return known.ticketFacts === undefined ? resolved : { ...resolved, ticketFacts: known.ticketFacts };
    };
    try {
      // The count is part of the key, so a question never joins a read that began before it was asked.
      const read = await options.reads.read(chosen.scope, `${key} ${asked}`, async (signal) => ({ value: await answer(options, key, chosen, meter, signal, known), keep: false }), AbortSignal.any([options.shutdown, limit.signal]));
      if (read !== undefined) return settle(read.value);
      return limit.signal.aborted ? settle(mayStartNotRead("Host ran out of time")) : mayStartNotRead("Host stopped the read");
    } catch (error) {
      options.diagnostics(`Whether a lane may start on ${key} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return settle(mayStartNotRead("Read failed on the host"));
    } finally {
      // Freed with the answer, not when the aborted read ends, so a source that never settles cannot keep the slot.
      running -= 1;
      cancel();
    }
  };
}

async function answer(options: MayStartOptions, key: string, { scope, reader }: Exclude<Choice, { refusal: string }>, meter: Meter, signal: AbortSignal, known: Known): Promise<MayStartAnswer> {
  const read = await reader.readTicket(key, signal, true);
  if (read.kind !== "read") return mayStartNotRead(read.kind === "quota" && read.reason === "rate-limited" ? "Linear's rate limit is reached" : REFUSED[read.kind]);
  if (read.start?.facts !== undefined) known.ticketFacts = read.start.facts;
  const { category } = read.ticket.status;
  if (category === "completed" || category === "canceled") return { kind: "finished" };
  if (read.issueId !== undefined) try {
    const reasons = options.decisionStops?.({ ...read.ticket, description: read.description,
      connectionId: scope.holder, issueId: read.issueId }).reasons.filter(reason => reason.kind === "design-decision" && reason.holds) ?? [];
    if (reasons.length > 0) {
      const lifts = options.lifts?.list().filter(({ subject }) => subject.kind === "start"
        && subject.connectionId === scope.holder && subject.issueId === read.issueId) ?? [];
      const { left } = reasonsLeft(reasons, lifts);
      if (left.length > 0) return { kind: "design-decision", message: ticketWaitsText(key, left) };
    }
  } catch (error) { options.diagnostics(error); return mayStartNotRead("Design decision stops could not be checked"); }
  if (category === "started") return { kind: "already-started" };
  // A ticket in triage is judged by its plan alone, though the page also weighs its own holds on a plan row.
  const own = category === "triage" ? undefined : { descriptionWait: descriptionWaitOf(read.start?.descriptionWait), blockers: read.start?.blockers };
  const lifted = await liftedOf(options, key, signal);
  if (lifted === "not-read") return mayStartNotRead("What was lifted could not be checked");
  const facts = own === undefined || lifted === undefined ? own : unliftedFacts(own, lifted);
  const found = await answerFromPlans(options, key, { scope, reader }, read, facts, meter, signal, known, lifted);
  if (found.kind !== "ready" || lifted === undefined) return found;
  const [left] = lifted.left;
  return left === undefined ? { ...found, lifted: { id: lifted.by.id, by: lifted.by.by } } : mayStartNotRead(stopText(left));
}

/** What the ticket itself says it waits for; undefined for a ticket that is not judged. */
type OwnFacts = Pick<ReadinessFacts, "descriptionWait" | "blockers"> | undefined;
type ReadTicket = Extract<TicketRead, { kind: "read" }>;
type Known = { hold?: MayStartAnswer; ticketFacts?: MayStartTicketFacts };

async function answerFromPlans({ store, github, hasTeam, staleAfterMs, diagnostics }: MayStartOptions, key: string, { scope, reader }: Exclude<Choice, { refusal: string }>, read: ReadTicket, facts: OwnFacts, meter: Meter, signal: AbortSignal, known: Known, lifted: Lifted | undefined): Promise<MayStartAnswer> {
  const { category } = read.ticket.status;
  const board = meter(() => boardOf(store(), scope.holder, read.project));
  if (board === undefined) return mayStartNotRead("Tracked work is not available");
  const { own, ownItem, others } = board;
  // The board judges a ticket without a row only when its project is on the board.
  const judgedAlone = own === "not-on-board" ? undefined : facts;
  if (judgedAlone !== undefined) keepHold(known, judgedAlone);
  if (github === undefined || !readsOutsideTickets(reader) || !readsProjectLinks(reader)) return mayStartNotRead("Plans are not read on this host");
  const keys = new Set([key, read.ticket.key, ...read.earlierKeys]);
  const saved = store();
  if (saved === undefined) return mayStartNotRead("Tracked work is not available");
  const naming = meter(() => ticketNaming(saved.listItems().map(item => ({
    item, evidence: { membership: saved.listObservations("membership", item.projectRef) },
  })), scope.holder, saved.outsideTickets(scope.holder), { now: Date.now(), staleAfterMs: staleAfterMs(scope.holder), hasTeam }));
  const issue = { connectionId: scope.holder, externalId: read.issueId ?? key };
  // Fresh Linear keys can resolve a name the board has not read yet.
  const freshAnswers = new Map<string, ReturnType<typeof naming.named>>();
  const freshNames = { ...naming, named: (name: string) => keys.has(name.toUpperCase()) ? { kind: "issue" as const, issueRef: issue } : freshAnswers.get(name.toUpperCase()) ?? naming.named(name) };
  const judge: Judge = (plan, source) => {
    const resolved = meter(() => resolvePlan(plan, freshNames));
    const [held, second] = plan.tasks.filter((task, index) => task.ticket !== null && (keys.has(task.ticket) || resolved.tasks[index]?.issue?.externalId === issue.externalId));
    if (second !== undefined) return Promise.resolve(mayStartNotRead(`Tasks ${held!.task} and ${second.task} both name this ticket`));
    // A plan row is judged in a project off the board too.
    if (held !== undefined && facts !== undefined) keepHold(known, facts);
    if (held === undefined) return undefined;
    const open = unliftedPlan(plan, held, source, lifted);
    return judgeTask(open.plan, open.held, { identifier: held.ticket!, category }, facts, reader, meter, signal);
  };
  const readPlans = (plans: readonly PlacedPlan[], found?: MayStartAnswer) => judgePlans(plans, github, judge, meter, signal, found);
  const ownPlans = typeof own === "object" ? [{ project: read.ticket.project ?? "", plan: own, item: ownItem }] : [];
  const first = await readPlans(ownPlans);
  if (first.found !== undefined && isHold(first.found)) return first.found;
  const placed = await placeOthers(others, own, reader, signal);
  const second = await readPlans(placed.filter(isPlaced), first.found);
  const { found } = second;
  if (found !== undefined && found.kind !== "ready") return found;
  const unplaced: PlanReading[] = placed.filter(({ plan }) => plan === "unknown" || plan === "deleted")
    .map(({ project, item, plan, failure }): PlanReading => ({ project, item, kind: plan === "deleted" ? "deleted" : "failed", reason: limitWords(failure) ?? (plan === "deleted" ? `Plan of ${project}: the project is deleted in Linear` : `Plan of ${project}: its Keel link is not read or names no plan`) }));
  const ownReading: PlanReading | undefined = first.plans[0] ?? (own === "unknown" ? { project: read.ticket.project ?? "", item: ownItem, kind: "failed", reason: "The project's Keel link names no plan" } : undefined);
  const view = (reading: PlanReading) => planView(reading, saved, issue, freshNames);
  const otherReadings = [...second.plans, ...unplaced];
  const viewsOfPlans = (verdict: MayStartAnswer | undefined) => {
    const ownView = ownReading === undefined ? undefined : view(ownReading);
    const otherViews = otherReadings.map(view);
    const views = [...ownView === undefined ? [] : [ownView], ...otherViews];
    const doubt = planDoubt(ownView?.plan ?? { kind: "clear" }, otherViews.map(({ plan }) => plan), verdict?.kind === "ready", true,
      views.some(({ doubled }) => doubled), views.some(({ unknown }) => unknown));
    return { views, doubt };
  };
  const verdict = await answerPlanDoubt({ viewsOfPlans, found, known, reader, signal, connectionId: scope.holder, hasTeam, diagnostics,
    freshAnswers, readings: [ownReading, ...otherReadings], judge, meter });
  if (verdict !== undefined) return verdict;
  if (own === "unknown") {
    const source = previousPlanAddress(saved, ownItem!);
    return source === "unknown" ? mayStartNotRead("The project's last plan address could not be read") : noPlanAnswer(key, source, read.project, judgedAlone);
  }
  return noPlanAnswer(key, own, read.project, judgedAlone);
}

function previousPlanAddress(store: TrackedWorkStore, item: TrackedItem): KeelSource | "none" | "unknown" {
  const evidence = { project: store.listObservations("project", item.projectRef), keel: store.listObservations("keel", item.projectRef) };
  const previous = planNames(item, evidence).snapshot;
  const last = newestConfirmed(evidence.keel);
  const source = keelSourceOf(item, newestConfirmed(evidence.project)) ?? (previous === null ? undefined : evidence.keel.find(({ confirmed }) => confirmed === last)?.scope);
  return previous !== null && source === undefined ? "unknown" : source ?? "none";
}

/** Every plan is read and none names it: a ticket without a row, judged on its own facts where the board judges it. */
function noPlanAnswer(key: string, own: Exclude<Address, "unknown"> | "not-on-board", project: TicketProject | null, facts: OwnFacts): MayStartAnswer {
  if (facts !== undefined) return answerOf(judgeReadiness({ planTasks: [], planEvents: [], earlierTaskUnread: false, ...facts }), key);
  if (typeof own === "object") return { kind: "not-in-plan", repository: own.repository, ref: own.ref ?? null, file: keelFilePath(own) };
  if (own === "none") return { kind: "project-has-no-plan" };
  return { kind: project === null ? "no-project" : "project-not-on-board" };
}

/** Keeps what the ticket itself says it waits for, for a way out that could not read something. */
function keepHold(known: Known, facts: NonNullable<OwnFacts>): void {
  const verdict = judgeReadiness({ planTasks: [], planEvents: [], earlierTaskUnread: true, ...facts });
  if (verdict.kind === "held") known.hold = heldAnswer(verdict);
}

type Judge = (plan: Plan, source: KeelSource) => Promise<MayStartAnswer> | undefined;

const isHold = ({ kind }: MayStartAnswer): boolean => kind === "waits-for-task" || kind === "waits-for-event" || kind === "waits-for-blocker";

type PlanReading = Readonly<{ project: string; item: TrackedItem | undefined; source?: KeelSource }> & (
  | Readonly<{ kind: "read"; snapshot: Plan }>
  | Readonly<{ kind: "failed" | "deleted"; reason: string }>
  | Readonly<{ kind: "missing" }>
);

function planView(reading: PlanReading, saved: TrackedWorkStore, issue: Readonly<{ connectionId: string; externalId: string }>, naming: TicketNaming) {
  const { project, item, source, kind } = reading;
  const reason = "reason" in reading ? reading.reason : null;
  const evidence = item === undefined ? undefined : { project: saved.listObservations("project", item.projectRef), keel: saved.listObservations("keel", item.projectRef) };
  const previous = item === undefined || evidence === undefined ? undefined : planNames(source === undefined ? item : { ...item, keelSource: source }, evidence);
  const accepted = kind === "read" ? reading.snapshot : kind === "missing" ? null : previous?.snapshot ?? null;
  const resolved = accepted === null ? null : resolvePlan(accepted, naming);
  const knownEmpty = kind === "deleted" || kind === "missing" || previous?.unread === null;
  const names = resolved === null ? knownEmpty ? "not-named" : "unknown"
    : resolved.tasks.some(({ issue: named }) => named?.externalId === issue.externalId && named.connectionId === issue.connectionId) ? "named" : "not-named";
  const plan: PlanDoubt = reason === null ? { kind: "clear" } : { kind: "unread", reason, names };
  return { plan, unknownNames: resolved?.unknown ?? [], unknown: resolved === null ? kind === "failed" && !knownEmpty : resolved.unknown.length > 0,
    doubled: resolved?.tasks.some(({ doubled, issue: named }) => doubled && named?.externalId === issue.externalId && named.connectionId === issue.connectionId) === true,
    reason: reason ?? `Plan of ${project}${source === undefined ? "" : `, ${source.repository} ${keelFilePath(source)}`}: ticket not read` };
}

async function readUnknownNames(names: readonly string[], reader: OutsideTicketReader, signal: AbortSignal, connectionId: string,
  hasTeam: HasTeam, diagnostics: MayStartOptions["diagnostics"], answers: Map<string, ReturnType<ReturnType<typeof ticketNaming>["named"]>>): Promise<string | undefined> {
  let reads: Awaited<ReturnType<OutsideTicketReader["readTickets"]>>["reads"];
  try {
    ({ reads } = await reader.readTickets(names, signal));
  } catch (error) {
    diagnostics(error);
    return "read-error";
  }
  for (const name of names) {
    const answer = reads.get(name);
    if (answer?.kind === "failed" && limitWords(answer.reason) !== undefined) return answer.reason;
    if (answer?.kind !== "answered") continue;
    if (answer.ticket !== null) answers.set(name, { kind: "issue", issueRef: { connectionId, externalId: answer.ticket.issueId } });
    else if (hasTeam(connectionId, name.slice(0, name.lastIndexOf("-")))) answers.set(name, { kind: "no-ticket" });
  }
  return undefined;
}

type PlanViews = Readonly<{ views: ReturnType<typeof planView>[]; doubt: string | null }>;
type PlanDoubtOptions = Readonly<{
  viewsOfPlans: (found: MayStartAnswer | undefined) => PlanViews; found: MayStartAnswer | undefined; known: Known;
  reader: OutsideTicketReader; signal: AbortSignal; connectionId: string; hasTeam: HasTeam; diagnostics: MayStartOptions["diagnostics"];
  freshAnswers: Map<string, ReturnType<TicketNaming["named"]>>; readings: readonly (PlanReading | undefined)[]; judge: Judge; meter: Meter;
}>;

async function answerPlanDoubt({ viewsOfPlans, known, reader, signal, connectionId, hasTeam, diagnostics, freshAnswers, readings, judge, meter, ...initial }: PlanDoubtOptions): Promise<MayStartAnswer | undefined> {
  let { found } = initial;
  let { views, doubt } = meter(() => viewsOfPlans(found));
  const unknown = [...new Set(views.flatMap(({ unknownNames }) => unknownNames.map((name) => name.toUpperCase())))];
  if (doubt === "ticket-not-read" && unknown.length > 0) {
    if (known.hold !== undefined) return known.hold;
    const failure = await readUnknownNames(unknown, reader, signal, connectionId, hasTeam, diagnostics, freshAnswers);
    if (failure !== undefined) return mayStartNotRead(limitWords(failure) ?? views.find(({ unknown }) => unknown)?.reason ?? doubt);
    found = await judgeResolvedPlans(readings, judge, found);
    if (found !== undefined && found.kind !== "ready") return found;
    ({ views, doubt } = meter(() => viewsOfPlans(found)));
  }
  if (doubt !== null) return mayStartNotRead(doubt === "ticket-not-read" ? views.find(({ doubled, unknown }) => doubled || unknown)?.reason ?? doubt : doubt);
  return found;
}

async function judgeResolvedPlans(readings: readonly (PlanReading | undefined)[], judge: Judge, found: MayStartAnswer | undefined): Promise<MayStartAnswer | undefined> {
  for (const reading of readings) {
    if (reading?.kind !== "read") continue;
    const result = await judge(reading.snapshot, reading.source!);
    if (result === undefined) continue;
    if (isHold(result)) return result;
    if (found === undefined || found.kind === "ready") found = result;
  }
  return found;
}

/**
 * What the plans that name the ticket say together with `found`: the first hold, else the first doubt, else ready.
 * `plans` carries each fresh read for the board's doubt rule.
 */
async function judgePlans(plans: readonly PlacedPlan[], github: Pick<GitHubMergeReader, "readPlansNow">, judge: Judge, meter: Meter, signal: AbortSignal, found?: MayStartAnswer): Promise<Readonly<{ found: MayStartAnswer | undefined; plans: readonly PlanReading[] }>> {
  const observed: PlanReading[] = [];
  if (plans.length === 0) return { found, plans: observed };
  const reads = await github.readPlansNow(plans.map(({ plan }) => plan), signal);
  for (const [index, { project, plan: source, item }] of plans.entries()) {
    // Parsing a plan holds the event loop, so each one gets a turn of its own.
    await yieldToEventLoop();
    const plan = meter(reads[index]!);
    const missing = plan.outcome === "failed" && plan.failure === KEEL_NOT_FOUND;
    observed.push(plan.outcome === "read" ? { project, item, source, kind: "read", snapshot: plan.snapshot }
      : missing ? { project, item, source, kind: "missing" } : { project, item, source, kind: "failed", reason: planFailure(project, source, plan) });
    const judged = plan.outcome === "read" ? await judge(plan.snapshot, source) : undefined;
    if (judged === undefined) continue;
    if (isHold(judged)) return { found: judged, plans: observed };
    if (found === undefined || found.kind === "ready") found = judged;
  }
  return { found, plans: observed };
}

const planFailure = (project: string, source: KeelSource, plan: RefreshResult<"keel">): string =>
  `Plan of ${project}, ${source.repository} ${keelFilePath(source)}: ${plan.outcome === "failed" ? plan.failure : plan.outcome}`;

/** `none` is a project without a plan; `unknown` is one whose Keel link was not read or names no plan. */
type Address = KeelSource | "none" | "unknown";
type OtherPlan = Readonly<{ project: string; plan: Exclude<Address, "none"> | "deleted"; item: TrackedItem | undefined; failure?: string }>;
type PlacedPlan = Readonly<{ project: string; plan: KeelSource; item: TrackedItem | undefined }>;
const isPlaced = (other: OtherPlan): other is PlacedPlan => typeof other.plan === "object";

type OtherProject = Readonly<{ project: string; item: TrackedItem; id: string }>;
type ProjectLinkReader = Readonly<{ readProjectLinks(projectIds: readonly string[], signal: AbortSignal): Promise<ProjectLinkReads> }>;
const readsProjectLinks = <Driver extends object>(driver: Driver): driver is Driver & ProjectLinkReader => "readProjectLinks" in driver;

function addressOf(item: TrackedItem, link: KeelLink | null): Address {
  if (item.keelSource != null) return item.keelSource;
  if (link === null || link.keelSource === undefined || link.keelLinkUnreadable === true) return "unknown";
  return link.keelSource ?? "none";
}

/** The other plans, from the links as Linear has them now. A stored link could hide a plan that now holds the ticket. */
async function placeOthers(others: readonly OtherProject[], own: Address | "not-on-board", reader: ProjectLinkReader, signal: AbortSignal): Promise<readonly OtherPlan[]> {
  const asked = others.filter(({ item }) => item.keelSource == null).map(({ id }) => id);
  const reads: ProjectLinkReads = asked.length === 0 ? new Map() : await reader.readProjectLinks(asked, signal);
  const placed = new Map<string, OtherPlan>();
  for (const { project, item, id } of others) {
    const read = reads.get(id);
    const plan = read?.kind === "answered" && read.link === null ? "deleted" : addressOf(item, read?.kind === "answered" ? read.link : null);
    if (plan !== "none") placed.set(typeof plan === "object" ? idOf(plan) : id, { project, plan, item, ...(read?.kind === "failed" ? { failure: read.reason } : {}) });
  }
  if (typeof own === "object") placed.delete(idOf(own));
  return [...placed.values()];
}

/**
 * Where the ticket's own project keeps its plan, from the link that came with the ticket, and the connection's other
 * projects. An abandoned project's plan holds no ticket, as on the board.
 */
function boardOf(store: TrackedWorkStore | undefined, connectionId: string, project: TicketProject | null): Readonly<{ own: Address | "not-on-board"; ownItem: TrackedItem | undefined; others: readonly OtherProject[] }> | undefined {
  if (store === undefined) return undefined;
  const items = store.listItems().filter((item) => item.projectRef.connectionId === connectionId);
  const isOwn = ({ canonicalProjectId, projectRef: { externalId } }: TrackedItem) => project !== null
    && ((canonicalProjectId ?? linearUuid(externalId)) === linearUuid(project.id) || externalId === project.slugId);
  const ownItem = items.find(isOwn);
  const own = ownItem === undefined ? "not-on-board" : addressOf(ownItem, project!.link);
  const others = items.filter((item) => !isOwn(item) && item.abandonment === null).map((item): OtherProject => ({
    project: newestConfirmed(store.listObservations("project", item.projectRef))?.snapshot?.name ?? item.words, item, id: item.canonicalProjectId ?? item.projectRef.externalId }));
  return { own, ownItem, others };
}

const idOf = (source: KeelSource): string => scopeKey({ role: "keel", ...source });

/** Asks Linear for every earlier ticket, finished ones too, since one may have been reopened. */
async function judgeTask({ tasks }: Plan, held: Task, member: KeelMember, facts: OwnFacts, reader: OutsideTicketReader, meter: Meter, signal: AbortSignal): Promise<MayStartAnswer> {
  const earlier = meter(() => earlierTasks(tasks, held.task));
  const keys = earlier.flatMap(({ ticket }) => ticket ?? []);
  const reads = keys.length === 0 ? undefined : (await reader.readTickets(keys, signal)).reads;
  return meter(() => {
    const members = keys.flatMap((identifier): KeelMember[] => {
      const read = reads?.get(identifier);
      return read?.kind === "answered" && read.ticket !== null ? [{ identifier, category: read.ticket.category }] : [];
    });
    const plan = planKeelTasks(tasks, [member, ...members]);
    const states = new Map(plan.tasks.map(({ task, state }) => [task, state]));
    const open = earlier.find(({ task }) => states.get(task) === "open");
    const unread = earlier.find(({ task }) => states.get(task) === "unknown");
    const notReady = !plan.ready.includes(held.task);
    const verdict = judgeReadiness({
      planTasks: open === undefined ? [] : [{ task: open.task, ticket: open.ticket }],
      planEvents: held.waitsFor === undefined ? [] : [held.waitsFor],
      // A ticket in triage is judged by the plan alone.
      ...facts === undefined ? { earlierTaskUnread: notReady, descriptionWait: null, blockers: [] } : { earlierTaskUnread: unread !== undefined || notReady, ...facts },
    });
    const failed = unread?.ticket == null ? undefined : reads?.get(unread.ticket);
    const reason = failed?.kind === "failed" ? failed.reason : undefined;
    return answerOf(verdict, unread?.ticket ?? held.task, open?.title, reason);
  });
}

type Held = Extract<ReadinessVerdict, { kind: "held" }>;

function heldAnswer(verdict: Held, title?: string): MayStartAnswer {
  switch (verdict.by) {
    case "plan-task": return { kind: "waits-for-task", task: verdict.task, ticket: verdict.ticket, title: title! };
    case "plan-event": return { kind: "waits-for-event", event: verdict.event, heldBy: "plan" };
    case "description": return { kind: "waits-for-event", event: verdict.wait, heldBy: "ticket" };
    case "blocker": return { kind: "waits-for-blocker", blockers: [...verdict.blockers] };
  }
}

/** `unread` names the earlier ticket or task that a missing read is about; `title` is that of the open earlier task. */
function answerOf(verdict: ReadinessVerdict, unread: string, title?: string, reason?: string): MayStartAnswer {
  if (verdict.kind === "held") return heldAnswer(verdict, title);
  if (verdict.kind === "ready") return { kind: "ready" };
  if (verdict.missing === "earlier-task") return mayStartNotRead(limitWords(reason) ?? `Earlier ticket ${unread} could not be read`);
  return mayStartNotRead(verdict.missing === "description" ? "The ticket's description could not be read" : "Not all of the ticket's blockers could be read");
}
