import type {
  AgentFeedStatusMessage as ContractAgentFeedStatusMessage,
  AgentGoneMessage,
  AgentStateMessage,
} from "@cairn/contract";

// Re-exported so every existing sidecar import keeps resolving here, and imported as well
// because this module still builds its own types on top of them.
import type { RawAgentSnapshot } from "@cairn/contract/fleet";

export type {
  DaemonAgentSession,
  DaemonAgentStatus,
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
  RawAgentSnapshot,
  RawFeedEvent,
  RawPaneAgentDetected,
  RawPaneAgentStatusChanged,
  RawPaneLifecycleEvent,
} from "@cairn/contract/fleet";

export type InternalAgentState = "none" | "waiting" | "blocked" | "running";

export type AttributedAgentStateMessage = Readonly<{
  nodeId: string;
  message: AgentStateMessage;
  /** Beside a background frame only: the reading a sidecar sent before browser protocol 32. */
  olderMessage?: AgentStateMessage;
}>;

export type AttributedAgentGoneMessage = Readonly<{
  nodeId: string;
  message: AgentGoneMessage;
}>;

export type AttributedAgentFeedStatusMessage = Readonly<{
  nodeId: string;
  message: ContractAgentFeedStatusMessage;
}>;

export type AgentFeedMessage =
  | AttributedAgentStateMessage
  | AttributedAgentGoneMessage
  | AttributedAgentFeedStatusMessage;

export type FeedMessageListener = (message: AgentFeedMessage) => void;
export type FeedSubscription = () => void;

export type RawRecordObservation = Readonly<{
  generation: number | undefined;
  record: RawAgentSnapshot;
  // The launch the record holds, so a spawn acknowledges the same occurrence the feed publishes.
  occurrenceId: string;
}>;

export type RawRecordObserver = (observation: RawRecordObservation) => void;

export interface RawRecordSource {
  observeRawRecords(nodeId: string, observer: RawRecordObserver): FeedSubscription;
}

/** Kill and Forget use the retained snapshot, including its sequence to fence pane reuse. */
export type KillTargetRecord = Readonly<{
  occurrenceId: string;
  paneId: string;
  sessionId: string | undefined;
  stateChangeSeq?: number | undefined;
  /** The kind the feed reported; unknown for any kind Cairn does not support. */
  agentKind?: import("@cairn/contract").SupportedAgentKind | "unknown";
  generation: number | undefined;
  announced: boolean;
  terminalId: string;
  agentStatus: RawAgentSnapshot["agent_status"];
}>;

export type KillSettlementEvidence = "departure-timeout" | "post-reset-occupant";

/** How a confirmed departure was observed: the pane's own end, or absence from a roster snapshot. */
export type KillDepartureKind = "pane-ended" | "snapshot-absent";

export type KillSettlement =
  | Readonly<{ kind: "confirmed"; departure?: KillDepartureKind }>
  | Readonly<{ kind: "stalled"; evidence: KillSettlementEvidence }>;

/**
 * A pane's end as the feed saw it, delivered before the consumer removes the pane's records, with
 * the occurrences that occupied the pane at that moment.
 */
export type PaneEndedEvent = Readonly<{
  nodeId: string;
  paneId: string;
  event: "pane.closed" | "pane.exited";
  occupantOccurrenceIds: readonly string[];
}>;

export type PaneEndedListener = (event: PaneEndedEvent) => void;

/** The identities a pending kill retains, so a departure after a feed reset is still recognisable. */
export type PendingKillTarget = Readonly<{
  agentId: string;
  occurrenceId: string;
  paneId: string;
  sessionId: string | undefined;
  generation: number | undefined;
  terminalId: string;
  /** What a departure with no session reports in its diagnostic, since the record is gone by then. */
  agentStatus: RawAgentSnapshot["agent_status"];
}>;

/**
 * What a member is told about. Settlement is terminal; cancellation is shutdown, which ends the
 * observation without deciding it, so the member must tear down rather than report.
 */
export type PendingKillHandlers = Readonly<{
  onSettled(settlement: KillSettlement): void;
  onCancelled(): void;
}>;

/**
 * One requesting connection's stake in a shared occurrence entry. Settlement is terminal and at
 * most one settlement is ever delivered, so a late event can never reactivate a decided request.
 */
export interface PendingKillMembership {
  markWriteAttempted(): void;
  remove(): void;
}
