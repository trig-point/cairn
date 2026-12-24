import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { mayStartNotRead, type LinearTicketRefusal, type MayStartAnswer } from "@cairn/contract";
import { planKeelTasks, walkDependenciesFirst, type KeelMember } from "@cairn/contract/keel";
import { scopeKey, type KeelSource, type RefreshResult, type StoredSnapshot, type TrackedItem } from "@cairn/contract/tracked-work";
import type { LeaseScheduler } from "./lease/index.ts";
import type { chooseTicketConnection, KeelLink, TicketProject } from "./linear-ticket-lookup.ts";
import type { KeptReads } from "./operator-lookup.ts";
import { keelFilePath, type GitHubMergeReader } from "./tracked-work-github.ts";
import { linearUuid } from "./tracked-work-keys.ts";
import { readsOutsideTickets, type OutsideTicketReader } from "./tracked-work-outside-tickets.ts";
import { newestConfirmed } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** The host gives up after this long; the command waits longer, so it hears why. */
export const MAY_START_LIMIT_MS = 10_000;
/** Questions being read at once, whoever asks. */
export const MAY_START_IN_FLIGHT = 4;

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
  /** Undefined when the host reads no GitHub. */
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
      const read = await options.reads.read(chosen.scope, `${key} ${asked}`, async (signal) => {
        try {
          return { value: await answer(options, key, chosen, meter, signal), keep: false };
        } finally {
          running -= 1;
        }
      }, AbortSignal.any([options.shutdown, limit.signal]));
      if (read !== undefined) return read.value;
      return mayStartNotRead(limit.signal.aborted ? "Host ran out of time" : "Host stopped the read");
    } catch (error) {
      options.diagnostics(`Whether a lane may start on ${key} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return mayStartNotRead("Read failed on the host");
    } finally {
      cancel();
    }
  };
}

async function answer({ store, github }: MayStartOptions, key: string, { scope, reader }: Exclude<Choice, { refusal: string }>, meter: Meter, signal: AbortSignal): Promise<MayStartAnswer> {
  const read = await reader.readTicket(key, signal);
  if (read.kind !== "read") return mayStartNotRead(REFUSED[read.kind]);
  const { category } = read.ticket.status;
  if (category === "completed" || category === "canceled") return { kind: "finished" };
  if (category === "started") return { kind: "already-started" };
  if (github === undefined || !readsOutsideTickets(reader)) return mayStartNotRead("Plans are not read on this host");
  const board = meter(() => boardOf(store(), scope.holder, read.project));
  if (board === undefined) return mayStartNotRead("Tracked work is not available");
  const { own, others } = board;
  const judge = (plan: Plan): Promise<MayStartAnswer> | undefined => {
    const held = plan.tasks.find(({ ticket }) => ticket === key || ticket === read.ticket.key);
    return held === undefined ? undefined : judgeTask(plan, held, { identifier: held.ticket!, category }, reader, meter, signal);
  };
  if (own === "unknown") return mayStartNotRead("The project's Keel link names no plan");
  if (typeof own === "object") {
    const [readPlan] = await github.readPlansNow([own], signal);
    const plan = meter(readPlan!);
    if (plan.outcome !== "read") return mayStartNotRead(planFailure(read.ticket.project ?? "", own, plan));
    const judged = judge(plan.snapshot);
    if (judged !== undefined) return judged;
  }
  const placed = others.flatMap(({ project, plan }) => (plan === "unknown" ? [] : [{ project, plan }]));
  const unplaced = others.find(({ plan }) => plan === "unknown");
  // The reason names the plan to repair: while it is unread, no ticket on this connection can be told it is in no plan.
  let unread = unplaced === undefined ? undefined : `Plan of ${unplaced.project}: its Keel link is not read or names no plan`;
  const plans = placed.length === 0 ? [] : await github.readPlansNow(placed.map(({ plan }) => plan), signal);
  for (const [index, readPlan] of plans.entries()) {
    // Parsing a plan holds the event loop, so each one gets a turn of its own.
    await yieldToEventLoop();
    const plan = meter(readPlan);
    if (plan.outcome !== "read") unread ??= planFailure(placed[index]!.project, placed[index]!.plan, plan);
    const judged = plan.outcome === "read" ? judge(plan.snapshot) : undefined;
    if (judged !== undefined) return judged;
  }
  if (unread !== undefined) return mayStartNotRead(unread);
  if (typeof own === "object") return { kind: "not-in-plan", repository: own.repository, ref: own.ref ?? null, file: keelFilePath(own) };
  if (own === "none") return { kind: "project-has-no-plan" };
  return { kind: read.project === null ? "no-project" : "project-not-on-board" };
}

const planFailure = (project: string, source: KeelSource, plan: RefreshResult<"keel">): string =>
  `Plan of ${project}, ${source.repository} ${keelFilePath(source)}: ${plan.outcome === "failed" ? plan.failure : plan.outcome}`;

/** `none` is a project without a plan; `unknown` is one whose Keel link was not read or names no plan. */
type Address = KeelSource | "none" | "unknown";
type OtherPlan = Readonly<{ project: string; plan: Exclude<Address, "none"> }>;

function addressOf(item: TrackedItem, link: KeelLink | null): Address {
  if (item.keelSource != null) return item.keelSource;
  if (link === null || link.keelSource === undefined || link.keelLinkUnreadable === true) return "unknown";
  return link.keelSource ?? "none";
}

/**
 * Where the ticket's own project and every other project of the connection keep their plans. The own link comes with
 * the ticket; the others' come from their last project read. An abandoned project's plan holds no ticket, as on the board.
 */
function boardOf(store: TrackedWorkStore | undefined, connectionId: string, project: TicketProject | null): Readonly<{ own: Address | "not-on-board"; others: readonly OtherPlan[] }> | undefined {
  if (store === undefined) return undefined;
  const items = store.listItems().filter((item) => item.projectRef.connectionId === connectionId);
  const isOwn = ({ canonicalProjectId, projectRef: { externalId } }: TrackedItem) => project !== null
    && ((canonicalProjectId ?? linearUuid(externalId)) === linearUuid(project.id) || externalId === project.slugId);
  const ownItem = items.find(isOwn);
  const own = ownItem === undefined ? "not-on-board" : addressOf(ownItem, project!.link);
  const others = new Map<string, OtherPlan>();
  for (const item of items) {
    if (isOwn(item) || item.abandonment !== null) continue;
    const stored = newestConfirmed(store.listObservations("project", item.projectRef));
    const address = stored?.outcome === "absent" ? "none" : addressOf(item, stored?.snapshot ?? null);
    if (address === "none") continue;
    others.set(address === "unknown" ? item.itemId : idOf(address), { project: stored?.snapshot?.name ?? item.words, plan: address });
  }
  if (typeof own === "object") others.delete(idOf(own));
  return { own, others: [...others.values()] };
}

const idOf = (source: KeelSource): string => scopeKey({ role: "keel", ...source });

/** Asks Linear for every earlier ticket, finished ones too, since one may have been reopened. */
async function judgeTask({ tasks }: Plan, held: Task, member: KeelMember, reader: OutsideTicketReader, meter: Meter, signal: AbortSignal): Promise<MayStartAnswer> {
  const earlier = meter(() => earlierTasks(tasks, held));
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
    if (open !== undefined) return { kind: "waits-for-task", task: open.task, ticket: open.ticket, title: open.title };
    if (held.waitsFor !== undefined) return { kind: "waits-for-event", event: held.waitsFor };
    if (plan.ready.includes(held.task)) return { kind: "ready" };
    const unread = earlier.find(({ task }) => states.get(task) === "unknown");
    return mayStartNotRead(`Earlier ticket ${unread?.ticket ?? held.task} could not be read`);
  });
}

/** Every task `held` depends on, directly or not, in plan order with each one after its own dependencies. */
function earlierTasks(tasks: readonly Task[], held: Task): Task[] {
  const edges = new Map(tasks.map(({ task, dependsOn }) => [task, dependsOn]));
  const chain = new Set<string>();
  walkDependenciesFirst([held.task], edges, (task) => chain.add(task));
  chain.delete(held.task);
  const byId = new Map(tasks.map((task) => [task.task, task]));
  const ordered: Task[] = [];
  walkDependenciesFirst([...edges.keys()], edges, (task) => { if (chain.has(task)) ordered.push(byId.get(task)!); });
  return ordered;
}
