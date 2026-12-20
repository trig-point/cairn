import type { AgentRow } from "../../shared/fleet/model.js";

export interface PreSessionTarget {
  readonly to: "/agents/on/$nodeId/$agentId";
  readonly params: { readonly nodeId: string; readonly agentId: string };
  readonly search: { readonly occurrence: string };
}

/**
 * Where a row with no session yet can still be opened, or null when it cannot.
 *
 * The launch is required because the pre-session page refuses an absent or empty occurrence,
 * so a row without one would navigate straight into that refusal (CAI-1894).
 */
export function preSessionTarget(row: AgentRow): PreSessionTarget | null {
  if (row.sessionId !== null) {
    return null;
  }
  const occurrence = row.occurrenceId;
  if (occurrence === undefined || occurrence.length === 0) {
    return null;
  }
  // The terminal id addresses the agent; the pane id names where it is drawn.
  return {
    to: "/agents/on/$nodeId/$agentId",
    params: { nodeId: row.machine, agentId: row.id },
    search: { occurrence },
  };
}

/**
 * Opens a row that has no session yet, and does nothing for one that cannot be opened.
 *
 * The pages share this so the route shape lives beside the guard that decides it.
 */
export function preSessionNavigator(
  navigate: (target: PreSessionTarget) => void,
): (row: AgentRow) => void {
  return (row) => {
    const target = preSessionTarget(row);
    if (target === null) {
      return;
    }
    navigate(target);
  };
}
