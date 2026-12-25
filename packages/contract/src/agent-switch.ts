import type { AgentPermissionMode } from "./fleet/launch-route.ts";
import type { ManagedRoute } from "./fleet/spawn-relay.ts";

/** A permission switch as it is saved on the agent's own machine, and what a row may show of it. */

export const AGENT_SWITCH_STEPS = ["save", "end", "start", "cancel"] as const;

/** `waiting`: the agent still runs. `stopped`: a person decides, with Start or Cancel. */
export const AGENT_SWITCH_STATES = ["waiting", "starting", "stopped", "switched", "closed"] as const;
export type AgentSwitchState = (typeof AGENT_SWITCH_STATES)[number];

export const AGENT_SWITCH_REASONS = [
  "not-stopped", "conversation-changed", "other-process", "other-mode", "mode-unread",
  "no-home-pane", "start-unconfirmed", "start-refused", "cancelled",
] as const;
export type AgentSwitchReason = (typeof AGENT_SWITCH_REASONS)[number];

/** What rows carry. `detail` holds Cairn's own words, never text from a screen or a key. */
export type AgentSwitch = Readonly<{
  id: string;
  permissionMode: AgentPermissionMode;
  state: AgentSwitchState;
  reason?: AgentSwitchReason;
  detail?: string;
}>;

/** `cancel` of a closed switch dismisses it. */
export type AgentSwitchActionPayload =
  | Readonly<{
    step: "save";
    switchId: string;
    paneId: string;
    terminalId: string;
    sessionId: string;
    permissionMode: AgentPermissionMode;
    expectedRoute?: ManagedRoute;
    paidKey?: string;
  }>
  | Readonly<{ step: "end" | "start" | "cancel"; switchId: string }>;

export type AgentSwitchActionResult = Readonly<{ switch: AgentSwitch }>;
