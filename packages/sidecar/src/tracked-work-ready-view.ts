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
