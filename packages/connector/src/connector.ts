import type { createAppAgentRelay } from "./app-agent/relay.ts";
import type { SessionRotation } from "./agent-identities.ts";
import type { LaneCopy } from "./lane-copies/store.ts";
import { moveCopy, outsideTerminal, terminalInCopy } from "./lane-copies/native.ts";
import { corpusHostConnectorNeedsRestartMessage, notCorpusHostMessage } from "@cairn/contract";
import type { CorpusToolsReport, CorpusWireReadToolName, GeminiRouteModels, MachineDisks } from "@cairn/contract";
import { transportDebugEnabled } from "@cairn/host-service";
import type { BalancerAccounts } from "./uplink/claude-accounts.ts";
import { LANE_COPY_SWEEP_INTERVAL_MS, type LaneCopies } from "./lane-copies/lane-copies.ts";
import type { GatewayEndpointsPort } from "./uplink/gateway-endpoints.ts";
import type { PaidPaneReader } from "./model-gateway/paid-panes.ts";
import { PaidCodexPaneSessions } from "./paid-conversations.ts";
import type { BalancerKeys } from "./uplink/gateway-provider-keys.ts";
import type { CommandProofReader } from "./claude-command-proof.ts";
import { readLinuxProcessClockMs, readPosixProcessStartedAtMs, START_TIME_RESOLUTION_MS } from "./process-table.ts";
import { stampAgentReadings } from "./agent-readings.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { herdrAgentKindFor, herdrSessionSourceFor } from "@cairn/contract";
import { DEFAULT_GEMINI_HOME_RELATIVE_PATH } from "@cairn/contract/config";
import { readHeldConversations, readLockHeld } from "./gemini-lock.ts";
import { readPaneRunsMuse } from "./muse-proof.ts";
import { readGeminiGatewayMark } from "./gemini-launch-env.ts";
import { geminiFolderStamp, geminiSummariesStamp, GeminiSessionSync, recordGeminiRoute, savedGeminiConversations, windowsGeminiRoute } from "./gemini-session-sync.ts";
import { agentProcessId, harnessArgv, programName } from "./launch-readback.ts";
import { readProcessTable } from "./process-table.ts";
import { herdrHookSequence } from "./actions/executor.ts";
import { geminiSessionOf, UnroutedGemini } from "./actions/unrouted-gemini.ts";
import { isMarkedGeminiAgent, WINDOWS_GEMINI_PROOF_MS, type StarterRecordPrivacy } from "./gemini-agent-proof.ts";
import type { WindowsAgyResolver } from "./gemini-windows-agy.ts";
import { readWindowsProcessStartedAtMs } from "./windows-process-end.ts";
import { SignInPairReader } from "./uplink/sign-in-pair.ts";
import type { CurrentSignInPair, PromptDeliveryAgentKind } from "@cairn/contract/fleet";
import { githubOwnerSchema, type GitHubTokenResult, type MergedPullRequestsReplyFrame, type MergedPullRequestsResult, type LaneAttemptsReplyFrame, type LaneAttemptsResult } from "@cairn/contract/fleet";
import { isSingleUseObservationId, reportedOs } from "@cairn/contract/fleet";
import type { AccessTokenVerifier } from "@cairn/host-service/access-assertion";
import type { LaneCredentialReadings } from "./lane-credentials.ts";
import { gatewayHealthBinding, type FleetGatewayFollower } from "./fleet-gateway-follower.ts";
import {
  isReviewHistoryPart, reviewHistoryDeliveryFailure, type LocalReviewJudgeRequest, type ReviewHistoryOperation,
  type ReviewHistoryResult,
} from "@cairn/contract/fleet";
import { judgeCostFields, paidFailureCost } from "@cairn/contract/judge-history";
import { LocalJudgeRefusal, LocalReviewJudge, type JudgeHistoryWindow } from "./local-review-judge.ts";
import { runPaidJudgeRound, subscriptionJudgeTier } from "./paid-judge.ts";
import { ReviewHistoryClient, type ReviewHistoryRoute } from "./uplink/review-history.ts";
import { GATEWAY_HEALTH_TTL_MS, type GatewayHealth, type ManagedRoutes } from "@cairn/contract/fleet";
import { StartAttempts, type LaunchProofTarget } from "./actions/start-attempts.ts";
import { LaneTicketReader, stampLaneTickets } from "./lane-tickets.ts";
import { machineLoadSampler } from "./machine-load.ts";
import { AgentProfileReconciler, type ReconcileCodexHook } from "./agent-profile-reconciler.ts";
import { AgentProfileStore } from "./agent-profile-store.ts";
import { LaneCalibrationHeartbeat, LaneCalibrationPublication } from "./lane-benchmark/calibration-publication.ts";
import { ReviewCapacityHeartbeat, type ReviewCapacityPublisher } from "./uplink/review-capacity.ts";
import { ProviderUsageHeartbeat, type ProviderUsageOptions } from "./uplink/provider-usage.ts";
import { observeLaneCalibration, type LaneCalibrationLaunch } from "./lane-benchmark/calibration.ts";
import { AgentProfileRequester, type AgentProfileExchange } from "./agent-profile.ts";
import { LocalResumeRefusal, UnwrittenResumeFenceError, type LocalResume, type LocalResumeNotice } from "./local-resume.ts";
import type { ProcessTableRead } from "./process-table.ts";
import type { ProcessReadBounds } from "./agent-process-reader.ts";
import type { ProcessIdentity } from "./agent-identities.ts";
import { readPosixCommandLines } from "./posix-command-lines.ts";
import { readWindowsAgyProcesses, readWindowsCommandLines, type ProcessLine } from "./windows-command-lines.ts";
import { RestoredWorkspaces } from "./restored-workspaces.ts";
import { readWindowsProcessTable } from "./windows-process-end.ts";
import { SpawnRelayRequester } from "./spawn-relay.ts";
import { startOnlyFailure, type SpawnReadiness } from "./spawn-relay-client.ts";
import type { SpawnRelayRequest, SpawnRelayReply, UplinkActionName } from "@cairn/contract/fleet";
import type { SlashCommandReader } from "./slash-commands.ts";
import type { LivePermissionModeReader } from "./live-permission-mode.ts";
import type { SessionSettingsReader } from "./session-settings.ts";
import { createHash, randomUUID } from "node:crypto";
import { ShutdownBudget, SHUTDOWN_KEY_DRAIN_MS } from "./shutdown.ts";
import { agentKindReportForPeer, REVIEW_ROUND_CHECKPOINT_VERSION, REVIEW_ROUND_RECEIPT_LOOKUP_VERSION, type AgentCliPresence, type CodexModelEfforts, type CorpusPublicationSample, type LaunchEnvironment, type LaunchModels, type LaunchRoutes, isSecretSafeLink } from "@cairn/contract";
import { refusingSignIn } from "./uplink/google-accounts.ts";
import { CORPUS_RELAY_LOCAL_VERSION, type AgentParentLink, type ConnectorCorpusServeFrame, type ConnectorCorpusWriteReplyFrame, type CorpusReadLocalRequest, type CorpusReadLocalReply, type CorpusReadResult, type CorpusRelayLocalReply, type CorpusRelayLocalRequest, type DaemonFeedSource, type FeedUnsubscribe, type RawFeedEvent } from "@cairn/contract/fleet";
import {
  DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_MAX_OUTSTANDING_ACTIONS,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
  DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
  MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
} from "@cairn/contract/config";
import { Deadline, HerdrDaemonResponseError, isInsideRoot, monotonicNowMs, parseHerdrAgentListResponse, parseHerdrListedPanes, type ListedPane, type MonotonicClock } from "@cairn/herdr-client";
import type { AppliedPaneGeometry, DirectoryListingPort, DirectoryResolverPort } from "@cairn/herdr-client";
import type { ObserverGeometry } from "./daemon/client-protocol.ts";
import type { ObservationSocketFactory } from "./daemon/observation.ts";
import {
  PaneReadRefusedError,
  paneOccupantFromAgentList,
  paneRowsFromPaneGet,
  resizePaneThroughControl,
  type ResizeSocketFactory,
} from "./daemon/resize.ts";
import type { CorpusPublisherPort } from "./corpus/publisher.ts";
import { type CorpusReader, corpusReaderRestarting, corpusSectionNotFound, type CorpusReaderPort } from "./corpus/reader.ts";
import type { RoutedWriteResults } from "./corpus/operation-records.ts";
import type { CorpusApprovalPort } from "./corpus/publish-approval.ts";
import type { CorpusInboxPort } from "./corpus/inbox-port.ts";
import { PaneResizeDebouncer, type PaneResizeTimer } from "./actions/pane-resize.ts";
import {
  ActionExecutor,
  type ActionDaemonRequestClient,
  type ActionRosterMutation,
  type ActionExecutorOptions,
  type ActionTimer,
} from "./actions/executor.ts";
import { BoundedFrameQueue, type SessionFrame, type SessionFrameSink } from "./session/queue.ts";
import { ReobserveBudget } from "./session/reobserve-budget.ts";
import {
  SessionObserver,
  SessionObserverSupersededError,
  type ObservationFactory,
  type SessionObserverStats,
} from "./session/observer.ts";
import { ConnectorFence, type FenceOutstandingSet } from "./actions/fence.ts";
import type { NodeLock } from "./actions/node-lock.ts";
import type { DispatchRosterReader } from "./dispatch-roster.ts";
import type { AgentParentLinks } from "./agent-parent-links.ts";
import type { ActiveRunReader } from "./active-runs.ts";
import type { ClaudeSessionStatusReader } from "./claude-session-status.ts";
import type { LaunchReadback } from "./launch-readback.ts";
import { stampFeedEvent, type GoneCounts } from "./agent-identity-binder.ts";
import { museSessionLaunchReader, resolveMuseHome } from "./muse-session-launch.ts";
import { SESSION_READ_LIMIT_MS } from "./session-settings.ts";
import { createMuseSessionSync, hasMuseProofReader, museBack, museBackProcess, museConversations, MuseDaemonClient, type MuseSessions } from "./muse-sessions.ts";
import { stampGeminiRoute } from "./gemini-route-stamp.ts";
import { refuseClaudeProfileResume } from "./claude-profile-launch.ts";
import { daemonHerdrConfigLocator } from "./herdr-server-config.ts";
import { takeHerdrUpgradeLock } from "./herdr-upgrade-lock.ts";
import { HerdrRestoreGate, type HerdrConfigBinding } from "./model-gateway/herdr-restore-gate.ts";
import { HerdrRun } from "./herdr-run.ts";
import { canEnterFolder, RestartSweep } from "./restart-sweep.ts";
import { shellPrompt } from "./shell-prompt.ts";
import { geminiIsBack } from "./gemini-restart.ts";
import type { AgentRestartsResult } from "@cairn/contract/fleet";
import type { ConnectorAgentIdentities } from "./agent-identity-runtime.ts";
import {
  TranscriptReaderRegistry,
  type TranscriptReader,
  type TranscriptVendor,
} from "./transcript/registry.ts";
import { BoundedBackoff } from "./uplink/backoff.ts";
import { CorpusRelayRequester } from "./corpus-relay/requester.ts";
import { SelfRevokeRequester } from "./self-revoke.ts";
import type { SelfRevokeLocalRequest, SelfRevokeLocalAnswer } from "@cairn/contract/fleet";
import type { GatewayKeyActions } from "./model-gateway/key-actions.ts";
import {
  LegBook,
  type LeakedResource,
  type LegState,
  type SessionLeg,
} from "./uplink/leg-book.ts";
import {
  OwnedSocket,
  keepaliveSocketFactory,
  neverThrows,
  type UplinkTimer,
  type UplinkSocket,
  type UplinkSocketFactory,
} from "./uplink/socket.ts";
import {
  CONNECTOR_CLOSE_REVOKED_CODE,
  CONNECTOR_PROTOCOL_VERSION,
  rawFeedEventForPeer,
  planeVersionFromCloseReason,

  type AgentProfileReplyFrame,
  type AgentProfileRequest,
  FLEET_REFUSAL_REVOKED,
  RELEASE_BUILD_UNKNOWN,
  machineSubprotocols,

  parseSidecarFrame,
  serializeFrame,
  type ConnectorFenceAckFrame,
  type ConnectorFenceFrame,
  type ConnectorHelloAckFrame,
  type EndedMove,
  type RoleNumber,
  type RoleReport,
  type ConnectorHelloFrame,
  type ConnectorToSidecarFrame,
  type MachineCredential,
  type SidecarToConnectorFrame,
  type FleetDefaults,
  type FleetSettings,
  type HarnessReport,
  type HarnessReading,
  type HarnessVersion,
  type MemberLaunchVersions,
} from "@cairn/contract/fleet";

/**
 * Long enough for an ordinary close handshake on a loaded machine, short enough that a peer which
 * never answers costs a bounded wait rather than a socket nobody will ever release.
 */
const DEFAULT_CLOSE_GRACE_MS = 2_000;
const PANE_SHELL_TABLE_TIMEOUT_MS = 10_000;
const COMMAND_LINES_MAX_BYTES = 8 * 1024 * 1024;

// Deliberately not unref'd: while the sidecar is down, the reconnect delay is the only thing
// holding the connector process open, and a process that exits during an outage never reconnects.
const systemReconnectDelayTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

// Unref'd like the close backstop: it only acts on a link that is itself holding the process.
const systemFeedDeadlineTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => {
    const timer = setTimeout(callback, delayMilliseconds);
    timer.unref();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** How one token request settled: the host's reply kind, or why no reply arrived. */
type GitHubTokenRequestKind = GitHubTokenResult["kind"] | "timeout" | "not-sent" | "stopped" | "link-down";
type MemberLaunchRead = { link: OwnedSocket; fence: number; versions?: MemberLaunchVersions };

export type ConnectorDaemonOptions = Readonly<{
  clientSocketPath: string;
  protocolVersion: number;
  forkCommit: string;
  helloTimeoutMs: number;
  maxFrameBytes: number;
}>;

export type ConnectorSessionOptions = Readonly<{
  defaultGeometry: ObserverGeometry;
  maxPendingFrames: number;
  maxPendingBytes: number;
  reobserveBudget: number;
  reobserveWindowMs: number;
  baselineTimeoutMs: number;
  /** How long a session dial may take to open; absent means no deadline. See `dialTimeoutWithin`. */
  dialTimeoutMs?: number;
}>;

/** The rest of the baseline wait carries the failure frame back before the wait ends. */
const DIAL_SHARE_OF_BASELINE_WAIT = 0.8;

/** A dial that ends within the sidecar's baseline wait still reaches it with a named reason. */
export function dialTimeoutWithin(sidecarBaselineWaitMs: number): number {
  return Math.floor(sidecarBaselineWaitMs * DIAL_SHARE_OF_BASELINE_WAIT);
}

type ConnectorDirectoryListingPort = DirectoryListingPort & DirectoryResolverPort & Readonly<{
  hasConfiguredRoot(): boolean;
}>;

/**
 * The one outcome that ends a connector rather than pausing it: the sidecar no longer holds this
 * machine's credential, so every later dial would be refused for the same reason.
 */
export class ConnectorRevokedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConnectorRevokedError";
  }
}

/**
 * The second outcome no reconnect can recover from: this process lost the node's single-writer lock,
 * so another connector now speaks for the machine and this one may never write again.
 */
export class ConnectorLockCompromisedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConnectorLockCompromisedError";
  }
}

export type ConnectorTerminalError = ConnectorRevokedError | ConnectorLockCompromisedError;

type CorpusPublicationRunner = Readonly<{
  current(): CorpusPublicationSample;
  start(): Promise<void>;
  stop(): void;
}>;

export type FleetConnectorOptions = Readonly<{
  appAgent?: ReturnType<typeof createAppAgentRelay>;
  githubLaneCommands?: ActionExecutorOptions["githubLaneCommands"];
  githubLaneReady?: ActionExecutorOptions["githubLaneReady"];
  readGithubWithoutRepository?: ActionExecutorOptions["readGithubWithoutRepository"];
  githubCommandMissing?: ActionExecutorOptions["githubCommandMissing"];
  signInPair?: Readonly<{ peerNodeId: string; now?: () => number }>;
  shutdown?: ShutdownBudget;
  uplinkUrl: string;
  credential: MachineCredential;
  machineName?: () => Pick<ConnectorHelloFrame, "machineName" | "machineNameIsDefault"> | undefined;
  daemon: ConnectorDaemonOptions;
  session: ConnectorSessionOptions;
  feedSource: DaemonFeedSource;
  /** Shared with the feed source, which reports a recorded width as the pane's columns. */
  appliedPaneGeometry?: AppliedPaneGeometry;
  reconnectInitialDelayMs: number;
  reconnectMaxDelayMs: number;
  keepaliveIntervalMs?: number;
  keepaliveTimeoutMs?: number;
  /** How long a control uplink dial may stay CONNECTING before it is aborted. */
  dialTimeoutMs?: number;
  keepaliveTimer?: UplinkTimer;
  /** Read once at start: the update that changes the answer also restarts the connector. */
  updateNeedsPassword?: boolean;
  /** The latest reading of this machine's disks; undefined while there is none. */
  readDisks?: () => MachineDisks | undefined;
  /**
   * Only the canonical connector has one (CAI-2069): it runs while the connector runs, and every
   * heartbeat carries its latest sample.
   */
  corpusPublication?: CorpusPublicationRunner;
  closeGraceMs?: number;
  /**
   * How long an admitted control link may go without carrying a frame from the local feed before
   * it is redialled. The sidecar treats a leg as the machine's control connection only from its
   * first feed frame, so until then the machine reads as disconnected. Omit it to disable the check.
   */
  feedFirstFrameDeadlineMs?: number;
  feedDeadlineTimer?: UplinkTimer;
  dialDeadlineTimer?: UplinkTimer;
  reconnectDelayTimer?: UplinkTimer;
  /** Relays corpus writes from this machine's local socket up the control link (CAI-2604). */
  corpusRelay?: Readonly<{ replyTimeoutMs: number; readinessWaitMs: number; timer?: UplinkTimer }>;
  onDiagnostic?: (message: string, error?: unknown) => void;
  fleetSettings?: Readonly<{
    receive(defaults: FleetDefaults, owns: () => boolean): void;
    sample(): FleetSettings;
    stop(): void;
    startReset?(): Promise<void>;
    stopReset?(): Promise<void>;
  }>;
  socketFactory?: UplinkSocketFactory;
  /** Told once, when this connector has reached an outcome no reconnect can recover from. */
  onRevoked?: (error: ConnectorTerminalError) => void;
  /**
   * The node's single-writer lock, acquired before this connector was built and released on stop.
   * Absent only where no daemon write can happen, which is the observation-only test path.
   */
  nodeLock?: NodeLock & Readonly<{ ownerId?: string }>;
  stopReviewGateway?: (() => void | Promise<void>) | undefined;
  /** Ends what was started beside the connector and waits for nothing. */
  onStop?: () => void;
  agentProfileStateRoot?: string;
  reconcileCodexHook?: ReconcileCodexHook;
  startAttemptStateRoot?: string;
  laneCopies?: LaneCopies;
  verifySpawnProfile?: ActionExecutorOptions["verifySpawnProfile"];
  claudeResume?: ActionExecutorOptions["claudeResume"];
  codexResumeIsLegacy?: ActionExecutorOptions["codexResumeIsLegacy"];
  /** The executor's outstanding entries, which is what a fence raise has to drain before its ack. */
  outstanding?: FenceOutstandingSet;
  observationFactory?: ObservationFactory;
  daemonSocketFactory?: ObservationSocketFactory;
  directoryListing?: ConnectorDirectoryListingPort;
  corpusPublisher?: CorpusPublisherPort;
  reviewRoundCheckpoint?: ActionExecutorOptions["reviewRoundCheckpoint"];
  reviewRoundWrite?: ActionExecutorOptions["reviewRoundWrite"];
  corpusReader?: CorpusReaderPort;
  readCorpusSection?: (frame: Parameters<typeof CorpusReader.callSection>[1]) => Promise<CorpusReadResult>;
  reviewHistory?: ReviewHistoryRoute | undefined;
  subscriptionJudge?: import("./subscription-judge.ts").SubscriptionScorer;
  /** Says whether an earlier judge's reservation has ended, with or without a judge on this machine. */
  judgeReservationSettled?: (judgeRunId: string) => Promise<boolean>;
  paidJudge?: import("./paid-judge.ts").PaidJudge;
  corpusWriteResults?: RoutedWriteResults;
  corpusInbox?: CorpusInboxPort;
  corpusApproval?: CorpusApprovalPort;
  corpusApprovalVerifier?: AccessTokenVerifier;
  daemonClient?: ActionDaemonRequestClient;
  maxActionBudgetMilliseconds?: number;
  maxOutstandingActions?: number;
  /** Test seams for the resize path; production uses a real socket and a real timer. */
  resizeSocketFactory?: ResizeSocketFactory;
  resizeDebounceMs?: number;
  resizeTimer?: PaneResizeTimer;
  actionClock?: MonotonicClock;
  /** Paired with actionClock so a test steps readiness waits; absent uses real timers. */
  actionTimer?: ActionTimer;
  dispatchRoster?: DispatchRosterReader;
  parentLinks?: AgentParentLinks;
  /** When absent, every agent is forwarded without a model or effort read from its pane. */
  launchReadback?: LaunchReadback;
  /** Marks each row whose conversation is recorded on a paid key, and tells its record what it runs on. */
  paidPanes?: PaidPaneReader;
  livePermissionMode?: LivePermissionModeReader;
  slashCommands?: SlashCommandReader;
  /** Absent where this machine cannot read Claude Code's session files; the hello then says nothing. */
  claudeSessionStatus?: ClaudeSessionStatusReader;
  /** When absent, no pane is stamped with a run-and-notify run (CAI-6101). */
  activeRuns?: ActiveRunReader;
  /**
   * The Cairn agent ID records (CAI-2034): the executor records before each launch, and every
   * complete list is stamped from the store. Absent, lists carry no identity fields.
   */
  agentIdentities?: ConnectorAgentIdentities;
  sessionSettings?: SessionSettingsReader;
  commandProof?: CommandProofReader;
  rosterMutation?: ActionRosterMutation;
  /** Absent leaves every spawned Claude pane to meet the workspace trust dialog itself. */
  seedTrust?: ActionExecutorOptions["seedTrust"];
  /** Where agent.prompt writes attached images; absent, the hello does not offer them. */
  promptAttachments?: ActionExecutorOptions["promptAttachments"];
  /** Lists a directory's past conversations; absent, the hello does not offer agent.sessions.list. */
  sessionLister?: ActionExecutorOptions["sessionLister"];
  sessionTokens?: ActionExecutorOptions["sessionTokens"];
  /** The machine config's `connector.allowBypass`; absent refuses every bypass start. */
  allowBypass?: boolean;
  /** Skills hidden from "lane" sessions outside listed repositories; absent keeps all skills. */
  laneHiddenSkills?: ActionExecutorOptions["laneHiddenSkills"];
  /** The machine config's `connector.restartResume`; absent, no agent is started after a Herdr restart. */
  restartResume?: HerdrConfigBinding | undefined;
  /** The state root that holds the install's upgrade lock; no agent is started without it. */
  herdrUpgradeStateRoot?: string;
  processTable?: ActionExecutorOptions["processTable"];
  maxObservationActions?: number;
  corpusMcpFlags?: ActionExecutorOptions["corpusMcpFlags"];
  /** Starts catalog refresh at hello without delaying the handshake. */
  launchModels?: () => LaunchModels;
  codexModelEfforts?: () => CodexModelEfforts | undefined;
  /** Reads the current Gemini catalog for negotiated heartbeats without refreshing it. */
  readLaunchModels?: () => LaunchModels;
  readGeminiRouteModels?: () => GeminiRouteModels | undefined;
  museCatalogRead?: () => boolean;
  stopLaunchModels?: () => void;
  agentCliPresence?: () => AgentCliPresence | undefined;
  probeAgentCliPresence?: ActionExecutorOptions["probeAgentCliPresence"];
  probeAgentSignedOut?: ActionExecutorOptions["probeAgentSignedOut"];
  probeClaudeNeverOpened?: ActionExecutorOptions["probeClaudeNeverOpened"];
  /** Each CLI's launch route, read at every hello and heartbeat; if absent, it sends none. */
  launchRoutes?: () => LaunchRoutes;
  managedRoutes?: () => ManagedRoutes;
  /** This machine's harness versions, cached; a hello also asks for a fresh read. */
  harness?: Readonly<{
    current(): HarnessReport | undefined;
    refresh(): void;
    stop(): void | Promise<void>;
  }>;
  readMemberVersion?: (kind: "claude" | "codex") => Promise<HarnessReading<HarnessVersion>>;
  laneCalibrationStateRoot?: string;
  laneCalibrationLaunch?: () => LaneCalibrationLaunch | undefined;
  reviewCredentials?: () => import("@cairn/contract/fleet").ReviewCredentials | undefined;
  reviewCapacity?: ReviewCapacityPublisher | undefined;
  providerUsage?: ProviderUsageOptions;
  paidConversationsPath?: string;
  codexSessionRoute?: ActionExecutorOptions["codexSessionRoute"];
  readPaidModel?: ActionExecutorOptions["readPaidModel"];
  launchRoute?: ActionExecutorOptions["launchRoute"];
  ownSignIn?: ActionExecutorOptions["ownSignIn"];
  switchGatewayReady?: ActionExecutorOptions["switchGatewayReady"];
  geminiModels?: ActionExecutorOptions["geminiModels"];
  geminiAnswer?: ActionExecutorOptions["geminiAnswer"];
  newGeminiStart?: ActionExecutorOptions["newGeminiStart"];
  workspaceEnvironment?: NonNullable<ActionExecutorOptions["workspaceEnvironment"]>;
  /** The gateway key actions this machine serves; absent where no model gateway is configured. */
  gatewayKeys?: GatewayKeyActions;
  gatewaysMoving?: ActionExecutorOptions["gatewaysMoving"];
  gatewaysClosed?: ActionExecutorOptions["gatewaysClosed"];
  providerAccounts?: BalancerAccounts;
  providerEndpoints?: GatewayEndpointsPort;
  providerKeys?: BalancerKeys;
  laneCredentials?: LaneCredentialReadings;
  sampleGatewayHealth?: ((routes: Readonly<NonNullable<GatewayHealth["routes"]>>, publish: (reading: GatewayHealth) => void) => Promise<GatewayHealth>) | undefined;
  gatewayHealthRoutes?: () => Readonly<NonNullable<GatewayHealth["routes"]>>;
  /** Read at every hello on the gateway machine: the TeamClaude public CA the host hands to clients. */
  gatewayCa?: () => string | undefined;
  /** The fleet's gateway choice from each hello acknowledgment, absent when the host did not say. */
  onFleetModelGateway?: (fleet: ConnectorHelloAckFrame["modelGateway"]) => void;
  /** Where the host's word on a gateways move goes, and what holds new starts while it stands. */
  gatewayMove?: Pick<FleetGatewayFollower, "gatewaysMoving" | "hostMove" | "hostSaysMoving" | "moveHeard" | "starting">;
  /** The move that this machine's record has running, asked at every heartbeat, and the host's word on how it ended. */
  recordedMove?: Readonly<{ open: () => RoleNumber | undefined; ended: (move: EndedMove) => void; stop?: () => Promise<void>; asked?: () => void; disconnected?: () => void }>;
  /** Read at every hello and heartbeat: what this machine answers the host about who holds a role. */
  roles?: (answer: boolean) => readonly RoleReport[] | undefined;
  geminiGatewayCoverage?: ConstructorParameters<typeof UnroutedGemini>[0]["coverage"];
  /** Present where Muse conversations are read; the daemon client and feed answer from the same map. */
  museSessions?: MuseSessions;
  /** Windows only: the access list reads a Gemini launch is proven with, and where agy is. */
  windowsPrivacy?: StarterRecordPrivacy;
  resolveWindowsAgy?: WindowsAgyResolver | undefined;
  /** The ANTHROPIC_API_KEY baseline and its probe, started and stopped with the connector. */
  environmentProbe?: Readonly<{
    current(): LaunchEnvironment;
    start(): void;
    stop(): void;
    generationChanged(generation: number | undefined): void;
  }>;
  /** This release's build, sent in every hello; absent sends the explicit unknown value. */
  releaseBuild?: string;
  /** Read at every control hello and heartbeat; absent reports nothing. */
  corpusTools?: () => CorpusToolsReport;
  /** Reads an agent's default model around a model switch. */
  defaultModel?: ActionExecutorOptions["defaultModel"];
  /**
   * The vendor readers transcript.read serves from, with the configured clip and reply frame
   * bytes. The hello advertises transcript.read only while at least one reader is registered.
   */
  transcript?: Readonly<{
    readers?: Readonly<Partial<Record<TranscriptVendor, TranscriptReader>>>;
    inlineClipBytes?: number;
    replyFrameBytes?: number;
    geminiHome?: string | undefined;
  }>;
}>;

/** Observation-only connectors have no executor entries that delay fence acknowledgements. */
const emptyOutstandingSet: FenceOutstandingSet = {
  hasEntryBelow: () => false,
  hasEntryFromPreviousIncarnation: () => false,
  isEmpty: () => true,
  refuseUnissued: () => 0,
};

/** A promise and the one call that settles it, so every outcome path has a settler to reach. */
type Gate = Readonly<{ promise: Promise<void>; settle: () => void }>;

function openGate(): Gate {
  let settle: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

function corpusActionOptions(options: FleetConnectorOptions): Pick<ActionExecutorOptions, "corpusPublisher" | "corpusWriteResults" | "corpusInbox" | "corpusApproval" | "corpusApprovalVerifier"> {
  const { corpusPublisher, corpusWriteResults, corpusInbox, corpusApproval, corpusApprovalVerifier } = options;
  return {
    ...(corpusPublisher === undefined ? {} : { corpusPublisher }),
    ...(corpusWriteResults === undefined ? {} : { corpusWriteResults }),
    ...(corpusInbox === undefined ? {} : { corpusInbox }),
    ...(corpusApproval === undefined || corpusApprovalVerifier === undefined ? {} : { corpusApproval, corpusApprovalVerifier }),
  };
}

function reviewReceiptLookupHello(checkpoint: boolean, supported: true | undefined) {
  return checkpoint && supported ? { reviewRoundReceiptLookup: REVIEW_ROUND_RECEIPT_LOOKUP_VERSION } as const : {};
}

export function corpusApprovalHello(control: boolean, options: FleetConnectorOptions): Pick<ConnectorHelloFrame, "corpusPublishApprovalAccess"> {
  return control && options.corpusApproval !== undefined
    && options.corpusApprovalVerifier !== undefined ? { corpusPublishApprovalAccess: true } : {};
}

function promptAttachmentOptions(
  options: FleetConnectorOptions,
): Pick<ActionExecutorOptions, "promptAttachments"> {
  return options.promptAttachments === undefined ? {} : { promptAttachments: options.promptAttachments };
}

function startAttemptOptions(options: FleetConnectorOptions): Pick<ActionExecutorOptions, "startAttempts" | "laneCopies"> {
  const root = options.startAttemptStateRoot;
  const copies = options.laneCopies === undefined ? {} : { laneCopies: options.laneCopies };
  return root === undefined ? copies : { ...copies, startAttempts: new StartAttempts(root, options.credential.nodeId, undefined,
    (message, error) => options.onDiagnostic?.(message, error)) };
}

function agentPresenceOptions(options: FleetConnectorOptions): Pick<ActionExecutorOptions, "agentCliPresence" | "probeAgentCliPresence" | "probeAgentSignedOut" | "probeClaudeNeverOpened"> {
  return {
    ...(options.agentCliPresence === undefined ? {} : { agentCliPresence: options.agentCliPresence }),
    ...(options.probeAgentCliPresence === undefined ? {} : { probeAgentCliPresence: options.probeAgentCliPresence }),
    ...(options.probeAgentSignedOut === undefined ? {} : { probeAgentSignedOut: options.probeAgentSignedOut }),
    ...(options.probeClaudeNeverOpened === undefined ? {} : { probeClaudeNeverOpened: options.probeClaudeNeverOpened }),
  };
}

function livePermissionOptions({ livePermissionMode: reader }: FleetConnectorOptions) {
  return reader === undefined ? {} : { claudePermissionMode: async (sessionId: string, processStartedAt?: number) => await reader.claude(sessionId, processStartedAt),
    claudeSettingsBypass: async (argv: readonly string[], cwd: string) => await reader.claudeSettingsBypass(argv, cwd), failedTurns: reader,
    codexPermissionMode: async (sessionId: string) => await reader.codex(sessionId),
    codexSpeed: reader.codexSpeed.bind(reader) };
}

function museReadHello(options: FleetConnectorOptions): { museRead?: true } {
  return options.livePermissionMode?.readsMuse === true ? { museRead: true } : {};
}

function bypassOptions(options: FleetConnectorOptions): Pick<ActionExecutorOptions, "allowBypass" | "museRead" | "laneHiddenSkills"> {
  return {
    museRead: options.livePermissionMode?.readsMuse === true,
    ...(options.allowBypass === undefined ? {} : { allowBypass: options.allowBypass }),
    ...(options.laneHiddenSkills === undefined ? {} : { laneHiddenSkills: options.laneHiddenSkills }),
  };
}

function processTableOptions(
  options: FleetConnectorOptions,
): Pick<ActionExecutorOptions, "processTable" | "maxObservationActions"> {
  return {
    ...(options.processTable === undefined ? {} : { processTable: options.processTable }),
    ...(options.maxObservationActions === undefined ? {} : { maxObservationActions: options.maxObservationActions }),
  };
}

/** A Google sign-in's paste holds a code, so it travels only where a key may. */
function heldToSafeLink(accounts: BalancerAccounts, uplinkUrl: string): BalancerAccounts {
  return accounts.gemini === undefined || isSecretSafeLink(uplinkUrl) ? accounts : { ...accounts, gemini: refusingSignIn(accounts.gemini) };
}

function gatewayKeyOptions(options: FleetConnectorOptions): Pick<ActionExecutorOptions, "gatewayKeys" | "gatewaysClosed" | "gatewaysMoving" | "providerAccounts" | "providerEndpoints" | "providerKeys"> {
  return {
    ...(options.gatewayKeys === undefined ? {} : { gatewayKeys: options.gatewayKeys }),
    ...(options.gatewaysMoving === undefined ? {} : { gatewaysMoving: options.gatewaysMoving }),
    ...(options.gatewaysClosed === undefined ? {} : { gatewaysClosed: options.gatewaysClosed }),
    ...(options.providerAccounts === undefined ? {} : { providerAccounts: heldToSafeLink(options.providerAccounts, options.uplinkUrl) }),
    ...(options.providerEndpoints === undefined ? {} : { providerEndpoints: options.providerEndpoints }),
    // A key travels only where it cannot be read on the way.
    ...(options.providerKeys === undefined || !isSecretSafeLink(options.uplinkUrl) ? {} : { providerKeys: options.providerKeys }),
  };
}

function transcriptOptions(
  options: FleetConnectorOptions,
): Pick<ActionExecutorOptions, "transcripts" | "controlBufferedBytes" | "geminiHome"> {
  return {
    transcripts: {
      registry: new TranscriptReaderRegistry(options.transcript?.readers),
      inlineClipBytes: options.transcript?.inlineClipBytes ?? DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
      replyFrameBytes: options.transcript?.replyFrameBytes ?? MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
    },
    controlBufferedBytes: (link) => {
      if (!(link instanceof OwnedSocket)) {
        throw new Error("a transcript reply can only be paced on the control socket");
      }
      return link.socket.bufferedBytes();
    },
    ...(options.transcript?.geminiHome === undefined ? {} : { geminiHome: options.transcript.geminiHome }),
  };
}

/** Named once: the type and the copy both come from this list, so a key can't be in one and not the other. */
const LAUNCH_OPTION_KEYS = ["corpusMcpFlags", "launchRoute", "paidConversationsPath", "readPaidModel", "codexSessionRoute", "ownSignIn",
  "verifySpawnProfile", "codexResumeIsLegacy", "workspaceEnvironment", "claudeResume"] as const;

// newGeminiStart stays outside the list, a required key here and in bin.ts: left out, a new start would silently use the own sign-in.
function launchOptions(options: FleetConnectorOptions): Pick<ActionExecutorOptions, typeof LAUNCH_OPTION_KEYS[number]> & { newGeminiStart: ActionExecutorOptions["newGeminiStart"] } {
  const listed = Object.fromEntries(LAUNCH_OPTION_KEYS.flatMap((key) => options[key] === undefined ? [] : [[key, options[key]]]));
  return { ...listed, newGeminiStart: options.newGeminiStart };
}

/** A paid round claims, checks its lease, and writes its completion or failure; it never skips or uses subscription writes. */
export function allowsPaidJudgeOperation(operation: ReviewHistoryOperation): boolean {
  switch (operation.name) {
    case "judge.runs":
    case "judge.routing-counts": return true;
    case "judge.preflight": return !("check" in operation.arguments) && !("subscription" in operation.arguments);
    case "judge.claim": return operation.arguments.details.skip === false && !("subscription" in operation.arguments.details);
    case "judge.complete":
    case "judge.fail": return !("subscription" in operation.arguments.details);
    default: return false;
  }
}

function refuseSubscriptionRequest(tagged: boolean, link: OwnedSocket | null): void {
  if (!tagged) {
    throw new LocalJudgeRefusal("credential-unavailable", "A judge request needs the owner's credential handoff or the subscription tag");
  }
  // The data host holds no subscription claim, and its own history client denies the receipt read.
  if (link === null) throw new LocalJudgeRefusal("not-enrolled", "No subscription judge runs on this machine");
}

export class FleetConnector {
  private readonly checkedTerminals = new Map<string, string>();
  private readonly panesWithImageDrafts = new Map<string, PromptDeliveryAgentKind>();
  private readonly options: FleetConnectorOptions;
  private readonly socketFactory: UplinkSocketFactory | undefined;
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private readonly onRevoked: (error: ConnectorTerminalError) => void;
  private readonly configuredDirectoryListing: ConnectorDirectoryListingPort | undefined;
  private readonly actionExecutor: ActionExecutor | undefined;
  private readonly backoff: BoundedBackoff;
  private readonly book: LegBook<SessionObserver>;
  private readonly loggedDroppedFields = new Set<string>();
  private readonly epochByObservation = new Map<string, number>();
  /** The newest geometry asked for while a leg dials; its observer starts once, at that size. */
  private readonly dialingGeometry = new WeakMap<SessionLeg<SessionObserver>, ObserverGeometry>();
  private readonly fence: ConnectorFence;
  private readonly nodeLock: NodeLock | undefined;
  private readonly dispatchRoster: DispatchRosterReader | undefined;
  private readonly laneTickets: LaneTicketReader | undefined;
  private controlLink: OwnedSocket | undefined;
  private museCatalogLink: OwnedSocket | undefined;
  private memberLaunchRead: MemberLaunchRead | undefined;
  private readonly reviewHistory: ReviewHistoryClient;
  private readonly localReviewJudge: LocalReviewJudge;
  private controlLinkId = "";
  private activeControlToken: object | undefined;
  private gatewayHealthInFlight = false;
  private gatewayAck: { link: OwnedSocket; binding: string; gemini: boolean } | undefined;
  private lastGatewayProbeAt = Number.NEGATIVE_INFINITY;
  private usageHeartbeat: ProviderUsageHeartbeat | undefined;
  private receiptAdmittedLink: OwnedSocket | undefined;
  private readonly spawnRelay: SpawnRelayRequester;
  private readonly startAttempts: StartAttempts | undefined;
  private readonly mergedPullRequestsRequests = new Map<string, { link: OwnedSocket; resolve(result: MergedPullRequestsResult): void }>();
  private readonly githubTokenRequests = new Map<string, { link: OwnedSocket | undefined; send(link: OwnedSocket): void;
    reportLinkDown: ((down: boolean) => void) | undefined; resolve(result: GitHubTokenResult, kind: GitHubTokenRequestKind): void }>();
  private readonly laneAttemptsRequests = new Map<string, { link: OwnedSocket; resolve(result: LaneAttemptsResult): void }>();
  private readonly corpusRelay: CorpusRelayRequester | undefined;
  private readonly agentProfile: AgentProfileRequester;
  private readonly spawnProfileAuthorization: AgentProfileRequester;
  private readonly profileReconciler: AgentProfileReconciler | undefined;
  private readonly profileLinkAbort = new WeakMap<OwnedSocket, AbortController>();
  private profileRevoked = false;
  private readonly selfRevoke: SelfRevokeRequester;
  private revocationAwaitingReceipt: string | undefined;
  /** The host's version when its last answer to this connector's hello was a version refusal. */
  private refusedPlaneVersion: number | undefined;
  private readonly feedDeadlineTimer: UplinkTimer;
  private readonly dialDeadlineTimer: UplinkTimer;
  private feedDeadline: unknown;
  private feedServingLink: OwnedSocket | undefined;
  private judgeHistoryAckLink: OwnedSocket | undefined;
  private feedUnsubscribe: FeedUnsubscribe | undefined;
  private daemonGeneration: number | undefined;
  private readonly restoredWorkspaces: RestoredWorkspaces | undefined;
  private readonly restartSweep: RestartSweep | undefined;
  private nextCopyObservation = 0;
  private readonly nextCopyDiagnostic = new Map<string, number>();
  private copySweep: AbortController | undefined;
  /** The pane list read with the newest agent list; absent when it could not be read whole. */
  private listedPanes: readonly ListedPane[] | undefined;
  private goneCounts: GoneCounts = { since: new Map() };
  private readonly herdrRun = new HerdrRun();
  private observeStarts: ReturnType<ActionExecutor["advertisedHelloActions"]>["observeManagedStarts"] | undefined;
  private latestAgentList: Extract<RawFeedEvent, { event: "agent.list" }> | undefined;
  private freshLists = 0;
  private readonly unroutedGemini: UnroutedGemini | undefined;
  private readonly geminiSessions: GeminiSessionSync | undefined;
  private readonly museSync: GeminiSessionSync | undefined;
  private slashCommandsUnsubscribe: FeedUnsubscribe | undefined;
  private reconnectTimer: unknown;
  /** The plane version last logged as refusing this connector, so a redial on backoff logs once. */
  private loggedPlaneVersion: number | undefined;
  private readonly reconnectDelayTimer: UplinkTimer;
  private revoked: ConnectorTerminalError | undefined;
  private stopped = false;
  private readonly localReviewStop = new AbortController();
  private localReviewListener: Promise<{ close(): Promise<void> } | undefined> | undefined;
  private resetStarting: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private nodeLockReleased = false;
  private readonly laneCalibration: LaneCalibrationPublication | undefined;
  private signInPair: SignInPairReader | undefined;

  public constructor(options: FleetConnectorOptions) {
    this.options = options;
    this.onDiagnostic = neverThrows(options.onDiagnostic ?? (() => undefined));
    this.laneCalibration = options.laneCalibrationStateRoot === undefined ? undefined : new LaneCalibrationPublication(
      options.laneCalibrationStateRoot, options.credential.nodeId,
      () => observeLaneCalibration(options.harness?.current(), options.laneCalibrationLaunch?.()), this.onDiagnostic,
    );
    this.socketFactory = options.socketFactory;
    this.onRevoked = neverThrows(options.onRevoked ?? (() => undefined));
    this.agentProfile = new AgentProfileRequester(systemReconnectDelayTimer);
    this.spawnProfileAuthorization = new AgentProfileRequester(systemReconnectDelayTimer);
    this.profileReconciler = this.createProfileReconciler(options);
    this.feedDeadlineTimer = options.feedDeadlineTimer ?? systemFeedDeadlineTimer;
    this.dialDeadlineTimer = options.dialDeadlineTimer ?? systemFeedDeadlineTimer;
    this.reconnectDelayTimer = options.reconnectDelayTimer ?? systemReconnectDelayTimer;
    this.selfRevoke = new SelfRevokeRequester(() => {
      const link = this.controlLink;
      return !this.stopped && link !== undefined && this.receiptAdmittedLink === link ? link : undefined;
    });
    this.spawnRelay = new SpawnRelayRequester(() => {
      const link = this.controlLink;
      return !this.stopped && link !== undefined && this.receiptAdmittedLink === link && this.feedServingLink === link ? link : undefined;
    });
    this.corpusRelay = options.corpusRelay === undefined ? undefined : new CorpusRelayRequester({
      nodeId: options.credential.nodeId,
      readyLink: () => {
        const link = this.controlLink;
        return link !== undefined && this.receiptAdmittedLink === link && this.feedServingLink === link ? link : undefined;
      },
      refusedPlaneVersion: () => this.refusedPlaneVersion,
      supportsDirectWriteReceipts: (link) => this.directWriteReceiptLink === link,
      knowledgeRecordUpgrade: (link) => this.offeredKnowledgeRecordLink !== link ? "this machine's connector"
        : this.knowledgeRecordLink !== link ? "the sidecar" : undefined,
      knowledgeReadUpgrade: (link) => this.offeredKnowledgeReadLink !== link ? "this machine's connector"
        : this.knowledgeReadLink !== link ? "the sidecar" : undefined,
      knowledgeNameTopicUpgrade: (link) => this.offeredKnowledgeNameTopicLink !== link ? "this machine's connector"
        : this.knowledgeNameTopicLink !== link ? "the sidecar" : undefined,
      knowledgeQuizUpgrade: (link) => this.offeredKnowledgeQuizLink !== link ? "this machine's connector"
        : this.knowledgeQuizLink !== link ? "the sidecar" : undefined,
      knowledgeTopicListUpgrade: (link) => this.offeredKnowledgeTopicListLink !== link ? "this machine's connector"
        : this.knowledgeTopicListLink !== link ? "the sidecar" : undefined,
      timer: options.corpusRelay.timer ?? systemReconnectDelayTimer,
      replyTimeoutMs: options.corpusRelay.replyTimeoutMs,
      readinessWaitMs: options.corpusRelay.readinessWaitMs,
      onDiagnostic: (message) => this.onDiagnostic(message),
    });
    this.configuredDirectoryListing = options.directoryListing;
    this.dispatchRoster = options.dispatchRoster;
    this.laneTickets = options.startAttemptStateRoot === undefined
      ? undefined : new LaneTicketReader(options.startAttemptStateRoot, options.credential.nodeId);
    // One transient control connection per settled resize, debounced here rather than only in the
    // browser: a stale tab or a second viewer would otherwise reach the pty undebounced.
    const resizeDebouncer = new PaneResizeDebouncer({
      apply: async (request) => {
        const resize = resizePaneThroughControl({
          socketPath: options.daemon.clientSocketPath,
          paneId: request.paneId,
          geometry: { width: request.columns, height: request.rows },
          protocolVersion: options.daemon.protocolVersion,
          timeoutMs: options.daemon.helloTimeoutMs,
          maxFrameBytes: options.daemon.maxFrameBytes,
          readPaneRows: async (paneId) => {
            const daemonClient = options.daemonClient;
            if (daemonClient === undefined) {
              throw new Error("This connector has no daemon client to confirm a resize with");
            }
            let result;
            try {
              result = await daemonClient.request(
                options.credential.nodeId,
                "pane.get",
                { pane_id: paneId },
                "pane_info",
              );
            } catch (error: unknown) {
              if (error instanceof HerdrDaemonResponseError) {
                throw new PaneReadRefusedError(
                  `${error.daemonError.code}: ${error.daemonError.message}`,
                );
              }
              throw error;
            }
            return paneRowsFromPaneGet(result);
          },
          ...(options.resizeSocketFactory === undefined
            ? {}
            : { socketFactory: options.resizeSocketFactory }),
        });
        // A plain terminal has no viewer geometry to restore, so it keeps no applied record, an agent page's included.
        if (request.expectedTerminalId !== undefined) options.appliedPaneGeometry?.forget(request.paneId);
        const tracked = request.expectedTerminalId === undefined
          ? options.appliedPaneGeometry?.track(request.paneId, request, resize) : undefined;
        const outcome = await (tracked ?? resize);
        return {
          kind: outcome.kind,
          ...(outcome.geometry === undefined
            ? {}
            : { geometry: { columns: outcome.geometry.width, rows: outcome.geometry.height } }),
          ...(outcome.requested === undefined
            ? {}
            : { requested: { columns: outcome.requested.width, rows: outcome.requested.height } }),
          ...(outcome.confirmed === undefined ? {} : { confirmed: outcome.confirmed }),
          ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        };
      },
      readOccupant: async (paneId) => {
        const daemonClient = options.daemonClient;
        if (daemonClient === undefined) {
          throw new Error("This connector has no daemon client to read a pane's occupant with");
        }
        const listing = await daemonClient.request(options.credential.nodeId, "agent.list", {}, "agent_list");
        return paneOccupantFromAgentList(listing, paneId);
      },
      readTerminalId: async (paneId) => await this.readTerminalId(paneId),
      ...(options.resizeDebounceMs === undefined ? {} : { debounceMs: options.resizeDebounceMs }),
      ...(options.resizeTimer === undefined ? {} : { timer: options.resizeTimer }),
    });
    const { daemonClient } = options;
    const starts = startAttemptOptions(options);
    this.startAttempts = starts.startAttempts;
    this.unroutedGemini = this.createGeminiDetector(starts.startAttempts, daemonClient);
    this.geminiSessions = this.createGeminiSessionSync(daemonClient);
    this.museSync = this.createMuseSync(daemonClient);
    this.restoredWorkspaces = this.createRestoredWorkspaces(daemonClient);
    const actionExecutor = daemonClient === undefined
      ? undefined
      : new ActionExecutor({
          appAgent: options.appAgent,
          codexSkills: options.slashCommands?.codexSkillNames.bind(options.slashCommands),
          ...this.museProofOptions(),
          reviewRoundCheckpoint: options.reviewRoundCheckpoint,
          reviewRoundWrite: options.reviewRoundWrite,
          githubLaneCommands: options.githubLaneCommands,
          githubLaneReady: options.githubLaneReady,
          terminalReset: {},
          countStart: async (start) => await (options.gatewayMove?.starting(start) ?? start()),
          readGithubWithoutRepository: options.readGithubWithoutRepository,
          githubCommandMissing: options.githubCommandMissing,
          resizePane: (request, admission) => resizeDebouncer.resize(request, admission),
          onEffortKey: (paneId) => options.launchReadback?.effortKeySent(paneId),
          defaultModel: options.defaultModel,
          onModelSwitch: (paneId, sessionId, at) => options.launchReadback?.modelSwitched(paneId, sessionId, at),
          checkedTerminals: this.checkedTerminals,
          panesWithImageDrafts: this.panesWithImageDrafts,
          nodeId: options.credential.nodeId,
          agentProfileStateRoot: options.agentProfileStateRoot,
          ...starts,
          windowsPrivacy: options.windowsPrivacy,
          resolveWindowsAgy: options.resolveWindowsAgy,
          startProcessReader: options.agentIdentities?.processes?.reader,
          ...(process.platform === "linux" ? { readLaunchProcessClockMs: readLinuxProcessClockMs } : {}),
          ...agentPresenceOptions(options),
          switchClaudeSessions: async () => await options.claudeSessionStatus?.sessionsByProcess(),
          switchRoute: (kind) => ({ managed: options.managedRoutes?.()[kind], current: options.launchRoutes?.()[kind] }),
          switchGatewayReady: options.switchGatewayReady,
          geminiModels: options.geminiModels,
          geminiAnswer: options.geminiAnswer,
          switchGeminiRoute: () => options.managedRoutes?.().gemini,
          agyProcesses: async () => await this.agyProcesses(),
          switchGeminiConversation: async (pid: number) => {
            const held = (await readHeldConversations([pid], this.geminiLockOptions())).get(pid);
            return typeof held === "object" ? held.conversation : undefined;
          },
          client: daemonClient,
          unroutedGemini: this.unroutedGemini,
          maxBudgetMilliseconds:
            options.maxActionBudgetMilliseconds
            ?? DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS,
          maxOutstandingActions:
            options.maxOutstandingActions ?? DEFAULT_CONNECTOR_UPLINK_MAX_OUTSTANDING_ACTIONS,
          isCurrentLink: (link) => this.controlLink === link,
          currentLaunchConnection: () => {
            const link = this.receiptAdmittedLink;
            const generation = this.daemonGeneration;
            return link !== undefined && this.controlLink === link && generation !== undefined ? { link, generation } : undefined;
          },
          isAdmittedLink: (link) => this.receiptAdmittedLink === link,
          supportsStartLaunchProof: link => this.launchProofLink === link,
          supportsStartRefusalCause: link => this.startRefusalCauseLink === link,
          observesProfileEpoch: (link, identity) => this.controlLink === link && this.profileLinkReady(this.controlLink)
            && this.agentProfile.observesEpoch(this.controlLink, identity),
          refreshProfileEpoch: async (link, signal) => this.controlLink === link && this.profileLinkReady(this.controlLink)
            && (await this.agentProfile.request(this.controlLink, { operation: "desired" }, undefined, signal)).outcome === "desired",
          authorizeSpawnProfile: async (link, requestId, identity, signal) => {
            const control = this.controlLink;
            if (control === undefined || control !== link || !this.profileLinkReady(control)) return false;
            const grant = await this.spawnProfileAuthorization.request(control, { operation: "authorize-workspace", identity }, requestId, signal);
            return grant.outcome === "authorize-workspace" && this.profileLinkReady(control) && !signal.aborted;
          },
          ...(options.directoryListing === undefined
            ? {}
            : { directoryListing: options.directoryListing, directoryResolver: options.directoryListing }),
          ...corpusActionOptions(options),
          ...(options.actionClock === undefined ? {} : { clock: options.actionClock }),
          ...(options.actionTimer === undefined ? {} : { timer: options.actionTimer }),
          ...this.parentActionOptions(),
          laneIdentity: this.laneIdentity(),
          ...(options.seedTrust === undefined ? {} : { seedTrust: options.seedTrust }),
          ...promptAttachmentOptions(options),
          ...(options.sessionLister === undefined ? {} : { sessionLister: options.sessionLister }),
          agentRestarts: async (dismiss, assertWanted) => await this.restartSweep?.answer(dismiss, assertWanted)
            ?? { state: "off", ...(dismiss === undefined ? {} : { refused: "this machine restarts nothing" }) },
          cancelMissingSwitch: async (id, assertWanted, keepClosed) =>
            await this.restartSweep?.cancelSwitch(id, assertWanted, keepClosed) ?? "not-missing",
          ...livePermissionOptions(options),
          ...bypassOptions(options),
          ...(options.agentIdentities === undefined ? {} : { identities: options.agentIdentities.port }),
          sessionSettings: options.sessionSettings,
          sessionTokens: options.sessionTokens,
          commandProof: options.commandProof,
          ...processTableOptions(options),
          ...this.restoredWorkspaceActionOptions(),
          ...launchOptions(options),
          ...transcriptOptions(options),
          ...gatewayKeyOptions(options),
          onDiagnostic: (message, error) => this.onDiagnostic(message, error),
        });
    this.actionExecutor = actionExecutor;
    this.restartSweep = this.createRestartSweep();
    this.reviewHistory = new ReviewHistoryClient(options.reviewHistory, options.credential.nodeId,
      link => this.judgeHistoryAckLink === link && this.reviewHistoryLink() === link && link.outcome.kind === "held" && link.socket.isOpen());
    this.localReviewJudge = new LocalReviewJudge(() => this.reviewJudgeLink(), () => this.reviewHistory.busy,
      (request, link, signal, window) => this.runLocalReviewJudge(request, link, signal, window), undefined, line => this.onDiagnostic(line));
    this.fence = new ConnectorFence({
      outstanding: actionExecutor?.fenceOutstandingSet
        ?? options.outstanding
        ?? emptyOutstandingSet,
      currentLink: () => this.controlLink,
      sendAck: (frame) => this.sendOnControlLink(frame),
      legId: () => this.controlLinkId,
      onDiagnostic: (message, error) => {
        this.onDiagnostic(message, error);
      },
    });
    actionExecutor?.setFence(this.fence);
    this.backoff = new BoundedBackoff({
      initialDelayMs: options.reconnectInitialDelayMs,
      maxDelayMs: options.reconnectMaxDelayMs,
    });
    this.nodeLock = options.nodeLock;
    this.book = new LegBook<SessionObserver>({
      closeGraceMs: options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS,
      onDiagnostic: (message, error) => {
        this.onDiagnostic(message, error);
      },
      onTerminal: (leg) => {
        // The sidecar ring refuses an epoch it has already seen, so the count outlives the leg.
        // A single-use id is never reopened, so keeping its epoch would only grow the map.
        if (isSingleUseObservationId(leg.observationId)) return;
        this.epochByObservation.set(leg.observationId, leg.observer.stats.observationEpoch);
      },
    });
  }

  /** Set once, and only for an outcome no reconnect can recover from. */
  public get terminalOutcome(): ConnectorTerminalError | undefined {
    return this.revoked;
  }

  /** The fence this connector enforces, which the executor consults before every daemon write. */
  public get executionFence(): ConnectorFence {
    return this.fence;
  }

  /**
   * The link a request is captured on at receipt. Identity is object identity, so a reconnect makes
   * every request captured on the old one stale without any value having to be compared.
   */
  public currentControlLink(): object | undefined {
    return this.controlLink;
  }

  public get openSessionCount(): number {
    return this.book.size;
  }

  public get openSessionStates(): readonly LegState[] {
    return this.book.states;
  }

  /** The observations this connector still holds a leg for, which is the map read from outside. */
  public get openSessionIds(): readonly string[] {
    return this.book.observationIds;
  }

  /** Resources this connector asked to go and could not release. */
  public get leakedResources(): readonly LeakedResource[] {
    return this.book.leakedResources;
  }

  public get directoryListing(): DirectoryListingPort | undefined {
    return this.configuredDirectoryListing;
  }

  public sessionStats(observationId: string): SessionObserverStats | undefined {
    return this.book.get(observationId)?.observer.stats;
  }

  public start(): void {
    if (this.stopPromise !== undefined) throw new Error("Stopped connector cannot restart");
    this.stopped = false;
    this.options.corpusReader?.start();
    this.dispatchRoster?.start();
    this.options.environmentProbe?.start();
    void this.options.corpusPublication?.start();
    if (this.options.fleetSettings?.startReset !== undefined) {
      if (this.nodeLock === undefined || this.nodeLockReleased) {
        this.onDiagnostic("connector settings reset unavailable", new Error("reset requires the node lock"));
      } else {
        this.resetStarting = Promise.resolve().then(() => this.options.fleetSettings?.startReset?.())
          .catch((error: unknown) => this.onDiagnostic("connector settings reset unavailable", error));
      }
    }
    this.dialControl();
  }

  public stop(): Promise<void> {
    if (this.stopPromise !== undefined) return this.stopPromise;
    const budget = (this.options.shutdown ?? new ShutdownBudget(undefined, (error) => this.onDiagnostic("connector shutdown failed", error))).scope();
    let finish!: () => void;
    let fail!: (error: unknown) => void;
    this.stopPromise = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    this.stopped = true;
    this.options.onStop?.();
    let moveDrain: Promise<void> = Promise.resolve();
    budget.attempt(() => { moveDrain = this.options.recordedMove?.stop?.() ?? Promise.resolve(); });
    void moveDrain.catch((error: unknown) => budget.fail(error));
    const judgeDrainMs = Math.max(0, Math.min(this.localReviewJudge.stopDrainMs, budget.start() - 1_000 - budget.clock.now()));
    const judgeDrain = this.localReviewJudge.stop(judgeDrainMs);
    const judgeCancellation = this.reviewHistory.judgeCancellation;
    this.localReviewStop.abort();
    this.usageHeartbeat?.close();
    budget.attempt(() => this.options.reviewCapacity?.close?.());
    // Admission closes before callbacks can re-enter stop or submit another key action.
    let keyDrain: Promise<void> = Promise.resolve();
    let admissionClosed = false;
    budget.attempt(() => { keyDrain = this.options.gatewayKeys?.stop() ?? Promise.resolve(); admissionClosed = true; });
    budget.start();
    void keyDrain.catch(() => undefined);
    // No close on the way out: resetting the feed generation makes daemon calls fail; startup recovery closes unfinished workspaces.
    let harnessStop: Promise<void> = Promise.resolve();
    budget.attempt(() => { harnessStop = Promise.resolve(this.options.harness?.stop()); });
    void harnessStop.catch(() => undefined);
    for (const stop of [() => this.dispatchRoster?.stop(), () => this.laneTickets?.close(),
      () => this.options.slashCommands?.stop(), () => this.options.environmentProbe?.stop(), () => this.options.stopLaunchModels?.(),
      () => this.options.fleetSettings?.stop(), () => this.options.corpusPublication?.stop()]) budget.attempt(stop);
    const corpusReaderStop = Promise.all([Promise.resolve().then(() => this.options.corpusReader?.stop()),
      Promise.resolve().then(() => this.options.appAgent?.stop())]).then(() => undefined);
    void corpusReaderStop.catch(() => undefined);
    if (this.reconnectTimer !== undefined) {
      budget.attempt(() => this.reconnectDelayTimer.clearTimeout(this.reconnectTimer));
      this.reconnectTimer = undefined;
    }
    budget.attempt(() => this.clearFeedDeadline());
    budget.attempt(() => this.unsubscribeFromFeed());
    budget.attempt(() => this.options.daemonClient?.setFeedGeneration?.(undefined));
    const control = this.controlLink;
    this.controlLink = undefined;
    this.reviewHistory.close();
    budget.attempt(() => this.options.reviewHistory?.close?.());
    this.activeControlToken = undefined;
    this.receiptAdmittedLink = undefined;
    this.options.laneCredentials?.bind(undefined, undefined);
    budget.attempt(() => this.fence.controlLinkChanged());
    budget.attempt(() => this.restartSweep?.stop());
    budget.attempt(() => this.actionExecutor?.stop());
    budget.attempt(() => { if (control !== undefined) this.corpusRelay?.linkGone(control); });
    budget.attempt(() => { if (control !== undefined) this.profileLinkGone(control); });
    budget.attempt(() => this.selfRevoke.stop());
    budget.attempt(() => { if (control !== undefined) this.spawnRelay.linkGone(control); });
    for (const request of this.githubTokenRequests.values()) request.resolve({ kind: "unavailable" }, "stopped");
    for (const request of this.laneAttemptsRequests.values()) request.resolve({ kind: "sidecar-unreachable" });
    for (const request of this.mergedPullRequestsRequests.values()) request.resolve({ kind: "unread" });
    const release = (judgeDrained: boolean) => {
      budget.attempt(() => control?.release("connector stopping"));
      budget.attempt(() => this.closeEveryLeg("connector stopping"));
      return this.stopResetAndRelease(budget, keyDrain, admissionClosed, harnessStop, corpusReaderStop, moveDrain, judgeDrained);
    };
    const drainJudge = async () => {
      const [, cancelled] = await Promise.all([judgeDrain, judgeCancellation]);
      if (cancelled === false) throw new Error("Judge history cancellation could not be sent");
    };
    const stopped = judgeDrain === undefined && judgeCancellation === undefined ? release(true)
      : budget.run("review judge drain", drainJudge, judgeDrainMs, 1_000).then(release);
    void stopped.then(() => {
      if (budget.failures.length > 0) fail(budget.failures[0]);
      else finish();
    }, fail);
    return this.stopPromise;
  }

  private async stopResetAndRelease(
    budget: ShutdownBudget,
    keyDrain: Promise<void>,
    admissionClosed: boolean,
    harnessStop: Promise<void>,
    corpusReaderStop: Promise<void>,
    moveDrain: Promise<void>,
    judgeDrained: boolean,
  ): Promise<void> {
    const gatewayClosed = this.options.stopReviewGateway === undefined || await budget.run(
      "yo adapter stop", this.options.stopReviewGateway, 500, 1_000,
    );
    const reviewClosed = this.localReviewListener === undefined || await budget.run("review listener close", async () => {
      await (await this.localReviewListener)?.close();
    }, 500, 1_000);
    const readerDrained = await budget.run("corpus reader", () => corpusReaderStop, 3_000, 2_000);
    // An unfinished config read still has the Claude home as its working directory, so stop waits for it to be killed.
    await budget.run("harness stop", () => harnessStop, 3_000, 2_000);
    await budget.run("reset", () => this.resetStarting, 500, 2_000);
    await budget.run("reset", () => this.options.fleetSettings?.stopReset?.(), 500, 2_000);
    const drained = await budget.run("key drain", () => keyDrain, SHUTDOWN_KEY_DRAIN_MS, 1_500);
    const moveDrained = await budget.run("move drain", () => moveDrain, SHUTDOWN_KEY_DRAIN_MS, 1_500);
    const profileDrained = this.profileReconciler === undefined
      || await budget.run("agent profile", () => this.profileReconciler?.drained(), 3_000, 1_500);
    if (drained && moveDrained && admissionClosed && readerDrained && profileDrained && reviewClosed && judgeDrained && gatewayClosed) {
      await budget.run("lock release", () => this.releaseNodeLock(), 500, 1_000);
    }
    else budget.pending.add("lock release");
  }

  private async releaseNodeLock(): Promise<void> {
    const lock = this.nodeLock;
    if (lock === undefined) {
      return;
    }
    try {
      await lock.release();
      this.nodeLockReleased = true;
    } catch (error: unknown) {
      this.onDiagnostic(`the node lock at ${lock.path} refused to release`, error);
      throw error;
    }
  }

  private directWriteReceiptLink: OwnedSocket | undefined;
  private offeredKnowledgeRecordLink: OwnedSocket | undefined;
  private knowledgeRecordLink: OwnedSocket | undefined;
  private offeredKnowledgeReadLink: OwnedSocket | undefined;
  private knowledgeReadLink: OwnedSocket | undefined;
  private offeredKnowledgeTopicListLink: OwnedSocket | undefined;
  private knowledgeTopicListLink: OwnedSocket | undefined;
  private offeredKnowledgeNameTopicLink: OwnedSocket | undefined;
  private knowledgeNameTopicLink: OwnedSocket | undefined;
  private offeredKnowledgeQuizLink: OwnedSocket | undefined;
  private knowledgeQuizLink: OwnedSocket | undefined;
  private startRefusalCauseLink: OwnedSocket | undefined;
  private museRelayLink: OwnedSocket | undefined;
  private geminiRelayLink: OwnedSocket | undefined;
  private claudeResumeRelayLink: OwnedSocket | undefined;
  private resumeParentMachineLink: OwnedSocket | undefined;
  private laneAttemptsReadLink: OwnedSocket | undefined;
  private startOnlyRelayLink: OwnedSocket | undefined;
  private geminiKindLink: OwnedSocket | undefined;
  private geminiRouteModelsLink: OwnedSocket | undefined;
  private directorRoleLink: OwnedSocket | undefined;
  private launchProofLink: OwnedSocket | undefined;
  private offeredLaunchProofLink: OwnedSocket | undefined;
  private offeredGeminiKindLink: OwnedSocket | undefined;
  private offeredProviderKeysLink: unknown;


  private placementAck: { link: OwnedSocket | undefined; version: number | undefined } | undefined;

  private createRestartSweep(): RestartSweep | undefined {
    const { restartResume: binding, herdrUpgradeStateRoot: lockRoot, agentIdentities: identities, daemonClient, agentProfileStateRoot } = this.options;
    if (lockRoot === undefined || identities === undefined || daemonClient === undefined) return undefined;
    const nodeId = this.options.credential.nodeId;
    const { updateSwitch, completeSwitch } = identities.port;
    const processReader = identities.processes?.reader;
    const readMuseMode = museSessionLaunchReader({ museHome: resolveMuseHome(), seeks: "mode",
      limit: () => AbortSignal.timeout(SESSION_READ_LIMIT_MS) });
    const switches = updateSwitch === undefined || completeSwitch === undefined || processReader === undefined ? undefined : {
      update: async (switchId: string, change: Parameters<typeof updateSwitch>[1]) => await updateSwitch(switchId, change),
      complete: async (switchId: string, launched: Parameters<typeof completeSwitch>[1]) => await completeSwitch(switchId, launched),
      prepareGeminiSwitch: async (...args: Parameters<LaunchReadback["prepareGeminiSwitch"]>) =>
        await this.options.launchReadback?.prepareGeminiSwitch(...args),
      readBirth: async (pid: number) => await processReader.readBirth(pid),
      read: async (switchId: string) => {
        const store = await identities.port.read();
        return store.kind === "ok" ? store.records.find((record) => record.switch?.id === switchId)?.switch : undefined;
      },
      readPane: async (paneId: string) => parseHerdrListedPanes({ result: { panes: [
        (await daemonClient.request(nodeId, "pane.get", { pane_id: paneId }, "pane_info")).pane] } })?.[0],
      listedAgent: async (paneId: string) => {
        const agent = (await daemonClient.request(nodeId, "agent.get", { target: paneId }, "agent_info")).agent as
          Readonly<{ name?: unknown; agent_session?: Readonly<{ value?: unknown }> }> | undefined;
        const name = agent?.name, sessionId = agent?.agent_session?.value;
        return { ...(typeof name === "string" && name !== "" ? { name } : {}), ...(typeof sessionId === "string" ? { sessionId } : {}) };
      },
      rename: async (paneId: string, name: string) => { await daemonClient.request(nodeId, "agent.rename", { target: paneId, name }, "agent_info"); },
      shellPrompt: async (info: unknown) => await shellPrompt(info, process.platform, undefined, this.onDiagnostic),
      readMode: async (sessionId: string, startedAt: number) => await this.options.livePermissionMode?.claude(sessionId, startedAt),
      readCodexMode: async (sessionId: string) => await this.options.livePermissionMode?.codex(sessionId),
      readCodexSpeed: async (sessionId: string, sinceMs: number) => await this.options.livePermissionMode?.codexSpeed(sessionId, sinceMs),
      readMuseMode: async (sessionId: string, sinceMs: number) => {
        const reading = await readMuseMode({ sessionId, sinceMs, currentResume: true });
        return reading.cutOff || reading.missing ? undefined : reading.mode;
      },
      settingsBypass: async (argv: readonly string[], cwd: string) =>
        await this.options.livePermissionMode?.claudeSettingsBypass(argv, cwd) ?? "unread",
    };
    if (binding === undefined && switches === undefined) return undefined;
    const muse = this.museProofOptions().museProof;
    return new RestartSweep({
      ...(muse?.back === undefined ? {} : { muse: {
        backProcess: (info) => museBackProcess(info, { onDiagnostic: this.onDiagnostic }),
        held: muse.held,
      } }),
      ...(binding === undefined ? {} : { gate: new HerdrRestoreGate(() => binding, daemonHerdrConfigLocator(daemonClient, nodeId)) }),
      ...(switches === undefined ? {} : { switches }),
      gatewaysMoving: () => this.gatewaysMoving(),
      takeUpgradeLock: async () => await takeHerdrUpgradeLock(lockRoot),
      herdrSession: identities.port.herdrSession,
      read: async () => await identities.port.read(),
      write: (decision) => identities.hintWriter.write([decision]),
      idle: async () => await identities.hintWriter.idle(),
      closeSwitch: async (switchId, assertWanted, keepClosed) =>
        await identities.port.cancelSwitch?.(switchId, assertWanted, true, keepClosed) ?? { kind: "not-found" },
      ready: () => this.resumeReady(),
      resume: async (target) => await this.resumeInPane(target),
      processInfo: async (paneId) =>
        (await daemonClient.request(nodeId, "pane.process_info", { pane_id: paneId }, "pane_process_info")).process_info,
      processTable: async () => await this.readPaneShellTable(),
      geminiBack: async (pane, info, sessionId) => await geminiIsBack({ attempts: this.startAttempts,
        daemonIdentity: () => daemonClient.readSocketIdentity?.(), lock: this.geminiLockOptions(),
        windowsReading: (terminalId, pid) => this.geminiSessions?.readingFor(terminalId, pid) ?? "unknown",
        windowsGatewayBack: async (pane, conversation) => await this.geminiSessions?.windowsGatewayBack(pane, conversation) === true,
      }, pane, info, sessionId),
      geminiHeld: async (sessionId) => await readLockHeld(sessionId, this.geminiLockOptions()),
      claudeSessions: async () => await this.options.claudeSessionStatus?.sessionsByProcess() ?? new Map(),
      liveClaudeSessions: async () => this.options.claudeSessionStatus === undefined
        ? new Set() : await this.options.claudeSessionStatus.liveSessions(),
      listAgents: async () => parseHerdrAgentListResponse({ result: {
        ...await daemonClient.request(nodeId, "agent.list", {}, "agent_list"), type: "agent_list" } }),
      agyProcesses: async () => await this.agyProcesses(),
      commandLines: async () => process.platform === "win32"
        ? await readWindowsCommandLines(PANE_SHELL_TABLE_TIMEOUT_MS, COMMAND_LINES_MAX_BYTES, this.localReviewStop.signal,
          message => this.onDiagnostic(message))
        : await readPosixCommandLines(PANE_SHELL_TABLE_TIMEOUT_MS, COMMAND_LINES_MAX_BYTES),
      checkProfile: async (sessionId) => {
        if (agentProfileStateRoot !== undefined) await refuseClaudeProfileResume(agentProfileStateRoot, nodeId, sessionId);
      },
      folderExists: async (path) => await canEnterFolder(path, (message, error) => this.onDiagnostic(message, error)),
      allowBypass: this.options.allowBypass === true,
      platform: process.platform,
      now: this.options.actionClock ?? monotonicNowMs,
      run: this.herdrRun,
      log: (message, error) => this.onDiagnostic(message, error),
    });
  }

  /** When the agy holding that conversation started; undefined where it was not seen. */
  public geminiStartedAt(conversation: string): number | undefined {
    return this.geminiSessions?.startedAt(conversation);
  }

  private geminiHome(): string {
    return this.options.transcript?.geminiHome ?? join(homedir(), DEFAULT_GEMINI_HOME_RELATIVE_PATH);
  }

  private geminiLockOptions() {
    return { geminiHome: this.geminiHome(), onDiagnostic: this.onDiagnostic };
  }

  private createRestoredWorkspaces(daemonClient: FleetConnectorOptions["daemonClient"]): RestoredWorkspaces | undefined {
    const { agentIdentities, processTable, actionClock } = this.options;
    const attempts = this.startAttempts;
    if (agentIdentities === undefined || processTable === undefined || attempts === undefined || daemonClient === undefined) return undefined;
    return new RestoredWorkspaces({
      clock: actionClock ?? monotonicNowMs, wallClock: () => Date.now(), windows: processTable.platform === "windows",
      table: async () => await this.readCleanupTable(processTable),
      session: agentIdentities.port.herdrSession,
      identities: async () => {
        await agentIdentities.hintWriter.idle();
        await agentIdentities.processes?.rotations.idle();
        return await agentIdentities.port.read();
      },
      hasAttempt: (paneId, generation) => attempts.hasAvailablePane(paneId, generation),
      log: this.onDiagnostic,
    });
  }

  private restoredWorkspaceActionOptions(): Pick<ActionExecutorOptions, "restoredWorkspaces"> {
    const { restoredWorkspaces } = this;
    return restoredWorkspaces === undefined ? {} : { restoredWorkspaces };
  }

  private async readCleanupTable(port: NonNullable<FleetConnectorOptions["processTable"]>): Promise<ProcessTableRead> {
    return port.platform === "windows" ? await this.readPaneShellTable() : await this.readPosixPaneTable(port);
  }

  private async readPosixPaneTable({ platform, maxBufferBytes, read }: NonNullable<FleetConnectorOptions["processTable"]>): Promise<ProcessTableRead> {
    const table = read === undefined ? await readProcessTable({ platform, maxBufferBytes, timeoutMs: 2_000 }) : await read(2_000);
    const { kind, durationMs } = table;
    return kind === "ok" ? { kind, durationMs, rows: table.rows }
      : { kind, durationMs, reason: table.reason, detail: table.reason };
  }

  private async readPaneShellTable(signal: AbortSignal = this.localReviewStop.signal): Promise<ProcessTableRead> {
    const port = this.options.processTable;
    if (port === undefined) return { kind: "failed", reason: "spawn", detail: "no process table on this machine", durationMs: 0 };
    if (port.read !== undefined) return await port.read(PANE_SHELL_TABLE_TIMEOUT_MS);
    return await readWindowsProcessTable(PANE_SHELL_TABLE_TIMEOUT_MS, port.maxBufferBytes,
      AbortSignal.any([signal, this.localReviewStop.signal]));
  }

  /**
   * The not-back list for a caller on this machine. After a dropped host link it is the last one known;
   * a connector that has not reached the host since it started has none and answers waiting.
   */
  public async agentRestarts(): Promise<AgentRestartsResult> {
    return await this.restartSweep?.lastAnswer() ?? { state: "off" };
  }

  private moveFields(currentControl: boolean): { gatewaysMovingHeard?: true; openMove?: RoleNumber } {
    if (!currentControl) return {};
    const openMove = this.options.recordedMove?.open();
    return { ...(this.options.gatewayMove?.moveHeard() === true ? { gatewaysMovingHeard: true } : {}), ...(openMove === undefined ? {} : { openMove }) };
  }

  public gatewaysMoving(): boolean {
    return this.options.gatewayMove?.gatewaysMoving() === true;
  }

  /** Only while the host is connected: what it said before the connection broke must not block a repair of this machine. */
  private hostMoveUnknown = false;

  public controlConnected(): boolean {
    return !this.stopped && this.receiptAdmittedLink !== undefined && this.receiptAdmittedLink === this.controlLink;
  }

  public hostSaysMoving(): boolean | "move-unknown" {
    if (!this.controlConnected()) return false;
    return this.hostMoveUnknown ? "move-unknown" : this.options.gatewayMove?.hostSaysMoving() === true;
  }

  public resumeReady(): boolean {
    return !this.stopped && this.actionExecutor !== undefined && this.receiptAdmittedLink !== undefined
      && this.receiptAdmittedLink === this.controlLink && this.fence.readyFence !== undefined;
  }

  public async checkSpawnReadiness(): Promise<SpawnReadiness> {
    const client = this.options.daemonClient;
    if (this.stopped || client === undefined) return { ready: false, reason: "Spawn executor unavailable" };
    let reason = "Herdr socket identity unavailable";
    try {
      // A Windows named pipe has no filesystem identity. The protocol read still has to pass.
      const namedPipe = /^[\\/]{2}[.?][\\/]pipe[\\/]/iu.test(this.options.daemon.clientSocketPath);
      if (client.readSocketIdentity === undefined || (!client.readSocketIdentity() && !namedPipe)) return { ready: false, reason };
      reason = "Herdr daemon check failed";
      const listing = await client.request(this.options.credential.nodeId, "agent.list", {}, "agent_list",
        { deadline: Deadline.after(5_000, this.options.actionClock ?? monotonicNowMs) });
      if (!Array.isArray(listing.agents)) return { ready: false, reason };
      reason = "Start attempts unavailable";
      if (this.startAttempts === undefined) return { ready: false, reason };
      if (this.startAttempts.sourceHold() !== null) return { ready: false, reason: "Starts are held" };
      reason = "Agent identities unavailable";
      if ((await this.options.agentIdentities?.port.read())?.kind !== "ok") return { ready: false, reason };
      if (this.stopped) return { ready: false, reason: "Spawn executor unavailable" };
      return { ready: true };
    } catch (error) {
      this.onDiagnostic(reason, error);
      return { ready: false, reason };
    }
  }

  public async resumeInPane(target: LocalResume): Promise<void | LocalResumeNotice> {
    const resume = async () => await this.startResume(target);
    return await (this.options.gatewayMove?.starting(resume) ?? resume());
  }

  private async startResume(target: LocalResume): Promise<void | LocalResumeNotice> {
    const fence = target.duringUpgrade === true ? this.fence.readyFence : this.fence.highestAcknowledgedFence;
    if (fence === undefined) {
      if (target.duringUpgrade === true) throw new UnwrittenResumeFenceError();
      throw new LocalResumeRefusal("Connector resume is unavailable.", "not-connected", true);
    }
    const launch = this.actionExecutor?.resumeInPane(target, fence);
    if (launch === undefined) throw new LocalResumeRefusal("Connector resume is unavailable.", "not-connected", true);
    return await launch;
  }

  public startOnlyReady(): "ready" | "start-only-unsupported" | "machine-not-connected" {
    const link = this.controlLink;
    if (this.stopped || link === undefined || this.receiptAdmittedLink !== link) return "machine-not-connected";
    if (this.startOnlyRelayLink !== link) return "start-only-unsupported";
    return this.feedServingLink === link ? "ready" : "machine-not-connected";
  }

  public relaySpawn(request: SpawnRelayRequest): Promise<SpawnRelayReply> {
    if (request.startOnly === true) {
      const readiness = this.startOnlyReady();
      return readiness === "ready" ? this.spawnRelay.relay(request) : Promise.resolve(startOnlyFailure("relay", readiness));
    }
    const link = this.controlLink;
    if (request.parentNode !== undefined && link !== undefined && this.receiptAdmittedLink === link && this.resumeParentMachineLink !== link) {
      return Promise.resolve({ relay: 1, outcome: "refused", code: "resume-parent-machine-unsupported",
        message: "Upgrade the sidecar to restore the parent machine" });
    }
    const claudeResume = request.kind === "claude" && request.resumeSessionId !== undefined;
    if (request.kind === "muse" || request.kind === "gemini" || claudeResume) {
      if (link === undefined || this.receiptAdmittedLink !== link) return this.spawnRelay.relay(request);
      if (claudeResume && this.claudeResumeRelayLink !== link) {
        return Promise.resolve({ relay: 1, outcome: "refused", code: "claude-resume-relay-unsupported",
          message: "Host does not support Claude resume yet; upgrade the host first" });
      }
      if (request.kind === "muse" && this.museRelayLink !== link) return Promise.resolve({ relay: 1, outcome: "refused", code: "muse-relay-unsupported" });
      if (request.kind === "gemini" && this.geminiRelayLink !== link) {
        return Promise.resolve({ relay: 1, outcome: "refused", code: "gemini-relay-unsupported",
          message: "Host does not support Gemini lanes yet; upgrade the host first" });
      }
    }
    if ("placement" in request && this.controlLink !== undefined && (this.placementAck?.version !== 1 || this.placementAck.link !== this.controlLink)) {
      return Promise.resolve({ relay: 1, outcome: "placement", status: "reusable", message: "Update the sidecar" });
    }
    return this.spawnRelay.relay(request);
  }

  public requestGitHubToken(owner: string, signal: AbortSignal, reportLinkDown?: (down: boolean) => void): Promise<GitHubTokenResult> {
    const started = performance.now();
    const requestId = randomUUID();
    const parsedOwner = githubOwnerSchema.safeParse(owner);
    const { promise, resolve } = Promise.withResolvers<GitHubTokenResult>();
    const finish = (result: GitHubTokenResult, kind: GitHubTokenRequestKind): void => {
      signal.removeEventListener("abort", abort);
      this.githubTokenRequests.delete(requestId);
      this.onDiagnostic(JSON.stringify({ action: "github-token-request", requestId, owner: parsedOwner.success ? parsedOwner.data : "invalid-owner",
        kind, elapsedMs: Math.round(performance.now() - started) }));
      resolve(result);
    };
    const unavailable = { kind: "unavailable" } as const;
    const request = {
      link: undefined as OwnedSocket | undefined,
      reportLinkDown,
      resolve: finish,
      send: (link: OwnedSocket) => {
        if (signal.aborted) { abort(); return; }
        request.link = link;
        reportLinkDown?.(false);
        if (!link.sendChecked(serializeFrame({ type: "connector.github-token.request", owner, requestId })) && request.link === link) {
          finish(unavailable, "not-sent");
        }
      },
    };
    const abort = () => finish(unavailable, request.link === undefined ? "link-down" : "timeout");
    const link = this.controlLink;
    const ready = link !== undefined && this.receiptAdmittedLink === link && this.feedServingLink === link;
    if (this.stopped) finish(unavailable, "stopped");
    else if (!parsedOwner.success || !isSecretSafeLink(this.options.uplinkUrl)) finish(unavailable, "not-sent");
    else if (signal.aborted) {
      if (!ready) reportLinkDown?.(true);
      finish(unavailable, ready ? "timeout" : "link-down");
    }
    else {
      signal.addEventListener("abort", abort, { once: true });
      this.githubTokenRequests.set(requestId, request);
      if (ready) request.send(link);
      else reportLinkDown?.(true);
    }
    return promise;
  }

  private sendQueuedGitHubTokenRequests(link: OwnedSocket): void {
    if (this.controlLink !== link || this.receiptAdmittedLink !== link || this.feedServingLink !== link) return;
    for (const request of this.githubTokenRequests.values()) if (request.link === undefined) request.send(link);
  }

  private receiveMergedPullRequestsReply(frame: MergedPullRequestsReplyFrame, link: OwnedSocket): void {
    const request = this.mergedPullRequestsRequests.get(frame.requestId);
    if (request?.link === link && link === this.receiptAdmittedLink) request.resolve(frame.result);
  }

  public requestMergedPullRequests(repository: string, branches: readonly string[], signal: AbortSignal): Promise<MergedPullRequestsResult> {
    const requestId = randomUUID();
    const { promise, resolve } = Promise.withResolvers<MergedPullRequestsResult>();
    const finish = (result: MergedPullRequestsResult): void => {
      signal.removeEventListener("abort", abort);
      this.mergedPullRequestsRequests.delete(requestId);
      resolve(result);
    };
    const unread = { kind: "unread" } as const;
    const abort = () => finish(unread);
    const link = this.controlLink;
    if (signal.aborted || link === undefined || this.receiptAdmittedLink !== link || this.feedServingLink !== link) finish(unread);
    else {
      signal.addEventListener("abort", abort, { once: true });
      this.mergedPullRequestsRequests.set(requestId, { link, resolve: finish });
      try {
        if (!link.sendChecked(serializeFrame({ type: "connector.merged-pulls.request", requestId, repository, branches: [...branches] }))) finish(unread);
      } catch (error) {
        this.onDiagnostic("Merged pull requests could not be asked for.", error);
        finish(unread);
      }
    }
    return promise;
  }

  public async readLaneAttempts(after: number, signal: AbortSignal): Promise<LaneAttemptsResult> {
    const link = this.controlLink;
    const unavailable = { kind: "sidecar-unreachable" } as const;
    if (this.stopped || signal.aborted || link === undefined || this.receiptAdmittedLink !== link
      || this.feedServingLink !== link || this.laneAttemptsRequests.size >= 4) return unavailable;
    if (this.laneAttemptsReadLink !== link) return { kind: "unsupported" };

    const requestId = randomUUID();
    const { promise, resolve } = Promise.withResolvers<LaneAttemptsResult>();
    const finish = (result: LaneAttemptsResult): void => {
      signal.removeEventListener("abort", abort);
      this.laneAttemptsRequests.delete(requestId);
      resolve(result);
    };
    const abort = () => finish(unavailable);
    signal.addEventListener("abort", abort, { once: true });
    this.laneAttemptsRequests.set(requestId, { link, resolve: finish });
    try {
      if (!link.sendChecked(serializeFrame({ type: "connector.lane-attempts.read", requestId, after }))) abort();
    } catch { abort(); }
    return promise;
  }

  /** One corpus write from this machine's relay socket; undefined relay means this connector was built without one. */
  public async relayCorpusWrite(request: CorpusRelayLocalRequest): Promise<CorpusRelayLocalReply> {
    if (this.corpusRelay === undefined) {
      throw new Error("This connector was built without a corpus relay");
    }
    return await this.corpusRelay.relay(request);
  }

  public requestAgentProfile(request: AgentProfileRequest): Promise<AgentProfileExchange> {
    const link = this.controlLink;
    return this.agentProfile.request(link !== undefined && this.profileLinkReady(link) ? link : undefined, request);
  }

  private profileLinkGone(link: OwnedSocket): void {
    this.profileLinkAbort.get(link)?.abort();
    this.agentProfile.linkGone(link);
    this.spawnProfileAuthorization.linkGone(link);
  }

  private createProfileReconciler(options: FleetConnectorOptions): AgentProfileReconciler | undefined {
    if (options.agentProfileStateRoot === undefined) return undefined;
    if (options.nodeLock === undefined) throw new Error("Agent profile reconciliation requires the node lock");
    return new AgentProfileReconciler(
      new AgentProfileStore(options.agentProfileStateRoot, options.credential.nodeId), this.onDiagnostic, options.reconcileCodexHook,
    );
  }

  private revokeAgentProfile(): void {
    if (this.stopped || this.profileReconciler === undefined) return;
    this.profileRevoked = true;
    if (this.controlLink !== undefined) this.profileLinkGone(this.controlLink);
    this.profileReconciler.revoke();
  }

  private profileLinkReady(link: OwnedSocket): boolean {
    return !this.stopped && !this.profileRevoked && this.revoked === undefined && this.revocationAwaitingReceipt === undefined
      && this.controlLink === link && this.receiptAdmittedLink === link && this.feedServingLink === link;
  }

  private reconcileAgentProfile(link: OwnedSocket): void {
    if (this.profileReconciler === undefined || !this.profileLinkReady(link)) return;
    const owns = () => this.profileLinkReady(link);
    const lifetime = this.profileLinkAbort.get(link) ?? new AbortController();
    this.profileLinkAbort.set(link, lifetime);
    this.profileReconciler.schedule({
      owns,
      request: (request) => this.agentProfile.request(owns() ? link : undefined, request),
      signal: lifetime.signal,
    });
  }

  private reviewHistoryLink(): OwnedSocket | undefined {
    const link = this.controlLink;
    return !this.stopped && link === this.receiptAdmittedLink && link === this.feedServingLink ? link : undefined;
  }

  public callReviewHistory(operation: ReviewHistoryOperation): Promise<ReviewHistoryResult> {
    if (this.stopped || this.localReviewJudge.busy) return Promise.resolve(reviewHistoryDeliveryFailure(false));
    return this.reviewHistory.call(this.reviewHistoryLink(), operation);
  }

  public get reviewHistoryBusy(): boolean {
    return this.reviewHistory.busy || this.localReviewJudge.busy;
  }

  private reviewJudgeLink(): OwnedSocket | null | undefined {
    const route = this.options.reviewHistory;
    if (this.stopped || route === undefined) return undefined;
    if (route.dataHostNodeId === this.options.credential.nodeId) return null;
    const link = this.reviewHistoryLink();
    return link?.outcome.kind === "held" && link.socket.isOpen() ? link : undefined;
  }

  public callLocalReviewJudge(request: LocalReviewJudgeRequest, waiter: AbortSignal) {
    return this.localReviewJudge.request(request, waiter);
  }

  private async runLocalReviewJudge(request: LocalReviewJudgeRequest, link: OwnedSocket | null,
    signal: AbortSignal, window: JudgeHistoryWindow) {
    const [{ recoverSubscriptionJudgeRound, runReviewJudgeRound }, { refuseJudgeClaim }] = await Promise.all([
      import("@cairn/review-store/judge-round"), import("@cairn/review-store/mutation-refusal"),
    ]);
    signal.throwIfAborted();
    const skip = request.arguments.skip === true;
    const paid = window.paid;
    try {
      const scorer = !skip && !paid && link !== null ? this.options.subscriptionJudge : undefined;
      if (!skip && !paid) refuseSubscriptionRequest(window.tagged, link);
      if (!skip && paid && this.options.subscriptionJudge?.account !== undefined) {
        return {
          ok: false as const, status: "failed" as const, judgeRunId: null, code: "transport_failed",
          message: "Paid rounds are off while a judge account is set",
          ...judgeCostFields(paidFailureCost("transport_failed", undefined)),
        };
      }
      const route = paid && request.credentialRef !== undefined ? this.verifyPaidJudge(request.credentialRef) : undefined;
      let cancellationFailed = false;
      const callHistory = async (operation: ReviewHistoryOperation, phaseSignal?: AbortSignal) => {
        if (cancellationFailed) return reviewHistoryDeliveryFailure(false);
        if (signal.aborted || this.reviewJudgeLink() !== link) {
          this.localReviewJudge.linkGone(link);
          return Promise.resolve(reviewHistoryDeliveryFailure(false));
        }
        if (operation.name === "judge.claim" && !paid && (link === null || (operation.arguments.details.skip !== true && scorer === undefined))) {
          return Promise.resolve(refuseJudgeClaim());
        }
        if (!(paid ? allowsPaidJudgeOperation(operation) : this.allowsLocalJudgeOperation(operation, skip, scorer !== undefined))) {
          return Promise.resolve({ outcome: "denied" as const, reason: "operation-denied" as const });
        }
        const active = phaseSignal === undefined ? signal : AbortSignal.any([signal, phaseSignal]);
        const result = await this.reviewHistory.call(link ?? undefined, operation, active, window);
        if ((scorer !== undefined || paid) && await this.reviewHistory.judgeCancellation === false) cancellationFailed = true;
        return result;
      };
      const options = {
        callerNodeId: this.options.credential.nodeId, signal, invocationId: request.invocationId,
        // Give the writer time to re-admit without starting another retry loop.
        waitForHistoryRetry: (milliseconds: number, retrySignal: AbortSignal | undefined, operation: ReviewHistoryOperation) =>
          window.budget.historyRetry(operation, milliseconds * 4, retrySignal),
      };
      if (route !== undefined && this.options.paidJudge !== undefined) {
        return runPaidJudgeRound(request, callHistory, { ...options, admitExecution: this.options.paidJudge.admit(signal, window.budget, route) });
      }
      if (!skip) {
        let tier: ReturnType<typeof subscriptionJudgeTier> | undefined;
        const recovered = await recoverSubscriptionJudgeRound(request.arguments, callHistory, {
          ...options,
          onJudge: identity => { tier = subscriptionJudgeTier(identity); },
          ...(this.options.judgeReservationSettled === undefined ? {} : { settled: this.options.judgeReservationSettled }),
          ...(scorer === undefined || !window.tagged ? {
            refuseUnclaimed: () => { throw new LocalJudgeRefusal("not-enrolled", "No subscription judge runs on this machine"); },
          } : { admission: scorer(signal, window.budget) }),
        });
        return recovered === undefined || tier === undefined ? recovered : { ...recovered, tier };
      }
      let receipt: import("@cairn/contract/judge-history").JudgeTerminalReceipt | undefined;
      const result = await runReviewJudgeRound(request.arguments, callHistory, { ...options,
        skipInvocation: { id: request.invocationId, credentialRef: request.credentialRef },
        onSkipReceipt: verified => { receipt = verified; },
      });
      return receipt === undefined ? result : { result, receipt };
    } finally {
      await this.reviewHistory.judgeCancellation;
    }
  }

  private verifyPaidJudge(reference: string) {
    if (this.options.paidJudge === undefined) throw new LocalJudgeRefusal("credential-unavailable", "This connector cannot run a paid judge");
    return this.options.paidJudge.verify(reference);
  }

  private allowsLocalJudgeOperation(operation: ReviewHistoryOperation, skip: boolean, scoring: boolean): boolean {
    switch (operation.name) {
      case "judge.runs":
      case "judge.routing-counts": return true;
      case "judge.preflight": return skip ? !("subscription" in operation.arguments)
        : "check" in operation.arguments && (operation.arguments.check === "receipts" || scoring);
      case "judge.fail": return !skip && "subscription" in operation.arguments.details &&
        (scoring || ("settledOrphan" in operation.arguments.details && operation.arguments.details.settledOrphan === true));
      case "judge.complete": return scoring && "subscription" in operation.arguments.details;
      case "judge.claim": return skip ? operation.arguments.details.skip === true : scoring && "subscription" in operation.arguments.details;
      case "judge.skip": return skip;
      default: return false;
    }
  }

  public async startLocalReviewHistory(
    start: (credential: MachineCredential, signal: AbortSignal) => Promise<{ close(): Promise<void> }>, signal: AbortSignal,
  ): Promise<void> {
    if (this.stopped || this.nodeLock === undefined || this.nodeLockReleased || signal.aborted) {
      return;
    }
    const lifetime = AbortSignal.any([signal, this.localReviewStop.signal]);
    this.localReviewListener ??= Promise.resolve().then(() => start(this.options.credential, lifetime)).catch((error: unknown) => {
      if (lifetime.aborted && error === lifetime.reason) return undefined;
      this.onDiagnostic("Local review history unavailable", error);
      if (error instanceof AggregateError) throw error;
      return undefined;
    });
    await this.localReviewListener;
  }

  public async relayCorpusRead(request: CorpusReadLocalRequest, signal?: AbortSignal): Promise<CorpusReadLocalReply> {
    // On the canonical host, local reads go straight to this connector's reader so a stopped sidecar never blocks them.
    if (request.canonicalNodeId === this.options.credential.nodeId) {
      const result = await this.readFromLocalReader(request.requestId, request.tool, request.arguments, true, signal);
      return {
        relay: CORPUS_RELAY_LOCAL_VERSION,
        type: "connector.corpus.read.reply",
        requestId: request.requestId,
        result,
      };
    }
    if (this.corpusRelay === undefined) throw new Error("This connector was built without a corpus relay");
    return await this.corpusRelay.relayRead(request, signal);
  }

  public revokeSelf(request: SelfRevokeLocalRequest): Promise<SelfRevokeLocalAnswer> {
    return this.selfRevoke.request(request).then((answer) => {
      if (answer.source === "host" && answer.result.kind === "committed") this.revokeAgentProfile();
      if (this.revocationAwaitingReceipt !== undefined && this.selfRevoke.pendingRequestId === undefined) {
        this.stopOnRevocation(this.revocationAwaitingReceipt);
      }
      return answer;
    });
  }

  /**
   * The second terminal stop. Repeated calls after the first are ignored.
   */
  public lockCompromised(reason: string): void {
    if (this.revoked !== undefined) {
      return;
    }
    const error = new ConnectorLockCompromisedError(reason);
    this.revoked = error;
    this.onDiagnostic(reason);
    void this.stop().catch((failure: unknown) => this.onDiagnostic("connector shutdown failed", failure));
    this.onRevoked(error);
  }

  public publishLaneCalibration(raw: unknown): ReturnType<LaneCalibrationPublication["publish"]> {
    if (this.stopped || this.laneCalibration === undefined) return { kind: "refused", reason: "publication-unavailable" };
    return this.laneCalibration.publish(raw);
  }

  private gatewayHealthOnLeg(): () => GatewayHealth | undefined {
    const probe = this.options.sampleGatewayHealth;
    let key: string | undefined;
    const samples = new Map<NonNullable<GatewayHealth["routes"]>[number], { reachable: boolean; sampledAt: number }>();
    return () => {
      const ack = this.gatewayAck;
      const routes = ack !== undefined && ack.link === this.receiptAdmittedLink
        ? (this.options.gatewayHealthRoutes?.() ?? []).filter(route => route !== "gemini" || ack.gemini) : [];
      const currentKey = ack === undefined || routes.length === 0 ? undefined : JSON.stringify([ack.binding, routes]);
      if (key !== currentKey) samples.clear();
      key = currentKey;
      if (ack === undefined || currentKey === undefined || probe === undefined) return undefined;
      const now = performance.now();
      if (!this.gatewayHealthInFlight && now - this.lastGatewayProbeAt >= 15_000) {
        this.lastGatewayProbeAt = now;
        this.gatewayHealthInFlight = true;
        const publish = (readings: GatewayHealth): void => {
          if (key === currentKey && this.gatewayAck?.binding === ack.binding && this.receiptAdmittedLink === ack.link) {
            for (const route of routes) {
              const reading = readings[route];
              if (reading !== undefined) samples.set(route, { reachable: reading.reachable, sampledAt: now });
            }
          }
        };
        void Promise.resolve().then(() => probe(routes, publish)).then(publish, () => undefined)
          .finally(() => { this.gatewayHealthInFlight = false; });
      }
      const health: GatewayHealth = { binding: ack.binding, routes };
      for (const route of routes) {
        const reading = samples.get(route);
        if (reading === undefined) continue;
        const ageMs = Math.floor(now - reading.sampledAt);
        if (ageMs < GATEWAY_HEALTH_TTL_MS) health[route] = { reachable: reading.reachable, ageMs };
      }
      return health;
    };
  }

  public requestSignInPair(): void {
    if (this.ownsSignInPairLink(this.controlLink)) this.signInPair?.request();
  }

  public currentSignInPair(expected?: CurrentSignInPair): CurrentSignInPair | undefined {
    return this.ownsSignInPairLink(this.controlLink) ? this.signInPair?.current(expected) : undefined;
  }

  private ownsSignInPairLink(link: OwnedSocket | undefined): boolean {
    return !this.stopped && this.revocationAwaitingReceipt === undefined && link !== undefined
      && link === this.controlLink && link === this.receiptAdmittedLink && link.outcome.kind === "held" && link.socket.isOpen();
  }

  /** The one gate every outbound dial passes, so a stopped connector cannot be made to open one. */
  private dial(token?: object, revokeRequestId?: string, calibration?: LaneCalibrationHeartbeat,
    reviewCapacity?: ReviewCapacityHeartbeat, usage?: ProviderUsageHeartbeat): UplinkSocket | undefined {
    if (this.stopped) {
      return undefined;
    }
    const sampleLoad = machineLoadSampler(undefined, this.options.readDisks);
    const readGatewayHealth = this.gatewayHealthOnLeg();
    const factory = this.socketFactory ?? keepaliveSocketFactory({
      keepaliveIntervalMilliseconds:
        this.options.keepaliveIntervalMs ?? DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
      keepaliveTimeoutMilliseconds:
        this.options.keepaliveTimeoutMs ?? DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
      ...(token !== undefined && this.options.dialTimeoutMs !== undefined
        ? { dialTimeoutMilliseconds: this.options.dialTimeoutMs }
        : {}),
      onDiagnostic: this.onDiagnostic,
      heartbeatFields: (nonce, sentAt) => {
        const currentControl = token !== undefined && token === this.activeControlToken;
        const gatewayHealth = currentControl ? readGatewayHealth() ?? {} : undefined;
        const laneCalibration = token === this.activeControlToken ? calibration?.sample() : undefined;
        const reviewCanPublish = token !== undefined && token === this.activeControlToken
          && this.controlLink !== undefined && this.receiptAdmittedLink === this.controlLink
          && this.feedServingLink === this.controlLink;
        return {
          ...this.launchStatusFields(currentControl && this.peerKnowsGemini(),
            currentControl && this.museRelayLink !== undefined && this.museRelayLink === this.controlLink,
            currentControl && this.geminiRelayLink !== undefined && this.geminiRelayLink === this.controlLink),
          ...this.lateLaunchModels(currentControl),
          ...(gatewayHealth === undefined ? {} : { gatewayHealth }),
          ...this.laneCredentialField(currentControl),
          ...this.reviewCredentialField(currentControl),
          ...(token !== undefined && token === this.activeControlToken && this.options.corpusReader !== undefined
            ? { corpusHelper: this.options.corpusReader.current() } : {}),
          ...(this.options.gatewayKeys === undefined ? {} : { gatewayKey: this.options.gatewayKeys.keyReport() }),
          ...this.rolesField(true),
          ...this.moveFields(currentControl),
          ...(this.options.fleetSettings === undefined ? {} : { fleetSettings: this.options.fleetSettings.sample() }),
          ...this.harnessField(),
          ...this.memberLaunchHeartbeat(currentControl),
          ...(laneCalibration === undefined ? {} : { laneCalibration }),
          ...(currentControl ? { resetAccountIds: true as const, machineLoad: sampleLoad(), ...this.corpusToolsField() } : {}),
          ...(token !== undefined && token === this.activeControlToken ? this.slashCommandField() : {}),
          ...(reviewCanPublish ? reviewCapacity?.fields(nonce) : undefined),
          ...usage?.fields(nonce, sentAt),
          ...this.signInPairFields(nonce, currentControl),
        };
      },
      ...(this.options.keepaliveTimer === undefined ? {} : { timer: this.options.keepaliveTimer }),
      ...(usage === undefined || this.options.providerUsage?.now === undefined
        ? {} : { monotonicNowMilliseconds: this.options.providerUsage.now }),
      ...(this.options.corpusPublication === undefined
        ? {}
        : { corpusPublication: () => this.options.corpusPublication?.current() }),
    });
    return factory(
      this.options.uplinkUrl,
      machineSubprotocols(this.options.credential.secret),
      revokeRequestId,
    );
  }

  /**
   * Every session leg of this machine ends here, because the sidecar has already failed each bridge
   * and cleared its binding: a surviving daemon observation has no route back to a browser until a
   * fresh observe.open binds a new leg, and the epoch each one reached is retained for it.
   */
  private closeEveryLeg(reason: string): void {
    for (const leg of this.book.values()) {
      // Per leg, so one that cannot be retired takes neither the legs after it nor the control
      // link released below. Every release inside `move` is already isolated, so nothing at this
      // head reaches this catch; it is what keeps the loop's own contract independent of that.
      try {
        this.book.move(leg, "closed", reason);
      } catch (error: unknown) {
        this.onDiagnostic(`session leg ${leg.observationId} threw while being retired`, error);
      }
    }
  }

  private handleControlOpenStopped(link: OwnedSocket, revocationBeforeDial: string | undefined): boolean {
    if (this.controlLink !== link || this.stopped) {
      link.release("stale control connection opened");
      if (link.socket.isOpen()) link.socket.terminate();
      return true;
    }
    if (this.revocationAwaitingReceipt === undefined) return false;
    if (revocationBeforeDial !== undefined) this.stopOnRevocation(revocationBeforeDial);
    else link.release(this.revocationAwaitingReceipt);
    return true;
  }

  private signInPairFields(nonce: string, currentControl: boolean) {
    return currentControl && this.ownsSignInPairLink(this.controlLink) ? this.signInPair?.fields(nonce) : undefined;
  }

  private dialControl(): void {
    this.sentSlashRevision = undefined;
    const token = {};
    const revokeRequestId = this.selfRevoke.pendingRequestId;
    const revocationBeforeDial = this.revocationAwaitingReceipt;
    const calibration = this.laneCalibration === undefined ? undefined : new LaneCalibrationHeartbeat(this.laneCalibration);
    const reviewCapacity = this.options.reviewCapacity === undefined ? undefined
      : new ReviewCapacityHeartbeat(this.options.reviewCapacity, this.onDiagnostic);
    const usage = this.options.providerUsage === undefined ? undefined
      : new ProviderUsageHeartbeat(this.options.providerUsage, () => token === this.activeControlToken
        && this.revocationAwaitingReceipt === undefined ? this.reviewHistoryLink() : undefined, this.onDiagnostic);
    const socket = this.dial(token, revokeRequestId, calibration, reviewCapacity, usage);
    if (socket === undefined) {
      return;
    }
    this.activeControlToken = token;
    this.usageHeartbeat = usage;
    const link = this.book.ownSocket(socket, "machine control connection");
    if (this.controlLink !== undefined) this.localReviewJudge.linkGone(this.controlLink);
    this.controlLink = link;
    this.memberLaunchRead = undefined;
    const pair = this.options.signInPair;
    const pairReader = pair === undefined ? undefined
      : new SignInPairReader(this.options.credential.nodeId, pair.peerNodeId, pair.now ?? (() => performance.now()));
    this.signInPair = pairReader;
    socket.onHeartbeatAck?.((text, matched) => {
      if (this.controlLink !== link || this.stopped) return;
      try {
        const frame = parseSidecarFrame(text, { onFieldDropped: fields => this.onDiagnostic(fields.join(", ")) });
        if (frame.type !== "connector.heartbeat.ack") return;
        // Whichever heartbeat it echoes: the keepalive takes every one, so this is where the flag arrives.
        this.hostMoveUnknown = frame.gatewaysMoving === "move-unknown";
        this.applyGatewayMove(frame.gatewaysMoving);
        if (frame.endedMove !== undefined) this.options.recordedMove?.ended(frame.endedMove);
        if (matched === true && frame.moveQuestion === true) this.options.recordedMove?.asked?.();
        this.reconcileAgentProfile(link);
        if (matched === true) reviewCapacity?.acknowledge(frame);
        if (matched === true) usage?.acknowledge(frame.nonce, frame.providerUsage, frame.resetAccountIds === true);
        if (matched === true && this.ownsSignInPairLink(link)) pairReader?.acknowledge(frame);
        if (matched && calibration !== undefined) {
          calibration.supported = frame.laneCalibrationSupported === true;
          calibration.acknowledge(frame.laneCalibrationReceipt);
        }
        if (frame.fleetDefaults !== undefined) {
          const owns = () => this.controlLink === link && !this.stopped;
          this.options.fleetSettings?.receive(frame.fleetDefaults, owns);
        }
      } catch {
        this.onDiagnostic("connector received invalid fleet defaults");
      }
    });
    // Minted here rather than taken from the wire: no sidecar frame carries a leg id downward, so
    // this names the connector's own link incarnation and the sidecar treats it as diagnosis only.
    this.controlLinkId = randomUUID();
    this.fence.controlLinkChanged();

    socket.onOpen(() => {
      if (this.handleControlOpenStopped(link, revocationBeforeDial)) return;
      const hello = this.helloFrame(true);
      this.rememberHelloMuseCatalog(hello, link);
      this.offeredKnowledgeRecordLink = hello.type === "connector.hello" && hello.knowledgeRecord === true ? link : undefined;
      this.offeredKnowledgeReadLink = hello.type === "connector.hello" && hello.knowledgeRead === true ? link : undefined;
      this.offeredKnowledgeTopicListLink = hello.type === "connector.hello" && hello.knowledgeTopicList === true ? link : undefined;
      this.offeredKnowledgeNameTopicLink = hello.type === "connector.hello" && hello.knowledgeNameTopic === true ? link : undefined;
      this.offeredKnowledgeQuizLink = hello.type === "connector.hello" && hello.knowledgeQuiz === true ? link : undefined;
      this.offeredProviderKeysLink = hello.type === "connector.hello" && hello.capabilities?.includes("balancer.providerKeys") === true ? link : undefined;
      this.offeredGeminiKindLink = hello.type === "connector.hello" && hello.geminiKind === true ? link : undefined;
      this.offeredLaunchProofLink = hello.type === "connector.hello" && hello.startLaunchProof === true ? link : undefined;
      link.send(serializeFrame(hello));
      this.backoff.reset();

    });
    socket.onMessage((text) => {
      if (isReviewHistoryPart(text)) {
        if (this.reviewHistoryLink() === link) this.reviewHistory.receive(link, text);
      } else {
        this.handleControlMessage(text, link);
      }
    });
    socket.onError((error) => {
      // Loud on every attempt: a connector that cannot reach the sidecar is invisible from the
      // other side, so silence here is indistinguishable from a machine with nothing to say.
      this.onDiagnostic(`connector uplink to ${this.options.uplinkUrl} failed`, error);
    });
    socket.onClose((close) => {
      usage?.close();
      link.noteClosed();
      this.options.appAgent?.uplinkLost(link);
      this.localReviewJudge.linkGone(link);
      this.corpusRelay?.linkGone(link);
      this.profileLinkGone(link);
      this.selfRevoke.linkGone(link); this.spawnRelay.linkGone(link);
      for (const request of this.githubTokenRequests.values()) {
        if (request.link !== link) continue;
        request.link = undefined;
        request.reportLinkDown?.(true);
      }
      for (const request of this.mergedPullRequestsRequests.values()) {
        if (request.link === link) request.resolve({ kind: "unread" });
      }
      for (const request of this.laneAttemptsRequests.values()) {
        if (request.link === link) request.resolve({ kind: "sidecar-unreachable" });
      }
      if (this.controlLink !== link) {
        return;
      }


      this.controlLink = undefined;
      this.signInPair = undefined;
      this.options.reviewCapacity?.close?.();
      this.reviewHistory.close();
      this.activeControlToken = undefined;
      this.receiptAdmittedLink = undefined;
      this.launchProofLink = undefined;
      this.options.laneCredentials?.bind(undefined, undefined);
      this.fence.controlLinkChanged();
      if (close.code === CONNECTOR_CLOSE_REVOKED_CODE) {
        const revoked = `the sidecar closed this machine's leg as ${close.reason}`;
        if (!this.awaitRevocationReceipt(revoked)) {
          this.stopOnRevocation(revoked);
          return;
        }
      }
      this.clearFeedDeadline();
      this.unsubscribeFromFeed();
      this.options.daemonClient?.setFeedGeneration?.(undefined);
      this.closeEveryLeg(`machine control connection lost: ${close.reason}`);

      this.noteVersionMismatch(close.reason);
      this.scheduleReconnect(close.reason);
    });
    socket.onUnexpectedResponse((refusal) => {
      if (this.controlLink !== link) {
        return;
      }
      const refused = `the sidecar refused the dial with HTTP ${refusal.statusCode}`;
      this.onDiagnostic(refused);
      if (refusal.refusal === FLEET_REFUSAL_REVOKED) {
        if (refusal.statusCode === 403 && refusal.revokeReceipt !== undefined && refusal.revokeReceipt.requestId === revokeRequestId) {
          this.selfRevoke.receipt(refusal.revokeReceipt);
        }
        // The link is left in place here: this handshake never opened, and stop() releasing it is
        // what aborts the request ws is still holding.
        this.stopOnRevocation(`${refused}: ${FLEET_REFUSAL_REVOKED}`);
        return;
      }
      this.localReviewJudge.linkGone(link);
      this.controlLink = undefined;
      usage?.close();
      this.activeControlToken = undefined;
      this.receiptAdmittedLink = undefined;
      this.options.laneCredentials?.bind(undefined, undefined);
      this.profileLinkGone(link);
      this.fence.controlLinkChanged();
      this.clearFeedDeadline();
      this.unsubscribeFromFeed();
      this.options.daemonClient?.setFeedGeneration?.(undefined);
      this.closeEveryLeg(refused);
      link.release(refused);
      this.scheduleReconnect(`HTTP ${refusal.statusCode}`);
    });
  }

  /**
   * The one terminal outcome, set once. A later close, error or refusal changes nothing and
   * schedules nothing, because every one of them is the same revocation arriving again.
   */
  private stopOnRevocation(reason: string): void {
    if (this.revoked !== undefined) {
      return;
    }
    const error = new ConnectorRevokedError(reason);
    this.revoked = error;
    this.revokeAgentProfile();
    this.onDiagnostic(reason);
    void this.stop().catch((failure: unknown) => this.onDiagnostic("connector shutdown failed", failure));
    this.onRevoked(error);
  }

  private awaitRevocationReceipt(reason: string): boolean {
    if (this.selfRevoke.pendingRequestId === undefined) return false;
    this.revocationAwaitingReceipt = reason;
    this.usageHeartbeat?.close();
    this.revokeAgentProfile();
    return true;
  }

  /**
   * Reports whether the frame went. A link that has gone or that throws is not an error here: the
   * fence has already advanced, and the sidecar refuses to resolve anything it was never told.
   */
  private sendOnControlLink(frame: ConnectorFenceAckFrame): boolean {
    const link = this.controlLink;
    if (link === undefined) {
      return false;
    }
    // sendChecked, not send: the fence records delivery off this answer, and `send` swallows the
    // throw a closed transport raises, which would read as acceptance.
    return link.sendChecked(serializeFrame(frame));
  }

  private async agyBirth(pid: number, bounds: ProcessReadBounds): Promise<ProcessIdentity | undefined> {
    const startedAtMs = process.platform === "win32" ? await readWindowsProcessStartedAtMs(pid, bounds.timeoutMs, bounds.signal)
      : await readPosixProcessStartedAtMs({ pid, signal: bounds.signal, timeoutMs: Math.min(2_000, bounds.timeoutMs), maxBufferBytes: 65_536 });
    return startedAtMs === undefined ? undefined : { pid, startedAtMs };
  }

  private async agyProcesses(): Promise<readonly ProcessLine[] | undefined> {
    return await readWindowsAgyProcesses(PANE_SHELL_TABLE_TIMEOUT_MS, COMMAND_LINES_MAX_BYTES, this.localReviewStop.signal,
      message => this.onDiagnostic(message));
  }

  private museProofOptions(): Pick<ActionExecutorOptions, "museProof"> {
    if (this.options.museSessions === undefined || !hasMuseProofReader(process.platform)) return {};
    const held = { conversations: museConversations(), includeDescendants: true, onDiagnostic: this.onDiagnostic };
    const running = { onDiagnostic: this.onDiagnostic };
    return { museProof: {
      held: async (conversation) => await readLockHeld(conversation, held),
      back: (info, endpoint, timeoutMs, signal) => museBack(info, { ...(endpoint === undefined ? {} : { endpoint }), timeoutMs, signal, onDiagnostic: this.onDiagnostic }),
      paneRuns: async (processInfo) => await readPaneRunsMuse(processInfo, async () => this.options.processTable === undefined
        ? { kind: "failed", reason: "spawn", detail: "no process table on this machine", durationMs: 0 }
        : await this.readPosixPaneTable(this.options.processTable), running),
    } };
  }

  private createMuseSync(daemon: FleetConnectorOptions["daemonClient"]): GeminiSessionSync | undefined {
    const muse = this.options.museSessions;
    if (muse === undefined || daemon === undefined) return undefined;
    const request = daemon instanceof MuseDaemonClient ? daemon.requestRaw.bind(daemon) : daemon.request.bind(daemon);
    return createMuseSessionSync(muse, {
      read: async (method, params, expected) => await request(this.options.credential.nodeId, method, params, expected, {
        ...(this.daemonGeneration === undefined ? {} : { expectedGeneration: this.daemonGeneration }),
        deadline: Deadline.after(5_000, this.options.actionClock ?? monotonicNowMs) }),
      startedAt: async (pid) => (await this.agyBirth(pid, { timeoutMs: 2_000 }))?.startedAtMs,
      refresh: () => this.options.feedSource.refresh?.(),
      onDiagnostic: this.onDiagnostic,
      ...(muse.platform === "win32" ? { windowsTable: async (signal?: AbortSignal) => {
        const table = await this.readPaneShellTable(signal);
        if (table.kind === "failed") throw new Error(table.detail);
        return table.rows;
      } } : {}),
    });
  }

  private createGeminiSessionSync(daemon: FleetConnectorOptions["daemonClient"]): GeminiSessionSync | undefined {
    const windows = process.platform === "win32";
    if (daemon === undefined || (!windows && process.platform !== "darwin" && process.platform !== "linux")) return undefined;
    const { options } = this;
    const geminiHome = this.geminiHome();
    const bounds = () => ({ ...(this.daemonGeneration === undefined ? {} : { expectedGeneration: this.daemonGeneration }),
      deadline: Deadline.after(5_000, options.actionClock ?? monotonicNowMs) });
    const read = (method: string, params: Readonly<Record<string, string>>, expected: string) =>
      daemon.request(options.credential.nodeId, method, params, expected, bounds());
    const seen = new Set<string>();
    const onStampError = (message: string, error?: unknown) => {
      const key = String(error);
      if (seen.has(key)) return;
      seen.add(key);
      this.onDiagnostic(message, error);
    };
    return new GeminiSessionSync({
      foreground: async (paneId) => {
        const pane = (await read("pane.get", { pane_id: paneId }, "pane_info")).pane as Record<string, unknown> | undefined;
        const info = (await read("pane.process_info", { pane_id: paneId }, "pane_process_info")).process_info;
        const pid = programName(harnessArgv(info)?.[0] ?? "") === "agy" ? agentProcessId(info) : undefined;
        if (pid === undefined) return undefined;
        if (typeof pane?.terminal_id !== "string" || typeof pane.workspace_id !== "string") throw new Error("Unreadable pane");
        const startedAtMs = windows ? undefined : (await this.agyBirth(pid, { timeoutMs: 2_000 }))?.startedAtMs;
        if (!windows && startedAtMs === undefined) throw new Error("Unreadable agy process start");
        return { terminalId: pane.terminal_id, workspaceId: pane.workspace_id, session: geminiSessionOf(pane.agent_session),
          pid, ...(startedAtMs === undefined ? {} : { startedAtMs }), info };
      },
      readHeld: (pids, onDiagnostic, signal) => readHeldConversations(pids, { geminiHome, onDiagnostic,
        signal: signal === undefined ? this.localReviewStop.signal : AbortSignal.any([signal, this.localReviewStop.signal]) }),
      saved: savedGeminiConversations(geminiHome, this.onDiagnostic),
      record: (pane, conversation) =>
        recordGeminiRoute(this.startAttempts, daemon.readSocketIdentity?.(), pane, conversation, readGeminiGatewayMark),
      ...(windows && { windowsRoute: windowsGeminiRoute(this.startAttempts, async (marker, pane) => {
        if (marker.childEnv === undefined) return false;
        const deadline = Deadline.after(WINDOWS_GEMINI_PROOF_MS, options.actionClock ?? monotonicNowMs);
        const matches = await isMarkedGeminiAgent({ ...marker, childEnv: marker.childEnv }, pane, {
          platform: "win32", windowsPrivacy: options.windowsPrivacy, readEnvironment: () => Promise.resolve(undefined),
          onDiagnostic: this.onDiagnostic, bounds: { timeoutMs: deadline.remainingMs(), signal: this.localReviewStop.signal },
        });
        return deadline.expired() || this.localReviewStop.signal.aborted ? undefined : matches;
      }) }),
      report: async (paneId, conversation) => {
        await daemon.request(options.credential.nodeId, "pane.report_agent_session", {
          pane_id: paneId,
          source: herdrSessionSourceFor("gemini"),
          agent: herdrAgentKindFor("gemini"),
          agent_session_id: conversation,
          seq: herdrHookSequence(process.platform, Date.now()),
        }, "ok", bounds());
      },
      listedName: async (paneId, terminalId) => {
        if (windows) {
          const { agents } = await read("agent.list", {}, "agent_list");
          const listed = parseHerdrAgentListResponse({ result: { type: "agent_list", agents } });
          const name = listed.find(agent => agent.pane_id === paneId && agent.terminal_id === terminalId)?.name;
          return name === "" ? undefined : name ?? undefined;
        }
        const agent = (await read("agent.get", { target: paneId }, "agent_info")).agent as Record<string, unknown> | undefined;
        return typeof agent?.name === "string" && agent.name !== "" ? agent.name : undefined;
      },
      rename: async (paneId, name) => { await read("agent.rename", { target: paneId, name }, "agent_info"); },
      refresh: () => options.feedSource.refresh?.(),
      folderStamp: () => geminiFolderStamp(geminiHome, onStampError),
      summariesStamp: () => geminiSummariesStamp(geminiHome, onStampError),
      onDiagnostic: this.onDiagnostic,
    });
  }

  private checkGeminiSessions(event: RawFeedEvent): void {
    this.checkMuseSessions(event);
    if (event.event === "pane.agent_status_changed") this.geminiSessions?.statusChanged(event.data.pane_id);
    if (event.event !== "agent.list") return;
    void this.geminiSessions?.observe(event.agents.filter((agent) => agent.agent === "agy").map((agent) => ({
      paneId: agent.pane_id, terminalId: agent.terminal_id, session: geminiSessionOf(agent.agent_session) })));
  }

  private checkMuseSessions(event: RawFeedEvent): void {
    if (event.event === "pane.agent_status_changed") this.museSync?.statusChanged(event.data.pane_id);
    if (event.event !== "agent.list") return;
    const muses = event.agents.filter((agent) => agent.agent === "muse");
    this.options.museSessions?.listed(new Set(muses.map((agent) => agent.terminal_id)));
    void this.museSync?.observe(muses.map((agent) => ({
      paneId: agent.pane_id, terminalId: agent.terminal_id, session: agent.agent_session?.value })));
  }

  private createGeminiDetector(attempts: StartAttempts | undefined, daemon: FleetConnectorOptions["daemonClient"]): UnroutedGemini | undefined {
    const coverage = this.options.geminiGatewayCoverage;
    const { options } = this;
    const { platform } = process;
    const windows = platform === "win32";
    if (attempts === undefined || daemon === undefined || coverage === undefined
      || (platform !== "darwin" && platform !== "linux" && !windows)
      || (windows && options.windowsPrivacy === undefined)) return undefined;
    return new UnroutedGemini({
      attempts, coverage, diagnose: this.onDiagnostic,
      readTable: async () => {
        // Production registers no reader on Windows; this one then asks Windows itself.
        if (windows) return await this.readPaneShellTable();
        const table = options.processTable;
        if (table === undefined || table.platform === "windows") return { kind: "failed", reason: "spawn", detail: "no process table on this machine", durationMs: 0 };
        return await this.readPosixPaneTable(table);
      },
      daemonIdentity: windows
        ? () => this.daemonGeneration === undefined ? undefined : this.actionExecutor?.geminiDaemonIdentity(this.daemonGeneration)
        : () => daemon.readSocketIdentity?.(),
      ...(windows && { windows: { privacy: options.windowsPrivacy!, prepare: async (paneId: string, generation: number, deadline: Deadline) => {
        await this.actionExecutor?.readGeminiDaemonIdentity(generation, paneId, deadline);
      } } }),
      listedAgent: paneId => this.latestAgentList?.agents.find(agent => agent.pane_id === paneId),
      generation: () => this.stopped || this.controlLink === undefined ? undefined : this.daemonGeneration,
      clock: options.actionClock ?? monotonicNowMs, processStartResolutionMs: START_TIME_RESOLUTION_MS[windows ? "windows" : "posix"],
      timer: (callback, milliseconds) => { setTimeout(callback, milliseconds).unref(); },
      read: (method, params, expected, bounds) => daemon.request(options.credential.nodeId, method, params, expected, bounds),
      readBirth: (pid, bounds) => this.agyBirth(pid, bounds),
    });
  }

  public async readLaunchProof(target: LaunchProofTarget) {
    return this.actionExecutor?.readLaunchProof(target);
  }

  /** Told by the feed source, and passed on to both the fence and the executor's daemon client. */
  public daemonGenerationChanged(generation: number | undefined): void {
    const changed = this.daemonGeneration !== generation;
    this.daemonGeneration = generation;
    if (changed) {
      this.latestAgentList = undefined;
      this.goneCounts = { since: new Map() };
      this.restartSweep?.reset();
      this.unroutedGemini?.generationChanged();
      this.geminiSessions?.reset();
      this.museSync?.reset();
      this.options.museSessions?.resetWindowsFeed();
      if (this.options.museSessions?.platform === "win32") this.options.agentIdentities?.processes?.reader.resetFeed();
    }
    // A gap in the connection changes the generation too; only another socket is another Herdr.
    if (generation !== undefined) this.options.museSessions?.herdr(this.options.daemonClient?.readSocketIdentity?.());
    this.options.laneCredentials?.bind(this.receiptAdmittedLink, generation);
    this.fence.daemonGenerationChanged(generation);
    this.options.environmentProbe?.generationChanged(generation);
  }

  private launchStatusFields(geminiKind = false, museRelay = false, geminiRelay = false): Readonly<{ launchRoutes?: LaunchRoutes; managedRoutes?: ManagedRoutes; launchEnvironment?: LaunchEnvironment; agentCliPresence?: AgentCliPresence }> {
    const agentCliPresence = agentKindReportForPeer(this.options.agentCliPresence?.(), geminiKind);
    const launchRoutes = agentKindReportForPeer(this.options.launchRoutes?.(), geminiKind);
    const managedRoutes = this.options.managedRoutes?.();
    // Older peers drop the whole route report if it names an unknown kind.
    const { muse, gemini, ...profiledRoutes } = managedRoutes ?? {};
    const filteredManagedRoutes: ManagedRoutes | undefined = managedRoutes === undefined ? undefined : {
      ...profiledRoutes,
      ...(museRelay && muse !== undefined ? { muse } : {}),
      ...(geminiRelay && gemini !== undefined ? { gemini } : {}),
    };
    return {
      ...(agentCliPresence === undefined ? {} : { agentCliPresence }),
      ...(launchRoutes === undefined ? {} : { launchRoutes }),
      ...(filteredManagedRoutes === undefined ? {} : { managedRoutes: filteredManagedRoutes }),
      ...(this.options.environmentProbe === undefined
        ? {}
        : { launchEnvironment: this.options.environmentProbe.current() }),
    };
  }

  private reviewCredentialField(currentControl: boolean) {
    const reviewCredentials = currentControl && this.controlLink !== undefined && this.receiptAdmittedLink === this.controlLink
      ? this.options.reviewCredentials?.() : undefined;
    return reviewCredentials === undefined ? {} : { reviewCredentials };
  }

  private laneCredentialField(currentControl: boolean) {
    const laneCredentials = currentControl ? this.options.laneCredentials?.sample() : undefined;
    if (laneCredentials === undefined) return {};
    const binding = this.gatewayAck?.binding;
    return { laneCredentials: { ...laneCredentials, ...(binding === undefined ? {} : { gatewayBinding: binding }) } };
  }

  private harnessField(): Readonly<{ harness?: HarnessReport }> {
    const harness = this.options.harness?.current();
    return harness === undefined ? {} : { harness };
  }

  private promptAttachmentsField(): Readonly<{ promptAttachments?: true }> {
    return this.actionExecutor?.acceptsPromptAttachments() === true ? { promptAttachments: true } : {};
  }

  private peerKnowsGemini(): boolean {
    return this.geminiKindLink !== undefined && this.geminiKindLink === this.controlLink;
  }

  private rememberHelloMuseCatalog(hello: ReturnType<FleetConnector["helloFrame"]>, link: OwnedSocket): void {
    this.museCatalogLink = hello.type === "connector.hello" && hello.launchModels?.muse !== undefined ? link : undefined;
  }

  /** The lists read after the hello, which only a heartbeat can carry. */
  private lateLaunchModels(currentControl: boolean): {
    launchModels?: LaunchModels;
    museCatalogWithdrawn?: true;
    geminiRouteModels?: GeminiRouteModels;
    geminiRouteModelsWithdrawn?: true;
  } {
    if (!currentControl || this.options.readLaunchModels === undefined) return {};
    const { gemini, muse } = this.options.readLaunchModels();
    const late = {
      ...(gemini === undefined || !this.peerKnowsGemini() ? {} : { gemini }),
      ...(muse === undefined ? {} : { muse }),
    };
    const geminiRouteModels = this.peerKnowsGemini() ? this.options.readGeminiRouteModels?.() : undefined;
    if (geminiRouteModels !== undefined) this.geminiRouteModelsLink = this.controlLink;
    const geminiRouteModelsWithdrawn = geminiRouteModels === undefined
      && this.geminiRouteModelsLink !== undefined && this.geminiRouteModelsLink === this.controlLink;
    if (geminiRouteModelsWithdrawn) this.geminiRouteModelsLink = undefined;
    if (muse !== undefined) this.museCatalogLink = this.controlLink;
    return {
      ...(Object.keys(late).length === 0 ? {} : { launchModels: late }),
      ...(geminiRouteModels === undefined ? {} : { geminiRouteModels }),
      ...(geminiRouteModelsWithdrawn ? { geminiRouteModelsWithdrawn: true as const } : {}),
      ...(muse === undefined && (this.options.museCatalogRead?.() === true
        || (this.museCatalogLink !== undefined && this.museCatalogLink === this.controlLink))
        ? { museCatalogWithdrawn: true as const } : {}),
    };
  }

  private sentSlashRevision: string | undefined;

  private slashCommandField(): Readonly<{ slashCommands?: NonNullable<ReturnType<SlashCommandReader["current"]>> }> {
    const slashCommands = this.options.slashCommands?.current();
    if (slashCommands === undefined || slashCommands.revision === this.sentSlashRevision) return {};
    this.sentSlashRevision = slashCommands.revision;
    const report = agentKindReportForPeer(slashCommands, this.peerKnowsGemini())!;
    if (report === slashCommands) return { slashCommands };
    // The sidecar only republishes slash commands when their wire revision changes.
    const { claude, codex, muse } = report;
    const revision = createHash("sha256").update(JSON.stringify({ claude, codex, muse })).digest("hex");
    return { slashCommands: { ...report, revision } };
  }

  private closeCaptureFields(
    capabilities: NonNullable<ConnectorHelloFrame["capabilities"]>,
  ): Pick<ConnectorHelloFrame, "capturesProcessesOnClose" | "closeCaptureMaxBudgetMs"> {
    if (!capabilities.includes("pane.close") || this.options.processTable?.platform !== "windows") return {};
    return {
      capturesProcessesOnClose: true,
      closeCaptureMaxBudgetMs: this.options.maxActionBudgetMilliseconds ?? DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS,
    };
  }

  private memberLaunchField(): Pick<ConnectorHelloFrame, "memberLaunchId"> {
    const memberLaunchId = this.options.nodeLock?.ownerId;
    return memberLaunchId === undefined ? {} : { memberLaunchId };
  }

  private memberLaunchPromoted(link: OwnedSocket, frame: ConnectorFenceFrame): void {
    if (frame.memberLaunchId === undefined || frame.memberLaunchId !== this.options.nodeLock?.ownerId || this.receiptAdmittedLink !== link) return;
    const read = { link, fence: frame.fence };
    this.memberLaunchRead = read;
    void this.readMemberLaunchVersions(read);
  }

  private memberLaunchHeartbeat(currentControl: boolean): { memberLaunchVersions?: MemberLaunchVersions } {
    const read = this.memberLaunchRead;
    if (!currentControl || read?.versions === undefined || read.link !== this.controlLink
      || (this.fence.highestAcknowledgedFence ?? 0) > read.fence) return {};
    return { memberLaunchVersions: read.versions };
  }

  private async readMemberLaunchVersions(read: MemberLaunchRead): Promise<void> {
    const probe = this.options.readMemberVersion;
    if (probe === undefined) return;
    try {
      const [claude, codex] = await Promise.all([probe("claude"), probe("codex")]);
      if (this.memberLaunchRead === read && this.controlLink === read.link && claude.status === "read" && codex.status === "read") {
        read.versions = { fence: read.fence, claudeVersion: claude.value.version, codexVersion: codex.value.version };
      }
    } catch (error: unknown) {
      this.onDiagnostic("Member launch versions unavailable", error);
    }
  }

  private helloLaunchModels(): { launchModels?: LaunchModels; codexModelEfforts?: CodexModelEfforts } {
    const legacy = agentKindReportForPeer(this.options.launchModels?.(), false);
    const codexModelEfforts = this.options.codexModelEfforts?.();
    return { ...(legacy === undefined ? {} : { launchModels: legacy }), ...(codexModelEfforts === undefined ? {} : { codexModelEfforts }) };
  }

  private advertisedGeminiHello(control: boolean): Pick<ConnectorHelloFrame, "geminiKind" | "museUsage"> {
    if (!control) return {};
    return { geminiKind: true, ...(this.options.providerAccounts?.gemini?.museUsage === undefined ? {} : { museUsage: true }) };
  }

  private managedStartHello(control: boolean, supported: boolean) {
    if (!supported) return {};
    return {
      managedStartAttempts: true as const,
      ...(control ? { startLaunchProof: true as const } : {}),
      ...(control && this.options.managedRoutes !== undefined && this.options.launchRoute !== undefined
        ? { managedRouteCheck: 1 as const } : {}),
    };
  }

  /** Said only where a pasted code cannot be read on the way, so the host holds the step back otherwise. */
  private googleSignInHello(control: boolean): Readonly<{ googleSignIn?: true }> {
    return control && this.options.providerAccounts?.gemini !== undefined && isSecretSafeLink(this.options.uplinkUrl) && !transportDebugEnabled()
      ? { googleSignIn: true } : {};
  }

  private updateNeedsPasswordHello(): Readonly<{ updateNeedsPassword?: true }> {
    return this.options.updateNeedsPassword === true ? { updateNeedsPassword: true } : {};
  }

  private corpusToolsField(): { corpusTools?: CorpusToolsReport } {
    return this.options.corpusTools === undefined ? {} : { corpusTools: this.options.corpusTools() };
  }

  private corpusHelloFields(): { corpusTools?: CorpusToolsReport; corpusSectionRead?: true; appAgent?: true } {
    return {
      ...this.corpusToolsField(),
      ...(this.options.appAgent !== undefined && this.options.daemonClient !== undefined ? { appAgent: true } : {}),
      ...(this.options.readCorpusSection === undefined ? {} : { corpusSectionRead: true }),
    };
  }

  private applyGatewayMove(moving: Extract<SidecarToConnectorFrame, { type: "connector.hello.ack" }>["gatewaysMoving"]) {
    this.options.gatewayMove?.hostMove(moving === true);
    if (moving === true) void this.options.appAgent?.stop()?.catch(error => this.onDiagnostic("App worker stop failed", error));
  }

  private helloFrame(control = false): ConnectorToSidecarFrame {
    const frame = {
      type: "connector.hello",
      ...(control ? { ...this.options.machineName?.(), ...this.slashCommandField(), ...this.reviewHistory.judgeHelloField(), ...this.memberLaunchField(), ...this.corpusHelloFields(),
        managedPlacement: 1 as const, knowledgeRecord: true as const, knowledgeRead: true as const, knowledgeTopicList: true as const, knowledgeQuiz: true as const, knowledgeNameTopic: true as const, directWriteReceipts: true as const, boundPrompt: true as const, directorRole: true as const } : {}),
      ...this.advertisedGeminiHello(control),
      ...this.googleSignInHello(control),
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: this.options.daemon.forkCommit,
      daemonProtocolVersion: this.options.daemon.protocolVersion,
      build: this.releaseBuild(),
      ...reportedOs(process.platform),
      ...this.updateNeedsPasswordHello(),
      ...museReadHello(this.options),
    } as const;
    const hasConfiguredRoot = this.configuredDirectoryListing?.hasConfiguredRoot() === true;
    const { capabilities, supportsManagedStarts, sourceHold, observeManagedStarts, reviewRoundWrite, reviewRoundCheckpoint, terminals, museSwitch } = this.actionExecutor === undefined
      ? {
        reviewRoundWrite: false,
        reviewRoundCheckpoint: false,
        terminals: {},
        museSwitch: {},
        capabilities: hasConfiguredRoot ? ["directory.list", "directory.resolve"] as const : [],
        supportsManagedStarts: false,
        sourceHold: {},
        observeManagedStarts: undefined,
      }
      : this.actionExecutor.advertisedHelloActions(control);
    this.observeStarts = observeManagedStarts;
    // Advertised only where both halves of a qualified entry exist: the writer that persists the
    // parent's node and the reader that puts it back on the snapshot. A connector missing either
    // would take a remote parent's name and bind it to whatever here answers to that name.
    const grouping = this.dispatchRoster !== undefined && this.options.rosterMutation !== undefined
      ? { grouping: "qualified" as const }
      : {};
    const reviewRound = { ...(reviewRoundWrite ? { reviewRoundWrite: true as const } : {}),
      ...(reviewRoundCheckpoint ? ({ reviewRoundCheckpoint: REVIEW_ROUND_CHECKPOINT_VERSION } as const) : {}) };
    const receiptLookup = reviewReceiptLookupHello(reviewRoundCheckpoint, this.options.reviewRoundCheckpoint?.supportsReceiptLookup);
    const managedStartAttempts = { ...reviewRound, ...receiptLookup, ...this.managedStartHello(control, supportsManagedStarts) };
    const corpusPublishApproval = corpusApprovalHello(control, this.options);
    const agentRename = this.actionExecutor?.servesAgentRename() === true ? { agentRename: true as const } : {};
    // Offering this flag promises both a durable write and a fresh feed.
    const agentParentSet = this.options.daemonClient !== undefined && this.options.parentLinks !== undefined
      && this.options.feedSource.refresh !== undefined
      ? { agentParentSet: true as const } : {};
    const bypass = this.actionExecutor === undefined ? {} : { bypass: this.actionExecutor.bypassSetting() };
    const resume = this.actionExecutor?.servesResume() === true ? { resume: true as const } : {};
    const launchModels = this.helloLaunchModels();
    const launchStatus = this.launchStatusFields();
    const attachments = this.promptAttachmentsField();
    const gatewayKey = this.options.gatewayKeys === undefined ? {} : { gatewayKey: this.options.gatewayKeys.keyReport() };
    const gatewayCaBundle = this.options.gatewayCa?.();
    const gatewayCa = gatewayCaBundle === undefined ? {} : { gatewayCa: gatewayCaBundle };
    const sessionStatus = this.options.claudeSessionStatus === undefined ? {} : { claudeSessionStatus: "read" as const };
    const harness = this.harnessField();
    this.options.harness?.refresh();
    if (capabilities.length === 0) {
      return {
        ...frame, ...sourceHold, ...grouping, ...managedStartAttempts, ...corpusPublishApproval, ...agentRename, ...terminals, ...agentParentSet, ...this.ticketHello(), ...this.restartsHello(), ...this.sessionTokensHello(), ...this.commandProofHello(), ...bypass, ...resume, ...launchModels, ...launchStatus,
        ...attachments, ...gatewayKey, ...gatewayCa, ...this.rolesField(false), ...sessionStatus, ...harness,
      };
    }
    return {
      ...frame,
      capabilities: [...capabilities],
      ...(control && capabilities.some(action => action === "pane.close") ? { conditionalPaneClose: true as const } : {}),
      ...sourceHold,
      ...managedStartAttempts,
      ...grouping,
      ...corpusPublishApproval,
      ...agentRename,
      ...terminals,
      ...agentParentSet,
      ...this.ticketHello(),
      ...this.restartsHello(),
      ...this.sessionTokensHello(),
      ...this.commandProofHello(),
      ...bypass,
      ...resume,
      ...museSwitch,
      ...launchModels,
      ...launchStatus,
      ...(capabilities.some((action) => action === "pane.keys") ? { guardedStop: true as const, clearLine: true as const } : {}),
      ...this.promptGuardHello(capabilities),
      ...attachments,
      ...gatewayKey,
      ...gatewayCa,
      ...this.rolesField(false),
      ...sessionStatus,
      ...this.closeCaptureFields(capabilities),
      ...harness,
    };
  }

  private rolesField(answer: boolean): { roles?: readonly RoleReport[] } {
    const roles = this.options.roles?.(answer);
    return roles === undefined ? {} : { roles };
  }

  private noteVersionMismatch(closeReason: string): void {
    const planeVersion = planeVersionFromCloseReason(closeReason);
    if (planeVersion !== undefined) {
      this.refusedPlaneVersion = planeVersion;
      this.corpusRelay?.readinessChanged();
    }
    if (planeVersion === undefined || planeVersion === this.loggedPlaneVersion) {
      return;
    }
    this.loggedPlaneVersion = planeVersion;
    this.onDiagnostic(
      `the sidecar speaks connector protocol version ${String(planeVersion)}; this connector speaks`
        + ` ${String(CONNECTOR_PROTOCOL_VERSION)} (build ${this.releaseBuild()}), so it refused this hello`,
    );
  }

  private releaseBuild(): string {
    return this.options.releaseBuild ?? RELEASE_BUILD_UNKNOWN;
  }

  private scheduleReconnect(reason: string): void {
    this.options.recordedMove?.disconnected?.();
    const backoffMs = this.backoff.nextDelayMs();
    const remaining = this.selfRevoke.remainingBudgetMs;
    // Leave time for the HTTP response before the local revoke request expires.
    const delayMs = remaining === undefined ? backoffMs : Math.min(backoffMs, Math.floor(remaining / 2));
    this.onDiagnostic(
      `connector uplink closed (${reason}); reconnecting in ${delayMs} ms, attempt ${this.backoff.attempts}`,
    );
    // stop() clears this to keep shutdown finite.
    this.reconnectTimer = this.reconnectDelayTimer.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.dialControl();
    }, delayMs);
  }

  /** Told by the feed source just before the agent list it was read with. */
  public panesListed(panes: readonly ListedPane[] | undefined): void {
    this.listedPanes = panes;
  }

  /** Isolated like a release, because a feed that will not let go must not strand a leg. */
  private unsubscribeFromFeed(): void {
    const unsubscribe = this.feedUnsubscribe;
    const unsubscribeSlashCommands = this.slashCommandsUnsubscribe;
    this.feedUnsubscribe = undefined;
    this.latestAgentList = undefined;
    this.listedPanes = undefined;
    this.goneCounts = { since: new Map() };
    this.restartSweep?.linkLost();
    this.copySweep?.abort();
    this.slashCommandsUnsubscribe = undefined;
    this.options.agentIdentities?.processes?.reader.resetFeed();
    try {
      unsubscribeSlashCommands?.();
    } catch (error: unknown) {
      this.onDiagnostic("the slash command reader refused to unsubscribe", error);
    }
    try {
      unsubscribe?.();
    } catch (error: unknown) {
      this.onDiagnostic("the local daemon feed refused to unsubscribe", error);
    }
  }

  private subscribeToFeed(link: OwnedSocket): void {
    this.unsubscribeFromFeed();
    try {
      this.subscribeToFeedOrThrow(link);
    } catch (error: unknown) {
      // Isolated like the unsubscribe: this runs from the control link's open, and a feed that
      // refuses to be subscribed must not stop the connector coming up.
      this.unsubscribeFromFeed();
      this.onDiagnostic("the local daemon feed refused to subscribe", error);
    }
  }

  private parentActionOptions(): Pick<ActionExecutorOptions, "rosterMutation" | "parentAssignment"> {
    return {
      ...(this.options.rosterMutation === undefined ? {} : { rosterMutation: this.options.rosterMutation }),
      ...(this.options.parentLinks === undefined || this.options.feedSource.refresh === undefined ? {} : { parentAssignment: (event, terminalId, parent, check) => this.assignParent(event, terminalId, parent, check) }),
    };
  }

  /** Present only where the start store, the agent identities and a fresh list all exist. */
  private laneIdentity(): ActionExecutorOptions["laneIdentity"] {
    const { feedSource, agentIdentities, startAttemptStateRoot } = this.options;
    if (agentIdentities === undefined || startAttemptStateRoot === undefined || feedSource.refresh === undefined) return undefined;
    return {
      boundAgentId: (event, terminalId) => {
        const stamped = this.stampIdentities(event);
        const lane = stamped.event === "agent.list" ? stamped.agents.find(agent => agent.terminal_id === terminalId) : undefined;
        return lane?.cairn_agent_id_status === "bound" ? lane.cairn_agent_id ?? undefined : undefined;
      },
      refresh: () => feedSource.refresh?.(),
    };
  }

  private restartsHello(): Readonly<{ agentRestarts?: true; agentSettingsRead?: true }> {
    return this.options.daemonClient === undefined ? {}
      : { agentRestarts: true, ...(this.options.sessionSettings === undefined ? {} : { agentSettingsRead: true }) };
  }

  private sessionTokensHello(): Readonly<{ agentSessionsTokens?: true }> {
    return this.options.daemonClient === undefined || this.options.sessionTokens === undefined ? {} : { agentSessionsTokens: true };
  }

  private commandProofHello(): Readonly<{ agentCommandProof?: true; sessionCommands?: true }> {
    return this.options.daemonClient === undefined || this.options.commandProof === undefined ? {} : { agentCommandProof: true, sessionCommands: true };
  }

  private promptGuardHello(capabilities: readonly UplinkActionName[]): Pick<ConnectorHelloFrame, "strictInputLine" | "requireIdleComposer"> {
    return capabilities.some(action => action === "agent.prompt") ? { strictInputLine: true, requireIdleComposer: true } : {};
  }

  private ticketHello(): Readonly<{ agentTicketSet?: true }> {
    return this.options.daemonClient === undefined || this.laneIdentity() === undefined ? {} : { agentTicketSet: true };
  }

  private async assignParent(event: Extract<RawFeedEvent, { event: "agent.list" }>, terminalId: string, parent: AgentParentLink | null, check: (committing?: boolean) => Promise<void>): Promise<void> {
    const parentLinks = this.options.parentLinks;
    if (parentLinks === undefined || this.options.feedSource.refresh === undefined) throw new Error("Parent assignment unavailable");
    const stamped = this.stampIdentities(event);
    if (stamped.event !== "agent.list") throw new Error("Agent listing unavailable");
    const target = stamped.agents.find((agent) => agent.terminal_id === terminalId);
    if (target === undefined) throw new Error("Agent has left");
    if (target.cairn_agent_id_status !== "bound" && stamped.agents.filter((agent) => agent.agent === target.agent
      && agent.agent_session?.value === target.agent_session?.value).length !== 1) throw new Error("Agent identity is ambiguous");
    await parentLinks.set(target, parent, check);
    // Publish the committed parent before returning success, preserving any roster observed during the write.
    if (this.controlLink !== undefined) {
      // Before the first list of the feed, this one of the client's becomes the host's, so by the feed's rule.
      const decorated = this.decorateFeedEvent(this.latestAgentList ?? this.options.museSessions?.shown(event) ?? event);
      this.sendFeedFrame(this.controlLink, { type: "connector.feed", event: decorated.event === "agent.list" ? { ...decorated, fresh: false } : decorated });
    }
    this.options.feedSource.refresh();
  }

  private decorateFeedEvent(event: RawFeedEvent, panes?: readonly ListedPane[]): RawFeedEvent {
    const detector = this.unroutedGemini;
    const generation = this.daemonGeneration;
    const tickets = this.laneTickets;
    const { livePermissionMode, launchReadback } = this.options;
    const processReading = (terminalId: string) => this.options.agentIdentities?.processes?.reader.readingFor(terminalId);
    const stamped = stampAgentReadings(event, {
      unroutedGemini: detector === undefined || generation === undefined ? undefined
        : { apply: (list) => list.event === "agent.list" ? { ...list, agents: detector.observe(list.agents, generation) } : list },
      identities: { apply: (list) => stampGeminiRoute(this.stampIdentities(list, panes), this.startAttempts, this.onDiagnostic) },
      paidPanes: this.options.paidPanes === undefined ? undefined : { apply: (list) => this.stampPaid(list) },
      laneTickets: tickets === undefined ? undefined
        : { apply: (list) => stampLaneTickets(list, ids => tickets.read(ids), this.onDiagnostic) },
      dispatchRoster: this.dispatchRoster,
      parentLinks: this.options.parentLinks,
      launchReadback: launchReadback === undefined ? undefined : { apply: list => launchReadback.apply(list, processReading) },
      claudeSessionStatus: this.options.claudeSessionStatus,
      livePermissionMode: livePermissionMode === undefined ? undefined : {
        apply: (list) => livePermissionMode.apply(list, processReading),
      },
      slashCommands: this.options.slashCommands,
      activeRuns: this.options.activeRuns,
    });
    if (stamped.event !== "agent.list") return stamped;
    const store = this.options.agentIdentities?.cache.current();
    return { ...stamped, agents: stamped.agents.map(agent => {
      if (agent.codex_speed === undefined) return agent;
      if (store?.kind === "ok" && !store.records.some(record => record.agentKind === "codex"
        && record.tuple.value === agent.agent_session?.value && record.codexProfileDigest !== undefined)) return agent;
      const { codex_speed: discarded, ...rest } = agent;
      void discarded;
      return rest;
    }) };
  }

  private paidCodexPanes: PaidCodexPaneSessions | undefined;

  private stampPaid(event: RawFeedEvent): RawFeedEvent {
    const reader = this.options.paidPanes;
    if (reader === undefined) return event;
    this.askPaidCodexSessions(event);
    const stamped = reader.apply(event);
    const seen = stamped.event === "agent.list" ? reader.seen(stamped.agents) : [];
    if (seen.length > 0) this.options.agentIdentities?.hintWriter.write(seen);
    return stamped;
  }

  private askPaidCodexSessions(event: RawFeedEvent): void {
    const { paidConversationsPath, codexSessionRoute, agentIdentities } = this.options;
    const store = agentIdentities?.cache.current();
    if (event.event !== "agent.list" || paidConversationsPath === undefined || codexSessionRoute === undefined || store?.kind !== "ok") return;
    this.paidCodexPanes ??= new PaidCodexPaneSessions({ folder: paidConversationsPath, onDiagnostic: this.onDiagnostic,
      route: (sessionId, signal, note) => codexSessionRoute(sessionId, signal, undefined, note) });
    for (const { agent, agent_session: session, cairn_agent_id: id, terminal_id: terminalId } of event.agents) {
      if (agent !== "codex" || session?.kind !== "id") continue;
      // /new before the first turn leaves the launch unbound, so its terminal stands for it; the file still has to prove the key.
      const launchedOn = store.records.find((record) => id ? record.cairnAgentId === id
        : record.agentKind === "codex" && record.launchTerminalId === terminalId)?.launchSettings?.paidKey;
      if (launchedOn !== undefined) this.paidCodexPanes.observe(session.value, launchedOn);
    }
  }

  private heldConversations() {
    const counts = this.goneCounts;
    const held = () => new Map([...this.geminiSessions?.heldNow() ?? [], ...this.museSync?.heldNow() ?? []]);
    return { geminiHeld: held(), geminiHeldNow: () => this.goneCounts === counts ? held() : undefined };
  }

  private rotationReading({ tuple, launchTerminalId, launchProcess, fromTuple }: SessionRotation) {
    if (tuple.agent === "muse") return () => this.museSync?.lastHeld(launchTerminalId);
    if (process.platform === "win32") return this.geminiSessions?.holdForRotation(launchTerminalId, launchProcess, fromTuple.value);
    return () => this.geminiSessions?.lastHeld(launchTerminalId);
  }

  /** Only a fresh list passes its panes; a republished one changes no attached mark. */
  private stampIdentities(event: RawFeedEvent, panes?: readonly ListedPane[]): RawFeedEvent {
    const identities = this.options.agentIdentities;
    if (identities === undefined) {
      return event;
    }
    const store = identities.cache.current();
    const processes = identities.processes;
    processes?.reader.observe(event, store, identities.port.herdrSession, this.options.museSessions !== undefined,
      () => this.options.feedSource.refresh?.());
    const generation = this.daemonGeneration;
    const run = this.restartSweep === undefined ? undefined : this.herdrRun;
    const counts = this.goneCounts;
    if (panes !== undefined && generation !== undefined && event.event === "agent.list") {
      run?.observe(generation, panes, store.kind !== "ok" ? undefined
        : store.records.filter((record) => record.herdrSession === identities.port.herdrSession), event.agents);
    }
    const stamped = stampFeedEvent(
      event,
      store,
      identities.port.herdrSession,
      (terminalId) => processes?.reader.readingFor(terminalId),
      panes === undefined ? undefined : { panes, run, counts, nowMs: (this.options.actionClock ?? monotonicNowMs)(),
        ...this.heldConversations() },
      (terminalId, session) => this.geminiSessions?.allowsListedSession(terminalId, session) ?? true,
      this.options.museSessions !== undefined,
      this.options.museSessions?.platform === "win32",
    );
    // While a write runs, even a list that changes nothing here may have to correct it.
    // A write before the run is decided would move the records its missing agents are read from.
    const early = this.restartSweep !== undefined && generation !== undefined && !this.herdrRun.decided(generation);
    const queue = !early && (identities.hintWriter.busy || stamped.changes.length > 0);
    const writers = [identities.hintWriter, ...(processes === undefined ? [] : [processes.rotations])];
    const failed = () => writers.reduce((sum, writer) => sum + writer.failures, 0);
    const failedBefore = failed();
    // A queued list puts its counts there itself, when it is applied.
    if (!queue) this.goneCounts.since = stamped.goneSince ?? this.goneCounts.since;
    // One batch, so hints, marks and launch processes land in one store write.
    const updates = [...(processes === undefined ? [] : stamped.launchProcesses), ...(queue && stamped.decide ? [stamped.decide] : [])];
    if (updates.length > 0) {
      identities.hintWriter.write(updates);
    }
    if (stamped.sessionRotations.length > 0) {
      processes?.rotations.write(stamped.sessionRotations.map((rotation) => ({ ...rotation,
        heldNow: this.rotationReading(rotation) ?? (() => undefined),
      })));
    }
    // A process is called gone only on a fresh list whose own changes are in the store.
    if (event.event === "agent.list" && panes !== undefined && !early && store.kind === "ok") {
      const list = ++this.freshLists;
      void Promise.all(writers.map(async (writer) => await writer.idle()))
        .then(async () => { if (failed() === failedBefore) await this.actionExecutor?.settleSwitches(list, () => this.freshLists); });
    }
    return stamped.event;
  }

  private cleanupRestoredWorkspaces(link: OwnedSocket): void {
    const generation = this.daemonGeneration;
    const daemon = this.options.daemonClient;
    if (generation === undefined || daemon === undefined) return;
    void this.restoredWorkspaces?.listed(generation, this.listedPanes,
      (method, params, result, options) => daemon.request(this.options.credential.nodeId, method, params, result,
        { ...options, expectedGeneration: generation }),
      () => !this.stopped && this.controlLink === link && this.daemonGeneration === generation);
  }

  private cleanMergedCopies(link: OwnedSocket): Promise<void> | undefined {
    const { laneCopies, daemonClient, agentIdentities } = this.options;
    const attempts = this.startAttempts;
    const generation = this.daemonGeneration;
    if (laneCopies === undefined || daemonClient === undefined || agentIdentities === undefined || attempts === undefined
      || generation === undefined || !this.herdrRun.decided(generation) || this.copySweep !== undefined) return;
    const now = Date.now();
    if (now < this.nextCopyObservation) return;
    this.nextCopyObservation = now + 60_000;
    const controller = new AbortController();
    this.copySweep = controller;
    const { signal } = controller;
    const current = () => !signal.aborted && this.controlLink === link && this.daemonGeneration === generation;
    const unread = (reason: string, error?: unknown) => {
      const at = Date.now();
      if (at >= (this.nextCopyDiagnostic.get(reason) ?? 0)) {
        this.nextCopyDiagnostic.set(reason, at + LANE_COPY_SWEEP_INTERVAL_MS);
        this.onDiagnostic(`Lane copy cleanup held: ${reason}`, error);
      }
      return reason;
    };
    const unresolvedStart = (copy: LaneCopy) =>
      attempts.unconfirmedStartInCopy(copy.root) || this.actionExecutor?.hasStartInCopy(copy.root) === true;
    const read = async () => {
      await agentIdentities.hintWriter.idle();
      const identities = await agentIdentities.port.read();
      const panes = this.listedPanes;
      const agents = this.latestAgentList?.agents;
      if (!current()) return "The connection changed during the check.";
      if (identities.kind !== "ok") return unread("Agent identities could not be read.");
      if (panes === undefined || agents === undefined) return unread("The terminal or agent list could not be read.");
      if (panes.some(pane => pane.restoreError !== undefined)) return unread("A terminal did not restore.");
      if (agents.some(agent => !agent.cwd && !agent.foreground_cwd)) return unread("An agent's folder is unknown.");
      const open = identities.records.filter(record => record.herdrSession === agentIdentities.port.herdrSession).flatMap(record => {
        const home = record.switch?.state === "closed" ? undefined : record.switch?.home;
        const missing = this.herdrRun.missing?.has(record.cairnAgentId) === true ? record.attached : undefined;
        return [home?.cwd, home?.agentFolder, missing?.cwd, missing?.agentFolder];
      }).filter((folder): folder is string => folder !== undefined);
      const active = agents.flatMap(agent => [agent.cwd, agent.foreground_cwd])
        .filter((folder): folder is string => typeof folder === "string" && folder !== "");
      return { active, open };
    };
    return (async () => {
      const observed = await read();
      const within = (root: string, folders: readonly string[]) => folders.some(folder => isInsideRoot(root, folder));
      laneCopies.recordAgentEnds(typeof observed === "string" ? [] : observed.active, now, copy => {
        if (typeof observed === "string") return observed;
        if (unresolvedStart(copy)) return "A start has not been confirmed.";
        return within(copy.root, observed.open) ? "An agent has not returned or has an open permission switch." : undefined;
      });
      if (!laneCopies.claimSweep(now)) return;
      await laneCopies.sweepAfterMerge({
        move: moveCopy,
        log: line => this.onDiagnostic(line),
        inUse: async (copy, folder, check) => {
          check.throwIfAborted();
          const latest = await read();
          if (typeof latest === "string") return latest;
          if (unresolvedStart(copy)) return "A start has not been confirmed.";
          if (within(copy.root, latest.open)) return "An agent has not returned or has an open permission switch.";
          if (within(folder, latest.active)) return "An agent is still running there.";
          const result = await daemonClient.request(this.options.credential.nodeId, "pane.list", {}, "pane_list",
            { expectedGeneration: generation }).catch((error: unknown) => ({ panes: undefined, error }));
          if (!Array.isArray(result.panes)) return unread("The connector could not read the terminals.", result.error);
          const hold = await terminalInCopy(folder, result.panes, check);
          if (hold !== undefined) return hold.kind === "unread" ? unread(hold.reason, hold.error) : hold.reason;
          const outside = await outsideTerminal(folder, check).catch((error: unknown) => ({ error }));
          if (typeof outside !== "boolean") return unread("External process folders could not be read.", outside.error);
          if (outside) return "A process is still open there.";
          if (unresolvedStart(copy)) return "A start has not been confirmed.";
          return current() ? undefined : "The connection changed during the check.";
        },
      }, now, signal);
    })().catch((error: unknown) => this.onDiagnostic("Could not check merged lane copies", error))
      .finally(() => { this.copySweep = undefined; });
  }

  private subscribeToFeedOrThrow(link: OwnedSocket): void {
    this.slashCommandsUnsubscribe = this.options.slashCommands?.subscribe((republished) => {
      if (this.controlLink === link) {
        // The reader saved its listing before the active-run stamp, the last one in decorateFeedEvent.
        const event = this.options.activeRuns?.apply(republished) ?? republished;
        this.sendFeedFrame(link, { type: "connector.feed", event: event.event === "agent.list" ? { ...event, fresh: false } : event });
      }
    });
    let checkedGeneration: number | undefined;
    this.feedUnsubscribe = this.options.feedSource.subscribe(
      (event: RawFeedEvent) => {
        if (event.event === "pane.closed" || event.event === "pane.exited") {
          this.checkedTerminals.delete(event.data.pane_id);
          this.panesWithImageDrafts.delete(event.data.pane_id);
        }
        if (this.controlLink === link) {
          if (event.event === "agent.list") {
            this.latestAgentList = event;
            this.observeStarts?.(this.daemonGeneration, event.agents);
          }
          else if (this.latestAgentList !== undefined && (event.event === "pane.closed" || event.event === "pane.exited")) {
            this.latestAgentList = { ...this.latestAgentList, agents: this.latestAgentList.agents.filter((agent) => agent.pane_id !== event.data.pane_id) };
          } else if (this.latestAgentList !== undefined && event.event === "pane.agent_status_changed") {
            this.latestAgentList = { ...this.latestAgentList, agents: this.latestAgentList.agents.map((agent) => agent.pane_id === event.data.pane_id ? { ...agent, agent_status: event.data.agent_status, ...(event.data.agent === undefined ? {} : { agent: event.data.agent }) } : agent) };
          }
          const decorated = this.decorateFeedEvent(event, this.listedPanes);
          // After the decoration: this list is judged with what was read before it, also about an agy it shows gone.
          this.checkGeminiSessions(event);
          // After the decoration, which queues this list's own record writes ahead of the sweep's read.
          if (event.event === "agent.list" && this.listedPanes !== undefined && this.daemonGeneration !== undefined) {
            this.restartSweep?.listed({ generation: this.daemonGeneration, panes: this.listedPanes, agents: event.agents });
          }
          if (event.event === "agent.list") {
            this.cleanupRestoredWorkspaces(link);
            void this.cleanMergedCopies(link);
          }
          this.sendFeedFrame(link, {
            type: "connector.feed",
            event: decorated.event === "agent.list" ? { ...decorated, fresh: true } : decorated,
          });
        }
      },
      {
        open: (generation) => {
          // Every agent listing reports open; only a new feed generation may have missed a pane end.
          if (generation !== checkedGeneration) this.checkedTerminals.clear();
          checkedGeneration = generation;
          if (this.controlLink === link) {
            this.options.daemonClient?.setFeedGeneration?.(generation);
          }
          this.sendFeedFrame(link, { type: "connector.feed.status", status: "feed-available" });
        },
        closed: (reason: string) => {
          if (this.controlLink === link) {
            this.options.daemonClient?.setFeedGeneration?.(undefined);
          }
          this.sendFeedFrame(link, { type: "connector.feed.status", status: "feed-unavailable", reason });
        },
        error: (error: Error) => {
          if (this.controlLink === link) {
            this.options.daemonClient?.setFeedGeneration?.(undefined);
          }
          this.onDiagnostic("local daemon feed error", error);
          this.sendFeedFrame(link, {
            type: "connector.feed.status",
            status: "feed-unavailable",
            reason: error.message,
          });
        },
      },
    );
  }

  private sendFeedFrame(link: OwnedSocket, frame: Extract<ConnectorToSidecarFrame, { type: "connector.feed.status" }> | { type: "connector.feed"; event: RawFeedEvent }): void {
    if (frame.type === "connector.feed") {
      frame = { ...frame, event: rawFeedEventForPeer(frame.event, this.geminiKindLink === link, this.directorRoleLink === link) };
    }
    if (!link.sendChecked(serializeFrame(frame)) || this.feedServingLink === link) {
      return;
    }
    this.feedServingLink = link;
    if (this.controlLink === link) {
      this.clearFeedDeadline();
      this.sendQueuedGitHubTokenRequests(link);
    }
    this.corpusRelay?.readinessChanged();
    this.reconcileAgentProfile(link);
  }

  /**
   * A heartbeat keeps an admitted leg alive at the sidecar without making it the control
   * connection, so only a feed frame proves this link is serving the machine.
   */
  private armFeedDeadline(link: OwnedSocket): void {
    const deadlineMs = this.options.feedFirstFrameDeadlineMs;
    if (deadlineMs === undefined || this.feedServingLink === link) {
      return;
    }
    this.clearFeedDeadline();
    this.feedDeadline = this.feedDeadlineTimer.setTimeout(() => {
      this.feedDeadline = undefined;
      if (this.controlLink !== link || this.feedServingLink === link) {
        return;
      }
      this.onDiagnostic(
        `connector control connection was admitted but the local feed sent nothing within ${String(deadlineMs)} ms; redialling`,
      );
      link.release("the local feed never started on this leg");
    }, deadlineMs);
  }

  private clearFeedDeadline(): void {
    if (this.feedDeadline !== undefined) {
      this.feedDeadlineTimer.clearTimeout(this.feedDeadline);
      this.feedDeadline = undefined;
    }
  }

  // Once per process, so an ack repeated on every reconnect logs its dropped field once.
  private reportDroppedFields(dropped: readonly string[]): void {
    for (const reason of dropped) {
      if (this.loggedDroppedFields.has(reason)) continue;
      this.loggedDroppedFields.add(reason);
      this.onDiagnostic(`sidecar frame field ignored (${reason})`);
    }
  }

  private applyFleetModelGateway({ modelGateway: fleet }: ConnectorHelloAckFrame, link: OwnedSocket): void {
    try { this.options.onFleetModelGateway?.(fleet); }
    catch (error: unknown) { this.onDiagnostic("the hello acknowledgement's gateway choice was not applied", error); }
    this.gatewayAck = this.receiptAdmittedLink === link && fleet?.mode === "gateway"
      ? { link, binding: gatewayHealthBinding(fleet), gemini: fleet.balancers?.includes("gemini") === true } : undefined;
  }

  private refuseUnparsedFrame(text: string, link: OwnedSocket, error: unknown): void {
    if (this.refuseRetiredRequest(text, link)) return;
    this.onDiagnostic("sidecar sent a frame the connector refused", error);
  }

  // Called only after the frame failed to parse, so live frames are parsed once.
  private refuseRetiredRequest(text: string, link: OwnedSocket): boolean {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return false; }
    if (typeof value !== "object" || value === null) return false;
    const frame = value as Record<string, unknown>;
    if (frame.type !== "connector.action.request" || (frame.action !== "research.evidence" && frame.action !== "corpus.inbox.identity" && frame.action !== "file.read")) return false;
    if (typeof frame.requestId !== "string" || frame.requestId.length === 0) return false;
    link.send(JSON.stringify({ type: "connector.action.reply", requestId: frame.requestId, action: frame.action, outcome: "refused", reason: { code: "unsupported-action" } }));
    return true;
  }

  private admitReceiptLink(link: OwnedSocket, nodeId: string, judgeHistory: true | undefined): void {
    const previous = this.receiptAdmittedLink;
    this.receiptAdmittedLink = nodeId === this.options.credential.nodeId ? link : undefined;
    if (previous !== undefined && previous !== this.receiptAdmittedLink) this.localReviewJudge.linkGone(previous);
    if (this.receiptAdmittedLink === undefined) {
      this.usageHeartbeat?.close();
      this.signInPair?.reset();
    }
    if (this.receiptAdmittedLink === link && previous !== link) {
      this.options.appAgent?.uplinkRestored(); this.options.reviewCapacity?.admit?.(nodeId);
    }
    this.judgeHistoryAckLink = judgeHistory === true ? this.receiptAdmittedLink : undefined;
  }

  private startAdmittedFeed(link: OwnedSocket): void {
    if (this.controlLink !== link) return;
    this.armFeedDeadline(link);
    if (this.feedUnsubscribe !== undefined) return;
    this.subscribeToFeed(link);
  }

  private bindGeminiKind(link: OwnedSocket, capability: true | undefined): void {
    const negotiated = this.offeredGeminiKindLink === link && capability === true;
    this.geminiKindLink = negotiated ? link : undefined;
    if (negotiated) this.sentSlashRevision = undefined;
  }

  private bindHelloCapabilities(link: OwnedSocket, frame: Extract<SidecarToConnectorFrame, { type: "connector.hello.ack" }>): void {
    this.startRefusalCauseLink = frame.startRefusalCause === true ? link : undefined;
    this.museRelayLink = frame.museRelay === true ? link : undefined;
    this.geminiRelayLink = frame.geminiRelay === true ? link : undefined;
    this.claudeResumeRelayLink = frame.claudeResumeRelay === true ? link : undefined;
    this.resumeParentMachineLink = frame.resumeParentMachine === true ? link : undefined;
    this.laneAttemptsReadLink = frame.laneAttemptsRead === true ? link : undefined;
    this.startOnlyRelayLink = frame.startOnlyRelay === true ? link : undefined;
    this.launchProofLink = frame.startLaunchProof === true && this.offeredLaunchProofLink === link ? link : undefined;
    this.directWriteReceiptLink = frame.directWriteReceipts === true ? link : undefined;
    this.knowledgeRecordLink = frame.knowledgeRecord === true ? link : undefined;
    this.knowledgeReadLink = frame.knowledgeRead === true ? link : undefined;
    this.knowledgeTopicListLink = frame.knowledgeTopicList === true ? link : undefined;
    this.knowledgeNameTopicLink = frame.knowledgeNameTopic === true ? link : undefined;
    this.knowledgeQuizLink = frame.knowledgeQuiz === true ? link : undefined;
    this.bindGeminiKind(link, frame.geminiKind);
    this.directorRoleLink = frame.directorRole === true ? link : undefined;
  }

  private receiveAction(frame: Extract<SidecarToConnectorFrame, { type: "connector.action.request" }>, link: OwnedSocket): void {
    const actionExecutor = this.actionExecutor;
    if (actionExecutor === undefined) {
      this.onDiagnostic("connector received an action request without an action executor");
      return;
    }
    // A key is taken only from the link whose hello offered to take it.
    if (frame.action === "balancer.providerKeys" && link !== this.offeredProviderKeysLink) {
      this.onDiagnostic("connector ignored a key request on a link that did not offer the action");
      return;
    }
    actionExecutor.receive(frame, link);
  }

  private handleControlMessage(text: string, originatingLink: OwnedSocket): void {
    let frame: SidecarToConnectorFrame;
    try {
      frame = parseSidecarFrame(text, { onFieldDropped: (dropped) => this.reportDroppedFields(dropped) });
    } catch (error: unknown) {
      this.refuseUnparsedFrame(text, originatingLink, error);
      return;
    }
    if (frame.type === "connector.hello.ack") {
      if (this.controlLink !== originatingLink) {
        this.onDiagnostic("ignoring a hello acknowledgement from a retired control link");
        return;
      }
      if (frame.protocolVersion !== CONNECTOR_PROTOCOL_VERSION) {
        this.localReviewJudge.linkGone(originatingLink);
        this.receiptAdmittedLink = undefined;
        this.signInPair?.reset();
        this.options.laneCredentials?.bind(undefined, undefined);
        this.usageHeartbeat?.close();
        this.refusedPlaneVersion = frame.protocolVersion;
        this.corpusRelay?.readinessChanged();
        // Both directions gate the version, so an incompatible pair cannot half-work.
        this.onDiagnostic(
          `sidecar answered on connector protocol version ${frame.protocolVersion}, not ${CONNECTOR_PROTOCOL_VERSION}`,
        );
        this.controlLink?.release("connector protocol version mismatch");
        return;
      }
      this.admitReceiptLink(originatingLink, frame.nodeId, frame.judgeHistory);
      this.bindHelloCapabilities(originatingLink, frame);
      this.loggedPlaneVersion = undefined;

      this.placementAck = { link: this.receiptAdmittedLink, version: frame.managedPlacement };

      this.fence.helloAckReceived(frame.fence, frame.incarnation);
      this.applyFleetModelGateway(frame, originatingLink);
      this.hostMoveUnknown = frame.gatewaysMoving === "move-unknown";
      this.applyGatewayMove(frame.gatewaysMoving);
      this.options.laneCredentials?.bind(this.receiptAdmittedLink, this.daemonGeneration);
      this.onDiagnostic(`connector admitted as node ${frame.nodeId}`);
      this.startAdmittedFeed(originatingLink);
      this.sendQueuedGitHubTokenRequests(originatingLink);
      this.refusedPlaneVersion = undefined;
      this.corpusRelay?.readinessChanged();
      this.reconcileAgentProfile(originatingLink);
      return;
    }
    if (frame.type === "connector.fence") {
      if (this.controlLink !== originatingLink) {
        this.onDiagnostic("ignoring a fence from a retired control link");
        return;
      }
      this.fence.fenceReceived(originatingLink, frame);
      this.memberLaunchPromoted(originatingLink, frame);
      return;
    }
    if (frame.type === "connector.observe.open") {
      void this.openObservation(frame.observationId, frame.paneId, frame.geometry, frame.expectedTerminalId);
      return;
    }
    if (frame.type === "connector.observe.refresh") {
      void this.refreshObservation(frame.observationId, frame.reason);
      return;
    }
    if (frame.type === "connector.observe.resize") {
      void this.resizeObservation(frame.observationId, frame.geometry);
      return;
    }
    switch (frame.type) {
      case "connector.action.request":
        this.receiveAction(frame, originatingLink);
        return;
      case "connector.agent.spawn.reply":
        this.spawnRelay.reply(frame, originatingLink);
        return;
      case "connector.lane-attempts.reply":
        this.receiveLaneAttemptsReply(frame, originatingLink);
        return;
      case "connector.github-token.reply": {
        const request = this.githubTokenRequests.get(frame.requestId);
        if (request?.link === originatingLink && originatingLink === this.receiptAdmittedLink) request.resolve(frame.result, frame.result.kind);
        return;
      }
      case "connector.merged-pulls.reply":
        this.receiveMergedPullRequestsReply(frame, originatingLink);
        return;
      case "connector.agent-profile.reply":
        this.receiveAgentProfileReply(frame, originatingLink);
        return;
      case "connector.corpus.write.reply":
        this.receiveCorpusRelayReply(frame, originatingLink);
        return;
      case "connector.corpus.read.reply":
        if (!this.options.appAgent?.readReply(frame, originatingLink)) this.corpusRelay?.readReplyReceived(frame, originatingLink);
        return;
      case "connector.corpus.serve":
      case "corpus.section.search":
      case "corpus.section.get":
      case "corpus.section.list":
        this.serveCorpusRead(frame, originatingLink);
        return;
    }
    if (frame.type === "connector.revoke.self.reply") {
      this.selfRevoke.reply(frame, originatingLink);
      return;
    }
    // The keepalive takes every heartbeat echo before this router.
    if (frame.type !== "connector.heartbeat.ack") this.closeObservation(frame.observationId);
  }

  private receiveLaneAttemptsReply(frame: LaneAttemptsReplyFrame, link: OwnedSocket): void {
    const request = this.laneAttemptsRequests.get(frame.requestId);
    if (request?.link === link && this.controlLink === link) request.resolve(frame.result);
  }

  private async readFromLocalReader(
    requestId: string,
    tool: CorpusWireReadToolName,
    arguments_: Readonly<Record<string, unknown>>,
    forSelf: boolean,
    signal?: AbortSignal,
  ): Promise<CorpusReadResult> {
    const reader = this.options.corpusReader;
    if (reader === undefined) {
      const message = forSelf
        ? corpusHostConnectorNeedsRestartMessage(this.options.credential.nodeId)
        : notCorpusHostMessage(this.options.credential.nodeId);
      return { outcome: "refused", refusal: "not-canonical-host", message };
    }
    try {
      return await reader.call(tool, arguments_, signal);
    } catch (error: unknown) {
      if (signal?.aborted) throw error;
      this.onDiagnostic(`corpus read ${requestId} failed in the reader`, error);
      return corpusReaderRestarting(this.options.credential.nodeId);
    }
  }

  /** The reply goes back on the link that asked; the sidecar settles only a reply from that leg. */
  private serveCorpusRead(frame: ConnectorCorpusServeFrame | Parameters<typeof CorpusReader.callSection>[1], link: OwnedSocket): void {
    if (this.controlLink !== link) {
      this.onDiagnostic(`ignoring corpus read ${frame.requestId} from a retired control link`);
      return;
    }
    const read = frame.type === "connector.corpus.serve"
      ? this.readFromLocalReader(frame.requestId, frame.tool, frame.arguments, false)
      : this.options.readCorpusSection?.(frame) ?? Promise.resolve(corpusSectionNotFound);
    void read.then((result) => {
      if (!link.sendChecked(serializeFrame({ type: "connector.corpus.serve.reply", requestId: frame.requestId, result }))) {
        this.onDiagnostic(`corpus read ${frame.requestId}: its link closed before the reply`);
      }
    });
  }

  private receiveAgentProfileReply(frame: AgentProfileReplyFrame, link: OwnedSocket): void {
    if (this.controlLink !== link || this.receiptAdmittedLink !== link) return;
    const requester = frame.operation === "authorize-workspace" ? this.spawnProfileAuthorization : this.agentProfile;
    requester.receive(link, frame);
  }

  private receiveCorpusRelayReply(frame: ConnectorCorpusWriteReplyFrame, link: OwnedSocket): void {
    if (this.corpusRelay === undefined) {
      this.onDiagnostic(`ignoring corpus write reply ${frame.requestId}: this connector relays no corpus writes`);
      return;
    }
    this.corpusRelay.replyReceived(frame, link);
  }

  private async openObservation(
    observationId: string,
    paneId: string,
    geometry: ObserverGeometry | undefined,
    expectedTerminalId: string | undefined,
  ): Promise<void> {
    const superseded = this.book.get(observationId);
    if (superseded !== undefined) {
      // The sidecar opens an id only when it holds no live observation for it, so a leg still here
      // is stale. Answering nothing left the sidecar waiting out its whole baseline (CAI-1893).
      this.onDiagnostic(`observation ${observationId} is reopened, so its earlier leg is superseded`);
      this.book.move(superseded, "closed", "a newer open for this observation superseded this leg");
    }
    // One outbound connection per session: the transport's own backpressure is this session's
    // credit, so a flooding pane can only congest its own socket.
    const socket = this.dial();
    if (socket === undefined) {
      return;
    }
    const link = this.book.ownSocket(socket, `session leg ${observationId}`);
    const sink: SessionFrameSink = {
      serialize: (frame) => connectorFramePayload(frame),
      send: (payload) => {
        link.send(payload);
      },
      bufferedBytes: () => socket.bufferedBytes(),
    };
    // Filled in below, because the failure callback names the leg this admit is about to produce
    // and no failure can reach that callback before start() is awaited further down.
    const admission: { leg: SessionLeg<SessionObserver> | undefined } = { leg: undefined };
    const observer = new SessionObserver({
      target: paneId,
      daemonSocketPath: this.options.daemon.clientSocketPath,
      pinnedProtocolVersion: this.options.daemon.protocolVersion,
      helloTimeoutMs: this.options.daemon.helloTimeoutMs,
      maxFrameBytes: this.options.daemon.maxFrameBytes,
      baselineTimeoutMs: this.options.session.baselineTimeoutMs,
      geometry: geometry ?? this.options.session.defaultGeometry,
      queue: new BoundedFrameQueue({
        maxPendingFrames: this.options.session.maxPendingFrames,
        maxPendingBytes: this.options.session.maxPendingBytes,
        sink,
      }),
      ...(expectedTerminalId === undefined ? {} : { refusal: () => this.terminalRefusal(paneId, expectedTerminalId) }),
      budget: new ReobserveBudget({
        maxReobserves: this.options.session.reobserveBudget,
        windowMs: this.options.session.reobserveWindowMs,
      }),
      // The leg, not the observation id: an id is reused by the next leg for the same target, and
      // this callback can arrive from a timer after this leg is gone.
      onFailure: (reason) => {
        this.failLeg(admission.leg, reason);
      },
      onDiagnostic: (message) => this.onDiagnostic(message),
      onLeaked: (label, reason) => {
        this.book.noteLeak(label, reason);
      },
      initialEpoch: this.epochByObservation.get(observationId) ?? 0,
      ...(this.options.observationFactory === undefined
        ? {}
        : { observationFactory: this.options.observationFactory }),
      ...(this.options.daemonSocketFactory === undefined
        ? {}
        : { socketFactory: this.options.daemonSocketFactory }),
    });
    const leg = this.book.admit(observationId, link, observer);
    admission.leg = leg;
    const gate = openGate();
    leg.whenGone = gate.settle;
    socket.onError((error) => {
      this.onDiagnostic(`session leg ${observationId} socket error`, error);
      if (leg.state === "dialing") {
        this.failLeg(leg, `session dial error: ${error.message}`);
      }
      gate.settle();
    });
    socket.onClose((close) => {
      link.noteClosed();
      if (leg.state === "dialing" && close.code !== CONNECTOR_CLOSE_REVOKED_CODE) {
        this.failLeg(leg, `session dial closed before open: ${close.reason}`);
      } else if (leg.state === "open" && close.code !== CONNECTOR_CLOSE_REVOKED_CODE) {
        // Opened but not yet bound: the sidecar may never have seen the bind, so it is told here.
        this.failLeg(leg, `session socket closed before its baseline: ${close.reason}`);
      } else if (leg.state !== "failed") {
        this.book.move(leg, "closed", `session socket closed: ${close.reason}`);
      }
      gate.settle();
      if (close.code === CONNECTOR_CLOSE_REVOKED_CODE) {
        const revoked = `the sidecar closed a session leg as ${close.reason}`;
        if (!this.awaitRevocationReceipt(revoked)) this.stopOnRevocation(revoked);
      }
    });
    socket.onUnexpectedResponse((refusal) => {
      // ws answers a refused upgrade here instead of with an error, so without this the gate below
      // would never settle and this observation would wait on a socket that can never open.
      const refused = `the sidecar refused this session dial with HTTP ${refusal.statusCode}`;
      if (refusal.refusal === FLEET_REFUSAL_REVOKED) {
        const revoked = `${refused}: ${FLEET_REFUSAL_REVOKED}`;
        if (this.awaitRevocationReceipt(revoked)) this.book.move(leg, "closed", revoked);
        else this.stopOnRevocation(revoked);
      } else {
        // Report before releasing the leg: the sidecar can then reattach without its baseline timer.
        this.failLeg(leg, refused);
      }
      gate.settle();
    });
    socket.onOpen(() => {
      link.send(serializeFrame(this.helloFrame()));
      link.send(serializeFrame({ type: "connector.session.bind", observationId }));
      this.book.move(leg, "open", "session socket opened");
      gate.settle();
    });
    const dialTimeoutMs = this.options.session.dialTimeoutMs;
    const dialDeadline = dialTimeoutMs === undefined ? undefined : this.dialDeadlineTimer.setTimeout(() => {
      if (leg.state !== "dialing") return;
      this.failLeg(leg, "Pane stream took too long to open");
      gate.settle();
    }, dialTimeoutMs);
    await gate.promise;
    if (dialDeadline !== undefined) this.dialDeadlineTimer.clearTimeout(dialDeadline);
    if (leg.state !== "open") {
      // The socket never opened, or something ended the leg while it was dialling. Either way the
      // leg is not this function's to start, and a terminal one is already released.
      this.onDiagnostic(`session leg ${observationId} ended while dialling (${leg.state})`);
      if (leg.state !== "failed") this.book.move(leg, "closed", "the leg never opened");
      return;
    }
    try {
      const geometryAtOpen = this.dialingGeometry.get(leg);
      this.dialingGeometry.delete(leg);
      const current = observer.currentGeometry;
      await (geometryAtOpen === undefined
        || (geometryAtOpen.width === current.width && geometryAtOpen.height === current.height)
        ? observer.start()
        : observer.resize(geometryAtOpen));
      this.book.move(leg, "bound", "the daemon delivered this leg's baseline");
    } catch (error: unknown) {
      // A resize can supersede the first baseline exactly as it supersedes a later one, and the
      // newer attempt holds the baseline: closing the leg here would kill a healthy session.
      this.reportReobserveOutcome(leg, error);
    }
  }

  private async readTerminalId(paneId: string): Promise<string | undefined> {
    const { daemonClient, credential } = this.options;
    if (daemonClient === undefined) throw new Error("This connector has no daemon client to read a pane's terminal with");
    try {
      const { pane } = await daemonClient.request(credential.nodeId, "pane.get", { pane_id: paneId }, "pane_info");
      const terminalId = (pane as Readonly<{ terminal_id?: unknown }> | undefined)?.terminal_id;
      return typeof terminalId === "string" ? terminalId : undefined;
    } catch (error: unknown) {
      if (error instanceof HerdrDaemonResponseError && error.daemonError.code === "pane_not_found") return undefined;
      throw error;
    }
  }

  private async terminalRefusal(paneId: string, expected: string): Promise<string | undefined> {
    const current = await this.readTerminalId(paneId);
    if (current === undefined) return "The terminal's pane is gone";
    return current === expected ? undefined : "Another terminal holds this pane";
  }

  private async refreshObservation(
    observationId: string,
    reason: "resubscribe" | "overflow",
  ): Promise<void> {
    const leg = this.book.get(observationId);
    if (leg === undefined || leg.state === "dialing") {
      // A dialing leg's start already delivers a fresh baseline in a greater epoch.
      return;
    }
    try {
      await leg.observer.refresh(reason);
      this.book.move(leg, "bound", `the daemon answered a ${reason} re-observe`);
    } catch (error: unknown) {
      this.reportReobserveOutcome(leg, error);
    }
  }

  private async resizeObservation(
    observationId: string,
    geometry: ObserverGeometry,
  ): Promise<void> {
    const leg = this.book.get(observationId);
    if (leg === undefined) {
      return;
    }
    if (leg.state === "dialing") {
      this.dialingGeometry.set(leg, geometry);
      return;
    }
    try {
      await leg.observer.resize(geometry);
      this.book.move(leg, "bound", "the daemon answered a resize re-observe");
    } catch (error: unknown) {
      this.reportReobserveOutcome(leg, error);
    }
  }

  private closeObservation(observationId: string): void {
    const leg = this.book.get(observationId);
    if (leg === undefined) {
      return;
    }
    if (leg.state === "dialing") {
      this.onDiagnostic(`session leg ${observationId} ended while dialling: viewer gone`);
    }
    this.book.move(leg, "closed", "observation closed");
  }

  /**
   * A superseded re-observe is not a dead session: the newer re-observe holds the baseline and its
   * own timeout, so failing the observation here would kill a leg that is still recovering.
   */
  private reportReobserveOutcome(leg: SessionLeg<SessionObserver>, error: unknown): void {
    if (error instanceof SessionObserverSupersededError) {
      this.onDiagnostic(`observation ${leg.observationId}: ${error.message}`);
      return;
    }
    this.failLeg(leg, error instanceof Error ? error.message : String(error));
  }

  /**
   * An observation id is reused by whichever leg carries that target now, so an outcome that
   * belongs to a leg the map has already replaced is dropped before it is reported. Reporting is
   * what makes this a currency check rather than a map check: the failure frame unbinds the bridge
   * on the sidecar, so a stale one kills the replacement remotely even if this map is left alone.
   */
  private failLeg(leg: SessionLeg<SessionObserver> | undefined, reason: string): void {
    if (leg === undefined) {
      return;
    }
    const observationId = leg.observationId;
    if (this.book.get(observationId) !== leg) {
      this.onDiagnostic(
        `observation ${observationId} failed on a leg that is no longer current, so it is dropped: ${reason}`,
      );
      return;
    }
    this.onDiagnostic(`observation ${observationId} failed: ${reason}`);
    this.controlLink?.send(
      serializeFrame({ type: "connector.observation.failed", observationId, reason }),
    );
    this.book.move(leg, "failed", reason);
  }
}

/** The one place a session frame becomes wire bytes, so the queue charges exactly what is sent. */
export function connectorFramePayload(frame: SessionFrame): string {
  return serializeFrame({
    type: "connector.frame",
    observationEpoch: frame.observationEpoch,
    sequence: frame.sequence,
    full: frame.full,
    geometry: frame.geometry,
    data: frame.bytes.toString("base64"),
    ...(frame.epochReason === undefined ? {} : { epochReason: frame.epochReason }),
  });
}
