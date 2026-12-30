import type { RailRowMenuItem } from "../../features/fleet/index.ts";
import { isOpenSwitch } from "../../features/fleet/switchWords.ts";
import { RESTART_MENU_LABELS } from "../../features/restart/state.ts";
import type { AgentRestartControl } from "../../features/restart/index.ts";
import type { AgentRow, MachineFeed } from "../../shared/fleet/model.ts";

function rowCanRestart(row: AgentRow): boolean {
  return row.occurrenceId !== undefined
    && row.isParentStub !== true
    && row.feed === "live"
    && row.sessionId !== null
    && (row.agentKind === "claude" || row.agentKind === "gemini" || row.agentKind === "codex" || row.agentKind === "muse");
}

export function restartItem(
  row: AgentRow,
  machineFeed: MachineFeed | undefined,
  restart: AgentRestartControl,
  choose: (bypass: boolean) => void,
): RailRowMenuItem {
  const toBypass = (row.livePermissionMode ?? row.permissionMode) !== "bypass";
  // A Codex agent is restarted for its role only.
  const blockedBy = !rowCanRestart(row) || row.agentKind === "codex"
    ? "Not available for this agent"
    : restart.busy || isOpenSwitch(row.agentSwitch)
      ? "Restarting"
      : toBypass && machineFeed?.bypass !== "allowed"
        ? "Bypass not allowed on this machine"
        : row.agentKind === "muse" && (machineFeed?.museSwitch !== true || row.livePermissionMode === undefined)
          ? "Muse permissions unavailable"
          : undefined;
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
