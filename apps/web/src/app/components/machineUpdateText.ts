import { machineUpdateOutcome, type MachineUpdateRun } from "@cairn/contract";
import { runLine } from "../pages/askCommandModel.ts";

/** How a machine's update stands, in one line. `away` is a machine that is not connected, as while its connector restarts. */
export function updateLine(run: MachineUpdateRun, away = false): string {
  switch (machineUpdateOutcome(run)) {
    case "unfinished":
      if (away) return "Waiting for the machine to come back";
      return run.state === "running" ? "Answer any question in the terminal" : runLine(run);
    case "waiting": return "Waiting for the machine's report";
    case "updated": return "Updated";
    case "failed":
      if (run.state !== "exited" || run.exitCode === undefined) return runLine(run);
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
