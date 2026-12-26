import type { MachineUpdateListMessage } from "./generated/types.ts";

export type MachineUpdateRun = MachineUpdateListMessage["runs"][number];

/**
 * How a machine's update stands. The installer's exit code and the machine's own report may come in any order.
 * The wanted build is enough when no exit code was read; a code other than 0 is a failure whatever the machine
 * reports. `waiting` is exit code 0 with no report since the click.
 */
export function machineUpdateOutcome(
  { state, exitCode, wantedBuild, reportedBuild }: Pick<MachineUpdateRun, "state" | "exitCode" | "wantedBuild" | "reportedBuild">,
): "unfinished" | "waiting" | "updated" | "failed" {
  if (state === "opening" || state === "sending" || state === "running") return "unfinished";
  if (state === "exited" && exitCode !== 0) return "failed";
  if (reportedBuild === wantedBuild) return "updated";
  return state === "exited" && reportedBuild === undefined ? "waiting" : "failed";
}
