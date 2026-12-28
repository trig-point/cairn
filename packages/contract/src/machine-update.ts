import type { AgentFeedStatusMessage, MachineUpdateListMessage } from "./generated/types.ts";

/** The host's answer to a close that would end a going update. The page shows it beside "Stop update". */
export const UPDATE_RUNNING_CLOSE = "Update is running. Stop it?";

/** For a machine whose connector types no commands. */
export const CANNOT_RUN_COMMANDS = "Can't run commands";

/** While the host or the gateways move, no machine is updated. */
export const A_MOVE_IS_RUNNING = "A move is running";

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
  if (run.note !== "Folder is invalid") return run.note;
  return hasCommand ? "Copy the command and run it on that machine" : undefined;
}

export type MachineUpdateStatus = Readonly<{
  [Key in "updateCommand" | "updateBlocked" | "unavailable" | "hostUpdate"]?: AgentFeedStatusMessage[Key] | undefined;
}>;

type MachineUpdateStanding =
  | Readonly<{ kind: "host"; text: string }>
  | Readonly<{ kind: "updating" }>
  | Readonly<{ kind: "updated" }>
  | Readonly<{ kind: "offer"; offered: boolean; failure?: MachineUpdateRun }>;

/** The reason beside a machine whose update has to be copied. An unconnected machine's own state says why. */
export function updateBlockedReason({ updateBlocked, unavailable }: MachineUpdateStatus): string | undefined {
  if (updateBlocked === "mac-password") return "Needs the Mac password";
  if (updateBlocked === "moving") return A_MOVE_IS_RUNNING;
  return updateBlocked === "no-terminal" && unavailable === undefined ? CANNOT_RUN_COMMANDS : undefined;
}

/** Whether the host offers this machine an update at all, by button or by command. */
export function updateOffered(machine: MachineUpdateStatus, run: MachineUpdateRun | undefined): boolean {
  if (machine.updateCommand === undefined || machine.updateBlocked === "updating" || machine.updateBlocked === "moving") return false;
  // A page's own list of runs can be ahead of the machine's status.
  return run === undefined || machineUpdateOutcome(run) !== "unfinished";
}

/** A failure goes once the host has no update for its machine, as after an update by the copied command. */
export function isFailureOver(run: MachineUpdateRun, machine: MachineUpdateStatus | undefined): boolean {
  return machineUpdateOutcome(run) === "failed" && machine?.updateCommand === undefined;
}

/** What a machine's update line says, from its status and its latest run. Undefined for no line. */
export function machineUpdateStanding(machine: MachineUpdateStatus, run: MachineUpdateRun | undefined): MachineUpdateStanding | undefined {
  if (machine.hostUpdate !== undefined) {
    const { build, updateFirst, unchecked } = machine.hostUpdate;
    const text = updateFirst === undefined ? `Update available ${build.slice(0, 7)}` : `Update ${updateFirst.join(", ")} first`;
    return { kind: "host", text: unchecked === undefined ? text : `${text}, ${unchecked.join(", ")} not checked` };
  }
  const outcome = run === undefined ? undefined : machineUpdateOutcome(run);
  // A refused machine sends no report, so its waiting run gives way to the command.
  if (machine.updateBlocked === "updating" || outcome === "unfinished"
    || (outcome === "waiting" && machine.unavailable !== "version-mismatch")) return { kind: "updating" };
  const offered = updateOffered(machine, run);
  const failure = run !== undefined && outcome === "failed" && !isFailureOver(run, machine) ? run : undefined;
  // It has an update that a move holds back, so its line says why.
  const isHeld = machine.updateBlocked === "moving";
  if (outcome === "updated" && !offered && !isHeld) return { kind: "updated" };
  if (failure === undefined && !offered && !isHeld) return undefined;
  return { kind: "offer", offered, ...(failure === undefined ? {} : { failure }) };
}

/** The same standing as one sentence, for a reader without the page's buttons. */
export function machineUpdateLine(machine: MachineUpdateStatus, run: MachineUpdateRun | undefined): string | undefined {
  const standing = machineUpdateStanding(machine, run);
  if (standing === undefined) return undefined;
  if (standing.kind === "host") return standing.text;
  if (standing.kind !== "offer") return standing.kind === "updating" ? "Updating" : "Updated";
  const { failure } = standing;
  const parts = [
    ...(failure === undefined ? [] : [updateLine(failure), updateReason(failure, standing.offered)]),
    updateBlockedReason(machine),
  ].filter(part => part !== undefined);
  return parts.length === 0 ? "Update available" : parts.join(", ");
}
