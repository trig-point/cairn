import type { MachineUpdateListMessage } from "./generated/types.ts";

export type MachineUpdateRun = MachineUpdateListMessage["runs"][number];

/**
 * How a machine's update stands. The installer's exit code and the machine's own report may come in any order,
 * and both must agree. `waiting` is exit code 0 with no report since the click.
 */
export function machineUpdateOutcome(
  { state, exitCode, wantedBuild, reportedBuild }: Pick<MachineUpdateRun, "state" | "exitCode" | "wantedBuild" | "reportedBuild">,
): "unfinished" | "waiting" | "updated" | "failed" {
  if (state === "opening" || state === "sending" || state === "running") return "unfinished";
  if (state !== "exited" || exitCode !== 0) return "failed";
  if (reportedBuild === undefined) return "waiting";
  return reportedBuild === wantedBuild ? "updated" : "failed";
}
