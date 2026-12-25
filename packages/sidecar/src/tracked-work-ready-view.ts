import { orderReadyTasks } from "@cairn/contract/keel";
import type { ExternalRef, StoredSnapshot } from "@cairn/contract/tracked-work";
import type { ProjectDetail, RailEntry, ReadyDoubt, ReadyTicket } from "@cairn/contract/tracked-work-page";
import type { FleetReading } from "./tracked-work-owners.ts";
import { refKey } from "./tracked-work-state.ts";

/** What `ReadyWaits.answer` gives, written here because importing that module would close an import cycle; the compiler compares the two where they meet. */
export type ReadyWaitsAnswer = Readonly<{
  waits: readonly Readonly<{ issueRef: ExternalRef; planKey: string; since: string }>[];
  cannotTell: readonly Readonly<{ issueRef: ExternalRef; planKey: string; reason: ReadyDoubt }>[];
  switchedOff: readonly string[];
  judged: "yes" | "no-plan" | ReadyDoubt;
}>;

type Member = Pick<Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>, "issueRef" | "identifier">;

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
    const identifier = keys.get(refKey(issueRef)) ?? planKey;
    return { issueRef, identifier, task: tasks.get(identifier.toUpperCase()) ?? tasks.get(planKey) ?? null };
  };
  return { readyTickets: [...answer.waits.map(({ issueRef, planKey, since }) => ({ ...named(issueRef, planKey), since })),
    ...answer.cannotTell.map(({ issueRef, planKey, reason }) => ({ ...named(issueRef, planKey), reason }))] };
}

type PageTask = NonNullable<ProjectDetail["keel"]>["tasks"][number];
type Step = NonNullable<ProjectDetail["nextStep"]>;
type NextInput = Readonly<{
  /** The plan and the project's tickets both have a current read. */
  current: boolean;
  keel: ProjectDetail["keel"];
  next: readonly string[];
  /** Undefined when lanes were never set up. */
  answer: ReadyWaitsAnswer | undefined;
  readyTickets: ProjectDetail["readyTickets"];
  /** The member that a plan's ticket key names, in this project or another tracked one. */
  memberOf: (key: string) => Member | undefined;
  /** The uppercase keys that a lane holds, whichever project the ticket belongs to. */
  held: ReadonlySet<string>;
}>;

const NOT_READ = { nextStep: null, noNextStep: { state: "not-read" } } as const;
const KNOWN_STATES: ReadonlySet<PageTask["state"]> = new Set(["done", "in-flight", "ready", "waiting"]);

/** The next step of a project with a plan. It never names a ticket it could not check. */
export function planNextStep({ current, keel, next, answer, readyTickets, memberOf, held }: NextInput): Pick<ProjectDetail, "nextStep" | "noNextStep"> {
  if (!current || keel === null || (answer !== undefined && answer.judged !== "yes")) return NOT_READ;
  const { steps, unjudged } = candidatesOf(keel, answer, readyTickets, memberOf);
  const tasks = keel.tasks.map(({ task, dependsOn, complexity, state }) => ({ task, dependsOn, complexity, finished: state === "done" }));
  const [first] = orderReadyTasks(tasks, new Set([...steps.keys(), ...unjudged]), next);
  if (first !== undefined) return unjudged.has(first.task) ? NOT_READ : { nextStep: { ...steps.get(first.task)!, why: first.why } };
  if (keel.tasks.some(({ state }) => !KNOWN_STATES.has(state))) return NOT_READ;
  const waiting = keel.tasks.find(({ state, ticket }) => {
    const member = ticket ? memberOf(ticket.identifier) : undefined;
    return state === "waiting" && !(ticket && held.has((member?.identifier ?? ticket.identifier).toUpperCase()));
  });
  return waiting === undefined ? { nextStep: null } : { nextStep: null, noNextStep: { state: "nothing-ready", ...waitOf(waiting, keel.tasks) } };
}

/** The ready tickets by task, and the tasks whose ticket could not be judged. */
function candidatesOf(keel: NonNullable<ProjectDetail["keel"]>, answer: NextInput["answer"], readyTickets: NextInput["readyTickets"], memberOf: NextInput["memberOf"]) {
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
  for (const id of reached) if (byId.get(id)!.state === "done") for (const earlier of byId.get(id)!.dependsOn) reached.add(earlier);
  const after = [...reached].filter((id) => byId.get(id)!.state !== "done");
  return { task: waiting.task, after, ...(after.length === 0 && waiting.waitsFor !== undefined ? { event: waiting.waitsFor } : {}) };
}
