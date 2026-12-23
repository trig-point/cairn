import { isReadyWithoutSession, isRunningWithoutSession } from "@cairn/contract";
import { formatQuietAge } from "../../shared/chromeFormat.ts";
import type { AgentRow } from "../../shared/fleet/model.js";

type StartingAgeRow = Pick<AgentRow, "liveness" | "startingSeconds" | "inputReady" | "hasWorked">;

export { displayedLiveness, isReadyWithoutSession, isRunningWithoutSession, isStartingAgentStuck, startingStuckThresholdSeconds } from "@cairn/contract";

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
