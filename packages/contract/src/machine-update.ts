import type { MachineUpdateListMessage } from "./generated/types.ts";

/** The host's answer to a close that would end a going update. The page shows it beside "Stop update". */
export const UPDATE_RUNNING_CLOSE = "Update is running. Stop it?";

export type MachineUpdateRun = MachineUpdateListMessage["runs"][number];

/**
 * How a machine's update stands. The installer's exit code and the machine's own report may come in any order.
 * A machine that reports the wanted build is updated, however the run ended. `waiting` is exit code 0 with no
 * report since the click.
 */
export function machineUpdateOutcome(
  { state, exitCode, wantedBuild, reportedBuild }: Pick<MachineUpdateRun, "state" | "exitCode" | "wantedBuild" | "reportedBuild">,
): "unfinished" | "waiting" | "updated" | "failed" {
  if (state === "opening" || state === "sending" || state === "running") return "unfinished";
  if (reportedBuild === wantedBuild) return "updated";
  if (state === "exited" && exitCode !== 0) return "failed";
  return state === "exited" && reportedBuild === undefined ? "waiting" : "failed";
}
