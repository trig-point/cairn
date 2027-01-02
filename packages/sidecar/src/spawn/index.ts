import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { GROK_MODELS_UNREAD, paidCodexModelAnswer, PAID_MODELS_UNREAD } from "../paid-codex-model.ts";
import type { AgentPaidModelReadActionPayload, AgentPaidModelReadResult } from "@cairn/contract/fleet";
import { AGENT_SWITCH_REFUSALS, CAIRN_AGENT_ID_PATTERN, SIGN_IN_START_REFUSALS, isWaitingHarness, isWaitingStartName, waitingStartName,
  type HarnessSwitchSource, type WaitingHarness, type WaitingStartAnswer } from "@cairn/contract/fleet";
import { isDeepStrictEqual } from "node:util";
import { Deadline } from "@cairn/herdr-client";
import { waitUntilBeforeDeadline } from "../connector-uplink/fence-readiness.ts";
import { startRefusalDisplay, GEMINI_GATEWAY_REFUSALS, isGeminiModelUnlistedCause, MUSE_GATEWAY_REFUSALS, sameManagedRoute, SPAWN_PERSON_GATE_REASONS, type ClaudeResumeSelection, type LaneCopyActionPayload, type ManagedRoute } from "@cairn/contract/fleet";
import { COPY_MAKE_MIN_MS, dropOwnCopy, makeOwnCopy, OWN_COPY_DEADLINE_MS, RELAY_REPLY_RESERVE_MS, REMOVAL_MIN_MS, requestAttemptId, type AskForCopy, type LaneCopyAnswer, type OwnCopy } from "./own-copy.ts";
import { OnboardingAlreadyStarted, ReservationRefused, START_RELEASED_REASON, StartAlreadyPending, StartIdUsed, StartDispatched, type LaneReservations, type LaneReservation, type OnboardingClaim, type ReadStartAttempt, type RecoveredAttempt, type SpawnReplyFields } from "./reservations.ts";
import { DESIGN_START_WAIT_MS, type ReadDecisionStart } from "../design-decision-start.ts";
import type { ResumeTicketLookup, ReadinessStartStore, RecordedStart, StartFacts, StartJudgmentAnswer, StartOutcomeName, StartVia } from "../readiness-start-store.ts";
import { reasonsLeft, type Lift, type StartReason, type StartStopsSwitch, type StopSubject } from "@cairn/contract/lifted-stops";
import { holdingReasons, ticketWaitsText, type Judgment } from "../tracked-work-judge-start.ts";
/**
 * Spawn settlement has two invariants: a pane that may hold a live agent is never closed, and every
 * possibly-live pane and daemon identity fragment appears in the spawned reply or failure message.
 * A created pane is closed only after the daemon confirms it is empty. Pending calls,
 * occupied or unknown panes, and returned identity fragments remain visible in the response.
 */
import type { ManagedLaunchSettlement, ManagedLaunchTarget } from "../feed/managed-occupancy.ts";
import {
  SUPPORTED_AGENT_KINDS,
  UNRECORDED_LAUNCH_VALUE,
  agentSpawnedSchema,
  checkAgentLaunchArgs,
  fleetParentRefToWire,
  grokModelLimits,
  isGrokAccount,
  isValidAgentName,
  parseDirectoryRelativePath,
  UNLINKABLE_PARENT_REASON,
  walkFleetGroupingParent,
  type AgentEffortLevel,
  isAgentEffortLevel,
  type AgentPermissionMode,
  type AgentRole,
  type AgentSpawnDeliveredMessage,
  type AgentSpawnMessage,
  type AgentSpawnManagedMessage,
  type AgentSpawnPendingMessage,
  type AgentSpawnPlacementMessage,
  type AgentSpawnedMessage,
  type ErrorMessage,
  type FleetParentRef,
  type LaunchRoute,
  type ServerMessage,
  type SupportedAgentKind,
} from "@cairn/contract";
import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import type {
  AgentIdentityRecordOutcome,
  AgentIdentityUnrecordedReason,
  AgentProfileIdentity,
  HelloBypass,
  ProfileSpawnRefusal,
  SpawnStartupReason,
  TrustSeedOutcome,
} from "@cairn/contract/fleet";
import { AGENT_CLI_START_REFUSAL_CODES, GATEWAY_UNREACHABLE_FAILURE, GEMINI_MODEL_MISMATCH_FAILURE, GEMINI_REFUSED_FAILURE, GEMINI_ROUTE_UNUSABLE_FAILURE, GEMINI_UNCONFIRMED_FAILURE, settlementProvesAgentGone } from "./start-refusal-codes.ts";
import { roleForAgentName, startOnlyFailure, type StartOnlyReply } from "@cairn/connector";
import { parentPlacement, placementField, rolePlacement, type IdentityRead, type StartRole, type StoredRoleRead } from "../start-placement.ts";
import { isNoAccountRefusal, type PaidKeyRefusal } from "../gateway-accounts.ts";
import { MAX_SESSION_KEYS_BYTES } from "../input/index.ts";
import type { AgentLaunchRecord } from "../feed/launch-records.ts";
export type { SupportedAgentKind } from "@cairn/contract";

export type StartedAgentState = NonNullable<AgentSpawnedMessage["startedState"]>;

export interface MachineDirectory {
  isConnected(nodeId: string): boolean;
}

export interface SpawnDirectoryResolver {
  resolve(
    nodeId: string,
    path: string,
    requester: SpawnRequester,
  ): Promise<Readonly<{ absolutePath: string }> | Readonly<{ reason: string; detail?: string }>>;
}

export type CreatedPane = Readonly<{
  paneId: string;
  terminalId: string;
  ownership: string;
  finishLaunch?: () => void;
  // The workspace the adapter owns for this spawn; cleanup closes this rather than a reported id.
  workspaceId: string;
}>;

export type StartedAgent = Readonly<{
  agentId: string;
  agentKind?: SupportedAgentKind;
  role?: AgentRole;
  // The feed condition that qualified this occurrence as started, including a live trust dialog.
  startedState: StartedAgentState;
  // Null for a starting occurrence, which the feed qualifies before any session exists.
  sessionId: string | null;
  paneId: string;
  // The launch the readiness observation named, so the acknowledgement and the feed's own
  // agent.state for that launch carry the same occurrence.
  occurrenceId: string;
  groupingStatus?: "grouped" | "standalone" | "ungrouped";
  groupingReason?: string;
  /** Absent means the target machine reported nothing, which the browser reads as not-reported. */
  trustSeeded?: TrustSeedOutcome;
  modelUnchecked?: true;
  route?: AgentSpawnedMessage["route"];
  /** What a resume really launched with, when its connector says. */
  model?: string;
  effort?: AgentEffortLevel;
  /** The Cairn agent ID of the attempt that started, present with the connector's record outcome. */
  cairnAgentId?: string;
  // The browser reads a kept ID as recorded, so kept never reaches it.
  cairnAgentIdStatus?: Exclude<AgentIdentityRecordOutcome, "kept">;
  cairnAgentIdReason?: AgentIdentityUnrecordedReason;
}>;

export type StartAgentOptions = Readonly<{
  relayed?: true;
  paidKey?: string;
  name: string;
  kind: string;
  args: readonly string[];
  parentName?: string;
  /** The machine the named parent runs on, so the connector can qualify its roster entry. */
  parentNode?: string;
  /** Travels to the target machine, which is the only one that can key its own trust file. */
  workingDirectory?: string;
  /** Absent means the harness default: the connector adds no flag rather than guessing one. */
  model?: string;
  effort?: AgentEffortLevel;
  permissionMode?: AgentPermissionMode;
  /** Minted for this attempt alone: a retry is a new launch, and the connector never relaunches an ID. */
  cairnAgentId?: string;
  /** The past conversation to continue; absent starts a new one. */
  resumeSessionId?: string;
  /** The stored role; null means none, absent means the lookup could not tell. */
  agentRole?: AgentRole | null;
  /** A resume only: the machine's stored roles by Cairn agent ID. */
  resumeRoles?: Readonly<Record<string, AgentRole>>;
  /** The grouping parent's Cairn agent ID; null means the start proved there is no parent, absent covers any other case. */
  parentAgentId?: string | null;
  /**
   * The absolute post-create deadline in the handler's clock domain. The adapter has no timeout
   * of its own, so its feed wait races this value through the same clock and timer seams.
   */
  deadlineMs: number;
  /** Called once the daemon accepted the start for this pane, before the feed shows the agent. */
  onDelivered?: () => void;
  onSent?: (requestId: string) => void;
}>;

/** Where a start came from, as its entry point says; only verified machine and agent names. */
export type StartSource = Readonly<{ via: StartVia; machine?: string | undefined; agent?: string | undefined; ticket?: string | undefined }>;

export type SpawnRequester = Readonly<{
  /** What a relayed request has left for its own copy, counted from where it arrived. */
  copyTimeLeft?: () => number;
  profileReadTimeLeft?: (() => number) | undefined;
  /** A managed start's ID, the same over a repeat. It names the start's copy, never its launch. */
  placementStartId?: string;
  ownerId: string; requestId?: string; isCurrent?: () => boolean;
  /** Aborts when the requesting connection or relay ends, so a waiting start stops waiting at once. */
  signal?: AbortSignal | undefined;
  profileCancelSignal?: AbortSignal | undefined;
  /** A new orchestrator gets that role's environment and tools, whatever its name. */
  orchestrator?: true;
  /** Told the new agent's Cairn ID before its start is sent, so a late or unseen start keeps its role. */
  onCairnAgentId?: (nodeId: string, cairnAgentId: string) => void;
  /** Told once, by the start that ran; a repeated request never reaches it. */
  onStarted?: (spawned: AgentSpawnedMessage) => void;
  startOnly?: Readonly<{ remainingMs?: (() => number) | undefined; diagnose(paneId: string, budget?: number): Promise<SpawnStartupReason> }>;
  /** True when this start's pane shows an expired Codex sign-in above a returned shell prompt. */
  codexSignInExpired?: (nodeId: string, paneId: string) => Promise<boolean>;
  admissionOwner?: string;
  admissionPayload?: unknown;
  kickoffBytes?: (parent: ReadyParent) => number;
  admissionClaim?: ReturnType<SpawnHandler["claimReservation"]>;
  expectedRoute?: { kind: string; route: ManagedRoute };
  /** The paid key a Codex start runs on. Its expected route comes from the machine's paid model answer. */
  paidCodexKey?: string;
  /** `owner/name` the lane's folder must hold; the machine refuses another one. */
  expectedRepository?: string;
  /** Claims a repository and its newest pull request number. For managed starts only: an unmanaged one may run unchecked. */
  onboarding?: OnboardingClaim;
  checkPlacement?: () => void;
  checkDecision?: (cairnAgentId?: string) => void;
  recheckWorkspace?: () => Promise<void>;
  reservation?: LaneReservation;
  launchRecord?: AgentLaunchRecord;
  waitingStart?: NonNullable<AgentLaunchRecord["waitingStart"]>;
  replyFields?: SpawnReplyFields;
  profile?: Readonly<{ harness: string; identity: AgentProfileIdentity }> | null;
  /** "unmanaged" covers a fresh direct Codex start or a fresh profile-less Claude or Codex relay start. */
  profileException?: "setup" | "resume" | "relay-resume" | "muse" | "gemini" | "unmanaged";
  fromLane?: true;
  /** A live operator asked, which a paid start needs. */
  operator?: true;
  claudeResume?: ClaudeResumeSelection;
  codexResumeSessionId?: string;
  source?: StartSource;
  /** A managed lane's ticket, kept out of the admission payload so a replay compares only the launch. */
  ticket?: string;
  /** Why this ticket may not start; asked only for a start the host does not already hold. */
  ticketRefusal?: () => Promise<string | undefined>;
  oneShot?: boolean;
  readApprovedProfile?: (signal?: AbortSignal) => Promise<AgentProfileIdentity | null | "unavailable" | "busy">;
  onPaneCreated?: (pane: CreatedPane) => void;
  onFencedLaunchClosed?: () => void;
  onStartRefused?: (code: string, ticket?: string) => void;
  /** Called once a failed start's pane is confirmed closed, so nothing it held remains. */
  onPaneClosed?: (pane: CreatedPane) => void;
  /** Called when an agent start may have reached the machine; without it, none was sent. */
  onStartMaybeSent?: () => void;
}>;

/** Saved with the start, so that an answer recovered later still says why there is no copy. */
function withCopyLine(requester: SpawnRequester, copy: OwnCopy): SpawnRequester {
  if (copy.kind !== "none" || copy.line === undefined || requester.replyFields === undefined) return requester;
  return { ...requester, replyFields: { ...requester.replyFields, ownCopyLine: copy.line } };
}

/** A refusal about the ticket stays an error, so that the form says it at the field. */
function refusedPlacement(selection: Readonly<{ message: string; code: ErrorMessage["code"] | undefined; error?: ErrorMessage }>,
  requestId: string, response: PlacementResponse, onRefusal: ((code: ErrorMessage["code"]) => void) | undefined): ServerMessage {
  if (selection.code !== undefined) onRefusal?.(selection.code);
  return selection.error?.fieldPath === "ticket" ? { ...selection.error, requestId } : response("reusable", { message: selection.message });
}

export class SpawnProfileFailure extends Error {
  public readonly code: ProfileSpawnRefusal | "profile-busy";

  public readonly dispatch: string;

  public constructor(code: ProfileSpawnRefusal | "profile-busy", dispatch = NOT_DISPATCHED) {
    super(code);
    this.code = code;
    this.dispatch = dispatch;
  }
}

export class SpawnCapabilityAbsent extends Error {
  public readonly action: string;

  public constructor(action: string) {
    super(`this machine cannot act yet: missing ${action} (not dispatched)`);
    this.name = "SpawnCapabilityAbsent";
    this.action = action;
  }
}

const GATEWAY_UNREACHABLE_LINE = "Model gateway unreachable";

function replayFacts({ nodeId, reply, refusal, dispatch, reason, ended }: {
  nodeId: string; reply?: AgentSpawnedMessage; refusal?: string; dispatch?: string; reason?: string; ended?: true;
}) {
  if (reply === undefined) return { nodeId, ...(reason === undefined ? {} : { reason }), ...(refusal === undefined ? {} : {
    message: dispatch === undefined ? refusal : relaySpawnFailureText(refusal, dispatch),
  }), ...(ended === true ? { ended: true as const } : {}) };
  const { type, requestId, orchestratorRole, ...result } = reply;
  void type; void requestId;
  return { nodeId, result, ...(orchestratorRole === undefined ? {} : { orchestratorRole }) };
}

type PlacementOffer = NonNullable<AgentSpawnPlacementMessage["offer"]>;

function placementOffer(nodeId: string, startId: string, { kind, paidKey }: AgentSpawnManagedMessage,
  route: ManagedRoute): PlacementOffer {
  return { nodeId, startId, kind, route, ...(paidKey === undefined ? {} : { paidKey }) };
}

function matchesPlacementOffer(confirmation: PlacementOffer | undefined, offer: PlacementOffer): boolean {
  return confirmation?.nodeId === offer.nodeId && confirmation.startId === offer.startId
    && confirmation.kind === offer.kind && confirmation.paidKey === offer.paidKey
    && sameManagedRoute(confirmation.route, offer.route);
}

function refusedPlacementStatus(error: ReservationRefused, reservation: LaneReservation | undefined): "consumed" | "reusable" {
  return error instanceof StartIdUsed || reservation?.dispatched() === true ? "consumed" : "reusable";
}

const unrecordedResult = (result: ServerMessage) =>
  result.type === "agent.spawned" ? { message: `Result unavailable for pane ${result.paneId} (${result.agentId})` } : {};

type PlacementResponse = (status: AgentSpawnPlacementMessage["status"],
  facts?: Omit<AgentSpawnPlacementMessage, "type" | "requestId" | "status">) => AgentSpawnPlacementMessage;

function managedPlacementResult(response: PlacementResponse, requestId: string, result: ServerMessage, reservation: LaneReservation,
  nodeId: string, recorded: boolean, browserOutcome: boolean): ServerMessage {
  if (result.type === "error" && result.code === "ticket-waits" && !reservation.dispatched()) return result;
  if (browserOutcome) {
    if (result.type === "agent.spawn.pending" || result.type === "agent.spawned") return result;
    const failure = reservation.failure();
    if (result.type === "error" && failure !== undefined) {
      return spawnError(requestId, "spawn-failed", recorded ? result.message : failure.reason, result.dispatch ?? failure.dispatch ?? DISPATCH_UNCONFIRMED, result.fieldPath);
    }
    const profileFailure = result.type === "error" && result.fieldPath === "profile" ? result : undefined;
    if (!recorded || reservation.dispatched()) return response("consumed", consumedPlacementFacts(nodeId, profileFailure));
  }
  if (!recorded) return response("replay", { nodeId, ...unrecordedResult(result) });
  if (result.type === "agent.spawned") return result;
  return response(reservation.dispatched() ? "consumed" : "reusable", {
    nodeId, ...(result.type === "error" ? { message: relaySpawnFailureText(result.message, result.dispatch ?? DISPATCH_UNCONFIRMED) } : {}),
  });
}

function consumedPlacementFacts(nodeId: string, profileFailure: ErrorMessage | undefined) {
  if (profileFailure === undefined) return { nodeId };
  return { nodeId, message: relaySpawnFailureText(profileFailure.message, profileFailure.dispatch ?? DISPATCH_UNCONFIRMED) };
}

function managedPlacementError(response: PlacementResponse, requestId: string, error: unknown, reservation: LaneReservation | undefined,
  nodeId: string | undefined, browserOutcome: boolean, onStartRefused: SpawnRequester["onStartRefused"]): ServerMessage {
  if (error instanceof OnboardingAlreadyStarted) onStartRefused?.(ONBOARDING_STARTED);
  const target = nodeId === undefined ? {} : { nodeId };
  if (browserOutcome) {
    const failure = reservation?.failure();
    if (failure !== undefined) {
      return spawnError(requestId, "spawn-failed", failure.reason, failure.dispatch ?? DISPATCH_UNCONFIRMED);
    }
    if (error instanceof StartAlreadyPending || reservation?.dispatched() === true) return response("consumed", target);
  }
  if (!(error instanceof ReservationRefused)) throw error;
  return response(refusedPlacementStatus(error, reservation), { ...target, message: error.message });
}

async function untilSpawnRead(read: ReturnType<ReadDecisionStart>, signal: AbortSignal): ReturnType<ReadDecisionStart> {
  const timeout = Promise.withResolvers<Awaited<ReturnType<ReadDecisionStart>>>();
  const abort = () => timeout.resolve({ kind: "not-read", cause: "No answer before the start deadline" });
  if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([read, timeout.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

function startFacts(message: AgentSpawnMessage, requester: SpawnRequester, reservation: LaneReservation | undefined): StartFacts {
  const { source } = requester;
  return {
    // A reservation's own ID is new after "not sent", so the row goes by the start ID or the request ID, which stay.
    // Without a reservation a request ID can come back for a second agent, as a web page's does, so it names no row.
    startId: reservation === undefined ? undefined : reservation.startId,
    requestId: message.requestId,
    attemptId: reservation?.id,
    via: source?.via ?? "unknown",
    requesterNode: source?.machine,
    requesterName: source?.agent,
    nodeId: message.nodeId,
    agentName: message.name,
    agentKind: message.kind,
    resumeSessionId: message.resumeSessionId,
    ticket: requester.ticket ?? source?.ticket,
  };
}

/** "unknown": a terminal was asked for and nothing says whether it opened. */
type PaneState = "none" | "unknown" | "open";

/** "failed" and "not sent" need proof; anything less stays unconfirmed until one comes. */
function startOutcome(result: ServerMessage | undefined, pane: PaneState, maybeSent: boolean, paneClosed: boolean): StartOutcomeName {
  if (result?.type === "agent.spawned") return "started";
  if (result?.type === "agent.spawn.pending" || pane === "unknown") return "unconfirmed";
  return !maybeSent ? "not-sent" : paneClosed ? "failed" : "unconfirmed";
}

function legacyReserve(claim: ReturnType<SpawnHandler["claimReservation"]>, message: AgentSpawnMessage): (() => LaneReservation) | undefined {
  return claim === undefined || "reply" in claim ? undefined : () => claim.reserve(undefined, undefined, message.numberTakenName);
}

/** The `onStartRefused` code of a claim that another start holds. */
export const ONBOARDING_STARTED = "onboarding-started";
/** The `onStartRefused` code of a machine whose Cairn cannot check the expected repository. */
export const UPGRADE_NEEDED = "upgrade-needed";
export const NOT_DISPATCHED = "not dispatched";
export const DISPATCH_UNCONFIRMED = "dispatch unconfirmed";
/** At most 11 seconds from acceptance: 10 for the judge and 1 to save. */
export const START_STOP_WAIT_MS = 11_000;
const CANARY_CLOSE_RESERVE_MS = 5_000;
export function canaryStartBudget(requester: SpawnRequester, ceiling: number): number {
  const remaining = requester.startOnly?.remainingMs?.();
  return remaining === undefined ? ceiling : Math.min(ceiling, remaining - CANARY_CLOSE_RESERVE_MS);
}
const PANE_CLOSE_ACTION = "pane.close";
type SpawnCleanup = Readonly<{ action: "pane.readiness" | "agent.start"; close: ClosePaneOutcome }>;

export function spawnErrorDetails(message: string, dispatch: string, cleanup?: SpawnCleanup) {
  const detail = cleanup?.close.kind === "failed" || cleanup?.close.kind === "timed-out"
    ? `${cleanup.action} ${dispatch}, pane.close ${cleanup.close.dispatch}`
    : dispatch;
  return { message, dispatch: detail };
}

function spawnError(requestId: string, code: ErrorMessage["code"], message: string, dispatch: string,
  fieldPath?: string, cleanup?: SpawnCleanup): ErrorMessage {
  return { type: "error", requestId, code, ...spawnErrorDetails(message, dispatch, cleanup),
    ...(fieldPath === undefined ? {} : { fieldPath }) };
}

// Older relay readers accept diagnostics in the message field.
export function relaySpawnFailureText(message: string, dispatch: string): string {
  const details = dispatch.split(", ");
  const missing = details.filter(detail => {
    const requestStart = detail.indexOf("request=");
    if (requestStart === -1) return !message.includes(detail);
    const request = detail.slice(requestStart);
    return !message.includes(`${request})`) && !message.includes(`${request}, `);
  });
  return missing.length === 0 ? message : message === "" ? `(${missing.join(", ")})` : withDispatchDetail(message, missing.join(", "));
}

export function dispatchForFailure(failure: unknown, fallback: string): string {
  if (failure instanceof SpawnAdapterFailure || failure instanceof SpawnProfileFailure) return failure.dispatch ?? fallback;
  if (failure instanceof ReservationRefused || failure instanceof SpawnCapabilityAbsent) return NOT_DISPATCHED;
  return fallback;
}

function withDispatchDetail(message: string, dispatch: string | undefined): string {
  return dispatch === undefined ? message : `${message} (${dispatch})`;
}

export class SpawnAdapterFailure extends Error {
  public readonly code: string | undefined;
  public readonly agentPresent: boolean | undefined;
  public readonly dispatch: string | undefined;
  public readonly occurrenceId: string | undefined;

  public constructor(
    message: string,
    details: Readonly<{ code?: string; agentPresent?: boolean; dispatch?: string; occurrenceId?: string }> = {},
  ) {
    super(withDispatchDetail(message, details.dispatch));
    this.dispatch = details.dispatch;
    this.name = "SpawnAdapterFailure";
    this.code = details.code;
    this.agentPresent = details.agentPresent;
    this.occurrenceId = details.occurrenceId;
  }
}

class SpawnDecisionRefusal extends SpawnAdapterFailure {
  public readonly reply: ErrorMessage;
  public constructor(reply: ErrorMessage) { super(reply.message, { dispatch: NOT_DISPATCHED, agentPresent: false }); this.reply = reply; }
}
export class SpawnLaunchFenced extends SpawnAdapterFailure {
  public readonly proof: RecoveredAttempt;

  public constructor(proof: RecoveredAttempt, dispatch?: string) {
    super("Launcher was fenced before start", dispatch === undefined ? {} : { dispatch });
    this.proof = proof;
  }
}

/** The daemon accepted the start, and the bounded wait ended before the feed showed the agent. */
export class SpawnStartUnobserved extends SpawnAdapterFailure {
  public constructor(message: string, dispatch: string) {
    super(message, { dispatch });
    this.name = "SpawnStartUnobserved";
  }
}

export type PaneReadiness =
  | Readonly<{ kind: "ready" | "waiting" }>
  | Readonly<{ kind: "probe-timed-out"; dispatch: string }>
  | Readonly<{ kind: "expired"; dispatch: string }>
  | Readonly<{ kind: "failed"; dispatch: string; error: unknown }>;

export type SpawnProgress = (message: AgentSpawnDeliveredMessage) => void;

type SpawnDelivery = {
  deliveredAtMs: number | undefined;
  settled: boolean;
  orchestratorRoleFailed: boolean;
  readonly markDelivered: () => void;
};

/** `agentRecord` is undefined when the adapter did not say whether herdr holds an agent record. */
export type PaneOccupancy =
  | Readonly<{ status: "empty"; agentRecord?: PaneAgentRecord }>
  | Readonly<{ status: "occupied"; detail?: string; agentRecord?: PaneAgentRecord }>
  | Readonly<{ status: "unknown"; detail?: string; agentRecord?: PaneAgentRecord }>;

type PaneAgentRecord = "present" | "absent";

export type SpawnClock = () => number;
export type SpawnDelay = (delayMs: number) => Promise<void>;
export type SpawnTimer = (callback: () => void, delayMs: number) => () => void;

const DEFAULT_BUSY_RETRY_BACKOFF_MS = 10;

function workingDirectoryFailureMessage(
  failure: Readonly<{ reason: string; detail?: string }>,
): string {
  const detail = failure.detail === undefined ? "" : ` ${failure.detail.replace(/\.$/u, "")}.`;
  return `The working directory is invalid: ${failure.reason}.${detail} Nothing was created.`;
}

export interface DaemonSpawnPort {
  waitingSource?(source: HarnessSwitchSource, kind: WaitingHarness): NonNullable<AgentLaunchRecord["waitingStart"]>
    | Extract<WaitingStartAnswer, { reason: string }>;
  inspectWaiting?(nodeId: string, launch: { paneId: string; terminalId: string; cairnAgentId: string; name: string },
    kind: WaitingHarness, request: NonNullable<AgentLaunchRecord["waitingStart"]>): Promise<WaitingStartAnswer>;
  /** Makes or takes away the start's own Git worktree on the machine. */
  laneCopy?(nodeId: string, payload: LaneCopyActionPayload, requester: SpawnRequester, budgetMs: number): Promise<LaneCopyAnswer>;
  createPane(
    nodeId: string,
    workingDirectory: string,
    requester: SpawnRequester,
  ): Promise<CreatedPane>;
  /**
   * Reports whether the pane is ready for agent start. An adapter must return true only when
   * process-info reports a shell pid, a foreground process group equal to that pid, a non-empty
   * foreground process list containing exactly that pid, and a recognized shell name for it. It
   * must return false for missing or empty lists, initializer children, other pids, and multiple
   * foreground processes, including multiple shells. A single satisfying read is not readiness:
   * shell startup is bursty and returns to the shell alone between bursts, so an adapter must
   * sample a stable window and treat any failing sample as a reset (decision-49). SpawnHandler
   * polls this before startAgent and bounds the outstanding reads using readinessTimeoutMs.
   */
  isPaneReady(nodeId: string, pane: CreatedPane, requester: SpawnRequester, onSent?: (requestId: string) => void, deadline?: Deadline): Promise<PaneReadiness>;
  /**
   * Reports pane occupancy after an agent_pane_busy result. `empty` is valid only when the agent
   * list or get path has no agent record for this pane and process-info shows the recognized shell
   * alone. `occupied` means an agent record or non-shell process proves use; `unknown` means the
   * adapter could not establish either state. The handler applies daemonCallTimeoutMs to this read
   * and leaves occupied and unknown panes open, except that a readiness timeout closes a pane whose
   * `agentRecord` is `absent`. Readiness can change between this check and
   * startAgent, so busy retries belong in the handler because the daemon's view can change between
   * calls; an adapter cannot promise otherwise.
   */
  getPaneOccupancy(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
  ): Promise<PaneOccupancy>;
  /**
   * Rejects with { code?, message, candidatesLine?, agentPresent? } when the daemon reports a startup failure. The optional
   * agentPresent field is authoritative only when supplied; its absence does not prove emptiness.
   * Adapters must preserve that shape when startAgent rejects, including the daemon code and
   * message when available.
   */
  startAgent(
    nodeId: string,
    pane: CreatedPane,
    options: StartAgentOptions,
    requester: SpawnRequester,
  ): Promise<StartedAgent>;
  /**
   * Closes a pane after the handler has established that it is empty, or, on a readiness timeout,
   * that herdr holds no agent record for it. The handler bounds this call
   * with daemonCallTimeoutMs. A timed-out close is unconfirmed and may complete later, so the port
   * cannot guarantee the pane remains open after the timeout.
   * With requireEmpty, the connector must confirm occupancy again immediately before writing the close.
   */
  closePane(nodeId: string, pane: CreatedPane, requester: SpawnRequester, requireEmpty?: boolean,
    onSent?: (requestId: string) => void, deadline?: Deadline): Promise<void>;
}

export type SpawnHandlerOptions = Readonly<{
  readDecisionStart?: ReadDecisionStart;
  resumeTicket?: ResumeTicketLookup;
  decisionNotice?: (parent: ReadyParent, source: StartSource | undefined, ticket: string, late: boolean, wanted?: () => boolean) => void;
  starts?: Pick<ReadinessStartStore, "accepted"> | undefined;
  startStops?: Readonly<{
    startStops(): StartStopsSwitch;
    onStartStopsChange(listener: (state: StartStopsSwitch) => void): () => void;
    list(subject: StopSubject): readonly Lift[];
  }> | undefined;
  readStartAttempt?: ReadStartAttempt;
  machines: MachineDirectory;
  reservations?: LaneReservations;
  placement?: PlacementPort;
  port: DaemonSpawnPort;
  directoryResolver?: SpawnDirectoryResolver;
  allowedKinds?: readonly string[];
  /**
   * Starts after createPane resolves and bounds the post-create start phase; a hung createPane is
   * outside this bound.
   */
  startTimeoutMs: number;
  readinessTimeoutMs: number;
  /** Bounds each occupancy read and closePane call made by the handler. */
  daemonCallTimeoutMs: number;
  /** Receives the detail a short failure line leaves out, such as the pane and its occupancy. */
  onDiagnostic?: (message: string) => void;
  agentArgs?: readonly string[];
  busyRetryBackoffMs?: number;
  clock?: SpawnClock;
  delay?: SpawnDelay;
  timer?: SpawnTimer;
  parentRoster?: () => readonly SpawnParentRecord[];
  /**
   * Whether that machine's connector persists and re-emits a parent's node. A connector without
   * it would take a remote parent's name and bind it to its own namesake, so a cross-machine
   * parent is refused before any action frame is sent.
   */
  supportsQualifiedGrouping?: (nodeId: string) => boolean;
  /** The launch route that machine last reported for a CLI; undefined when it reported none. */
  launchRouteFor?: (nodeId: string, kind: string) => LaunchRoute | undefined;
  accountRefusalFor: (nodeId: string, kind: string) => string | undefined;
  /** Why a start through the gateways is refused while they move. */
  gatewayStartRefusal?: (nodeId: string, kind: string, paid: boolean) => string | undefined;
  /** Why a start on that paid key is refused; without it, every paid start is. */
  paidKeyRefusalFor?: (nodeId: string, name: string) => Promise<PaidKeyRefusal | undefined>;
  /** The machine's answer about a paid Codex key, with the route a start on it must take. */
  readPaidModel?: (nodeId: string, payload: AgentPaidModelReadActionPayload) => Promise<AgentPaidModelReadResult>;
  /** What that machine's hello said about bypass; undefined means its connector cannot start one. */
  bypassFor?: (nodeId: string) => HelloBypass | undefined;
  /** Whether the machine's connector reads Muse conversations, needed for Muse bypass and orchestrator roles. */
  museReadFor?: (nodeId: string) => boolean;
  /** Whether that machine's hello offered resume; one without it would start a new conversation. */
  resumeFor?: (nodeId: string) => boolean;
  /** The operator-set or Director role stored for a conversation, read when a spawn resumes it. */
  storedRoleFor?: (nodeId: string, kind: string, sessionId: string, identity: IdentityRead) => StoredRoleRead;
  recordStartRole?: (nodeId: string, cairnAgentId: string, role: StartRole) => void;
  resumeRolesFor?: (nodeId: string, kind: string, sessionId: string) => Readonly<Record<string, AgentRole>> | undefined;
  /** Whether that machine's hello said its connector re-checks occupancy before a requireEmpty close. */
  conditionalCloseFor?: (nodeId: string) => boolean;
  /** The agent the feed shows running that conversation, if any, so a second copy is never opened. */
  openSessionFor?: (nodeId: string, sessionId: string) => Readonly<{ name: string }> | undefined;
  /** Mints each agent.start attempt's Cairn agent ID (CAI-2034); tests replace it. */
  mintCairnAgentId?: () => string;
  beginManagedLaunch?: (nodeId: string, requestId: string, target: ManagedLaunchTarget) => (result: ManagedLaunchSettlement) => void;
  /** Where the launch this spawn asked for is written, so agent.state can report it (CAI-1879). */
  recordLaunch?: (nodeId: string, paneId: string, launch: AgentLaunchRecord) => void;
  forgetLaunch?: (nodeId: string, paneId: string) => void;
}>;

export type SpawnParentRecord = Readonly<{
  nodeId: string;
  agentId: string;
  name: string;
  cairnAgentId?: string | null | undefined;
  cairnAgentIdStatus?: string | undefined;
  parentAgentId: string | null;
  parentRef?: FleetParentRef;
  role?: AgentRole;
}>;

export type SpawnParentResolution =
  | Readonly<{
      kind: "grouped";
      parentName: string;
      parentAgentId: string;
      parentNode: string;
      parentIdentity?: IdentityRead;
    }>
  | Readonly<{ kind: "standalone" }>
  | Readonly<{ kind: "refused"; message: string }>;

type ReadyParent = Exclude<SpawnParentResolution, { kind: "refused" }>;
type ReadySpawn = Readonly<{
  kind: "ready";
  parentResolution: ReadyParent;
  resolvedWorkingDirectory: string;
  /** Set where a paid Codex start was answered "served". */
  paidRoute?: ManagedRoute | undefined;
}>;
type PlacementReading = Readonly<{ leg: object; daemonGeneration: number; runtime: string; route: ManagedRoute }>;
type PlacementPort = Readonly<{
  nodes(): Iterable<string>;
  read(nodeId: string, kind: string): PlacementReading | string;
}>;
type PlacementCandidate = Readonly<{
  message: AgentSpawnMessage;
  reading: PlacementReading;
  preflight: ReadySpawn;
}>;

const MAX_PARALLEL_PLACEMENT_PROBES = 4;

function isPortableWorkspaceSegment(segment: string): boolean {
  if (/[<>:"|?*]|[. ]$/u.test(segment)
    || Array.from(segment).some(character => character.charCodeAt(0) < 32)) return false;
  const basename = segment.split(".", 1)[0]!.trimEnd();
  return !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/iu.test(basename);
}

function portableWorkspaceKey(path: string): string | undefined {
  if (path.trim().length === 0) return undefined;
  const segments = parseDirectoryRelativePath(path);
  if (segments === null || !segments.every(isPortableWorkspaceSegment)) return undefined;
  return segments.join("/") || ".";
}

function placementWorkspace(request: AgentSpawnManagedMessage): string | undefined {
  if (request.placement.mode === "explicit") return request.workingDirectory;
  if (request.resumeSessionId !== undefined || (request.parentAgentId !== null && request.parentNodeId === undefined)) {
    return undefined;
  }
  return portableWorkspaceKey(request.workingDirectory);
}

function sameSpawnParent(current: SpawnParentResolution, prepared: ReadyParent): boolean {
  if (current.kind === "standalone") return prepared.kind === "standalone";
  return current.kind === "grouped" && prepared.kind === "grouped"
    && current.parentNode === prepared.parentNode && current.parentAgentId === prepared.parentAgentId
    && current.parentName === prepared.parentName;
}

function withCodexResume(message: AgentSpawnMessage, requester: SpawnRequester): SpawnRequester {
  return message.kind === "codex" && message.resumeSessionId !== undefined
    ? { ...requester, codexResumeSessionId: message.resumeSessionId } : requester;
}

type SpawnFailureDetails = Readonly<{
  code: string | undefined;
  message: string;
  candidatesLine: string | undefined;
  agentPresent: boolean | undefined;
}>;

type StartOutcome =
  | Readonly<{ kind: "started"; rawReport: unknown; dispatch: string }>
  | Readonly<{ kind: "failed"; failure: unknown; dispatch: string }>
  | Readonly<{ kind: "timed-out"; dispatch: string }>
  | Readonly<{
    kind: "busy-exhausted";
    failure: unknown;
    stop: "reserved" | "readiness-deadline" | "spawn-deadline" | "readiness-error" | "backoff-error";
    dispatch: string;
    retryFailure?: unknown;
  }>;

function busyStopText(stop: Extract<StartOutcome, { kind: "busy-exhausted" }>["stop"]): string {
  switch (stop) {
    case "reserved":
      return "The pane stayed busy.";
    case "readiness-deadline":
      return "The readiness deadline passed.";
    case "spawn-deadline":
      return "The spawn deadline passed.";
    case "readiness-error":
      return "The readiness check failed.";
    case "backoff-error":
      return "The retry wait failed.";
  }
}

export type StartOutcomePlan =
  | Readonly<{
      kind: "spawned";
      identity: StartedAgent;
    }>
  | Readonly<{
      kind: "failed";
      message: string;
      panesPossiblyLive: readonly string[];
      identityFragments: readonly string[];
    }>;

type SettleStartOutcomeInput = Readonly<{
  createdPaneId: string;
  rawReport: unknown;
  parsedIdentity?: StartedAgent;
  parseError?: unknown;
}>;

/** The ID travels only with the connector's record outcome; a connector that reported none adds nothing. */
function cairnAgentIdentity(
  source: Readonly<{
    cairnAgentId?: string | undefined;
    cairnAgentIdStatus?: Exclude<AgentIdentityRecordOutcome, "kept"> | undefined;
    cairnAgentIdReason?: AgentIdentityUnrecordedReason | undefined;
  }>,
): Pick<StartedAgent, "cairnAgentId" | "cairnAgentIdStatus" | "cairnAgentIdReason"> {
  if (source.cairnAgentId === undefined || source.cairnAgentIdStatus === undefined) {
    return {};
  }
  return {
    cairnAgentId: source.cairnAgentId,
    cairnAgentIdStatus: source.cairnAgentIdStatus,
    ...(source.cairnAgentIdReason === undefined ? {} : { cairnAgentIdReason: source.cairnAgentIdReason }),
  };
}

function routeReasonText(kind: string, reason: string): string {
  const sentences = kind === "gemini" ? GEMINI_GATEWAY_REFUSALS : kind === "muse" ? MUSE_GATEWAY_REFUSALS : undefined;
  return sentences !== undefined && Object.hasOwn(sentences, reason) ? startRefusalDisplay(sentences[reason as keyof typeof sentences]) : reason;
}

function routeFact(route: StartedAgent["route"]): Pick<StartedAgent, "route"> {
  return route === undefined ? {} : { route };
}

/** The kinds that run on the Gemini balancer, each with a gateway route of its own. */
const GATEWAY_LABELS: ReadonlyMap<string, string> = new Map([["gemini", "Gemini gateway"], ["muse", "Muse gateway"]]);

/** A caller that names no route leaves a gateway machine to use its gateway itself. */
function needsOwnGatewayKey(kind: string, route: LaunchRoute | undefined, expected: SpawnRequester["expectedRoute"]): boolean {
  if (route?.route !== "configured") return false;
  if (expected === undefined) return route.label !== GATEWAY_LABELS.get(kind);
  return !isKindGatewayRoute(kind, expected.route) || route.label !== expected.route.label;
}

function isKindGatewayRoute(kind: string, route: ManagedRoute | undefined): boolean {
  return route !== undefined && route.label === GATEWAY_LABELS.get(kind) && route.native === undefined;
}

/** The kinds that must use a route of their own. */
function ownRouteRefusal(message: AgentSpawnMessage, route: LaunchRoute | undefined, requester: SpawnRequester): string | undefined {
  if (message.kind !== "gemini" && message.kind !== "muse") return undefined;
  return needsOwnGatewayKey(message.kind, route, requester.expectedRoute)
    ? `${message.kind === "muse" ? "Muse" : "Gemini"} requires its own key` : undefined;
}

function unusableRoute(message: AgentSpawnMessage, route: LaunchRoute | undefined): string | undefined {
  // A recorded Gemini conversation keeps its own route, so what a new start does says nothing about it.
  return route?.route === "unusable" && !(message.kind === "gemini" && message.resumeSessionId !== undefined)
    ? `The ${message.kind} launch route on machine ${message.nodeId} is unusable: ${routeReasonText(message.kind, route.reason)}` : undefined;
}

/** Why a kind with a gateway of its own cannot be placed on this route. */
export function unqualifiedRouteReason(kind: string, route: ManagedRoute | undefined): string | undefined {
  const label = GATEWAY_LABELS.get(kind);
  return label === undefined || isKindGatewayRoute(kind, route) ? undefined : `This machine offers no ${label} now`;
}

/** Machines that give one reason stand together. */
function placementRefusalMessage(summary: string, refusals: ReadonlyArray<Readonly<{ nodeId: string; reason: string }>>): string {
  const machines = new Map<string, string[]>();
  for (const { nodeId, reason } of refusals) machines.set(reason, [...(machines.get(reason) ?? []), nodeId]);
  const reasons = [...machines].map(([reason, nodeIds]) => `${nodeIds.join(", ")}: ${reason}`).join("; ");
  return reasons === "" ? summary : `${summary}. ${reasons}`.slice(0, 4000);
}

/** A refusal, or what a paid Codex start takes with it. */
type LaunchCheck = PaidKeyRefusal | Readonly<{ paidRoute: ManagedRoute }> | undefined;

const paidStartRefusal = (message: string): PaidKeyRefusal => ({ message, scope: "start" });

/** A paid Codex start takes its key's route, which the machine does not report among its own. */
function placedRoute(kind: string, route: ManagedRoute, { message, preflight }: PlacementCandidate): Pick<SpawnRequester, "expectedRoute" | "paidCodexKey"> {
  return preflight.paidRoute === undefined ? { expectedRoute: { kind, route } }
    : { expectedRoute: { kind, route: preflight.paidRoute }, paidCodexKey: message.paidKey! };
}

export class SpawnHandler {
  readonly #starts: SpawnHandlerOptions["starts"];
  readonly #decision: Pick<SpawnHandlerOptions, "readDecisionStart" | "resumeTicket" | "decisionNotice">;
  readonly #startStops: SpawnHandlerOptions["startStops"];
  readonly #machines: MachineDirectory;
  readonly #reservations: LaneReservations | undefined;
  readonly #readStartAttempt: ReadStartAttempt | undefined;
  readonly #placement: SpawnHandlerOptions["placement"];
  readonly #port: DaemonSpawnPort;
  readonly #directoryResolver: SpawnDirectoryResolver | undefined;
  readonly #allowedKinds: ReadonlySet<string>;
  readonly #startTimeoutMs: number;
  readonly #readinessTimeoutMs: number;
  readonly #daemonCallTimeoutMs: number;
  readonly #agentArgs: readonly string[];
  readonly #beginManagedLaunch: SpawnHandlerOptions["beginManagedLaunch"];
  readonly #recordLaunch: SpawnHandlerOptions["recordLaunch"];
  readonly #forgetLaunch: SpawnHandlerOptions["forgetLaunch"];
  readonly #busyRetryBackoffMs: number;
  readonly #clock: SpawnClock;
  readonly #delay: SpawnDelay;
  readonly #timer: SpawnTimer;
  readonly #parentRoster: (() => readonly SpawnParentRecord[]) | undefined;
  readonly #supportsQualifiedGrouping: ((nodeId: string) => boolean) | undefined;
  readonly #launchRouteFor: SpawnHandlerOptions["launchRouteFor"];
  readonly #accountRefusalFor: SpawnHandlerOptions["accountRefusalFor"];
  readonly #gatewayStartRefusal: SpawnHandlerOptions["gatewayStartRefusal"];
  readonly #paidKeyRefusalFor: SpawnHandlerOptions["paidKeyRefusalFor"];
  readonly #readPaidModel: SpawnHandlerOptions["readPaidModel"];
  /** Refusals of a paid start, by whether they speak for that machine alone or for the start. */
  readonly #paidStartRefusals = new WeakSet<ErrorMessage>();
  readonly #bypassFor: SpawnHandlerOptions["bypassFor"];
  readonly #museReadFor: SpawnHandlerOptions["museReadFor"];
  readonly #resumeFor: SpawnHandlerOptions["resumeFor"];
  readonly #storedRoleFor: SpawnHandlerOptions["storedRoleFor"];
  readonly #recordStartRole: SpawnHandlerOptions["recordStartRole"];
  readonly #resumeRolesFor: SpawnHandlerOptions["resumeRolesFor"];
  readonly #conditionalCloseFor: SpawnHandlerOptions["conditionalCloseFor"];
  readonly #openSessionFor: SpawnHandlerOptions["openSessionFor"];
  readonly #mintCairnAgentId: () => string;
  readonly #onDiagnostic: (message: string) => void;

  public constructor(options: SpawnHandlerOptions) {
    if (!Number.isFinite(options.startTimeoutMs) || options.startTimeoutMs <= 0) {
      throw new RangeError("startTimeoutMs must be a positive finite number");
    }
    if (!Number.isFinite(options.readinessTimeoutMs) || options.readinessTimeoutMs <= 0) {
      throw new RangeError("readinessTimeoutMs must be a positive finite number");
    }
    if (options.readinessTimeoutMs > options.startTimeoutMs) {
      throw new RangeError("readinessTimeoutMs must not exceed startTimeoutMs");
    }
    if (!Number.isFinite(options.daemonCallTimeoutMs) || options.daemonCallTimeoutMs <= 0) {
      throw new RangeError("daemonCallTimeoutMs must be a positive finite number");
    }
    const busyRetryBackoffMs = options.busyRetryBackoffMs ?? DEFAULT_BUSY_RETRY_BACKOFF_MS;
    if (!Number.isFinite(busyRetryBackoffMs) || busyRetryBackoffMs <= 0) {
      throw new RangeError("busyRetryBackoffMs must be a positive finite number");
    }
    this.#starts = options.starts;
    this.#startStops = options.startStops;
    this.#decision = options;
    this.#machines = options.machines;
    this.#reservations = options.reservations;
    this.#readStartAttempt = options.readStartAttempt;
    this.#placement = options.placement;
    this.#port = options.port;
    this.#directoryResolver = options.directoryResolver;
    this.#allowedKinds = new Set(options.allowedKinds ?? SUPPORTED_AGENT_KINDS);
    this.#startTimeoutMs = options.startTimeoutMs;
    this.#readinessTimeoutMs = options.readinessTimeoutMs;
    this.#daemonCallTimeoutMs = options.daemonCallTimeoutMs;
    this.#agentArgs = [...(options.agentArgs ?? [])];
    this.#beginManagedLaunch = options.beginManagedLaunch;
    this.#recordLaunch = options.recordLaunch;
    this.#forgetLaunch = options.forgetLaunch;
    this.#busyRetryBackoffMs = busyRetryBackoffMs;
    this.#clock = options.clock ?? (() => performance.now());
    this.#delay = options.delay ?? delayForMs;
    this.#timer = options.timer ?? timerForMs;
    this.#parentRoster = options.parentRoster;
    this.#supportsQualifiedGrouping = options.supportsQualifiedGrouping;
    this.#launchRouteFor = options.launchRouteFor;
    this.#accountRefusalFor = options.accountRefusalFor;
    this.#gatewayStartRefusal = options.gatewayStartRefusal;
    this.#paidKeyRefusalFor = options.paidKeyRefusalFor;
    this.#readPaidModel = options.readPaidModel;
    this.#bypassFor = options.bypassFor;
    this.#museReadFor = options.museReadFor;
    this.#resumeFor = options.resumeFor;
    this.#storedRoleFor = options.storedRoleFor;
    this.#recordStartRole = options.recordStartRole;
    this.#resumeRolesFor = options.resumeRolesFor;
    this.#conditionalCloseFor = options.conditionalCloseFor;
    this.#openSessionFor = options.openSessionFor;
    this.#mintCairnAgentId = options.mintCairnAgentId ?? (() => randomUUID());
    this.#onDiagnostic = options.onDiagnostic ?? ((diagnostic) => {
      console.error(diagnostic);
    });
  }

  public claimReservation(message: Pick<AgentSpawnMessage, "requestId" | "nodeId" | "name" | "kind">, requester: SpawnRequester) {
    return this.#reservations?.claim(message, requester);
  }

  /** `progress` receives the delivered stage; the returned message is always the final one. */
  public async handleClientMessage(
    message: AgentSpawnMessage,
    requester: SpawnRequester = { ownerId: "local-spawn" },
    progress?: SpawnProgress,
  ): Promise<ServerMessage> {
    let claim: ReturnType<SpawnHandler["claimReservation"]>;
    let result: ServerMessage | undefined;
    try {
      claim = requester.admissionClaim ?? this.claimReservation(message, requester);
      if (claim !== undefined && "reply" in claim) return claim.reply;
      result = await this.spawn(message, { ...requester, requestId: message.requestId }, progress, legacyReserve(claim, message));
    } catch (error) {
      if (!(error instanceof ReservationRefused)) throw error;
      result = error instanceof StartDispatched ? spawnError(message.requestId, "spawn-failed", error.message, DISPATCH_UNCONFIRMED)
        : this.preSendError(message, "spawn-failed", error.message);
    } finally {
      if (claim !== undefined && "finish" in claim) {
        try {
          if (claim.finish(result?.type === "agent.spawned" ? result : undefined,
            result?.type === "error" ? result.message : undefined) === "released") {
            result = spawnError(message.requestId, "spawn-failed", START_RELEASED_REASON, DISPATCH_UNCONFIRMED);
          }
        }
        catch (error) { this.#onDiagnostic(`Could not record start settlement: ${describeFailure(error)}`); }
      }
    }
    return result;
  }

  public async handleStartOnly(message: AgentSpawnMessage, requester: SpawnRequester): Promise<StartOnlyReply> {
    const preflight = await this.preflightSpawn(message, requester);
    if (preflight.kind === "error") return startOnlyFailure("validation", preflight.response.code ?? "spawn-failed");
    if (preflight.resolvedWorkingDirectory !== message.workingDirectory) return startOnlyFailure("workspace", "invalid-canary-folder");
    if (requester.isCurrent?.() === false) return startOnlyFailure("admission", "source-revoked");
    if (canaryStartBudget(requester, this.#startTimeoutMs) <= 0) return startOnlyFailure("admission", "canary-timeout");
    const { nodeId } = message;
    let pane: CreatedPane;
    try { pane = await this.#port.createPane(nodeId, preflight.resolvedWorkingDirectory, requester); }
    catch (error) {
      const result = startOnlyFailure("workspace.create", spawnFailureCode(error, "create-failed"), dispatchForFailure(error, DISPATCH_UNCONFIRMED));
      return error instanceof SpawnAdapterFailure && error.agentPresent === false ? { ...result, closed: true } : result;
    }
    let result: StartOnlyReply;
    let close: ClosePaneOutcome;
    try {
      result = await this.runCanaryPane(message, requester, pane, preflight);
    } finally {
      try { close = await this.closePaneWithTimeout(nodeId, pane, requester); }
      finally { this.#forgetLaunch?.(nodeId, pane.paneId); }
    }
    const facts = { nodeId, paneId: pane.paneId };
    if (close.kind === "closed") return { ...result, ...facts, closed: true };
    const closeDispatch = "dispatch" in close ? close.dispatch : DISPATCH_UNCONFIRMED;
    const closeCode = close.kind === "failed" ? spawnFailureCode(close.error, "close-unconfirmed") : "close-unconfirmed";
    return { ...(result.ok ? startOnlyFailure("pane.close", closeCode, closeDispatch) : result),
      ...facts, closed: false, closeCode, closeDispatch, ...(result.occurrenceId === undefined ? {} : { occurrenceId: result.occurrenceId }) };
  }

  public async startWaiting(id: string, source: HarnessSwitchSource, kind: WaitingHarness): Promise<WaitingStartAnswer> {
    const { nodeId } = source;
    const records = this.#reservations;
    if (!CAIRN_AGENT_ID_PATTERN.test(id) || !isWaitingHarness(kind) || records === undefined
      || this.#port.waitingSource === undefined || this.#port.inspectWaiting === undefined) {
      return { kind: "refused", reason: "Waiting start unavailable" };
    }
    const name = waitingStartName(id);
    const replay = async (): Promise<WaitingStartAnswer | undefined> => {
      const saved = records.withLaunchStore(true, launches => launches.read(id));
      if (saved === undefined) return undefined;
      const record = JSON.parse(saved.record) as AgentLaunchRecord;
      if (saved.nodeId !== nodeId || saved.kind !== kind || !isDeepStrictEqual(record.waitingStart?.source, source)) {
        return { kind: "refused", reason: "Start ID already used" };
      }
      const { paneId, terminalId, cairnAgentId } = saved;
      if (saved.phase === "ended" && saved.held === 0) {
        return { kind: "refused", reason: record.waitingStart?.refusal ?? "Replacement launch ended" };
      }
      if (saved.phase === "pending" || paneId === null || terminalId === null || cairnAgentId === null || record.waitingStart === undefined) {
        return { kind: "wait", reason: "Launch unconfirmed" };
      }
      return await this.#port.inspectWaiting?.(nodeId, { paneId, terminalId, cairnAgentId, name }, kind, record.waitingStart)
        ?? { kind: "wait", reason: "Composer unreadable" };
    };
    try {
      const existing = await replay();
      if (existing !== undefined) return existing;
      const readSource = () => this.#port.waitingSource?.(source, kind);
      const request = readSource();
      if (request === undefined) return { kind: "refused", reason: "Waiting start unavailable" };
      if ("reason" in request) return request;
      const message: AgentSpawnMessage = { type: "agent.spawn", requestId: id, nodeId, name, kind,
        workingDirectory: request.workingDirectory, permissionMode: request.permissionMode, parentAgentId: null };
      const result = await this.spawn(message, {
        ownerId: "harness-switch", requestId: id, operator: true, waitingStart: request, profile: null, expectedRepository: request.repository,
        profileException: kind === "muse" ? "muse" : "unmanaged",
        checkDecision: (cairnAgentId) => {
          if (cairnAgentId === source.cairnAgentId || !isDeepStrictEqual(readSource(), request)) throw new SpawnDecisionRefusal(
            this.preSendError(message, "spawn-failed", cairnAgentId === source.cairnAgentId
              ? "Replacement identity matches source" : "Source agent, folder or permission changed"));
        },
      }, undefined, undefined);
      if (result.type === "error") {
        const rejection = waitingStartRefusal(result);
        if (rejection.kind === "trust" || rejection.kind === "sign-in" || rejection.kind === "hooks-review") return rejection;
        const recorded = await replay();
        if (recorded?.kind === "refused" && recorded.reason === result.daemonCode) return recorded;
        return rejection.kind === "wait" || recorded?.kind === "waiting" ? recorded ?? rejection : rejection;
      }
      return await replay() ?? { kind: "wait", reason: "Launch unconfirmed" };
    } catch (error: unknown) {
      if (!(error instanceof ReservationRefused)) throw error;
      if (error instanceof StartAlreadyPending) return { kind: "wait", reason: error.message };
      return { kind: "refused", reason: error.message };
    }
  }

  private async runCanaryPane(message: AgentSpawnMessage, requester: SpawnRequester, pane: CreatedPane,
    preflight: Extract<Awaited<ReturnType<SpawnHandler["preflightSpawn"]>>, { kind: "ready" }>): Promise<StartOnlyReply> {
    const now = this.#clock();
    const startDeadline = now + canaryStartBudget(requester, this.#startTimeoutMs);
    const diagnose = () => requester.startOnly?.diagnose(pane.paneId, canaryStartBudget(requester, Number.POSITIVE_INFINITY));
    const ready = await this.waitForPaneReady(message.nodeId, pane, requester, Math.min(startDeadline, now + this.#readinessTimeoutMs));
    if (ready.kind !== "ready") return startOnlyFailure("pane.readiness",
      ready.kind === "failed" ? spawnFailureCode(ready.error, "readiness-failed") : "readiness-timeout", ready.dispatch);
    const start = await this.tryStartAgent(message, preflight.parentResolution, pane, requester, startDeadline, preflight.resolvedWorkingDirectory);
    if (start.kind !== "started") {
      const failure = "failure" in start ? start.failure : undefined;
      if (failure instanceof SpawnStartUnobserved) return startOnlyFailure("startup",
        await diagnose() ?? "startup-unobserved", start.dispatch);
      const code = spawnFailureCode(failure, start.kind === "timed-out" ? "start-timeout" : "start-failed");
      const reasonCode = code === "daemon-refused" ? await diagnose() : undefined;
      const occurrenceId = failure instanceof SpawnAdapterFailure ? failure.occurrenceId : undefined;
      return { ...startOnlyFailure("agent.start", code, start.dispatch), ...(reasonCode === undefined ? {} : { reasonCode }),
        ...(occurrenceId === undefined ? {} : { occurrenceId }) };
    }
    const spawned = agentSpawnedSchema.safeParse({ ...asRecord(start.rawReport), type: "agent.spawned",
      requestId: message.requestId, nodeId: message.nodeId, name: message.name, parentAgentId: null });
    if (!spawned.success || spawned.data.paneId !== pane.paneId) return startOnlyFailure("agent.start", "invalid-start-report", start.dispatch);
    const { occurrenceId, startedState } = spawned.data;
    // Herdr readiness can precede a startup dialog, and the canary has no prompt delivery check.
    const reason = await diagnose() ?? "pane-read-unavailable";
    if (startedState !== "interactive_ready" || reason === "pane-read-unavailable"
      || reason === "agent-command-not-found" || SPAWN_PERSON_GATE_REASONS.some(gate => gate === reason)) {
      return { ...startOnlyFailure("startup", reason, start.dispatch), occurrenceId };
    }
    return { relay: 1, outcome: "start-only", ok: true, stage: "complete", dispatch: start.dispatch, occurrenceId, closed: true };
  }

  public async handleManagedMessage(
    request: AgentSpawnManagedMessage,
    requester: SpawnRequester,
    progress?: SpawnProgress,
    prepare?: (message: AgentSpawnManagedMessage) => AgentSpawnManagedMessage | Promise<AgentSpawnManagedMessage>,
    browserOutcome = false,
    onRefusal?: (code: ErrorMessage["code"]) => void,
  ): Promise<ServerMessage> {
    const { placement, requestId, ...launch } = request;
    const { confirmation, ...intent } = placement;
    const response: PlacementResponse = (status, facts = {}) =>
      ({ type: "agent.spawn.placement", requestId, status, ...facts });
    const pool = this.#reservations;
    const placementPort = this.#placement;
    if (pool === undefined || placementPort === undefined) {
      return response("reusable", { message: "Lane placement disabled" });
    }
    let hold: { finish: LaneReservation["finish"] } | undefined;
    let reservation: LaneReservation | undefined;
    let nodeId: string | undefined;
    const admissionPayload = [intent, requester.admissionPayload ?? launch];
    const checkAdmission = () => this.managedClaim(pool, request, requester, admissionPayload);
    const replay = async (claim: NonNullable<ReturnType<LaneReservations["readManaged"]>>): Promise<ServerMessage> => {
      const facts = await claim.replay(this.#readStartAttempt, browserOutcome && requester.admissionOwner !== undefined
        ? { owner: requester.admissionOwner, ...(requester.isCurrent === undefined ? {} : { isCurrent: requester.isCurrent }) }
        : undefined);
      if (browserOutcome) {
        if (facts.failure !== undefined) return spawnError(requestId, "spawn-failed", facts.failure.reason, facts.failure.dispatch ?? DISPATCH_UNCONFIRMED);
        if (facts.released === true) return response("reusable", { nodeId: facts.nodeId, message: "Previous start released" });
        // An ended start takes the released shape: the web form then offers a new start ID.
        if (facts.reply === undefined && facts.refusal !== undefined && (facts.ended === true || facts.refusal === START_RELEASED_REASON)) {
          return spawnError(requestId, "spawn-failed", facts.refusal, DISPATCH_UNCONFIRMED);
        }
        return response("replay", replayFacts({ nodeId: facts.nodeId, ...(facts.reply === undefined ? {} : { reply: facts.reply }),
          ...(facts.reason === undefined ? {} : { reason: facts.reason }) }));
      }
      return response("replay", replayFacts(facts));
    };
    try {
      const claim = checkAdmission();
      if (claim !== undefined && "replay" in claim) return await replay(claim);
      hold = claim;
      pool.requirePlacementPolicy(placement.mode);
      // Awaits only a hook: without one, a preview reaches its directory probe in the caller's own turn.
      const selected = prepare === undefined ? request : await prepare(request);
      const workspace = placementWorkspace(selected);
      if (workspace === undefined) return response("reusable", { message: "Choose an explicit machine" });
      const eligible = await this.preparePlacement({ ...selected, workingDirectory: workspace }, requester, placementPort);
      if (claim === undefined) {
        const current = checkAdmission();
        if (current !== undefined && "replay" in current) return await replay(current);
      }
      if (requester.isCurrent?.() === false) return response("reusable", { message: "Source disconnected" });
      const selection = this.selectPlacement(selected.placement, eligible, pool, placementPort, requester);
      if ("message" in selection) return refusedPlacement(selection, requestId, response, onRefusal);
      const { candidate, route } = selection;
      nodeId = candidate.message.nodeId;
      const offer = placementOffer(nodeId, placement.startId, selected, route);
      if (claim === undefined || !matchesPlacementOffer(confirmation, offer)) {
        return response("confirm", { offer });
      }
      reservation = claim.reserve(nodeId, route, request.numberTakenName);
      return await this.startPlacedAgent(candidate, offer, placementPort, reservation, requester, progress, response, browserOutcome, onRefusal);
    } catch (error) {
      return managedPlacementError(response, requestId, error, reservation, nodeId, browserOutcome, requester.onStartRefused);
    } finally {
      try { hold?.finish(); }
      catch (error) { this.#onDiagnostic(`Could not record start settlement: ${describeFailure(error)}`); }
    }
  }

  private async startPlacedAgent(
    candidate: PlacementCandidate,
    offer: PlacementOffer,
    placementPort: PlacementPort,
    reservation: LaneReservation,
    requester: SpawnRequester,
    progress: SpawnProgress | undefined,
    response: PlacementResponse,
    browserOutcome: boolean,
    onRefusal?: (code: ErrorMessage["code"]) => void,
  ): Promise<ServerMessage> {
    const { nodeId, kind, route } = offer;
    const { requestId } = candidate.message;
    let changedRoute: ManagedRoute | undefined;
    const checkPlacement = () => {
      const current = this.currentPlacement(candidate, placementPort, requester);
      if (typeof current === "string") throw new ReservationRefused(current);
      if ("code" in current) throw new ReservationRefused(current.message);
      if (!sameManagedRoute(route, current.route)) {
        changedRoute = current.route;
        throw new ReservationRefused("Launch route changed");
      }
    };
    const recheckWorkspace = async () => {
      checkPlacement();
      const directory = await this.resolveWorkingDirectory(candidate.message, { ...requester, requestId });
      if (directory !== candidate.preflight.resolvedWorkingDirectory) throw new ReservationRefused("Workspace changed");
    };
    const result = await this.spawn(candidate.message,
      { ...requester, requestId, ...placedRoute(kind, route, candidate), checkPlacement, recheckWorkspace, placementStartId: offer.startId }, progress,
      () => reservation, candidate.preflight);
    if (changedRoute !== undefined && !reservation.dispatched()) {
      return response("confirm", { offer: { ...offer, route: changedRoute } });
    }
    if (result.type === "error") onRefusal?.(result.code);
    const recorded = this.finishManaged(reservation, result);
    if (recorded === "released") return browserOutcome
      ? spawnError(requestId, "spawn-failed", START_RELEASED_REASON, DISPATCH_UNCONFIRMED)
      : response("replay", { nodeId, message: START_RELEASED_REASON });
    return managedPlacementResult(response, requestId, result, reservation, nodeId, recorded, browserOutcome);
  }

  private managedClaim(pool: LaneReservations, request: AgentSpawnManagedMessage, requester: SpawnRequester, admissionPayload: unknown) {
    const { placement, name, kind } = request;
    const identity = { requestId: placement.startId, name, kind };
    const caller = { ...requester, admissionPayload };
    return placement.confirmation === undefined ? pool.readManaged(identity, caller) : pool.claim(identity, caller, true);
  }

  private finishManaged(claim: { finish: LaneReservation["finish"] }, result: ServerMessage): boolean | "released" {
    try { return claim.finish(result.type === "agent.spawned" ? result : undefined, result.type === "error" ? result.message : undefined,
      result.type === "error" ? result.dispatch : undefined) ?? true; }
    catch (error) {
      this.#onDiagnostic(`Could not record start settlement: ${describeFailure(error)}`);
      return false;
    }
  }

  private async preparePlacement(selected: AgentSpawnManagedMessage, requester: SpawnRequester, placementPort: PlacementPort) {
    const { placement, requestId, ...fields } = selected;
    const targets = placement.mode === "explicit" ? [placement.nodeId] : [...placementPort.nodes()];
    const candidates: Array<Readonly<{ nodeId: string; candidate: PlacementCandidate | ErrorMessage | string }>> = [];
    for (let offset = 0; offset < targets.length; offset += MAX_PARALLEL_PLACEMENT_PROBES) {
      if (requester.isCurrent?.() === false) break;
      const batch = targets.slice(offset, offset + MAX_PARALLEL_PLACEMENT_PROBES);
      candidates.push(...await Promise.all(batch.map(async nodeId => ({ nodeId, candidate: await this.preparePlacementCandidate(
        { ...fields, requestId, type: "agent.spawn", nodeId }, requester, placementPort,
      ) }))));
    }
    return candidates;
  }

  private async preparePlacementCandidate(
    message: AgentSpawnMessage,
    requester: SpawnRequester,
    placementPort: PlacementPort,
  ): Promise<PlacementCandidate | ErrorMessage | string> {
    try {
      const reading = placementPort.read(message.nodeId, message.kind);
      if (typeof reading === "string") {
        // An unusable route ends a paid start before any preflight, and no other machine's key answers for it.
        const unusable = message.paidKey !== undefined && this.#launchRouteFor?.(message.nodeId, message.kind)?.route === "unusable";
        return unusable ? this.startRefusal(message, reading, true) : reading;
      }
      const unqualified = unqualifiedRouteReason(message.kind, reading.route);
      if (unqualified !== undefined) return unqualified;
      const preflight = await this.preflightSpawn(message,
        { ...requester, requestId: message.requestId, expectedRoute: { kind: message.kind, route: reading.route } }, true);
      if (preflight.kind === "error") return preflight.response;
      if (!posix.isAbsolute(preflight.resolvedWorkingDirectory) && !win32.isAbsolute(preflight.resolvedWorkingDirectory)) {
        return "Workspace unavailable";
      }
      return { message, reading, preflight };
    } catch (error) {
      this.#onDiagnostic(`Placement on ${message.nodeId} failed: ${describeFailure(error)}`);
      return "Machine eligibility unavailable";
    }
  }

  private currentPlacement(candidate: PlacementCandidate, placementPort: PlacementPort, requester: SpawnRequester): PlacementReading | ErrorMessage | string {
    const { message, reading, preflight } = candidate;
    try {
      const current = placementPort.read(message.nodeId, message.kind);
      if (typeof current === "string") return current;
      const unqualified = unqualifiedRouteReason(message.kind, current.route);
      if (unqualified !== undefined) return unqualified;
      if (current.leg !== reading.leg || current.daemonGeneration !== reading.daemonGeneration) return "Connector changed";
      if (current.runtime !== reading.runtime) return "Runtime changed";
      const bypassRefusal = this.bypassRefusal(message, message.permissionMode ?? "default");
      if (bypassRefusal !== undefined) return bypassRefusal;
      const orchestratorRefusal = this.orchestratorRefusal(message, requester);
      if (orchestratorRefusal !== undefined) return orchestratorRefusal;
      const resumeRefusal = this.resumeRefusal(message);
      if (resumeRefusal !== undefined) return resumeRefusal;
      const parent = this.resolveParent(message);
      if (parent.kind === "refused") return this.preSendError(message, "validation-failed", parent.message, "parentAgentId");
      if (!sameSpawnParent(parent, preflight.parentResolution)) return "Parent changed";
      return current;
    } catch (error) {
      this.#onDiagnostic(`Placement on ${message.nodeId} failed: ${describeFailure(error)}`);
      return "Machine eligibility unavailable";
    }
  }

  private selectPlacement(placement: AgentSpawnManagedMessage["placement"], candidates: Awaited<ReturnType<SpawnHandler["preparePlacement"]>>,
    pool: LaneReservations, placementPort: PlacementPort, requester: SpawnRequester) {
    const checked = candidates.map(({ candidate }) => {
      if (typeof candidate === "string" || "code" in candidate) return candidate;
      const current = this.currentPlacement(candidate, placementPort, requester);
      return typeof current === "string" || "code" in current ? current : { candidate, route: current.route };
    });
    const ready = checked.filter(candidate => typeof candidate !== "string" && "candidate" in candidate);
    const nodeId = placement.mode === "explicit" ? placement.nodeId : pool.bestNode(ready.map(entry => entry.candidate.message.nodeId));
    const refusal = placement.mode === "explicit" ? checked[0] : ready.length === 0 ? this.#fleetRefusal(checked) : undefined;
    if (typeof refusal === "string") return { message: refusal, code: undefined };
    if (refusal !== undefined && "code" in refusal) return { message: refusal.message, code: refusal.code, error: refusal };
    const selection = ready.find(entry => entry.candidate.message.nodeId === nodeId);
    if (selection !== undefined && placement.mode === "explicit" && pool.hasCapacityPolicy) pool.checkCapacity(placement.nodeId, 1);
    if (selection !== undefined) return selection;
    const reasons = checked.flatMap((entry, index) => {
      const nodeId = candidates[index]!.nodeId;
      if (typeof entry === "string") return [{ nodeId, reason: entry }];
      return [{ nodeId, reason: "code" in entry ? entry.message : pool.capacityRefusal(nodeId) }];
    });
    return {
      message: placementRefusalMessage(ready.length > 0 ? "Lane capacity unavailable" : "No eligible machine", reasons),
      code: ready.length === 0
        ? checked.find(candidate => typeof candidate !== "string" && "code" in candidate)?.code : undefined,
    };
  }

  #fleetRefusal(checked: readonly unknown[]): ErrorMessage | undefined {
    const refusals = checked.filter((entry): entry is ErrorMessage => typeof entry === "object" && entry !== null && "code" in entry);
    return refusals.find(entry => entry.fieldPath === "parentAgentId" || entry.fieldPath === "ticket" || entry.fieldPath === "name"
      || isNoAccountRefusal(entry.message) || this.#paidStartRefusals.has(entry));
  }

  private async spawn(
    message: AgentSpawnMessage,
    requester: SpawnRequester,
    progress: SpawnProgress | undefined,
    reserve: (() => LaneReservation) | undefined,
    prepared?: Awaited<ReturnType<SpawnHandler["preflightSpawn"]>>,
  ): Promise<ServerMessage> {
    const unqualified = requester.expectedRoute === undefined ? undefined
      : unqualifiedRouteReason(message.kind, requester.expectedRoute.route);
    if (unqualified !== undefined) return this.preSendError(message, "spawn-failed", unqualified);
    let spawnRequester = requester;
    if (requester.readApprovedProfile !== undefined) {
      const approved = await this.readApprovedProfile(requester, requester.readApprovedProfile);
      if (typeof approved === "string") return this.profileFailure(message, new SpawnProfileFailure(approved), requester);
      spawnRequester = { ...requester, profile: approved === null ? null : { harness: message.kind, identity: approved } };
    }
    const preflight = prepared ?? await this.preflightSpawn(message, spawnRequester);
    if (preflight.kind === "error") {
      return preflight.response;
    }
    const parentResolution = preflight.parentResolution;
    const resolvedWorkingDirectory = preflight.resolvedWorkingDirectory;
    if (message.kind === "claude" && message.resumeSessionId !== undefined && requester.profileException === "resume") {
      spawnRequester = { ...spawnRequester, claudeResume: {
        sessionId: message.resumeSessionId, permissionMode: message.permissionMode ?? "default",
        ...(message.model === undefined ? {} : { model: message.model }),
        ...(message.effort === undefined ? {} : { effort: message.effort }),
      } };
    }

    // Revocation can arrive while directory resolution is pending.
    if (spawnRequester.isCurrent?.() === false) return this.preSendError(message, "machine-not-connected", "Source disconnected");
    const reservation = reserve?.();
    if (reservation !== undefined) message = { ...message, name: reservation.name() };
    spawnRequester = { ...spawnRequester, launchRecord: { ...this.launchFor(message),
      ...(spawnRequester.waitingStart === undefined ? {} : { waitingStart: spawnRequester.waitingStart }) } };
    if (reservation !== undefined) {
      spawnRequester = { ...spawnRequester, reservation, replyFields: this.spawnReplyFields(message, parentResolution), onPaneClosed: (pane) => {
        reservation.closed();
        requester.onPaneClosed?.(pane);
      } };
    }
    return await this.startRecorded(message, parentResolution, spawnRequester, reservation, resolvedWorkingDirectory, progress);
  }

  private async startRecorded(
    message: AgentSpawnMessage,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    spawnRequester: SpawnRequester,
    reservation: LaneReservation | undefined,
    resolvedWorkingDirectory: string,
    progress: SpawnProgress | undefined,
  ): Promise<ServerMessage> {
    const waitForJudgment = this.#startStops?.startStops().state === "on";
    const facts = startFacts(message, spawnRequester, reservation);
    const recorded = this.#starts?.accepted(facts, waitForJudgment);
    let pane: PaneState = "none";
    let paneClosed = false;
    let maybeSent = false;
    let result: ServerMessage | undefined;
    const { onPaneClosed } = spawnRequester;
    spawnRequester = { ...spawnRequester, onStartMaybeSent: () => { maybeSent = true; },
      onPaneClosed: (closed) => { paneClosed = true; onPaneClosed?.(closed); } };
    try {
      const ordinary = waitForJudgment && recorded !== undefined
        ? this.waitForStartStop(message, spawnRequester, recorded) : undefined;
      let inferred: ReturnType<ResumeTicketLookup> | undefined;
      try { if (facts.resumeSessionId !== undefined) inferred = this.#decision.resumeTicket?.(facts.resumeSessionId, Date.now()); }
      catch (error) { this.#onDiagnostic(`Resume ticket not read: ${describeFailure(error)}`); }
      const keys = new Set([inferred?.kind === "ticket" ? inferred.key : undefined, facts.ticket]);
      const designs = [...keys].flatMap(key => key === undefined ? [] : this.readDesignStart(key, spawnRequester) ?? []);
      const [refused, readings] = await Promise.all([ordinary, Promise.all(designs.map(async design => ({ ...design, reading: await design.first })))]);
      if (refused !== undefined) return result = refused;
      for (const { key, reading } of readings) if (reading.kind === "not-read") this.#onDiagnostic(`Design decisions for ${key} not read: ${reading.cause}`);
      let blockedTicket: string | undefined;
      const check = () => {
        if (this.senderGone(spawnRequester)) return this.preSendError(message, "machine-not-connected", "Source disconnected");
        for (const { key, reading } of readings) {
          const left = this.designStillHolding(reading);
          if (left.length === 0) continue;
          recorded?.refused("ticket-waits", left, inferred?.kind === "ticket" && inferred.key === key && facts.ticket !== key ? inferred : undefined);
          blockedTicket = key;
          this.noticeDecision(parentResolution, spawnRequester.source, key, false);
          return this.preSendError(message, "ticket-waits", ticketWaitsText(key, left), "ticket");
        }
        return undefined;
      };
      result = check() ?? await this.startInCopy(message, parentResolution, spawnRequester, resolvedWorkingDirectory, progress, reservation?.id,
        state => { pane = state; }, designs[0] === undefined ? undefined : { left: designs[0].left, check });
      if (blockedTicket !== undefined && result.type === "error" && result.code === "ticket-waits") spawnRequester.onStartRefused?.("ticket-waits", blockedTicket);
      for (const { reading, late, key } of readings) if (result.type === "agent.spawned" && reading.kind === "not-read") {
        void late.then(answer => {
          const wanted = () => {
            try { return this.designStillHolding(answer).length > 0; }
            catch (error) { this.#onDiagnostic(describeFailure(error)); return false; }
          };
          if (wanted()) this.noticeDecision(parentResolution, spawnRequester.source, key, true, wanted);
        }).catch(error => this.#onDiagnostic(describeFailure(error)));
      }
      return result;
    } finally {
      recorded?.ended(startOutcome(result, pane, maybeSent, paneClosed));
    }
  }

  private senderGone(requester: SpawnRequester): boolean { return requester.isCurrent?.() === false || requester.signal?.aborted === true; }
  private readDesignStart(key: string, requester: SpawnRequester) {
    const read = this.#decision.readDecisionStart;
    if (read === undefined) return undefined;
    const deadline = this.#clock() + OWN_COPY_DEADLINE_MS;
    const left = requester.copyTimeLeft ?? (() => deadline - this.#clock());
    const limit = new AbortController();
    const cancelFlight = this.#timer(() => limit.abort(), DESIGN_START_WAIT_MS * 2);
    const pending = read(key, limit.signal).catch((error): Awaited<ReturnType<ReadDecisionStart>> => {
      this.#onDiagnostic(describeFailure(error)); return { kind: "not-read", cause: "Reading failed" };
    }).finally(cancelFlight);
    const cutoff = new AbortController();
    const cancelWait = this.#timer(() => cutoff.abort(), Math.min(DESIGN_START_WAIT_MS, Math.max(0, left())));
    const first = untilSpawnRead(pending, requester.signal === undefined ? cutoff.signal : AbortSignal.any([cutoff.signal, requester.signal]))
      .finally(cancelWait);
    return { first, late: pending.then(answer => limit.signal.aborted ? undefined : answer), left, key };
  }

  private designStillHolding(read: Awaited<ReturnType<ReadDecisionStart>> | undefined): StartReason[] {
    if (read?.kind !== "read") return [];
    const reasons = read.current().filter(({ holds }) => holds);
    if (reasons.length === 0) return reasons;
    try { return reasonsLeft(reasons, this.#startStops?.list({ kind: "start", ...read.issue }) ?? []).left; }
    catch (error) { this.#onDiagnostic(describeFailure(error)); return reasons; }
  }

  private noticeDecision(parent: ReadyParent, source: StartSource | undefined, key: string, late: boolean, wanted?: () => boolean): void {
    try { this.#decision.decisionNotice?.(parent, source, key, late, wanted); }
    catch (error) { this.#onDiagnostic(describeFailure(error)); }
  }

  private async waitForStartStop(message: AgentSpawnMessage, requester: SpawnRequester, recorded: RecordedStart): Promise<ErrorMessage | undefined> {
    const wait = recorded.waitForJudgment;
    if (wait === undefined) return undefined;
    const senderGone = () => this.senderGone(requester);
    const answer = await this.awaitStartJudgment(wait, requester, senderGone);
    if (senderGone()) return this.preSendError(message, "machine-not-connected", "Source disconnected");
    if (answer === undefined || answer.judgment.wouldRefuse !== true || this.#startStops?.startStops().state !== "on") return undefined;
    const left = this.reasonsStillHolding(answer.ticket, answer.judgment);
    if (left.length === 0) return undefined;
    recorded.refused("ticket-waits");
    requester.onStartRefused?.("ticket-waits", answer.ticket);
    return this.preSendError(message, "ticket-waits", ticketWaitsText(answer.ticket, left), "ticket");
  }

  private async awaitStartJudgment(wait: NonNullable<RecordedStart["waitForJudgment"]>, requester: SpawnRequester, senderGone: () => boolean): Promise<StartJudgmentAnswer | undefined> {
    const cancel = new AbortController();
    if (senderGone() || this.#startStops?.startStops().state !== "on") { cancel.abort(); return await wait(cancel.signal); }
    const onSenderAbort = () => cancel.abort();
    requester.signal?.addEventListener("abort", onSenderAbort, { once: true });
    const stopWatchingSwitch = this.#startStops.onStartStopsChange((state) => { if (state.state !== "on") cancel.abort(); });
    const stopTimer = this.#timer(() => cancel.abort(), START_STOP_WAIT_MS);
    try { return await wait(cancel.signal); }
    finally { stopTimer(); stopWatchingSwitch(); requester.signal?.removeEventListener("abort", onSenderAbort); }
  }

  private reasonsStillHolding(ticket: string, judgment: Judgment): StartReason[] {
    const holding = holdingReasons(judgment.reasons);
    if (holding.length === 0 || judgment.issue === undefined || this.#startStops === undefined) return holding;
    try { return reasonsLeft(holding, this.#startStops.list({ kind: "start", ...judgment.issue })).left; }
    catch (error: unknown) {
      this.#onDiagnostic(`Could not recheck lifted stops for ${ticket}: ${describeFailure(error)}`);
      return [];
    }
  }

  private async startInCopy(
    message: AgentSpawnMessage,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    spawnRequester: SpawnRequester,
    resolvedWorkingDirectory: string,
    progress: SpawnProgress | undefined,
    startId: string | undefined,
    onPane: (pane: PaneState) => void,
    design?: { left: () => number; check: () => ErrorMessage | undefined },
  ): Promise<ServerMessage> {
    const ask = this.copyAsker(message.nodeId, spawnRequester);
    // Not the reservation's ID: the machine never frees one of those that it refused, and a repeat needs the same copy.
    const copyId = requestAttemptId(spawnRequester.admissionOwner ?? spawnRequester.ownerId, spawnRequester.placementStartId ?? message.requestId);
    // One deadline for the copy, the start and, after a failure, the removal.
    const copyDeadline = this.#clock() + OWN_COPY_DEADLINE_MS;
    const left = design?.left ?? spawnRequester.copyTimeLeft ?? (() => copyDeadline - this.#clock());
    if (left() <= 0) return this.preSendError(message, "spawn-failed", "Start deadline passed");
    const copy = await this.ownCopy(ask, copyId, message, spawnRequester, resolvedWorkingDirectory, left);
    const refused = design?.check();
    if (copy.kind === "refused") return refused ?? this.preSendError(message, "spawn-failed", withDispatchDetail(copy.line, NOT_DISPATCHED));
    const folder = copy.kind === "copy" ? copy.folder : resolvedWorkingDirectory;
    if (copy.kind === "copy") message = { ...message, workingDirectory: folder };
    const time = copy.kind === "copy" || design !== undefined ? left() : Infinity;
    const startBy = time === Infinity ? undefined : this.#clock() + Math.min(this.#startTimeoutMs, time);
    const checkDecision = (cairnAgentId?: string) => {
      spawnRequester.checkDecision?.(cairnAgentId);
      const reply = design?.check();
      if (reply !== undefined) throw new SpawnDecisionRefusal(reply);
    };
    const profileReadTimeLeft = startBy === undefined ? undefined : () => Math.min(startBy - this.#clock(),
      copy.kind === "copy" ? left() - REMOVAL_MIN_MS - RELAY_REPLY_RESERVE_MS : Infinity);
    const result = refused ?? (time <= 0 ? this.preSendError(message, "spawn-failed", "Start deadline passed")
      : await this.spawnInPane(message, parentResolution, withCopyLine({ ...spawnRequester, checkDecision, profileReadTimeLeft }, copy), folder, progress, startBy, onPane));
    return await this.withOwnCopy(result, copy, ask, copyId, left, startId);
  }

  private copyAsker(nodeId: string, requester: SpawnRequester): AskForCopy {
    return async (payload, budgetMs) => await this.#port.laneCopy?.(nodeId, payload, requester, budgetMs) ?? "unoffered";
  }

  /** Only a fresh start with a ticket gets its own copy; every other start runs in the folder it named. */
  private async ownCopy(ask: AskForCopy, copyId: string, message: AgentSpawnMessage, requester: SpawnRequester,
    workingDirectory: string, left: () => number): Promise<OwnCopy> {
    const { ticket, startOnly } = requester;
    if (ticket === undefined || startOnly !== undefined || message.resumeSessionId !== undefined) return { kind: "none" };
    try {
      requester.checkPlacement?.();
    } catch (error) {
      if (!(error instanceof ReservationRefused)) throw error;
      return { kind: "refused", line: error.message };
    }
    // The start that follows keeps its own limit.
    return await makeOwnCopy(ask, { attemptId: copyId, lane: message.name, ticket, kind: message.kind, workingDirectory },
      Math.max(1, Math.min(left(), Math.max(COPY_MAKE_MIN_MS, left() - this.#startTimeoutMs))), left, requester.reservation?.id);
  }

  private async withOwnCopy(result: ServerMessage, copy: Exclude<OwnCopy, { kind: "refused" }>, ask: AskForCopy,
    copyId: string, left: () => number, startId: string | undefined): Promise<ServerMessage> {
    if (copy.kind === "none") return result.type === "agent.spawned" && copy.line !== undefined ? { ...result, ownCopyLine: copy.line } : result;
    const { folder, branch, mainCheckout, others } = copy;
    if (result.type === "agent.spawned") return { ...result, ownCopy: { folder, branch, mainCheckout, others: [...others] } };
    if (result.type !== "error") return result;
    const stayed = await dropOwnCopy(ask, copyId, folder, left(), startId);
    return stayed === undefined ? result : { ...result, message: `${result.message} ${stayed.line}` };
  }

  private async spawnInPane(message: AgentSpawnMessage, parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    spawnRequester: SpawnRequester, workingDirectory: string, progress: SpawnProgress | undefined, startBy: number | undefined,
    onPane: (pane: PaneState) => void): Promise<ServerMessage> {
    let createdPane: CreatedPane;
    onPane("unknown");
    try {
      createdPane = await this.#port.createPane(
        message.nodeId,
        workingDirectory,
        withCodexResume(message, spawnRequester),
      );
    } catch (error: unknown) {
      const failure = this.createPaneFailure(message, error, spawnRequester);
      if (failure.dispatch === NOT_DISPATCHED) onPane("none");
      return failure;
    }
    onPane("open");

    spawnRequester.onPaneCreated?.(createdPane);
    const postCreateStartTime = this.#clock();
    const spawnDeadline = startBy ?? postCreateStartTime + this.#startTimeoutMs;
    const readinessDeadline = Math.min(
      spawnDeadline,
      postCreateStartTime + this.#readinessTimeoutMs,
    );
    if (startBy !== undefined && postCreateStartTime >= startBy) {
      return await this.failureAfterReadiness(message, createdPane, spawnRequester, { kind: "expired", dispatch: NOT_DISPATCHED },
        "No time was left to start an agent after the terminal opened.").finally(createdPane.finishLaunch);
    }
    const readiness = await this.waitForPaneReady(message.nodeId, createdPane, spawnRequester, readinessDeadline);
    if (readiness.kind !== "ready" || this.#clock() >= readinessDeadline) {
      return await this.failureAfterReadiness(message, createdPane, spawnRequester,
        readiness.kind === "ready" ? { kind: "expired", dispatch: readiness.dispatch } : readiness).finally(createdPane.finishLaunch);
    }

    return await this.startUnderLaunchRecord(
      message,
      parentResolution,
      createdPane,
      spawnRequester,
      spawnDeadline,
      readinessDeadline,
      workingDirectory,
      progress,
    ).finally(createdPane.finishLaunch);
  }

  /**
   * Holds the launch record for exactly as long as this spawn owns the pane. Only an
   * agent.spawned keeps it, so an error branch can never hand the record to the pane's next
   * occupant, and a new branch inherits that without extra bookkeeping.
   */
  private async startUnderLaunchRecord(
    message: AgentSpawnMessage,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    createdPane: CreatedPane,
    spawnRequester: SpawnRequester,
    spawnDeadline: number,
    readinessDeadline: number,
    resolvedWorkingDirectory: string,
    progress: SpawnProgress | undefined,
  ): Promise<ServerMessage> {
    const settleOccupancy = spawnRequester.reservation === undefined ? this.#beginManagedLaunch?.(message.nodeId, message.requestId, {
      paneId: createdPane.paneId, terminalId: createdPane.terminalId, agentName: message.name, agentKind: message.kind,
    }) : undefined;
    const delivery = this.deliveryFor(message, createdPane, progress, () => settleOccupancy?.("delivered"));
    // Before the start, not after it: the feed sees the new agent and publishes its first
    // agent.state while the acknowledgement is still in flight (CAI-1879).
    this.#recordLaunch?.(message.nodeId, createdPane.paneId, this.launchFor(message));
    const trackedRequester: SpawnRequester = {
      ...spawnRequester,
      onPaneClosed: (pane) => {
        settleOccupancy?.(null);
        spawnRequester.onPaneClosed?.(pane);
      },
    };
    let paneKept = false;
    try {
      const result = await this.settleStart(
        message,
        parentResolution,
        createdPane,
        trackedRequester,
        spawnDeadline,
        readinessDeadline,
        resolvedWorkingDirectory,
        delivery,
      );
      // A pending spawn keeps its pane and may still start, so its launch record stays too.
      if (result.type === "agent.spawned") settleOccupancy?.(result);
      if (result.type === "agent.spawned" && message.resumeSessionId !== undefined) {
        this.#recordLaunch?.(message.nodeId, createdPane.paneId, { ...this.launchFor(message), ...launchedWith(result) });
      }
      paneKept = result.type === "agent.spawned" || result.type === "agent.spawn.pending";
      return result;
    } finally {
      delivery.settled = true;
      if (!paneKept) {
        this.#forgetLaunch?.(message.nodeId, createdPane.paneId);
      }
    }
  }

  private async settleStart(
    message: AgentSpawnMessage,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    createdPane: CreatedPane,
    spawnRequester: SpawnRequester,
    spawnDeadline: number,
    readinessDeadline: number,
    resolvedWorkingDirectory: string,
    delivery: SpawnDelivery,
  ): Promise<ServerMessage> {
    let startOutcome: StartOutcome;
    try {
      startOutcome = await this.startAgentWithBusyRetry(
        message,
        parentResolution,
        createdPane,
        spawnRequester,
        spawnDeadline,
        readinessDeadline,
        resolvedWorkingDirectory,
        delivery,
      );
    } catch (error: unknown) {
      if (!(error instanceof SpawnDecisionRefusal) || spawnRequester.waitingStart === undefined) return await this.failureFromStart(
        message,
        createdPane,
        spawnRequester,
        error,
      );
      startOutcome = { kind: "failed", failure: error, dispatch: NOT_DISPATCHED };
    }
    if (startOutcome.kind === "failed" && startOutcome.failure instanceof SpawnDecisionRefusal) {
      const close = await this.closePaneWithTimeout(message.nodeId, createdPane, spawnRequester, undefined, true);
      return close.kind === "closed" ? startOutcome.failure.reply : this.errorMessage(message, "spawn-failed",
        `${startOutcome.failure.message} ${describeCloseFailure(createdPane.paneId, close, this.#daemonCallTimeoutMs)}`, NOT_DISPATCHED, undefined, { action: "agent.start", close });
    }
    // Read before the cleanup below, which can close the pane and its screen with it.
    if ((startOutcome.kind === "failed" || startOutcome.kind === "timed-out")
      && await spawnRequester.codexSignInExpired?.(message.nodeId, createdPane.paneId) === true) {
      return await this.expiredSignInAnswer(message, createdPane, spawnRequester, parentResolution, startOutcome);
    }
    const pending = this.pendingStart(message, createdPane, delivery, startOutcome);
    if (pending !== undefined) return pending;
    const settled = await this.handleStartOutcome(
      message,
      createdPane,
      spawnRequester,
      parentResolution,
      startOutcome,
    );
    if (settled.type === "agent.spawned") {
      if (delivery.orchestratorRoleFailed) return { ...settled, orchestratorRole: "not-set" };
      spawnRequester.onStarted?.(settled);
    }
    return settled;
  }

  // The usual failure handling still decides what happens to the pane. Only the code and the words change.
  private async expiredSignInAnswer(message: AgentSpawnMessage, createdPane: CreatedPane, requester: SpawnRequester,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    startOutcome: Extract<StartOutcome, { kind: "failed" | "timed-out" }>): Promise<ServerMessage> {
    let closed = false;
    const usual = await this.handleStartOutcome(message, createdPane, { ...requester,
      onPaneClosed: pane => { closed = true; requester.onPaneClosed?.(pane); } }, parentResolution, startOutcome);
    if (usual.type !== "error") return usual;
    requester.onStartRefused?.("codex-sign-in-expired");
    const left = closed ? "" : ` Pane ${createdPane.paneId} was left open.`;
    return this.errorMessage(message, "spawn-failed",
      `Codex sign-in expired. Sign in to Codex on that machine, then start again.${left}`, startOutcome.dispatch);
  }

  private deliveryFor(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    progress: SpawnProgress | undefined,
    onDelivered: () => void,
  ): SpawnDelivery {
    const delivery: SpawnDelivery = {
      orchestratorRoleFailed: false,
      deliveredAtMs: undefined,
      settled: false,
      markDelivered: () => {
        // A start acknowledged after the handler replied must not report a stage behind it.
        if (delivery.settled || delivery.deliveredAtMs !== undefined) {
          return;
        }
        delivery.deliveredAtMs = this.#clock();
        onDelivered();
        progress?.({
          type: "agent.spawn.delivered",
          requestId: message.requestId,
          nodeId: message.nodeId,
          name: message.name,
          paneId: createdPane.paneId,
        });
      },
    };
    return delivery;
  }

  // Delivered and then unseen until the deadline is pending with the time waited, never success.
  private pendingStart(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    delivery: SpawnDelivery,
    startOutcome: StartOutcome,
  ): AgentSpawnPendingMessage | undefined {
    const deliveredAtMs = delivery.deliveredAtMs;
    const unobserved = startOutcome.kind === "timed-out"
      || (startOutcome.kind === "failed" && startOutcome.failure instanceof SpawnStartUnobserved);
    if (deliveredAtMs === undefined || !unobserved) {
      return undefined;
    }
    return {
      type: "agent.spawn.pending",
      requestId: message.requestId,
      nodeId: message.nodeId,
      name: message.name,
      paneId: createdPane.paneId,
      waitedMs: Math.max(0, Math.round(this.#clock() - deliveredAtMs)),
      ...(delivery.orchestratorRoleFailed ? { orchestratorRole: "not-set" } : {}),
    };
  }

  private startTimeoutText(message: AgentSpawnMessage, paneId: string, dispatch: string): string {
    if ((message.kind === "gemini" || message.kind === "muse") && dispatch !== NOT_DISPATCHED) {
      return `${message.kind === "muse" ? "Muse" : "Gemini"} start is unconfirmed`;
    }
    return `Starting agent ${message.name} on machine ${message.nodeId} timed out within the ${this.#startTimeoutMs}ms spawn budget; start still pending, so pane ${paneId} was left open.`;
  }

  private timedOutStartReply(message: AgentSpawnMessage, paneId: string, dispatch: string): ErrorMessage {
    const reply = this.errorMessage(
      message,
      "spawn-failed",
      withDispatchDetail(this.startTimeoutText(message, paneId, dispatch), dispatch),
      dispatch,
    );
    return (message.kind === "gemini" || message.kind === "muse") && dispatch !== NOT_DISPATCHED
      ? { ...reply, daemonCode: GEMINI_UNCONFIRMED_FAILURE }
      : reply;
  }

  private async handleStartOutcome(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    spawnRequester: SpawnRequester,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    startOutcome: StartOutcome,
  ): Promise<ServerMessage> {
    if (startOutcome.kind === "busy-exhausted") {
      return await this.resolveBusyExhaustion(message, createdPane, spawnRequester, startOutcome);
    }
    if (startOutcome.kind === "started") {
      const rawReport = startOutcome.rawReport;
      const rawReportRecord = asRecord(rawReport);
      const grouping = readGrouping(rawReportRecord);
      const parsedResult = agentSpawnedSchema.safeParse({
        type: "agent.spawned",
        requestId: message.requestId,
        nodeId: message.nodeId,
        agentId: rawReportRecord?.agentId,
        name: message.name,
        startedState: rawReportRecord?.startedState,
        agentKind: rawReportRecord?.agentKind,
        role: rawReportRecord?.role,
        sessionId: rawReportRecord?.sessionId,
        paneId: rawReportRecord?.paneId,
        parentAgentId: message.parentAgentId,
        trustSeeded: rawReportRecord?.trustSeeded,
        route: rawReportRecord?.route,
        occurrenceId: rawReportRecord?.occurrenceId,
        cairnAgentId: rawReportRecord?.cairnAgentId,
        cairnAgentIdStatus: rawReportRecord?.cairnAgentIdStatus,
        cairnAgentIdReason: rawReportRecord?.cairnAgentIdReason,
      });
      const startedState = parsedResult.success
        ? readStartedState(parsedResult.data.startedState)
        : undefined;
      const plan = parsedResult.success && startedState !== undefined
        ? settleStartOutcome({
            createdPaneId: createdPane.paneId,
            rawReport,
            parsedIdentity: {
              agentId: parsedResult.data.agentId,
              ...(parsedResult.data.agentKind === undefined
                ? {}
                : { agentKind: parsedResult.data.agentKind }),
              ...(parsedResult.data.role === undefined ? {} : { role: parsedResult.data.role }),
              startedState,
              sessionId: parsedResult.data.sessionId,
              paneId: parsedResult.data.paneId,
              occurrenceId: parsedResult.data.occurrenceId,
              ...(parsedResult.data.trustSeeded === undefined
                ? {}
                : { trustSeeded: parsedResult.data.trustSeeded }),
              ...routeFact(parsedResult.data.route),
              ...launchedWith(rawReportRecord ?? {}),
              ...cairnAgentIdentity(parsedResult.data),
              ...grouping,
            },
          })
        : settleStartOutcome({
            createdPaneId: createdPane.paneId,
            rawReport,
            parseError: parsedResult.success
              ? new Error("the started-agent report omitted a valid startedState")
              : parsedResult.error,
          });
      return this.executeStartOutcomePlan(message, plan, parentResolution, startOutcome.dispatch);
    }

    if (startOutcome.kind === "timed-out") {
      return this.timedOutStartReply(message, createdPane.paneId, startOutcome.dispatch);
    }

    return await this.failureFromStart(
      message,
      createdPane,
      spawnRequester,
      startOutcome.failure,
      startOutcome.dispatch,
    );
  }

  private async resolveWorkingDirectory(
    message: AgentSpawnMessage,
    requester: SpawnRequester,
  ): Promise<string | Readonly<{ reason: string; detail?: string }>> {
    if (requester.startOnly !== undefined && requester.recheckWorkspace !== undefined) {
      try { await requester.recheckWorkspace(); return message.workingDirectory; }
      catch (error) { return { reason: "invalid", detail: describeFailure(error) }; }
    }
    if (this.#directoryResolver === undefined) {
      return { reason: "invalid", detail: "Missing paths.spawnRoot" };
    }
    try {
      const result = await this.#directoryResolver.resolve(
        message.nodeId,
        message.workingDirectory,
        requester,
      );
      if ("absolutePath" in result) {
        return result.absolutePath;
      }
      return result;
    } catch {
      return { reason: "invalid" };
    }
  }

  private resolveParent(message: AgentSpawnMessage): SpawnParentResolution {
    if (message.parentAgentId === null) {
      return { kind: "standalone" };
    }
    if (this.#parentRoster === undefined) {
      return {
        kind: "refused",
        message: `Grouping under parent ${message.parentAgentId} needs a connector on node ${message.nodeId}`,
      };
    }
    // An absent parent node means the browser named a parent on the machine being spawned onto,
    // which covers every request a sidecar older than cross-machine grouping could make.
    const parentNodeId = message.parentNodeId ?? message.nodeId;
    if (this.#refusesCrossMachineGrouping(message.nodeId, parentNodeId)) {
      return ungroupedConnectorRefusal(message.nodeId);
    }
    const resolution = resolveSpawnParent(
      this.#parentRoster(),
      parentNodeId,
      message.parentAgentId,
    );
    // A parent on the target machine can still be a lane whose own chain leaves it, so the node
    // that reaches the connector is the one the walk settled on, not the one the request named.
    if (resolution.kind === "grouped"
      && this.#refusesCrossMachineGrouping(message.nodeId, resolution.parentNode)) {
      return ungroupedConnectorRefusal(message.nodeId);
    }
    return resolution;
  }

  #refusesCrossMachineGrouping(targetNodeId: string, parentNodeId: string): boolean {
    return parentNodeId !== targetNodeId
      && this.#supportsQualifiedGrouping?.(targetNodeId) !== true;
  }

  private allowsSpawnKind(kind: AgentSpawnMessage["kind"], requester: SpawnRequester): boolean {
    if (!this.#allowedKinds.has(kind)) return false;
    if (kind === "gemini") {
      return (requester.profileException === "gemini" || requester.profileException === "setup") && requester.profile === null;
    }
    return kind !== "muse" ? true : requester.profileException === kind && requester.profile === null;
  }

  private launchArgsFor(requester: SpawnRequester): readonly string[] {
    return requester.startOnly === undefined && requester.waitingStart === undefined ? this.#agentArgs : [];
  }

  // Not async: without a ticket to ask about, the launch checks start in the caller's own turn.
  private preflightSpawn(message: AgentSpawnMessage, requester: SpawnRequester, placed = false): ReturnType<SpawnHandler["preflightLaunch"]> {
    return requester.ticketRefusal === undefined ? this.preflightLaunch(message, requester, placed)
      : this.preflightTicketed(message, requester, requester.ticketRefusal, placed);
  }

  /** Refuses a ticket for its team before the launch checks; a managed start has read the machine's route by then. */
  private async preflightTicketed(message: AgentSpawnMessage, requester: SpawnRequester, ticketRefusal: () => Promise<string | undefined>,
    placed: boolean): ReturnType<SpawnHandler["preflightLaunch"]> {
    const refused = await ticketRefusal();
    if (refused === undefined) return await this.preflightLaunch(message, requester, placed);
    return { kind: "error", response: this.preSendError(message, "validation-failed", refused, "ticket") };
  }

  private async preflightLaunch(
    message: AgentSpawnMessage,
    requester: SpawnRequester,
    placed = false,
  ): Promise<
    ReadySpawn
    | Readonly<{ kind: "error"; response: ErrorMessage }>
  > {
    let machineConnected: boolean;
    try {
      machineConnected = this.#machines.isConnected(message.nodeId);
    } catch (error: unknown) {
      return {
        kind: "error",
        response: this.preSendError(
          message,
          "internal",
          `Could not check machine ${message.nodeId}: ${describeFailure(error)}`,
        ),
      };
    }
    if (!machineConnected) {
      return {
        kind: "error",
        response: this.preSendError(
          message,
          "machine-not-connected",
          `Machine ${message.nodeId} is not connected`,
        ),
      };
    }
    if (!this.allowsSpawnKind(message.kind, requester)) {
      return {
        kind: "error",
        response: this.preSendError(
          message,
          "validation-failed",
          `Agent kind ${message.kind} is not supported by the connected daemon`,
          "kind",
        ),
      };
    }
    // A refused name must not leave an unused shell pane on the target machine.
    if (!isValidAgentName(message.name) || (isWaitingStartName(message.name) && requester.waitingStart === undefined)) {
      return {
        kind: "error",
        response: this.preSendError(message, "validation-failed", "Agent name is invalid.", "name"),
      };
    }
    const permissionMode = message.permissionMode ?? "default";
    // The connector refuses too; checking here first means a refused bypass never creates a pane.
    const bypassRefusal = this.bypassRefusal(message, permissionMode);
    if (bypassRefusal !== undefined) {
      return { kind: "error", response: this.preSendError(message, "validation-failed", bypassRefusal, "permissionMode") };
    }
    const orchestratorRefusal = this.orchestratorRefusal(message, requester);
    if (orchestratorRefusal !== undefined) {
      return { kind: "error", response: this.preSendError(message, "validation-failed", orchestratorRefusal, "orchestrator") };
    }
    const resumeRefusal = this.resumeRefusal(message);
    if (resumeRefusal !== undefined) {
      return {
        kind: "error",
        response: this.preSendError(message, "validation-failed", resumeRefusal, "resumeSessionId"),
      };
    }
    // Checked here as well as on the connector, so a refused arg list never creates a workspace.
    const launchArgs = checkAgentLaunchArgs(message.kind, this.launchArgsFor(requester), permissionMode);
    if (!launchArgs.accepted) {
      return {
        kind: "error",
        response: this.preSendError(message, "validation-failed", launchArgs.reason),
      };
    }
    const launchRefusal = this.launchRefusal(message, requester);
    if (launchRefusal !== undefined) return { kind: "error", response: launchRefusal };
    // Only a paid start waits here: an await on every start would move the reservation's ordering.
    const checked = message.paidKey === undefined ? undefined : await this.paidLaunch(message, message.paidKey, requester, placed);
    if (checked !== undefined && "message" in checked) {
      return { kind: "error", response: this.startRefusal(message, checked.message, checked.scope === "machine") };
    }
    const paidRoute = checked?.paidRoute;
    const parentResolution = this.resolveParent(message);
    if (parentResolution.kind === "refused") {
      return {
        kind: "error",
        response: this.preSendError(
          message,
          "validation-failed",
          parentResolution.message,
          "parentAgentId",
        ),
      };
    }
    if ((requester.kickoffBytes?.(parentResolution) ?? 0) > MAX_SESSION_KEYS_BYTES) {
      return {
        kind: "error",
        response: this.preSendError(message, "validation-failed", "Kickoff exceeds the 64 KiB input limit", "firstPrompt"),
      };
    }
    const resolvedWorkingDirectory = await this.resolveWorkingDirectory(message, requester);
    if (requester.waitingStart !== undefined && resolvedWorkingDirectory !== requester.waitingStart.workingDirectory) {
      return { kind: "error", response: this.preSendError(message, "validation-failed", AGENT_SWITCH_REFUSALS.folderUnavailable) };
    }
    return typeof resolvedWorkingDirectory === "string"
      ? { kind: "ready", parentResolution, resolvedWorkingDirectory, paidRoute }
      : {
          kind: "error",
          response: this.preSendError(
            message,
            "validation-failed",
            workingDirectoryFailureMessage(resolvedWorkingDirectory),
            "workingDirectory",
          ),
        };
  }

  private bypassRefusal(message: AgentSpawnMessage, permissionMode: NonNullable<AgentSpawnMessage["permissionMode"]>): string | undefined {
    if (permissionMode !== "bypass") return undefined;
    const bypass = this.#bypassFor?.(message.nodeId);
    if (bypass === "not-allowed") return `Bypass is not allowed on ${message.nodeId}.`;
    if (bypass !== "allowed") return `Update ${PRODUCT_NAME} on ${message.nodeId} to use bypass.`;
    if (this.lacksMuseRead(message)) {
      return `Muse can't run in bypass on ${message.nodeId} yet: ${PRODUCT_NAME} can't show its Bypass mark there.`;
    }
    return undefined;
  }

  private orchestratorRefusal(message: AgentSpawnMessage, requester: SpawnRequester): string | undefined {
    const startsOrchestrator = message.orchestrator === true
      || requester.orchestrator === true
      || roleForAgentName(message.name) === "orchestrator";
    if (!startsOrchestrator || !this.lacksMuseRead(message)) return undefined;
    return `Muse can't be an orchestrator on ${message.nodeId} yet.`;
  }

  private lacksMuseRead(message: AgentSpawnMessage): boolean {
    return message.kind === "muse" && this.#museReadFor?.(message.nodeId) !== true;
  }

  private launchRefusal(message: AgentSpawnMessage, requester: SpawnRequester): ErrorMessage | undefined {
    // The connector refuses it too, but only after workspace.create has opened a pane.
    const route = this.#launchRouteFor?.(message.nodeId, message.kind);
    const ownRefusal = ownRouteRefusal(message, route, requester);
    const gatewayRefusal = ownRefusal === undefined
      ? this.#gatewayStartRefusal?.(message.nodeId, message.kind, message.paidKey !== undefined) : undefined;
    const localRefusal = ownRefusal ?? gatewayRefusal
      ?? (message.paidKey === undefined ? this.routeRefusal(message, route) : undefined);
    if (localRefusal !== undefined) {
      const response = this.startRefusal(message, localRefusal, gatewayRefusal === undefined);
      return message.kind === "gemini" && localRefusal === unusableRoute(message, route)
        ? { ...response, daemonCode: GEMINI_ROUTE_UNUSABLE_FAILURE } : response;
    }
    return undefined;
  }

  private startRefusal(message: AgentSpawnMessage, refusal: string, thisMachine: boolean): ErrorMessage {
    const response = this.preSendError(message, "validation-failed", refusal);
    if (message.paidKey !== undefined && !thisMachine) this.#paidStartRefusals.add(response);
    return response;
  }

  private routeRefusal(message: AgentSpawnMessage, route: LaunchRoute | undefined): string | undefined {
    return unusableRoute(message, route) ?? this.#accountRefusalFor(message.nodeId, message.kind);
  }

  private async paidRefusal(message: AgentSpawnMessage, name: string, requester: SpawnRequester): Promise<PaidKeyRefusal | undefined> {
    const grok = isGrokAccount(name);
    // Lane automation may start agents, but money is the operator's.
    if (requester.operator !== true) {
      return paidStartRefusal(grok ? "Only the operator can start on the Grok account." : "Only the operator can start on a paid key.");
    }
    if (grok ? message.kind !== "codex" : message.kind !== "claude" && message.kind !== "codex") {
      return paidStartRefusal(grok ? "The Grok account starts Codex only." : "A paid key starts Claude or Codex only.");
    }
    if (requester.profile != null) {
      return paidStartRefusal(grok ? "A pinned profile cannot use the Grok account." : "A pinned profile cannot use a paid key.");
    }
    // OpenAI keys are not among the Claude accounts: the machine's answer about key and model proves a Codex start.
    if (message.kind === "codex") return undefined;
    if (this.#paidKeyRefusalFor === undefined) return paidStartRefusal("Paid keys could not be read. Try again.");
    return await this.#paidKeyRefusalFor(message.nodeId, name);
  }

  private async paidLaunch(message: AgentSpawnMessage, name: string, requester: SpawnRequester, placed: boolean): Promise<LaunchCheck> {
    const refusal = await this.paidRefusal(message, name, requester);
    if (refusal !== undefined || message.kind !== "codex") return refusal;
    const asked = await this.paidCodexAnswer(message, name, placed);
    return "message" in asked ? asked : { paidRoute: asked };
  }

  /** Asked before anything is made: the model has to be served, and the start takes the route of the answer. */
  private async paidCodexAnswer(message: AgentSpawnMessage, name: string, placed: boolean): Promise<ManagedRoute | PaidKeyRefusal> {
    const grok = isGrokAccount(name);
    // Only a placed start carries the route the connector compares.
    if (!placed) return paidStartRefusal(grok ? "A Grok agent starts from the start form." : "A paid Codex agent starts from the start form.");
    const asked = message.resumeSessionId === undefined ? undefined : { name, sessionId: message.resumeSessionId };
    const payload = message.model === undefined ? asked : { name, model: message.model };
    if (payload === undefined) return paidStartRefusal(grok ? "Choose a model for the Grok account." : "Choose a model for a paid key.");
    if (grok && message.model !== undefined) {
      const limits = grokModelLimits(message.model);
      if (limits === undefined) return paidStartRefusal("The Grok account does not support that model.");
      if (message.resumeSessionId === undefined && message.effort !== undefined
        && !(limits.levels as readonly string[]).includes(message.effort)) {
        return paidStartRefusal("That Grok model does not accept that reasoning effort.");
      }
    }
    const answer = await paidCodexModelAnswer(name, () => this.#readPaidModel?.(message.nodeId, payload),
      error => this.#onDiagnostic(`Paid model question on ${message.nodeId} failed: ${describeFailure(error)}`));
    if (typeof answer !== "string") return answer;
    return answer === (grok ? GROK_MODELS_UNREAD : PAID_MODELS_UNREAD) ? { message: answer, scope: "machine" } : paidStartRefusal(answer);
  }

  /** The connector checks the conversation again; this only spares an empty pane. */
  private resumeRefusal(message: AgentSpawnMessage): string | undefined {
    const sessionId = message.resumeSessionId;
    if (sessionId === undefined) {
      return undefined;
    }
    if (this.#resumeFor?.(message.nodeId) !== true) {
      return `Update ${PRODUCT_NAME} on ${message.nodeId} to resume.`;
    }
    const open = this.#openSessionFor?.(message.nodeId, sessionId);
    return open === undefined ? undefined : `Already open in ${open.name}.`;
  }

  private createPaneFailure(message: AgentSpawnMessage, error: unknown, requester: SpawnRequester): ErrorMessage {
    if (requester.waitingStart !== undefined && error instanceof StartAlreadyPending) throw error;
    if (error instanceof ReservationRefused) {
      return this.preSendError(message, "spawn-failed", withDispatchDetail(error.message, "not dispatched"));
    }
    if (error instanceof SpawnProfileFailure) return this.profileFailure(message, error, requester);
    if (error instanceof SpawnCapabilityAbsent) {
      return this.preSendError(
        message,
        "validation-failed",
        `Machine ${message.nodeId} cannot act yet because it lacks ${error.action} (not dispatched)`,
      );
    }
    if (error instanceof SpawnAdapterFailure && error.code === UPGRADE_NEEDED) requester.onStartRefused?.(error.code);
    return this.errorMessage(
      message, "spawn-failed",
      `Could not create a pane for agent ${message.name} on machine ${message.nodeId}: ${describeFailure(error)}`,
      dispatchForFailure(error, DISPATCH_UNCONFIRMED),
    );
  }

  private profileFailure(message: AgentSpawnMessage, error: SpawnProfileFailure, requester: SpawnRequester): ErrorMessage {
    if (error.code === "profile-busy" && !(requester.profileCancelSignal?.aborted ?? this.senderGone(requester))) {
      this.#onDiagnostic(`Start on ${message.nodeId} refused: profile read busy`);
    }
    return this.errorMessage(message, "spawn-failed", error.code, error.dispatch, "profile");
  }

  private async readApprovedProfile(requester: SpawnRequester, read: NonNullable<SpawnRequester["readApprovedProfile"]>): Promise<AgentProfileIdentity | null | "profile-busy" | "profile-unverified"> {
    const stop = new AbortController();
    const signal = requester.signal === undefined ? stop.signal : AbortSignal.any([requester.signal, stop.signal]);
    const outcome = await waitUntilBeforeDeadline(read(signal), Deadline.after(canaryStartBudget(requester, this.#startTimeoutMs), this.#clock), this.#timer, signal);
    stop.abort();
    if (outcome.kind === "rejected") throw outcome.error;
    if (outcome.kind === "timed-out" || outcome.value === "busy") return "profile-busy";
    return outcome.value === "unavailable" ? "profile-unverified" : outcome.value;
  }

  private async startAgent(
    message: AgentSpawnMessage,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    spawnDeadline: number,
    resolvedWorkingDirectory: string,
    delivery?: SpawnDelivery,
  ): Promise<StartOutcome> {
    let dispatch: string | undefined;
    requester.checkDecision?.();
    const cairnAgentId = requester.startOnly === undefined ? this.#mintCairnAgentId() : undefined;
    requester.checkDecision?.(cairnAgentId);
    const role = requester.orchestrator === true ? "orchestrator" : "lane";
    let orchestratorRoleFailed = false;
    if (cairnAgentId !== undefined && message.resumeSessionId === undefined && requester.waitingStart === undefined) {
      try {
        this.#recordStartRole?.(message.nodeId, cairnAgentId, role);
      } catch (error: unknown) {
        this.#onDiagnostic(`Could not save start role ${role} for ${cairnAgentId} on ${message.nodeId}: ${describeFailure(error)}`);
        orchestratorRoleFailed = role === "orchestrator";
      }
      if (!orchestratorRoleFailed) requester.onCairnAgentId?.(message.nodeId, cairnAgentId);
    }
    if (delivery !== undefined) delivery.orchestratorRoleFailed = orchestratorRoleFailed;
    const startPromise = this.#port.startAgent(message.nodeId, createdPane, {
      name: message.name,
      kind: message.kind,
      args: this.launchArgsFor(requester),
      ...(message.model === undefined ? {} : { model: message.model }),
      ...(message.effort === undefined ? {} : { effort: message.effort }),
      permissionMode: message.permissionMode ?? "default",
      ...(parentResolution.kind === "grouped" ? { parentName: parentResolution.parentName, parentNode: parentResolution.parentNode } : {}),
      ...this.startPlacement(message, parentResolution, requester),
      ...(orchestratorRoleFailed ? { agentRole: "lane" as const } : {}),
      deadlineMs: spawnDeadline,
      workingDirectory: resolvedWorkingDirectory,
      ...(cairnAgentId === undefined ? {} : { cairnAgentId }),
      ...(message.resumeSessionId === undefined ? {} : { resumeSessionId: message.resumeSessionId }),
      ...(requester.fromLane === true ? { relayed: true as const } : {}),
      ...(message.paidKey === undefined ? {} : { paidKey: message.paidKey }),
      ...(delivery === undefined ? {} : { onDelivered: delivery.markDelivered }),
      onSent: (requestId) => { dispatch = `request=${requestId}`; },
    }, requester);
    const startResult = await withDeadline(
      startPromise,
      spawnDeadline,
      this.#clock,
      this.#timer,
    );
    if (startResult.kind === "timed-out") {
      return { kind: "timed-out", dispatch: dispatch ?? NOT_DISPATCHED };
    }
    if (startResult.kind === "rejected") {
      return { kind: "failed", failure: startResult.error, dispatch: dispatchForFailure(startResult.error, dispatch ?? DISPATCH_UNCONFIRMED) };
    }
    return { kind: "started", rawReport: startResult.value, dispatch: dispatch ?? DISPATCH_UNCONFIRMED };
  }

  private async startAgentWithBusyRetry(
    message: AgentSpawnMessage,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    spawnDeadline: number,
    readinessDeadline: number,
    resolvedWorkingDirectory: string,
    delivery: SpawnDelivery,
  ): Promise<StartOutcome> {
    let startOutcome = await this.tryStartAgent(
      message,
      parentResolution,
      createdPane,
      requester,
      spawnDeadline,
      resolvedWorkingDirectory,
      delivery,
    );
    if (requester.reservation !== undefined && startOutcome.kind === "failed" && isPaneBusyFailure(startOutcome.failure)) {
      return { kind: "busy-exhausted", failure: startOutcome.failure, dispatch: startOutcome.dispatch, stop: "reserved" };
    }
    while (startOutcome.kind === "failed" && isPaneBusyFailure(startOutcome.failure)) {
      const { failure, dispatch } = startOutcome;
      const readiness = await this.waitForPaneReady(message.nodeId, createdPane, requester, readinessDeadline);
      if (readiness.kind === "failed") {
        return { kind: "busy-exhausted", failure, dispatch, stop: "readiness-error", retryFailure: readiness.error };
      }
      if (readiness.kind === "expired") {
        return { kind: "busy-exhausted", failure, dispatch, stop: "readiness-deadline" };
      }

      try {
        if (!await this.waitForRetryBackoff(readinessDeadline)) {
          return { kind: "busy-exhausted", failure, dispatch, stop: "readiness-deadline" };
        }
      } catch (error: unknown) {
        return { kind: "busy-exhausted", failure, dispatch, stop: "backoff-error", retryFailure: error };
      }
      if (this.#clock() >= spawnDeadline) {
        return { kind: "busy-exhausted", failure, dispatch, stop: "spawn-deadline" };
      }
      startOutcome = await this.tryStartAgent(
        message,
        parentResolution,
        createdPane,
        requester,
        spawnDeadline,
        resolvedWorkingDirectory,
        delivery,
      );
    }
    return startOutcome;
  }

  private async tryStartAgent(
    message: AgentSpawnMessage,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    spawnDeadline: number,
    resolvedWorkingDirectory: string,
    delivery?: SpawnDelivery,
  ): Promise<StartOutcome> {
    try {
      if (this.#clock() >= spawnDeadline) {
        throw new SpawnAdapterFailure("Spawn deadline expired before agent start", { dispatch: "not dispatched" });
      }
      const outcome = await this.startAgent(
        message,
        parentResolution,
        createdPane,
        requester,
        spawnDeadline,
        resolvedWorkingDirectory,
        delivery,
      );
      if (outcome.kind === "started" || outcome.dispatch !== NOT_DISPATCHED) requester.onStartMaybeSent?.();
      return outcome;
    } catch (error: unknown) {
      const dispatch = dispatchForFailure(error, DISPATCH_UNCONFIRMED);
      if (dispatch !== NOT_DISPATCHED) requester.onStartMaybeSent?.();
      return { kind: "failed", failure: error, dispatch };
    }
  }

  private async waitForPaneReady(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
    deadline: number,
  ): Promise<Extract<PaneReadiness, { kind: "expired" | "failed" }> | Readonly<{ kind: "ready"; dispatch: string }>> {
    let lastSentDispatch: string | undefined;
    const overallDeadline = Deadline.at(deadline, this.#clock);
    try {
      while (!overallDeadline.expired()) {
        let probeDispatch: string | undefined;
        const probe = await withDeadline(
          Promise.resolve().then(() => this.#port.isPaneReady(
            nodeId, pane, requester, requestId => { probeDispatch = `request=${requestId}`; }, overallDeadline,
          )),
          deadline, this.#clock, this.#timer,
        );
        if (probe.kind === "timed-out") return { kind: "expired", dispatch: probeDispatch ?? NOT_DISPATCHED };
        if (probe.kind === "rejected") {
          return { kind: "failed", error: probe.error, dispatch: dispatchForFailure(probe.error, probeDispatch ?? NOT_DISPATCHED) };
        }
        if (probe.value.kind === "ready") return { kind: "ready", dispatch: probeDispatch ?? NOT_DISPATCHED };
        if (probe.value.kind === "failed" || probe.value.kind === "expired") return probe.value;
        const retryDispatch = probe.value.kind === "probe-timed-out" ? probe.value.dispatch : probeDispatch;
        if (retryDispatch !== undefined && retryDispatch !== NOT_DISPATCHED) lastSentDispatch = retryDispatch;
        if (!await this.waitForRetryBackoff(deadline)) break;
      }
    } catch (error: unknown) {
      return { kind: "failed", error, dispatch: dispatchForFailure(error, NOT_DISPATCHED) };
    }
    return { kind: "expired", dispatch: lastSentDispatch ?? NOT_DISPATCHED };
  }

  private async waitForRetryBackoff(deadline: number): Promise<boolean> {
    const remainingMs = deadline - this.#clock();
    const delayMs = Math.max(0, Math.min(this.#busyRetryBackoffMs, remainingMs));
    const delayResult = await withDeadline(
      Promise.resolve().then(() => this.#delay(delayMs)),
      deadline,
      this.#clock,
      this.#timer,
    );
    if (delayResult.kind === "rejected") {
      throw delayResult.error;
    }
    return this.#clock() < deadline;
  }

  private async failureAfterReadiness(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    readiness: Extract<PaneReadiness, { kind: "expired" | "failed" }>,
    words?: string,
  ): Promise<ErrorMessage> {
    const occupancy = await this.readPaneOccupancy(message.nodeId, createdPane, requester);
    const reason = readiness.kind === "expired"
      ? `did not become an available shell within ${this.#readinessTimeoutMs}ms`
      : describeFailure(readiness.error);
    const logPrefix = `spawn ${message.requestId}: pane ${createdPane.paneId} on machine ${message.nodeId} ${reason}; occupancy is ${describePaneOccupancy(occupancy)}`;
    const shortLine = words ?? (readiness.kind === "expired"
      ? withDispatchDetail(`The shell on ${message.nodeId} took too long to start.`, readiness.dispatch === NOT_DISPATCHED ? undefined : readiness.dispatch)
      : `Could not check whether pane ${createdPane.paneId} was ready on machine ${message.nodeId}: ${relaySpawnFailureText(reason, readiness.dispatch)}.`);
    if (occupancy.status !== "empty" && occupancy.agentRecord !== "absent") {
      this.#onDiagnostic(`${logPrefix}; the pane was left open.`);
      const line = readiness.kind === "failed" ? `${shortLine} Pane ${createdPane.paneId} was left open because readiness was not established.` : shortLine;
      return this.errorMessage(message, "spawn-failed", line, readiness.dispatch);
    }
    const closeOutcome = await this.closePaneWithTimeout(message.nodeId, createdPane, requester);
    if (closeOutcome.kind === "closed") {
      this.#onDiagnostic(`${logPrefix}; the pane was closed.`);
      return this.errorMessage(message, "spawn-failed", shortLine, readiness.dispatch);
    }
    const closeFailure = describeCloseFailure(createdPane.paneId, closeOutcome, this.#daemonCallTimeoutMs);
    this.#onDiagnostic(`${logPrefix}; ${closeFailure}`);
    const line = readiness.kind === "expired" && (closeOutcome.kind === "retained" || closeOutcome.dispatch === NOT_DISPATCHED)
      ? `${shortLine} A pane may still be open.` : `${shortLine} ${closeFailure}`;
    return this.errorMessage(message, "spawn-failed", line, readiness.dispatch, undefined, { action: "pane.readiness", close: closeOutcome });
  }

  private async resolveBusyExhaustion(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    outcome: Extract<StartOutcome, { kind: "busy-exhausted" }>,
  ): Promise<ErrorMessage> {
    const retryFailure = outcome.retryFailure === undefined ? "" : ` ${describeFailure(outcome.retryFailure)}.`;
    const { dispatch } = outcome;
    const failureMessage = `Could not start agent ${message.name} on machine ${message.nodeId} in pane ${createdPane.paneId}: ${describeFailure(outcome.failure)}. ${busyStopText(outcome.stop)}${retryFailure}`;
    if (outcome.stop === "reserved") {
      return this.errorMessage(message, "spawn-failed", `${failureMessage} Pane ${createdPane.paneId} was left open.`, dispatch);
    }
    const occupancy = await this.readPaneOccupancy(message.nodeId, createdPane, requester);
    if (occupancy.status === "empty") {
      return this.failureWithPaneCleanup(
        message,
        createdPane,
        requester,
        `${failureMessage} Pane ${createdPane.paneId} was empty`,
        dispatch, false,
      );
    }
    return this.errorMessage(
      message,
      "spawn-failed",
      `${failureMessage} Pane ${createdPane.paneId} was left open because occupancy is ${describePaneOccupancy(occupancy)}.`, dispatch,
    );
  }

  private async failureFromStart(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    failureValue: unknown,
    dispatch = dispatchForFailure(failureValue, DISPATCH_UNCONFIRMED),
  ): Promise<ErrorMessage> {
    if (failureValue instanceof SpawnLaunchFenced) {
      const closed = await this.closePaneWithTimeout(message.nodeId, createdPane, requester, failureValue.proof);
      if (closed.kind === "closed") {
        requester.onFencedLaunchClosed?.();
        return this.errorMessage(message, "spawn-failed", withDispatchDetail("Agent did not start", dispatch), dispatch);
      }
      return this.errorMessage(message, "spawn-failed", `${describeFailure(failureValue)}. ${describeCloseFailure(createdPane.paneId, closed, this.#daemonCallTimeoutMs)}`,
        dispatch, undefined, { action: "agent.start", close: closed });
    }
    const failure = describeSpawnFailure(failureValue, {
      name: message.name,
      nodeId: message.nodeId,
    });
    if (failure.code !== undefined && AGENT_CLI_START_REFUSAL_CODES.has(failure.code)) {
      requester.onStartRefused?.(failure.code);
      const closeOutcome = await this.closePaneWithTimeout(message.nodeId, createdPane, requester);
      const line = failure.code === "mcp-list-unavailable" || failure.code === "codex-version-mismatch" ? failure.message
        : withDispatchDetail(agentCliRefusalLine(failure.code, message.nodeId), dispatch);
      const reply = this.errorMessage(message, "spawn-failed", closeOutcome.kind === "closed"
        ? line : `${line}. ${describeCloseFailure(createdPane.paneId, closeOutcome, this.#daemonCallTimeoutMs)}`,
        dispatch, undefined, { action: "agent.start", close: closeOutcome });
      // The code says nothing is left behind, so a pane that did not close never carries it.
      return closeOutcome.kind === "closed" ? { ...reply, daemonCode: failure.code } : reply;
    }
    const gatewayReply = await this.handleGatewayOrModelFailure(message, createdPane, requester, failure, dispatch);
    if (gatewayReply !== undefined) return gatewayReply;
    if (failure.code === "stale-fence") {
      return await this.staleFenceStart(message, createdPane, requester, failure.message, dispatch);
    }
    if (failure.code === "session-not-found") {
      requester.onStartRefused?.(failure.code);
      // The port wrote this sentence, request ID included, because only it reads the reason.
      return await this.resumeRefusalWithPaneCleanup(message, createdPane, requester, failure.message, dispatch);
    }
    const resumeLine = resumeRefusalLine(failure.code, message.nodeId);
    if (resumeLine !== undefined) {
      return await this.resumeRefusalWithPaneCleanup(message, createdPane, requester, withDispatchDetail(resumeLine, dispatch), dispatch);
    }
    const failureMessage = failure.code === "agent_name_taken"
      ? appendCandidatesLine(failure.message, failure.candidatesLine)
      : failure.message;
    const errorCode: ErrorMessage["code"] = failure.code === "agent_name_taken"
      ? "agent-name-taken"
      : "spawn-failed";
    const startMessage = `Could not start agent ${message.name} on machine ${message.nodeId} in pane ${createdPane.paneId}: ${failureMessage}`;
    if (failure.code !== "agent_name_taken" || failure.agentPresent !== undefined) {
      return await this.finishStartFailure(message, createdPane, requester, failure, startMessage, dispatch, errorCode);
    }

    const occupancy = await this.readPaneOccupancy(message.nodeId, createdPane, requester);
    if (occupancy.status === "empty") {
      return this.failureWithPaneCleanup(
        message,
        createdPane,
        requester,
        startMessage,
        dispatch, false,
        errorCode,
      );
    }
    return this.errorMessage(
      message,
      errorCode,
      `${startMessage}. Pane ${createdPane.paneId} was left open because occupancy is ${describePaneOccupancy(occupancy)}.`, dispatch,
    );
  }

  private async finishStartFailure(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    failure: SpawnFailureDetails,
    startMessage: string,
    dispatch: string,
    errorCode: ErrorMessage["code"],
  ): Promise<ErrorMessage> {
    const reply = await this.failureWithPaneCleanup(
      message,
      createdPane,
      requester,
      startMessage,
      dispatch,
      failure.agentPresent,
      errorCode,
    );
    return failure.code === GEMINI_UNCONFIRMED_FAILURE || (requester.waitingStart !== undefined && failure.code !== undefined)
      ? { ...reply, daemonCode: failure.code }
      : reply;
  }

  // A fence refusal says the refused write never happened, not that the start wrote nothing earlier, so read the pane first.
  private async staleFenceStart(message: AgentSpawnMessage, createdPane: CreatedPane, requester: SpawnRequester,
    failureMessage: string, dispatch: string): Promise<ErrorMessage> {
    const line = `Could not start agent ${message.name} on machine ${message.nodeId} in pane ${createdPane.paneId}: ${failureMessage}`;
    const occupancy = await this.readPaneOccupancy(message.nodeId, createdPane, requester);
    if (occupancy.status !== "empty") {
      return this.errorMessage(message, "spawn-failed",
        `${line}. Pane ${createdPane.paneId} was left open because occupancy is ${describePaneOccupancy(occupancy)}.`, dispatch);
    }
    const closed = await this.closePaneWithTimeout(message.nodeId, createdPane, requester, undefined,
      this.#conditionalCloseFor?.(message.nodeId) === true);
    if (closed.kind !== "closed") {
      return this.errorMessage(message, "spawn-failed", `${line}. ${describeCloseFailure(createdPane.paneId, closed, this.#daemonCallTimeoutMs)}`,
        dispatch, undefined, { action: "agent.start", close: closed });
    }
    requester.onStartRefused?.("stale-fence");
    return this.errorMessage(message, "spawn-failed", `${line}. Pane ${createdPane.paneId} was closed.`, dispatch);
  }

  // The connector refused before its daemon write, so the pane is empty and closing it is safe.
  private async resumeRefusalWithPaneCleanup(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    line: string,
    dispatch: string,
  ): Promise<ErrorMessage> {
    const closeOutcome = await this.closePaneWithTimeout(message.nodeId, createdPane, requester);
    if (closeOutcome.kind === "closed") {
      return this.errorMessage(message, "spawn-failed", line, dispatch, "resumeSessionId");
    }
    const closeFailure = describeCloseFailure(createdPane.paneId, closeOutcome, this.#daemonCallTimeoutMs);
    this.#onDiagnostic(`resume ${message.name} refused on ${message.nodeId}: ${closeFailure}`);
    return this.errorMessage(message, "spawn-failed", `${line} ${closeFailure}`, dispatch, "resumeSessionId", { action: "agent.start", close: closeOutcome });
  }

  private async readPaneOccupancy(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
  ): Promise<PaneOccupancy> {
    const occupancyResult = await this.runDaemonCall(
      () => this.#port.getPaneOccupancy(nodeId, pane, requester),
    );
    if (occupancyResult.kind === "timed-out") {
      return {
        status: "unknown",
        detail: `occupancy read timed out after ${this.#daemonCallTimeoutMs}ms`,
      };
    }
    if (occupancyResult.kind === "rejected") {
      return {
        status: "unknown",
        detail: `occupancy read failed: ${describeFailure(occupancyResult.error)}`,
      };
    }
    return occupancyResult.value;
  }

  private async runDaemonCall<TValue>(
    call: () => Promise<TValue>,
  ): Promise<DeadlineOutcome<TValue>> {
    return await withTimeout(
      Promise.resolve().then(call),
      this.#daemonCallTimeoutMs,
      this.#clock,
      this.#timer,
    );
  }

  private executeStartOutcomePlan(
    message: AgentSpawnMessage,
    plan: StartOutcomePlan,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
    dispatch: string,
  ): ServerMessage {
    if (plan.kind === "spawned") {
      return this.spawnedMessage(message, plan.identity, parentResolution);
    }

    return this.errorMessage(message, "spawn-failed", plan.message, dispatch);
  }

  private assertCurrentLaunchFence(
    pane: CreatedPane,
    reservation: SpawnRequester["reservation"],
    fencedStart: RecoveredAttempt,
  ): asserts fencedStart is RecoveredAttempt & { isCurrent: () => boolean } {
    const outcome = fencedStart.outcome;
    if (reservation === undefined || outcome.kind !== "bound" || outcome.start !== "consumed"
      || outcome.settlement?.kind !== "fenced" || outcome.settlement.attemptId !== reservation.id
      || outcome.pane.paneId !== pane.paneId || outcome.pane.terminalId !== pane.terminalId
      || outcome.pane.workspaceId !== pane.workspaceId || fencedStart.isCurrent?.() !== true) {
      throw new Error("Launch fence is unconfirmed");
    }
  }

  private async closePaneWithTimeout(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
    fencedStart?: RecoveredAttempt,
    requireEmpty = false,
  ): Promise<ClosePaneOutcome> {
    const closeDeadline = Deadline.after(Math.min(this.#daemonCallTimeoutMs, requester.startOnly?.remainingMs?.() ?? Infinity), this.#clock);
    let dispatch: string | undefined;
    const close = async () => {
      const reservation = requester.reservation;
      let proof: RecoveredAttempt | undefined;
      if (fencedStart !== undefined) {
        this.assertCurrentLaunchFence(pane, reservation, fencedStart);
        const occupancy = await this.readPaneOccupancy(nodeId, pane, requester);
        if (occupancy.status !== "empty" || !fencedStart.isCurrent()) {
          throw new Error("Empty launch pane is unconfirmed");
        }
        proof = fencedStart;
      } else if (reservation?.canClose() === false) {
        const checked = await this.verifyManagedCloseProof(nodeId, pane, requester, reservation.id);
        if (checked.kind === "retained") return { kind: "retained" } as const;
        proof = checked.proof;
      }
      if (closeDeadline.expired()) return { kind: "timed-out", dispatch: NOT_DISPATCHED } as const;
      await this.#port.closePane(nodeId, pane, requester, requireEmpty || proof !== undefined,
        requestId => { dispatch = `request=${requestId}`; }, closeDeadline);
      return { kind: "closed", proof } as const;
    };
    const closeResult = await withDeadline(Promise.resolve().then(close), closeDeadline.atMs, this.#clock, this.#timer);
    if (closeResult.kind === "timed-out") {
      return { kind: "timed-out", dispatch: dispatch ?? NOT_DISPATCHED };
    }
    if (closeResult.kind === "rejected") {
      return { kind: "failed", error: closeResult.error, dispatch: dispatchForFailure(closeResult.error, dispatch ?? NOT_DISPATCHED) };
    }
    if (closeResult.value.kind !== "closed") return closeResult.value;
    if (closeResult.value.proof !== undefined) requester.reservation?.closed(closeResult.value.proof);
    requester.onPaneClosed?.(pane);
    return { kind: "closed" };
  }

  /** One builder, so the acknowledgement and the feed can never disagree about a launch. */
  private launchFor(
    message: AgentSpawnMessage,
    observedKind?: SupportedAgentKind,
  ): AgentLaunchRecord {
    return {
      agentName: message.name,
      harness: observedKind ?? message.kind,
      ...(message.model === undefined ? {} : { model: message.model }),
      ...(message.effort === undefined ? {} : { effort: message.effort }),
    };
  }

  private spawnedMessage(
    message: AgentSpawnMessage,
    identity: StartedAgent,
    parentResolution: Exclude<SpawnParentResolution, { kind: "refused" }>,
  ): ServerMessage {
    const { parentRef, ...fields } = this.spawnReplyFields(message, parentResolution);
    const ungrouped = identity.groupingStatus === "ungrouped";
    return {
      ...fields,
      type: "agent.spawned",
      requestId: message.requestId,
      nodeId: message.nodeId,
      agentId: identity.agentId,
      ...(identity.agentKind === undefined ? {} : { agentKind: identity.agentKind }),
      ...(identity.role === undefined || message.orchestrator === true ? {} : { role: identity.role }),
      harness: identity.agentKind ?? message.kind,
      startedState: identity.startedState,
      sessionId: identity.sessionId,
      paneId: identity.paneId,
      parentAgentId: ungrouped ? null : fields.parentAgentId,
      ...(ungrouped || parentRef === undefined ? {} : { parentRef }),
      ...(identity.trustSeeded === undefined ? {} : { trustSeeded: identity.trustSeeded }),
      ...(identity.modelUnchecked === true ? { modelUnchecked: true as const } : {}),
      ...routeFact(identity.route),
      ...launchedWith(identity),
      ...cairnAgentIdentity(identity),
      ...(identity.groupingStatus === "grouped" ? { groupingStatus: "grouped" as const } : {}),
      ...(identity.groupingStatus === "ungrouped"
        ? {
            groupingStatus: "ungrouped" as const,
            ...(identity.groupingReason === undefined ? {} : { groupingReason: identity.groupingReason }),
          }
        : {}),
      occurrenceId: identity.occurrenceId,
    };
  }

  /** A resume's Cairn ID is unknown here, so it reads the session ref and sends every Cairn-ID role along. */
  private startPlacement(message: AgentSpawnMessage, parent: Exclude<SpawnParentResolution, { kind: "refused" }>,
    { orchestrator }: SpawnRequester): Pick<StartAgentOptions, "agentRole" | "parentAgentId" | "resumeRoles"> {
    const resumed = message.resumeSessionId;
    const stored = resumed === undefined ? undefined : this.#storedRoleFor?.(message.nodeId, message.kind, resumed, {});
    const resumeRoles = resumed === undefined ? undefined : this.#resumeRolesFor?.(message.nodeId, message.kind, resumed);
    return {
      ...(resumeRoles === undefined ? {} : { resumeRoles }),
      ...(orchestrator === true ? { agentRole: "orchestrator" as const }
        : placementField("agentRole", rolePlacement({ newConversation: resumed === undefined, self: {}, stored }))),
      ...placementField("parentAgentId", parentPlacement({ source: "spawn", leader: parent.kind === "standalone" ? "standalone" : parent.parentIdentity ?? {} })),
    };
  }

  private spawnReplyFields(message: AgentSpawnMessage, parent: Exclude<SpawnParentResolution, { kind: "refused" }>): SpawnReplyFields {
    const { agentName, harness, model, effort } = this.launchFor(message);
    return {
      name: agentName, harness, model: model ?? UNRECORDED_LAUNCH_VALUE,
      effort: effort ?? UNRECORDED_LAUNCH_VALUE,
      ...(isWaitingStartName(agentName) ? {} : { role: message.orchestrator === true ? "orchestrator" : roleForAgentName(agentName) }),
      parentAgentId: parent.kind === "standalone" ? null : parent.parentAgentId,
      ...(parent.kind === "standalone" ? {} : {
        parentRef: fleetParentRefToWire({ kind: "name", node: parent.parentNode, name: parent.parentName }),
      }),
      ...(message.permissionMode === "bypass" ? { permissionMode: "bypass" } : {}),
    };
  }

  private async handleGatewayOrModelFailure(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    failure: SpawnFailureDetails,
    dispatch: string,
  ): Promise<ErrorMessage | undefined> {
    if (failure.code === GEMINI_REFUSED_FAILURE) {
      return await this.geminiRefused(message, createdPane, requester, failure.message, dispatch);
    }
    if (failure.code === GEMINI_MODEL_MISMATCH_FAILURE) {
      return await this.geminiModelMismatch(message, createdPane, requester, failure.message, failure.agentPresent === false, dispatch);
    }
    if (failure.code === GATEWAY_UNREACHABLE_FAILURE) {
      return await this.gatewayUnreachable(message, createdPane, requester, dispatch);
    }
    return undefined;
  }

  private async verifyManagedCloseProof(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
    reservationId: string,
  ): Promise<Readonly<{ kind: "retained" }> | Readonly<{ kind: "close"; proof: RecoveredAttempt }>> {
    const proof = await this.#readStartAttempt?.(nodeId, reservationId, true);
    const outcome = proof?.outcome;
    const settlement = outcome?.kind === "bound" ? outcome.settlement : undefined;
    const settledEmpty = settlement?.kind !== "ready" && settlementProvesAgentGone(settlement, reservationId);
    const revokedEmpty = outcome?.kind === "bound" && outcome.start === "revoked" && proof?.startRevokedAndPaneEmpty === true;
    if (proof?.isCurrent?.() !== true || outcome?.kind !== "bound" || outcome.pane.paneId !== pane.paneId
      || outcome.pane.terminalId !== pane.terminalId || outcome.pane.workspaceId !== pane.workspaceId
      || !(settledEmpty || revokedEmpty)) {
      throw new Error("Managed start is unconfirmed");
    }
    if (settledEmpty) {
      if (outcome.refusal === "source-held" || outcome.refusal === "busy") return { kind: "retained" };
      const occupancy = await this.readPaneOccupancy(nodeId, pane, requester);
      if (occupancy.status !== "empty") throw new Error(`Pane occupancy is ${describePaneOccupancy(occupancy)}`);
      if (!proof.isCurrent()) throw new Error("Managed start is unconfirmed");
    }
    return { kind: "close", proof };
  }

  private async geminiRefused(message: AgentSpawnMessage, createdPane: CreatedPane, requester: SpawnRequester,
    failure: string, dispatch: string): Promise<ErrorMessage> {
    // The adapter appends the dispatch to every message, and it has its own field.
    const sentence = failure.replace(` (${dispatch})`, "");
    const closeOutcome = await this.closePaneWithTimeout(message.nodeId, createdPane, requester);
    this.#onDiagnostic(`${message.kind === "muse" ? "Muse" : "Gemini"} start refused on ${message.nodeId}, pane ${createdPane.paneId}: ${sentence}`);
    const reply = this.errorMessage(message, "spawn-failed", closeOutcome.kind === "closed"
      ? sentence : `${sentence.replace(/\.?$/u, ".")} ${describeCloseFailure(createdPane.paneId, closeOutcome, this.#daemonCallTimeoutMs)}`,
      dispatch, undefined, { action: "agent.start", close: closeOutcome });
    if (closeOutcome.kind === "closed" && isGeminiModelUnlistedCause(sentence)) requester.onStartRefused?.(GEMINI_REFUSED_FAILURE);
    // Setup checks need the code to tell a clean gateway refusal from an open pane.
    return closeOutcome.kind === "closed" ? { ...reply, daemonCode: GEMINI_REFUSED_FAILURE } : reply;
  }

  private async geminiModelMismatch(message: AgentSpawnMessage, createdPane: CreatedPane, requester: SpawnRequester,
    failure: string, agentEnded: boolean, dispatch: string): Promise<ErrorMessage> {
    const sentence = failure.replace(` (${dispatch})`, "");
    this.#onDiagnostic(`Gemini model mismatch on ${message.nodeId}, pane ${createdPane.paneId}: ${sentence}`);
    if (!agentEnded) {
      // A pane left open never carries the "nothing left behind" refusal code.
      return this.errorMessage(message, "spawn-failed", sentence, dispatch);
    }
    const closeOutcome = await this.closePaneWithTimeout(message.nodeId, createdPane, requester);
    if (closeOutcome.kind === "closed") requester.onStartRefused?.(GEMINI_MODEL_MISMATCH_FAILURE);
    const reply = this.errorMessage(message, "spawn-failed", closeOutcome.kind === "closed"
      ? sentence : `${sentence.replace(/\.?$/u, ".")} ${describeCloseFailure(createdPane.paneId, closeOutcome, this.#daemonCallTimeoutMs)}`,
      dispatch, undefined, { action: "agent.start", close: closeOutcome });
    return closeOutcome.kind === "closed" ? { ...reply, daemonCode: GEMINI_MODEL_MISMATCH_FAILURE } : reply;
  }

  /** The connector refused before its daemon write, so the pane is empty and the form gets one line. */
  private async gatewayUnreachable(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    dispatch: string,
  ): Promise<ErrorMessage> {
    const closeOutcome = await this.closePaneWithTimeout(message.nodeId, createdPane, requester);
    const startFailure = withDispatchDetail(GATEWAY_UNREACHABLE_LINE,
      closeOutcome.kind === "closed" ? dispatch : `agent.start ${dispatch}`);
    const reply = this.errorMessage(message, "spawn-failed", closeOutcome.kind === "closed"
      ? startFailure
      : `${startFailure}. ${describeCloseFailure(createdPane.paneId, closeOutcome, this.#daemonCallTimeoutMs)}`,
      dispatch, undefined, { action: "agent.start", close: closeOutcome });
    return closeOutcome.kind === "closed" ? { ...reply, daemonCode: GATEWAY_UNREACHABLE_FAILURE } : reply;
  }

  private async failureWithPaneCleanup(
    message: AgentSpawnMessage,
    createdPane: CreatedPane,
    requester: SpawnRequester,
    failureMessage: string,
    dispatch: string,
    agentPresent: boolean | undefined,
    errorCode: ErrorMessage["code"] = "spawn-failed",
  ): Promise<ErrorMessage> {
    if (agentPresent !== false) {
      const presenceMessage = agentPresent === true
        ? "The daemon reports an agent present"
        : "The daemon did not report whether an agent is present";
      return this.errorMessage(
        message,
        errorCode,
        `${failureMessage}. ${presenceMessage}, so pane ${createdPane.paneId} was left open.`, dispatch,
      );
    }
    const closeOutcome = await this.closePaneWithTimeout(
      message.nodeId,
      createdPane,
      requester,
    );
    if (closeOutcome.kind === "closed") {
      return this.errorMessage(
        message,
        errorCode,
        `${failureMessage}. Pane ${createdPane.paneId} was closed.`, dispatch,
      );
    }
    return this.errorMessage(
      message,
      errorCode,
      `${failureMessage}. ${describeCloseFailure(createdPane.paneId, closeOutcome, this.#daemonCallTimeoutMs)}`,
      dispatch, undefined, { action: "agent.start", close: closeOutcome },
    );
  }

  private preSendError(message: AgentSpawnMessage, code: ErrorMessage["code"], errorText: string, fieldPath?: string): ErrorMessage {
    return this.errorMessage(message, code, errorText, NOT_DISPATCHED, fieldPath);
  }

  private errorMessage(message: AgentSpawnMessage, code: ErrorMessage["code"], errorText: string, dispatch: string,
    fieldPath?: string, cleanup?: SpawnCleanup): ErrorMessage {
    return spawnError(message.requestId, code, errorText, dispatch, fieldPath, cleanup);
  }
}

function waitingStartRefusal(result: ErrorMessage): WaitingStartAnswer {
  const reason = result.daemonCode;
  if (reason === AGENT_SWITCH_REFUSALS.codexHooksReview) return { kind: "hooks-review", reason };
  if (reason === AGENT_SWITCH_REFUSALS.trust || reason === AGENT_SWITCH_REFUSALS.codexTrust || reason === AGENT_SWITCH_REFUSALS.museTrust) {
    return { kind: "trust", reason };
  }
  if (SIGN_IN_START_REFUSALS.some(code => code === reason)) return { kind: "sign-in", reason: result.message };
  return { kind: result.dispatch === NOT_DISPATCHED ? "refused" : "wait", reason: result.message };
}

function delayForMs(delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}

function readStartedState(value: unknown): StartedAgentState | undefined {
  if (value === "interactive_ready" || value === "working" || value === "blocked") {
    return value;
  }
  return undefined;
}

function readGroupingStatus(value: unknown): StartedAgent["groupingStatus"] {
  if (value === "grouped" || value === "standalone" || value === "ungrouped") {
    return value;
  }
  return undefined;
}

function readGrouping(record: Readonly<Record<string, unknown>> | undefined): Pick<
  StartedAgent,
  "groupingStatus" | "groupingReason"
> {
  const groupingStatus = readGroupingStatus(record?.groupingStatus);
  const groupingReason = record?.groupingReason;
  return {
    ...(groupingStatus === undefined ? {} : { groupingStatus }),
    ...(typeof groupingReason !== "string" || groupingReason.length === 0
      ? {}
      : { groupingReason }),
  };
}

/**
 * The selected parent is located by (node, id), never by id alone: terminal ids are minted per
 * daemon, so a fleet-wide id match proves nothing (CAI-1828, D2). Every hop above it is followed
 * through the contract's resolver, which only ever matches a name on the node that named it.
 */
function ungroupedConnectorRefusal(targetNodeId: string): SpawnParentResolution {
  return {
    kind: "refused",
    message: `machine ${targetNodeId} runs a connector without cross-machine grouping; redeploy it`,
  };
}

export function resolveSpawnParent(
  roster: readonly SpawnParentRecord[],
  parentNodeId: string,
  parentAgentId: string,
): SpawnParentResolution {
  const walk = walkFleetGroupingParent(roster, parentNodeId, parentAgentId);
  switch (walk.kind) {
    case "orchestrator":
      return {
        kind: "grouped",
        parentName: walk.orchestrator.name,
        parentAgentId: walk.orchestrator.agentId,
        parentNode: walk.orchestrator.nodeId,
        ...(walk.orchestrator.cairnAgentIdStatus === undefined ? {}
          : { parentIdentity: { status: walk.orchestrator.cairnAgentIdStatus, cairnAgentId: walk.orchestrator.cairnAgentId } }),
      };
    case "absent":
      return {
        kind: "refused",
        message: `Parent agent ${parentAgentId} is not live on machine ${parentNodeId}`,
      };
    case "cycle":
      return { kind: "refused", message: `Parent chain for ${walk.selectedName} contains a cycle` };
    case "broken":
      return {
        kind: "refused",
        message: `Parent chain for ${walk.selectedName} breaks at ${describeParentRef(walk.brokenAt)}`,
      };
    // Answering standalone here caused CAI-1877: the spawn succeeded while the link quietly
    // vanished. A chosen parent that reaches no orchestrator is refused instead.
    case "no-orchestrator":
      return { kind: "refused", message: unlinkableParentMessage(walk.selectedName) };
  }
}

function unlinkableParentMessage(parentName: string): string {
  return `Parent agent ${parentName} is ${UNLINKABLE_PARENT_REASON}, so nothing can group beneath it`;
}

function describeParentRef(parentRef: FleetParentRef): string {
  return parentRef.kind === "name"
    ? `${parentRef.node}/${parentRef.name}`
    : `${parentRef.node}/${parentRef.id}`;
}

function timerForMs(callback: () => void, delayMs: number): () => void {
  const timeoutHandle = setTimeout(callback, delayMs);
  return () => clearTimeout(timeoutHandle);
}

type DeadlineOutcome<TValue> =
  | Readonly<{ kind: "resolved"; value: TValue }>
  | Readonly<{ kind: "rejected"; error: unknown }>
  | Readonly<{ kind: "timed-out" }>;

type ClosePaneOutcome =
  | Readonly<{ kind: "closed" }>
  | Readonly<{ kind: "retained" }>
  | Readonly<{ kind: "failed"; error: unknown; dispatch: string }>
  | Readonly<{ kind: "timed-out"; dispatch: string }>;

async function withTimeout<TValue>(
  promise: Promise<TValue>,
  timeoutMs: number,
  clock: SpawnClock,
  timer: SpawnTimer,
): Promise<DeadlineOutcome<TValue>> {
  return await withDeadline(promise, clock() + timeoutMs, clock, timer);
}

function withDeadline<TValue>(
  promise: Promise<TValue>,
  deadline: number,
  clock: SpawnClock,
  timer: SpawnTimer,
): Promise<DeadlineOutcome<TValue>> {
  let cancelTimer: (() => void) | undefined;
  let settled = false;
  const outcomePromise = new Promise<DeadlineOutcome<TValue>>((resolve) => {
    const settle = (outcome: DeadlineOutcome<TValue>): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (cancelTimer !== undefined) {
        cancelTimer();
      }
      resolve(outcome);
    };
    const settleIfBeforeDeadline = (outcome: Exclude<DeadlineOutcome<TValue>, { kind: "timed-out" }>): void => {
      if (clock() >= deadline) {
        settle({ kind: "timed-out" });
        return;
      }
      settle(outcome);
    };
    // Late settlement is consumed so a timed-out daemon call cannot trigger further handler actions.
    Promise.resolve(promise).then(
      (value) => settleIfBeforeDeadline({ kind: "resolved", value }),
      (error: unknown) => settleIfBeforeDeadline({ kind: "rejected", error }),
    );
    const remainingMs = deadline - clock();
    if (remainingMs <= 0) {
      settle({ kind: "timed-out" });
      return;
    }
    try {
      cancelTimer = timer(() => settle({ kind: "timed-out" }), remainingMs);
    } catch (error: unknown) {
      settle({ kind: "rejected", error });
    }
  });
  return outcomePromise;
}

// Internal test seam: direct tests exercise the shared timer contracts without copying them.
export { withDeadline };

function settleStartOutcome(input: SettleStartOutcomeInput): StartOutcomePlan {
  const rawReportRecord = asRecord(input.rawReport);
  const reportedPaneId = readString(rawReportRecord, "paneId") ?? input.parsedIdentity?.paneId;
  const hasDivergentReportedPane = reportedPaneId !== undefined && reportedPaneId !== input.createdPaneId;
  const identityFragments = mergeIdentityFragments(
    readIdentityFragments(rawReportRecord),
    input.parsedIdentity === undefined ? [] : readIdentityFragments(input.parsedIdentity),
  );

  if (input.parsedIdentity !== undefined) {
    if (hasDivergentReportedPane) {
      return {
        kind: "failed",
        message: `Daemon reported a live agent in pane ${input.parsedIdentity.paneId}, but the created pane ${input.createdPaneId} differs. ${describeStartedIdentity(input.parsedIdentity)} The created pane was not proven empty, so neither pane was closed.`,
        panesPossiblyLive: [input.createdPaneId, input.parsedIdentity.paneId],
        identityFragments,
      };
    }
    return {
      kind: "spawned",
      identity: input.parsedIdentity,
    };
  }

  const panesPossiblyLive = hasDivergentReportedPane && reportedPaneId !== undefined
    ? [input.createdPaneId, reportedPaneId]
    : [input.createdPaneId];
  const identityDescription = describeIdentityFragments(rawReportRecord);
  const livePaneDescription = hasDivergentReportedPane
    ? `Daemon reported pane ${reportedPaneId}, but created pane ${input.createdPaneId} was not proven empty; both panes may hold a live agent, so neither pane was closed.`
    : `Created pane ${input.createdPaneId} may hold a live agent because the daemon did not report a different pane.`;
  return {
    kind: "failed",
    message: `Daemon returned an invalid started-agent identity: ${describeFailure(input.parseError)} ${identityDescription} ${livePaneDescription}`,
    panesPossiblyLive,
    identityFragments,
  };
}

function describeStartedIdentity(identity: StartedAgent): string {
  return `Daemon started live agent agentId=${identity.agentId}, sessionId=${identity.sessionId}, paneId=${identity.paneId}`;
}

function readIdentityFragments(record: Record<string, unknown> | undefined): readonly string[] {
  const fragments: string[] = [];
  for (const field of [
    ["agentId", "agent_id"],
    ["sessionId", "session_id"],
    ["paneId", "pane_id"],
  ] as const) {
    const value = readString(record, field[0]) ?? readString(record, field[1]);
    if (value !== undefined) {
      fragments.push(value);
    }
  }
  return fragments;
}

function mergeIdentityFragments(
  firstFragments: readonly string[],
  secondFragments: readonly string[],
): readonly string[] {
  return [...new Set([...firstFragments, ...secondFragments])];
}

function describeIdentityFragments(record: Record<string, unknown> | undefined): string {
  const descriptions: string[] = [];
  for (const field of [
    ["agentId", "agent_id"],
    ["sessionId", "session_id"],
    ["paneId", "pane_id"],
  ] as const) {
    const value = readString(record, field[0]) ?? readString(record, field[1]);
    if (value !== undefined) {
      descriptions.push(`${field[0]}=${value}`);
    }
  }
  if (descriptions.length === 0) {
    return "No non-empty identity fragments were returned.";
  }
  return `Returned identity fragments: ${descriptions.join(", ")}.`;
}

function describeSpawnFailure(
  failure: unknown,
  spawn?: Readonly<{ name: string; nodeId: string }>,
): SpawnFailureDetails {
  const failureRecord = asRecord(failure);
  const nestedErrorRecord = failureRecord === undefined
    ? undefined
    : asRecord(failureRecord.error);
  const sourceRecord = nestedErrorRecord ?? failureRecord;
  const code = readString(sourceRecord, "code");
  const candidatesLine = readString(sourceRecord, "candidatesLine")
    ?? readString(sourceRecord, "candidates_line")
    ?? readString(sourceRecord, "candidates");
  const fallbackMessage = readString(sourceRecord, "message")
    ?? (failure instanceof Error ? failure.message : undefined)
    ?? (typeof failure === "string" && failure.length > 0 ? failure : undefined)
    ?? "Daemon spawn failed without a diagnostic";
  const dispatch = failure instanceof SpawnAdapterFailure ? failure.dispatch : undefined;
  const message = spawn !== undefined && code === "agent_name_taken"
    ? withDispatchDetail(`An agent named ${spawn.name} already exists on ${spawn.nodeId}; pick another name`, dispatch)
    : spawn !== undefined && code === "invalid_agent_name"
      ? withDispatchDetail(`${spawn.name} is not a valid agent name`, dispatch)
      : fallbackMessage;
  const agentPresent = readBoolean(sourceRecord, "agentPresent")
    ?? readBoolean(sourceRecord, "agent_present");
  return { code, message, candidatesLine, agentPresent };
}

function isPaneBusyFailure(failure: unknown): boolean {
  return describeSpawnFailure(failure).code === "agent_pane_busy";
}

function spawnFailureCode(failure: unknown, fallback: string): string {
  return describeSpawnFailure(failure).code ?? fallback;
}

function appendCandidatesLine(message: string, candidatesLine: string | undefined): string {
  if (candidatesLine === undefined || message.includes(candidatesLine)) {
    return message;
  }
  return `${message}\n${candidatesLine}`;
}

function describePaneOccupancy(occupancy: PaneOccupancy): string {
  const detail = "detail" in occupancy ? occupancy.detail : undefined;
  return detail === undefined
    ? occupancy.status
    : `${occupancy.status}: ${detail}`;
}

export function agentCliRefusalLine(code: string | undefined, nodeId: string): string {
  switch (code) {
    case "claude-signed-out": return `Claude Code is not signed in on ${nodeId}; run claude auth login`;
    case "claude-never-opened": return `Claude Code was never opened on ${nodeId}; run claude once`;
    case "gemini-never-opened": return `agy was never opened on ${nodeId}; run agy once`;
    case "codex-signed-out": return `Codex is not signed in on ${nodeId}; run codex login`;
    case "gemini-signed-out": return `Gemini is not signed in on ${nodeId}; run agy and sign in`;
    case "claude-cli-missing": return "Claude Code is not installed on this machine";
    case "codex-app-server-start-timeout": return "Codex app-server startup timed out";
    case "codex-cli-missing": return "Codex is not installed on this machine";
    case "agent-cli-resolved-to-script": return "Agent CLI resolved to a script";
    case "muse-cli-missing": return "Muse is not installed on this machine";
    case "gemini-cli-missing": return "Antigravity CLI (agy) is not installed on this machine";
    case "agent-presence-unavailable": return "Agent CLI presence is unavailable";
    case "claude-home-folder": return "Claude lanes can't start in the home folder. Use a project folder.";
    default: return "Codex path not set on this machine";
  }
}

/** Only what a connector named: "unrecorded" is the reply's own word for an unknown one. */
function launchedWith({ model, effort }: Readonly<{ model?: unknown; effort?: unknown }>): { model?: string; effort?: AgentEffortLevel } {
  return { ...(typeof model === "string" && model !== UNRECORDED_LAUNCH_VALUE ? { model } : {}),
    ...(typeof effort === "string" && isAgentEffortLevel(effort) ? { effort } : {}) };
}

function resumeRefusalLine(code: string | undefined, nodeId: string): string | undefined {
  if (code === "resume-model-unknown") return "No saved model for this Codex session. Give a model.";
  return code === "session-live" ? `Already open on ${nodeId}.` : undefined;
}

function describeCloseFailure(
  paneId: string,
  outcome: Exclude<ClosePaneOutcome, { kind: "closed" }>,
  timeoutMs: number,
): string {
  if (outcome.kind === "retained") return `Pane ${paneId} was left open.`;
  if (outcome.kind === "timed-out") {
    if (outcome.dispatch === NOT_DISPATCHED) return `close unconfirmed, pane ${paneId} is possibly live (close timed out after ${timeoutMs}ms)`;
    return `close unconfirmed, pane ${paneId} is possibly live: pane.close timed out after ${timeoutMs}ms (${outcome.dispatch})`;
  }
  const reason = describeFailure(outcome.error);
  const detail = outcome.dispatch === NOT_DISPATCHED ? reason : relaySpawnFailureText(reason, `${PANE_CLOSE_ACTION} ${outcome.dispatch}`);
  return `close unconfirmed, pane ${paneId} is possibly live: ${detail}`;
}

function describeFailure(failure: unknown): string {
  return describeSpawnFailure(failure).message;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBoolean(record: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
}
