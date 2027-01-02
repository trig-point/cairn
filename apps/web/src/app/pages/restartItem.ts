import type { RailRowMenuItem } from "../../features/fleet/index.ts";
import { isOpenSwitch, runsOnRow, switchReading, type SwitchStartState } from "../../features/fleet/switchWords.ts";
import { RESTART_MENU_LABELS, restartInFlight } from "../../features/restart/state.ts";
import type { AgentRestartControl } from "../../features/restart/index.ts";
import type { AgentRow, MachineFeed } from "../../shared/fleet/model.ts";

function supportsRestart(row: AgentRow): boolean {
  return row.agentKind === "claude" || row.agentKind === "gemini" || row.agentKind === "codex" || row.agentKind === "muse";
}

function rowCanRestart(row: AgentRow): boolean {
  return row.occurrenceId !== undefined
    && row.isParentStub !== true
    && row.feed === "live"
    && row.sessionId !== null
    && supportsRestart(row);
}

function unavailableReason(row: AgentRow, machineFeed: MachineFeed | undefined): string | undefined {
  if (row.isParentStub === true) {
    if (machineFeed?.feed !== "live") return "No live data from this machine";
    return row.isOrphanedParent === true ? "This agent is gone" : "Not available for this agent";
  }
  if (!supportsRestart(row)) return "Not available for this agent";
  if (row.occurrenceId === undefined || row.feed !== "live") return "No live data from this machine";
  return undefined;
}

function codexWaitReason(row: AgentRow): string | undefined {
  if (row.agentKind !== "codex" || row.livePermissionMode !== undefined) return undefined;
  return row.sessionId === null ? "No conversation yet" : "Permission mode not read yet";
}

function switchUnavailableReason(row: AgentRow, restart: AgentRestartControl, startState: SwitchStartState): string | undefined {
  if (restartInFlight(restart.record) || (startState.kind === "starting" && startState.switchId === row.agentSwitch?.id)) return "Restarting";
  const saved = row.agentSwitch;
  if (saved?.state === "stopped") return switchReading(saved, { running: runsOnRow(row) })?.line ?? "Restarting";
  return restart.busy || isOpenSwitch(saved) ? "Restarting" : undefined;
}

export function restartItem(
  row: AgentRow,
  machineFeed: MachineFeed | undefined,
  restart: AgentRestartControl,
  choose: (bypass: boolean) => void,
  startState: SwitchStartState = { kind: "idle" },
): RailRowMenuItem {
  const toBypass = (row.livePermissionMode ?? row.permissionMode) !== "bypass";
  const blockedBy = unavailableReason(row, machineFeed)
    ?? switchUnavailableReason(row, restart, startState)
    ?? codexWaitReason(row)
    ?? (toBypass && machineFeed?.bypass !== "allowed"
      ? "Bypass not allowed on this machine"
      : row.sessionId === null
        ? "No conversation yet"
        : row.agentKind === "muse" && (machineFeed?.museSwitch !== true || row.livePermissionMode === undefined)
          ? "Muse permissions unavailable"
          : undefined);
  return {
    label: toBypass ? RESTART_MENU_LABELS.bypass : RESTART_MENU_LABELS.default,
    onSelect: () => choose(toBypass),
    disabled: blockedBy !== undefined,
    ...(blockedBy === undefined ? {} : { title: blockedBy }),
  };
}

/** Whether a click on the row can restart the agent for its role now. */
export function canRestartForRole(row: AgentRow, restart: AgentRestartControl): boolean {
  return rowCanRestart(row) && row.agentKind !== "muse" && row.away !== true && !restart.busy && !isOpenSwitch(row.agentSwitch);
}
