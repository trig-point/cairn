import type { AgentFeedStatusMessage, MachineUpdateListMessage } from "./generated/types.ts";

/** The host's answer to a close that would end a going update. The page shows it beside "Stop update". */
export const UPDATE_RUNNING_CLOSE = "Update is running. Stop it?";

/** For a machine whose connector types no commands. */
export const CANNOT_RUN_COMMANDS = "Can't run commands";

/** What holds back every machine's update: the host or the gateways move, or the host can't read whether they do. */
export type UpdateHold = "moving" | "move-unknown" | "move-stuck";
const UPDATE_HOLDS: Readonly<Record<UpdateHold, string>> = { "moving": "A move is running", "move-stuck": "Move stuck. Run cairn role-move status", "move-unknown": "Can't tell whether a move is running" };
export const updateHoldReason = (hold: UpdateHold): string => UPDATE_HOLDS[hold];
const isHold = (blocked: MachineUpdateStatus["updateBlocked"]): blocked is UpdateHold => blocked !== undefined && blocked in UPDATE_HOLDS;

export type MachineUpdateRun = MachineUpdateListMessage["runs"][number];
/** How the host's check of an updated machine stands. A failure has a fault, a code and the reason. */
export type MachineUpdateCheck = NonNullable<MachineUpdateRun["check"]>;

/**
 * How a machine's update stands. The installer's exit code and the machine's own report may come in any order.
 * A saved pass wins; otherwise an active run continues and a failed or unstarted installer stays failed.
 * An ended terminal without an exit stays failed until ready; a successful run waits for readiness.
 */
export function machineUpdateOutcome(
  { state, exitCode, wantedBuild, reportedBuild, check }: Pick<MachineUpdateRun, "state" | "exitCode" | "wantedBuild" | "reportedBuild" | "check">,
): "unfinished" | "waiting" | "checking" | "updated" | "failed" {
  if (check?.state === "passed") return "updated";
  if (state === "opening" || state === "sending" || state === "running") return "unfinished";
  if (state === "not-started" || (state === "exited" && exitCode !== 0)) return "failed";
  if (check?.state === "checking") return "checking";
  if (check?.state === "failed") return "failed";
  if (reportedBuild === wantedBuild) {
    return "updated";
  }
  return state === "exited" && reportedBuild === undefined ? "waiting" : "failed";
}

/** How a machine's update stands, in a few words. */
export function updateLine(run: MachineUpdateRun): string {
  switch (machineUpdateOutcome(run)) {
    case "unfinished":
    case "waiting": return "Updating";
    case "checking": return run.check?.reason ?? "Checking";
    case "updated": return run.check?.reason === undefined ? "Updated" : `Updated. ${run.check.reason}`;
    case "failed":
      if (run.check?.state === "failed") return run.check.reason ?? "Check failed";
      if (run.state === "not-started") return "Update did not start";
      if (run.exitCode === undefined) return run.state === "ended" || run.state === "exited" ? "Terminal closed early" : "Update failed";
      return run.exitCode === 0 ? `Still on build ${run.reportedBuild?.slice(0, 7) ?? "unknown"}` : `Update failed (code ${String(run.exitCode)})`;
  }
}

/** The host's reason for a run that failed. A machine with no folder for terminals can still be updated by hand. */
export function updateReason(run: MachineUpdateRun, hasCommand: boolean): string | undefined {
  // The check's reason is the line itself.
  if (run.check?.state === "failed") return undefined;
  if (run.note !== "Folder is invalid") return run.note;
  return hasCommand ? "Copy the command and run it on that machine" : undefined;
}

export type MachineUpdateStatus = Readonly<{
  [Key in "updateCommand" | "updateBlocked" | "unavailable" | "hostUpdate"]?: AgentFeedStatusMessage[Key] | undefined;
}>;

type MachineUpdateStanding =
  | Readonly<{ kind: "host"; text: string }>
  | Readonly<{ kind: "updating" }>
  | Readonly<{ kind: "checking" }>
  | Readonly<{ kind: "updated" }>
  | Readonly<{ kind: "offer"; offered: boolean; failure?: MachineUpdateRun }>;

/** Whether the check alone can be run again. Installing the same build once more would repair nothing. */
export const checkOffered = (run: MachineUpdateRun): boolean =>
  machineUpdateOutcome(run) === "failed" && run.check?.state === "failed";

const isGoing = (outcome: ReturnType<typeof machineUpdateOutcome>): boolean => outcome === "unfinished" || outcome === "checking";

/** The reason beside a machine whose update has to be copied. An unconnected machine's own state says why. */
export function updateBlockedReason({ updateBlocked, unavailable }: MachineUpdateStatus): string | undefined {
  if (updateBlocked === "mac-password") return "Needs the Mac password";
  if (isHold(updateBlocked)) return updateHoldReason(updateBlocked);
  return updateBlocked === "no-terminal" && unavailable === undefined ? CANNOT_RUN_COMMANDS : undefined;
}

/** Whether the host offers this machine an update at all, by button or by command. */
export function updateOffered(machine: MachineUpdateStatus, run: MachineUpdateRun | undefined): boolean {
  if (machine.updateCommand === undefined || machine.updateBlocked === "updating" || isHold(machine.updateBlocked)) return false;
  // A page's own list of runs can be ahead of the machine's status.
  return run === undefined || !isGoing(machineUpdateOutcome(run));
}

/**
 * A failed update goes once the host has no update for its machine, as after an update by the copied command.
 * A failed check stays: its machine is on the wanted build, so the host has nothing for it.
 */
export function isFailureOver(run: MachineUpdateRun, machine: MachineUpdateStatus | undefined): boolean {
  return machineUpdateOutcome(run) === "failed" && run.check === undefined && machine?.updateCommand === undefined
    && !(run.state === "exited" && run.exitCode !== undefined && run.exitCode !== 0 && run.reportedBuild === run.wantedBuild);
}

/** What a machine's update line says, from its status and its latest run. Undefined for no line. */
export function machineUpdateStanding(machine: MachineUpdateStatus, run: MachineUpdateRun | undefined): MachineUpdateStanding | undefined {
  if (machine.hostUpdate !== undefined) {
    const { build, updateFirst, unchecked } = machine.hostUpdate;
    const text = updateFirst === undefined ? `Update available ${build.slice(0, 7)}` : `Update ${updateFirst.join(", ")} first`;
    return { kind: "host", text: unchecked === undefined ? text : `${text}, ${unchecked.join(", ")} not checked` };
  }
  const outcome = run === undefined ? undefined : machineUpdateOutcome(run);
  if (outcome === "checking") return { kind: "checking" };
  // A refused machine sends no report, so its waiting run gives way to the command.
  if (machine.updateBlocked === "updating" || outcome === "unfinished"
    || (outcome === "waiting" && machine.unavailable !== "version-mismatch")) return { kind: "updating" };
  const offered = updateOffered(machine, run);
  const failure = run !== undefined && outcome === "failed" && !isFailureOver(run, machine) ? run : undefined;
  // It has an update that a move holds back, so its line says why.
  const isHeld = isHold(machine.updateBlocked);
  if (outcome === "updated" && !offered && !isHeld) return { kind: "updated" };
  if (failure === undefined && !offered && !isHeld) return undefined;
  return { kind: "offer", offered, ...(failure === undefined ? {} : { failure }) };
}

/** The same standing as one sentence, for a reader without the page's buttons. */
export function machineUpdateLine(machine: MachineUpdateStatus, run: MachineUpdateRun | undefined): string | undefined {
  const standing = machineUpdateStanding(machine, run);
  if (standing === undefined) return undefined;
  if (standing.kind === "host") return standing.text;
  if (standing.kind === "checking") return run === undefined ? "Checking" : updateLine(run);
  if (standing.kind !== "offer") return standing.kind === "updating" ? "Updating" : run === undefined ? "Updated" : updateLine(run);
  const { failure } = standing;
  const parts = [
    ...(failure === undefined ? [] : [updateLine(failure), updateReason(failure, standing.offered)]),
    updateBlockedReason(machine),
  ].filter(part => part !== undefined);
  return parts.length === 0 ? "Update available" : parts.join(", ");
}
