import { machineUpdateOutcome, type MachineUpdateRun } from "@cairn/contract";

/** How a machine's update stands, in a few words. */
export function updateLine(run: MachineUpdateRun): string {
  switch (machineUpdateOutcome(run)) {
    case "unfinished":
    case "waiting": return "Updating";
    case "updated": return "Updated";
    case "failed":
      if (run.state === "not-started") return "Update did not start";
      if (run.exitCode === undefined) return run.state === "ended" || run.state === "exited" ? "Terminal closed early" : "Update failed";
      return run.exitCode === 0 ? `Still on build ${run.reportedBuild?.slice(0, 7) ?? "unknown"}` : `Update failed (code ${String(run.exitCode)})`;
  }
}

/** The host's reason for a run that failed. A machine with no folder for terminals can still be updated by hand. */
export function updateReason(run: MachineUpdateRun, hasCommand: boolean): string | undefined {
  // As after an install by hand.
  if (machineUpdateOutcome(run) === "failed" && run.reportedBuild === run.wantedBuild) return "Machine is on the new build";
  if (run.note !== "Folder is invalid") return run.note;
  return hasCommand ? "Copy the command and run it on that machine" : undefined;
}
