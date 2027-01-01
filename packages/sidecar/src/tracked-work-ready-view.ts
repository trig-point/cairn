import { orderReadyTasks } from "@cairn/contract/keel";
import type { ExternalRef, StoredSnapshot } from "@cairn/contract/tracked-work";
import { KEEL_NOT_READ_WORDS, READY_DOUBT_TEXT, taskReleasesDependents, type NextWhy, type ProjectDetail, type RailEntry, type ReadyDoubt, type ReadyTicket } from "@cairn/contract/tracked-work-page";
import type { FleetReading } from "./tracked-work-owners.ts";
import { refKey } from "./tracked-work-state.ts";

/** A read of the board that the judge took as a reason for doubt; `failure` is null while nothing was tried. */
export type DoubtCause = Readonly<{ itemId: string; read: "project" | "membership" | "keel"; failure: string | null }>;

/** What `ReadyWaits.answer` gives, written here because importing that module would close an import cycle; the compiler compares the two where they meet. */
export type ReadyWaitsAnswer = Readonly<{
  waits: readonly Readonly<{ issueRef: ExternalRef; planKey: string; since: string }>[];
  cannotTell: readonly Readonly<{ issueRef: ExternalRef; planKey: string; reason: ReadyDoubt }>[];
  switchedOff: readonly string[];
  judged: "yes" | "no-plan" | ReadyDoubt;
  causes?: readonly DoubtCause[];
}>;

type Present = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Member = Pick<Present, "issueRef" | "identifier"> & Partial<Pick<Present, "priorityRank" | "category">>;

/** Lanes were never set up when the fleet was read and its only machine, if any, is a host without a connector. */
export const lanesNeverSetUp = (fleet: FleetReading | undefined): boolean =>
  fleet !== undefined && fleet.stamping.size === 0 && [...fleet.notReporting.values()].every(({ reason }) => reason === "host-not-set-up");

export function readyWaitsCount(answer: ReadyWaitsAnswer | undefined): Pick<RailEntry, "readyWaits"> {
  if (answer === undefined) return {};
  const { waits, cannotTell, switchedOff, judged } = answer;
  return { readyWaits: { waiting: waits.length, longestSince: waits[0]?.since ?? null, cannotTell: cannotTell.length,
    notConnected: waits.length + cannotTell.length === 0 ? [] : [...switchedOff], judged } };
}

/** The answer's tickets in its own order, each with its key and its task. A ticket that left the tracked projects goes by the key the plan last used. */
export function readyTicketRows(answer: ReadyWaitsAnswer | undefined, keel: ProjectDetail["keel"], members: readonly Member[]): Pick<ProjectDetail, "readyTickets"> {
  if (answer === undefined) return {};
  const keys = new Map(members.map(({ issueRef, identifier }) => [refKey(issueRef), identifier]));
  const tasks = new Map((keel?.tasks ?? []).flatMap(({ task, ticket }) => (ticket ? [[ticket.identifier.toUpperCase(), task] as const] : [])));
  const named = (issueRef: ExternalRef, planKey: string): Pick<ReadyTicket, "issueRef" | "identifier" | "task"> => {
    // A stored row of a ticket without a plan task keeps its key in lower case.
    const identifier = keys.get(refKey(issueRef)) ?? planKey.toUpperCase();
    return { issueRef, identifier, task: tasks.get(identifier.toUpperCase()) ?? tasks.get(planKey) ?? null };
  };
  return { readyTickets: [...answer.waits.map(({ issueRef, planKey, since }) => ({ ...named(issueRef, planKey), since })),
    ...answer.cannotTell.map(({ issueRef, planKey, reason }) => ({ ...named(issueRef, planKey), reason }))] };
}

type PageTask = NonNullable<ProjectDetail["keel"]>["tasks"][number];
type Step = NonNullable<ProjectDetail["nextStep"]>;
export type OrderInput = Readonly<{
  /** The plan and the project's tickets both have a current read. Without a plan the lane answer alone says whether the tickets do. */
  current: boolean;
  planless: boolean;
  keel: ProjectDetail["keel"];
  next: readonly string[];
  /** Undefined when lanes were never set up. */
  answer: ReadyWaitsAnswer | undefined;
  readyTickets: ProjectDetail["readyTickets"];
  /** The member that a plan's ticket key names, in this project or another tracked one. */
  memberOf: (key: string) => Member | undefined;
}>;
type NextInput = OrderInput & Readonly<{
  /** The uppercase keys that a lane holds, whichever project the ticket belongs to. */
  held: ReadonlySet<string>;
}>;

const NOT_READ = { nextStep: null, noNextStep: { state: "not-read" } } as const;
const KNOWN_STATES: ReadonlySet<PageTask["state"]> = new Set(["done", "in-flight", "ready", "waiting"]);

/** Every ready ticket of a plan in the order to start them, or null when that could not be judged. `step` is null for a ticket that could not be judged itself. */
export function planReadyOrder({ current, planless, keel, next, answer, readyTickets, memberOf }: OrderInput): readonly Readonly<{ task: string | null; why?: NextWhy; step: Step | null; ticket?: string }>[] | null {
  // Without a plan the order is of ready tickets alone, which only the lanes tell.
  if (!current || (keel === null && (!planless || answer === undefined)) || (answer !== undefined && answer.judged !== "yes")) return null;
  const unplanned = unplannedOrder(readyTickets, memberOf, keel !== null);
  if (keel === null) return unplanned;
  const { steps, unjudged } = candidatesOf(keel, answer, readyTickets, memberOf);
  const tasks = keel.tasks.map((entry) => ({ task: entry.task, dependsOn: entry.dependsOn, complexity: entry.complexity, finished: taskReleasesDependents(entry) }));
  const order = orderReadyTasks(tasks, new Set([...steps.keys(), ...unjudged]), next);
  if (order.length === 0 && keel.tasks.some(({ state }) => !KNOWN_STATES.has(state))) return null;
  return [...order.map(({ task, why }) => ({ task, why, step: unjudged.has(task) ? null : steps.get(task)! })), ...unplanned];
}

/** The tickets without a plan task, by priority (none last) and then by key. */
function unplannedOrder(readyTickets: OrderInput["readyTickets"], memberOf: OrderInput["memberOf"], hasPlan: boolean) {
  const rank = (identifier: string): number => {
    const priority = memberOf(identifier)?.priorityRank ?? 0;
    return priority === 0 ? Number.MAX_SAFE_INTEGER : priority;
  };
  return (readyTickets ?? []).filter(({ task, identifier }) => task === null && (!hasPlan || memberOf(identifier)?.category !== "backlog"))
    .sort((left, right) => rank(left.identifier) - rank(right.identifier) || left.identifier.localeCompare(right.identifier, "en", { numeric: true }))
    // One that cannot be judged keeps its place and its key, so it costs the order nothing but its issue.
    .map((row) => ({ task: null, ticket: row.identifier, step: "since" in row ? { issueRef: row.issueRef, identifier: row.identifier } : null }));
}

/** The next step of a project with a plan: the first ticket in order that could be checked, so one that could not hides no later one. */
export function planNextStep(input: NextInput): Pick<ProjectDetail, "nextStep" | "noNextStep"> {
  const { keel, memberOf, held } = input;
  const order = planReadyOrder(input);
  // One ticket without a stored row puts the whole answer in doubt; what the answer does list as waiting is still certain.
  const listed = order ?? (input.answer === undefined ? null : planReadyOrder({ ...input, answer: { ...input.answer, judged: "yes" } }));
  const certain = listed?.find(({ step }) => step !== null);
  if (certain !== undefined) return { nextStep: { ...certain.step!, ...certain.why !== undefined && { why: certain.why } } };
  if (order === null) return listed?.length ? unreadStep(listed[0]!, input) : NOT_READ;
  if (order.length > 0) return unreadStep(order[0]!, input);
  if (keel === null) return { nextStep: null };
  const waiting = keel.tasks.find(({ state, ticket }) => {
    const member = ticket ? memberOf(ticket.identifier) : undefined;
    return state === "waiting" && !(ticket && held.has((member?.identifier ?? ticket.identifier).toUpperCase()));
  });
  return waiting === undefined ? { nextStep: null } : { nextStep: null, noNextStep: { state: "nothing-ready", ...waitOf(waiting, keel.tasks) } };
}

/** Names the ticket that stops the step, with the reason the row or the plan's task already gives. */
function unreadStep({ task, ticket }: Readonly<{ task: string | null; ticket?: string }>, { keel, readyTickets }: NextInput): Pick<ProjectDetail, "nextStep" | "noNextStep"> {
  const row = readyTickets?.find((entry) => task === null ? entry.identifier === ticket : entry.task === task);
  const planned = keel?.tasks.find((entry) => entry.task === task);
  const name = row?.identifier ?? planned?.ticket?.identifier ?? ticket;
  const why = row !== undefined && "reason" in row ? READY_DOUBT_TEXT[row.reason] : planned?.notRead === undefined ? undefined : KEEL_NOT_READ_WORDS[planned.notRead];
  return { nextStep: null, noNextStep: { state: "not-read", ...name === undefined ? {} : { ticket: name }, ...why === undefined ? {} : { why } } };
}

/** The ready tickets by task, and the tasks whose ticket could not be judged. */
function candidatesOf(keel: NonNullable<ProjectDetail["keel"]>, answer: OrderInput["answer"], readyTickets: OrderInput["readyTickets"], memberOf: OrderInput["memberOf"]) {
  const steps = new Map<string, Step>();
  const unjudged = new Set<string>();
  if (answer === undefined) {
    for (const { task, state, ticket } of keel.tasks) {
      const member = state === "ready" && ticket ? memberOf(ticket.identifier) : undefined;
      if (member !== undefined) steps.set(task, { issueRef: member.issueRef, identifier: member.identifier });
      else if (!KNOWN_STATES.has(state) || (state === "ready" && ticket)) unjudged.add(task);
    }
  }
  for (const row of readyTickets ?? []) {
    if (row.task === null) continue;
    if ("since" in row) steps.set(row.task, { issueRef: row.issueRef, identifier: row.identifier });
    else unjudged.add(row.task);
  }
  return { steps, unjudged };
}

/** Every open task directly in the way, seen through finished ones; only with none, its outside event. */
function waitOf(waiting: PageTask, tasks: readonly PageTask[]): Readonly<{ task: string; after: string[]; event?: string }> {
  const byId = new Map(tasks.map((entry) => [entry.task, entry]));
  const reached = new Set(waiting.dependsOn);
  for (const id of reached) if (taskReleasesDependents(byId.get(id)!)) for (const earlier of byId.get(id)!.dependsOn) reached.add(earlier);
  const after = [...reached].filter((id) => !taskReleasesDependents(byId.get(id)!));
  return { task: waiting.task, after, ...(after.length === 0 && waiting.waitsFor !== undefined ? { event: waiting.waitsFor } : {}) };
}
