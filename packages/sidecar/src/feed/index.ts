export { FeedConsumer } from "./consumer.ts";
export type {
  FeedConsumerOptions,
  FeedDiagnostic,
  RosterCompleteListener,
  RosterTarget,
} from "./consumer.ts";
export {
  classifyRawAgent,
  agentKindForSnapshot,
  mapRawAgentSnapshot,
  usableSessionId,
} from "./mapping.ts";
// The daemon feed client is its own package now, so a machine-side connector can speak the
// daemon without loading the sidecar; every existing sidecar import still resolves here.
export {
  HerdrSocketFeedSource,
  parseHerdrAgentListResponse,
  parseHerdrFeedEvent,
  type HerdrSocketFeedSourceOptions,
} from "@cairn/herdr-client";
export {
  HerdrQuestionPaneReader,
  QUESTION_DISCOVERY_SCHEDULE_MS,
  QUESTION_TRACKING_INTERVAL_MS,
  type QuestionObserver,
  type QuestionPaneReader,
  type QuestionStateOptions,
} from "./question-observer.ts";
export type {
  AgentFeedMessage,
  AttributedAgentGoneMessage,
  KillDepartureKind,
  KillSettlement,
  KillSettlementEvidence,
  PaneEndedEvent,
  PaneEndedListener,
  KillTargetRecord,
  PendingKillHandlers,
  PendingKillMembership,
  PendingKillTarget,
  AttributedAgentFeedStatusMessage,
  AttributedAgentStateMessage,
  DaemonAgentSession,
  DaemonAgentStatus,
  DaemonFeedSource,
  FeedEventListener,
  FeedMessageListener,
  FeedSourceLifecycle,
  FeedSubscription,
  FeedUnsubscribe,
  InternalAgentState,
  RawAgentSnapshot,
  RawFeedEvent,
  RawPaneAgentDetected,
  RawPaneAgentStatusChanged,
  RawPaneLifecycleEvent,
  RawRecordObservation,
  RawRecordObserver,
  RawRecordSource,
} from "./types.ts";
export { LaunchRecordStore, reportedLaunch } from "./launch-records.ts";
export type { AgentLaunchRecord, LaunchRecordLookup, ReportedLaunch } from "./launch-records.ts";
export { agentKey } from "./turn-completions.ts";
export type { AuthoritativeList, ListedLane, ListedTurn } from "./turn-completions.ts";
