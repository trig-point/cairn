import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { corpusLinkNotReadyMessage, corpusNoHostMessage } from "@cairn/contract";
import type { HostReviewResult } from "../host-review-reads.ts";
import { type GitHubTokenRequestFrame, type GitHubTokenResult, type MergedPullRequestsRequestFrame, type MergedPullRequestsResult, type LaneAttemptsRequestFrame, type LaneAttemptsResult } from "@cairn/contract/fleet";
import type { SignInPairReply, SignInPairRequest } from "@cairn/contract/fleet";
import { isQuizWrite, isTopicNaming, KNOWLEDGE_RECORD_UPGRADE_REQUIRED, singleUseObservationBase, singleUseObservationId } from "@cairn/contract/fleet";
import type { RegistrySnapshot } from "@cairn/contract/fleet-revocation";
import { directLoopbackRequest } from "../lane-count-http.ts";
import { gatewayHealthBinding, startOnlyFailure } from "@cairn/connector";
import { isReviewHistoryControl, isReviewHistoryPart, ReviewHistorySender } from "@cairn/contract/fleet";
import { isProviderUsageFrame, parseProviderUsageEnvelope, PROVIDER_USAGE_FRAME,
  type ProviderUsageEcho, type ProviderUsageEnvelope } from "@cairn/contract/fleet";
import type { ProviderUsageReadings } from "./provider-usage.ts";
import { ReviewHistoryRouter, type ReviewHistoryControlLeg } from "./review-history.ts";
import type { ManagedRoutes, HostIdentity } from "@cairn/contract/fleet";
import { MODEL_BALANCER_IDS, type ModelBalancerId, type GatewayHealth, type LaneCredentials, type ReviewCredentials, type MachineLoadSample } from "@cairn/contract/fleet";
import { buildHostIdentity } from "./lan-hints.ts";
import { LaneCalibrationReadings, type LaneCalibrationReading } from "./lane-calibration.ts";
import { disconnectedReviewCapacity, reviewCapacityClock, ReviewCapacityReadings, visibleReviewCalibration, type ReviewCapacityClock, type ReviewCapacityReading } from "./review-capacity.ts";
import { FleetAgentProfiles, type AgentProfileAuthorizationStore, type ApprovedAgentProfileReader } from "./agent-profile.ts";
import { spawnRelayReplyForLegacyPeer, type ConnectorAgentSpawnFrame, type SpawnRelayReply } from "@cairn/contract/fleet";
import type { SelfRevokePowerShellReport, SelfRevokeRequest, SelfRevokeStep } from "./self-revoke.ts";
import type { ConnectorRevokeSelfRequestFrame } from "@cairn/contract/fleet";
import type { CorpusHelperReading, CorpusToolsReport, MachineSlashCommands } from "@cairn/contract";
import { createServer, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  CONNECTOR_UPLINK_PATH,
  MAX_CLIENT_FRAME_BYTES,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  wantsTypedCorpusRead,
  agentKindReportForPeer,
  agentKindForPeer,
  type AgentCliPresence,
  type GeminiRouteModels,
  type LaunchEnvironment,
  type LaunchModels,
  type CodexModelEfforts,
  type LaunchRoutes,
  type SupportedAgentKind,
} from "@cairn/contract";
import {
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
  DEFAULT_UPLINK_INITIAL_TRANSIT_ALLOWANCE_MS,
  DEFAULT_UPLINK_LATE_REPLY_GRACE_MS,
  DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS,
  DEFAULT_UPLINK_MINIMUM_ACTION_BUDGET_MS,
  DEFAULT_UPLINK_MAX_PENDING_ACTIONS,
} from "@cairn/contract/config";
import {
  PaneFrameRing,
  type PaneFrame,
  type PaneFrameListener,
  type PaneFrameSource,
  type PaneSourceFailureKind,
  type PaneSourceFailureListener,
} from "../attach/index.ts";
import type {
  PaneSourceOpenResult,
  PaneSourceProvider,
  PaneSourceTarget,
} from "../attach/pane-sources.ts";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
} from "../feed/types.ts";
import type { FeedConsumer } from "../feed/consumer.ts";
import type { MachineReport } from "../machine-reports.ts";
import { isUnmanagedRelayStart } from "../spawn-relay.ts";
import {
  CONNECTOR_CLOSE_REVOKED_CODE,
  CONNECTOR_CLOSE_REVOKED_REASON,
  CONNECTOR_PROTOCOL_VERSION,
  CONNECTOR_PROTOCOL_VERSION_MIN,
  supportsHarnessEnd,
  FLEET_REFUSAL_HEADER,
  SELF_REVOKE_DEADLINE_MS,
  SELF_REVOKE_RECEIPT_HEADER,
  SELF_REVOKE_REQUEST_HEADER,
  type SelfRevokeReceipt,
  FLEET_REFUSAL_REVOKED,
  FLEET_REFUSAL_DENIED,
  FLEET_REFUSAL_UNAVAILABLE,
  LANE_PROFILE_SUBPROTOCOL,
  LANE_UPLINK_PATH,
  MAX_PROFILE_FRAME_BYTES,
  JOIN_UPLINK_PATH,
  JOIN_DETAILS_PATH,
  ROLE_FAULT_PATH,
  readRoleFaultTarget,
  type RoleFaultReply,
  type RoleFaultReport,
  MEMBER_QUALIFICATION_PATH,
  MEMBER_QUALIFICATION_REPLY,
  readMemberQualificationTarget,
  type MemberQualification,
  type MemberLaunchExpectation,
  type MemberLaunchReadiness,
  type MemberLaunchVersions,
  joinDetailsBody,
  type HostJoinDestination,
  RELEASE_BUILD_NOT_REPORTED,
  RELEASE_BUILD_UNKNOWN,
  boundCloseReason,
  decodeMachineSubprotocol,
  decodeSocketText,
  parseConnectorFrame,
  readConnectorHelloVersion,
  versionMismatchCloseReason,
  type ConnectorHelloVersion,
  parseRawFeedEvent,
  rawFeedEventForPeer,
  serializeFrame,
  type ConnectorActionRequestFrame,
  type ConnectorCorpusReadFrame,
  type AgentProfileHarness,
  type AgentProfileReceipt,
  type AgentProfileRequestFrame,
  type AgentProfileResult,
  type ConnectorCorpusWriteFrame,
  type ConnectorHelloAckFrame,
  type EndedMove,
  type RoleNumber,
  type RoleReport,
  type ConnectorHelloFrame,
  type ConnectorToSidecarFrame,
  type CorpusReadResult,
  type CorpusRelayErrorCode,
  type CorpusRelayResult,
  type SidecarToConnectorFrame,
  type UplinkActionName,
  type UplinkGeometry,
  type FleetDefaults,
  type FleetSettings,
  type HarnessReport,
  type HelloBypass,
  type GatewayKeyReport,
  type HostReviewOperation,
} from "@cairn/contract/fleet";
import { machineSecretHash, type MachineAdmission, type MachineCredentialVerifier } from "./registry.ts";
import { JoinServer, type JoinTokenBucket } from "./join-server.ts";
import { PendingJoinStore, type PendingJoinSource, type JoinClock } from "./pending-joins.ts";
import {
  UplinkActionDispatcher,
  type ActionSendRefusal,
  type UplinkActionLeg,
  type UplinkActionTransportResult,
} from "./action-dispatcher.ts";
import { REVIEW_ROUND_CHECKPOINT_VERSION, REVIEW_ROUND_RECEIPT_LOOKUP_VERSION, parseReviewRoundCheckpointRequest, type ReviewRoundCheckpointRequest, type ReviewRoundCheckpointResult } from "@cairn/contract";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { APP_AGENT_ACTIONS, type AppAgentRequest, type AppAgentEvent, type AppAgentCorpus } from "@cairn/contract/fleet";
import { MOVE_ANSWER_WITHIN_MILLISECONDS, MOVE_PIPE_KEY_HEADER, MOVE_PIPE_MESSAGE_BYTES, MOVE_PIPE_PATH, MOVE_RECORD_PATH, type MoveQuestionMessage } from "@cairn/contract/host-move";
import type { JoinMovePipe, MovePipe } from "../move-pipe.ts";
import { MOVE_PROGRAM_REPORT_PARAMETER } from "@cairn/contract/program-run";
import { MachineAuthorityRegistry, type AuthorityCaller } from "./machine-authority.ts";
import { launchStatusChanged } from "./launch-status.ts";
import type { HarnessReading } from "../harness-status.ts";
import type { CorpusPublicationObserver } from "../corpus-publication/store.ts";
import { sectionNotFound, type CorpusReadHost, type CorpusReadRouter, type CorpusSectionReadRequest, type CorpusSectionReadScope } from "../corpus-read/index.ts";

export { CONNECTOR_UPLINK_PATH } from "@cairn/contract";

export type MoveRecordTurn = Readonly<{ message: MoveQuestionMessage; awaitsReply?: true; take(answer: string, stillAdmitted?: () => boolean): Promise<unknown> }>;
/** Undefined for a machine that takes no part in an open move. */
export type MoveRecordRoute = (nodeId: string, program?: boolean) => Promise<MoveRecordTurn | undefined>;

const CLOSE_PROTOCOL_VIOLATION = 1002;
const CLOSE_NORMAL = 1000;
// Content-Length: 0 lets a proxy in front of the sidecar know the empty body is complete.
const FORBIDDEN_UPGRADE_RESPONSE =
  `HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_DENIED}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
const BAD_REQUEST_UPGRADE_RESPONSE =
  `HTTP/1.1 400 Bad Request\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_DENIED}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
const REVOKED_UPGRADE_RESPONSE = revokedUpgradeResponse();
const UNAVAILABLE_UPGRADE_RESPONSE =
  `HTTP/1.1 503 Service Unavailable\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_UNAVAILABLE}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;

function checkpointRefusalCause(settlement: { outcome: string; cause: string; reason?: unknown }): string {
  if (settlement.outcome !== "refused") return settlement.cause;
  const { reason } = settlement;
  if (typeof reason === "string") return reason;
  return typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string"
    ? reason.code : settlement.cause;
}

function revokedUpgradeResponse(receipt?: SelfRevokeReceipt): string {
  const receiptHeaders = receipt === undefined ? ""
    : `${SELF_REVOKE_RECEIPT_HEADER}: ${encodeURIComponent(serializeFrame(receipt))}\r\nCache-Control: no-store\r\n`;
  return `HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_REVOKED}\r\n${receiptHeaders}Content-Length: 0\r\nConnection: close\r\n\r\n`;
}

/** How long a refused socket may wait for its peer to close before it is destroyed. */
const REFUSED_UPGRADE_DEADLINE_MS = 2_000;

/**
 * Long enough that an ordinary close handshake completes on a loaded machine, short enough that a
 * stranded leg costs a shutdown seconds rather than forever.
 */
const DEFAULT_CLOSE_DEADLINE_MS = 2_000;

/** What a connector leg carries: the machine's feed or one session, never both. */
type LegRole = "unassigned" | "control" | "session";

export type UplinkDiagnostic = (message: string, error?: unknown) => void;

export type ConnectorUplinkServerOptions = Readonly<{
  updateHeld?: (() => boolean) | undefined;
  bindHost: string;
  port: number;
  verifier: MachineCredentialVerifier;
  signInPair?: Readonly<{
    pair: readonly [string, string];
    readCommittedRegistry: () => RegistrySnapshot | undefined;
  }>;
  pendingJoins?: PendingJoinStore;
  joinClock?: JoinClock;
  joinBucket?: Pick<JoinTokenBucket, "take">;
  /** The destination served at JOIN_DETAILS_PATH; absent serves nothing there. */
  joinDestination?: HostJoinDestination | undefined;
  hostNumber?: number | undefined;
  /** Hears that a machine stopped in a role. Undefined while it can't be judged yet. */
  onRoleFault?: ((nodeId: string, report: RoleFaultReport) => RoleFaultReply | undefined) | undefined;
  /** Serves a machine of an open move at MOVE_RECORD_PATH. Absent refuses that path. */
  moveRecord?: MoveRecordRoute | undefined;
  moveQuestionPending?: (nodeId: string) => Promise<boolean>;
  moveRecordOnly?: true;
  /** Joins the two machines of an open move at MOVE_PIPE_PATH. Absent refuses that path. */
  movePipe?: MovePipe | undefined;
  helloTimeoutMs: number;
  reviewCapacityClock?: ReviewCapacityClock;
  providerUsage?: ProviderUsageReadings;
  onDiagnostic?: UplinkDiagnostic;
  /** How long `close` waits for the transport before terminating what is left of it. */
  closeDeadlineMs?: number;
  /**
   * The connector's own keepalive pair. The idle deadline derives from them rather than being
   * configured on its own, so the two ends of the leg cannot drift apart.
   */
  keepaliveIntervalMs?: number;
  keepaliveTimeoutMs?: number;
  initialTransitAllowanceMs?: number;
  maximumTransitAllowanceMs?: number;
  minimumActionBudgetMs?: number;
  lateReplyGraceMs?: number;
  maxPendingActions?: number;
  maxObservationActions?: number;
  /** The fence this server enforces. Absent leaves every uplink action unauthorized. */
  authority?: MachineAuthorityRegistry;
  /** Opaque identity minted once by the composed sidecar process. */
  incarnation?: string;
  onFeedGenerationChange?: (nodeId: string, generation: number | undefined) => void;
  /** Called whenever a machine's harness report or control leg changes; drift is derived from both. */
  onHarnessInputChange?: () => void;
  transportFactory?: UplinkTransportFactory;
  /** This plane's release build, named beside the connector's when their versions differ. */
  build?: string | undefined;
  /**
   * The sidecar's own node, whose feed status comes from its daemon rather than this uplink, so a
   * refused dial from its connector is logged but never recorded against that feed.
   */
  localNodeId?: string | undefined;
  /** Hears the canonical node's publication samples and the legs they belong to (CAI-2069). */
  corpusPublication?: CorpusPublicationObserver;
  fleetDefaultsFor?: (nodeId: string) => FleetDefaults | undefined;
  /** Hears each accepted hello's gateway key state; undefined for a machine with no gateway. */
  onGatewayKeyState?: (nodeId: string, report: GatewayKeyReport | undefined) => void;
  /** Hears the gateway key state each heartbeat carries. */
  onGatewayKeyReport?: (nodeId: string, report: GatewayKeyReport) => void;
  /** Relayed corpus writes one leg may have open; another is refused before anything is sent. */
  maxCorpusRelaysPerLeg?: number;
  /** The TeamClaude public CA a machine reported on its hello; only the gateway machine's is kept. */
  onGatewayCa?: (nodeId: string, bundle: string) => void;
  /** Hears what a machine knows about who holds each role, from its hello and its heartbeats. */
  onRoleReports?: (nodeId: string, reports: readonly RoleReport[]) => void;
  /** Hears which kinds have Cairn's tool server, from each heartbeat of the current control leg. */
  onCorpusTools?: (nodeId: string, report: CorpusToolsReport) => void;
  saveMachineName?: (nodeId: string, generation: number, name: string, isDefault: boolean) => Promise<void>;
  /** Hears the system and build of each new control leg, and of a refused connector while no control leg is live. Must not throw. */
  saveMachineReport?: (nodeId: string, generation: number, report: MachineReport) => void;
  /** The fleet's gateway choice for every hello acknowledgment, read at each one. */
  modelGatewayFor?: () => ConnectorHelloAckFrame["modelGateway"];
  /** Read at every acknowledgement; true only while a gateways move is open. */
  gatewaysMoving?: () => boolean | "move-unknown";
  /** How a move ended that a machine's own record still has running; undefined while it runs. */
  endedMove?: (move: RoleNumber) => EndedMove | undefined;
  /** This host's corpus.canonicalNodeId, named on every hello acknowledgment so members learn it. */
  canonicalCorpusNodeId?: string | undefined;
  /** The host's WAN-confirmed identity, optional LAN cert pins, and filtered LAN hints for hello.ack. */
  hostIdentityFor?: () => HostIdentity | undefined;
  reviewDataHostNodeId?: string | undefined;
  agentProfile?: Readonly<{
    reader: ApprovedAgentProfileReader;
    launchAuthorization?: AgentProfileAuthorizationStore;
    isCurrentCredential(nodeId: string, generation: number): boolean;
  }>;
  /**
   * Serves a lane socket a machine credential opened on the lane path. Absent refuses that path.
   * A lane socket never becomes one of the machine's connector legs (CAI-3275).
   */
  onLane?: (lane: UplinkLane) => void;
}>;

/** A lane socket the uplink authenticated with its machine's credential. */
export type UplinkLane = Readonly<{
  nodeId: string;
  credentialGeneration: number;
  socket: WebSocket;
  /** Aborts when the credential is revoked or the server closes, before the socket's CLOSE is sent. */
  revoked: AbortSignal;
}>;

export type SpawnRelayPort = Readonly<{ relay(nodeId: string, frame: ConnectorAgentSpawnFrame, signal: AbortSignal): Promise<SpawnRelayReply> }>;

/** Runs a member's relayed corpus write the way the host runs a browser's, and settles it. */
export type CorpusRelayPort = Readonly<{
  relay(nodeId: string, frame: ConnectorCorpusWriteFrame): Promise<CorpusRelayResult>;
}>;

const DEFAULT_MAX_CORPUS_RELAYS_PER_LEG = 4;

function relayError(code: CorpusRelayErrorCode, message: string): CorpusRelayResult {
  return { outcome: "error", code, message };
}

function acceptsCorpusWrite(leg: AdmittedLeg, frame: ConnectorCorpusWriteFrame): boolean {
  return frame.payload.kind !== "knowledge-record"
    || leg.knowledgeRecord === true && (!isTopicNaming(frame.payload.statement) || leg.knowledgeNameTopic === true)
      && (!isQuizWrite(frame.payload.statement) || leg.knowledgeQuiz === true);
}

function applyPromptAndPlacementFlags(leg: AdmittedLeg, frame: Extract<ConnectorToSidecarFrame, { type: "connector.hello" }>): void {
  if (frame.boundPrompt === true) leg.boundPrompt = true;
  if (frame.terminals === true) leg.terminals = true;
  if (frame.terminalClose === true) leg.terminalClose = true;
  if (frame.terminalRun === true) leg.terminalRun = true;
  if (frame.managedPlacement === 1) leg.managedPlacement = 1;
}

function spawnReplyForPeer(result: SpawnRelayReply, leg: Pick<AdmittedLeg, "directorRole">): SpawnRelayReply {
  return result.outcome === "placement" && leg.directorRole !== true ? spawnRelayReplyForLegacyPeer(result) : result;
}

type MachineConnection = Readonly<{
  nodeId: string;
  leg: AdmittedLeg;
  send(frame: SidecarToConnectorFrame): void;
}>;

const passwordNeed = ({ updateNeedsPassword }: Readonly<{ updateNeedsPassword?: true }>): Readonly<{ updateNeedsPassword?: true }> =>
  updateNeedsPassword === true ? { updateNeedsPassword } : {};

export const appAgentRefusal = (status: number, code: string) => Object.assign(new Error(code), { status, code });

function actionCapabilitiesOf(frame: ConnectorHelloFrame): UplinkActionName[] {
  const capabilities = (frame.capabilities ?? []).filter((name) =>
    name !== "review-round.checkpoint" && name !== "bulk-move.hold" && name !== "review-round.write" && name !== "corpus.approval.read" && name !== "corpus.approval.save"
    && (name !== "agent.harness.end" || supportsHarnessEnd(frame.protocolVersion)));
  const admitted: UplinkActionName[] = capabilities.filter(name => !APP_AGENT_ACTIONS.some(action => action === name));
  if (frame.appAgent === true) admitted.push(...APP_AGENT_ACTIONS);
  if (frame.agentRename === true) admitted.push("agent.rename");
  if (frame.terminals === true) admitted.push("terminal.open", "terminal.list");
  if (frame.terminalClose === true) admitted.push("terminal.close");
  if (frame.terminalRun === true) admitted.push("terminal.run", "terminal.run.read");
  if (frame.reviewRoundWrite === true) admitted.push("review-round.write");
  if (frame.reviewRoundCheckpoint === REVIEW_ROUND_CHECKPOINT_VERSION) admitted.push("review-round.checkpoint");
  return admitted;
}

function sameActionCapabilitySet(
  firstCapabilities: readonly UplinkActionName[],
  secondCapabilities: readonly UplinkActionName[],
): boolean {
  const firstSet = new Set(firstCapabilities);
  const secondSet = new Set(secondCapabilities);
  if (firstSet.size !== secondSet.size) {
    return false;
  }
  for (const capability of firstSet) {
    if (!secondSet.has(capability)) {
      return false;
    }
  }
  return true;
}

/**
 * One connector leg as the uplink sees it: text in and out, and the two ends it can lose. The
 * protocol half is written against this rather than against a ws socket, so the same code runs over
 * a network transport and over an in-memory one.
 */
export type UplinkLegSocket = Readonly<{
  privateTransport?: true;
  /** Whether the transport would take a frame now. ws returns silently on CLOSING and CLOSED. */
  isOpen(): boolean;
  send(text: string): void;
  sendWithReceipt?(text: string): Promise<boolean>;
  bufferedBytes?(): number;
  close(code: number, reason: string): void;
  /** Aborts the transport, which is the only release left for a socket whose close was refused. */
  terminate(): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: (code?: number) => void): void;
  onError(listener: (error: Error) => void): void;
}>;

/**
 * One leg's record: its role, whether it is still live, and the single observation it carries. The
 * bridge binds to this record, so "which leg carries this observation" has exactly one answer.
 */
type GatewayRouteEvidence = { reachable: boolean; observedAt: number };
type GatewayChoice = Extract<ConnectorHelloAckFrame["modelGateway"], { mode: "gateway" }>;

type AdmittedLeg = {
  resetAccountIds?: true;
  museCatalogWithdrawn?: true;
  knowledgeRecord: boolean;
  knowledgeRead: boolean;
  knowledgeTopicList: boolean;
  corpusSectionRead: boolean;
  knowledgeNameTopic: boolean;
  knowledgeQuiz: boolean;
  googleSignIn?: boolean;
  museUsage?: true;
  directWriteReceipts?: true;
  reviewRoundReceiptLookup?: true;
  readonly id: string;
  readonly nodeId: string;
  /** The generation of the credential this leg presented, which is what a revocation fences on. */
  readonly credentialGeneration: number;
  readonly socket: UplinkLegSocket;
  reviewHistory?: ReviewHistoryControlLeg;
  judgeHistory?: "request" | "serve" | undefined;
  judgeHistoryAcknowledged?: true;
  role: LegRole;
  helloAccepted: boolean;
  lastModelGateway?: ConnectorHelloAckFrame["modelGateway"];
  protocolVersion: number;
  /** From the accepted hello. */
  report?: MachineReport;
  /** From the hello; passed on once the machine's report is saved. */
  roles?: readonly RoleReport[] | undefined;
  gatewaysMovingHeard?: boolean;
  geminiKind?: true | undefined;
  directorRole?: true | undefined;
  startLaunchProof?: true | undefined;
  capabilities: readonly UplinkActionName[];
  /** Present when this connector qualifies its roster parents with the node they run on. */
  grouping: "qualified" | undefined;
  /** True when this connector's hello offered to write images attached to a prompt. */
  promptAttachments: boolean;
  guardedStop: boolean;
  clearLine: boolean;
  strictInputLine: boolean;
  requireIdleComposer: boolean;
  museRead: boolean;
  museSwitch: boolean;
  sessionCommands: boolean;
  /** True when this connector's hello said it stamps Claude agents with their session status. */
  claudeSessionStatus: boolean;
  capturesProcessesOnClose: boolean;
  conditionalPaneClose?: true | undefined;
  closeCaptureMaxBudgetMs?: number;
  /** Undefined when the hello said nothing, which means the connector cannot start bypass. */
  bypass: HelloBypass | undefined;
  /** True when the hello offered resume; a connector without it would start a new conversation. */
  resume: boolean;
  launchModels: LaunchModels | undefined;
  geminiRouteModels?: GeminiRouteModels | undefined;
  codexModelEfforts?: CodexModelEfforts | undefined;
  agentCliPresence: AgentCliPresence | undefined;
  /** From the hello, then refreshed by every heartbeat that carries a readable value. */
  launchRoutes: LaunchRoutes | undefined;
  managedRoutes?: ManagedRoutes | undefined;
  managedRouteCheck?: 1;
  boundPrompt?: true;
  terminals?: true;
  terminalClose?: true;
  terminalRun?: true;
  managedPlacement?: 1;
  bulkMoveHold?: string | null;
  launchEnvironment: LaunchEnvironment | undefined;
  fleetSettings: FleetSettings | undefined;
  /** From the hello, then refreshed by every heartbeat that carries one. */
  harness: HarnessReport | undefined;
  memberLaunch?: {
    id: string;
    promotedFence?: number | undefined;
    versions?: MemberLaunchVersions | undefined;
  };
  machineLoad?: Readonly<{ sample: MachineLoadSample; sessionId: string; receivedAt: number }>;
  laneCalibration?: LaneCalibrationReadings;
  laneCalibrationNegotiated?: boolean;
  reviewCapacity?: ReviewCapacityReadings;
  reviewCapacityNegotiated?: boolean;
  slashCommands: MachineSlashCommands | undefined;
  bridge: ObservationBridge | undefined;
  /** Request IDs of this leg's relayed corpus writes that have not settled. */
  corpusRelays: Set<string>;
  corpusHelper?: CorpusHelperReading | undefined;
  reviewCredentials?: { readings: ReviewCredentials; receivedAt: number } | undefined;
  laneCredentials?: { readings: LaneCredentials; receivedAt: number } | undefined;
  gatewayHealthBinding?: string | undefined;
  geminiGatewayAcknowledged?: boolean;
  gatewayHealthSupported?: boolean;
  gatewayHealth?: ({ binding: string } & Partial<Record<ModelBalancerId, GatewayRouteEvidence>>) | "unsupported" | "waiting";
  /** Pending IDs alone bound memory usage without exhausting a long-lived leg. */
  spawnRelays: Map<string, AbortController>;
  closed: boolean;
  /** Armed once the leg is admitted and reset by every frame, so silence has a bound (CAI-1873). */
  idleTimer: ReturnType<typeof setTimeout> | undefined;
};

type RevokeReceiptLookup =
  | Readonly<{ receipt: SelfRevokeReceipt }>
  | Readonly<{ check: "secret" | "request-id" | "expired" | "unavailable" }>;

type UplinkTransportOptions = Readonly<{
  updateHeld?: (() => boolean) | undefined;
  bindHost: string;
  port: number;
  verifier: MachineCredentialVerifier;
  pendingJoins: PendingJoinStore;
  joinBucket?: Pick<JoinTokenBucket, "take">;
  joinDestination?: HostJoinDestination | undefined;
  hostNumber?: number | undefined;
  onRoleFault?: ConnectorUplinkServerOptions["onRoleFault"];
  moveRecord?: MoveRecordRoute | undefined;
  moveRecordOnly?: true;
  movePipe?: MovePipe | undefined;
  /** Called with a socket that the pipe takes. */
  admitMovePipe: (nodeId: string, credentialGeneration: number, socket: WebSocket, join: (socket: WebSocket, revoked: AbortSignal) => void) => void;
  onDiagnostic: UplinkDiagnostic;
  revokeReceipt: (secret: string, request: string | string[]) => RevokeReceiptLookup;
  qualifyMember?: (nodeId: string, credentialGeneration: number, launch: MemberLaunchExpectation | null) => MemberQualification | undefined;
  /** Called once a dial has presented a credential the registry resolves to a machine. */
  admit: (nodeId: string, credentialGeneration: number, leg: UplinkLegSocket) => void;
  /** Called for an authenticated dial on the lane path; absent refuses that path. */
  admitLane?: (nodeId: string, credentialGeneration: number, socket: WebSocket) => void;
}>;

export type UplinkTransport = Readonly<{
  address(): Readonly<{ host: string; port: number }>;
  /** Refuses every later dial, so a shutdown cannot be outrun by a new leg. */
  stopAdmitting(): Promise<void>;
  /** Resolves once every leg this transport admitted has gone. */
  whenQuiet(): Promise<void>;
  /** The backstop for whatever `whenQuiet` is still waiting on. */
  terminate(): void;
}>;

export type UplinkTransportFactory = (options: UplinkTransportOptions) => Promise<UplinkTransport>;

/**
 * One machine's feed leg. The node id comes from the credential the dial presented, so a payload
 * can never claim to speak for another machine.
 */
class MachineFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  private readonly onDiagnostic: UplinkDiagnostic;
  private readonly onFeedGenerationChange: NonNullable<ConnectorUplinkServerOptions["onFeedGenerationChange"]>;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;
  private generation = 0;
  private opened = false;
  private inventorySessionId: string | undefined;
  private inventorySequence = 0;
  private followsFeedAvailable = false;

  public constructor(
    nodeId: string,
    onDiagnostic: UplinkDiagnostic,
    onFeedGenerationChange: NonNullable<ConnectorUplinkServerOptions["onFeedGenerationChange"]>,
  ) {
    this.nodeId = nodeId;
    this.onDiagnostic = onDiagnostic;
    this.onFeedGenerationChange = onFeedGenerationChange;
  }

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    if (this.opened) {
      this.announce(() => lifecycle.open(this.generation), "open");
      const sessionId = this.inventorySessionId;
      if (sessionId !== undefined) lifecycle.inventorySession?.(sessionId);
    }
    return () => {
      this.listener = undefined;
      this.lifecycle = undefined;
    };
  }

  public currentGeneration(): number | undefined {
    return this.opened ? this.generation : undefined;
  }

  public controlAdmitted(sessionId: string): void {
    this.inventorySessionId = sessionId;
    this.inventorySequence = 0;
    this.followsFeedAvailable = false;
    if (this.opened) this.lifecycle?.inventorySession?.(sessionId);
  }

  public feedAvailable(): void {
    this.connected();
    this.followsFeedAvailable = true;
  }

  /**
   * Idempotent by design: the connector repeats feed-available on every daemon feed open, and a
   * machine that is already available has not reconnected, so its generation must not advance.
   */
  public connected(): void {
    if (this.opened) {
      return;
    }
    this.generation += 1;
    this.opened = true;
    this.announce(
      () => this.onFeedGenerationChange(this.nodeId, this.generation),
      "generation change",
    );
    this.announce(() => this.lifecycle?.open(this.generation), "open");
    const sessionId = this.inventorySessionId;
    if (sessionId !== undefined) this.lifecycle?.inventorySession?.(sessionId);
  }

  public disconnected(reason: string, loss?: "control"): void {
    if (!this.opened) {
      this.announce(() => this.lifecycle?.closed(reason, loss), "closed");
      return;
    }
    this.opened = false;
    this.followsFeedAvailable = false;
    this.announce(
      () => this.onFeedGenerationChange(this.nodeId, undefined),
      "generation change",
    );
    // Isolated because this runs inside a leg's teardown: a subscriber that throws here would
    // otherwise strand the sockets the teardown has not reached yet.
    this.announce(() => this.lifecycle?.closed(reason, loss), "closed");
  }

  private announce(notify: () => void, transition: string): void {
    try {
      notify();
    } catch (error: unknown) {
      this.onDiagnostic(`machine ${this.nodeId} feed subscriber threw on ${transition}`, error);
    }
  }

  public deliver(rawEvent: unknown, geminiKind: boolean, directorRole: boolean): void {
    const followsFeedAvailable = this.followsFeedAvailable;
    this.followsFeedAvailable = false;
    const listener = this.listener;
    if (listener === undefined) {
      return;
    }
    const event = rawFeedEventForPeer(parseRawFeedEvent(rawEvent), geminiKind, directorRole);
    const sessionId = this.inventorySessionId;
    // Older connectors announce feed availability immediately before each daemon list.
    if (this.opened && sessionId !== undefined && event.event === "agent.list" && (event.fresh ?? followsFeedAvailable)) {
      this.inventorySequence += 1;
      listener(event, { sessionId, sequence: this.inventorySequence });
    } else listener(event, null);
  }
}

export class ObservationUnavailableError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ObservationUnavailableError";
  }
}

/**
 * The sidecar half of one session's terminal leg, holding the port's contract only: frames out
 * through `subscribe`, a fresh full frame in a greater epoch through `readSnapshot`.
 */
class ObservationBridge implements PaneFrameSource {
  /** The map key; every open sends a single-use id minted from it, so late legs stay distinguishable. */
  public readonly baseObservationId = randomUUID();
  public readonly nodeId: string;
  private readonly target: PaneSourceTarget;
  private readonly resolveConnection: () => MachineConnection | undefined;
  private readonly onReopen: () => void;
  private openGeneration = 0;
  private highestObservationEpoch = 0;
  private snapshotMinimumEpoch = 0;
  private readonly listeners = new Set<PaneFrameListener>();
  private readonly failureListeners = new Set<PaneSourceFailureListener>();
  private readonly connectionWaiters = new Set<() => void>();
  private binding: AdmittedLeg | undefined;
  private opened = false;
  /** A terminal's last size. It takes no size on attach, so only this can open it again at that size. */
  private terminalSize: UplinkGeometry | undefined;
  private baselineResolve: ((frame: PaneFrame) => void) | undefined;
  private baselineReject: ((error: Error) => void) | undefined;

  public constructor(
    target: PaneSourceTarget,
    resolveConnection: () => MachineConnection | undefined,
    onReopen: () => void,
  ) {
    this.target = target;
    this.nodeId = target.nodeId;
    this.resolveConnection = resolveConnection;
    this.onReopen = onReopen;
  }

  public get observationId(): string {
    return singleUseObservationId(this.baseObservationId, this.openGeneration);
  }

  public isOpenObservation(observationId: string): boolean {
    return this.opened && observationId === this.observationId;
  }

  public subscribe(
    listener: PaneFrameListener,
    onFailure?: PaneSourceFailureListener,
  ): () => void {
    this.listeners.add(listener);
    if (onFailure !== undefined) {
      this.failureListeners.add(onFailure);
    }
    return () => {
      this.listeners.delete(listener);
      if (onFailure !== undefined) {
        this.failureListeners.delete(onFailure);
      }
      if (this.listeners.size === 0) {
        this.release();
      }
    };
  }

  public async readSnapshot(geometry?: UplinkGeometry): Promise<PaneFrame> {
    // Deliberately not `await this.connectionAfterReadmit()`: with a live connection nothing is
    // awaited, so the observe frame below still leaves in this tick rather than a microtask later.
    const connection = this.resolveConnection() ?? await this.connectionAfterReadmit();
    const baseline = new Promise<PaneFrame>((resolve, reject) => {
      this.baselineResolve = resolve;
      this.baselineReject = reject;
    });
    this.snapshotMinimumEpoch = this.opened ? this.highestObservationEpoch : 0;
    if (geometry === undefined && this.opened) {
      connection.send({
        type: "connector.observe.refresh",
        observationId: this.observationId,
        reason: "resubscribe",
      });
    } else if (this.opened && geometry !== undefined) {
      this.resize(geometry);
    } else {
      // A fresh id per open: a connector numbers each id's epochs from one, so the ring forgets
      // the old floor, and a late bind, close or failure for the old id cannot reach this one.
      this.openGeneration += 1;
      if (this.openGeneration > 1) this.onReopen();
      this.highestObservationEpoch = 0;
      this.opened = true;
      const size = geometry ?? this.terminalSize;
      connection.send({
        type: "connector.observe.open",
        observationId: this.observationId,
        sessionId: this.target.sessionId,
        paneId: this.target.paneId,
        ...(this.target.expectedTerminalId === undefined ? {} : { expectedTerminalId: this.target.expectedTerminalId }),
        ...(size === undefined ? {} : { geometry: size }),
      });
    }
    return await baseline;
  }

  /**
   * Waits out this machine's reconnect rather than failing immediately. A connector redials on
   * its own within about a second, and the caller's rebaseline timer bounds the wait.
   */
  private async connectionAfterReadmit(): Promise<MachineConnection> {
    await new Promise<void>((resolve) => {
      this.connectionWaiters.add(resolve);
    });
    const readmitted = this.resolveConnection();
    if (readmitted === undefined || this.listeners.size === 0) {
      throw new ObservationUnavailableError(
        `Machine ${this.target.nodeId} has no connector connection for pane ${this.target.paneId}`,
      );
    }
    return readmitted;
  }

  /**
   * Wakes an attach that is waiting out this machine's reconnect. The waiter re-reads the
   * connection afterwards, so this serves both the readmit and the give-up.
   */
  public machineConnectionChanged(): void {
    const waiters = [...this.connectionWaiters];
    this.connectionWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  /**
   * The one leg carrying this observation. A reconnect binds a newer leg, and the older one's close
   * and late frames then arrive against a binding that is no longer theirs.
   */
  public bindTo(leg: AdmittedLeg): void {
    this.binding = leg;
  }

  public isBoundTo(leg: AdmittedLeg): boolean {
    return this.binding === leg;
  }

  /** The binding as recorded, closed leg included, so a stale one is visible rather than hidden. */
  public boundLeg(): AdmittedLeg | undefined {
    return this.binding;
  }

  public unbind(): void {
    this.binding = undefined;
  }

  /** The connector was never sent this open, so nothing may follow it there. */
  public withhold(reason: string): void {
    this.opened = false;
    this.fail("observation-failed", reason);
  }

  public resize(geometry: UplinkGeometry): void {
    if (this.target.expectedTerminalId !== undefined) this.terminalSize = geometry;
    if (!this.opened) return;
    this.resolveConnection()?.send({
      type: "connector.observe.resize",
      observationId: this.observationId,
      geometry,
    });
  }

  public acceptFrame(frame: PaneFrame): void {
    this.highestObservationEpoch = Math.max(this.highestObservationEpoch, frame.observationEpoch);
    // Only a greater epoch answers readSnapshot; an older full frame is the screen it replaces.
    if (frame.full && frame.observationEpoch > this.snapshotMinimumEpoch && this.baselineResolve !== undefined) {
      const resolveBaseline = this.baselineResolve;
      this.settleBaseline();
      resolveBaseline(frame);
    }
    for (const listener of [...this.listeners]) {
      listener(frame);
    }
  }

  public fail(kind: PaneSourceFailureKind, reason: string): void {
    // First, because the connector's leg book keys on this observation id, and an abandoned leg
    // left in it makes the next open supersede a leg nothing was watching (CAI-1893).
    this.releaseOnConnector();
    // Unconditionally, because releaseOnConnector returns early on an already-closed observation
    // and a failed bridge carries no binding. No test covers it: a leg binds before it sends, so
    // the next bind overwrites a stale binding before any frame could be misrouted.
    this.binding = undefined;
    const rejectBaseline = this.baselineReject;
    this.settleBaseline();
    rejectBaseline?.(new ObservationUnavailableError(reason));
    // A streaming attachment has no pending snapshot to reject, so it hears about the failure here.
    // Per listener: one subscriber that throws must not cost the others the same news.
    for (const failureListener of [...this.failureListeners]) {
      try {
        failureListener({ kind, reason });
      } catch {
        continue;
      }
    }
  }

  /**
   * Nobody is watching, so the daemon observation and the session's outbound socket go. The bridge
   * itself survives: `PaneSourceProvider` hands the same source and ring back on the next attach.
   */
  private release(): void {
    // First, because an attach waiting out the reconnect has just lost the listener it was for.
    this.machineConnectionChanged();
    this.releaseOnConnector();
  }

  /** The one place this observation stops existing on the connector, so its leg book stays in step. */
  private releaseOnConnector(): void {
    if (!this.opened) {
      return;
    }
    this.opened = false;
    this.binding = undefined;
    this.resolveConnection()?.send({
      type: "connector.observe.close",
      observationId: this.observationId,
    });
  }

  private settleBaseline(): void {
    this.baselineResolve = undefined;
    this.baselineReject = undefined;
  }
}

type TargetEntry = Readonly<{
  bridge: ObservationBridge;
  ring: PaneFrameRing;
}>;

export class ConnectorUplinkServer implements PaneSourceProvider {
  public readonly pendingJoins: PendingJoinSource;
  private readonly transport: UplinkTransport;
  private readonly helloTimeoutMs: number;
  private readonly legIdleDeadlineMs: number;
  private readonly closeDeadlineMs: number;
  private readonly incarnation: string | undefined;
  private readonly onDiagnostic: UplinkDiagnostic;
  private readonly onFeedGenerationChange: NonNullable<ConnectorUplinkServerOptions["onFeedGenerationChange"]>;
  private readonly onHarnessInputChange: NonNullable<ConnectorUplinkServerOptions["onHarnessInputChange"]>;
  private readonly onGatewayKeyState: ConnectorUplinkServerOptions["onGatewayKeyState"];
  private readonly onGatewayKeyReport: ConnectorUplinkServerOptions["onGatewayKeyReport"];
  private readonly onGatewayCa: ConnectorUplinkServerOptions["onGatewayCa"];
  private readonly onRoleReports: ConnectorUplinkServerOptions["onRoleReports"];
  private readonly onCorpusTools: ConnectorUplinkServerOptions["onCorpusTools"];
  private readonly saveMachineName: ConnectorUplinkServerOptions["saveMachineName"];
  private readonly saveMachineReport: ConnectorUplinkServerOptions["saveMachineReport"];
  private readonly modelGatewayFor: ConnectorUplinkServerOptions["modelGatewayFor"];
  private readonly gatewaysMoving: ConnectorUplinkServerOptions["gatewaysMoving"];
  private readonly endedMove: ConnectorUplinkServerOptions["endedMove"];
  private readonly moveQuestionPending: ConnectorUplinkServerOptions["moveQuestionPending"];
  private readonly updateHeld: (() => boolean) | undefined;
  private readonly reviewHistory: ReviewHistoryRouter;
  private readonly canonicalCorpusNodeId: string | undefined;
  private readonly hostIdentityFor: ConnectorUplinkServerOptions["hostIdentityFor"];
  private readonly feedSources = new Map<string, MachineFeedSource>();
  private readonly loggedDrops = new Map<string, Set<string>>();
  private readonly connections = new Map<string, MachineConnection>();
  private readonly targets = new Map<string, TargetEntry>();
  private readonly targetsByObservationId = new Map<string, TargetEntry>();
  private readonly legs = new Set<AdmittedLeg>();
  private readonly lanes = new Map<UplinkLane, AbortController>();
  private readonly onLane: ConnectorUplinkServerOptions["onLane"];
  public readonly actionDispatcher: UplinkActionDispatcher;
  private authority: MachineAuthorityRegistry | undefined;
  private feedConsumer: FeedConsumer | undefined;
  private spawnRelay: SpawnRelayPort | undefined;
  public useSpawnRelay(port: SpawnRelayPort): void { this.spawnRelay = port; }
  private readLaneAttempts: ((after: number) => LaneAttemptsResult) | undefined;
  public useLaneAttempts(read: (after: number) => LaneAttemptsResult): void { this.readLaneAttempts = read; }
  private githubAccess: ((owner: string, nodeId: string) => Promise<GitHubTokenResult>) | undefined;
  private githubCredentialGeneration: ((nodeId: string) => number | undefined) | undefined;
  public useGitHubAccess(read: (owner: string, nodeId: string) => Promise<GitHubTokenResult>, generation: (nodeId: string) => number | undefined): void {
    this.githubAccess = read;
    this.githubCredentialGeneration = generation;
  }
  private mergedPullRequests: ((repository: string, branches: readonly string[]) => Promise<MergedPullRequestsResult>) | undefined;
  public useMergedPullRequests(read: (repository: string, branches: readonly string[]) => Promise<MergedPullRequestsResult>): void {
    this.mergedPullRequests = read;
  }
  private corpusRelay: CorpusRelayPort | undefined;
  private appAgent?: { event(leg: object, frame: AppAgentEvent): void;
    corpus(leg: object, frame: AppAgentCorpus): Promise<CorpusReadResult>; disconnected(leg: object): void };
  private corpusReads: CorpusReadRouter | undefined;
  private readonly agentProfiles: FleetAgentProfiles | undefined;
  private readonly profileAuthorizationStore: AgentProfileAuthorizationStore | undefined;
  private readonly isCurrentProfileCredential: ((nodeId: string, generation: number) => boolean) | undefined;
  private selfRevoke: ((request: SelfRevokeRequest) => Promise<void>) | undefined;
  private readonly selfRevokeRequests = new WeakMap<AdmittedLeg, Set<string>>();
  private readonly selfRevokePending = new WeakSet<AdmittedLeg>();
  private readonly selfRevokeReceipts = new Map<string, { deadline: number; receipt: SelfRevokeReceipt }>();
  private readonly maxCorpusRelaysPerLeg: number;
  private readonly lastAdmittedGenerations = new Map<string, number>();
  private readonly build: string;
  private readonly localNodeId: string | undefined;
  private readonly corpusPublication: CorpusPublicationObserver | undefined;
  private readonly fleetDefaultsFor: ((nodeId: string) => FleetDefaults | undefined) | undefined;
  private readonly lastFleetSettings = new Map<string, FleetSettings>();
  private readonly lastHarness = new Map<string, HarnessReading>();
  private readonly reviewCapacityClock: ReturnType<typeof reviewCapacityClock>;
  private readonly signInPair: ConnectorUplinkServerOptions["signInPair"];
  private readonly providerUsage: ProviderUsageReadings | undefined;
  private readonly disconnectedReviewCalibrations = new Map<string, NonNullable<ReviewCapacityReading["lastCalibration"]>>();
  /** The mismatch last logged per machine, so a connector redialling on backoff logs once. */
  private readonly loggedVersionMismatches = new Map<string, string>();
  private closing = false;
  private closeRun: Promise<void> | undefined;

  private constructor(transport: UplinkTransport, options: ConnectorUplinkServerOptions & { pendingJoins: PendingJoinStore }) {
    this.pendingJoins = options.pendingJoins;
    this.transport = transport;
    this.helloTimeoutMs = options.helloTimeoutMs;
    this.providerUsage = options.providerUsage;
    this.signInPair = options.signInPair;
    this.reviewCapacityClock = reviewCapacityClock(options.reviewCapacityClock ?? (() => ({ wallMs: Date.now(), monotonicMs: performance.now() })));
    // Two intervals plus one timeout: the connector has to miss two whole beats and their grace
    // before this fires, so an ordinary late frame cannot cost a leg.
    this.legIdleDeadlineMs = 2 * (options.keepaliveIntervalMs
      ?? DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS)
      + (options.keepaliveTimeoutMs ?? DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS);
    this.closeDeadlineMs = options.closeDeadlineMs ?? DEFAULT_CLOSE_DEADLINE_MS;
    this.incarnation = options.incarnation;
    this.build = options.build ?? RELEASE_BUILD_UNKNOWN;
    this.localNodeId = options.localNodeId;
    this.onDiagnostic = guardDiagnostic(options.onDiagnostic ?? (() => undefined));
    this.onFeedGenerationChange = options.onFeedGenerationChange ?? (() => undefined);
    this.onHarnessInputChange = options.onHarnessInputChange ?? (() => undefined);
    this.onGatewayKeyState = options.onGatewayKeyState;
    this.onGatewayKeyReport = options.onGatewayKeyReport;
    this.onGatewayCa = options.onGatewayCa;
    this.onRoleReports = options.onRoleReports;
    this.onCorpusTools = options.onCorpusTools;
    this.saveMachineName = options.saveMachineName;
    this.saveMachineReport = options.saveMachineReport;
    this.modelGatewayFor = () => options.updateHeld?.() ? undefined : options.modelGatewayFor?.();
    this.gatewaysMoving = () => options.updateHeld?.() ? false : options.gatewaysMoving?.() ?? false;
    this.endedMove = options.endedMove;
    this.moveQuestionPending = options.moveQuestionPending;
    this.canonicalCorpusNodeId = options.canonicalCorpusNodeId;
    this.hostIdentityFor = () => {
      if (options.updateHeld?.()) return undefined;
      if (options.hostIdentityFor !== undefined) return options.hostIdentityFor();
      return options.localNodeId !== undefined && options.hostNumber !== undefined
        ? buildHostIdentity({ hostNodeId: options.localNodeId, hostNumber: options.hostNumber })
        : undefined;
    };
    this.updateHeld = options.updateHeld;
    this.reviewHistory = new ReviewHistoryRouter(options.reviewDataHostNodeId, (nodeId) => {
      const leg = this.connections.get(nodeId)?.leg;
      return leg === undefined ? undefined : this.reviewLeg(leg);
    }, options.updateHeld);
    this.isCurrentProfileCredential = options.agentProfile?.isCurrentCredential;
    this.profileAuthorizationStore = options.agentProfile?.launchAuthorization;
    this.agentProfiles = options.agentProfile === undefined ? undefined : new FleetAgentProfiles(options.agentProfile.reader);
    this.onLane = options.onLane;
    this.actionDispatcher = new UplinkActionDispatcher({
      resolveControlLeg: (nodeId) => this.connections.get(nodeId)?.leg,
      trySend: (leg, frame, beforeSend) => sendActionOnLeg(leg as AdmittedLeg, frame, beforeSend),
      initialTransitAllowanceMs:
        options.initialTransitAllowanceMs ?? DEFAULT_UPLINK_INITIAL_TRANSIT_ALLOWANCE_MS,
      maximumTransitAllowanceMs:
        options.maximumTransitAllowanceMs ?? DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS,
      minimumActionBudgetMs:
        options.minimumActionBudgetMs ?? DEFAULT_UPLINK_MINIMUM_ACTION_BUDGET_MS,
      lateReplyGraceMs: options.lateReplyGraceMs ?? DEFAULT_UPLINK_LATE_REPLY_GRACE_MS,
      maxPendingActions: options.maxPendingActions ?? DEFAULT_UPLINK_MAX_PENDING_ACTIONS,
      onUnresolvedLimit: (nodeId, limit) => this.authority?.flushUnresolvedMutations(nodeId, limit),
      ...(options.maxObservationActions === undefined ? {} : { maxObservationActions: options.maxObservationActions }),
      onDiagnostic: this.onDiagnostic,
    });
    this.authority = options.authority;
    this.corpusPublication = options.corpusPublication;
    this.fleetDefaultsFor = options.fleetDefaultsFor;
    this.maxCorpusRelaysPerLeg = options.maxCorpusRelaysPerLeg ?? DEFAULT_MAX_CORPUS_RELAYS_PER_LEG;
  }

  /**
   * Installed after construction because the authority registry needs a sender that reaches this
   * server's legs, and the server needs the registry: one of the two has to be wired second.
   */
  public useAuthority(authority: MachineAuthorityRegistry): void {
    this.authority = authority;
  }

  /** Installed after construction because the consumer obtains stable sources from this server. */
  public useFeedConsumer(consumer: FeedConsumer): void {
    this.feedConsumer = consumer;
  }

  /** Installed after construction because the corpus write handler reads this server's legs. */
  public useCorpusRelay(port: CorpusRelayPort): void {
    this.corpusRelay = port;
  }

  /** Installed after construction, like the write relay; absent answers every read not-canonical-host. */
  public useCorpusReadRouter(router: CorpusReadRouter): void {
    this.corpusReads = router;
  }

  public useAppAgentRelay(relay: NonNullable<ConnectorUplinkServer["appAgent"]>) { this.appAgent = relay; }
  public appAgentRoute(nodeId: string, action: AppAgentRequest["action"], budgetMs: number) {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg === undefined || leg.closed) throw appAgentRefusal(503, "worker_node_offline");
    if (!leg.capabilities.includes(action)) throw appAgentRefusal(503, "connector_upgrade_required");
    return { leg, send: async (request: AppAgentRequest, onSent?: () => void) => {
      const outcome = this.authority?.dispatch(nodeId, {
        sessionKey: { nodeId, sessionId: request.payload.conversationId }, ownerId: "app-surface", epoch: 0,
      }, request.action, request.payload, { deadline: Deadline.after(budgetMs, monotonicNowMs), mutation: true, expectedLeg: leg,
        ...(onSent === undefined ? {} : { onSent }) });
      const reply = outcome?.kind === "dispatched" ? (await outcome.settled).settlement : undefined;
      if (reply?.outcome === "ok") return reply.result;
      if (leg.closed || this.connections.get(nodeId)?.leg !== leg) throw appAgentRefusal(503, "worker_node_offline");
      throw appAgentRefusal(503, "claude_route_unavailable");
    } };
  }

  public readCorpusSection(callerId: string, savedSection: CorpusSectionReadScope | undefined, request: CorpusSectionReadRequest): Promise<CorpusReadResult> {
    return this.corpusReads?.relaySection(callerId, savedSection, request, (nodeId) => this.corpusServeHost(nodeId))
      ?? Promise.resolve(sectionNotFound);
  }

  /** The host's own read of the review store on the data host. */
  public readReviewHistory(hostNodeId: string, operation: HostReviewOperation, signal?: AbortSignal): Promise<HostReviewResult> {
    return this.reviewHistory.readForHost(hostNodeId, operation, signal);
  }

  public reviewCredentialsFor(nodeId: string, generation: number | undefined): AdmittedLeg["reviewCredentials"] {
    const leg = this.connections.get(nodeId)?.leg;
    return leg?.credentialGeneration === generation ? leg?.reviewCredentials : undefined;
  }

  public laneCredentialsFor(nodeId: string, generation: number | undefined): AdmittedLeg["laneCredentials"] {
    const leg = this.connections.get(nodeId)?.leg;
    const evidence = leg?.laneCredentials;
    return leg?.credentialGeneration === generation && evidence?.readings.gatewayBinding === leg?.gatewayHealthBinding
      ? evidence : undefined;
  }

  public gatewayHealthFor(nodeId: string, credentialGeneration: number | undefined, gateway: GatewayChoice):
    AdmittedLeg["gatewayHealth"] | "waiting" {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg === undefined || leg.credentialGeneration !== credentialGeneration) return undefined;
    const binding = gatewayHealthBinding(gateway);
    const sample = leg.gatewayHealth;
    return typeof sample === "string" ? sample : sample !== undefined && sample.binding === binding ? sample : "waiting";
  }

  public corpusHelperFor(nodeId: string): CorpusHelperReading | undefined {
    return nodeId === this.canonicalCorpusNodeId ? this.connections.get(nodeId)?.leg.corpusHelper : undefined;
  }

  public get feedOutageDeadlineMs(): number {
    return this.legIdleDeadlineMs;
  }

  public corpusHostFor(nodeId: string, browserDisplay = false): Readonly<{ nodeId: string; state: "host-unreachable" }> | null | undefined {
    const host = this.canonicalCorpusNodeId;
    if (host === undefined || host === nodeId) return undefined;
    const displayReachability = browserDisplay ? this.feedConsumer?.displayControlReachability(host) : undefined;
    return (displayReachability ?? this.connections.has(host))
      ? null : { nodeId: host, state: "host-unreachable" };
  }

  /** Lane sockets live in their own set, so a lane dial never replaces the machine's connector leg. */
  private admitLane(nodeId: string, credentialGeneration: number, socket: WebSocket): void {
    if (this.onLane === undefined) socket.close(CLOSE_NORMAL, "uplink server closing");
    else this.serveSocket(nodeId, credentialGeneration, socket, this.onLane);
  }

  /** A pipe socket ends as a lane does: on revocation, on a new credential and when the server closes. */
  private admitMovePipe(nodeId: string, credentialGeneration: number, socket: WebSocket, join: (socket: WebSocket, revoked: AbortSignal) => void): void {
    this.serveSocket(nodeId, credentialGeneration, socket, ({ revoked }) => { join(socket, revoked); });
  }

  private serveSocket(nodeId: string, credentialGeneration: number, socket: WebSocket, serve: (lane: UplinkLane) => void): void {
    if (this.closing) {
      socket.close(CLOSE_NORMAL, "uplink server closing");
      return;
    }
    const revocation = new AbortController();
    const lane: UplinkLane = { nodeId, credentialGeneration, socket, revoked: revocation.signal };
    this.lanes.set(lane, revocation);
    socket.once("close", () => this.lanes.delete(lane));
    try {
      serve(lane);
    } catch (error: unknown) {
      this.onDiagnostic(`lane socket from ${nodeId} threw while being served`, error);
      socket.terminate();
    }
  }

  /**
   * Ends selected lanes. The revocation lands before the CLOSE, so a peer that never answers the
   * CLOSE has no frame dispatched after it; the socket is terminated if the handshake stalls.
   */
  private closeLanes(selected: (lane: UplinkLane) => boolean, code: number, reason: string): void {
    for (const [lane, revocation] of [...this.lanes]) {
      if (!selected(lane)) continue;
      this.lanes.delete(lane);
      revocation.abort();
      const backstop = setTimeout(() => lane.socket.terminate(), this.closeDeadlineMs);
      // A fake clock hands back a bare handle, so unref is called only when the clock provides it.
      if (typeof backstop.unref === "function") {
        backstop.unref();
      }
      lane.socket.once("close", () => clearTimeout(backstop));
      try {
        lane.socket.close(code, reason);
      } catch (error: unknown) {
        this.onDiagnostic(`lane socket from ${lane.nodeId} threw while being closed`, error);
        lane.socket.terminate();
      }
    }
  }

  public useSelfRevokeHandler(handler: (request: SelfRevokeRequest) => Promise<void>): void {
    this.selfRevoke = handler;
  }

  public capturesProcessesOnClose(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.capturesProcessesOnClose === true;
  }

  public closeCaptureMaxBudgetFor(nodeId: string): number | undefined {
    const leg = this.connections.get(nodeId)?.leg;
    return leg?.capturesProcessesOnClose === true ? leg.closeCaptureMaxBudgetMs : undefined;
  }

  public actionCapabilitiesFor(nodeId: string): readonly UplinkActionName[] {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg === undefined) {
      return [];
    }
    return this.authority?.availableCapabilities(nodeId, leg.capabilities) ?? [...leg.capabilities];
  }

  public async reviewRoundCheckpoint(
    nodeId: string, caller: AuthorityCaller, payload: ReviewRoundCheckpointRequest, deadline: Deadline, generation?: number,
  ): Promise<ReviewRoundCheckpointResult> {
    const request = parseReviewRoundCheckpointRequest(payload);
    if (request === undefined) {
      return { refused: "invalid-request", detail: "Expected owner/repo and a positive PR number" };
    }
    const leg = this.connections.get(nodeId)?.leg;
    if ((generation !== undefined || request.receipt !== undefined) && (leg === undefined || leg.credentialGeneration !== generation)) {
      return { refused: "temporarily-unavailable", detail: "Original review credential not connected" };
    }
    if (request.receipt !== undefined && leg?.reviewRoundReceiptLookup !== true) {
      return { refused: "not-supported", detail: "Member does not support receipt lookup" };
    }
    const outcome = this.authority?.dispatch(nodeId, caller, "review-round.checkpoint", request, { deadline, mutation: false, ...(generation === undefined || leg === undefined ? {} : { expectedLeg: leg }) });
    if (outcome?.kind !== "dispatched") {
      if (outcome?.reason === "not-authorized") return { refused: "not-review-member", detail: "Checkpoint caller is not a review member" };
      return { refused: "temporarily-unavailable", cause: outcome?.reason ?? "not-connected", detail: "Review member temporarily unavailable" };
    }
    const { settlement } = await outcome.settled;
    if (generation !== undefined && this.connections.get(nodeId)?.leg !== leg) {
      return { refused: "temporarily-unavailable", detail: "Review member connection changed" };
    }
    if (settlement.outcome === "ok") return settlement.result;
    if (settlement.outcome === "unsupported") return { refused: "not-supported", detail: "Member does not support review round checkpoint queries" };
    return { refused: "temporarily-unavailable", cause: checkpointRefusalCause(settlement), detail: "Review checkpoint temporarily unavailable" };
  }

  public corpusApprovalEpochFor(nodeId: string): string | undefined {
    const leg = this.connections.get(nodeId)?.leg;
    return leg?.capabilities.includes("corpus.approval.save") === true ? leg.id : undefined;
  }

  public guardedStopFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.guardedStop === true;
  }

  public clearLineFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.clearLine === true;
  }

  public requireIdleComposerFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.requireIdleComposer === true;
  }

  public strictInputLineFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.strictInputLine === true;
  }

  /** False while no connector is attached or its hello did not offer prompt images. */
  public sessionCommandsFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.sessionCommands === true;
  }

  public promptAttachmentsFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.promptAttachments === true;
  }

  /** False while no connector is attached or its hello did not say it reads Claude session files. */
  public readsClaudeSessionStatusFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.claudeSessionStatus === true;
  }

  /** Whether the attached connector's machine allows a bypass start; undefined when it never said. */
  public bypassFor(nodeId: string): HelloBypass | undefined {
    return this.connections.get(nodeId)?.leg.bypass;
  }

  /** Whether the attached connector can switch Muse permission modes. */
  public museSwitchFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.museSwitch === true;
  }

  /** False while no connector is attached or its hello did not say it reads Muse conversations. */
  public museReadFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.museRead === true;
  }

  /** False while no connector is attached or its hello did not offer resume. */
  public resumeFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.resume === true;
  }

  /** False while no connector is attached or its hello did not offer a close that re-checks occupancy. */
  public conditionalPaneCloseFor(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg.conditionalPaneClose === true;
  }

  /** What the current leg's hello offered, unfiltered by the fence: fixed for that leg's life. */
  public offeredCapabilitiesFor(nodeId: string): readonly UplinkActionName[] {
    return [...(this.connections.get(nodeId)?.leg.capabilities ?? [])];
  }

  public machineLoads() {
    return [...this.connections].flatMap(([nodeId, { leg }]) => leg.machineLoad === undefined
      ? [] : [[nodeId, leg.machineLoad] as const]);
  }

  public machineLoadFor(nodeId: string, credentialGeneration: number) {
    const leg = this.connections.get(nodeId)?.leg;
    return leg?.credentialGeneration === credentialGeneration ? leg.machineLoad : undefined;
  }

  public laneCalibrationFor(nodeId: string, credentialGeneration?: number): LaneCalibrationReading {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg !== undefined && (credentialGeneration === undefined || leg.credentialGeneration === credentialGeneration)) {
      const reading = leg.laneCalibration?.read();
      if (reading !== undefined) return reading;
    }
    return { kind: "unavailable", reason: "disconnected", recalibration: false };
  }

  public reviewCapacityFor(nodeId: string): ReviewCapacityReading {
    const current = this.connections.get(nodeId)?.leg.reviewCapacity;
    if (current !== undefined) return current.read();
    const lastCalibration = visibleReviewCalibration(this.disconnectedReviewCalibrations.get(nodeId), this.reviewCapacityClock());
    if (lastCalibration === undefined) this.disconnectedReviewCalibrations.delete(nodeId);
    return disconnectedReviewCapacity(lastCalibration);
  }

  public museCatalogPresence(nodeId: string): boolean | undefined {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg?.launchModels?.muse !== undefined) return true;
    return leg?.museCatalogWithdrawn === true ? false : undefined;
  }

  /** Undefined while no connector is attached or has reported a model. */
  public launchModelsFor(nodeId: string): LaunchModels | undefined {
    return this.connections.get(nodeId)?.leg?.launchModels;
  }

  public geminiRouteModelsFor(nodeId: string): GeminiRouteModels | undefined {
    return this.connections.get(nodeId)?.leg?.geminiRouteModels;
  }

  public codexModelEffortsFor(nodeId: string): CodexModelEfforts | undefined {
    return this.connections.get(nodeId)?.leg?.codexModelEfforts;
  }

  public agentCliPresenceFor(nodeId: string): AgentCliPresence | undefined {
    return this.connections.get(nodeId)?.leg?.agentCliPresence;
  }

  public managedRoutesFor(nodeId: string): ManagedRoutes | undefined {
    const leg = this.connections.get(nodeId)?.leg;
    return leg?.managedRouteCheck === 1
      && leg.capabilities.includes("agent.start.attempt") ? leg.managedRoutes : undefined;
  }

  public supportsResetAccountIds(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg?.resetAccountIds === true;
  }

  public controlNodeIds(): Iterable<string> { return this.connections.keys(); }

  /** Undefined while no connector is attached or it has never reported its routes. */
  public launchRoutesFor(nodeId: string): LaunchRoutes | undefined {
    return this.connections.get(nodeId)?.leg?.launchRoutes;
  }

  /** Undefined while no connector is attached or it has never reported the key baseline. */
  public launchEnvironmentFor(nodeId: string): LaunchEnvironment | undefined {
    return this.connections.get(nodeId)?.leg?.launchEnvironment;
  }

  public slashCommandsFor(nodeId: string): MachineSlashCommands | undefined {
    return this.connections.get(nodeId)?.leg.slashCommands;
  }

  public fleetSettingsFor(nodeId: string): FleetSettings | undefined {
    return this.lastFleetSettings.get(nodeId);
  }

  /** Undefined when no control leg of the machine has been admitted since this sidecar started. */
  public harnessFor(nodeId: string): HarnessReading | undefined {
    return this.lastHarness.get(nodeId);
  }

  public controlHarnessVersion(nodeId: string, kind: SupportedAgentKind): string | undefined {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg === undefined || leg.agentCliPresence?.[kind] === "missing") return undefined;
    const report = leg.harness;
    const runtime = report?.[kind === "claude" ? "claudeCode" : kind === "gemini" ? "agy" : kind];
    if (runtime?.status === "read") return runtime.value.version;
    if (kind === "gemini" && leg.agentCliPresence?.gemini === "present" && runtime?.source === "pane") {
      const service = runtime.alternates?.find(copy => copy.origin !== "pane" && copy.version.status === "read");
      if (service?.version.status === "read") return service.version.value.version;
    }
    return undefined;
  }

  /**
   * Absent for a connector that predates cross-machine grouping, which is why a parent on another
   * node is refused rather than sent to it as a bare name.
   */
  public supportsQualifiedGrouping(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg?.grouping === "qualified";
  }

  public sourceHoldFor(nodeId: string): string | null | undefined {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg === undefined) return undefined;
    if (typeof leg.bulkMoveHold === "string") return leg.bulkMoveHold;
    const readiness = this.authority?.controlReadiness(nodeId);
    return readiness?.leg === leg && readiness?.acknowledgedFence !== undefined ? leg.bulkMoveHold : undefined;
  }

  public hasControlLeg(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg !== undefined;
  }

  public supportsKnowledgeNameTopic(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg?.knowledgeNameTopic === true;
  }

  public takesGoogleSignIn(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg?.googleSignIn === true;
  }

  public supportsMuseUsage(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg?.museUsage === true
      && this.actionCapabilitiesFor(nodeId).includes("balancer.accounts");
  }

  public supportsKnowledgeQuiz(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg?.knowledgeQuiz === true;
  }

  public supportsKnowledgeRecord(nodeId: string): boolean {
    return this.connections.get(nodeId)?.leg?.knowledgeRecord === true;
  }

  public controlProtocolFor(nodeId: string): number | undefined {
    return this.connections.get(nodeId)?.leg.protocolVersion;
  }

  private qualifyMember(nodeId: string, credentialGeneration: number, launch: MemberLaunchExpectation | null): MemberQualification | undefined {
    if (this.closing || this.incarnation === undefined || this.localNodeId === undefined) return undefined;
    const leg = this.currentControlLeg(nodeId, credentialGeneration);
    const modelGateway = this.modelGatewayFor?.();
    return {
      type: MEMBER_QUALIFICATION_REPLY, nodeId, hostNodeId: this.localNodeId, incarnation: this.incarnation,
      controlLegId: leg?.id ?? null,
      ...(modelGateway === undefined ? {} : { modelGateway }),
      ...(this.canonicalCorpusNodeId === undefined ? {} : { canonicalCorpusNodeId: this.canonicalCorpusNodeId }),
      readiness: launch === null ? null : this.qualifyMemberLaunch(leg, launch),
    };
  }

  private currentControlLeg(nodeId: string, credentialGeneration: number): AdmittedLeg | undefined {
    const leg = this.connections.get(nodeId)?.leg;
    return leg?.credentialGeneration === credentialGeneration && leg.socket.isOpen() ? leg : undefined;
  }

  private qualifyMemberLaunch(leg: AdmittedLeg | undefined, expected: MemberLaunchExpectation): MemberLaunchReadiness {
    const launch = leg?.memberLaunch;
    if (leg === undefined || launch?.id !== expected.launchId || launch.versions === undefined
      || leg.id === expected.previousLegId || this.incarnation !== expected.incarnation) return { kind: "pending" };
    const readiness = this.authority?.controlReadiness(leg.nodeId);
    const fence = readiness?.acknowledgedFence;
    if (fence === undefined || readiness?.leg !== leg || fence !== launch.promotedFence) return { kind: "pending" };
    return { kind: "ready", launchId: launch.id, ...launch.versions };
  }

  public feedGenerationFor(nodeId: string): number | undefined {
    return this.feedSources.get(nodeId)?.currentGeneration();
  }

  /** Sends one frame on a machine's current control leg, reporting whether the transport took it. */
  public sendOnControlLeg(nodeId: string, frame: SidecarToConnectorFrame): boolean {
    const leg = this.connections.get(nodeId)?.leg;
    return leg !== undefined && this.sendOn(leg, frame);
  }

  public static async start(
    options: ConnectorUplinkServerOptions,
  ): Promise<ConnectorUplinkServer> {
    const onDiagnostic = guardDiagnostic(options.onDiagnostic ?? ((): undefined => undefined));
    const pendingJoins = options.pendingJoins ?? new PendingJoinStore(options.verifier, options.joinClock, onDiagnostic);
    const starting: { server: ConnectorUplinkServer | undefined } = { server: undefined };
    const startTransport = options.transportFactory ?? startHttpUplinkTransport;
    const transport = await startTransport({
      updateHeld: options.updateHeld,
      bindHost: options.bindHost,
      port: options.port,
      verifier: options.verifier,
      pendingJoins,
      ...(options.joinBucket === undefined ? {} : { joinBucket: options.joinBucket }),
      joinDestination: options.joinDestination,
      hostNumber: options.hostNumber,
      onRoleFault: options.onRoleFault,
      moveRecord: options.moveRecord,
      ...(options.moveRecordOnly === true ? { moveRecordOnly: true } : {}),
      movePipe: options.movePipe,
      admitMovePipe: (nodeId, credentialGeneration, socket, join) => {
        if (starting.server === undefined) socket.terminate();
        else starting.server.admitMovePipe(nodeId, credentialGeneration, socket, join);
      },
      onDiagnostic,
      revokeReceipt: (secret, request) => starting.server?.revokeReceipt(secret, request) ?? { check: "unavailable" },
      ...(options.incarnation === undefined || options.localNodeId === undefined ? {} : {
        qualifyMember: (nodeId: string, credentialGeneration: number, launch: MemberLaunchExpectation | null) =>
          starting.server?.qualifyMember(nodeId, credentialGeneration, launch),
      }),
      admit: (nodeId, credentialGeneration, leg) => {
        const admitting = starting.server;
        if (admitting === undefined) {
          // The transport listens before this server exists, so a dial in that window is refused
          // rather than dropped: an admitted leg nothing holds would wait on a reply forever.
          onDiagnostic(`a dial from ${nodeId} arrived before the uplink server was built`);
          releaseUplinkSocket(
            leg,
            CLOSE_NORMAL,
            "uplink server is still starting",
            nodeId,
            onDiagnostic,
          );
          return;
        }
        admitting.admitLeg(nodeId, credentialGeneration, leg);
      },
      ...(options.onLane === undefined ? {} : {
        admitLane: (nodeId: string, credentialGeneration: number, socket: WebSocket) => {
          const admitting = starting.server;
          if (admitting === undefined) {
            socket.close(CLOSE_NORMAL, "uplink server is still starting");
            return;
          }
          admitting.admitLane(nodeId, credentialGeneration, socket);
        },
      }),
    });
    starting.server = new ConnectorUplinkServer(transport, { ...options, pendingJoins });
    return starting.server;
  }

  public address(): Readonly<{ host: string; port: number }> {
    return this.transport.address();
  }

  /** One stable source per machine, so the feed consumer can hold it across every dial. */
  public feedSourceFor(nodeId: string): DaemonFeedSource {
    return this.machineFeedSource(nodeId);
  }

  public open(target: PaneSourceTarget, maxFrameRingBytes: number): PaneSourceOpenResult {
    const targetKey = targetKeyOf(target);
    const existing = this.targets.get(targetKey);
    if (existing !== undefined) {
      return { kind: "opened", source: existing.bridge, ring: existing.ring };
    }
    if (!this.connections.has(target.nodeId)) {
      return { kind: "unavailable", reason: `Machine ${target.nodeId} has no connector connection` };
    }
    const ring = new PaneFrameRing(maxFrameRingBytes);
    const bridge = new ObservationBridge(
      target,
      () => this.connections.get(target.nodeId),
      () => ring.forgetObservationEpochs(),
    );
    const entry: TargetEntry = { bridge, ring };
    this.targets.set(targetKey, entry);
    this.targetsByObservationId.set(bridge.baseObservationId, entry);
    return { kind: "opened", source: bridge, ring: entry.ring };
  }

  /**
   * Re-observes an open target at a new geometry without replacing its stable source and ring.
   */
  public resizeObservation(target: PaneSourceTarget, geometry: UplinkGeometry): boolean {
    const entry = this.targets.get(targetKeyOf(target));
    if (entry === undefined) {
      return false;
    }
    entry.bridge.resize(geometry);
    return true;
  }

  /**
   * Shutdown in one order, because each step is what makes the next one finite: no new leg is
   * admitted, then every leg this server knows is closed (a session leg a control flap stranded
   * included), and only then is the transport waited on. The wait carries a deadline and a
   * termination backstop, so close resolves within two deadlines from any reachable state.
   */
  public async close(): Promise<void> {
    // Idempotent: a second caller joins the first run rather than starting a second shutdown that
    // would race it through the same legs.
    this.closeRun ??= this.runClose();
    await this.closeRun;
  }

  private async runClose(): Promise<void> {
    this.closing = true;
    this.actionDispatcher.closeAll("shutdown");
    for (const entry of this.targetsByObservationId.values()) {
      entry.bridge.machineConnectionChanged();
    }
    // Every step here is isolated and bounded, because `closeRun` is cached: a rejection or a
    // promise that never settles would not just fail this shutdown, it would fail or hang every
    // later close() on the same server for the process's life. The stated bound starts here.
    if (!(await settledWithin(() => this.transport.stopAdmitting(), this.closeDeadlineMs))) {
      this.onDiagnostic(
        `the uplink transport did not stop admitting within ${this.closeDeadlineMs} ms, so the shutdown continues without it`,
      );
    }
    for (const leg of [...this.legs]) {
      try {
        this.closeLeg(leg, CLOSE_NORMAL, "uplink server closing");
      } catch (error: unknown) {
        this.onDiagnostic(`connector ${leg.nodeId} leg threw while being closed`, error);
      }
    }
    this.closeLanes(() => true, CLOSE_NORMAL, "uplink server closing");
    this.connections.clear();
    const quiet = await quietWithin(this.transport, this.closeDeadlineMs, this.onDiagnostic);
    if (quiet) {
      return;
    }
    this.onDiagnostic(
      `the uplink transport held connections open past ${this.closeDeadlineMs} ms, so they are being terminated`,
    );
    try {
      this.transport.terminate();
    } catch (error: unknown) {
      this.onDiagnostic("the uplink transport threw while being terminated", error);
    }
    if (!(await quietWithin(this.transport, this.closeDeadlineMs, this.onDiagnostic))) {
      this.onDiagnostic("the uplink transport did not report quiet even after termination");
    }
  }

  public reconnectAfterUpdate(nodeId: string): void {
    for (const leg of this.legs) if (leg.nodeId === nodeId) this.closeLeg(leg, CLOSE_NORMAL, "host update opened");
  }

  /**
   * Terminates every leg whose credential is not the generation its machine is now admitted under.
   * That is both a removed machine's legs and the legs a rotated machine opened with its old secret,
   * and it leaves a leg admitted between the store commit and this sweep alone.
   */
  public closeRevokedLegs(admittedGenerations: ReadonlyMap<string, number>): void {
    const revokedLegs = [...this.legs].filter(
      (leg) => admittedGenerations.get(leg.nodeId) !== leg.credentialGeneration,
    );
    this.actionDispatcher.legsRevoked(revokedLegs);
    // Derived from the commit rather than from the legs it happens to sweep: a machine whose
    // credential rotated while it was disconnected has had an authority transition too, and its
    // fence must already have risen before the next leg is admitted. Before the closes, so the
    // fence carrying the old authority is stale by the time that leg goes.
    this.authority?.credentialGenerationChanged(this.rotatedMachines(admittedGenerations));
    for (const leg of revokedLegs) {
      try {
        this.closeLeg(leg, CONNECTOR_CLOSE_REVOKED_CODE, CONNECTOR_CLOSE_REVOKED_REASON);
      } catch (error: unknown) {
        this.onDiagnostic(`connector ${leg.nodeId} leg threw while being revoked`, error);
      }
    }
    this.closeLanes(
      (lane) => admittedGenerations.get(lane.nodeId) !== lane.credentialGeneration,
      CONNECTOR_CLOSE_REVOKED_CODE,
      CONNECTOR_CLOSE_REVOKED_REASON,
    );
  }

  /**
   * Machines whose admitted credential generation moved in this commit, and machines the commit
   * dropped entirely. A machine with no live leg is included, because the raise is what stops its
   * next leg inheriting authority it never earned.
   */
  private rotatedMachines(admittedGenerations: ReadonlyMap<string, number>): ReadonlySet<string> {
    const rotated = new Set<string>();
    for (const [nodeId, generation] of admittedGenerations) {
      if (this.lastAdmittedGenerations.get(nodeId) !== generation) {
        rotated.add(nodeId);
      }
    }
    for (const nodeId of this.lastAdmittedGenerations.keys()) {
      if (!admittedGenerations.has(nodeId)) {
        rotated.add(nodeId);
      }
    }
    this.lastAdmittedGenerations.clear();
    for (const [nodeId, generation] of admittedGenerations) {
      this.lastAdmittedGenerations.set(nodeId, generation);
    }
    return rotated;
  }

  private machineFeedSource(nodeId: string): MachineFeedSource {
    const existing = this.feedSources.get(nodeId);
    if (existing !== undefined) {
      return existing;
    }
    const source = new MachineFeedSource(
      nodeId,
      this.onDiagnostic,
      this.onFeedGenerationChange,
    );
    this.feedSources.set(nodeId, source);
    return source;
  }

  /**
   * One entry point for an authenticated leg, from the network transport and from an in-memory one
   * alike. The credential has already been resolved: what a leg may then do is decided here.
   */
  private admitLeg(nodeId: string, credentialGeneration: number, socket: UplinkLegSocket): void {
    if (this.closing) {
      releaseUplinkSocket(socket, CLOSE_NORMAL, "uplink server closing", nodeId, this.onDiagnostic);
      return;
    }
    const leg: AdmittedLeg = {
      id: randomUUID(),
      nodeId,
      credentialGeneration,
      socket,
      role: "unassigned",
      helloAccepted: false,
      knowledgeRecord: false,
      knowledgeRead: false,
      knowledgeTopicList: false,
      corpusSectionRead: false,
      knowledgeNameTopic: false,
      knowledgeQuiz: false,
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      capabilities: [],
      grouping: undefined,
      promptAttachments: false,
      guardedStop: false,
      clearLine: false,
      strictInputLine: false,
      requireIdleComposer: false,
      museRead: false,
      museSwitch: false,
      sessionCommands: false,
      claudeSessionStatus: false,
      capturesProcessesOnClose: false,
      bypass: undefined,
      resume: false,
      launchModels: undefined,
      agentCliPresence: undefined,
      launchRoutes: undefined,
      launchEnvironment: undefined,
      fleetSettings: undefined,
      harness: undefined,
      slashCommands: undefined,
      bridge: undefined,
      corpusRelays: new Set(),
      spawnRelays: new Map(),
      closed: false,
      idleTimer: undefined,
    };
    this.legs.add(leg);
    const helloTimer = setTimeout(() => {
      if (!leg.helloAccepted) {
        this.closeLeg(leg, CLOSE_PROTOCOL_VIOLATION, "connector hello timed out");
      }
    }, this.helloTimeoutMs);
    socket.onMessage((text) => {
      if (leg.closed) {
        return;
      }
      if (leg.helloAccepted && (isReviewHistoryPart(text) || isReviewHistoryControl(text))) {
        this.reviewHistory.receive(this.reviewLeg(leg), text);
      } else if (leg.helloAccepted && isProviderUsageFrame(text)) {
        if (!this.updateHeld?.()) this.takeProviderUsage(leg, parseProviderUsageEnvelope(text));
      } else {
        this.handleLegMessage(leg, text, () => { clearTimeout(helloTimer); });
      }
      this.armLegIdleDeadline(leg);
    });
    socket.onClose((code) => {
      clearTimeout(helloTimer);
      this.forgetLeg(leg, code, "peer");
    });
    socket.onError((error: Error) => {
      this.onDiagnostic(`connector ${nodeId} socket error`, error);
    });
  }

  private acceptLegHello(
    leg: AdmittedLeg,
    frame: ConnectorToSidecarFrame,
    acceptHello: () => void,
  ): boolean {
    if (frame.type !== "connector.hello") {
      this.closeLeg(leg, CLOSE_PROTOCOL_VIOLATION, "connector must send its hello first");
      return false;
    }
    leg.protocolVersion = frame.protocolVersion;
    leg.report = { os: frame.os, build: frame.build ?? RELEASE_BUILD_NOT_REPORTED, connectorProtocol: frame.protocolVersion, ...passwordNeed(frame),
      ...(frame.corpusTools === undefined ? {} : { corpusTools: frame.corpusTools }) };
    leg.geminiKind = frame.geminiKind;
    leg.directorRole = frame.directorRole;
    leg.startLaunchProof = frame.startLaunchProof;
    if (frame.directWriteReceipts === true) leg.directWriteReceipts = true;
    else delete leg.directWriteReceipts;
    leg.knowledgeRecord = frame.knowledgeRecord === true;
    leg.knowledgeRead = frame.knowledgeRead === true;
    leg.knowledgeTopicList = frame.knowledgeTopicList === true;
    leg.corpusSectionRead = frame.corpusSectionRead === true;
    leg.knowledgeNameTopic = frame.knowledgeNameTopic === true;
    leg.knowledgeQuiz = frame.knowledgeQuiz === true;
    leg.googleSignIn = frame.googleSignIn === true;
    if (frame.museUsage === true) leg.museUsage = true;
    leg.helloAccepted = true;
    leg.judgeHistory = frame.judgeHistory;
    this.loggedVersionMismatches.delete(leg.nodeId);
    leg.capabilities = actionCapabilitiesOf(frame);
    if (frame.reviewRoundReceiptLookup === REVIEW_ROUND_RECEIPT_LOOKUP_VERSION) leg.reviewRoundReceiptLookup = true;
    if (frame.bulkMoveHold !== undefined) {
      leg.bulkMoveHold = frame.bulkMoveHold;
      leg.capabilities = [...leg.capabilities, "bulk-move.hold"];
    }
    if (frame.managedStartAttempts === true) leg.capabilities = [...leg.capabilities, "agent.start.attempt"];
    const flagged = [[frame.agentParentSet, "agent.parent.set"], [frame.agentTicketSet, "agent.ticket.set"], [frame.agentRestarts, "agent.restarts"],
      [frame.agentSettingsRead, "agent.settings.read"],
      [frame.agentSessionsTokens, "agent.sessions.tokens"],
      [frame.agentCommandProof, "agent.command.proof"], [frame.agentCommandProof, "agent.compact.proof"]] as const;
    leg.capabilities = [...leg.capabilities, ...flagged.filter(([offered]) => offered === true).map(([, action]) => action)];
    if (frame.corpusPublishApprovalAccess === true && leg.socket.privateTransport === true
      && leg.nodeId === this.localNodeId && leg.nodeId === this.canonicalCorpusNodeId) {
      leg.capabilities = [...leg.capabilities, "corpus.approval.read", "corpus.approval.save"];
    }
    leg.grouping = frame.grouping;
    leg.promptAttachments = frame.promptAttachments === true;
    leg.guardedStop = frame.guardedStop === true;
    leg.clearLine = frame.clearLine === true;
    leg.strictInputLine = frame.strictInputLine === true;
    leg.requireIdleComposer = frame.requireIdleComposer === true;
    leg.museRead = frame.museRead === true;
    leg.museSwitch = frame.museSwitch === true;
    leg.sessionCommands = frame.sessionCommands === true && frame.boundPrompt === true && leg.capabilities.some((action) => action === "agent.prompt");
    leg.claudeSessionStatus = frame.claudeSessionStatus === "read";
    leg.capturesProcessesOnClose = frame.capturesProcessesOnClose === true;
    leg.conditionalPaneClose = frame.conditionalPaneClose;
    if (frame.closeCaptureMaxBudgetMs !== undefined) leg.closeCaptureMaxBudgetMs = frame.closeCaptureMaxBudgetMs;
    leg.bypass = frame.bypass;
    leg.resume = frame.resume === true;
    leg.launchModels = agentKindReportForPeer(frame.launchModels, leg.geminiKind === true);
    leg.geminiRouteModels = frame.geminiRouteModels;
    leg.codexModelEfforts = frame.codexModelEfforts;
    leg.agentCliPresence = agentKindReportForPeer(frame.agentCliPresence, leg.geminiKind === true);
    leg.launchRoutes = agentKindReportForPeer(frame.launchRoutes, leg.geminiKind === true);
    leg.managedRoutes = frame.managedRoutes;
    if (frame.managedRouteCheck === 1) leg.managedRouteCheck = 1;
    applyPromptAndPlacementFlags(leg, frame);
    leg.launchEnvironment = frame.launchEnvironment;
    leg.harness = frame.harness;
    if (frame.memberLaunchId !== undefined) leg.memberLaunch = { id: frame.memberLaunchId };
    leg.slashCommands = agentKindReportForPeer(frame.slashCommands, leg.geminiKind === true);
    acceptHello();
    this.finishHello(leg, frame);
    return true;
  }

  private finishHello(leg: AdmittedLeg, frame: Extract<ConnectorToSidecarFrame, { type: "connector.hello" }>): void {
    if (this.updateHeld?.()) { this.sendHelloAck(leg); return; }
    this.onGatewayKeyState?.(leg.nodeId, frame.gatewayKey);
    leg.roles = frame.roles;
    const gatewayChanged = this.storeGatewayCa(leg.nodeId, frame.gatewayCa);
    this.sendHelloAck(leg);
    this.recordMachineName(leg, frame.machineName, frame.machineNameIsDefault === true);
    if (gatewayChanged) {
      for (const member of this.legs) {
        if (member !== leg && member.helloAccepted) this.sendHelloAck(member);
      }
    }
  }

  private storeGatewayCa(nodeId: string, bundle: string | undefined): boolean {
    if (bundle === undefined) return false;
    const previous = this.modelGatewayFor?.();
    try { this.onGatewayCa?.(nodeId, bundle); }
    catch (error: unknown) { this.onDiagnostic(`connector ${nodeId}: its gateway CA was not stored`, error); }
    return !isDeepStrictEqual(previous, this.modelGatewayFor?.());
  }

  private recordMachineName(leg: AdmittedLeg, name: string | undefined, isDefault: boolean): void {
    if (name === undefined) return;
    void this.saveMachineName?.(leg.nodeId, leg.credentialGeneration, name, isDefault)
      .catch(error => this.onDiagnostic(`Cannot save machine name for ${leg.nodeId}.`, error));
  }

  private tellMove(leg: AdmittedLeg): { gatewaysMoving?: true | "move-unknown" } {
    const moving = this.gatewaysMoving?.();
    // Heard is about this move: an answer without the flag forgets it.
    if (moving !== true) leg.gatewaysMovingHeard = false;
    return moving === true || moving === "move-unknown" ? { gatewaysMoving: moving } : {};
  }

  /**
   * The connected machines that have not said they heard the move, one that has sent no feed frame yet included. A
   * dropped one leaves, and is told at its next hello.
   */
  public machinesNotHeard(): string[] {
    const waiting = [...this.legs].filter((leg) => leg.helloAccepted && !leg.closed && leg.role !== "session"
      && (leg.role === "unassigned" || this.connections.get(leg.nodeId)?.leg === leg) && leg.gatewaysMovingHeard !== true);
    return [...new Set(waiting.map((leg) => leg.nodeId))];
  }

  public broadcastModelGateway(): void {
    const gateway = this.modelGatewayFor?.();
    if (gateway?.mode !== "gateway") return;
    for (const leg of this.legs) {
      if (leg.helloAccepted && !leg.closed && leg.role !== "session") this.updateModelGateway(leg, gateway);
    }
  }

  private updateModelGateway(leg: AdmittedLeg, gateway = this.modelGatewayFor?.()): void {
    if (gateway?.mode === "gateway" && (gateway.recorded !== undefined || leg.lastModelGateway === undefined)
      && !isDeepStrictEqual(leg.lastModelGateway, gateway)) {
      this.sendHelloAck(leg, gateway);
    }
  }

  private sendHelloAck(leg: AdmittedLeg, modelGateway = this.modelGatewayFor?.()): void {
    this.setGatewayHealthBinding(leg, modelGateway);
    const judgeHistory = leg.judgeHistory !== undefined && leg.role === "control" && this.connections.get(leg.nodeId)?.leg === leg;
    const hostIdentity = this.hostIdentityFor?.();
    const sent = this.sendOn(leg, {
      type: "connector.hello.ack",
      ...this.tellMove(leg),
      startRefusalCause: true,
      museRelay: true,
      geminiRelay: true,
      claudeResumeRelay: true,
      resumeParentMachine: true,
      startOnlyRelay: true,
      ...(this.readLaneAttempts === undefined ? {} : { laneAttemptsRead: true as const }),
      ...(leg.geminiKind === true ? { geminiKind: true as const } : {}),
      ...(leg.directorRole === true ? { directorRole: true as const } : {}),
      ...(leg.startLaunchProof === true ? { startLaunchProof: true as const } : {}),
      ...(leg.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
      ...(leg.knowledgeRecord === true ? { knowledgeRecord: true as const } : {}),
      ...(leg.knowledgeRead === true ? { knowledgeRead: true as const } : {}),
      ...(leg.knowledgeTopicList === true ? { knowledgeTopicList: true as const } : {}),
      ...(leg.knowledgeNameTopic === true ? { knowledgeNameTopic: true as const } : {}),
      ...(leg.knowledgeQuiz === true ? { knowledgeQuiz: true as const } : {}),
      ...(leg.managedPlacement === 1 ? { managedPlacement: 1 as const } : {}),
      ...(judgeHistory ? { judgeHistory: true as const } : {}),
      protocolVersion: leg.protocolVersion,
      nodeId: leg.nodeId,
      fence: this.authority?.announcedFence(leg.nodeId) ?? 0,
      ...(this.incarnation === undefined ? {} : { incarnation: this.incarnation }),
      ...(modelGateway === undefined ? {} : { modelGateway }),
      ...(this.canonicalCorpusNodeId === undefined ? {} : { canonicalCorpusNodeId: this.canonicalCorpusNodeId }),
      ...(hostIdentity === undefined ? {} : { hostIdentity }),
    });
    if (sent) leg.lastModelGateway = modelGateway;
    if (sent && judgeHistory) leg.judgeHistoryAcknowledged = true;
  }

  private setGatewayHealthBinding(leg: AdmittedLeg, gateway: ConnectorHelloAckFrame["modelGateway"]): void {
    leg.gatewayHealthBinding = gateway?.mode === "gateway" ? gatewayHealthBinding(gateway) : undefined;
    leg.geminiGatewayAcknowledged = gateway?.mode === "gateway" && gateway.balancers?.includes("gemini") === true;
  }

  private takeLaneCredentials(leg: AdmittedLeg, readings: LaneCredentials | undefined): void {
    if (readings === undefined || readings.gatewayBinding === leg.gatewayHealthBinding) {
      leg.laneCredentials = readings === undefined ? undefined : { readings, receivedAt: performance.now() };
    }
  }

  private takeGatewayHealth(leg: AdmittedLeg, report: GatewayHealth | undefined): void {
    if (report !== undefined) leg.gatewayHealthSupported = true;
    if (report?.binding === undefined || report.routes === undefined) {
      leg.gatewayHealth = leg.gatewayHealthSupported === true ? "waiting" : "unsupported";
      return;
    }
    if (report.binding !== leg.gatewayHealthBinding) return;
    const previous = leg.gatewayHealth;
    const readings = typeof previous === "object" && previous.binding === report.binding
      ? previous : { binding: report.binding };
    for (const route of MODEL_BALANCER_IDS) {
      if (!report.routes.includes(route) || (route === "gemini" && !leg.geminiGatewayAcknowledged)) {
        delete readings[route];
      } else {
        const reading = report[route];
        if (reading !== undefined) {
          readings[route] = { reachable: reading.reachable, observedAt: performance.now() - reading.ageMs };
        }
      }
    }
    leg.gatewayHealth = readings;
  }

  private handleSessionLegFrame(
    leg: AdmittedLeg,
    frame: ConnectorToSidecarFrame,
  ): boolean {
    if (frame.type === "connector.session.bind") {
      if (leg.role === "control") {
        this.refuse(
          leg,
          "the control leg may not bind an observation",
          "no observation for this action",
        );
        return true;
      }
      const bridge = this.ownedBridge(frame.observationId, leg, "bind");
      if (bridge === undefined) {
        return true;
      }
      if (!bridge.isOpenObservation(frame.observationId)) {
        this.onDiagnostic(`connector ${leg.nodeId} bound closed observation ${frame.observationId}, so its leg is closed`);
        this.closeLeg(leg, CLOSE_NORMAL, "observation closed");
        return true;
      }
      if (leg.bridge !== undefined && leg.bridge !== bridge) {
        this.refuse(
          leg,
          `already bound to observation ${leg.bridge.observationId}`,
          "observation already bound",
        );
        return true;
      }
      leg.role = "session";
      leg.bridge = bridge;
      bridge.bindTo(leg);
      return true;
    }
    if (frame.type !== "connector.frame") {
      return false;
    }
    const bridge = this.currentBinding(leg);
    if (bridge !== undefined) {
      this.routeFrame(bridge, frame);
    }
    return true;
  }

  private handleObservationFailedFrame(
    leg: AdmittedLeg,
    frame: Extract<ConnectorToSidecarFrame, { type: "connector.observation.failed" }>,
  ): void {
    const bridge = this.ownedBridge(frame.observationId, leg, "fail");
    if (bridge === undefined) {
      return;
    }
    if (!bridge.isOpenObservation(frame.observationId)) {
      this.onDiagnostic(`connector ${leg.nodeId} reported closed observation ${frame.observationId} failed, which is ignored`);
      return;
    }
    // A superseded leg must not fail an observation its replacement has already recovered.
    if (this.connections.get(leg.nodeId)?.leg !== leg && !bridge.isBoundTo(leg)) {
      this.refuse(
        leg,
        `observation ${frame.observationId} is not carried by this leg`,
        "observation is not carried by this leg",
      );
      return;
    }
    // Release this observation so a waiting browser can reattach without the baseline timeout.
    bridge.fail("observation-failed", frame.reason);
  }

  // Per node rather than per leg, so a connector that reconnects with the same bad field logs it once.
  private unloggedDrops(nodeId: string, dropped: readonly string[]): readonly string[] {
    let logged = this.loggedDrops.get(nodeId);
    if (logged === undefined) {
      logged = new Set();
      this.loggedDrops.set(nodeId, logged);
    }
    const fresh = dropped.filter((reason) => !logged.has(reason));
    for (const reason of fresh) logged.add(reason);
    return fresh;
  }

  private refuseUnparsedFrame(leg: AdmittedLeg, text: string, error: unknown): void {
    if (this.dropRetiredReply(leg, text)) return;
    this.onDiagnostic(`connector ${leg.nodeId} sent a frame the uplink refused`, error);
    this.closeLeg(leg, CLOSE_PROTOCOL_VIOLATION, "malformed connector frame");
  }

  // Called only after the frame failed to parse, so live frames are parsed once.
  private dropRetiredReply(leg: AdmittedLeg, text: string): boolean {
    if (!leg.helloAccepted) return false;
    let value: unknown;
    try { value = JSON.parse(text); } catch { return false; }
    if (typeof value !== "object" || value === null) return false;
    const frame = value as Record<string, unknown>;
    if (frame.type !== "connector.action.reply" || (frame.action !== "research.evidence" && frame.action !== "corpus.inbox.identity" && frame.action !== "file.read")) return false;
    this.onDiagnostic("connector " + leg.nodeId + ": unsolicited " + frame.action + " reply dropped");
    return true;
  }

  private negotiatedActionReply(leg: AdmittedLeg, frame: Extract<ConnectorToSidecarFrame, { type: "connector.action.reply" }>) {
    if (frame.action === "review-round.checkpoint" && frame.outcome === "ok"
      && !("refused" in frame.result) && frame.result.nodeId !== leg.nodeId) {
      return { ...frame, result: { refused: "not-review-member", detail: "Checkpoint answer named a different member" } } as const;
    }
    if (leg.startLaunchProof !== true && frame.action === "agent.start.attempt" && frame.outcome === "ok"
      && frame.result.kind === "bound" && frame.result.launchProof !== undefined) {
      const result = { ...frame.result };
      delete result.launchProof;
      return { ...frame, result };
    }
    return frame;
  }

  private handleLegMessage(leg: AdmittedLeg, text: string, acceptHello: () => void): void {
    const nodeId = leg.nodeId;
    if (!leg.helloAccepted) {
      const helloVersion = readConnectorHelloVersion(text);
      if (helloVersion !== undefined && (helloVersion.protocolVersion < CONNECTOR_PROTOCOL_VERSION_MIN || helloVersion.protocolVersion > CONNECTOR_PROTOCOL_VERSION)) {
        this.refuseVersionMismatch(leg, helloVersion);
        return;
      }
    }
    let frame: ConnectorToSidecarFrame;
    try {
      frame = parseConnectorFrame(text, {
        onLaunchModelsDropped: (dropped) => {
          const fresh = this.unloggedDrops(nodeId, dropped);
          if (fresh.length > 0) this.onDiagnostic(`connector ${nodeId} hello: launch models ignored (${fresh.join("; ")})`);
        },
        onLaunchStatusDropped: (dropped) => {
          const fresh = this.unloggedDrops(nodeId, dropped);
          if (fresh.length > 0) this.onDiagnostic(`connector ${nodeId}: launch status ignored (${fresh.join("; ")})`);
        },
      });
    } catch (error: unknown) {
      this.refuseUnparsedFrame(leg, text, error);
      return;
    }
    if (!leg.helloAccepted) {
      this.acceptLegHello(leg, frame, acceptHello);
      return;
    }
    if (this.handleControlAdvisoryFrame(leg, frame)) return;
    if (frame.type === "connector.hello") {
      this.refuse(leg, "a connector leg sends its hello once");
      return;
    }
    if (frame.type === "connector.action.reply") {
      this.actionDispatcher.replyReceived(leg, this.negotiatedActionReply(leg, frame));
      return;
    }
    if (frame.type === "connector.agent.spawn") {
      this.relaySpawn(leg, frame);
      return;
    }
    if (frame.type === "connector.agent-profile.request") {
      this.handleAgentProfile(leg, frame);
      return;
    }
    if (this.handleCorpusFrame(leg, frame)) {
      return;
    }
    if (frame.type === "connector.revoke.self") {
      this.handleSelfRevoke(leg, frame);
      return;
    }
    if (frame.type === "connector.fence.ack") {
      // Identity comes from the socket the frame arrived on. The frame's own legId names the
      // connector's link incarnation, which no sidecar frame ever assigned, so it decides nothing.
      const acknowledgement = this.authority?.fenceAcknowledged(nodeId, leg, frame);
      if (acknowledgement?.accepted === true) {
        this.feedConsumer?.republishStatus(nodeId);
      }
      return;
    }
    if (this.handleSessionLegFrame(leg, frame)) {
      return;
    }
    if (frame.type === "connector.observation.failed") {
      this.handleObservationFailedFrame(leg, frame);
      return;
    }
    if (leg.role === "session") {
      this.refuse(leg, "a session leg may not carry the machine's feed");
      return;
    }
    if (leg.role === "unassigned") {
      leg.role = "control";
      this.registerControlConnection(leg);
      this.updateModelGateway(leg);
    }
    this.routeFeedFrame(leg, frame);
  }

  private async replyWithGitHubToken(leg: AdmittedLeg, frame: GitHubTokenRequestFrame): Promise<void> {
    const started = performance.now();
    let kind: "stale-leg" | "no-reader" | "error" | GitHubTokenResult["kind"] = "error";
    let sent = false;
    const current = () => !leg.closed && leg.role === "control" && this.connections.get(leg.nodeId)?.leg === leg
      && this.githubCredentialGeneration?.(leg.nodeId) === leg.credentialGeneration;
    const reply = (result: GitHubTokenResult) => { sent = this.sendOn(leg, { type: "connector.github-token.reply", requestId: frame.requestId, result }); };
    try {
      const read = this.githubAccess;
      if (read === undefined || !current()) {
        kind = read === undefined ? "no-reader" : "stale-leg";
        reply({ kind: "unavailable" });
        return;
      }
      const result = await read(frame.owner, leg.nodeId).then(
        (value): GitHubTokenResult => { kind = value.kind; return value; },
        (): GitHubTokenResult => { kind = "error"; return { kind: "unavailable" }; });
      if (current()) reply(result);
      else kind = "stale-leg";
    } finally {
      this.onDiagnostic(JSON.stringify({ action: "github-token-reply", requestId: frame.requestId, nodeId: leg.nodeId, owner: frame.owner,
        kind, sent, elapsedMs: Math.round(performance.now() - started), at: new Date().toISOString() }));
    }
  }

  private async replyWithMergedPullRequests(leg: AdmittedLeg, frame: MergedPullRequestsRequestFrame): Promise<void> {
    const current = () => !leg.closed && leg.role === "control" && this.connections.get(leg.nodeId)?.leg === leg
      && this.githubCredentialGeneration?.(leg.nodeId) === leg.credentialGeneration;
    const unread = { kind: "unread" } as const;
    const result = !current() || this.mergedPullRequests === undefined ? unread
      : await this.mergedPullRequests(frame.repository, frame.branches).catch((error: unknown): MergedPullRequestsResult => {
        this.onDiagnostic(`Merged pull requests could not be read for ${frame.repository}: ${error instanceof Error ? error.message : String(error)}`);
        return unread;
      });
    this.sendOn(leg, { type: "connector.merged-pulls.reply", requestId: frame.requestId, result: current() ? result : unread });
  }

  private handleSelfRevoke(leg: AdmittedLeg, frame: ConnectorRevokeSelfRequestFrame): void {
    const { requestId } = frame;
    const started = performance.now();
    const budgetMs = frame.budgetMs === undefined ? undefined : Math.min(frame.budgetMs, SELF_REVOKE_DEADLINE_MS);
    let queuedMs: number | undefined;
    let commitElapsedMs: number | undefined;
    let receiptStored: boolean | undefined;
    let stepsMs: Partial<Record<SelfRevokeStep, number>> | undefined;
    let powerShell: SelfRevokePowerShellReport | undefined;
    const reply: SelfRevokeRequest["reply"] = (result) => {
      const sent = this.sendOn(leg, { type: "connector.revoke.self.reply", requestId, result });
      this.onDiagnostic(JSON.stringify({
        action: "self-revoke", nodeId: leg.nodeId, legId: leg.id.slice(0, 8),
        currentLegId: this.connections.get(leg.nodeId)?.leg.id.slice(0, 8), sent,
        elapsedMs: Math.round(performance.now() - started), budgetMs, queuedMs, commitElapsedMs, receiptStored, stepsMs, powerShell,
        outcome: result.kind, ...(result.kind === "committed" ? { generation: result.generation } : {}),
        ...(result.kind === "refused" ? { reason: result.reason } : {}),
      }));
    };
    if (leg.role !== "control") { reply({ kind: "refused", reason: "session-leg" }); return; }
    const seen = this.selfRevokeRequests.get(leg) ?? new Set<string>();
    if (seen.has(requestId) || this.selfRevokePending.has(leg)) { reply({ kind: "refused", reason: "duplicate-request" }); return; }
    if (seen.size >= 128) { reply({ kind: "refused", reason: "validation" }); return; }
    seen.add(requestId);
    this.selfRevokeRequests.set(leg, seen);
    if (leg.closed || !leg.helloAccepted || this.connections.get(leg.nodeId)?.leg !== leg || this.selfRevoke === undefined) {
      reply({ kind: "refused", reason: "validation" });
      return;
    }
    const deadline = budgetMs === undefined ? undefined : performance.now() + budgetMs;
    this.selfRevokePending.add(leg);
    void this.selfRevoke({
      nodeId: leg.nodeId, credentialGeneration: leg.credentialGeneration, reply,
      recordStart: () => { queuedMs ??= Math.round(performance.now() - started); },
      recordStep: (step, milliseconds) => { (stepsMs ??= {})[step] = Math.round(milliseconds); },
      recordPowerShell: (report) => { powerShell = report; },
      recordCommit: (secretHash, generation) => {
        const now = performance.now();
        commitElapsedMs = Math.round(now - started);
        receiptStored = false;
        if (deadline === undefined || budgetMs === undefined || budgetMs === 0) return;
        // An overdue commit still needs to reach a member that lost its control leg.
        const receiptDeadline = deadline > now ? deadline : now + budgetMs;
        const receipt: SelfRevokeReceipt = { type: "connector.revoke.self.reply", requestId, result: { kind: "committed", generation } };
        const entry = { deadline: receiptDeadline, receipt };
        this.selfRevokeReceipts.set(secretHash, entry);
        receiptStored = true;
        const expiry = setTimeout(() => {
          if (this.selfRevokeReceipts.get(secretHash) === entry) this.selfRevokeReceipts.delete(secretHash);
        }, Math.ceil(receiptDeadline - now));
        expiry.unref();
      },
    })
      .catch((error: unknown) => { this.onDiagnostic("self revocation failed", error); reply({ kind: "unconfirmed" }); })
      .finally(() => this.selfRevokePending.delete(leg));
  }

  private takeProviderUsage(leg: AdmittedLeg, envelope: ProviderUsageEnvelope | undefined): void {
    if (envelope !== undefined && this.connections.get(leg.nodeId)?.leg === leg) {
      this.providerUsage?.receive(leg, envelope);
    }
  }

  private handleControlAdvisoryFrame(leg: AdmittedLeg, frame: ConnectorToSidecarFrame): boolean {
    if (this.updateHeld?.()) {
      const reply = (answer: SidecarToConnectorFrame): true => { this.sendOn(leg, answer); return true; };
      if (frame.type === "connector.heartbeat") {
        this.sendOn(leg, { type: "connector.heartbeat.ack", nonce: frame.nonce });
        return true;
      }
      switch (frame.type) {
        case "connector.agent-profile.request": return reply({ type: "connector.agent-profile.reply", requestId: frame.requestId, operation: frame.request.operation, result: { outcome: "refused", reason: "unavailable" } });
        case "connector.github-token.request": return reply({ type: "connector.github-token.reply", requestId: frame.requestId, result: { kind: "unavailable" } });
        case "connector.merged-pulls.request": return reply({ type: "connector.merged-pulls.reply", requestId: frame.requestId, result: { kind: "unread" } });
        case "connector.lane-attempts.read": return reply({ type: "connector.lane-attempts.reply", requestId: frame.requestId, result: { kind: "store-unavailable" } });
        case "connector.corpus.read": return reply({ type: "connector.corpus.read.reply", requestId: frame.requestId,
          result: { outcome: "refused", refusal: "host-corpus-restarting", message: "The host is still starting" } });
        case "connector.corpus.write": return reply({ type: "connector.corpus.write.reply", requestId: frame.requestId,
          operationId: frame.operationId, result: relayError("machine-not-connected", "The host is still starting") });
        case "connector.revoke.self": return reply({ type: "connector.revoke.self.reply", requestId: frame.requestId, result: { kind: "refused", reason: "lock-unavailable" } });
        default: return !["connector.agent.spawn", "connector.action.reply", "connector.fence.ack", "connector.feed", "connector.feed.status"].includes(frame.type);
      }
    }
    switch (frame.type) {
      case PROVIDER_USAGE_FRAME: this.takeProviderUsage(leg, frame.envelope); return true;
      case "connector.heartbeat": this.takeHeartbeat(leg.nodeId, leg, frame); return true;
      case "connector.github-token.request": void this.replyWithGitHubToken(leg, frame); return true;
      case "connector.merged-pulls.request": void this.replyWithMergedPullRequests(leg, frame); return true;
      case "connector.lane-attempts.read": this.replyWithLaneAttempts(leg, frame); return true;
      default: return false;
    }
  }

  private revokeReceipt(secret: string, request: string | string[]): RevokeReceiptLookup {
    const stored = this.selfRevokeReceipts.get(machineSecretHash(secret));
    if (stored === undefined) return { check: "secret" };
    if (stored.deadline <= performance.now()) return { check: "expired" };
    if (request !== encodeURIComponent(JSON.stringify(stored.receipt.requestId))) return { check: "request-id" };
    return { receipt: stored.receipt };
  }

  private relaySpawn(leg: AdmittedLeg, frame: ConnectorAgentSpawnFrame): void {
    const answer = (result: SpawnRelayReply): void => { if (!leg.closed) this.sendOn(leg, {
      type: "connector.agent.spawn.reply",
      requestId: frame.requestId, result: spawnReplyForPeer(result, leg) }); };
    const current = leg.role === "control" && this.connections.get(leg.nodeId)?.leg === leg;
    if (frame.startOnly === true) {
      if (!current || this.localNodeId === undefined || leg.nodeId !== this.localNodeId || frame.nodeId !== leg.nodeId) {
        answer(startOnlyFailure("admission", "start-only-local-control-required")); return;
      }
    } else if (!current) { this.refuse(leg, "spawn requires the current control leg"); return; }
    const refuse = (code: string): void => answer(frame.startOnly === true ? startOnlyFailure("admission", code) : { relay: 1, outcome: "refused", code });
    if ("placement" in frame && leg.managedPlacement !== 1) {
      answer({ relay: 1, outcome: "refused", code: "managed-placement-unsupported" });
      return;
    }
    if (leg.spawnRelays.has(frame.requestId)) { refuse("duplicate-request"); return; }
    if (leg.spawnRelays.size >= 4) { refuse("input-overloaded"); return; }
    const port = this.spawnRelay;
    if (port === undefined) { refuse("spawn-unavailable"); return; }
    this.onDiagnostic(JSON.stringify({ action: "spawn-relay", source: leg.nodeId, target: "placement" in frame ? undefined : frame.nodeId, kind: frame.kind,
      permissionMode: frame.startOnly === true ? "default" : frame.permissionMode ?? "default",
      ...(isUnmanagedRelayStart(frame) ? { profile: "unmanaged" } : {}) }));
    const controller = new AbortController();
    leg.spawnRelays.set(frame.requestId, controller);
    void port.relay(leg.nodeId, frame, controller.signal).catch((): SpawnRelayReply => frame.startOnly === true
      ? startOnlyFailure("relay", "relay-unconfirmed", "dispatch unconfirmed") : { relay: 1, outcome: "delivery-unconfirmed" })
      .then(answer).finally(() => leg.spawnRelays.delete(frame.requestId));
  }

  private replyWithLaneAttempts(leg: AdmittedLeg, frame: LaneAttemptsRequestFrame): void {
    if (leg.role !== "control" || this.connections.get(leg.nodeId)?.leg !== leg) {
      this.refuse(leg, "lane attempts require the current control leg");
      return;
    }
    let result: LaneAttemptsResult;
    try { result = this.readLaneAttempts?.(frame.after) ?? { kind: "store-unavailable" }; }
    catch (error) {
      this.onDiagnostic("Lane attempts read failed", error);
      result = { kind: "store-unavailable" };
    }
    this.sendOn(leg, { type: "connector.lane-attempts.reply", requestId: frame.requestId, result });
  }

  /**
   * Identity is the leg's node, never a frame field. Nothing is queued, and a settlement for a leg
   * that has gone is dropped: the canonical journal keeps it for a same-ID retry.
   */
  private relayCorpusWrite(leg: AdmittedLeg, frame: ConnectorCorpusWriteFrame): void {
    if (leg.role === "session") {
      this.refuse(leg, "a session leg may not carry a corpus write");
      return;
    }
    if (leg.corpusRelays.has(frame.requestId)) {
      this.refuse(leg, "a corpus write request ID was reused while still open");
      return;
    }
    const answer = (result: CorpusRelayResult): void => {
      this.sendOn(leg, {
        type: "connector.corpus.write.reply",
        requestId: frame.requestId,
        operationId: frame.operationId,
        result,
      });
    };
    const port = this.corpusRelay;
    if (port === undefined) {
      answer(relayError("no-corpus", "This host has no corpus configured. Nothing was sent."));
      return;
    }
    if (leg.role !== "control" || this.connections.get(leg.nodeId)?.leg !== leg) {
      answer(relayError("machine-not-connected", "This machine's link to the host is not ready. Nothing was sent."));
      return;
    }
    if (!acceptsCorpusWrite(leg, frame)) {
      answer(relayError(KNOWLEDGE_RECORD_UPGRADE_REQUIRED, `Upgrade the connector on ${leg.nodeId} to record knowledge. Nothing was sent.`));
      return;
    }
    if (leg.corpusRelays.size >= this.maxCorpusRelaysPerLeg) {
      answer(relayError("input-overloaded", "Too many corpus writes in flight from this machine. Nothing was sent."));
      return;
    }
    leg.corpusRelays.add(frame.requestId);
    const { directWriteReceipts, ...legacyFrame } = frame;
    const canonicalLeg = this.connections.get(frame.canonicalNodeId)?.leg;
    const receiptRoute = leg.directWriteReceipts === true && canonicalLeg?.directWriteReceipts === true;
    const boundedFrame = receiptRoute && directWriteReceipts === true ? frame : legacyFrame;
    void port.relay(leg.nodeId, boundedFrame).catch((error: unknown): CorpusRelayResult => {
      this.onDiagnostic(`connector ${leg.nodeId} corpus write ${frame.requestId} failed in the host`, error);
      return relayError(
        "delivery-unconfirmed",
        frame.payload.kind === "knowledge-record" ? "The corpus host did not confirm the knowledge record."
          : "The host lost track of this corpus write; the document may have been written. Check it before sending the change under a new operation ID.",
      );
    }).then((result) => {
      leg.corpusRelays.delete(frame.requestId);
      if (leg.closed) {
        this.onDiagnostic(`connector ${leg.nodeId} left before corpus write ${frame.requestId} settled; a same-ID retry replays it`);
        return;
      }
      answer(result);
    });
  }

  public agentProfileReceiptFor(nodeId: string, harness: AgentProfileHarness): Promise<AgentProfileReceipt | undefined> {
    const leg = this.connections.get(nodeId)?.leg;
    if (leg === undefined) return Promise.resolve(undefined);
    return this.agentProfiles?.receiptFor(leg, () => this.ownsProfileLeg(leg), harness) ?? Promise.resolve(undefined);
  }

  private ownsProfileLeg(leg: AdmittedLeg): boolean {
    return !leg.closed && leg.socket.isOpen() && leg.role === "control" && this.connections.get(leg.nodeId)?.leg === leg
      && this.isCurrentProfileCredential?.(leg.nodeId, leg.credentialGeneration) === true;
  }

  private handleAgentProfile(leg: AdmittedLeg, frame: AgentProfileRequestFrame): void {
    if (leg.role !== "control" || this.connections.get(leg.nodeId)?.leg !== leg) {
      this.refuse(leg, "agent profile requires a registered control leg");
      return;
    }
    const send = (result: AgentProfileResult): void => {
      this.sendOn(leg, { type: "connector.agent-profile.reply", requestId: frame.requestId, operation: frame.request.operation, result });
    };
    if (this.agentProfiles === undefined) {
      send({ outcome: "refused", reason: "unavailable" });
      return;
    }
    const request = frame.request;
    const owns = () => this.ownsProfileLeg(leg);
    const store = this.profileAuthorizationStore;
    const authorizeWorkspace = request.operation === "authorize-workspace" && store !== undefined
      ? () => this.actionDispatcher.authorizeWorkspaceProfile(leg, frame.requestId, request.identity,
        (fence, generation) => owns() && this.authority?.ownsMutation(leg.nodeId, leg, fence, generation) === true, store)
      : undefined;
    void this.agentProfiles.receive(leg, owns, request, send, authorizeWorkspace);
  }

  private receiveAppAgent(leg: AdmittedLeg, frame: Extract<ConnectorToSidecarFrame, { type: "connector.app-agent.event" | "connector.app-agent.corpus" }>) {
    if (leg.closed || this.connections.get(leg.nodeId)?.leg !== leg || this.appAgent === undefined) return;
    if (frame.type === "connector.app-agent.event") this.appAgent.event(leg, frame);
    else void this.appAgent.corpus(leg, frame)
      .catch(error => { this.onDiagnostic("App agent corpus read failed", error); return sectionNotFound; })
      .then(result => { if (!leg.closed) this.sendOn(leg, { type: "connector.corpus.read.reply", requestId: frame.requestId, result }); });
  }

  private handleCorpusFrame(leg: AdmittedLeg, frame: ConnectorToSidecarFrame): boolean {
    switch (frame.type) {
      case "connector.app-agent.event":
      case "connector.app-agent.corpus":
        this.receiveAppAgent(leg, frame);
        return true;
      case "connector.corpus.write":
        this.relayCorpusWrite(leg, frame);
        return true;
      case "connector.corpus.read":
        this.relayCorpusRead(leg, frame);
        return true;
      case "connector.corpus.serve.reply":
        this.corpusReads?.replyReceived(leg, frame);
        return true;
      default:
        return false;
    }
  }

  /** Identity is the leg's node, never a frame field, as for writes. */
  private relayCorpusRead(leg: AdmittedLeg, frame: ConnectorCorpusReadFrame): void {
    if (leg.role === "session") {
      this.refuse(leg, "a session leg may not carry a corpus read");
      return;
    }
    const typed = wantsTypedCorpusRead(frame.tool, frame.arguments);
    const answer = (result: CorpusReadResult): void => {
      if (result.outcome === "answered" && !typed && result.structuredContent !== undefined) {
        result = { outcome: "answered", isError: result.isError, text: result.text };
      }
      if (!leg.closed) this.sendOn(leg, { type: "connector.corpus.read.reply", requestId: frame.requestId, result });
    };
    const router = this.corpusReads;
    if (router === undefined) {
      answer({ outcome: "refused", refusal: "not-canonical-host", message: corpusNoHostMessage(frame.canonicalNodeId) });
      return;
    }
    if (leg.role !== "control" || this.connections.get(leg.nodeId)?.leg !== leg) {
      answer({ outcome: "refused", refusal: "host-corpus-restarting", message: corpusLinkNotReadyMessage(frame.canonicalNodeId) });
      return;
    }
    void router.relay(leg.nodeId, frame, (canonicalNodeId) => this.corpusServeHost(canonicalNodeId), leg.knowledgeTopicList).then(answer);
  }

  private corpusServeHost(canonicalNodeId: string): CorpusReadHost | undefined {
    const host = this.connections.get(canonicalNodeId)?.leg;
    if (host === undefined || host.closed) return undefined;
    return { leg: host, readsKnowledge: host.knowledgeRead, listsKnowledgeTopics: host.knowledgeTopicList,
      corpusSectionRead: host.corpusSectionRead, send: (serve) => this.sendOn(host, serve) };
  }

  /**
   * Recorded only while the machine has no accepted control leg, and never for the sidecar's own
   * node: a working feed outranks a stray dial on another version.
   */
  private refuseVersionMismatch(leg: AdmittedLeg, connector: ConnectorHelloVersion): void {
    const nodeId = leg.nodeId;
    const plane = { protocolVersion: CONNECTOR_PROTOCOL_VERSION, build: this.build };
    const described = `connector ${nodeId} speaks connector protocol version ${String(connector.protocolVersion)}`
      + ` (build ${connector.build}); this sidecar speaks ${String(plane.protocolVersion)} (build ${plane.build})`;
    const recorded = nodeId !== this.localNodeId && !this.connections.has(nodeId);
    if (this.loggedVersionMismatches.get(nodeId) !== described) {
      this.loggedVersionMismatches.set(nodeId, described);
      this.onDiagnostic(
        recorded
          ? `${described}, so its hello is refused`
          : `${described}, so its hello is refused; its feed status is left to the feed it already has`,
      );
    }
    if (!this.updateHeld?.() && !this.connections.has(nodeId)) this.saveMachineReport?.(nodeId, leg.credentialGeneration, { os: connector.os, build: connector.build, connectorProtocol: connector.protocolVersion, ...passwordNeed(connector) });
    if (recorded) {
      try {
        this.feedConsumer?.recordVersionMismatch(nodeId, { connector: { ...connector }, plane });
      } catch (error: unknown) {
        this.onDiagnostic(`machine ${nodeId} version mismatch could not be recorded`, error);
      }
    }
    this.closeLeg(
      leg,
      CLOSE_PROTOCOL_VIOLATION,
      versionMismatchCloseReason(connector.protocolVersion, plane.protocolVersion),
    );
  }

  /**
   * The binding a frame has to come through. A leg that never bound is a protocol error; a leg the
   * bridge has since rebound is a reconnect, and its late frames belong to nobody.
   */
  private currentBinding(leg: AdmittedLeg): ObservationBridge | undefined {
    const bridge = leg.bridge;
    if (bridge === undefined) {
      this.refuse(leg, "a frame arrived before any observation was bound");
      return undefined;
    }
    if (!bridge.isBoundTo(leg)) {
      this.refuse(
        leg,
        `observation ${bridge.observationId} is carried by a newer leg`,
        "observation is carried by a newer leg",
      );
      return undefined;
    }
    return bridge;
  }

  private closeLeg(leg: AdmittedLeg, code: number, reason: string): void {
    if (leg.closed) {
      return;
    }
    // Forgetting comes first, because it is the step that must happen: a leg on its way out stops
    // being the answer to "which leg carries this observation" even if its socket refuses to go.
    this.forgetLeg(leg, code, "host");
    this.releaseLegSocket(leg, code, reason);
  }

  private releaseLegSocket(leg: AdmittedLeg, code: number, reason: string): void {
    releaseUplinkSocket(leg.socket, code, reason, leg.nodeId, this.onDiagnostic);
  }

  /**
   * Armed only once the leg is admitted, because until then the hello deadline owns the silence.
   * Unref'd: a leg's deadline must never keep the process alive.
   */
  private armLegIdleDeadline(leg: AdmittedLeg): void {
    if (leg.closed || !leg.helloAccepted) {
      return;
    }
    if (leg.idleTimer !== undefined) {
      clearTimeout(leg.idleTimer);
    }
    const idleTimer = setTimeout(() => {
      leg.idleTimer = undefined;
      this.onDiagnostic(
        `connector ${leg.nodeId} leg carried nothing for ${String(this.legIdleDeadlineMs)} ms`,
      );
      this.closeLeg(leg, CLOSE_NORMAL, "connector leg went silent");
    }, this.legIdleDeadlineMs);
    leg.idleTimer = idleTimer;
    // A test running under a fake clock receives a bare handle, so unref is called only when the
    // active clock provides it.
    if (typeof idleTimer.unref === "function") {
      idleTimer.unref();
    }
  }

  /** The one place a leg stops existing: its binding, its control role and its record all go. */
  private forgetLeg(leg: AdmittedLeg, code: number | undefined, initiator: "host" | "peer"): void {
    this.actionDispatcher.legGone(leg, "leg-closed");
    if (leg.idleTimer !== undefined) {
      clearTimeout(leg.idleTimer);
      leg.idleTimer = undefined;
    }
    if (leg.closed) {
      return;
    }
    leg.closed = true;
    if (leg.reviewHistory !== undefined) this.reviewHistory.close(leg.reviewHistory);
    if (leg.role === "control") {
      this.providerUsage?.controlClosed(leg, code === CONNECTOR_CLOSE_REVOKED_CODE);
      this.onDiagnostic(JSON.stringify({ action: "control-close", nodeId: leg.nodeId,
        legId: leg.id.slice(0, 8), code: code ?? null, initiator }));
    }
    for (const controller of leg.spawnRelays.values()) controller.abort();
    this.legs.delete(leg);
    const nodeId = leg.nodeId;
    this.corpusPublication?.legClosed(nodeId, leg);
    this.corpusReads?.legClosed(leg);
    this.appAgent?.disconnected(leg);
    this.agentProfiles?.retire(leg);
    this.authority?.legGone(nodeId, leg);
    if (leg.role === "control" && this.connections.get(nodeId)?.leg === leg) {
      this.connections.delete(nodeId);
      const lastCalibration = leg.reviewCapacity?.lastCalibration;
      if (lastCalibration !== undefined) this.disconnectedReviewCalibrations.set(nodeId, lastCalibration);
      const fleetSettings = this.lastFleetSettings.get(nodeId);
      if (fleetSettings !== undefined) {
        this.lastFleetSettings.set(nodeId, { ...fleetSettings, freshness: "stale" });
      }
      const harness = this.lastHarness.get(nodeId);
      if (harness !== undefined) {
        this.lastHarness.set(nodeId, { ...harness, freshness: "stale" });
      }
      this.machineFeedSource(nodeId).disconnected("connector control connection closed", "control");
      if (nodeId === this.canonicalCorpusNodeId) this.feedConsumer?.restateStatuses(this.feedConsumer.availability().keys(), false, nodeId);
      // Only this machine's observations: another machine's legs are still up. Each failure is
      // isolated because a subscriber that throws must not keep the rest from being told.
      for (const entry of this.targetsForMachine(nodeId)) {
        this.failTarget(entry, "machine-lost", `machine ${nodeId} control connection closed`);
      }
      this.onHarnessInputChange();
    }
    const bridge = leg.bridge;
    if (bridge === undefined) {
      return;
    }
    // Only while this leg is still the one carrying it; a replaced leg's close arrives late.
    const entry = this.targetsByObservationId.get(bridge.baseObservationId);
    if (entry !== undefined && bridge.isBoundTo(leg)) {
      bridge.unbind();
      this.failTarget(entry, "leg-lost", "session connection closed");
    }
  }

  /** Every target this machine owns: the set affected when a control leg is lost or restored. */
  private targetsForMachine(nodeId: string): TargetEntry[] {
    return [...this.targetsByObservationId.values()].filter(
      (entry) => entry.bridge.nodeId === nodeId,
    );
  }

  private failTarget(entry: TargetEntry, kind: PaneSourceFailureKind, reason: string): void {
    // The next baseline comes from a fresh observation, and a connector that restarted numbers its
    // epochs from one, so a ring still holding the dead source's floor would refuse every one.
    entry.ring.forgetObservationEpochs();
    try {
      entry.bridge.fail(kind, reason);
    } catch (error: unknown) {
      this.onDiagnostic(
        `observation ${entry.bridge.observationId} threw while being failed`,
        error,
      );
    }
  }

  /**
   * The one checked send. ws returns silently on a CLOSING or CLOSED socket, so a send that only
   * catches a throw reports a dropped frame as delivered.
   */
  private sendOn(leg: AdmittedLeg, frame: SidecarToConnectorFrame): boolean {
    if (leg.closed || !leg.socket.isOpen()) {
      this.onDiagnostic(`connector ${leg.nodeId} leg refused a ${frame.type} because it is not open`);
      return false;
    }
    try {
      leg.socket.send(serializeFrame(frame));
      return true;
    } catch (error: unknown) {
      this.onDiagnostic(`connector ${leg.nodeId} leg could not be sent a ${frame.type}`,
        frame.type === "connector.github-token.reply" ? undefined : error);
      return false;
    }
  }

  private reviewLeg(leg: AdmittedLeg): ReviewHistoryControlLeg {
    const connections = this.connections;
    if (leg.reviewHistory !== undefined) return leg.reviewHistory;
    const current = () => leg.helloAccepted && !leg.closed && leg.role === "control" && connections.get(leg.nodeId)?.leg === leg;
    return leg.reviewHistory = {
      nodeId: leg.nodeId,
      role: "control",
      get current() { return current(); },
      get protocolVersion() { return leg.protocolVersion; },
      get judgeHistory() { return current() && leg.judgeHistoryAcknowledged ? leg.judgeHistory : undefined; },
      sender: new ReviewHistorySender({
        current: () => current() && leg.socket.isOpen(),
        bufferedBytes: () => leg.socket.bufferedBytes?.() ?? 0,
        send: async (text) => {
          if (leg.socket.sendWithReceipt !== undefined) return leg.socket.sendWithReceipt(text);
          leg.socket.send(text);
          return true;
        },
      }),
    };
  }

  private takeCorpusHelper(nodeId: string, leg: AdmittedLeg, reading: CorpusHelperReading | undefined): boolean {
    if (nodeId !== this.canonicalCorpusNodeId || this.connections.get(nodeId)?.leg !== leg) return false;
    const changed = !isDeepStrictEqual(leg.corpusHelper, reading);
    leg.corpusHelper = reading;
    return changed;
  }

  private takeMemberLaunchVersions(leg: AdmittedLeg, versions: MemberLaunchVersions | undefined): void {
    const launch = leg.memberLaunch;
    if (launch === undefined) return;
    launch.versions = versions?.fence === launch.promotedFence
      && leg.agentCliPresence?.claude !== "missing" && leg.agentCliPresence?.codex !== "missing"
      ? versions : undefined;
  }

  private takeLateLaunchModels(leg: AdmittedLeg, frame: Extract<ConnectorToSidecarFrame, { type: "connector.heartbeat" }>, currentControl: boolean): boolean {
    if (!currentControl) return false;
    const report = frame.launchModels;
    const previous = leg.launchModels;
    const merged = {
      ...previous,
      ...(leg.geminiKind !== true || report?.gemini === undefined ? {} : { gemini: report.gemini }),
      ...(report?.muse === undefined ? {} : { muse: report.muse }),
    };
    if (frame.museCatalogWithdrawn === true && report?.muse === undefined) {
      leg.museCatalogWithdrawn = true;
      delete merged.muse;
    }
    const models = Object.keys(merged).length === 0 ? undefined : merged;
    const previousRoutes = leg.geminiRouteModels;
    const nextRoutes = frame.geminiRouteModels ?? (frame.geminiRouteModelsWithdrawn === true ? undefined : previousRoutes);
    if (isDeepStrictEqual(previous, models) && isDeepStrictEqual(previousRoutes, nextRoutes)) return false;
    leg.launchModels = models;
    leg.geminiRouteModels = nextRoutes;
    return true;
  }

  private takeHeartbeat(
    nodeId: string,
    leg: AdmittedLeg,
    frame: Extract<ConnectorToSidecarFrame, { type: "connector.heartbeat" }>,
  ): void {
    // Settings belong to the current control leg; a session or replaced leg cannot claim the machine's apply.
    const currentControl = leg.role === "control" && this.connections.get(nodeId)?.leg === leg;
    const launchStatusBefore = {
      launchRoutes: leg.launchRoutes,
      launchEnvironment: leg.launchEnvironment,
    };
    const presenceBefore = leg.agentCliPresence;
    const modelsChanged = this.takeLateLaunchModels(leg, frame, currentControl);
    const helperChanged = this.takeCorpusHelper(nodeId, leg, frame.corpusHelper);
    if (currentControl) {
      this.takeGatewayHealth(leg, frame.gatewayHealth);
      leg.gatewaysMovingHeard = frame.gatewaysMovingHeard === true;
      this.takeLaneCredentials(leg, frame.laneCredentials);
      leg.reviewCredentials = frame.reviewCredentials === undefined ? undefined : {
        readings: frame.reviewCredentials, receivedAt: performance.now(),
      };
      leg.agentCliPresence = agentKindReportForPeer(frame.agentCliPresence, leg.geminiKind === true);
      this.takeMemberLaunchVersions(leg, frame.memberLaunchVersions);
    }
    const settingsBefore = this.lastFleetSettings.get(nodeId);
    const slashRevisionBefore = leg.slashCommands?.revision;
    if (currentControl && frame.slashCommands !== undefined) leg.slashCommands = agentKindReportForPeer(frame.slashCommands, leg.geminiKind === true);
    const harnessUpdated = currentControl && (frame.harness !== undefined || leg.harness !== undefined);
    if (harnessUpdated) {
      leg.harness = frame.harness;
      this.lastHarness.set(nodeId, { report: frame.harness, freshness: "current" });
    }
    if (leg.managedRouteCheck === 1) leg.managedRoutes = frame.managedRoutes;
    if (frame.launchRoutes !== undefined) {
      leg.launchRoutes = agentKindReportForPeer(frame.launchRoutes, leg.geminiKind === true);
    }
    if (frame.launchEnvironment !== undefined) {
      leg.launchEnvironment = frame.launchEnvironment;
    }
    if (currentControl && frame.fleetSettings !== undefined) {
      leg.fleetSettings = frame.fleetSettings;
      this.lastFleetSettings.set(nodeId, frame.fleetSettings);
    }
    // Every leg of a machine reads the same key file, so any of them may report it, as with launch routes.
    if (frame.gatewayKey !== undefined) this.onGatewayKeyReport?.(nodeId, frame.gatewayKey);
    if (frame.roles !== undefined) this.onRoleReports?.(nodeId, frame.roles);
    if (currentControl && frame.corpusTools !== undefined) this.onCorpusTools?.(nodeId, frame.corpusTools);
    this.acknowledgeHeartbeatWithMoveHint(leg, frame, currentControl);
    if (currentControl && (modelsChanged || !isDeepStrictEqual(presenceBefore, leg.agentCliPresence)
      || slashRevisionBefore !== leg.slashCommands?.revision || launchStatusChanged(launchStatusBefore, leg)
      || !isDeepStrictEqual(settingsBefore, this.lastFleetSettings.get(nodeId))
      || helperChanged)) {
      this.feedConsumer?.republishStatus(nodeId);
    }
    if (harnessUpdated) this.onHarnessInputChange();
    this.corpusPublication?.heartbeat(nodeId, leg, frame.corpusPublication);
  }

  private signInPairFields(caller: AdmittedLeg, request: SignInPairRequest | undefined): {
    signInPairSupported?: true; signInPairReply?: SignInPairReply;
  } {
    const provision = this.signInPair;
    if (provision === undefined || !this.currentPairLeg(caller)) return {};
    if (request === undefined) return { signInPairSupported: true };
    const unavailable = { signInPairSupported: true, signInPairReply: { version: 1, status: "unavailable" } } as const;
    const [firstNodeId, secondNodeId] = provision.pair;
    const peerNodeId = caller.nodeId === firstNodeId ? secondNodeId : caller.nodeId === secondNodeId ? firstNodeId : undefined;
    if (request.peerNodeId !== peerNodeId || peerNodeId === caller.nodeId) return unavailable;
    const peer = this.connections.get(peerNodeId)?.leg;
    if (peer === undefined || !this.currentPairLeg(peer)) return unavailable;
    let snapshot: RegistrySnapshot | undefined;
    try { snapshot = provision.readCommittedRegistry(); }
    catch { return unavailable; }
    if (!this.isCommittedPairLeg(caller, snapshot) || !this.isCommittedPairLeg(peer, snapshot)) return unavailable;
    const callerMember = { nodeId: caller.nodeId, generation: caller.credentialGeneration, controlIncarnation: caller.id };
    const peerMember = { nodeId: peer.nodeId, generation: peer.credentialGeneration, controlIncarnation: peer.id };
    return { signInPairSupported: true, signInPairReply: {
      version: 1, status: "current",
      members: caller.nodeId === firstNodeId ? [callerMember, peerMember] : [peerMember, callerMember],
    } };
  }

  private currentPairLeg(leg: AdmittedLeg): boolean {
    return leg.role === "control" && leg.helloAccepted && !leg.closed && leg.socket.isOpen()
      && this.connections.get(leg.nodeId)?.leg === leg;
  }

  private isCommittedPairLeg(leg: AdmittedLeg, snapshot: RegistrySnapshot | undefined): boolean {
    return snapshot?.admitted.some(member => member.nodeId === leg.nodeId
      && member.credentialGeneration === leg.credentialGeneration) === true;
  }

  private acknowledgeHeartbeat(
    leg: AdmittedLeg, frame: Extract<ConnectorToSidecarFrame, { type: "connector.heartbeat" }>, currentControl: boolean, moveQuestion = false,
  ): void {
    if (currentControl && frame.machineLoad !== undefined && frame.machineLoad.sequence > (leg.machineLoad?.sample.sequence ?? 0)) {
      leg.machineLoad = { sessionId: leg.id, sample: frame.machineLoad, receivedAt: performance.now() };
    }
    const laneCalibrationReceipt = currentControl && leg.laneCalibrationNegotiated === true
      ? leg.laneCalibration?.receive(leg.nodeId, frame.nonce, frame.laneCalibration) : undefined;
    const reviewProbe = currentControl && frame.reviewCapacityProbe === true;
    const reviewCapacityReceipt = currentControl && leg.reviewCapacityNegotiated === true && frame.reviewCapacity !== undefined
      ? leg.reviewCapacity?.receive(frame.reviewCapacity) : undefined;
    const fleetDefaults = currentControl ? this.fleetDefaultsFor?.(leg.nodeId) : undefined;
    const endedMove = currentControl && frame.openMove !== undefined ? this.endedMove?.(frame.openMove) : undefined;
    // The application echo distinguishes a live sidecar from an edge holding a socket over a dead origin leg (CAI-1873).
    if (currentControl && frame.resetAccountIds === true) leg.resetAccountIds = true;
    const sendHeartbeat = (providerUsage?: ProviderUsageEcho) => this.sendOn(leg, {
      type: "connector.heartbeat.ack",
      nonce: frame.nonce,
      ...(currentControl ? { resetAccountIds: true as const } : {}),
      ...this.tellMove(leg),
      ...(endedMove === undefined ? {} : { endedMove }),
      ...(moveQuestion ? { moveQuestion: true } : {}),
      ...this.signInPairFields(leg, frame.signInPairRequest),
      ...(currentControl ? { laneCalibrationSupported: true } : {}),
      ...(laneCalibrationReceipt === undefined ? {} : { laneCalibrationReceipt }),
      ...(reviewProbe ? { reviewCapacitySupported: true } : {}),
      ...(reviewCapacityReceipt === undefined ? {} : { reviewCapacityReceipt }),
      ...(providerUsage === undefined ? {} : { providerUsage }),
      ...(fleetDefaults === undefined || (leg.fleetSettings?.appliedVersion === fleetDefaults.version
        && leg.fleetSettings.freshness === "current" && leg.fleetSettings.error === undefined)
        ? {}
        : { fleetDefaults }),
    });
    const heartbeatSent = currentControl && this.providerUsage !== undefined
      ? this.providerUsage.heartbeat(leg, frame.nonce, frame.providerUsageProbe, sendHeartbeat)
      : sendHeartbeat();
    if (currentControl && heartbeatSent) leg.laneCalibrationNegotiated = true;
    if (reviewProbe && heartbeatSent) leg.reviewCapacityNegotiated = true;
  }

  private acknowledgeHeartbeatWithMoveHint(leg: AdmittedLeg, frame: Extract<ConnectorToSidecarFrame, { type: "connector.heartbeat" }>, currentControl: boolean): void {
    const check = currentControl ? this.moveQuestionPending?.(leg.nodeId) : undefined;
    if (check === undefined) { this.acknowledgeHeartbeat(leg, frame, currentControl); return; }
    void check.then((pending) => {
      if (this.currentPairLeg(leg)) this.acknowledgeHeartbeat(leg, frame, true, pending);
    }, (error: unknown) => {
      this.onDiagnostic("Move record question unavailable", error);
      if (this.currentPairLeg(leg)) this.acknowledgeHeartbeat(leg, frame, true);
    });
  }

  private registerControlConnection(leg: AdmittedLeg): void {
    const nodeId = leg.nodeId;
    this.corpusPublication?.controlLegPromoted(nodeId, leg);
    leg.laneCalibration = new LaneCalibrationReadings(this.legIdleDeadlineMs);
    const replaced = this.connections.get(nodeId);
    leg.reviewCapacity = new ReviewCapacityReadings(this.reviewCapacityClock,
      replaced?.leg.reviewCapacity?.lastCalibration ?? this.disconnectedReviewCalibrations.get(nodeId));
    this.disconnectedReviewCalibrations.delete(nodeId);
    const fleetSettings = this.lastFleetSettings.get(nodeId);
    const settingsBecameStale = fleetSettings !== undefined && fleetSettings.freshness !== "stale";
    if (fleetSettings !== undefined) {
      this.lastFleetSettings.set(nodeId, { ...fleetSettings, freshness: "stale" });
    }
    // A connector whose hello carried no report predates it, so what an earlier one said is dropped.
    this.lastHarness.set(nodeId, { report: leg.harness, freshness: "current" });
    const statusChanged = settingsBecameStale || replaced !== undefined
      && replaced.leg !== leg
      && (!sameActionCapabilitySet(replaced.leg.capabilities, leg.capabilities)
        || leg.capabilities.includes("corpus.approval.save")
        || replaced.leg.promptAttachments !== leg.promptAttachments
        || replaced.leg.requireIdleComposer !== leg.requireIdleComposer
        || replaced.leg.guardedStop !== leg.guardedStop
        || replaced.leg.clearLine !== leg.clearLine
        || replaced.leg.museRead !== leg.museRead
        || replaced.leg.museSwitch !== leg.museSwitch
        || replaced.leg.sessionCommands !== leg.sessionCommands
        || replaced.leg.bypass !== leg.bypass
        || replaced.leg.slashCommands?.revision !== leg.slashCommands?.revision
        || !isDeepStrictEqual(replaced.leg.corpusHelper, leg.corpusHelper)
        || launchStatusChanged(replaced.leg, leg));
    this.connections.set(nodeId, {
      nodeId,
      leg,
      send: (frame) => {
        const sendable = observeFrameForLeg(leg, frame);
        if (sendable !== undefined) this.sendOn(leg, sendable);
        // Only an observe.open is withheld; failing it now spares the viewer the baseline timeout.
        else if (frame.type === "connector.observe.open") {
          this.targetsByObservationId.get(singleUseObservationBase(frame.observationId) ?? frame.observationId)
            ?.bridge.withhold(`Update ${PRODUCT_NAME} on ${nodeId}`);
        }
      },
    });
    if (replaced !== undefined && replaced.leg !== leg) this.feedConsumer?.evictSessionlessRecords(nodeId);
    if (!this.updateHeld?.() && leg.report !== undefined) this.saveMachineReport?.(nodeId, leg.credentialGeneration, leg.report);
    if (leg.roles !== undefined) this.onRoleReports?.(nodeId, leg.roles);
    this.providerUsage?.controlOpened(leg);
    this.onDiagnostic(JSON.stringify({ action: "control-admit", nodeId, legId: leg.id.slice(0, 8) }));
    this.actionDispatcher.controlAdmitted(leg, [...leg.capabilities]);
    const promotedFence = this.authority?.controlAdmitted(nodeId, leg, leg.memberLaunch?.id);
    if (leg.memberLaunch !== undefined) leg.memberLaunch.promotedFence = promotedFence;
    if (replaced !== undefined && replaced.leg !== leg) {
      this.actionDispatcher.legGone(replaced.leg, "replaced");
      // Close the predecessor before it can deliver another frame to the still-live feed.
      this.closeLeg(replaced.leg, CLOSE_NORMAL, `control connection replaced by a newer dial`);
    }
    if (statusChanged) {
      this.feedConsumer?.republishStatus(nodeId);
    }
    this.onHarnessInputChange();
    const feed = this.machineFeedSource(nodeId);
    feed.controlAdmitted(leg.id);
    feed.connected();
    // The first hello acknowledges identity before the feed identifies the control leg.
    if (leg.judgeHistory !== undefined) this.sendHelloAck(leg, this.modelGatewayFor?.() ?? leg.lastModelGateway);
    if (nodeId === this.canonicalCorpusNodeId) this.feedConsumer?.restateStatuses(this.feedConsumer.availability().keys());
    // An attach that arrived while this machine was between dials has been waiting for this leg.
    for (const entry of this.targetsForMachine(nodeId)) {
      entry.bridge.machineConnectionChanged();
    }
  }

  private routeFeedFrame(leg: AdmittedLeg, frame: ConnectorToSidecarFrame): void {
    const nodeId = leg.nodeId;
    if (this.connections.get(nodeId)?.leg !== leg) return;
    const source = this.machineFeedSource(nodeId);
    if (frame.type === "connector.feed") {
      try {
        source.deliver(frame.event, leg.geminiKind === true, leg.directorRole === true);
      } catch (error: unknown) {
        this.onDiagnostic(`connector ${nodeId} sent a feed event the parser refused`, error);
      }
      return;
    }
    if (frame.type === "connector.feed.status") {
      if (frame.status === "feed-unavailable") {
        source.disconnected(frame.reason ?? "connector reported the daemon feed unavailable");
        return;
      }
      source.feedAvailable();
    }
  }

  /** Resolves an observation (current or an earlier open) only when the leg's own credential owns it. */
  private ownedBridge(
    observationId: string,
    leg: AdmittedLeg,
    action: string,
  ): ObservationBridge | undefined {
    const bridge = this.targetsByObservationId.get(singleUseObservationBase(observationId) ?? observationId)?.bridge;
    if (bridge === undefined) {
      this.refuse(leg, `no observation ${observationId} to ${action}`, "unknown observation");
      return undefined;
    }
    if (bridge.nodeId !== leg.nodeId) {
      this.refuse(
        leg,
        `machine ${leg.nodeId} may not ${action} observation ${observationId}, which machine ${bridge.nodeId} owns`,
        "observation on another machine",
      );
      return undefined;
    }
    return bridge;
  }

  private refuse(leg: AdmittedLeg, diagnosticReason: string, wireReason = diagnosticReason): void {
    this.onDiagnostic(`connector ${leg.nodeId} refused: ${diagnosticReason}`);
    this.closeLeg(leg, CLOSE_PROTOCOL_VIOLATION, wireReason);
  }

  private routeFrame(
    bridge: ObservationBridge,
    frame: Extract<ConnectorToSidecarFrame, { type: "connector.frame" }>,
  ): void {
    bridge.acceptFrame({
      observationEpoch: frame.observationEpoch,
      sequence: frame.sequence,
      full: frame.full,
      geometry: frame.geometry,
      bytes: new Uint8Array(Buffer.from(frame.data, "base64")),
      ...(frame.epochReason === undefined ? {} : { epochReason: frame.epochReason }),
    });
  }
}

/** Viewers that expect different terminals never share a stream. */
function targetKeyOf({ nodeId, sessionId, paneId, expectedTerminalId }: PaneSourceTarget): string {
  return `${nodeId} ${sessionId} ${paneId} ${expectedTerminalId ?? ""}`;
}

/** An older connector ignores an expected terminal and would stream whatever holds the pane, so it is not asked. */
export function observeFrameForLeg(leg: Readonly<{ terminals?: true }>, frame: SidecarToConnectorFrame): SidecarToConnectorFrame | undefined {
  return frame.type === "connector.observe.open" && frame.expectedTerminalId !== undefined && leg.terminals !== true ? undefined : frame;
}

export function sendActionOnLeg(
  leg: UplinkActionLeg & Readonly<{ socket: UplinkLegSocket; geminiKind?: true | undefined }>,
  frame: ConnectorActionRequestFrame,
  beforeSend?: () => ActionSendRefusal | undefined,
): UplinkActionTransportResult {
  if (!leg.socket.isOpen()) {
    return { sent: false, reason: "socket-not-open" };
  }
  try {
    const serialized = serializeFrame(actionForPeer(frame, leg.geminiKind === true));
    const refusal = beforeSend?.();
    if (refusal !== undefined) return { sent: false, reason: refusal };
    leg.socket.send(serialized);
    return { sent: true };
  } catch {
    // ws 8.21.3 throws during frame construction before its single net.Socket.write.
    return { sent: false, reason: "send-failed" };
  }
}

function actionForPeer(frame: ConnectorActionRequestFrame, knowsGemini: boolean): ConnectorActionRequestFrame {
  const captureForPeer = <Capture extends { agentKind: SupportedAgentKind | "unknown" }>(
    capture: Capture,
  ) => ({ ...capture, agentKind: agentKindForPeer(capture.agentKind, knowsGemini, "unknown" as const) });
  if (frame.action === "pane.processes") {
    return { ...frame, payload: captureForPeer(frame.payload) };
  }
  if (frame.action === "pane.close" && frame.payload.processCapture !== undefined) {
    return { ...frame, payload: { ...frame.payload, processCapture: captureForPeer(frame.payload.processCapture) } };
  }
  return frame;
}

/**
 * Bounded and non-throwing, so one leg's refusal to close can skip neither the next leg nor the
 * termination backstop that follows them. The reason is cut to what a close frame carries.
 */
function releaseUplinkSocket(
  socket: UplinkLegSocket,
  code: number,
  reason: string,
  nodeId: string,
  onDiagnostic: UplinkDiagnostic,
): void {
  const wireReason = boundCloseReason(reason);
  if (wireReason !== reason) {
    onDiagnostic(`connector ${nodeId} leg closing: ${reason}`);
  }
  try {
    socket.close(code, wireReason);
    return;
  } catch (error: unknown) {
    onDiagnostic(`connector ${nodeId} leg refused its close`, error);
  }
  try {
    socket.terminate();
  } catch (error: unknown) {
    onDiagnostic(`connector ${nodeId} leg could not be terminated either`, error);
  }
}

/** Whether the transport reported quiet before the deadline, rather than how long it took. */
/**
 * Whether a step of the shutdown finished inside the deadline. A transport that throws has not
 * finished, which is the same answer the deadline would give, and either way the shutdown goes on.
 */
async function settledWithin(step: () => Promise<void>, deadlineMs: number): Promise<boolean> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<false>((resolve) => {
    deadlineTimer = setTimeout(() => resolve(false), deadlineMs);
  });
  try {
    // A thunk, not a promise: a transport that throws before it returns one is the same answer as
    // one that rejects, and taking the promise as an argument would let that throw escape instead.
    const settled = Promise.resolve()
      .then(step)
      .then(() => true)
      .catch(() => false);
    return await Promise.race([settled, expiry]);
  } finally {
    clearTimeout(deadlineTimer);
  }
}

async function quietWithin(
  transport: UplinkTransport,
  deadlineMs: number,
  onDiagnostic: UplinkDiagnostic,
): Promise<boolean> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<false>((resolve) => {
    // Deliberately not unref'd: this timer is the bound. Unreferenced, a process whose loop is
    // otherwise idle drains before it can fire, and close() is left waiting on a race neither side
    // can now win. The finally below is what keeps it from outliving the race.
    deadlineTimer = setTimeout(() => resolve(false), deadlineMs);
  });
  try {
    // A transport that throws on being asked has not gone quiet, which is the answer the deadline
    // would have given anyway; rejecting here would poison the server's cached close run.
    const quiet = Promise.resolve()
      .then(() => transport.whenQuiet())
      .then(() => true)
      .catch((error: unknown) => {
        onDiagnostic("the uplink transport threw while it was asked whether it had gone quiet", error);
        return false;
      });
    return await Promise.race([quiet, expiry]);
  } finally {
    clearTimeout(deadlineTimer);
  }
}

/**
 * The sink of last resort for a diagnostic whose own failure must not become its caller's. It is
 * never re-entered, because the only thing left to report a reporting failure to is itself.
 */
function guardDiagnostic(onDiagnostic: UplinkDiagnostic): UplinkDiagnostic {
  return (message, error) => {
    try {
      onDiagnostic(message, error);
    } catch {
      return;
    }
  };
}

/** The request path without its query, which is what the upgrade check compares. */
function pathOf(requestUrl: string): string {
  const separatorIndex = requestUrl.indexOf("?");
  return separatorIndex === -1 ? requestUrl : requestUrl.slice(0, separatorIndex);
}

function authorizeUpgrade(
  request: IncomingMessage,
  verifier: MachineCredentialVerifier,
  onRevoked: (secret: string) => void,
): MachineAdmission {
  // Exact, not a prefix: /connectorXYZ is a different endpoint and must not authenticate here.
  if (request.url === undefined || pathOf(request.url) !== CONNECTOR_UPLINK_PATH) {
    return { kind: "unknown" };
  }
  return authorizeMachineCredential(request, verifier, onRevoked);
}

/** A lane dial names exactly the lane path: no query, trailing slash or encoded form (CAI-3275). */
function isLaneUpgrade(request: IncomingMessage): boolean {
  return request.url === LANE_UPLINK_PATH;
}

/** A lane authenticates by its machine credential alone; a browser passphrase beside it is refused. */
function authorizeLane(request: IncomingMessage, verifier: MachineCredentialVerifier): MachineAdmission {
  const protocolHeader = request.headers["sec-websocket-protocol"];
  const protocols = typeof protocolHeader === "string" ? protocolHeader.split(",").map((protocol) => protocol.trim()) : [];
  if (protocols.some((protocol) => protocol.startsWith(SIDECAR_TOKEN_SUBPROTOCOL_PREFIX))) {
    return { kind: "unknown" };
  }
  return authorizeMachineCredential(request, verifier);
}

function authorizeMachineCredential(
  request: IncomingMessage,
  verifier: MachineCredentialVerifier,
  onRevoked?: (secret: string) => void,
): MachineAdmission {
  if (verifier.availability() !== "available") {
    return { kind: "unavailable" };
  }
  if (request.headers.authorization !== undefined) {
    return { kind: "unknown" };
  }
  const protocolHeader = request.headers["sec-websocket-protocol"];
  if (typeof protocolHeader !== "string") {
    return { kind: "unknown" };
  }
  const protocols = protocolHeader.split(",").map((protocol) => protocol.trim());
  if (protocols.filter((protocol) => protocol === SIDECAR_AUTH_SUBPROTOCOL).length !== 1) {
    return { kind: "unknown" };
  }
  const presented = protocols
    .map((protocol) => decodeMachineSubprotocol(protocol))
    .filter((secret): secret is string => secret !== undefined);
  const [presentedSecret] = presented;
  if (presented.length !== 1 || presentedSecret === undefined) {
    return { kind: "unknown" };
  }
  const admission = verifier.resolve(presentedSecret);
  if (admission.kind === "revoked") onRevoked?.(presentedSecret);
  return admission;
}

/** The one adapter between a ws socket and the leg contract the uplink is written against. */
export function uplinkLegFromWebSocket(socket: WebSocket, privateTransport = false): UplinkLegSocket {
  return {
    ...(privateTransport ? { privateTransport: true as const } : {}),
    isOpen: () => socket.readyState === socket.OPEN,
    bufferedBytes: () => socket.bufferedAmount,
    send: (text) => {
      socket.send(text);
    },
    sendWithReceipt: (text) => new Promise((resolve) => {
      socket.send(text, (error) => resolve(error === undefined || error === null));
    }),
    close: (code, reason) => {
      socket.close(code, reason);
    },
    terminate: () => {
      socket.terminate();
    },
    onMessage: (listener) => {
      socket.on("message", (data: RawData) => listener(decodeSocketText(data)));
    },
    onClose: (listener) => {
      socket.on("close", (code) => listener(code));
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
  };
}

/**
 * Ends a refused upgrade gracefully, so the whole response reaches the peer before the FIN rather
 * than racing a reset. The HTTP server allows half-open sockets, so a peer that never closes its
 * side is destroyed at the deadline instead of lingering.
 */
function refuseUpgrade(socket: Duplex, response: string): void {
  const deadline = setTimeout(() => socket.destroy(), REFUSED_UPGRADE_DEADLINE_MS);
  deadline.unref();
  socket.once("close", () => clearTimeout(deadline));
  // The server hands an upgrade socket over without its own error listener, so a peer reset after
  // the refusal would otherwise be an uncaught exception.
  socket.on("error", () => socket.destroy());
  socket.end(response);
}

function receiptUpgradeResponse(
  admission: MachineAdmission,
  lookup: RevokeReceiptLookup | undefined,
  onDiagnostic: UplinkDiagnostic,
): string {
  if (lookup !== undefined && "receipt" in lookup) {
    onDiagnostic(JSON.stringify({ action: "self-revoke-receipt", lookup: "hit" }));
    return revokedUpgradeResponse(lookup.receipt);
  }
  const check = lookup?.check ?? (admission.kind === "admitted" ? "not-revoked" : admission.kind === "unavailable" ? "unavailable" : "secret");
  onDiagnostic(JSON.stringify({ action: "self-revoke-receipt", lookup: "miss", check, admission: admission.kind }));
  return REVOKED_UPGRADE_RESPONSE;
}

function admissionRefusal(admission: Exclude<MachineAdmission, { kind: "admitted" }>, revokedResponse: string): string {
  if (admission.kind === "unavailable") return UNAVAILABLE_UPGRADE_RESPONSE;
  if (admission.kind === "revoked") return revokedResponse;
  return FORBIDDEN_UPGRADE_RESPONSE;
}

function upgradeMemberQualification(
  request: IncomingMessage,
  target: string,
  socket: Duplex,
  head: Buffer,
  server: WebSocketServer,
  admitted: Extract<MachineAdmission, { kind: "admitted" }>,
  qualify: NonNullable<UplinkTransportOptions["qualifyMember"]>,
  onDiagnostic: UplinkDiagnostic,
): void {
  let launch: MemberLaunchExpectation | null;
  try { launch = readMemberQualificationTarget(target); }
  catch {
    onDiagnostic("Member qualification refused: invalid readiness query");
    refuseUpgrade(socket, BAD_REQUEST_UPGRADE_RESPONSE);
    return;
  }
  let answer: MemberQualification | undefined;
  try { answer = qualify(admitted.nodeId, admitted.credentialGeneration, launch); }
  catch (error: unknown) { onDiagnostic("Member qualification unavailable", error); }
  answerOnce(request, socket, head, server, answer);
}

/** One answer and the close, so the caller never holds a leg. No answer refuses the dial as unavailable. */
function answerOnce(request: IncomingMessage, socket: Duplex, head: Buffer, server: WebSocketServer, answer: MemberQualification | RoleFaultReply | undefined): void {
  if (answer === undefined) { refuseUpgrade(socket, UNAVAILABLE_UPGRADE_RESPONSE); return; }
  const text = JSON.stringify(answer);
  server.handleUpgrade(request, socket, head, (webSocket) => {
    webSocket.on("error", () => webSocket.terminate());
    webSocket.send(text, (error) => {
      if (error) webSocket.terminate();
      else webSocket.close(CLOSE_NORMAL);
    });
  });
}

function answerRoleFault(
  request: IncomingMessage, socket: Duplex, head: Buffer, server: WebSocketServer, nodeId: string,
  onRoleFault: NonNullable<UplinkTransportOptions["onRoleFault"]>, onDiagnostic: UplinkDiagnostic,
): void {
  const report = readRoleFaultTarget(request.url ?? "");
  if (report === undefined) {
    onDiagnostic("Role fault report refused: invalid query");
    refuseUpgrade(socket, BAD_REQUEST_UPGRADE_RESPONSE);
    return;
  }
  let reply: RoleFaultReply | undefined;
  try { reply = onRoleFault(nodeId, report); }
  catch (error: unknown) { onDiagnostic("Role fault report not saved", error); }
  answerOnce(request, socket, head, server, reply);
}

/** One question to a machine of a move and its one answer, on a socket that then closes. */
async function answerMoveRecord(
  request: IncomingMessage, socket: Duplex, head: Buffer, server: WebSocketServer, nodeId: string,
  moveRecord: MoveRecordRoute, onDiagnostic: UplinkDiagnostic, stillAdmitted: () => boolean,
): Promise<void> {
  const reset = () => socket.destroy();
  socket.on("error", reset);
  const params = new URLSearchParams((request.url ?? MOVE_RECORD_PATH).split("?", 2)[1]);
  let turn: MoveRecordTurn | undefined;
  try { turn = await moveRecord(nodeId, params.has(MOVE_PROGRAM_REPORT_PARAMETER)); }
  catch (error) {
    onDiagnostic("Move record question unavailable", error);
    refuseUpgrade(socket, UNAVAILABLE_UPGRADE_RESPONSE);
    return;
  }
  if (turn === undefined || !stillAdmitted()) { refuseUpgrade(socket, FORBIDDEN_UPGRADE_RESPONSE); return; }
  const { message, take, awaitsReply } = turn;
  server.handleUpgrade(request, socket, head, (webSocket) => {
    socket.off("error", reset);
    webSocket.on("error", () => webSocket.terminate());
    const silent = setTimeout(() => webSocket.terminate(), MOVE_ANSWER_WITHIN_MILLISECONDS);
    silent.unref();
    webSocket.once("close", () => clearTimeout(silent));
    webSocket.once("message", (data: RawData) => {
      if (!stillAdmitted()) { webSocket.terminate(); return; }
      void take(decodeSocketText(data), stillAdmitted).then((reply) => {
        if (reply !== undefined) webSocket.send(JSON.stringify(reply));
        webSocket.close(CLOSE_NORMAL);
      }, (error: unknown) => {
        onDiagnostic("Move record answer not saved", error);
        webSocket.terminate();
      });
    });
    webSocket.send(JSON.stringify(message), (error) => {
      if (error) webSocket.terminate();
      else if (message.question === null && !awaitsReply) webSocket.close(CLOSE_NORMAL);
    });
  });
}

/** Asks for the credential twice: it can be revoked while the move's files are read. */
async function upgradeMovePipe(
  request: IncomingMessage, socket: Duplex, head: Buffer, server: WebSocketServer, authorize: () => MachineAdmission,
  { movePipe, admitMovePipe, onDiagnostic }: Pick<UplinkTransportOptions, "movePipe" | "admitMovePipe" | "onDiagnostic">,
): Promise<void> {
  const reset = () => socket.destroy();
  socket.on("error", reset);
  const refuse = (admission: Exclude<MachineAdmission, { kind: "admitted" }>) => {
    onDiagnostic(`move pipe: refused a machine: its credential is ${admission.kind}`);
    refuseUpgrade(socket, admissionRefusal(admission, REVOKED_UPGRADE_RESPONSE));
  };
  const first = authorize();
  if (first.kind !== "admitted") { refuse(first); return; }
  let join: JoinMovePipe | undefined;
  try { join = await movePipe?.(first.nodeId, request.headers[MOVE_PIPE_KEY_HEADER]); }
  catch (error: unknown) {
    onDiagnostic("Move pipe unavailable", error);
    refuseUpgrade(socket, UNAVAILABLE_UPGRADE_RESPONSE);
    return;
  }
  const admitted = authorize();
  if (admitted.kind !== "admitted") { refuse(admitted); return; }
  const isStillAdmitted = () => {
    const now = authorize();
    return now.kind === "admitted" && now.credentialGeneration === admitted.credentialGeneration;
  };
  // One answer for a third machine, a closed move and a wrong key; the pipe's log line says which it was.
  if (join === undefined) { refuseUpgrade(socket, FORBIDDEN_UPGRADE_RESPONSE); return; }
  const taken = join;
  server.handleUpgrade(request, socket, head, (webSocket) => {
    socket.off("error", reset);
    webSocket.on("error", () => undefined);
    admitMovePipe(admitted.nodeId, admitted.credentialGeneration, webSocket, (joined, revoked) => { taken(joined, revoked, isStillAdmitted); });
  });
}

function upgradeLane(
  request: IncomingMessage, socket: Duplex, head: Buffer, servers: Readonly<{ plain: WebSocketServer; profile: WebSocketServer }>,
  admitted: Readonly<{ nodeId: string; credentialGeneration: number }>, admitLane: NonNullable<UplinkTransportOptions["admitLane"]>,
): void {
  const requested = request.headers["sec-websocket-protocol"];
  const profile = typeof requested === "string" && requested.split(",").some((value) => value.trim() === LANE_PROFILE_SUBPROTOCOL);
  (profile ? servers.profile : servers.plain).handleUpgrade(request, socket, head, (webSocket) => {
    webSocket.on("error", () => undefined);
    admitLane(admitted.nodeId, admitted.credentialGeneration, webSocket);
  });
}

async function startHttpUplinkTransport(
  options: UplinkTransportOptions,
): Promise<UplinkTransport> {
  const joinDetails = options.joinDestination === undefined ? undefined : joinDetailsBody(options.joinDestination, options.hostNumber);
  const httpServer = createServer((request, response) => {
    if (options.updateHeld?.()) { response.writeHead(503).end("uplink server is still starting"); return; }
    if (joinDetails !== undefined && request.method === "GET" && request.url !== undefined && pathOf(request.url) === JOIN_DETAILS_PATH) {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(joinDetails);
      return;
    }
    response.writeHead(404).end();
  });
  const webSocketServer = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      protocols.has(SIDECAR_AUTH_SUBPROTOCOL) ? SIDECAR_AUTH_SUBPROTOCOL : false,
  });
  // Lane sockets carry browser-protocol frames, so they keep the browser's frame limit.
  const laneWebSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_FRAME_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(SIDECAR_AUTH_SUBPROTOCOL) ? SIDECAR_AUTH_SUBPROTOCOL : false,
  });
  const profileWebSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PROFILE_FRAME_BYTES,
    handleProtocols: (protocols) => protocols.has(LANE_PROFILE_SUBPROTOCOL) ? LANE_PROFILE_SUBPROTOCOL : false,
  });
  const pipeWebSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MOVE_PIPE_MESSAGE_BYTES,
    handleProtocols: (protocols) => protocols.has(SIDECAR_AUTH_SUBPROTOCOL) ? SIDECAR_AUTH_SUBPROTOCOL : false,
  });
  let admitting = true;
  let pipeWebSocketServerClosed: Promise<void> | undefined;
  let webSocketServerClosed: Promise<void> | undefined;
  let laneWebSocketServerClosed: Promise<void> | undefined;
  let profileWebSocketServerClosed: Promise<void> | undefined;
  let httpServerClosed: Promise<void> | undefined;
  const authorizeOnce = (request: IncomingMessage): MachineAdmission => {
    if (!admitting) return { kind: "unavailable" };
    try { return authorizeLane(request, options.verifier); }
    catch (error: unknown) {
      options.onDiagnostic("a move connection was refused after its authorization threw", error);
      return { kind: "unavailable" };
    }
  };
  /** Takes the paths that decide on admission themselves. */
  const upgradeSelfAdmitting = (path: string | undefined, request: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    if (options.updateHeld?.() && (!directLoopbackRequest(request) || (path !== CONNECTOR_UPLINK_PATH && path !== LANE_UPLINK_PATH))) {
      refuseUpgrade(socket, UNAVAILABLE_UPGRADE_RESPONSE);
      return true;
    }
    if (options.moveRecordOnly && path !== MOVE_RECORD_PATH) { refuseUpgrade(socket, FORBIDDEN_UPGRADE_RESPONSE); return true; }
    if (path === JOIN_UPLINK_PATH) { join.upgrade(request, socket, head); return true; }
    if (path !== MOVE_PIPE_PATH || options.movePipe === undefined) return false;
    void upgradeMovePipe(request, socket, head, pipeWebSocketServer, () => authorizeOnce(request), options);
    return true;
  };
  httpServer.on("upgrade", (request, socket, head) => {
    const target = request.url;
    const path = target === undefined ? undefined : pathOf(target);
    if (upgradeSelfAdmitting(path, request, socket, head)) return;
    const qualifyMember = path === MEMBER_QUALIFICATION_PATH ? options.qualifyMember : undefined;
    const onRoleFault = path === ROLE_FAULT_PATH ? options.onRoleFault : undefined;
    const moveRecord = path === MOVE_RECORD_PATH ? options.moveRecord : undefined;
    const admitLane = options.admitLane;
    const lane = admitLane !== undefined && isLaneUpgrade(request);
    let admission: MachineAdmission;
    const credentialOnly = lane || qualifyMember !== undefined || onRoleFault !== undefined || moveRecord !== undefined;
    const receiptRequest = credentialOnly ? undefined : request.headers[SELF_REVOKE_REQUEST_HEADER];
    let lookup: RevokeReceiptLookup | undefined;
    try {
      // Anyone who can reach the port reaches this handler, so an exception escaping it is an
      // unauthenticated caller stopping the sidecar. Whatever went wrong, the dial is not admitted.
      admission = !admitting
        ? { kind: "unavailable" }
        : credentialOnly ? authorizeLane(request, options.verifier) : authorizeUpgrade(request, options.verifier, (secret) => {
          if (receiptRequest !== undefined) lookup = options.revokeReceipt(secret, receiptRequest);
        });
    } catch (error: unknown) {
      options.onDiagnostic("a connector upgrade was refused after its authorization threw", error);
      admission = { kind: "unavailable" };
    }
    const revokedResponse = receiptRequest === undefined ? REVOKED_UPGRADE_RESPONSE
      : receiptUpgradeResponse(admission, lookup, options.onDiagnostic);
    if (admission.kind !== "admitted") {
      refuseUpgrade(socket, admissionRefusal(admission, revokedResponse));
      return;
    }
    const admitted = admission;
    if (qualifyMember !== undefined && target !== undefined) {
      // A probe never enters leg admission, where even a hello can change gateway state.
      upgradeMemberQualification(request, target, socket, head, webSocketServer, admitted, qualifyMember, options.onDiagnostic);
      return;
    }
    if (onRoleFault !== undefined) {
      answerRoleFault(request, socket, head, webSocketServer, admitted.nodeId, onRoleFault, options.onDiagnostic);
      return;
    }
    if (moveRecord !== undefined) {
      void answerMoveRecord(request, socket, head, laneWebSocketServer, admitted.nodeId, moveRecord, options.onDiagnostic, () => {
          const current = authorizeOnce(request);
          return current.kind === "admitted" && current.nodeId === admitted.nodeId && current.credentialGeneration === admitted.credentialGeneration;
        });
      return;
    }
    if (lane && admitLane !== undefined) {
      upgradeLane(request, socket, head, { plain: laneWebSocketServer, profile: profileWebSocketServer }, admitted, admitLane);
      return;
    }
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      options.admit(
        admitted.nodeId,
        admitted.credentialGeneration,
        uplinkLegFromWebSocket(webSocket, directLoopbackRequest(request)),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.bindHost, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const join = new JoinServer({ verifier: options.verifier, store: options.pendingJoins,
    ...(options.joinBucket === undefined ? {} : { bucket: options.joinBucket }),
    responses: { denied: FORBIDDEN_UPGRADE_RESPONSE, revoked: REVOKED_UPGRADE_RESPONSE, unavailable: UNAVAILABLE_UPGRADE_RESPONSE } });
  return {
    address: () => {
      const listening = httpServer.address();
      if (listening === null || typeof listening === "string") {
        throw new Error("Connector uplink server is not listening on a network address");
      }
      return { host: listening.address, port: listening.port };
    },
    stopAdmitting: async () => {
      admitting = false;
      join.stopAdmitting();
      // The listener goes first, so a dial cannot be admitted into the wait that follows it. Both
      // callbacks report their own drain, which is what `whenQuiet` is waiting on.
      webSocketServerClosed ??= new Promise<void>((resolve) => {
        webSocketServer.close(() => resolve());
      });
      laneWebSocketServerClosed ??= new Promise<void>((resolve) => {
        laneWebSocketServer.close(() => resolve());
      });
      profileWebSocketServerClosed ??= new Promise<void>((resolve) => {
        profileWebSocketServer.close(() => resolve());
      });
      pipeWebSocketServerClosed ??= new Promise<void>((resolve) => {
        pipeWebSocketServer.close(() => resolve());
      });
      httpServerClosed ??= new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      await Promise.resolve();
    },
    whenQuiet: async () => {
      await Promise.all([
        join.whenQuiet(),
        webSocketServerClosed ?? Promise.resolve(),
        laneWebSocketServerClosed ?? Promise.resolve(),
        profileWebSocketServerClosed ?? Promise.resolve(),
        pipeWebSocketServerClosed ?? Promise.resolve(),
        httpServerClosed ?? Promise.resolve(),
      ]);
    },
    terminate: () => {
      join.terminate();
      for (const client of [...webSocketServer.clients, ...laneWebSocketServer.clients, ...profileWebSocketServer.clients, ...pipeWebSocketServer.clients]) {
        client.terminate();
      }
      httpServer.closeAllConnections();
    },
  };
}
