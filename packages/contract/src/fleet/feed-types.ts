import type { AgentRole } from "../agent-role.ts";
import type { SlashCommand } from "../slash-commands.ts";
/**
 * The daemon feed DTOs and the source port, on the contract rather than in the sidecar so a
 * machine-side connector can speak them without loading server code. The sidecar re-exports these
 * from its own feed module, which is where the rest of the estate still reads them.
 */

import type { AgentEffortLevel } from "../agent-effort.ts";
import type { CodexSpeed } from "../agent-switch.ts";

export type DaemonAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";
export const LIVE_PERMISSION_MODES = ["bypass", "default", "plan", "accept-edits", "auto", "dont-ask"] as const;
export type LivePermissionMode = (typeof LIVE_PERMISSION_MODES)[number];

/** The model and effort of the agent's last answer; unconfirmed while an effort key has had no answer since,
 * and switching while a picked model has had none. `effortUnnamed`: the session changed to an effort with
 * no wire name, so no start value stands in. */
export type RawLiveLaunch = Readonly<{ model?: string; effort?: AgentEffortLevel; effortUnnamed?: true; unconfirmed?: true; switching?: true }>;

export type { AgentRole } from "../agent-role.ts";

export type DaemonAgentSession = Readonly<{
  source: string;
  agent: string;
  kind: string;
  value: string;
}>;

/**
 * Model and effort the connector parsed from the pane's own launch argv. Either may be absent:
 * a harness started with no flag runs its default, which nothing on the machine names.
 */
export type RawObservedLaunch = Readonly<{
  source: "observed";
  model?: string;
  effort?: AgentEffortLevel;
  /**
   * The names of the flags a permission-mode switch would not pass to the relaunch (CAI-2354),
   * never their values; see DROPPED_FLAG_PATTERN. Absent means unknown: an older connector, a
   * harness it does not read, or more flags than the cap.
   */
  otherFlags?: readonly string[];
  profilePinned?: true;
  /** A Claude start in the agent's folder would be refused as the home folder or above it. */
  homeFolder?: true;
}>;

/** How a complete list's binder labelled an agent's Cairn agent ID (CAI-2034). */
export type RawCairnAgentIdStatus = "bound" | "unproven" | "none" | "store-unreadable";

/** The statuses Claude Code writes to its own session file; shell means idle with a background shell running. */
export const CLAUDE_SESSION_STATUSES = ["busy", "shell", "idle", "waiting"] as const;
type ClaudeSessionStatus = (typeof CLAUDE_SESSION_STATUSES)[number];
/** unread covers a missing, stale, malformed, or ambiguous file, and a status outside the set. */
export type ClaudeSessionStatusReading = ClaudeSessionStatus | "unread";

/** The longest run label a fleet row shows; a connector shortens a longer one. */
export const ACTIVE_RUN_LABEL_MAX = 80;

/** A run-and-notify run the pane waits on, stamped only while its runner is alive and its ceiling has not passed. */
export type RawActiveRun = Readonly<{ label: string; started_at: string }>;

export type RawAgentSnapshot = Readonly<{
  parent_link?: import("./parent-ref.ts").AgentParentLink | null;
  parent_links_unavailable?: boolean;
  /** Set when the dispatch roster could not be read whole, so missing parent fields prove nothing. */
  dispatch_roster_unavailable?: boolean;
  terminal_id: string;
  agent_status: DaemonAgentStatus;
  agent?: string;
  interactive_ready?: boolean;
  background_work?: boolean;
  agent_session?: DaemonAgentSession | null;
  // The daemon's own change counter. It cannot tell two questions apart, so it is a read trigger
  // only: a bump while waiting means the screen may have been repainted.
  state_change_seq?: number;
  // Herdr 0.9.5 and later: the state_change_seq of this agent's latest finished turn. Absent while
  // it works, and on older daemons.
  completion_seq?: number;
  cwd?: string | null;
  /** The folder of the agent's own process; `cwd` is the pane shell's. Herdr gives none on Windows. */
  foreground_cwd?: string | null;
  name?: string | null;
  restored_name?: string;
  parent_agent_id?: string | null;
  // The parent's machine and name, written by a connector that qualifies its roster entries.
  // Both absent means a legacy entry, whose parent can only ever be on this node.
  parent_node?: string | null;
  parent_name?: string | null;
  parent_label?: string | null;
  native_rows?: number;
  native_columns?: number;
  role?: AgentRole;
  /** The role the running session was started with, from its launch record; absent is unknown. */
  started_role?: AgentRole;
  observed_launch?: RawObservedLaunch;
  // Stamped by the connector on each complete list; the ID is non-null exactly when bound.
  cairn_agent_id?: string | null;
  cairn_agent_id_status?: RawCairnAgentIdStatus;
  // Stamped from the agent's launch record; present only for an agent launched in bypass.
  permission_mode?: "bypass";
  /** An open permission switch, or a closed one with its reason until it is dismissed. */
  agent_switch?: import("../agent-switch.ts").AgentSwitch;
  /** The paid key the pane's process was started on, where its open conversation is recorded on the same one. */
  paid_key?: string;
  /** A paid conversation whose record or process could not be read, or whose process is not on its key. */
  paid_record?: "unreadable" | "unmatched";
  /** Confirmed route for a Gemini lane; absent means not known. */
  gemini_route?: "gateway" | "own-login";
  live_permission_mode?: LivePermissionMode;
  /** Absent means not known, as while a turn runs. */
  last_turn?: import("../generated/types.ts").AgentStateMessage["lastTurn"];
  live_launch?: RawLiveLaunch;
  codex_speed?: CodexSpeed;
  // The owner/repo verified when Cairn launched this agent; absent when none was, or the launch cannot be matched.
  github_repo?: string;
  slash_commands?: readonly SlashCommand[];
  // Stamped on a Claude agent's complete list by a connector whose hello says it reads them.
  claude_session_status?: ClaudeSessionStatusReading;
  // Stamped by a protocol-55 connector on a bound lane whose newest launched attempt names a ticket.
  lane_ticket?: string;
  active_run?: RawActiveRun;
  pane_id: string;
  workspace_id: string;
}>;

export type RawPaneAgentStatusChanged = Readonly<{
  pane_id: string;
  workspace_id: string;
  agent_status: DaemonAgentStatus;
  agent?: string;
  title?: string;
}>;

export type RawPaneAgentDetected = Readonly<{
  pane_id: string;
  workspace_id: string;
  agent?: string;
  released?: boolean;
  final_status?: DaemonAgentStatus;
}>;

export type RawPaneLifecycleEvent = Readonly<{
  pane_id: string;
  workspace_id: string;
}>;

/** An open switch, with the terminal and conversation it was saved for. */
export type OpenSwitch = import("../agent-switch.ts").AgentSwitch & Readonly<{ pane_id: string; terminal_id: string; session_id: string }>;

export type RawFeedEvent =
  | Readonly<{
      event: "agent.list";
      agents: readonly RawAgentSnapshot[];
      fresh?: boolean;
      /** Saved permission switches still open, `[]` for none. Absent: the machine could not tell. */
      open_switches?: readonly OpenSwitch[];
    }>
  | Readonly<{
      event: "subscription.started";
    }>
  | Readonly<{
      event: "pane.agent_status_changed";
      data: RawPaneAgentStatusChanged;
    }>
  | Readonly<{
      event: "pane.agent_detected";
      data: RawPaneAgentDetected;
    }>
  | Readonly<{
      event: "pane.closed";
      data: RawPaneLifecycleEvent;
    }>
  | Readonly<{
      event: "pane.exited";
      data: RawPaneLifecycleEvent;
    }>;

export type FeedSourceLifecycle = Readonly<{
  /**
   * The generation is the source's connection cycle. A source that cannot name one leaves it
   * undefined, and every record it retains then fails the spawn adapter's generation match.
   */
  open(generation?: number): void;
  closed(reason: string, loss?: "control"): void;
  error(error: Error): void;
  inventorySession?(sessionId: string): void;
}>;

export type InventoryPosition = Readonly<{ sessionId: string; sequence: number }>;

// Direct sources omit the position. Uplink sources pass null for events without an inventory read.
export type FeedEventListener = (event: RawFeedEvent, inventory?: InventoryPosition | null) => void;
export type FeedUnsubscribe = () => void;

export interface DaemonFeedSource {
  refresh?(): void;
  readonly nodeId: string;
  readonly heartbeatIntervalMs?: number;
  subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe;
}
