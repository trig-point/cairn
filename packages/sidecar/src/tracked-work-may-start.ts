import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { MAY_START_LIMIT_MS, mayStartNotRead, type LinearTicketRefusal, type MayStartAnswer } from "@cairn/contract";
import { earlierTasks, planKeelTasks, type KeelMember } from "@cairn/contract/keel";
import { KEEL_NOT_FOUND, scopeKey, type KeelSource, type RefreshResult, type StoredSnapshot, type TrackedItem } from "@cairn/contract/tracked-work";
import type { LeaseScheduler } from "./lease/index.ts";
import type { chooseTicketConnection, KeelLink, ProjectLinkReads, TicketProject, TicketRead } from "./linear-ticket-lookup.ts";
import type { KeptReads } from "./operator-lookup.ts";
import { keelFilePath, type GitHubMergeReader } from "./tracked-work-github.ts";
import { linearUuid } from "./tracked-work-keys.ts";
import { readsOutsideTickets, type OutsideTicketReader } from "./tracked-work-outside-tickets.ts";
import { descriptionWaitOf, judgeReadiness, type ReadinessFacts, type ReadinessVerdict } from "./tracked-work-readiness.ts";
import { newestConfirmed } from "./tracked-work-state.ts";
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
  quota: "Linear's hourly limit is reached",
  failed: "Linear could not be read",
  unavailable: "Linear is not available",
};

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
}>;

/** Answers from the plan and Linear as they are now, never from a stored state, and stores nothing. */
export function createMayStart(options: MayStartOptions): MayStart {
  let running = 0;
  let asked = 0;
  return async (key, meter) => {
    const chosen = options.choose(key.slice(0, key.lastIndexOf("-")));
    if ("refusal" in chosen) return mayStartNotRead(REFUSED[chosen.refusal]);
    if (running >= MAY_START_IN_FLIGHT) return "busy";
    const limit = new AbortController();
    const cancel = options.schedule(MAY_START_LIMIT_MS, () => limit.abort());
    running += 1;
    asked += 1;
    try {
      // The count is part of the key, so a question never joins a read that began before it was asked.
      const read = await options.reads.read(chosen.scope, `${key} ${asked}`, async (signal) => ({ value: await answer(options, key, chosen, meter, signal), keep: false }), AbortSignal.any([options.shutdown, limit.signal]));
      if (read !== undefined) return read.value;
      return mayStartNotRead(limit.signal.aborted ? "Host ran out of time" : "Host stopped the read");
    } catch (error) {
      options.diagnostics(`Whether a lane may start on ${key} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return mayStartNotRead("Read failed on the host");
    } finally {
      // Freed with the answer, not when the aborted read ends, so a source that never settles cannot keep the slot.
      running -= 1;
      cancel();
    }
  };
}

async function answer(options: MayStartOptions, key: string, { scope, reader }: Exclude<Choice, { refusal: string }>, meter: Meter, signal: AbortSignal): Promise<MayStartAnswer> {
  const read = await reader.readTicket(key, signal, true);
  if (read.kind !== "read") return mayStartNotRead(REFUSED[read.kind]);
  const { category } = read.ticket.status;
  if (category === "completed" || category === "canceled") return { kind: "finished" };
  if (category === "started") return { kind: "already-started" };
  // The board does not judge a ticket in triage, so its own holds are left out.
  const own = category === "triage" ? undefined : { descriptionWait: descriptionWaitOf(read.start?.descriptionWait), blockers: read.start?.blockers };
  return answerFromPlans(options, key, { scope, reader }, read, own, meter, signal);
}

/** What the ticket itself says it waits for; undefined for a ticket that is not judged. */
type OwnFacts = Pick<ReadinessFacts, "descriptionWait" | "blockers"> | undefined;
type ReadTicket = Extract<TicketRead, { kind: "read" }>;

async function answerFromPlans({ store, github }: MayStartOptions, key: string, { scope, reader }: Exclude<Choice, { refusal: string }>, read: ReadTicket, facts: OwnFacts, meter: Meter, signal: AbortSignal): Promise<MayStartAnswer> {
  const { category } = read.ticket.status;
  if (github === undefined || !readsOutsideTickets(reader) || !readsProjectLinks(reader)) return mayStartNotRead("Plans are not read on this host");
  const board = meter(() => boardOf(store(), scope.holder, read.project));
  if (board === undefined) return mayStartNotRead("Tracked work is not available");
  const { own, others } = board;
  // The board judges a ticket without a row only when its project is on the board.
  const judgedAlone = own === "not-on-board" ? undefined : facts;
  // It holds such a ticket on its own facts, whatever could not be read around it.
  const unreadable = (found: MayStartAnswer): MayStartAnswer => {
    if (found.kind !== "not-read" || judgedAlone === undefined) return found;
    const verdict = judgeReadiness({ planTasks: [], planEvents: [], earlierTaskUnread: true, ...judgedAlone });
    return verdict.kind === "held" ? heldAnswer(verdict) : found;
  };
  if (own === "unknown") return unreadable(mayStartNotRead("The project's Keel link names no plan"));
  const keys = new Set([key, read.ticket.key, ...read.earlierKeys]);
  const judge: Judge = (plan) => {
    const [held, second] = plan.tasks.filter(({ ticket }) => ticket !== null && keys.has(ticket));
    if (second !== undefined) return Promise.resolve(mayStartNotRead(`Tasks ${held!.task} and ${second.task} both name this ticket`));
    return held === undefined ? undefined : judgeTask(plan, held, { identifier: held.ticket!, category }, facts, reader, meter, signal);
  };
  const readPlans = (plans: readonly PlacedPlan[]) => judgePlans(plans, github, judge, meter, signal);
  const ownPlans = typeof own === "object" ? [{ project: read.ticket.project ?? "", plan: own }] : [];
  const judged = await readPlans(ownPlans);
  if (judged !== undefined) return unreadable(judged);
  const placed = await placeOthers(others, own, reader, signal);
  const elsewhere = await readPlans(placed.filter(isPlaced));
  if (elsewhere !== undefined) return unreadable(elsewhere);
  const unplaced = placed.find(({ plan }) => plan === "unknown");
  // The reason names the plan to repair: while it is unread, no ticket on this connection can be told it is in no plan.
  if (unplaced !== undefined) return unreadable(mayStartNotRead(`Plan of ${unplaced.project}: its Keel link is not read or names no plan`));
  // Every plan is read and none names it: a ticket without a row, judged on its own facts.
  if (judgedAlone !== undefined) return answerOf(judgeReadiness({ planTasks: [], planEvents: [], earlierTaskUnread: false, ...judgedAlone }), key);
  if (typeof own === "object") return { kind: "not-in-plan", repository: own.repository, ref: own.ref ?? null, file: keelFilePath(own) };
  if (own === "none") return { kind: "project-has-no-plan" };
  return { kind: read.project === null ? "no-project" : "project-not-on-board" };
}

type Judge = (plan: Plan) => Promise<MayStartAnswer> | undefined;

/** The answer of the first plan that holds the ticket, else `not-read` for the first unread plan, else undefined. */
async function judgePlans(plans: readonly PlacedPlan[], github: Pick<GitHubMergeReader, "readPlansNow">, judge: Judge, meter: Meter, signal: AbortSignal): Promise<MayStartAnswer | undefined> {
  if (plans.length === 0) return undefined;
  const reads = await github.readPlansNow(plans.map(({ plan }) => plan), signal);
  let unread: string | undefined;
  for (const [index, { project, plan: source }] of plans.entries()) {
    // Parsing a plan holds the event loop, so each one gets a turn of its own.
    await yieldToEventLoop();
    const plan = meter(reads[index]!);
    const missing = plan.outcome === "failed" && plan.failure === KEEL_NOT_FOUND;
    if (plan.outcome !== "read" && !missing) unread ??= planFailure(project, source, plan);
    const judged = plan.outcome === "read" ? judge(plan.snapshot) : undefined;
    if (judged !== undefined) return judged;
  }
  return unread === undefined ? undefined : mayStartNotRead(unread);
}

const planFailure = (project: string, source: KeelSource, plan: RefreshResult<"keel">): string =>
  `Plan of ${project}, ${source.repository} ${keelFilePath(source)}: ${plan.outcome === "failed" ? plan.failure : plan.outcome}`;

/** `none` is a project without a plan; `unknown` is one whose Keel link was not read or names no plan. */
type Address = KeelSource | "none" | "unknown";
type OtherPlan = Readonly<{ project: string; plan: Exclude<Address, "none"> }>;
type PlacedPlan = Readonly<{ project: string; plan: KeelSource }>;
const isPlaced = (other: OtherPlan): other is PlacedPlan => other.plan !== "unknown";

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
    const plan = read?.kind === "answered" && read.link === null ? "none" : addressOf(item, read?.kind === "answered" ? read.link : null);
    if (plan !== "none") placed.set(plan === "unknown" ? id : idOf(plan), { project, plan });
  }
  if (typeof own === "object") placed.delete(idOf(own));
  return [...placed.values()];
}

/**
 * Where the ticket's own project keeps its plan, from the link that came with the ticket, and the connection's other
 * projects. An abandoned project's plan holds no ticket, as on the board.
 */
function boardOf(store: TrackedWorkStore | undefined, connectionId: string, project: TicketProject | null): Readonly<{ own: Address | "not-on-board"; others: readonly OtherProject[] }> | undefined {
  if (store === undefined) return undefined;
  const items = store.listItems().filter((item) => item.projectRef.connectionId === connectionId);
  const isOwn = ({ canonicalProjectId, projectRef: { externalId } }: TrackedItem) => project !== null
    && ((canonicalProjectId ?? linearUuid(externalId)) === linearUuid(project.id) || externalId === project.slugId);
  const ownItem = items.find(isOwn);
  const own = ownItem === undefined ? "not-on-board" : addressOf(ownItem, project!.link);
  const others = items.filter((item) => !isOwn(item) && item.abandonment === null).map((item): OtherProject => ({
    project: newestConfirmed(store.listObservations("project", item.projectRef))?.snapshot?.name ?? item.words, item, id: item.canonicalProjectId ?? item.projectRef.externalId }));
  return { own, others };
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
    return answerOf(verdict, unread?.ticket ?? held.task, open?.title);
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
function answerOf(verdict: ReadinessVerdict, unread: string, title?: string): MayStartAnswer {
  if (verdict.kind === "held") return heldAnswer(verdict, title);
  if (verdict.kind === "ready") return { kind: "ready" };
  if (verdict.missing === "earlier-task") return mayStartNotRead(`Earlier ticket ${unread} could not be read`);
  return mayStartNotRead(verdict.missing === "description" ? "The ticket's description could not be read" : "Not all of the ticket's blockers could be read");
}
