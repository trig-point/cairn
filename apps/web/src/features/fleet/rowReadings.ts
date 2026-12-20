import type { AgentRow } from "../../shared/fleet/model.ts";

/** The label of the group that holds agents with no orchestrator. */
export const NO_ORCHESTRATOR_LABEL = "no orchestrator";

/** An orphaned group names the parent it lost, so it never reads as that parent being live. */
export function groupHeaderName(orchestrator: Pick<AgentRow, "name" | "isOrphanedParent">): string {
  return orchestrator.isOrphanedParent === true ? `orphaned: ${orchestrator.name}` : orchestrator.name;
}

/** A wall-clock time for a fleet reading: HH:MM as given, or an ISO time in the viewer's zone. */
export function railClockTime(timestamp: string | null): string {
  if (timestamp === null) {
    return "time unavailable";
  }

  if (/^\d{2}:\d{2}$/u.test(timestamp)) {
    return timestamp;
  }

  const parsedTimestamp = new Date(timestamp);
  if (Number.isNaN(parsedTimestamp.getTime())) {
    return timestamp;
  }

  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(parsedTimestamp);
}

/** What a row on a feed that is not live shows in place of its age. */
export function feedAsOfText(asOf: string | null): string {
  return `as of ${railClockTime(asOf)}`;
}

/** The sentence under a starting agent that has had no terminal for too long. */
export function stuckStartingText(row: Pick<AgentRow, "machine">): string {
  return `No terminal for this agent on ${row.machine}; it may have been closed outside Cairn.`;
}
