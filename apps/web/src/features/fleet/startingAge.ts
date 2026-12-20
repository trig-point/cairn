import { isReadyWithoutSession, isRunningWithoutSession } from "@cairn/contract";
import { formatQuietAge } from "../../shared/chromeFormat.ts";
import type { AgentRow } from "../../shared/fleet/model.js";

export const startingStuckThresholdSeconds = 120;

type StartingAgeRow = Pick<AgentRow, "liveness" | "startingSeconds" | "inputReady" | "hasWorked">;

export { displayedLiveness, isReadyWithoutSession, isRunningWithoutSession } from "@cairn/contract";

export function startingAgeText(row: StartingAgeRow): string {
  if (row.liveness !== "starting") {
    return "";
  }
  if (isRunningWithoutSession(row)) {
    return "no session";
  }
  if (isReadyWithoutSession(row)) {
    return "no session yet";
  }
  if (row.startingSeconds === null || row.startingSeconds === undefined) {
    return "starting age unavailable";
  }
  return `starting for ${formatQuietAge(row.startingSeconds)}`;
}

/**
 * A ready agent with no session is at its prompt, not stuck: Codex reports its session only on
 * the first turn, so an unprompted Codex launch stays sessionless indefinitely (CAI-1947).
 */
export function isStartingAgentStuck(row: StartingAgeRow): boolean {
  return row.liveness === "starting"
    && row.inputReady !== true
    && !isRunningWithoutSession(row)
    && row.startingSeconds !== null
    && row.startingSeconds !== undefined
    && row.startingSeconds >= startingStuckThresholdSeconds;
}
