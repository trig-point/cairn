import { launchPartsForRow, launchTitleForRow } from "../../../shared/fleet/launchText.ts";
import type { AgentRow } from "../../../shared/fleet/model.js";
import { isReadyWithoutSession } from "../startingAge.ts";

/**
 * Why a rail row cannot be opened, or undefined when it can.
 *
 * Keyed on the row's liveness rather than the absent session alone: a pending row and a
 * starting row both lack a session but reached that reading by different routes.
 */
export function railRowTitle(
  row: Pick<AgentRow, "liveness" | "sessionId" | "inputReady" | "hasWorked">,
): string | undefined {
  if (row.sessionId !== null) {
    return undefined;
  }
  if (row.liveness === "pending") {
    return "spawn acknowledged, no session yet";
  }
  return isReadyWithoutSession(row) ? "idle, no session yet" : "starting, no session yet";
}

/**
 * A rail row shows only the agent's name and status, so where it runs and how it was launched
 * live in the row's hover text: the short launch line first, then the full recorded values.
 * A row that truncates its name passes `name` so the text leads with the full name.
 */
export function railRowHoverTitle(
  row: AgentRow,
  options: Readonly<{ pinned: boolean; opensWithoutSession: boolean; name?: string; machineName?: string }>,
): string {
  const parts = launchPartsForRow(row);
  const machineName = options.machineName ?? row.machine;
  const machine = options.pinned ? `${machineName} (pinned)` : machineName;
  const lines = [
    options.name,
    options.opensWithoutSession ? undefined : railRowTitle(row),
    `${machine} · ${parts.harness} · ${parts.model} · ${parts.effort}`,
    launchTitleForRow(row),
  ];
  return lines.filter((line) => line !== undefined).join("\n");
}
