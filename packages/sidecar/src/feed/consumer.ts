import { parseAgyScreen, type AgyScreen } from "@cairn/connector";
import type { LaneReservations, LiveFleetInventory } from "../spawn/reservations.ts";
import { ManagedOccupancy, type ManagedLaunchTarget } from "./managed-occupancy.ts";
import type { MachineSlashCommands } from "@cairn/contract";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  fleetParentRefFromWire,
  fleetParentRefKey,
  fleetParentRefToWire,
  herdrAgentKindFor,
  herdrSessionSourceFor,
  parseServerMessage,
  agentFeedStatusSchema,
  sameLaunchSeat,
  stableAgentRef,
  SUPPORTED_AGENT_KINDS,
  supportedAgentKindFor,
  type AgentFeedStatusMessage as ContractAgentFeedStatusMessage,
  type AgentFeedSubscribeMessage,
  type AgentFeedUnsubscribeMessage,
  type AgentGoneMessage as ContractAgentGoneMessage,
  type AgentStateMessage,
  type FleetGroupableAgent,
  type FleetParentRef,
  type LaunchSeat,
  type SupportedAgentKind,
} from "@cairn/contract";
import type { AgentCliPresence, GeminiRouteModels, LaunchEnvironment, LaunchModels, LaunchRoutes, CodexModelEfforts } from "@cairn/contract";
import type { CorpusHelperReading } from "@cairn/contract";
import type { FleetSettings, HelloBypass, InventoryPosition, OpenSwitch, UplinkActionName } from "@cairn/contract/fleet";
import { DEFAULT_INSTALL_CONNECTOR_REDIAL_MS, DEFAULT_INSTALL_FEED } from "@cairn/contract/install-config";
import { DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS, DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS, MAXIMUM_TIMER_DELAY_MILLISECONDS } from "@cairn/contract/config";
import { managedStartForeground } from "@cairn/contract/fleet";
import type { HarnessStatusField } from "../harness-status.ts";
import { switchRefs, type HarnessSuccessor } from "../harness-successors.ts";
import type { MachineUpdate, UpdateBlock } from "../update-command.ts";
import { classifyGeminiTaskStrip, recognizeEmptyPrompt, recognizeGeminiIdleDraft, recognizeTurnInProgress, type AgentStateReader } from "../answer/index.ts";
import {
  NOT_READ,
  screenReadMode,
  type ScreenReadMode,
  type ScreenReadOutcome,
} from "./input-inference.ts";
import {
  agentKindForSnapshot,
  classifyRawAgent,
  displayNameForSnapshot,
  mapRawAgentSnapshot,
  parentRefForSnapshot,
  roleField,
  waitingFromHerdr,
  withoutSessionStatus,
  usableSessionId,
  type SnapshotMappingContext,
} from "./mapping.ts";
import type { LaunchRecordStore } from "./launch-records.ts";
import type { TurnCheckpointStore } from "./turn-checkpoint.ts";
import type { TicketStamps } from "../tracked-work-review-stamp.ts";
import { agentKey, turnKey, TurnCompletions, type AuthoritativeListListener, type ListedTurn, type TurnRow } from "./turn-completions.ts";
import { inventoryIsFresh, type InventoryActivity, type LaneCountInventory, type OccupancyInventory } from "./lane-counts.ts";
import {
  QUESTION_DISCOVERY_SCHEDULE_MS,
  QUESTION_TRACKING_INTERVAL_MS,
  type QuestionStateOptions,
} from "./question-observer.ts";
import type {
  AgentFeedMessage,
  AttributedAgentGoneMessage,
  KillSettlement,
  KillTargetRecord,
  PendingKillHandlers,
  PendingKillMembership,
  PendingKillTarget,
  PaneEndedEvent,
  PaneEndedListener,
  AttributedAgentFeedStatusMessage,
  AttributedAgentStateMessage,
  DaemonFeedSource,
  FeedEventListener,
  FeedMessageListener,
  FeedSourceLifecycle,
  FeedSubscription,
  FeedUnsubscribe,
  InternalAgentState,
  RawAgentSnapshot,
  RawFeedEvent,
  RawRecordObservation,
  RawRecordObserver,
  RawRecordSource,
  DaemonAgentStatus,
} from "./types.ts";

export type FeedConsumerOptions = Readonly<{
  heartbeatSilenceMs: number;
  now?: () => string;
  corpusApprovalEpochFor?: (nodeId: string) => string | undefined;
  actionCapabilitiesFor?: (nodeId: string) => readonly UplinkActionName[];
  launchModelsFor?: (nodeId: string) => LaunchModels | undefined;
  geminiRouteModelsFor?: (nodeId: string) => GeminiRouteModels | undefined;
  codexModelEffortsFor?: (nodeId: string) => CodexModelEfforts | undefined;
  promptAttachmentsFor?: (nodeId: string) => boolean;
  guardedStopFor?: (nodeId: string) => boolean;
  clearLineFor?: (nodeId: string) => boolean;
  museSwitchFor?: (nodeId: string) => boolean;
  sessionCommandsFor?: (nodeId: string) => boolean;
  /** Whether the node's connector stamps Claude agents with their session file's status. */
  readsClaudeSessionStatusFor?: (nodeId: string) => boolean;
  bypassFor?: (nodeId: string) => HelloBypass | undefined;
  agentCliPresenceFor?: (nodeId: string) => AgentCliPresence | undefined;
  launchRoutesFor?: (nodeId: string) => LaunchRoutes | undefined;
  launchEnvironmentFor?: (nodeId: string) => LaunchEnvironment | undefined;
  corpusHelperFor?: (nodeId: string) => CorpusHelperReading | undefined;
  machineNameFor?: (nodeId: string) => string | undefined;
  osFor?: (nodeId: string) => ContractAgentFeedStatusMessage["os"];
  outageDeadlineMs?: number | undefined;
  canonicalCorpusNodeId?: string | undefined;
  corpusHostFor?: (nodeId: string, browserDisplay?: boolean) => ContractAgentFeedStatusMessage["corpusHost"];
  fleetSettingsFor?: (nodeId: string) => FleetSettings | undefined;
  /** Absent leaves harness off the status. */
  harnessFor?: (nodeId: string) => HarnessStatusField | undefined;
  /** As `harnessFor`, without noting the field as sent to the page. */
  harnessReadFor?: (nodeId: string) => HarnessStatusField | undefined;
  slashCommandsFor?: (nodeId: string) => MachineSlashCommands | undefined;
  updateFor?: (nodeId: string) => MachineUpdate | undefined;
  buildFor?: (nodeId: string) => string | undefined;
  corpusToolsFor?: (nodeId: string) => ContractAgentFeedStatusMessage["corpusTools"];
  updateBlockedFor?: (nodeId: string) => UpdateBlock | undefined;
  hostUpdateFor?: (nodeId: string) => ContractAgentFeedStatusMessage["hostUpdate"];
  /** Called after a machine's feed becomes available or unavailable, once its status is published. */
  onAvailabilityChange?: (nodeId: string) => void;
  fleetDefaultsSourceFor?: (nodeId: string) => ContractAgentFeedStatusMessage["fleetDefaultsSource"];
  onDiagnostic?: (event: FeedDiagnostic) => void;
  isKnownStartupScreen?: (text: string) => boolean;
  /** Absent leaves every questionId null: the feed cannot derive one without a tracker to ask. */
  question?: QuestionStateOptions;
  /** Absent leaves every agent reporting an unrecorded launch, which is the honest reading. */
  launchRecords?: LaunchRecordStore;
  roleForRef?: SnapshotMappingContext["roleForRef"];
  successor?: HarnessSuccessor;
  /** When absent, turn detection stays in memory, so a lane that finishes while the sidecar restarts is never noticed. */
  turnCheckpoint?: TurnCheckpointStore;
}>;

export type FeedDiagnostic =
  | Readonly<{ kind: "waiting-from-herdr"; nodeId: string; agentId: string; agentKind: SupportedAgentKind }>
  | Readonly<{ kind: "lane-reservation-observation-failed"; nodeId: string; error: unknown }>
  | Readonly<{ kind: "lane-close-record-failed"; nodeId: string; agentId: string; paneId: string; error: unknown }>
  | Readonly<{ kind: "unlisted-state-mapping-failed"; nodeId: string; agentId: string; paneId: string; error: unknown }>
  | Readonly<{
      kind: "agent-gone-without-session" | "agent-gone-dropped-unannounced";
      nodeId: string;
      agentId: string;
      paneId: string;
      reason: ContractAgentGoneMessage["reason"];
      agentStatus: RawAgentSnapshot["agent_status"];
    }>
  | Readonly<{
      /** Once per width a snapshot newly carries, so one resize can be traced to the browser. */
      kind: "feed-width-received";
      nodeId: string;
      agentId: string;
      paneId: string;
      width: string;
      /** Whether that snapshot produced an agent.state for the browser. */
      published: boolean;
    }>;

type InternalAgentRecord = {
  snapshot: RawAgentSnapshot;
  // Minted once when this record is created and never re-derived, so every message about the
  // launch it holds names the same occurrence.
  occurrenceId: string;
  // The connection cycle this record was applied under; a spawn proves pane ownership against it.
  generation: number | undefined;
  state: InternalAgentState;
  message: AgentStateMessage | undefined;
  screenMessage: AgentStateMessage | undefined;
  unconfirmedIdle: boolean;
  // False after a status change: its stamp belonged to the previous list, so refreshes map without it until the next list.
  mappedWithSessionStatus: boolean;
  // False once a status change has remapped the row: the session file and run stamps come only with a list.
  mappedFromList: boolean;
  paneId: string;
  sessionId: string | undefined;
  // True once an agent.state for the occupant of this record has reached subscribers. A
  // departure for a record nobody was told about would name a row the browser never had.
  announced: boolean;
  // Held for the record's occupant only; see WORKED_STATUS.
  hasWorked: boolean;
  // Set when a roster omitted this record and it was kept for a control-leg replacement. A session
  // change seen after that absence is not a direct replacement, because the pane went unobserved.
  absenceObserved: boolean;
  /** Kept while its switch is open although no row carries its conversation; nothing may be sent to it. */
  away?: true;
  // The launch this occurrence directly replaced in the same pane, repeated on every state so a
  // subscriber that never saw the departure can still find the chain (CAI-2219).
  replaces: ReplacedLaunch | undefined;
  // The seat of the last agent.state that went out for this occurrence, set only where a frame is
  // published, so a link is decided against what subscribers saw, never against an unpublished tick.
  publishedSeat: LaunchSeat | undefined;
  browserMasked?: boolean;
};

type ReplacedLaunch = Readonly<{ occurrenceId: string; sessionId: string }>;

function withoutSessionStamp(snapshot: RawAgentSnapshot): RawAgentSnapshot {
  const unstamped = { ...snapshot };
  delete unstamped.claude_session_status;
  return unstamped;
}

/**
 * The only raw status that proves a sessionless agent has run a turn is done (CAI-2129). working
 * appears once at a fresh Codex launch before any prompt, and blocked is also a startup trust
 * dialog (the cai-1829 record), so neither counts.
 */
const WORKED_STATUS: RawAgentSnapshot["agent_status"] = "done";

// The mark rides only on a starting frame; a frame with a session already shows the agent started.
function withWorkedMark(
  message: AgentStateMessage | undefined,
  hasWorked: boolean,
): AgentStateMessage | undefined {
  if (message === undefined || message.state !== "starting" || !hasWorked) {
    return message;
  }
  return { ...message, hasWorked: true };
}

/**
 * A departure names a launch that may no longer have a retained record, so the identity crosses
 * the boundary rather than the record. agentStatus exists only for the null-session diagnostic.
 */
type DepartureIdentity = Readonly<{
  paneId: string;
  sessionId: string | undefined;
  occurrenceId: string;
  agentStatus: RawAgentSnapshot["agent_status"];
}>;

function pendingKillKey(agentId: string, occurrenceId: string): string {
  return `${agentId}\u0000${occurrenceId}`;
}

type PendingKillMember = {
  writeAttempted: boolean;
  settled: boolean;
  /** A roster update can move an occurrence between two admissions, so panes differ per member. */
  readonly target: PendingKillTarget;
  readonly handlers: PendingKillHandlers;
};

type PendingKillEntry = {
  readonly target: PendingKillTarget;
  readonly members: Map<string, PendingKillMember>;
};

/** What a switch did to a departing launch: it returns as a new one, or lost its row to the switch. */
type SwitchDeparture = Readonly<{ returns?: boolean; switched?: boolean }>;

type ReplacementReconciliation = {
  graceAgentIds: Set<string>;
  missingAgentIds: Set<string>;
  pendingKillKeys: ReadonlySet<string>;
};

type QuestionReadMode = "idle" | "discovery" | "tracking" | "retrying-idle";

/**
 * One pane's question observation. It is keyed by pane rather than by agent because the read
 * budget, the in-flight rule, and the tracker's own records are all per pane.
 */
type PaneQuestionState = {
  agentId: string;
  paneId: string;
  occurrenceId: string;
  status: DaemonAgentStatus;
  // The parser is harness-aware, so every read carries the kind the snapshot reported (CAI-1881).
  agentKind: SupportedAgentKind | undefined;
  // True while this pane's current run is being read; readMode selects parsing or recognition.
  waiting: boolean;
  readMode: ScreenReadMode | undefined;
  cycle: number | undefined;
  // Advanced only by a material change, so an unchanged poll cannot fence a read that is still current.
  statusSequence: number;
  issueGeneration: number;
  inFlightGeneration: number | undefined;
  readAgain: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  mode: QuestionReadMode;
  scheduleIndex: number;
  stateChangeSeq: number | undefined;
  // The latest read governs writes while the idle hold governs the display.
  readOutcome: ScreenReadOutcome;
  knownStartupScreen: boolean;
  lastReadAtMs: number | undefined;
  idleRead: IdleRead | undefined;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  finishReadGeneration: number | undefined;
  finishReadOutcome: ScreenReadOutcome["kind"] | undefined;
};

type PaneDeliveryState = {
  activeIds: Set<string>;
  generation: number;
  awaitingRead: boolean;
};

type IdleRead = { kind: "holding"; read: "pending" | "missed"; deadline: number } | { kind: "unconfirmed" };
type ReconnectIdle = { record: InternalAgentRecord; read: IdleRead };

const NOT_OBSERVED: ScreenReadOutcome = { kind: "not-observed" };
const READ_FAILED: ScreenReadOutcome = { kind: "read-failed" };
const EMPTY_PROMPT: ScreenReadOutcome = { kind: "empty-prompt" };
const PROMPT_UNRECOGNIZED: ScreenReadOutcome = { kind: "unrecognized" };
const TURN_RUNNING: ScreenReadOutcome = { kind: "turn-running" };
const BACKGROUND_RUNNING: ScreenReadOutcome = { kind: "background-running" };

function readPromptOutcome(paneText: string, kind: SupportedAgentKind | undefined, mode: ScreenReadMode | undefined, gemini: AgyScreen | undefined): ScreenReadOutcome | "unclear" {
  if ((kind === "muse" || kind === "gemini") && mode !== "recognizer") return PROMPT_UNRECOGNIZED;
  if (recognizeTurnInProgress(paneText, kind, gemini)) return TURN_RUNNING;
  const tasks = gemini === undefined ? undefined : classifyGeminiTaskStrip(gemini);
  if (tasks === "running") return BACKGROUND_RUNNING;
  if (tasks === "unclear") return tasks;
  return recognizeEmptyPrompt(paneText, kind, gemini) ? EMPTY_PROMPT : PROMPT_UNRECOGNIZED;
}

function recordPromptOutcome(state: PaneQuestionState, outcome: ScreenReadOutcome | "unclear", now: number, sessionId: string | undefined): void {
  const badRead = outcome === PROMPT_UNRECOGNIZED || outcome === READ_FAILED || outcome === "unclear";
  if (!badRead) state.idleRead = undefined;
  else if (state.idleRead?.kind === "holding" && state.idleRead.read === "pending") {
    state.idleRead = { ...state.idleRead, read: "missed" };
  } else if (state.idleRead !== undefined) state.idleRead = { kind: "unconfirmed" };
  else if (sessionId !== undefined && state.readOutcome === EMPTY_PROMPT && isResting(state.status)) {
    state.idleRead = { kind: "holding", read: "missed", deadline: now + QUESTION_TRACKING_INTERVAL_MS };
  }
  state.readOutcome = outcome === "unclear" ? PROMPT_UNRECOGNIZED : outcome;
}

function isResting(status: DaemonAgentStatus): boolean {
  return status === "idle" || status === "done";
}

function refusesUnconfirmedIdle(snapshot: RawAgentSnapshot, read: IdleRead | undefined): boolean {
  return read !== undefined && isResting(snapshot.agent_status) && usableSessionId(snapshot) !== undefined;
}

/** What a completing read must still match before it may touch the tracker. */
type QuestionReadTag = Readonly<{
  paneId: string;
  cycle: number | undefined;
  occurrenceId: string;
  statusSequence: number;
  issueGeneration: number;
  deliveryGeneration: number;
}>;

export type MachineVersionMismatch = NonNullable<ContractAgentFeedStatusMessage["versionMismatch"]>;

/** One lease target a completed roster lists: a session, or a launch that has none yet. */
export type RosterTarget = Readonly<{ terminalId: string; occurrenceId: string; sessionId: string | undefined }>;

export type RosterCompleteListener = (nodeId: string) => void;

type FeedLossCause = "control" | "feed" | "silence";

type DisplayLoss = {
  cause: FeedLossCause;
  reason: string;
} & ({
  kind: "holding";
  timer: ReturnType<typeof setTimeout>;
  rows: readonly AgentStateMessage[];
  observedAt: number | undefined;
} | { kind: "confirmed" });

function displayAvailability(machine: MachineState, loss: DisplayLoss | undefined): boolean {
  return loss === undefined ? machine.available : loss.kind === "holding";
}

function recoveryWindow(cause: FeedLossCause, localInterval: number | undefined, localSilence: number, cap: number): number {
  const interval = localInterval ?? DEFAULT_INSTALL_FEED.heartbeatIntervalMilliseconds;
  const silence = localInterval === undefined ? DEFAULT_INSTALL_FEED.heartbeatSilenceMilliseconds : localSilence;
  const retry = cause === "control" ? DEFAULT_INSTALL_CONNECTOR_REDIAL_MS : interval;
  return Math.min(cap, MAXIMUM_TIMER_DELAY_MILLISECONDS, retry + 2 * Math.max(0, silence - interval));
}

type MachineState = {
  source: DaemonFeedSource;
  generation: number | undefined;
  rawObservers: Map<number, RawRecordObserver>;
  pendingKills: Map<string, PendingKillEntry>;
  // Set when the feed drops and cleared by the first authoritative list after it. Feed loss
  // clears every record, so a departure that happened during the outage leaves no trace and the
  // decision table is the only thing that can settle a kill registered before it.
  awaitingResetReconciliation: boolean;
  available: boolean;
  displayLoss?: DisplayLoss;
  // The roster-complete marker: true from the first agent.list applied after the feed opened until
  // the feed is next lost. Feed availability alone does not mark completion, because the open is
  // published before any roster arrives and a lost feed clears every record (CAI-2220).
  rosterComplete: boolean;
  inventorySession: string | undefined;
  inventorySequence: number;
  inventoryAgents: readonly AgentStateMessage[] | undefined;
  inventoryAt: number | undefined;
  inventoryPanes: ReadonlySet<string>;
  // As the machine last said; a list from a machine that cannot tell leaves it.
  openSwitches?: readonly OpenSwitch[];
  inventoryActivity: Map<string, InventoryActivity>;
  retainedInventory: readonly AgentStateMessage[] | undefined;
  // The lease targets the last completed roster listed when the feed was lost, kept until the next
  // completed roster so a session that departed before the loss cannot be claimed again meanwhile.
  lastCompletedRoster: readonly RosterTarget[] | undefined;
  reconnectIdle: Map<string, ReconnectIdle>;
  // Occurrence ids from before the last feed loss, each with the id its terminal and session got after it.
  reconnectedOccurrences: ReadonlyMap<string, string>;
  everOpened: boolean;
  unavailableReason: string;
  unavailable: NonNullable<ContractAgentFeedStatusMessage["unavailable"]>;
  /** Set exactly while the machine is unavailable as a version mismatch. */
  versionMismatch: MachineVersionMismatch | undefined;
  statusAnnounced: boolean;
  agents: Map<string, InternalAgentRecord>;
  // A replacement can produce one partial successor roster, so sessionful records stay until the
  // next list confirms whether the omitted occupant departed.
  replacement: ReplacementReconciliation | undefined;
  questionPanes: Map<string, PaneQuestionState>;
  deliveries: Map<string, PaneDeliveryState>;
  // Pane-scoped rather than record-scoped: a read outstanding over a torn-down observation still
  // occupies the daemon, so a rebuilt pane must wait for it rather than open a second one.
  questionReadsInFlight: Set<string>;
  unsubscribe: FeedUnsubscribe | null;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  droppedEventCount: number;
};

export type ListedAgent = Pick<InternalAgentRecord, "snapshot" | "message" | "screenMessage" | "mappedFromList" | "mappedWithSessionStatus">;
type UnlistedAgent = FleetGroupableAgent & Readonly<{ herdrName: string | undefined; linksUnreadable: boolean; paneId: string }>;

export class FeedConsumer implements RawRecordSource, AgentStateReader {
  private readonly options: FeedConsumerOptions;
  private readonly now: () => string;
  private readonly questionState: QuestionStateOptions | undefined;
  private readonly machines: Map<string, MachineState>;
  private readonly broadcastApiErrorRetries = new Map<string, Map<string, NonNullable<AgentStateMessage["apiErrorRetry"]>>>();
  private readonly slashRevisions = new Map<number, Map<string, string | null>>();
  private readonly listeners = new Map<number, { listener: FeedMessageListener; screenOnly: boolean; browserDisplay: boolean }>();
  private readonly paneEndedListeners = new Map<number, PaneEndedListener>();
  private readonly rosterCompleteListeners = new Map<number, RosterCompleteListener>();
  private readonly listListeners = new Map<number, AuthoritativeListListener>();
  private readonly geminiReadListeners = new Map<number, (nodeId: string, terminalId: string, occurrenceId: string, outcome: ScreenReadOutcome["kind"]) => void>();
  private turns: TurnCompletions;
  private readonly clientSubscriptions = new Map<string, FeedSubscription>();
  private nextListenerId = 1;
  private started = false;
  private closed = false;

  private ticketStamps: TicketStamps = { reviewPullRequests: new Map(), queueWaiting: new Set(), finished: new Map() };

  public constructor(
    sources: readonly DaemonFeedSource[],
    options: FeedConsumerOptions,
  ) {
    if (!Number.isFinite(options.heartbeatSilenceMs) || options.heartbeatSilenceMs <= 0) {
      throw new Error("heartbeatSilenceMs must be a finite number greater than zero");
    }
    this.options = options;
    this.now = options.now ?? (() => new Date().toISOString());
    this.questionState = options.question;
    this.machines = new Map();
    // Loaded before the first source opens, so every machine's first list has its checkpoint loaded, including later members.
    this.turns = new TurnCompletions(options.turnCheckpoint);
    for (const source of sources) {
      this.registerMachine(source);
    }
    this.start();
  }

  /**
   * The one home of the membership checks, so a machine added at composition and one added by a
   * registry reload cannot disagree about what a valid, unique feed source is.
   */
  private registerMachine(source: DaemonFeedSource): MachineState {
    if (source.nodeId.trim().length === 0) {
      throw new Error("Daemon feed sources require a non-empty nodeId");
    }
    if (
      source.heartbeatIntervalMs !== undefined
      && (!Number.isFinite(source.heartbeatIntervalMs) || source.heartbeatIntervalMs <= 0)
    ) {
      throw new Error("heartbeatIntervalMs must be a finite number greater than zero");
    }
    if (this.machines.has(source.nodeId)) {
      throw new Error(`Duplicate daemon feed source nodeId: ${source.nodeId}`);
    }
    const machine: MachineState = {
      source,
      generation: undefined,
      rawObservers: new Map(),
      pendingKills: new Map(),
      awaitingResetReconciliation: false,
      available: false,
      rosterComplete: false,
      inventorySession: undefined,
      inventorySequence: 0,
      inventoryAgents: undefined,
      inventoryAt: undefined,
      inventoryPanes: new Set(),
      inventoryActivity: new Map(),
      retainedInventory: undefined,
      lastCompletedRoster: undefined,
      reconnectIdle: new Map(),
      reconnectedOccurrences: new Map(),
      everOpened: false,
      unavailableReason: "feed has not opened",
      unavailable: "never-connected",
      versionMismatch: undefined,
      statusAnnounced: false,
      agents: new Map(),
      replacement: undefined,
      questionPanes: new Map(),
      deliveries: new Map(),
      questionReadsInFlight: new Set(),
      unsubscribe: null,
      heartbeatTimer: null,
      droppedEventCount: 0,
    };
    this.machines.set(source.nodeId, machine);
    return machine;
  }

  /**
   * Admits a machine the fleet registry has just added. It joins the roster and is subscribed at
   * once, so a machine that dialled in before the reload finished is not waiting on a later event.
   */
  public addMachine(source: DaemonFeedSource): void {
    if (this.closed) {
      throw new Error("Cannot add a machine to a closed feed consumer");
    }
    const machine = this.registerMachine(source);
    if (!this.started) {
      return;
    }
    try {
      this.subscribeMachine(machine);
    } catch (error: unknown) {
      // A source that refuses to be subscribed is not a member: leaving it in the roster would
      // publish a machine nothing can ever deliver for, and block the node id from being re-added.
      this.machines.delete(source.nodeId);
      throw error;
    }
    if (!machine.statusAnnounced) {
      // A configured machine whose connector has not dialled in is absent, and absence is stated
      // rather than left for a browser to infer from a roster that grew between two renders.
      machine.statusAnnounced = true;
      this.publish(this.statusMessage(machine));
    }
  }

  /**
   * Drops a machine the fleet registry no longer holds. Absence is stated while the machine is
   * still a member, so a browser hears the line rather than inferring it from a shorter roster,
   * and the node id is free afterwards for the same machine re-added with a new credential.
   */
  public removeMachine(nodeId: string): void {
    if (this.closed) {
      throw new Error("Cannot remove a machine from a closed feed consumer");
    }
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      throw new Error(`Unknown daemon feed machine: ${nodeId}`);
    }
    // Every step runs whatever the step before it threw, because a machine left half removed keeps
    // its node id occupied and blocks the replacement machine from registering (F2). The failures
    // are collected and raised together, so the caller still hears about them.
    const failures: unknown[] = [];
    this.collectFailure(failures, () => {
      this.handleSourceUnavailable(
        machine,
        "the machine was removed from the fleet registry",
        "revoked",
      );
    });
    const unsubscribe = machine.unsubscribe;
    machine.unsubscribe = null;
    machine.rawObservers.clear();
    this.collectFailure(failures, () => this.cancelPendingKills(machine));
    this.machines.delete(nodeId);
    this.broadcastApiErrorRetries.delete(nodeId);
    this.turns.forget(nodeId);
    this.collectFailure(failures, () => unsubscribe?.());
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, `machine ${nodeId} was removed but parts of its teardown failed`);
    }
  }

  private collectFailure(failures: unknown[], step: () => void): void {
    try {
      step();
    } catch (error: unknown) {
      failures.push(error);
    }
  }

  public start(): void {
    if (this.closed) {
      throw new Error("Cannot start a closed feed consumer");
    }
    if (this.started) {
      return;
    }
    this.started = true;
    try {
      for (const machine of this.machines.values()) {
        this.subscribeMachine(machine);
      }
    } catch (error: unknown) {
      this.started = false;
      for (const machine of this.machines.values()) {
        this.stopHeartbeatTimer(machine);
        this.clearDisplayLoss(machine);
        machine.unsubscribe?.();
        machine.unsubscribe = null;
      }
      throw error;
    }
  }

  private subscribeMachine(machine: MachineState): void {
    const lifecycle: FeedSourceLifecycle = {
      open: (generation) => this.handleSourceOpen(machine, generation),
      closed: (reason, loss) => this.handleSourceUnavailable(machine, reason || "feed connection closed", undefined, undefined, loss ?? "feed"),
      error: (error) => this.handleSourceUnavailable(machine, error.message || "feed connection error"),
      inventorySession: (sessionId) => {
        if (machine.inventorySession !== sessionId) {
          this.resetInventory(machine, sessionId);
        }
      },
    };
    const listener: FeedEventListener = (event, inventory) => this.handleRawEvent(machine, event, inventory);
    machine.unsubscribe = machine.source.subscribe(listener, lifecycle);
  }

  /** Fired before the pane's records are removed, whether or not a roster row still names it. */
  public onPaneEnded(listener: PaneEndedListener): FeedSubscription {
    const listenerId = this.nextListenerId;
    this.nextListenerId += 1;
    this.paneEndedListeners.set(listenerId, listener);
    return () => {
      this.paneEndedListeners.delete(listenerId);
    };
  }

  private notifyPaneEnded(machine: MachineState, paneId: string, event: PaneEndedEvent["event"]): void {
    if (this.paneEndedListeners.size === 0) {
      return;
    }
    const occupantOccurrenceIds = [...machine.agents.values()]
      .filter((record) => record.paneId === paneId)
      .map((record) => record.occurrenceId);
    const ended: PaneEndedEvent = { nodeId: machine.source.nodeId, paneId, event, occupantOccurrenceIds };
    for (const listener of [...this.paneEndedListeners.values()]) {
      listener(ended);
    }
  }

  /** Fired after every applied agent.list, an empty one included, once its departures are published. */
  public onRosterComplete(listener: RosterCompleteListener): FeedSubscription {
    const listenerId = this.nextListenerId;
    this.nextListenerId += 1;
    this.rosterCompleteListeners.set(listenerId, listener);
    return () => {
      this.rosterCompleteListeners.delete(listenerId);
    };
  }

  public useTurnCheckpoint(store: TurnCheckpointStore): void { this.turns = new TurnCompletions(store); }

  /** Stops turn checkpoint comparisons and writes; called before the lane-finished notices close, so no finish is consumed without a notice. */
  public freezeTurnCheckpoint(): void {
    this.turns.freeze();
  }

  /** Deletes a machine's turn state and checkpoint, including one revoked before this process registered it. */
  public forgetTurns(nodeId: string): void {
    this.turns.forget(nodeId);
  }

  /** Deletes turn state and checkpoints for every machine not named in `keep`. */
  public forgetTurnsExcept(keep: ReadonlySet<string>): void {
    for (const nodeId of this.turns.nodeIds()) if (!keep.has(nodeId)) this.turns.forget(nodeId);
  }

  /** Fired after each authoritative fresh agent.list is applied, with the turns it finished and whether it proves absence. */
  public onAuthoritativeList(listener: AuthoritativeListListener): FeedSubscription {
    const listenerId = this.nextListenerId;
    this.nextListenerId += 1;
    this.listListeners.set(listenerId, listener);
    return () => {
      this.listListeners.delete(listenerId);
    };
  }

  public onGeminiRead(listener: (nodeId: string, terminalId: string, occurrenceId: string, outcome: ScreenReadOutcome["kind"]) => void): FeedSubscription {
    const listenerId = this.nextListenerId++;
    this.geminiReadListeners.set(listenerId, listener);
    return () => { this.geminiReadListeners.delete(listenerId); };
  }

  /**
   * Every lease target the machine's completed roster lists. Between a feed loss and the next
   * completed roster, this is the last completed roster, or undefined if there has never been
   * one. Undefined differs from an empty roster: absence cannot be inferred from it.
   */
  public rosterTargets(nodeId: string): readonly RosterTarget[] | undefined {
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      return undefined;
    }
    return machine.available && machine.rosterComplete
      ? listedTargets(machine)
      : machine.lastCompletedRoster;
  }

  public subscribe(
    listener: FeedMessageListener, { screenOnly = false, browserDisplay = false }: { screenOnly?: boolean; browserDisplay?: boolean } = {},
  ): FeedSubscription {
    if (this.closed) {
      throw new Error("Cannot subscribe to a closed feed consumer");
    }
    const listenerId = this.nextListenerId;
    this.nextListenerId += 1;
    this.listeners.set(listenerId, { listener, screenOnly, browserDisplay });

    const successor = this.successorPass();
    for (const machine of this.machines.values()) {
      if (browserDisplay && machine.displayLoss !== undefined) {
        if (machine.displayLoss.kind === "holding") for (const row of machine.displayLoss.rows) {
          this.deliverToListener(listenerId, this.attributed(machine.source.nodeId, refreshAgentStateSidecarNow(row, this.now()), successor), successor);
        }
        continue;
      }
      if (!machine.available) continue;
      for (const record of machine.agents.values()) {
        if (record.message !== undefined) {
          this.deliverToListener(listenerId, this.attributed(
            machine.source.nodeId,
            refreshAgentStateSidecarNow(record.message, this.now()),
            successor,
          ), successor);
        }
      }
    }
    for (const machine of this.machines.values()) {
      this.deliverToListener(listenerId, this.statusMessage(machine));
    }

    return () => {
      this.listeners.delete(listenerId);
      this.slashRevisions.delete(listenerId);
    };
  }

  public feedGenerationFor(nodeId: string): number | undefined {
    const machine = this.machines.get(nodeId);
    return !this.closed && machine?.available === true ? machine.generation : undefined;
  }

  public rosterGenerationFor(nodeId: string): number | undefined {
    return this.machines.get(nodeId)?.rosterComplete === true ? this.feedGenerationFor(nodeId) : undefined;
  }

  /** Whether the machine could not read its dispatch roster for this agent, which may then name no parent it has. */
  public parentRosterUnread(nodeId: string, agentId: string, { includeAway = false } = {}): boolean {
    const machine = this.machines.get(nodeId);
    const record = includeAway ? machine?.agents.get(agentId) : machine === undefined ? undefined : present(machine, agentId);
    return record?.snapshot.dispatch_roster_unavailable === true;
  }

  /** True when an agent missing from the machine's roster is known to be gone, not hidden by a partial successor list or a lost feed. */
  public absenceProvenFor(nodeId: string): boolean {
    const machine = this.machines.get(nodeId);
    return !this.closed && machine !== undefined && this.absenceProven(machine);
  }

  /** Checks raw records, including panes whose status keeps them out of the published roster. */
  public parentRefAbsent(ref: FleetParentRef): boolean {
    const machine = this.machines.get(ref.node);
    if (this.closed || machine === undefined || !this.absenceProven(machine)) return false;
    for (const { snapshot, away, sessionId } of machine.agents.values()) {
      if (away === true) continue;
      switch (ref.kind) {
        case "id":
          if (snapshot.terminal_id === ref.id) return false;
          break;
        case "cairn":
          if (snapshot.cairn_agent_id === ref.id || snapshot.cairn_agent_id_status === "unproven"
            || snapshot.cairn_agent_id_status === "store-unreadable") return false;
          break;
        case "session":
          if (stableAgentRef({ nodeId: ref.node, agentKind: agentKindForSnapshot(snapshot), sessionId })?.value === ref.id) return false;
          break;
        case "name":
          if (displayNameForSnapshot(snapshot) === ref.name || snapshot.restored_name === ref.name) return false;
          break;
      }
    }
    return true;
  }

  /** Derived on each read: a list with a null position skips `publishTurns`, and a feed loss must read as not proven. */
  private absenceProven(machine: MachineState): boolean {
    if (!machine.available || !machine.rosterComplete) return false;
    // Only a still-held record hides an agent.
    for (const agentId of machine.replacement?.missingAgentIds ?? []) if (machine.agents.has(agentId)) return false;
    // A second replacement clears the missing set before its list arrives, but the hidden record stays marked.
    for (const record of machine.agents.values()) if (record.absenceObserved) return false;
    return true;
  }

  /**
   * Delivers the machine's retained records synchronously on subscribe and then every applied
   * record. The snapshot preserves observations that land before their acknowledgement.
   */
  public observeRawRecords(nodeId: string, observer: RawRecordObserver): FeedSubscription {
    if (this.closed) {
      throw new Error("Cannot observe raw records on a closed feed consumer");
    }
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      throw new Error(`Unknown daemon feed machine: ${nodeId}`);
    }
    const observerId = this.nextListenerId;
    this.nextListenerId += 1;
    machine.rawObservers.set(observerId, observer);
    if (machine.available) {
      for (const record of machine.agents.values()) {
        if (record.away === true) continue;
        observer({
          generation: record.generation,
          record: record.snapshot,
          occurrenceId: record.occurrenceId,
        });
      }
    }
    return () => {
      machine.rawObservers.delete(observerId);
    };
  }

  public handleClientMessage(
    message: AgentFeedSubscribeMessage | AgentFeedUnsubscribeMessage,
    listener?: FeedMessageListener,
    browserDisplay = false,
  ): FeedSubscription | undefined {
    if (message.type === "agent.feed.unsubscribe") {
      this.clientSubscriptions.get(message.requestId)?.();
      this.clientSubscriptions.delete(message.requestId);
      return undefined;
    }
    if (listener === undefined) {
      throw new Error("agent.feed.subscribe requires a message listener");
    }
    this.clientSubscriptions.get(message.requestId)?.();
    const subscription = this.subscribe(listener, { browserDisplay });
    const removeSubscription: FeedSubscription = () => {
      if (this.clientSubscriptions.get(message.requestId) === removeSubscription) {
        this.clientSubscriptions.delete(message.requestId);
      }
      subscription();
    };
    this.clientSubscriptions.set(message.requestId, removeSubscription);
    return removeSubscription;
  }

  /**
   * A connector whose hello the uplink refused for its protocol version. The machine is published
   * as a mismatch naming both sides rather than left reading as never connected or offline.
   */
  public recordVersionMismatch(nodeId: string, mismatch: MachineVersionMismatch): void {
    if (this.closed) {
      throw new Error("Cannot record a version mismatch on a closed feed consumer");
    }
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      throw new Error(`Unknown daemon feed machine: ${nodeId}`);
    }
    const { connector, plane } = mismatch;
    this.handleSourceUnavailable(
      machine,
      `connector protocol version ${String(connector.protocolVersion)} (build ${connector.build}) is not`
        + ` the plane's ${String(plane.protocolVersion)} (build ${plane.build})`,
      "version-mismatch",
      mismatch,
    );
  }

  /** Each machine's feed availability, as its status states it. */
  public availability(): ReadonlyMap<string, boolean> {
    return new Map(Array.from(this.machines, ([nodeId, machine]) => [nodeId, machine.available]));
  }

  /** Why a machine's feed is unavailable, as its status states it; undefined while the feed is available. */
  public unavailableValue(nodeId: string): MachineState["unavailable"] | undefined {
    const machine = this.machines.get(nodeId);
    return machine === undefined || machine.available ? undefined : machine.unavailable;
  }

  /** Both sides of a refused hello, as the machine's status states them; undefined while it is not refused. */
  public versionMismatchOf(nodeId: string): MachineVersionMismatch | undefined {
    return this.machines.get(nodeId)?.versionMismatch;
  }

  /** Publishes each named machine's status again, available or not, once it has been announced. */
  public restateStatuses(nodeIds: Iterable<string>, includeUnannounced = false, excludedNodeId?: string): void {
    if (this.closed) {
      return;
    }
    for (const nodeId of nodeIds) {
      if (nodeId === excludedNodeId) continue;
      const machine = this.machines.get(nodeId);
      if (machine !== undefined && (includeUnannounced || machine.statusAnnounced)) this.publish(this.statusMessage(machine));
    }
  }

  private paneSizes: ((nodeId: string, row: AgentStateMessage) => AgentStateMessage["paneSize"]) | undefined;

  /** Sets where each row's kept size comes from. */
  public setPaneSizes(read: (nodeId: string, row: AgentStateMessage) => AgentStateMessage["paneSize"]): void {
    this.paneSizes = read;
  }

  public restatePaneSize(nodeId: string, cairnAgentId: string, paneId: string | undefined): void {
    const machine = this.machines.get(nodeId);
    if (this.closed || machine?.available !== true) return;
    const successor = this.successorPass();
    for (const { message } of machine.agents.values()) {
      if (message === undefined || (message.cairnAgentId ? message.cairnAgentId !== cairnAgentId : message.paneId !== paneId)) continue;
      this.publish(this.attributed(machine.source.nodeId, refreshAgentStateSidecarNow(message, this.now()), successor), undefined, successor);
    }
  }

  private compactPresses: ((nodeId: string, sessionId: string) => AgentStateMessage["compactPress"]) | undefined;

  /** Sets where each row's Compact press comes from. */
  public setCompactPresses(read: (nodeId: string, sessionId: string) => AgentStateMessage["compactPress"]): void {
    this.compactPresses = read;
  }

  public restateCompactPress(nodeId: string, sessionId: string): void {
    const machine = this.machines.get(nodeId);
    if (this.closed || machine?.available !== true) return;
    const successor = this.successorPass();
    for (const { message } of machine.agents.values()) {
      if (message?.sessionId !== sessionId) continue;
      this.publish(this.attributed(machine.source.nodeId, refreshAgentStateSidecarNow(message, this.now()), successor), undefined, successor);
    }
  }

  private readApiErrorRetry: ((nodeId: string, message: AgentStateMessage) => AgentStateMessage["apiErrorRetry"]) | undefined;

  public setApiErrorRetry(read: NonNullable<FeedConsumer["readApiErrorRetry"]>): void {
    this.readApiErrorRetry = read;
  }

  public restateApiErrorRetry(): void {
    if (this.closed) return;
    const successor = this.successorPass();
    for (const [nodeId, machine] of this.machines) {
      if (!machine.available) continue;
      for (const { message } of machine.agents.values()) {
        if (message === undefined) continue;
        const frame = this.attributed(nodeId, refreshAgentStateSidecarNow(message, this.now()), successor);
        if (this.apiErrorRetryChanged(frame)) this.publish(frame, undefined, successor);
      }
    }
  }

  private apiErrorRetryChanged({ nodeId, message }: AttributedAgentStateMessage): boolean {
    return !isDeepStrictEqual(message.apiErrorRetry, this.broadcastApiErrorRetries.get(nodeId)?.get(message.occurrenceId));
  }

  /** Sets what the host knows about each ticket, and re-sends the rows whose answer changed. */
  public setTicketStamps(next: TicketStamps): void {
    const previous = this.ticketStamps;
    this.ticketStamps = next;
    const successor = this.successorPass();
    for (const machine of this.machines.values()) {
      if (!machine.available) continue;
      for (const { message } of machine.agents.values()) {
        if (message === undefined) continue;
        const before = stampsOf(message, previous);
        const after = stampsOf(message, next);
        if (before.reviewPullRequest === after.reviewPullRequest && before.reviewQueueWaiting === after.reviewQueueWaiting && before.ticketFinished === after.ticketFinished) continue;
        this.publish(this.attributed(machine.source.nodeId, refreshAgentStateSidecarNow(message, this.now()), successor), undefined, successor);
      }
    }
  }

  /** Reuses one lazy switch-table read across a pass so we do not hit SQLite once per agent. */
  private successorPass(): HarnessSuccessor | undefined {
    return this.options.successor?.snapshot?.() ?? this.options.successor;
  }

  /** Every delivered or listed row passes here, so none leaves without its label. */
  private attributed(nodeId: string, message: AgentStateMessage, successor = this.options.successor): AttributedAgentStateMessage {
    const oneShot = message.role === "lane" && this.reservations?.isOneShot(nodeId, message) === true;
    const paneSize = this.paneSizes?.(nodeId, message);
    const compactPress = message.sessionId === null ? undefined : this.compactPresses?.(nodeId, message.sessionId);
    const apiErrorRetry = this.readApiErrorRetry?.(nodeId, message);
    return attributedState(nodeId, { ...message, ...this.successorParent(nodeId, message, successor), ...stampsOf(message, this.ticketStamps), ...(oneShot ? { oneShot } : {}),
      ...(paneSize === undefined ? {} : { paneSize }), ...(compactPress === undefined ? {} : { compactPress }),
      ...(apiErrorRetry === undefined ? {} : { apiErrorRetry }) });
  }

  private successorParent(nodeId: string, message: AgentStateMessage, successor = this.options.successor): Pick<AgentStateMessage, "parentRef"> {
    const parent = message.parentRef;
    if (parent === undefined) return {};
    const resolved = successor?.(parent, switchRefs({ ...message, nodeId }));
    return resolved === undefined ? {} : { parentRef: resolved.ref };
  }

  public rawParent(nodeId: string, agentId: string): AgentStateMessage["parentRef"] | null {
    const machine = this.machines.get(nodeId);
    const record = machine?.rosterComplete === true ? present(machine, agentId) : undefined;
    if (record?.message === undefined || record.snapshot.parent_links_unavailable === true
      || record.snapshot.dispatch_roster_unavailable === true || record.absenceObserved) return undefined;
    return record.message.parentRef ?? null;
  }

  private unlistedParent(snapshot: RawAgentSnapshot, context: SnapshotMappingContext, sessionId: string | null | undefined, successor = this.options.successor) {
    const original = parentRefForSnapshot(snapshot, context);
    if (original === undefined) return undefined;
    const child = switchRefs({ nodeId: context.nodeId, agentKind: agentKindForSnapshot(snapshot), sessionId,
      cairnAgentId: snapshot.cairn_agent_id, cairnAgentIdStatus: snapshot.cairn_agent_id_status });
    const resolved = successor?.(fleetParentRefToWire(original), child);
    return resolved === undefined ? original : fleetParentRefFromWire(resolved.ref);
  }

  public restateSuccessorParents(): void {
    if (this.closed) return;
    const successor = this.successorPass();
    for (const [nodeId, machine] of this.machines) {
      if (!machine.available) continue;
      for (const { message } of machine.agents.values()) {
        if (message === undefined || this.successorParent(nodeId, message, successor).parentRef === undefined) continue;
        this.publish(this.attributed(nodeId, refreshAgentStateSidecarNow(message, this.now()), successor), undefined, successor);
      }
    }
  }

  public republishStatus(nodeId: string): void {
    if (this.closed) {
      throw new Error("Cannot republish a status from a closed feed consumer");
    }
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      throw new Error(`Unknown daemon feed machine: ${nodeId}`);
    }
    if (machine.available) {
      this.publish(this.statusMessage(machine));
    }
  }

  public liveFleetInventory(nodeId: string): LiveFleetInventory {
    const machine = this.machines.get(nodeId);
    if (machine?.available !== true || machine.replacement !== undefined || machine.inventoryAgents === undefined) return undefined;
    if (!inventoryIsFresh(machine.inventoryAt, performance.now(), this.options.heartbeatSilenceMs)) return "stale";
    const agents = [...machine.agents.values()].flatMap(record => record.message === undefined ? [] : [record.message]);
    return { agents, panes: machine.inventoryPanes };
  }

  public getRoster({ completedOnly = false, screenOnly = false }: { completedOnly?: boolean; screenOnly?: boolean } = {}): readonly AttributedAgentStateMessage[] {
    const roster: AttributedAgentStateMessage[] = [];
    const successor = this.successorPass();
    for (const machine of this.machines.values()) {
      if (!machine.available || (completedOnly && !machine.rosterComplete)) {
        continue;
      }
      for (const record of machine.agents.values()) {
        if (completedOnly && record.absenceObserved) continue;
        const message = screenOnly || record.unconfirmedIdle ? record.screenMessage ?? record.message : record.message;
        if (message !== undefined) {
          roster.push(this.attributed(
            machine.source.nodeId,
            refreshAgentStateSidecarNow(message, this.now()),
            successor,
          ));
        }
      }
    }
    return roster;
  }

  /** Present agents that need to count in ancestry checks even though they publish no state. */
  public getUnlistedAgents(): readonly UnlistedAgent[] {
    const agents: UnlistedAgent[] = [];
    const successor = this.successorPass();
    for (const [nodeId, machine] of this.machines) {
      if (!machine.available || !machine.rosterComplete) continue;
      const context = this.mappingContextFor(machine);
      for (const { snapshot, message, away, absenceObserved, sessionId } of machine.agents.values()) {
        if (message !== undefined || away === true || absenceObserved) continue;
        const parentRef = this.unlistedParent(snapshot, context, sessionId, successor);
        const linksUnreadable = snapshot.parent_links_unavailable === true || snapshot.dispatch_roster_unavailable === true;
        const herdrName = snapshot.name?.trim() ? snapshot.name : snapshot.restored_name?.trim() ? snapshot.restored_name : undefined;
        agents.push({
          nodeId, paneId: snapshot.pane_id, agentId: snapshot.terminal_id, name: displayNameForSnapshot(snapshot), herdrName,
          agentKind: agentKindForSnapshot(snapshot), sessionId, cairnAgentId: snapshot.cairn_agent_id,
          cairnAgentIdStatus: snapshot.cairn_agent_id_status, linksUnreadable,
          ...roleField(snapshot, sessionId ?? null, context),
          ...(linksUnreadable || parentRef === undefined ? {} : { parentRef }),
        });
      }
    }
    return agents;
  }

  public unlistedAgentState(agent: UnlistedAgent): AgentStateMessage | undefined {
    const machine = this.machines.get(agent.nodeId);
    const record = machine?.agents.get(agent.agentId);
    if (machine === undefined || record === undefined) return undefined;
    const mapState = (snapshot: RawAgentSnapshot) => {
      const message = mapRawAgentSnapshot(snapshot, record.occurrenceId, undefined, undefined, undefined, this.mappingContextFor(machine), true);
      return message === undefined || agent.parentRef === undefined ? message : { ...message, parentRef: fleetParentRefToWire(agent.parentRef) };
    };
    try {
      return mapState(record.snapshot);
    } catch (error: unknown) {
      this.reportDiagnostic({ kind: "unlisted-state-mapping-failed", nodeId: agent.nodeId, agentId: agent.agentId, paneId: agent.paneId, error });
      try {
        return mapState({ ...record.snapshot, cairn_agent_id: null, cairn_agent_id_status: "unproven" });
      } catch (fallbackError: unknown) {
        this.reportDiagnostic({ kind: "unlisted-state-mapping-failed", nodeId: agent.nodeId, agentId: agent.agentId, paneId: agent.paneId, error: fallbackError });
      }
      if (!record.snapshot.agent?.trim()) return undefined;
      const kind = agentKindForSnapshot(record.snapshot);
      return { type: "agent.state", agentId: agent.agentId, name: agent.name, paneId: agent.paneId, sessionId: agent.sessionId ?? null,
        ...(agent.herdrName === undefined ? {} : { agentName: agent.herdrName }),
        ...(kind === undefined ? {} : { agentKind: kind }), parentAgentId: null,
        ...(agent.linksUnreadable ? { parentLinksUnavailable: true } : agent.parentRef === undefined ? {} : { parentRef: fleetParentRefToWire(agent.parentRef) }),
        cairnAgentIdStatus: "unproven", cairnAgentId: null, occurrenceId: record.occurrenceId, questionId: null,
        state: "unknown", unknownReason: "not-observed" };
    }
  }

  /** A machine's agents as last listed, each with the state the page shows for it; undefined unless the list is whole. */
  public listedAgents(nodeId: string): readonly ListedAgent[] | undefined {
    const machine = this.machines.get(nodeId);
    if (machine?.available !== true || !machine.rosterComplete || machine.replacement !== undefined) return undefined;
    return Array.from(machine.agents.values(), ({ snapshot, message, screenMessage, mappedFromList, mappedWithSessionStatus }) =>
      ({ snapshot, message, screenMessage, mappedFromList, mappedWithSessionStatus }));
  }

  /** Startup asks read the screen-only rows of a complete roster. */
  public agentsOn(nodeId: string): ReadonlyMap<string, AgentStateMessage | undefined> {
    const machine = this.machines.get(nodeId);
    const complete = machine?.available === true && machine.rosterComplete;
    const successor = this.successorPass();
    return new Map(Array.from(machine?.agents ?? [], ([agentId, record]) => {
      const message = complete && !record.absenceObserved ? record.screenMessage ?? record.message : undefined;
      const parent = message === undefined ? undefined : this.successorParent(nodeId, message, successor).parentRef;
      return [agentId, parent === undefined || message === undefined ? message : { ...message, parentRef: parent }];
    }));
  }

  private readonly managedOccupancy = new ManagedOccupancy();
  private reservations: LaneReservations | undefined;

  public useLaneReservations(reservations: LaneReservations | undefined): void {
    this.reservations = reservations;
  }

  public beginManagedLaunch(nodeId: string, requestId: string, target: ManagedLaunchTarget) {
    const machine = this.machines.get(nodeId);
    const sessionId = machine?.inventorySession;
    const prior = machine?.inventoryAgents?.find((agent) => agent.paneId === target.paneId);
    const settle = this.managedOccupancy.begin(nodeId, requestId, target,
      machine === undefined || sessionId === undefined ? undefined : { sessionId, sequence: machine.inventorySequence },
      prior?.occurrenceId);
    return (result: Parameters<typeof settle>[0]): void => {
      const currentSession = machine?.inventorySession;
      const position = machine === undefined || currentSession === undefined
        ? undefined : { sessionId: currentSession, sequence: machine.inventorySequence };
      settle(result, position);
      if (result !== null && machine?.inventoryAgents !== undefined && position !== undefined) {
        this.managedOccupancy.observe(nodeId, position, machine.inventoryAgents, unsettledTerminals(machine), machine.inventoryPanes);
      }
    };
  }

  public occupancyInventory(): readonly OccupancyInventory[] {
    return this.laneCountInventory().map((inventory) => {
      const machine = this.machines.get(inventory.nodeId)!;
      const launches = this.managedOccupancy.reading(inventory.nodeId, inventory.agents, switchPlaces(machine));
      const credits = this.reservations?.credits(inventory.nodeId);
      for (const [id, occurrenceId] of credits ?? []) {
        if (launches.credits.has(occurrenceId)) launches.incomplete = true;
        else launches.credits.set(occurrenceId, id);
      }
      return {
        ...inventory,
        receivedAt: machine.inventoryAt,
        activity: machine.inventoryActivity,
        launches,
        launchRevision: this.managedOccupancy.revision,
      };
    });
  }

  private resetInventory(machine: MachineState, sessionId: string | undefined): void {
    this.managedOccupancy.endSession(machine.source.nodeId, machine.inventorySession);
    this.reservations?.endInventory(machine.source.nodeId);
    resetInventory(machine, sessionId);
  }

  public laneCountInventory(): readonly LaneCountInventory[] {
    return [...this.machines].map(([nodeId, machine]) => ({
      nodeId,
      complete: machine.inventoryAgents !== undefined && !this.closed,
      sessionId: machine.inventorySession ?? null,
      sequence: machine.inventoryAgents === undefined ? null : machine.inventorySequence,
      agents: this.closed ? [] : machine.inventoryAgents ?? [],
      ...(machine.retainedInventory === undefined ? {} : { retained: machine.retainedInventory }),
    }));
  }

  /**
   * The answer handler's reader. It resolves against the same retained records the feed publishes,
   * so a pane the handler answers is the pane the browser was shown.
   */
  public current(
    nodeId: string,
    agentId: string,
  ): {
    paneId: string;
    sessionId: string | undefined;
    status: DaemonAgentStatus;
    agentKind: SupportedAgentKind | undefined;
    inputState: AgentStateMessage["state"] | undefined;
  } | undefined {
    const machine = this.machines.get(nodeId);
    if (machine === undefined || !machine.available) {
      return undefined;
    }
    const record = present(machine, agentId);
    if (record === undefined) {
      return undefined;
    }
    return {
      paneId: record.paneId,
      sessionId: record.sessionId,
      status: record.snapshot.agent_status,
      agentKind: agentKindForSnapshot(record.snapshot),
      inputState: (record.screenMessage ?? record.message)?.state,
    };
  }

  public inputStateForAgent(nodeId: string, agentId: string): AgentStateMessage["state"] | undefined {
    const machine = this.machines.get(nodeId);
    const record = machine?.available === true ? present(machine, agentId) : undefined;
    return this.inputStateForRecord(record);
  }

  public inputUnconfirmedForAgent(nodeId: string, agentId: string): boolean {
    return this.machines.get(nodeId)?.agents.get(agentId)?.unconfirmedIdle === true;
  }

  private inputStateForRecord(record: InternalAgentRecord | undefined): AgentStateMessage["state"] | undefined {
    // Muse and Gemini approvals need operator input even while the blocked screen read is pending.
    const kind = record === undefined ? undefined : agentKindForSnapshot(record.snapshot);
    if (record?.snapshot.agent_status === "blocked" && (kind === "muse" || kind === "gemini")) {
      return "unknown";
    }
    return (record?.screenMessage ?? record?.message)?.state;
  }

  /** The input state used for admission when the caller only knows the session. */
  public inputStateForSession(nodeId: string, sessionId: string): AgentStateMessage["state"] | undefined {
    const machine = this.machines.get(nodeId);
    if (machine === undefined || !machine.available) {
      return undefined;
    }
    for (const record of machine.agents.values()) {
      if (record.sessionId === sessionId && record.away !== true) {
        return this.inputStateForRecord(record);
      }
    }
    return undefined;
  }

  public questionNeedsOpen(nodeId: string, sessionId: string, agentId?: string): boolean {
    const machine = this.machines.get(nodeId);
    if (machine === undefined || !machine.available) {
      return false;
    }
    return [...machine.agents].some(([candidateId, record]) => record.sessionId === sessionId
      && (agentId === undefined || candidateId === agentId) && record.away !== true && record.message?.questionNeedsOpen === true);
  }

  /**
   * The delivery guard refused an answer as stale, so the screen it read is newer than the id on
   * the wire. One read re-syncs the pane rather than waiting out the tracking cadence.
   */
  public noteQuestionStale(nodeId: string, paneId: string): void {
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      return;
    }
    const state = machine.questionPanes.get(paneId);
    if (state === undefined) {
      return;
    }
    this.issueQuestionRead(machine, state);
  }

  public locate(nodeId: string, sessionId: string): { paneId: string } | undefined {
    const located = this.locateSession(nodeId, sessionId);
    return located === undefined ? undefined : { paneId: located.paneId };
  }

  /** The one pane occurrence an agent session runs in, or nothing when none or several do. */
  public locateSession(
    nodeId: string,
    sessionId: string,
  ): { paneId: string; occurrenceId: string; agentId: string } | undefined {
    const machine = this.machines.get(nodeId);
    if (machine === undefined || !machine.available) {
      return undefined;
    }
    let matched: { paneId: string; occurrenceId: string; agentId: string } | undefined;
    for (const [agentId, record] of machine.agents) {
      if (record.snapshot.agent_session?.value !== sessionId || record.away === true) {
        continue;
      }
      if (matched !== undefined) {
        return undefined;
      }
      matched = { paneId: record.snapshot.pane_id, occurrenceId: record.occurrenceId, agentId };
    }
    return matched;
  }

  /** Whether the machine's current feed lists an agent in this pane. */
  public listsPane(nodeId: string, paneId: string): boolean {
    const machine = this.machines.get(nodeId);
    if (machine === undefined || !machine.available) {
      return false;
    }
    for (const record of machine.agents.values()) {
      if (record.paneId === paneId) {
        return true;
      }
    }
    return false;
  }

  public locateOccurrence(
    nodeId: string,
    occurrenceId: string,
  ): {
    paneId: string;
    agentId: string;
    sessionId: string | null;
    agentStatus: DaemonAgentStatus;
    name?: string | undefined;
    agentKind?: SupportedAgentKind | undefined;
  } | undefined {
    const machine = this.machines.get(nodeId);
    if (machine === undefined || !machine.available) {
      return undefined;
    }
    for (const [agentId, record] of machine.agents) {
      if (record.occurrenceId === occurrenceId && record.away !== true) {
        return {
          paneId: record.paneId,
          agentId,
          sessionId: record.sessionId ?? null,
          agentStatus: record.snapshot.agent_status,
          name: record.snapshot.name ?? undefined,
          agentKind: agentKindForSnapshot(record.snapshot),
        };
      }
    }
    return undefined;
  }

  /** The occurrence that carried on from one the last feed loss ended, in the same terminal with the same session. */
  public occurrenceAfterReconnect(nodeId: string, occurrenceId: string): string | undefined {
    return this.machines.get(nodeId)?.reconnectedOccurrences.get(occurrenceId);
  }

  /**
   * The retained record for one agent, including the two fields getRoster cannot expose. A kill
   * fences on the generation and refuses an unannounced record, so both must cross the boundary.
   */
  public lookupKillTarget(nodeId: string, agentId: string): KillTargetRecord | undefined {
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      return undefined;
    }
    const record = present(machine, agentId);
    if (record === undefined) {
      return undefined;
    }
    return {
      occurrenceId: record.occurrenceId,
      paneId: record.paneId,
      sessionId: record.sessionId,
      stateChangeSeq: record.snapshot.state_change_seq,
      agentKind: agentKindForSnapshot(record.snapshot) ?? "unknown",
      generation: record.generation,
      announced: record.announced,
      terminalId: record.snapshot.terminal_id,
      agentStatus: record.snapshot.agent_status,
    };
  }

  /**
   * Joins a shared occurrence entry, creating it when this is the first request for the launch.
   * A second request never replaces or resets what another member holds, so two callers killing
   * one occurrence each keep their own write marker and their own settlement.
   */
  public registerPendingKill(
    nodeId: string,
    target: PendingKillTarget,
    memberId: string,
    handlers: PendingKillHandlers,
  ): PendingKillMembership | undefined {
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      return undefined;
    }
    const entryKey = pendingKillKey(target.agentId, target.occurrenceId);
    let entry = machine.pendingKills.get(entryKey);
    if (entry === undefined) {
      entry = { target, members: new Map() };
      machine.pendingKills.set(entryKey, entry);
    }
    const existingEntry = entry;
    if (existingEntry.members.has(memberId)) {
      throw new Error(`Duplicate pending kill member ${memberId} for occurrence ${target.occurrenceId}`);
    }
    const member: PendingKillMember = { writeAttempted: false, settled: false, target, handlers };
    existingEntry.members.set(memberId, member);
    return {
      markWriteAttempted: () => {
        member.writeAttempted = true;
      },
      remove: () => {
        existingEntry.members.delete(memberId);
        if (existingEntry.members.size === 0) {
          machine.pendingKills.delete(entryKey);
        }
      },
    };
  }

  /** A close of this agent is waiting for its pane to leave. */
  public closePending(nodeId: string, occurrenceId: string): boolean {
    return [...this.machines.get(nodeId)?.pendingKills.values() ?? []].some(({ target }) => target.occurrenceId === occurrenceId);
  }

  public getFeedStatuses(): readonly AttributedAgentFeedStatusMessage[] {
    return Array.from(this.machines.values(), (machine) => this.statusMessage(machine));
  }

  /** The statuses for a reader that is not the page. */
  public readFeedStatuses(): readonly AttributedAgentFeedStatusMessage[] {
    return Array.from(this.machines.values(), (machine) => this.statusMessage(machine, this.options.harnessReadFor ?? (() => undefined)));
  }

  public displayFeedStatuses(): readonly AttributedAgentFeedStatusMessage[] {
    return Array.from(this.machines.values(), machine => this.statusMessage(machine, this.options.harnessReadFor ?? (() => undefined), true));
  }

  public displayFeedObservation(nodeId: string): number | undefined {
    const machine = this.machines.get(nodeId);
    return machine?.displayLoss?.kind === "holding" ? machine.displayLoss.observedAt : machine?.inventoryAt;
  }

  public displayControlReachability(nodeId: string): boolean | undefined {
    const loss = this.machines.get(nodeId)?.displayLoss;
    return loss?.cause === "control" && loss.kind === "holding" ? true : undefined;
  }

  public latestFeedObservation(nodeId: string): number | undefined {
    return this.machines.get(nodeId)?.inventoryAt;
  }

  public getDroppedEventCount(nodeId: string): number {
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      throw new Error(`Unknown daemon feed machine: ${nodeId}`);
    }
    return machine.droppedEventCount;
  }

  /**
   * Bury only rows with no usable session when a control leg is replaced; the live feed and its
   * generation remain unchanged so sessionful records stay addressable across the handoff.
   */
  public evictSessionlessRecords(nodeId: string): void {
    if (this.closed) {
      return;
    }
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      return;
    }
    const preservedAgentIds = new Set<string>();
    for (const [agentId, record] of machine.agents) {
      if (record.sessionId !== undefined) {
        preservedAgentIds.add(agentId);
      }
    }
    machine.replacement = {
      graceAgentIds: new Set(preservedAgentIds),
      missingAgentIds: new Set(),
      pendingKillKeys: new Set(machine.pendingKills.keys()),
    };
    for (const [agentId, record] of [...machine.agents]) {
      if (record.sessionId !== undefined) {
        continue;
      }
      machine.agents.delete(agentId);
      this.discardQuestionPane(machine, record.paneId);
      this.publishDeparture(machine, agentId, record, "snapshot-absent");
    }
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const machine of this.machines.values()) {
      this.stopHeartbeatTimer(machine);
      this.clearDisplayLoss(machine);
      this.discardQuestionPanes(machine);
      machine.unsubscribe?.();
      machine.unsubscribe = null;
      machine.available = false;
      machine.generation = undefined;
      machine.agents.clear();
      this.options.launchRecords?.forgetMachine(machine.source.nodeId);
      machine.rawObservers.clear();
      this.cancelPendingKills(machine);
    }
    this.listeners.clear();
    this.slashRevisions.clear();
    this.rosterCompleteListeners.clear();
    this.listListeners.clear();
    this.geminiReadListeners.clear();
    this.clientSubscriptions.clear();
  }

  /**
   * A member holds its own deadline timer, so dropping the map would leave it armed and the real
   * one can hold the process open until the deadline it was given.
   */
  private cancelPendingKills(machine: MachineState): void {
    for (const entry of machine.pendingKills.values()) {
      for (const member of entry.members.values()) {
        if (!member.settled) {
          member.handlers.onCancelled();
        }
      }
    }
    machine.pendingKills.clear();
  }

  private handleSourceOpen(machine: MachineState, generation?: number): void {
    if (this.closed) {
      return;
    }
    const shouldPublish = !machine.statusAnnounced || !machine.available;
    const becameAvailable = !machine.available;
    if (becameAvailable || machine.generation !== generation) {
      this.resetInventory(machine, randomUUID());
    }
    machine.everOpened = true;
    machine.generation = generation;
    machine.available = true;
    machine.versionMismatch = undefined;
    machine.statusAnnounced = true;
    if (shouldPublish) {
      this.broadcast(this.statusMessage(machine), undefined, machine.displayLoss === undefined ? undefined : "immediate");
    }
    this.armHeartbeatTimer(machine);
    if (becameAvailable) this.options.onAvailabilityChange?.(machine.source.nodeId);
  }

  private clearDisplayLoss(machine: MachineState): DisplayLoss | undefined {
    const loss = machine.displayLoss;
    if (loss?.kind === "holding") clearTimeout(loss.timer);
    delete machine.displayLoss;
    return loss;
  }

  private observeDisplayLoss(machine: MachineState, reason: string, cause: FeedLossCause): boolean {
    const loss = machine.displayLoss;
    if (loss?.kind === "holding") {
      if (loss.cause === cause && cause !== "silence") {
        loss.reason = reason;
        return this.confirmDisplayLoss(machine);
      }
      // Silence can concern the same read as the following failure. Keep the original deadline.
      if (cause === "control" || loss.cause === "silence") Object.assign(loss, { cause, reason });
      return false;
    }
    if (loss?.kind === "confirmed") {
      if (loss.reason === reason && loss.cause === cause) return false;
      machine.displayLoss = { kind: "confirmed", reason, cause };
      return true;
    }
    if (!machine.rosterComplete) return false;
    const cap = this.options.outageDeadlineMs ?? (2 * DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS
      + DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS);
    const rows = [...machine.agents.values()].flatMap(({ message, paneId, snapshot }) => message === undefined
      ? [] : [this.shownForBrowser(machine, paneId, snapshot, message, this.deliverySuppressesUnknown(machine, paneId))]);
    const timer = setTimeout(() => {
      const current = machine.displayLoss;
      if (current?.kind !== "holding" || current.timer !== timer) return;
      this.confirmDisplayLoss(machine);
      this.broadcast(this.statusMessage(machine), undefined, "browser");
      this.restateCorpusOutage(machine);
    }, recoveryWindow(cause, machine.source.heartbeatIntervalMs, this.options.heartbeatSilenceMs, cap));
    timer.unref?.();
    machine.displayLoss = { kind: "holding", reason, cause, timer, rows, observedAt: machine.inventoryAt };
    return false;
  }

  private confirmDisplayLoss(machine: MachineState): boolean {
    const loss = this.clearDisplayLoss(machine);
    if (loss === undefined) return false;
    machine.displayLoss = { kind: "confirmed", cause: loss.cause, reason: loss.reason };
    return true;
  }

  private restateCorpusOutage(machine: MachineState): void {
    if (machine.source.nodeId !== this.options.canonicalCorpusNodeId) return;
    for (const reader of this.machines.values()) {
      if (reader !== machine && reader.statusAnnounced) this.broadcast(this.statusMessage(reader), undefined, "browser");
    }
  }

  private recoverDisplay(machine: MachineState, successor = this.options.successor): void {
    const loss = this.clearDisplayLoss(machine);
    if (loss === undefined) return;
    if (loss.kind === "holding") for (const row of loss.rows) {
      if (machine.agents.get(row.agentId)?.message !== undefined) continue;
      this.broadcast({ nodeId: machine.source.nodeId, message: {
        type: "agent.gone", reason: "snapshot-absent", agentId: row.agentId,
        paneId: row.paneId, sessionId: row.sessionId, occurrenceId: row.occurrenceId,
      } }, undefined, "browser");
    }
    for (const { message } of machine.agents.values()) {
      if (message !== undefined) this.broadcast(this.attributed(machine.source.nodeId, message, successor), undefined, "browser", successor);
    }
    if (loss.cause === "control") this.restateCorpusOutage(machine);
  }

  private handleSourceUnavailable(
    machine: MachineState,
    reason: string,
    unavailable?: MachineState["unavailable"],
    versionMismatch?: MachineVersionMismatch,
    cause: FeedLossCause = "feed",
  ): void {
    if (this.closed) {
      return;
    }
    const confirmed = unavailable === undefined
      ? this.observeDisplayLoss(machine, reason, cause)
      : this.clearDisplayLoss(machine) !== undefined;
    this.stopHeartbeatTimer(machine);
    if (machine.available && machine.rosterComplete) this.saveReconnectIdle(machine);
    this.discardQuestionPanes(machine);
    // A lost feed takes the pane with it, and any delivery still counted here.
    machine.deliveries.clear();
    const nextUnavailable = unavailable ?? (machine.everOpened ? "offline" : "never-connected");
    const nextReason = reason || "feed unavailable";
    const shouldPublish = !machine.statusAnnounced
      || machine.available
      || machine.unavailable !== nextUnavailable
      || machine.unavailableReason !== nextReason;
    if (machine.available && machine.rosterComplete) {
      machine.lastCompletedRoster = listedTargets(machine);
    }
    const becameUnavailable = machine.available;
    machine.available = false;
    machine.rosterComplete = false;
    this.resetInventory(machine, undefined);
    machine.generation = undefined;
    machine.replacement = undefined;
    // Discard the live roster immediately. A pending display loss keeps its own rows.
    machine.agents.clear();
    this.broadcastApiErrorRetries.delete(machine.source.nodeId);
    this.options.launchRecords?.forgetMachine(machine.source.nodeId);
    // Pending kills survive the clear: they are the only record that a launch the feed no longer
    // knows about was being killed, and the table below needs their original identities.
    machine.awaitingResetReconciliation = true;
    if (shouldPublish) {
      machine.unavailableReason = nextReason;
      machine.unavailable = nextUnavailable;
      machine.versionMismatch = nextUnavailable === "version-mismatch" ? versionMismatch : undefined;
      machine.statusAnnounced = true;
      this.publish(this.statusMessage(machine));
    } else if (confirmed) this.broadcast(this.statusMessage(machine), undefined, "browser");
    if (confirmed) this.restateCorpusOutage(machine);
    if (becameUnavailable) this.options.onAvailabilityChange?.(machine.source.nodeId);
  }

  private saveReconnectIdle(machine: MachineState): void {
    machine.reconnectIdle.clear();
    const deadline = Date.parse(this.now()) + QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!;
    for (const [agentId, record] of machine.agents) {
      const pane = machine.questionPanes.get(record.paneId);
      if (record.sessionId === undefined || record.away === true || pane?.agentId !== agentId) continue;
      const read = reconnectReading(pane, record.absenceObserved, deadline);
      if (read !== undefined) machine.reconnectIdle.set(agentId, { record, read });
    }
  }

  private observeInventory(machine: MachineState, position: InventoryPosition, snapshots: readonly RawAgentSnapshot[]): void {
    machine.inventoryAt = performance.now();
    const rowsByPane = new Map((machine.inventoryAgents ?? []).map((agent) => [agent.paneId, agent]));
    const activity = new Map<string, InventoryActivity>();
    for (const snapshot of snapshots) {
      if (!snapshot.agent?.trim() || !snapshot.pane_id.trim() || !snapshot.terminal_id.trim()) continue;
      const agent = rowsByPane.get(snapshot.pane_id);
      const previous = machine.inventoryActivity.get(snapshot.pane_id);
      activity.set(snapshot.pane_id, previous !== undefined && previous.sequence > position.sequence
        && previous.occurrenceId === agent?.occurrenceId ? previous : {
          sequence: position.sequence, status: snapshot.agent_status, occurrenceId: agent?.occurrenceId,
          receivedAt: machine.inventoryAt,
        });
    }
    machine.inventoryActivity = activity;
    machine.inventoryPanes = new Set(snapshots.map(({ pane_id }) => pane_id));
    this.managedOccupancy.follow(machine.source.nodeId, machine.openSwitches ?? []);
    this.managedOccupancy.observe(machine.source.nodeId, position, machine.inventoryAgents ?? [], unsettledTerminals(machine), machine.inventoryPanes);
    try {
      this.reservations?.observe(machine.source.nodeId, {
        position, agents: machine.inventoryAgents ?? [], panes: machine.inventoryPanes,
        switches: machine.openSwitches, observedAt: this.now(),
        deferred: machine.replacement?.missingAgentIds,
        foregrounds: managedForegroundRows(snapshots),
        readyRows: readyRows(snapshots),
        sessionWorkspaces: new Map(snapshots.flatMap(({ pane_id, workspace_id, agent, agent_session }) => {
          const supportedKind = supportedAgentKindFor(agent);
          return supportedKind !== undefined
            && agent_session?.agent === herdrAgentKindFor(supportedKind)
            && agent_session.source === herdrSessionSourceFor(supportedKind)
            ? [[pane_id, workspace_id]] : [];
        })),
      });
    } catch (error) {
      this.reportDiagnostic({ kind: "lane-reservation-observation-failed", nodeId: machine.source.nodeId, error });
    }
  }

  private applyInventoryActivity(
    machine: MachineState,
    status: Extract<RawFeedEvent, { event: "pane.agent_status_changed" }>["data"],
    position: InventoryPosition | null | undefined,
  ): void {
    const previous = machine.inventoryActivity.get(status.pane_id);
    if (position == null || position.sessionId !== machine.inventorySession || previous?.occurrenceId === undefined
      || position.sequence <= previous.sequence) return;
    machine.inventoryActivity.set(status.pane_id, {
      sequence: position.sequence, status: status.agent_status, occurrenceId: previous.occurrenceId, receivedAt: performance.now(),
    });
  }

  private handleRawEvent(machine: MachineState, event: RawFeedEvent, inventory?: InventoryPosition | null): void {
    if (this.closed || !machine.available) {
      machine.droppedEventCount += 1;
      return;
    }
    this.armHeartbeatTimer(machine);
    const receivedAt = this.now();
    switch (event.event) {
      case "agent.list": {
        const successor = this.successorPass();
        if (event.fresh === false || (inventory === null && machine.displayLoss !== undefined)) {
          this.applyFeedMetadata(machine, event.agents, receivedAt, successor);
          return;
        }
        const sessionId = machine.inventorySession;
        if (inventory != null && (inventory.sessionId !== sessionId || inventory.sequence <= machine.inventorySequence)) return;
        if (event.open_switches !== undefined) machine.openSwitches = event.open_switches;
        const previousReads = new Map([...machine.questionPanes].map(([paneId, state]) => [paneId, state.issueGeneration]));
        const rows = this.applyAgentList(machine, event.agents, receivedAt, successor);
        // A position marks an uplink list fresh; a local daemon list has none. A null position is a re-send.
        if (inventory !== null) this.publishTurns(machine, event.agents, receivedAt, previousReads, successor);
        if (sessionId === undefined || inventory === null) return;
        const position = inventory ?? { sessionId, sequence: machine.inventorySequence + 1 };
        machine.inventorySequence = position.sequence;
        machine.inventoryAgents = inventoryRows(rows, event.agents, machine.inventoryAgents ?? []);
        machine.retainedInventory = undefined;
        this.observeInventory(machine, position, event.agents);
        return;
      }
      case "subscription.started":
        return;
      case "pane.agent_status_changed":
        this.applyInventoryActivity(machine, event.data, inventory);
        this.noteTurnStatus(machine, event.data.pane_id, event.data.agent_status);
        this.applyStatusChanged(machine, event.data.pane_id, event.data.agent_status, receivedAt);
        return;
      case "pane.agent_detected":
        return;
      case "pane.closed":
      case "pane.exited":
        this.notifyPaneEnded(machine, event.data.pane_id, event.event);
        this.removePane(machine, event.data.pane_id);
        return;
    }
  }

  /**
   * The incoming list first, so a child that arrives before its parent in the same snapshot still
   * qualifies against it rather than falling back to an id nothing answers to.
   */
  private mappingContextFor(
    machine: MachineState,
    incoming?: ReadonlyMap<string, RawAgentSnapshot>,
  ): SnapshotMappingContext {
    const launchRecords = this.options.launchRecords;
    return {
      nodeId: machine.source.nodeId,
      roleForRef: (ref, terminalId) => {
        const role = this.options.roleForRef?.(ref, terminalId);
        if (role === undefined || ref.kind !== "session") return role;
        const snapshots = incoming?.values() ?? Array.from(machine.agents.values(), ({ snapshot }) => snapshot);
        for (const snapshot of snapshots) {
          if (snapshot.terminal_id === terminalId) continue;
          const sessionRef = stableAgentRef({ nodeId: ref.node, agentKind: agentKindForSnapshot(snapshot), sessionId: usableSessionId(snapshot) });
          if (sessionRef?.value === ref.value) return undefined;
        }
        return role;
      },
      readsClaudeSessionStatus: this.options.readsClaudeSessionStatusFor?.(machine.source.nodeId) === true,
      ...(launchRecords === undefined
        ? {}
        : {
            launchRecordFor: launchRecords.lookup.bind(launchRecords, machine.source.nodeId),
          }),
      nameForTerminalId: (terminalId) => {
        const incomingSnapshot = incoming?.get(terminalId);
        if (incomingSnapshot !== undefined) {
          const incomingName = incomingSnapshot.name;
          return incomingName === undefined || incomingName === null || incomingName.trim().length === 0
            ? undefined
            : incomingName;
        }
        const knownName = machine.agents.get(terminalId)?.snapshot.name;
        return knownName === undefined || knownName === null || knownName.trim().length === 0
          ? undefined
          : knownName;
      },
    };
  }

  private applyAgentList(
    machine: MachineState,
    snapshots: readonly RawAgentSnapshot[],
    receivedAt: string,
    successor = this.successorPass(),
  ): readonly AgentStateMessage[] {
    const snapshotsByAgentId = new Map<string, RawAgentSnapshot>();
    for (const snapshot of snapshots) {
      if (snapshot.terminal_id.trim().length > 0) {
        snapshotsByAgentId.set(snapshot.terminal_id, snapshot);
      }
    }
    const replacement = machine.replacement;
    const { away, held } = this.takeAway(machine, snapshotsByAgentId, successor);
    const staying = new Set([...snapshotsByAgentId.keys(), ...held]);
    for (const agentId of machine.agents.keys()) {
      if (!staying.has(agentId)) {
        const record = machine.agents.get(agentId);
        if (record === undefined) {
          throw new Error(`Agent record disappeared during snapshot reconciliation: ${agentId}`);
        }
        if (replacement?.graceAgentIds.delete(agentId) === true) {
          replacement.missingAgentIds.add(agentId);
          record.absenceObserved = true;
          continue;
        }
        replacement?.missingAgentIds.delete(agentId);
        machine.agents.delete(agentId);
        this.discardQuestionPane(machine, record.paneId);
        this.publishDeparture(machine, agentId, record, "snapshot-absent", undefined, droppedBySwitch(record, snapshotsByAgentId));
      }
    }
    const mappingContext = this.mappingContextFor(machine, snapshotsByAgentId);
    for (const [agentId, snapshot] of snapshotsByAgentId) {
      replacement?.graceAgentIds.delete(agentId);
      replacement?.missingAgentIds.delete(agentId);
      this.applyAgentSnapshot(machine, agentId, snapshot, receivedAt, mappingContext, true, undefined, successor);
    }
    if (machine.awaitingResetReconciliation) {
      machine.awaitingResetReconciliation = false;
      this.reconcilePendingKills(machine, snapshotsByAgentId, away);
    }
    if (replacement !== undefined) {
      this.reconcilePendingKills(
        machine,
        snapshotsByAgentId,
        away,
        replacement.pendingKillKeys,
        replacement.missingAgentIds,
      );
      if (replacement.graceAgentIds.size === 0 && replacement.missingAgentIds.size === 0) {
        machine.replacement = undefined;
      }
    }
    const rosterArrived = !machine.rosterComplete;
    machine.rosterComplete = true;
    machine.reconnectedOccurrences = carriedOccurrences(machine);
    machine.lastCompletedRoster = undefined;
    machine.reconnectIdle.clear();
    this.recoverDisplay(machine, successor);
    // After the rows, so a reader that sees true already holds them.
    if (rosterArrived) this.publish(this.statusMessage(machine));
    for (const listener of [...this.rosterCompleteListeners.values()]) {
      listener(machine.source.nodeId);
    }
    return [...staying].flatMap((agentId) => {
      const message = machine.agents.get(agentId)?.message;
      return message === undefined ? [] : [message];
    });
  }

  private publishTurns(machine: MachineState, snapshots: readonly RawAgentSnapshot[], receivedAt: string, previousReads: ReadonlyMap<string, number>,
    successor = this.successorPass()): void {
    const listed = snapshots.flatMap((snapshot) => {
      const record = present(machine, snapshot.terminal_id);
      return record === undefined ? [] : [{ record, snapshot, key: turnKey(record, snapshot.terminal_id) }];
    });
    const rows: TurnRow[] = listed.map(({ key, record, snapshot }) => ({
      key, sessionKey: agentKey(record), status: snapshot.agent_status, completionSeq: snapshot.completion_seq, stateSeq: snapshot.state_change_seq, hasSession: record.sessionId != null,
      delivered: record.message !== undefined,
    }));
    const complete = this.absenceProven(machine);
    // Every raw row counts toward the high-water, including rows with no roster record.
    const highestSeq = snapshots.flatMap(({ state_change_seq: state, completion_seq: done }) => [state, done])
      .reduce<number | undefined>((max, value) => value === undefined || (max !== undefined && max >= value) ? max : value, undefined);
    const { completed, recovered, identities } = this.turns.list(machine.source.nodeId, machine.generation, rows, complete,
      { highestSeq, subscribed: this.listListeners.size > 0 });
    for (const { snapshot, key } of listed) {
      if (!completed.has(key) || agentKindForSnapshot(snapshot) !== "gemini" || this.questionState === undefined) continue;
      const pane = machine.questionPanes.get(snapshot.pane_id);
      if (pane === undefined || !pane.waiting) continue;
      pane.finishReadOutcome = "not-read";
      if (pane.issueGeneration === previousReads.get(snapshot.pane_id)) {
        pane.finishReadGeneration = pane.issueGeneration + 1;
        this.issueQuestionRead(machine, pane);
      } else pane.finishReadGeneration = pane.issueGeneration;
    }
    const turns = listed.flatMap<ListedTurn>(({ record: { message }, snapshot, key }) => message === undefined ? [] : [{
      lane: { occurrenceId: message.occurrenceId, sessionId: message.sessionId, name: message.name, agentName: message.agentName,
        role: message.role, parentRef: message.parentRef, ...this.successorParent(machine.source.nodeId, message, successor),
        cairnAgentId: message.cairnAgentId, cairnAgentIdStatus: message.cairnAgentIdStatus },
      cairnAgentId: message.cairnAgentId, cairnAgentIdStatus: message.cairnAgentIdStatus, completionIdentity: identities.get(key),
      terminalId: snapshot.terminal_id, status: snapshot.agent_status, sessionStatus: snapshot.claude_session_status, completed: completed.has(key), recovered: recovered.has(key),
      geminiScreen: agentKindForSnapshot(snapshot) === "gemini" && this.questionState !== undefined
        && machine.questionPanes.get(snapshot.pane_id)?.waiting === true
        ? machine.questionPanes.get(snapshot.pane_id)?.finishReadOutcome ?? "not-read" : undefined,
    }]);
    const away = [...machine.agents.values()].filter((record) => record.away === true);
    const keys = new Set([...listed.map(({ record }) => record), ...away].map(agentKey));
    for (const listener of [...this.listListeners.values()]) {
      listener({ nodeId: machine.source.nodeId, receivedAt, turns, listed: keys, complete,
        openSwitches: new Set(machine.openSwitches?.map(({ id }) => id)), away: new Set(away.map((record) => record.occurrenceId)) });
    }
  }

  private applyFeedMetadata(machine: MachineState, snapshots: readonly RawAgentSnapshot[], receivedAt: string,
    successor = this.successorPass()): void {
    for (const incoming of snapshots) {
      const record = machine.agents.get(incoming.terminal_id);
      if (record === undefined || record.away === true || record.paneId !== incoming.pane_id
        || record.snapshot.agent !== incoming.agent || record.snapshot.name !== incoming.name
        || record.sessionId !== usableSessionId(incoming)) continue;
      const snapshot = { ...record.snapshot };
      for (const field of FEED_METADATA_FIELDS) copyOptionalField(snapshot, incoming, field);
      this.applyAgentSnapshot(machine, incoming.terminal_id, snapshot, receivedAt, undefined, false, undefined, successor);
    }
  }

  /**
   * Reconcile pending kills against the first authoritative roster after a feed reset or control-leg
   * replacement. A reset remints occurrences, while a replacement retains usable-session records.
   */
  private reconcilePendingKills(
    machine: MachineState,
    roster: ReadonlyMap<string, RawAgentSnapshot>,
    away: ReadonlyMap<string, OpenSwitch>,
    pendingKillKeys?: ReadonlySet<string>,
    deferredAgentIds?: ReadonlySet<string>,
  ): void {
    for (const [entryKey, entry] of machine.pendingKills) {
      if (pendingKillKeys !== undefined && !pendingKillKeys.has(entryKey)) {
        continue;
      }
      const unsettledMembers = [...entry.members.values()].filter((member) => !member.settled);
      if (unsettledMembers.length === 0) {
        continue;
      }
      if (deferredAgentIds !== undefined && unsettledMembers.some((member) =>
        deferredAgentIds.has(member.target.agentId))) {
        continue;
      }
      // An agent away for its switch has left, whoever sits in its pane, and returns as another process.
      const occupantSeen = unsettledMembers.some((member) => {
        // Only a switch that is there and names this conversation: a target may have none.
        const left = [...away.values()].some((open) => open.session_id === member.target.sessionId)
          && !listsConversation(roster, member.target.sessionId);
        if (left) return false;
        return roster.get(member.target.terminalId) !== undefined
          || [...roster.values()].some((snapshot) => snapshot.pane_id === member.target.paneId);
      });
      if (occupantSeen) {
        // agent.gone speaks for the whole occurrence, not for one request.
        for (const member of unsettledMembers) {
          this.settlePendingKillMember(member, { kind: "stalled", evidence: "post-reset-occupant" }, true);
        }
        continue;
      }
      this.publishPendingKillDeparture(machine, entry.target);
      for (const member of unsettledMembers) {
        this.settlePendingKillMember(member, { kind: "confirmed", departure: "snapshot-absent" }, false);
      }
    }
  }

  /**
   * Rows A to C reach only members whose write was attempted, because a request refused before
   * any write has nothing to report an observation about. Row D reaches every member: the
   * occurrence really is absent, whoever asked.
   */
  private settlePendingKillMembers(
    entry: PendingKillEntry,
    settlement: KillSettlement,
    writeAttemptedOnly: boolean,
  ): void {
    for (const member of entry.members.values()) {
      this.settlePendingKillMember(member, settlement, writeAttemptedOnly);
    }
  }

  private settlePendingKillMember(
    member: PendingKillMember,
    settlement: KillSettlement,
    writeAttemptedOnly: boolean,
  ): void {
    if (member.settled || (writeAttemptedOnly && !member.writeAttempted)) {
      return;
    }
    member.settled = true;
    member.handlers.onSettled(settlement);
  }

  private publishPendingKillDeparture(machine: MachineState, target: PendingKillTarget): void {
    this.publish(this.agentGoneMessage(machine, target.agentId, {
      paneId: target.paneId,
      sessionId: target.sessionId,
      occurrenceId: target.occurrenceId,
      agentStatus: target.agentStatus,
    }, "snapshot-absent"));
  }

  private settlePendingKillDeparture(
    machine: MachineState,
    agentId: string,
    occurrenceId: string,
    reason: ContractAgentGoneMessage["reason"],
  ): void {
    const entry = machine.pendingKills.get(pendingKillKey(agentId, occurrenceId));
    if (entry === undefined) {
      return;
    }
    const departure = reason === "pane-closed" ? "pane-ended" : "snapshot-absent";
    this.settlePendingKillMembers(entry, { kind: "confirmed", departure }, false);
  }

  private noteTurnStatus(machine: MachineState, paneId: string, status: RawAgentSnapshot["agent_status"]): void {
    for (const [terminalId, record] of machine.agents) {
      // The shell in an away agent's pane finishes no turn of its.
      if (record.paneId === paneId && record.away !== true) {
        this.turns.statusChanged(machine.source.nodeId, turnKey(record, terminalId), status, record.sessionId != null);
      }
    }
  }

  private applyStatusChanged(
    machine: MachineState,
    paneId: string,
    agentStatus: RawAgentSnapshot["agent_status"],
    receivedAt: string,
  ): void {
    for (const [agentId, record] of machine.agents) {
      if (record.snapshot.pane_id === paneId && record.away !== true) {
        const snapshot = { ...withoutSessionStamp(record.snapshot), agent_status: agentStatus };
        if (record.sessionId !== undefined) delete snapshot.interactive_ready;
        // A turn that began ends the old one, though no list may show the agent working.
        if (agentStatus === "working") delete snapshot.last_turn;
        this.applyAgentSnapshot(machine, agentId, snapshot, receivedAt, withoutSessionStatus(this.mappingContextFor(machine)), false, false);
        return;
      }
    }
  }

  private applyAgentSnapshot(
    machine: MachineState,
    agentId: string,
    snapshot: RawAgentSnapshot,
    receivedAt: string,
    mappingContext: SnapshotMappingContext = this.mappingContextFor(machine),
    listedInRoster = false,
    mappedFromList = listedInRoster || machine.agents.get(agentId)?.mappedFromList === true,
    successor = this.options.successor,
  ): void {
    const previousRecord = machine.agents.get(agentId);
    // The same usable-session rule the mapper applies, so a blank value is absent here
    // too and can never reach the contract's non-empty sessionId.
    const incomingSessionId = usableSessionId(snapshot);
    // A session that goes away is a replacement too: the row the browser holds names an
    // occurrence that no longer exists, so it is buried before the starting frame lands.
    const replacesSession = previousRecord?.sessionId !== undefined
      && incomingSessionId !== previousRecord.sessionId;
    // Back from its switch it is a new process under the same session. Another conversation where a
    // switch holds the agent is an agent of its own, and succeeds nothing.
    const returns = previousRecord?.away === true && incomingSessionId === previousRecord.sessionId;
    const takenOver = incomingSessionId !== previousRecord?.sessionId
      && (previousRecord?.away === true || switchHolds(machine, previousRecord?.sessionId));
    const freshOccurrenceId = randomUUID();
    // The seat of the frame this snapshot would publish, none when it publishes no frame.
    const nextSeat = frameSeat(machine, mapRawAgentSnapshot(snapshot, freshOccurrenceId));
    // A linked launch still waiting for its first session keeps its link only while the same
    // occupant holds the seat; any other occupant is a new launch with no predecessor.
    const leavesLinkedGap = previousRecord?.replaces !== undefined
      && previousRecord.sessionId === undefined
      && nextSeat !== undefined
      && !samePublishedSeat(previousRecord.publishedSeat, nextSeat);
    const startsLaunch = replacesSession || leavesLinkedGap || returns;
    // A record with no predecessor and a record that replaces one are the two launch boundaries
    // the feed makes visible, so those are the only two places an id is minted.
    const occurrenceId = previousRecord === undefined || startsLaunch
      ? freshOccurrenceId
      : previousRecord.occurrenceId;
    const replacedLaunch = previousRecord !== undefined && startsLaunch
      ? this.buryEndedLaunch(machine, agentId, previousRecord, snapshot, occurrenceId,
        returns || (replacesSession && !takenOver), nextSeat, { returns, switched: returns || takenOver })
      : undefined;
    // The link belongs to the launch that replaced the departed one while it holds the same seat, so
    // a later session it reaches keeps it, and a rename or another kind keeps the launch but not the link.
    const replaces = startsLaunch
      ? replacedLaunch
      : carriedLink(previousRecord, nextSeat);
    const state = classifyRawAgent(snapshot);
    // Another kind or name in the same terminal is a new occupant even when no session changed.
    const sameOccupant = previousRecord !== undefined
      && !startsLaunch
      && previousRecord.snapshot.agent === snapshot.agent
      && previousRecord.snapshot.name === snapshot.name;
    const hasWorked = (sameOccupant && previousRecord.hasWorked)
      || snapshot.agent_status === WORKED_STATUS;
    const reconnectIdle = takeReconnectIdle(machine, agentId, snapshot, incomingSessionId);
    const readOutcome = this.updateQuestionState(machine, agentId, snapshot, occurrenceId, previousRecord, reconnectIdle?.read);
    const idleRead = machine.questionPanes.get(snapshot.pane_id)?.idleRead;
    const previousReading = startsLaunch ? undefined : previousRecord ?? reconnectIdle?.record;
    const { message, screenMessage } = mapAgentStateFrame(
      snapshot, occurrenceId, readOutcome, hasWorked, replaces, mappingContext,
      previousReading, receivedAt, this.knownStartupScreen(machine, snapshot.pane_id), idleRead,
    );
    const publishesState = message !== undefined
      && !sameAgentState(previousRecord?.message, message);
    machine.agents.set(agentId, {
      snapshot,
      occurrenceId,
      generation: machine.generation,
      state,
      message,
      screenMessage,
      unconfirmedIdle: refusesUnconfirmedIdle(snapshot, idleRead),
      mappedWithSessionStatus: mappingContext.readsClaudeSessionStatus === true,
      mappedFromList,
      paneId: snapshot.pane_id,
      // Never carried forward from the previous record, so the retained session and the
      // mapped message can never disagree about which occupant this record holds.
      sessionId: incomingSessionId,
      // A replacement is a different occurrence, so it inherits nothing from the one just buried.
      announced: publishesState || (!startsLaunch && previousRecord?.announced === true),
      hasWorked,
      absenceObserved: !listedInRoster && !startsLaunch && previousRecord?.absenceObserved === true,
      replaces,
      publishedSeat: publishesState
        ? frameSeat(machine, message)
        : unchangedSeat(previousRecord, startsLaunch),
      browserMasked: message !== undefined
        && this.shownForBrowser(machine, snapshot.pane_id, snapshot, message, this.deliverySuppressesUnknown(machine, snapshot.pane_id)) !== message,
    });
    if (message !== undefined) {
      this.publishReading(machine.source.nodeId, message, screenMessage, previousReading, publishesState, false, successor);
    }
    if (
      snapshot.native_columns !== undefined
      && (previousRecord?.snapshot.native_columns !== snapshot.native_columns
        || previousRecord.snapshot.native_rows !== snapshot.native_rows)
    ) {
      this.reportDiagnostic({
        kind: "feed-width-received",
        nodeId: machine.source.nodeId,
        agentId,
        paneId: snapshot.pane_id,
        width: `${snapshot.native_columns}x${snapshot.native_rows ?? "?"}`,
        published: publishesState,
      });
    }
    this.notifyRawObservers(machine, {
      generation: machine.generation,
      record: snapshot,
      occurrenceId,
    });
  }

  /** Publishes the departure of an ended launch, naming its successor when its session changed and it may. */
  private buryEndedLaunch(
    machine: MachineState,
    agentId: string,
    previousRecord: InternalAgentRecord,
    snapshot: RawAgentSnapshot,
    successorOccurrenceId: string,
    linked: boolean,
    successorSeat: LaunchSeat | undefined,
    bySwitch: SwitchDeparture,
  ): ReplacedLaunch | undefined {
    const replacedLaunch = linked
      ? this.directReplacement(machine, previousRecord, successorSeat)
      : undefined;
    const successorSessionId = usableSessionId(snapshot);
    this.publishDeparture(
      machine,
      agentId,
      previousRecord,
      "snapshot-absent",
      replacedLaunch === undefined
        ? undefined
        : { occurrenceId: successorOccurrenceId, ...(successorSessionId === undefined ? {} : { sessionId: successorSessionId }) },
      bySwitch,
    );
    return replacedLaunch;
  }

  /**
   * The predecessor a changed session may name: only a launch the browser was told about, in the
   * same published seat (sameLaunchSeat) in this feed generation with no roster omitting it, and
   * replaced by a launch that will itself be published (CAI-2219). This observes a
   * session change; it cannot prove the process never stopped between two rosters.
   */
  private directReplacement(
    machine: MachineState,
    previousRecord: InternalAgentRecord,
    successorSeat: LaunchSeat | undefined,
  ): ReplacedLaunch | undefined {
    const previousSessionId = previousRecord.sessionId;
    if (
      previousSessionId === undefined
      || !previousRecord.announced
      || previousRecord.absenceObserved
      || previousRecord.generation !== machine.generation
      || !samePublishedSeat(previousRecord.publishedSeat, successorSeat)
    ) {
      return undefined;
    }
    return { occurrenceId: previousRecord.occurrenceId, sessionId: previousSessionId };
  }

  /**
   * Applies one snapshot to the pane's screen observation and returns the read outcome the wire's
   * input state is inferred from. A pane, launch, or waiting run that ends takes its outcome with
   * it, so a new run starts unread.
   */
  private updateQuestionState(
    machine: MachineState,
    agentId: string,
    snapshot: RawAgentSnapshot,
    occurrenceId: string,
    previousRecord: InternalAgentRecord | undefined,
    reconnectIdle: IdleRead | undefined,
  ): ScreenReadOutcome {
    const question = this.questionState;
    if (question === undefined) {
      return NOT_OBSERVED;
    }
    const paneId = snapshot.pane_id;
    const carriedIdle = reconnectIdle ?? this.movedIdleRead(machine, previousRecord, snapshot, agentId, occurrenceId);
    const retained = machine.questionPanes.get(paneId);
    if (
      retained !== undefined
      && !sameQuestionOccupant(retained, agentId, occurrenceId, previousRecord?.snapshot, snapshot)
    ) {
      // A different launch on this pane inherits nothing: its predecessor's id is never re-emitted.
      this.discardQuestionPane(machine, paneId);
    }
    const state = machine.questionPanes.get(paneId)
      ?? this.createQuestionPane(machine, agentId, snapshot, occurrenceId);
    const agentKind = agentKindForSnapshot(snapshot);
    state.agentKind = agentKind;
    const sessionlessCodex = agentKind === "codex" && usableSessionId(snapshot) === undefined;
    // A sessionless Codex may report working before its first input, so inspect its prompt without parsing dialogs.
    const readMode = sessionlessCodex ? "recognizer" : screenReadMode(snapshot.agent_status, agentKind);
    const waiting = readMode !== undefined;
    // Startup screens can exhaust discovery before the first usable session binds.
    const sessionBecameUsable = previousRecord !== undefined
      && previousRecord.sessionId === undefined
      && usableSessionId(snapshot) !== undefined;
    const previousStateChangeSeq = state.stateChangeSeq;
    const repaintedWhileWaiting = waiting && previousStateChangeSeq !== snapshot.state_change_seq;
    const statusChangedWhileWaiting = state.waiting && state.status !== snapshot.agent_status;
    if (
      state.status !== snapshot.agent_status
      || state.cycle !== machine.generation
      || repaintedWhileWaiting
      || sessionBecameUsable
    ) {
      state.statusSequence += 1;
    }
    this.updateQuestionStatus(machine, state, snapshot.agent_status, carriedIdle);
    state.cycle = machine.generation;
    state.stateChangeSeq = snapshot.state_change_seq;
    // A read-mode change or first session changes what the same screen means, so discard the prior run.
    if (state.waiting && (state.readMode !== readMode || sessionBecameUsable)) {
      this.endQuestionRun(machine, state, snapshot, agentKind);
    }
    if (!waiting) {
      return NOT_READ;
    }
    if (!state.waiting) {
      this.beginQuestionDiscovery(machine, state, readMode);
    } else if (repaintedWhileWaiting || statusChangedWhileWaiting) {
      if (sessionlessCodex) state.readOutcome = NOT_READ;
      this.issueQuestionRead(machine, state);
    }
    this.rereadAfterDiscovery(machine, state);
    // A person can dismiss a startup dialog after discovery expires without changing daemon status.
    if (sessionlessCodex && snapshot.interactive_ready === true && state.scheduleIndex === QUESTION_DISCOVERY_SCHEDULE_MS.length && state.mode !== "tracking") {
      this.beginQuestionTracking(machine, state);
    }
    return this.currentReadOutcome(state);
  }

  private movedIdleRead(machine: MachineState, previous: InternalAgentRecord | undefined, snapshot: RawAgentSnapshot, agentId: string, occurrenceId: string): IdleRead | undefined {
    if (previous === undefined || previous.paneId === snapshot.pane_id) return undefined;
    const priorPane = machine.questionPanes.get(previous.paneId);
    this.discardQuestionPane(machine, previous.paneId);
    return priorPane?.idleRead !== undefined && sameQuestionOccupant(priorPane, agentId, occurrenceId, previous.snapshot, snapshot)
      ? { kind: "unconfirmed" } : undefined;
  }

  /**
   * Gemini repaints the prompt and task strip without a status event. After discovery,
   * use feed refreshes to read again at the same bounded cadence as discovery.
   */
  private rereadAfterDiscovery(machine: MachineState, state: PaneQuestionState): void {
    const outcome = state.readOutcome.kind;
    // A running turn ends without a status change when Herdr already reported done, so it is re-read too.
    const gemini = state.agentKind === "gemini" && state.readMode === "recognizer";
    const shouldRead = outcome === "read-failed"
      || outcome === "unrecognized"
      || outcome === "turn-running"
      || outcome === "background-running"
      || (outcome === "empty-prompt" && (gemini || state.status === "blocked"));
    const elapsedSinceRead = gemini && state.lastReadAtMs !== undefined ? Date.parse(this.now()) - state.lastReadAtMs : undefined;
    if (
      shouldRead
      && (state.timer === null || (gemini && state.mode === "retrying-idle"))
      && state.mode !== "tracking"
      && !machine.questionReadsInFlight.has(state.paneId)
      && (elapsedSinceRead === undefined || elapsedSinceRead < 0 || elapsedSinceRead >= QUESTION_TRACKING_INTERVAL_MS)
    ) {
      this.issueQuestionRead(machine, state);
    }
  }

  private endQuestionRun(
    machine: MachineState,
    state: PaneQuestionState,
    snapshot: RawAgentSnapshot,
    agentKind: SupportedAgentKind | undefined,
  ): void {
    state.waiting = false;
    state.readMode = undefined;
    state.readOutcome = NOT_READ;
    if (state.idleRead !== undefined) state.idleRead = { kind: "unconfirmed" };
    this.clearIdleDeadline(state);
    const delivery = this.deliveryOf(machine, state.paneId);
    if (delivery !== undefined) delivery.awaitingRead = false;
    this.forgetDeliveryIfIdle(machine, state.paneId);
    this.cancelQuestionTimer(state);
    state.mode = "idle";
    // A non-waiting observation closes the waiting run, so the next question is a new occurrence.
    this.questionState?.observer.observePane(
      machine.source.nodeId,
      state.paneId,
      "",
      snapshot.agent_status,
      agentKind,
    );
  }

  private createQuestionPane(
    machine: MachineState,
    agentId: string,
    snapshot: RawAgentSnapshot,
    occurrenceId: string,
  ): PaneQuestionState {
    const state: PaneQuestionState = {
      agentId,
      paneId: snapshot.pane_id,
      occurrenceId,
      status: snapshot.agent_status,
      agentKind: agentKindForSnapshot(snapshot),
      waiting: false,
      readMode: undefined,
      cycle: machine.generation,
      statusSequence: 0,
      issueGeneration: 0,
      inFlightGeneration: undefined,
      readAgain: false,
      timer: null,
      mode: "idle",
      scheduleIndex: 0,
      stateChangeSeq: snapshot.state_change_seq,
      readOutcome: NOT_READ,
      knownStartupScreen: false,
      lastReadAtMs: undefined,
      idleRead: undefined,
      idleTimer: undefined,
      finishReadGeneration: undefined,
      finishReadOutcome: undefined,
    };
    machine.questionPanes.set(snapshot.pane_id, state);
    return state;
  }

  private discardQuestionPanes(machine: MachineState): void {
    for (const paneId of [...machine.questionPanes.keys()]) {
      this.discardQuestionPane(machine, paneId);
    }
  }

  private discardQuestionPane(machine: MachineState, paneId: string): void {
    const state = machine.questionPanes.get(paneId);
    if (state === undefined) {
      return;
    }
    this.cancelQuestionTimer(state);
    this.clearIdleDeadline(state);
    state.readAgain = false;
    const delivery = this.deliveryOf(machine, paneId);
    if (delivery !== undefined) delivery.awaitingRead = false;
    this.forgetDeliveryIfIdle(machine, paneId);
    machine.questionPanes.delete(paneId);
    if (state.waiting) {
      this.questionState?.observer.loseContinuity(machine.source.nodeId, paneId);
    }
  }

  private beginQuestionDiscovery(machine: MachineState, state: PaneQuestionState, readMode: ScreenReadMode): void {
    this.cancelQuestionTimer(state);
    state.waiting = true;
    state.readMode = readMode;
    state.readOutcome = NOT_READ;
    state.mode = "discovery";
    state.scheduleIndex = 0;
    this.runQuestionDiscoveryStep(machine, state);
  }

  private runQuestionDiscoveryStep(machine: MachineState, state: PaneQuestionState): void {
    const scheduleIndex = state.scheduleIndex;
    const currentOffsetMs = QUESTION_DISCOVERY_SCHEDULE_MS[scheduleIndex];
    if (currentOffsetMs === undefined) {
      return;
    }
    state.scheduleIndex = scheduleIndex + 1;
    this.issueQuestionRead(machine, state);
    const nextOffsetMs = QUESTION_DISCOVERY_SCHEDULE_MS[state.scheduleIndex];
    if (nextOffsetMs === undefined) {
      return;
    }
    this.armQuestionDiscoveryTimer(machine, state, nextOffsetMs - currentOffsetMs);
  }

  private armQuestionDiscoveryTimer(machine: MachineState, state: PaneQuestionState, delayMs: number): void {
    state.timer = setTimeout(() => {
      state.timer = null;
      this.runQuestionDiscoveryStep(machine, state);
    }, delayMs);
  }

  private beginQuestionTracking(machine: MachineState, state: PaneQuestionState): void {
    this.cancelQuestionTimer(state);
    state.mode = "tracking";
    this.armQuestionTrackingTimer(machine, state);
  }

  private armQuestionTrackingTimer(machine: MachineState, state: PaneQuestionState, delayMs = QUESTION_TRACKING_INTERVAL_MS): void {
    state.timer = setTimeout(() => {
      state.timer = null;
      // Every exit from waiting cancels this timer, so only the read's own waiting check
      // decides anything here.
      this.issueQuestionRead(machine, state);
      this.armQuestionTrackingTimer(machine, state);
    }, delayMs);
  }

  private cancelQuestionTimer(state: PaneQuestionState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  private issueQuestionRead(machine: MachineState, state: PaneQuestionState): void {
    const question = this.questionState;
    if (question === undefined || !state.waiting) {
      return;
    }
    if (machine.questionReadsInFlight.has(state.paneId)) {
      state.readAgain = true;
      return;
    }
    // A read taken while Cairn is typing can only catch the message half written.
    if ((this.deliveryOf(machine, state.paneId)?.activeIds.size ?? 0) > 0) {
      state.readAgain = true;
      return;
    }
    if (state.mode === "retrying-idle") {
      this.cancelQuestionTimer(state);
      state.mode = "idle";
    }
    if (state.agentKind === "gemini") state.lastReadAtMs = Date.parse(this.now());
    state.issueGeneration += 1;
    const tag: QuestionReadTag = {
      paneId: state.paneId,
      cycle: machine.generation,
      occurrenceId: state.occurrenceId,
      statusSequence: state.statusSequence,
      issueGeneration: state.issueGeneration,
      deliveryGeneration: this.deliveryOf(machine, state.paneId)?.generation ?? 0,
    };
    state.inFlightGeneration = tag.issueGeneration;
    machine.questionReadsInFlight.add(state.paneId);
    void question.reader
      .readPane(machine.source.nodeId, state.paneId, question.paneReadLines)
      .then(
        (paneText: string) => {
          this.completeQuestionRead(machine, tag, paneText);
        },
        () => {
          this.completeQuestionRead(machine, tag, undefined);
        },
      );
  }

  private completeQuestionRead(
    machine: MachineState,
    tag: QuestionReadTag,
    paneText: string | undefined,
  ): void {
    const question = this.questionState;
    if (question === undefined) {
      return;
    }
    machine.questionReadsInFlight.delete(tag.paneId);
    const state = machine.questionPanes.get(tag.paneId);
    if (state === undefined) {
      return;
    }
    // A pane torn down and rebuilt under this read leaves a state that never issued it, so the
    // result decides nothing; the rebuilt observation still gets its own read below.
    if (state.inFlightGeneration === tag.issueGeneration) {
      state.inFlightGeneration = undefined;
      this.applyCompletedQuestionRead(machine, state, tag, paneText);
    }
    if (state.readAgain) {
      state.readAgain = false;
      this.issueQuestionRead(machine, state);
    }
    this.forgetDeliveryIfIdle(machine, tag.paneId);
  }

  private applyCompletedQuestionRead(
    machine: MachineState,
    state: PaneQuestionState,
    tag: QuestionReadTag,
    paneText: string | undefined,
  ): void {
    // A read from before or during a delivery saw the pane mid-message and decides nothing.
    const delivery = this.deliveryOf(machine, tag.paneId);
    if (delivery !== undefined && (delivery.activeIds.size > 0 || delivery.generation !== tag.deliveryGeneration)) {
      return;
    }
    const settlesAwaiting = delivery !== undefined && delivery.activeIds.size === 0 && !state.readAgain && delivery.awaitingRead;
    if (!this.questionReadStillCurrent(machine, state, tag)) {
      // A newer snapshot superseded the read the settle waited for, so unmask now.
      if (settlesAwaiting) {
        delivery.awaitingRead = false;
        this.refreshQuestionFrame(machine, state);
      }
      return;
    }
    // Clear before applying, so the read's own refresh already shows the pane unmasked.
    if (settlesAwaiting) {
      delivery.awaitingRead = false;
    }
    const gemini = paneText !== undefined && state.agentKind === "gemini" && state.readMode === "recognizer"
      ? parseAgyScreen(paneText) : undefined;
    const outcome = paneText === undefined ? READ_FAILED : readPromptOutcome(paneText, state.agentKind, state.readMode, gemini);
    if (paneText === undefined) {
      this.handleFailedQuestionRead(machine, state);
    } else {
      this.handleReadQuestionScreen(machine, state, paneText, outcome, gemini);
    }
    this.publishGeminiRead(machine, state, tag, outcome === "unclear" ? PROMPT_UNRECOGNIZED : outcome);
  }

  private publishGeminiRead(machine: MachineState, state: PaneQuestionState, tag: QuestionReadTag, outcome: ScreenReadOutcome): void {
    if (state.agentKind !== "gemini" || tag.issueGeneration < (state.finishReadGeneration ?? 0)) return;
    const record = machine.agents.get(state.agentId);
    if (record === undefined || record.occurrenceId !== state.occurrenceId) return;
    state.finishReadOutcome = outcome.kind;
    for (const listener of this.geminiReadListeners.values()) listener(machine.source.nodeId, record.snapshot.terminal_id, state.occurrenceId, outcome.kind);
  }

  private questionReadStillCurrent(
    machine: MachineState,
    state: PaneQuestionState,
    tag: QuestionReadTag,
  ): boolean {
    return machine.generation === tag.cycle
      && state.occurrenceId === tag.occurrenceId
      && state.statusSequence === tag.statusSequence
      && state.issueGeneration === tag.issueGeneration
      && state.waiting;
  }

  private handleReadQuestionScreen(
    machine: MachineState,
    state: PaneQuestionState,
    paneText: string,
    outcome: ScreenReadOutcome | "unclear",
    gemini: AgyScreen | undefined,
  ): void {
    const question = this.questionState;
    if (question === undefined) {
      return;
    }
    // A recognizer-only read never reaches the parser, so it can never mint a question id.
    const questionId = state.readMode === "question"
      ? question.observer.observePane(
          machine.source.nodeId,
          state.paneId,
          paneText,
          state.status,
          state.agentKind,
        )
      : undefined;
    if (questionId === undefined) {
      // A proven draft keeps an earlier Idle reading without establishing it on a new pane.
      const idleDraft = outcome === PROMPT_UNRECOGNIZED && gemini !== undefined
        && (state.readOutcome === EMPTY_PROMPT || state.idleRead?.kind === "holding") && recognizeGeminiIdleDraft(gemini);
      const record = machine.agents.get(state.agentId);
      recordPromptOutcome(state, idleDraft ? EMPTY_PROMPT : outcome, Date.parse(this.now()), record?.sessionId);
      state.knownStartupScreen = this.matchesStartupScreen(state.readOutcome, record, paneText);
    } else {
      state.idleRead = undefined;
      const observation = question.observer.observation(machine.source.nodeId, state.paneId);
      state.readOutcome = {
        kind: "question", questionId,
        ...(observation?.acceptsFreeText === true ? { acceptsFreeText: true } : {}),
        ...(observation?.needsOpen === true ? { needsOpen: true } : {}),
      };
      if (state.mode !== "tracking") {
        this.beginQuestionTracking(machine, state);
      }
    }
    this.finishPromptRead(machine, state);
  }

  private handleFailedQuestionRead(machine: MachineState, state: PaneQuestionState): void {
    recordPromptOutcome(state, READ_FAILED, Date.parse(this.now()), machine.agents.get(state.agentId)?.sessionId);
    if (state.timer === null && !state.readAgain) {
      this.questionState?.observer.loseContinuity(machine.source.nodeId, state.paneId);
    }
    this.finishPromptRead(machine, state);
  }

  private finishPromptRead(machine: MachineState, state: PaneQuestionState): void {
    this.armIdleDeadline(machine, state);
    if (state.idleRead?.kind === "holding" && !state.readAgain) this.retryIdleRead(machine, state);
    this.refreshQuestionFrame(machine, state);
  }

  private updateQuestionStatus(machine: MachineState, state: PaneQuestionState, status: DaemonAgentStatus, reconnectIdle: IdleRead | undefined): void {
    state.status = status;
    const read = reconnectIdle ?? state.idleRead;
    state.idleRead = read?.kind === "holding" && (!isResting(status) || (reconnectIdle !== undefined && Date.parse(this.now()) >= read.deadline))
      ? { kind: "unconfirmed" } : read;
    if (reconnectIdle !== undefined) this.armIdleDeadline(machine, state);
  }

  private clearIdleDeadline(state: PaneQuestionState): void {
    if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
    state.idleTimer = undefined;
  }

  private armIdleDeadline(machine: MachineState, state: PaneQuestionState): void {
    this.clearIdleDeadline(state);
    if (state.idleRead?.kind !== "holding") return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = undefined;
      if (state.idleRead?.kind !== "holding") return;
      state.idleRead = { kind: "unconfirmed" };
      this.refreshQuestionFrame(machine, state);
    }, Math.max(0, state.idleRead.deadline - Date.parse(this.now())));
  }

  private retryIdleRead(machine: MachineState, state: PaneQuestionState): void {
    const delayMs = QUESTION_DISCOVERY_SCHEDULE_MS[1]!;
    if (state.mode === "tracking") {
      this.cancelQuestionTimer(state);
      this.armQuestionTrackingTimer(machine, state, delayMs);
    } else if (state.mode === "discovery" && state.timer !== null) {
      this.cancelQuestionTimer(state);
      this.armQuestionDiscoveryTimer(machine, state, delayMs);
    } else {
      state.mode = "retrying-idle";
      state.timer = setTimeout(() => {
        state.timer = null;
        this.issueQuestionRead(machine, state);
      }, delayMs);
    }
  }

  private currentReadOutcome(state: PaneQuestionState): ScreenReadOutcome {
    return state.waiting ? state.readOutcome : NOT_READ;
  }

  private matchesStartupScreen(outcome: ScreenReadOutcome, record: InternalAgentRecord | undefined, paneText: string): boolean {
    const idStatus = record?.snapshot.cairn_agent_id_status;
    return outcome.kind === "unrecognized" && record?.hasWorked === false && (idStatus === "bound" || idStatus === "unproven")
      && this.options.isKnownStartupScreen?.(paneText) === true;
  }

  private knownStartupScreen(machine: MachineState, paneId: string): boolean {
    const pane = machine.questionPanes.get(paneId);
    return pane?.waiting === true && pane.readOutcome.kind === "unrecognized" && pane.knownStartupScreen === true;
  }

  private refreshQuestionFrame(machine: MachineState, state: PaneQuestionState): void {
    const record = machine.agents.get(state.agentId);
    if (record === undefined) {
      return;
    }
    const refreshedAt = this.now();
    const mappingContext = record.mappedWithSessionStatus
      ? this.mappingContextFor(machine)
      : withoutSessionStatus(this.mappingContextFor(machine));
    const { message, screenMessage } = mapAgentStateFrame(
      record.snapshot, record.occurrenceId, this.currentReadOutcome(state), record.hasWorked,
      record.replaces, mappingContext, record, refreshedAt, this.knownStartupScreen(machine, state.paneId), state.idleRead,
    );
    if (message === undefined) {
      return;
    }
    const publishesState = !sameAgentState(record.message, message);
    const shownBefore = record.message === undefined ? undefined
      : record.browserMasked === true ? workingWhileDelivering(record.message) : record.message;
    const shownAfter = this.shownForBrowser(machine, state.paneId, record.snapshot, message, this.deliverySuppressesUnknown(machine, state.paneId));
    const browserChanged = shownBefore !== undefined && !sameAgentState(shownBefore, shownAfter);
    const unconfirmedIdle = refusesUnconfirmedIdle(record.snapshot, state.idleRead);
    if (!publishesState && !browserChanged && sameAgentState(record.screenMessage ?? record.message, screenMessage ?? message)
      && (screenMessage === undefined) === (record.screenMessage === undefined) && unconfirmedIdle === record.unconfirmedIdle) return;
    machine.agents.set(state.agentId, {
      ...record,
      message,
      screenMessage,
      unconfirmedIdle,
      announced: true,
      publishedSeat: publishesState ? frameSeat(machine, message) : record.publishedSeat,
      browserMasked: shownAfter !== message,
    });
    this.publishReading(machine.source.nodeId, message, screenMessage, record, publishesState, browserChanged);
  }

  public deliveryStarted(nodeId: string, paneId: string, requestId: string): void {
    if (this.closed) {
      return;
    }
    const machine = this.machines.get(nodeId);
    if (machine === undefined) {
      return;
    }
    let record = machine.deliveries.get(paneId);
    if (record === undefined) {
      record = { activeIds: new Set(), generation: 0, awaitingRead: false };
      machine.deliveries.set(paneId, record);
    }
    if (record.activeIds.size === 0) {
      record.generation += 1;
      record.awaitingRead = false;
    }
    record.activeIds.add(requestId);
    const state = machine.questionPanes.get(paneId);
    if (state !== undefined) {
      this.refreshQuestionFrame(machine, state);
    }
  }

  public deliverySettled(nodeId: string, paneId: string, requestId: string): void {
    if (this.closed) {
      return;
    }
    const machine = this.machines.get(nodeId);
    const record = machine?.deliveries.get(paneId);
    if (machine === undefined || record === undefined || !record.activeIds.delete(requestId)) {
      return;
    }
    if (record.activeIds.size > 0) {
      return;
    }
    record.generation += 1;
    const state = machine.questionPanes.get(paneId);
    // With no waiting pane to read, nothing is outstanding for the browser to wait on.
    const willRead = state?.waiting === true && this.questionState !== undefined && state.readMode !== undefined;
    record.awaitingRead = willRead;
    if (state !== undefined) {
      this.refreshQuestionFrame(machine, state);
    } else {
      for (const [agentId, retained] of machine.agents) {
        if (retained.paneId === paneId && retained.browserMasked === true && retained.message !== undefined) {
          machine.agents.set(agentId, { ...retained, browserMasked: false });
          this.publishReading(machine.source.nodeId, retained.message, retained.screenMessage, retained, false, true);
        }
      }
    }
    if (willRead && state !== undefined) {
      state.readAgain = false;
      this.issueQuestionRead(machine, state);
    }
    this.forgetDeliveryIfIdle(machine, paneId);
  }

  private deliveryOf(machine: MachineState, paneId: string): PaneDeliveryState | undefined {
    return machine.deliveries.get(paneId);
  }

  private forgetDeliveryIfIdle(machine: MachineState, paneId: string): void {
    const record = machine.deliveries.get(paneId);
    if (record !== undefined && record.activeIds.size === 0 && !record.awaitingRead) {
      machine.deliveries.delete(paneId);
    }
  }

  private deliverySuppressesUnknown(machine: MachineState, paneId: string): boolean {
    const record = machine.deliveries.get(paneId);
    return record !== undefined && (record.activeIds.size > 0 || record.awaitingRead);
  }

  /** Browser frames only: internal readers keep the stored unknown, so prompt watches and automation guards never act on synthetic working. Startup screens and blocked dialogs are never masked. */
  private shownForBrowser(
    machine: MachineState, paneId: string, snapshot: RawAgentSnapshot, message: AgentStateMessage, suppressUnknown: boolean,
  ): AgentStateMessage {
    return suppressUnknown && message.state === "unknown" && snapshot.agent_status !== "blocked"
      && !this.knownStartupScreen(machine, paneId)
      ? workingWhileDelivering(message)
      : message;
  }

  private notifyRawObservers(machine: MachineState, observation: RawRecordObservation): void {
    for (const [observerId] of machine.rawObservers) {
      machine.rawObservers.get(observerId)?.(observation);
    }
  }

  private removePane(machine: MachineState, paneId: string): void {
    for (const [agentId, { record }] of machine.reconnectIdle) {
      if (record.paneId === paneId) machine.reconnectIdle.delete(agentId);
    }
    // Departures cover an agent that leaves a pane that stays open; this covers the reverse,
    // a pane closing while no roster row names it.
    this.options.launchRecords?.forget(machine.source.nodeId, paneId);
    this.discardQuestionPane(machine, paneId);
    try {
      this.reservations?.paneClosed(machine.source.nodeId, paneId, this.now());
    } catch (error: unknown) {
      this.reportDiagnostic({ kind: "lane-reservation-observation-failed", nodeId: machine.source.nodeId, error });
    }
    for (const [agentId, record] of machine.agents) {
      if (record.paneId === paneId) {
        machine.agents.delete(agentId);
        // No later list walks a removed record, so a replacement would wait for this id for good.
        machine.replacement?.graceAgentIds.delete(agentId);
        machine.replacement?.missingAgentIds.delete(agentId);
        this.publishDeparture(machine, agentId, record, "pane-closed");
      }
    }
  }

  private publishDeparture(
    machine: MachineState,
    agentId: string,
    record: InternalAgentRecord,
    reason: ContractAgentGoneMessage["reason"],
    replacedBy?: ContractAgentGoneMessage["replacedBy"],
    bySwitch: SwitchDeparture = {},
  ): void {
    // A launch belongs to the occurrence that departed, so it is released here rather than waiting
    // for the pane to close: an agent can leave the roster with its pane still open, and the next
    // occupant of that pane and name would otherwise map as the spawn this one asked for.
    this.options.launchRecords?.forget(machine.source.nodeId, record.paneId);
    if (!record.announced) {
      this.reportDiagnostic({
        kind: "agent-gone-dropped-unannounced",
        nodeId: machine.source.nodeId,
        agentId,
        paneId: record.paneId,
        reason,
        agentStatus: record.snapshot.agent_status,
      });
      return;
    }
    this.publish(this.agentGoneMessage(machine, agentId, {
      paneId: record.paneId,
      sessionId: record.sessionId,
      occurrenceId: record.occurrenceId,
      agentStatus: record.snapshot.agent_status,
    }, reason, replacedBy, bySwitch.switched));
    // The gone is the confirmation a kill waits for, so the settlement follows the publish and
    // never precedes it: a member must not be settled by a departure nobody was told about.
    this.settlePendingKillDeparture(machine, agentId, record.occurrenceId, reason);
    // A switch keeps its conversation's lane until it closes, unless the pane itself closed.
    if (reason !== "pane-closed" && (bySwitch.returns === true || switchHolds(machine, record.sessionId))) return;
    this.recordLaneClose(machine.source.nodeId, agentId, record);
  }

  private recordLaneClose(nodeId: string, agentId: string, record: InternalAgentRecord): void {
    const reservations = this.reservations;
    if (reservations === undefined) return;
    try {
      const outcome = reservations.recordClose(nodeId, {
        agentId,
        paneId: record.paneId,
        occurrenceId: record.occurrenceId,
        ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
      }, this.now());
      if (!outcome.ok) {
        this.reportDiagnostic({ kind: "lane-close-record-failed", nodeId, agentId, paneId: record.paneId, error: outcome.error });
      }
    } catch (error: unknown) {
      this.reportDiagnostic({ kind: "lane-close-record-failed", nodeId, agentId, paneId: record.paneId, error });
    }
  }

  /**
   * Takes the shell rows out of the list and marks the records of the agents that are away, before
   * any departure is judged.
   */
  private takeAway(machine: MachineState, listed: Map<string, RawAgentSnapshot>, successor = this.options.successor) {
    const away = awayBy(machine.openSwitches, listed);
    const held = new Set<string>();
    for (const [terminalId, open] of away) {
      const row = listed.get(terminalId);
      // A row without a session is the shell. A stranger's first seconds look the same, so its row
      // comes once it has a conversation.
      if (row !== undefined && usableSessionId(row) === undefined) listed.delete(terminalId);
      // By conversation: the record may still sit under the terminal the pane had before.
      for (const [agentId, record] of machine.agents) {
        // The first list after a replaced connection may leave out an agent that runs, so it calls nobody away.
        if (record.sessionId !== open.session_id || listed.has(agentId) || machine.replacement?.graceAgentIds.has(agentId)) continue;
        machine.replacement?.missingAgentIds.delete(agentId);
        this.holdAway(machine, agentId, record, open, successor);
        held.add(agentId);
      }
    }
    return { away, held };
  }

  /** An away agent stays as it was listed; only the state of its switch moves on. */
  private holdAway(machine: MachineState, agentId: string, record: InternalAgentRecord, open: OpenSwitch, successor = this.options.successor): void {
    this.discardQuestionPane(machine, record.paneId);
    this.settlePendingKillDeparture(machine, agentId, record.occurrenceId, "snapshot-absent");
    const { id, permissionMode, state, reason, detail, launch, forRole, codexSpeed } = open;
    const agentSwitch = { id, permissionMode, state, ...(reason === undefined ? {} : { reason }), ...(detail === undefined ? {} : { detail }),
      ...(launch === undefined ? {} : { launch }), ...(forRole === undefined ? {} : { forRole }),
      ...(codexSpeed === undefined ? {} : { codexSpeed }) };
    const shown = (message: AgentStateMessage | undefined) => message === undefined ? undefined : { ...message, agentSwitch, away: true };
    const message = shown(record.message);
    const screenMessage = shown(record.screenMessage);
    machine.agents.set(agentId, { ...record, away: true, absenceObserved: false, message, screenMessage });
    if (message !== undefined) {
      this.publishReading(machine.source.nodeId, message, screenMessage, record, !sameAgentState(record.message, message), false, successor);
    }
  }

  private agentGoneMessage(
    machine: MachineState,
    agentId: string,
    identity: DepartureIdentity,
    reason: ContractAgentGoneMessage["reason"],
    replacedBy?: ContractAgentGoneMessage["replacedBy"],
    switched?: boolean,
  ): AttributedAgentGoneMessage {
    const sessionId = identity.sessionId;
    if (sessionId === undefined) {
      // The departure is published either way; the diagnostic carries the raw status
      // that state: starting deliberately hides from the wire (amendment A10).
      this.reportDiagnostic({
        kind: "agent-gone-without-session",
        nodeId: machine.source.nodeId,
        agentId,
        paneId: identity.paneId,
        reason,
        agentStatus: identity.agentStatus,
      });
    }
    const message = parseServerMessage({
      type: "agent.gone",
      agentId,
      sessionId: sessionId ?? null,
      paneId: identity.paneId,
      occurrenceId: identity.occurrenceId,
      reason,
      ...(replacedBy === undefined ? {} : { replacedBy }),
      ...(switched === true ? { switched } : {}),
    });
    if (message.type !== "agent.gone") {
      throw new Error("Agent gone mapping produced an unexpected server message");
    }
    return { nodeId: machine.source.nodeId, message };
  }

  private reportDiagnostic(event: FeedDiagnostic): void {
    try {
      this.options.onDiagnostic?.(event);
    } catch (diagnosticError: unknown) {
      // Diagnostic reporting is best-effort, so logger failures must not abort reconciliation.
      void diagnosticError;
    }
  }

  private fleetStatusFields(machine: MachineState, harnessFor = this.options.harnessFor): Pick<ContractAgentFeedStatusMessage, "fleetSettings" | "fleetDefaultsSource" | "harness" | "slashCommands" | "updateCommand" | "updateBuild" | "updateBlocked" | "hostUpdate" | "build" | "corpusTools"> {
    const fleetSettings = this.options.fleetSettingsFor?.(machine.source.nodeId);
    const harness = harnessFor?.(machine.source.nodeId);
    const slashCommands = this.options.slashCommandsFor?.(machine.source.nodeId);
    const update = this.options.updateFor?.(machine.source.nodeId);
    const blocked = update === undefined ? undefined : this.options.updateBlockedFor?.(machine.source.nodeId);
    const hostUpdate = this.options.hostUpdateFor?.(machine.source.nodeId);
    const build = this.options.buildFor?.(machine.source.nodeId);
    const corpusTools = this.options.corpusToolsFor?.(machine.source.nodeId);
    const fleetDefaultsSource = this.options.fleetDefaultsSourceFor?.(machine.source.nodeId);
    return {
      ...(fleetSettings === undefined ? {} : { fleetSettings: {
        ...fleetSettings, pinned: [...fleetSettings.pinned], freshness: machine.available ? fleetSettings.freshness : "stale",
      } }),
      ...(fleetDefaultsSource === undefined ? {} : { fleetDefaultsSource: { ...fleetDefaultsSource } }),
      ...(harness === undefined ? {} : { harness }),
      ...(slashCommands === undefined ? {} : { slashCommands }),
      ...(update === undefined ? {} : { updateCommand: update.command, updateBuild: update.build }),
      ...(blocked === undefined ? {} : { updateBlocked: blocked }),
      ...(hostUpdate === undefined ? {} : { hostUpdate }),
      ...(build === undefined ? {} : { build }),
      ...(corpusTools === undefined ? {} : { corpusTools }),
    };
  }

  private offerFields(nodeId: string): Pick<ContractAgentFeedStatusMessage, "actionCapabilities" | "corpusApprovalEpoch" | "terminals" | "guardedStop" | "clearLine" | "museSwitch"> {
    const actionCapabilities = this.options.actionCapabilitiesFor?.(nodeId);
    const corpusApprovalEpoch = this.options.corpusApprovalEpochFor?.(nodeId);
    return {
      ...(this.options.guardedStopFor?.(nodeId) === true ? { guardedStop: true } : {}),
      ...(this.options.clearLineFor?.(nodeId) === true ? { clearLine: true } : {}),
      ...(this.options.museSwitchFor?.(nodeId) === true ? { museSwitch: true } : {}),
      ...(corpusApprovalEpoch === undefined ? {} : { corpusApprovalEpoch }),
      // The list is read-only, so a fence change never withdraws it as it does terminal.open.
      ...(actionCapabilities?.includes("terminal.list") === true ? { terminals: true } : {}),
      ...(actionCapabilities === undefined ? {} : {
        actionCapabilities: actionCapabilities.filter(
          (action): action is NonNullable<ContractAgentFeedStatusMessage["actionCapabilities"]>[number] =>
            agentFeedStatusSchema.shape.actionCapabilities.unwrap().element.safeParse(action).success,
        ),
      }),
    };
  }

  private corpusHelperStatus(machine: MachineState): Pick<ContractAgentFeedStatusMessage, "corpusHelper"> {
    if (this.options.corpusHelperFor === undefined) return {};
    if (!machine.available) return { corpusHelper: null };
    const reading = this.options.corpusHelperFor(machine.source.nodeId);
    return reading === undefined ? {} : { corpusHelper: reading };
  }

  private modelFields(nodeId: string): Pick<ContractAgentFeedStatusMessage, "launchModels" | "geminiRouteModels" | "codexModelEfforts"> {
    const launchModels = this.options.launchModelsFor?.(nodeId);
    const geminiRouteModels = this.options.geminiRouteModelsFor?.(nodeId);
    const codexModelEfforts = this.options.codexModelEffortsFor?.(nodeId);
    return {
      ...(launchModels === undefined ? {} : { launchModels: copiedLaunchModels(launchModels) }),
      ...(geminiRouteModels === undefined ? {} : { geminiRouteModels: copiedGeminiRouteModels(geminiRouteModels) }),
      ...(codexModelEfforts === undefined ? {} : { codexModelEfforts: codexModelEfforts.map(({ model, efforts }) => ({ model, efforts: [...efforts] })) }),
    };
  }

  private statusMessage(machine: MachineState, harnessFor = this.options.harnessFor, browserDisplay = false): AttributedAgentFeedStatusMessage {
    const loss = browserDisplay ? machine.displayLoss : undefined;
    const available = displayAvailability(machine, loss);
    const agentCliPresence = this.options.agentCliPresenceFor?.(machine.source.nodeId);
    const launchRoutes = this.options.launchRoutesFor?.(machine.source.nodeId);
    const launchEnvironment = this.options.launchEnvironmentFor?.(machine.source.nodeId);
    const fleetFields = this.fleetStatusFields(machine, harnessFor);
    const machineName = this.options.machineNameFor?.(machine.source.nodeId);
    const message: ContractAgentFeedStatusMessage = available
      ? {
          type: "agent.feed.status",
          status: "feed-available",
          rosterComplete: machine.rosterComplete || loss?.kind === "holding",
          ...this.offerFields(machine.source.nodeId),
          ...(loss?.kind === "holding" ? { reason: `Reconnecting to ${machineName ?? machine.source.nodeId}.` } : {}),
          ...(this.options.sessionCommandsFor?.(machine.source.nodeId) === true ? { sessionCommands: true } : {}),
          ...(this.options.promptAttachmentsFor?.(machine.source.nodeId) === true ? { promptAttachments: true } : {}),
          ...bypassField(this.options.bypassFor?.(machine.source.nodeId)),
          ...this.modelFields(machine.source.nodeId),
          ...(agentCliPresence === undefined ? {} : { agentCliPresence: { ...agentCliPresence } }),
          ...(launchRoutes === undefined ? {} : { launchRoutes }),
          ...(launchEnvironment === undefined ? {} : { launchEnvironment }),
          ...fleetFields,
        }
      : { ...this.unavailableStatus(machine, loss), ...fleetFields };
    const corpusHost = available ? this.options.corpusHostFor?.(machine.source.nodeId, browserDisplay) : undefined;
    const os = this.options.osFor?.(machine.source.nodeId);
    const parsedMessage = parseServerMessage({ ...message, ...this.corpusHelperStatus(machine), ...(machineName === undefined ? {} : { machineName }), ...(os === undefined ? {} : { os }), ...(corpusHost === undefined ? {} : { corpusHost }) });
    if (parsedMessage.type !== "agent.feed.status") {
      throw new Error("Feed status mapping produced an unexpected server message");
    }
    return { nodeId: machine.source.nodeId, message: parsedMessage };
  }

  private unavailableStatus(machine: MachineState, loss: DisplayLoss | undefined): ContractAgentFeedStatusMessage {
    return {
      type: "agent.feed.status",
      status: "feed-unavailable",
      reason: loss?.reason ?? machine.unavailableReason,
      unavailable: loss === undefined ? machine.unavailable : "offline",
      ...(machine.versionMismatch === undefined ? {} : { versionMismatch: machine.versionMismatch }),
    };
  }

  private publishReading(
    nodeId: string, message: AgentStateMessage, screenMessage: AgentStateMessage | undefined,
    previous: InternalAgentRecord | undefined, fleetChanged: boolean, browserChanged = false,
    successor = this.options.successor,
  ): void {
    if (screenMessage !== undefined && previous?.screenMessage === undefined && message.agentKind !== undefined
      && !this.inputUnconfirmedForAgent(nodeId, message.agentId)) {
      this.reportDiagnostic({ kind: "waiting-from-herdr", nodeId, agentId: message.agentId, agentKind: message.agentKind });
    }
    const screenChanged = screenMessage === undefined && previous?.screenMessage === undefined ? fleetChanged
      : !sameAgentState(previous?.screenMessage ?? previous?.message, screenMessage ?? message);
    if (fleetChanged || screenChanged || browserChanged) {
      const frame = this.attributed(nodeId, message, successor);
      const retryChanged = this.apiErrorRetryChanged(frame);
      this.publish(frame, { fleetChanged: fleetChanged || retryChanged, screenChanged: screenChanged || retryChanged, browserChanged }, successor);
    }
  }

  private publish(message: AgentFeedMessage, changes?: { fleetChanged: boolean; screenChanged: boolean; browserChanged?: boolean },
    successor = this.options.successor): void {
    const frame = message.message;
    const retry = frame.type === "agent.state" ? frame.apiErrorRetry : undefined;
    if (frame.type === "agent.state" || frame.type === "agent.gone") {
      const retries = this.broadcastApiErrorRetries.get(message.nodeId);
      if (retry === undefined) retries?.delete(frame.occurrenceId);
      else if (retries !== undefined) retries.set(frame.occurrenceId, retry);
      else this.broadcastApiErrorRetries.set(message.nodeId, new Map([[frame.occurrenceId, retry]]));
    }
    this.broadcast(message, changes, undefined, successor);
  }

  private broadcast(message: AgentFeedMessage, changes?: { fleetChanged: boolean; screenChanged: boolean; browserChanged?: boolean },
    audience?: "browser" | "immediate", successor = this.options.successor): void {
    for (const [listenerId, { screenOnly, browserDisplay }] of this.listeners) {
      if ((audience === "browser" && !browserDisplay) || (audience === "immediate" && browserDisplay)) continue;
      const loss = browserDisplay ? this.machines.get(message.nodeId)?.displayLoss : undefined;
      if (loss !== undefined && (message.message.type === "agent.state"
        || (message.message.type === "agent.gone" && loss.kind === "holding"))) continue;
      const wanted = changes === undefined || (browserDisplay ? changes.fleetChanged || changes.browserChanged === true
        : screenOnly ? changes.screenChanged : changes.fleetChanged);
      if (wanted) {
        this.deliverToListener(listenerId, message, successor);
      }
    }
  }

  private deliverToListener(listenerId: number, incoming: AgentFeedMessage, successor = this.options.successor): void {
    const subscription = this.listeners.get(listenerId);
    if (subscription !== undefined) {
      const { listener, screenOnly, browserDisplay } = subscription;
      if (incoming.message.type !== "agent.feed.status") {
        listener(screenOnly ? this.withScreenReading(incoming, successor) : browserDisplay ? this.withBrowserReading(incoming) : incoming);
        return;
      }
      const message = this.statusForListener({ nodeId: incoming.nodeId, message: incoming.message }, browserDisplay);
      const report = message.message.slashCommands;
      const revision = report?.revision ?? null;
      let revisions = this.slashRevisions.get(listenerId);
      if (revisions === undefined) { revisions = new Map(); this.slashRevisions.set(listenerId, revisions); }
      if (revisions.has(message.nodeId) && revisions.get(message.nodeId) === revision) {
        const status = { ...message.message };
        delete status.slashCommands;
        listener({ ...message, message: status });
      } else {
        const clearing = report === undefined && typeof revisions.get(message.nodeId) === "string";
        listener(clearing ? { ...message, message: { ...message.message, slashCommands: null } } : message);
        revisions.set(message.nodeId, revision);
      }
    }
  }

  private statusForListener(message: AttributedAgentFeedStatusMessage, browserDisplay: boolean): AttributedAgentFeedStatusMessage {
    const machine = browserDisplay ? this.machines.get(message.nodeId) : undefined;
    return machine === undefined ? message : this.statusMessage(machine, this.options.harnessReadFor, true);
  }

  private withBrowserReading(message: AgentFeedMessage): AgentFeedMessage {
    if (message.message.type !== "agent.state") return message;
    const machine = this.machines.get(message.nodeId);
    const record = machine?.agents.get(message.message.agentId);
    if (machine === undefined || record === undefined || record.occurrenceId !== message.message.occurrenceId) return message;
    const shown = this.shownForBrowser(machine, record.paneId, record.snapshot, message.message, this.deliverySuppressesUnknown(machine, record.paneId));
    return shown === message.message ? message : { nodeId: message.nodeId, message: shown };
  }

  private withScreenReading(message: AgentFeedMessage, successor = this.options.successor): AgentFeedMessage {
    if (message.message.type !== "agent.state") return message;
    const current = this.machines.get(message.nodeId)?.agents.get(message.message.agentId);
    return current?.screenMessage !== undefined && current.occurrenceId === message.message.occurrenceId
      ? this.attributed(message.nodeId, refreshAgentStateSidecarNow(current.screenMessage, this.now()), successor) : message;
  }

  private armHeartbeatTimer(machine: MachineState): void {
    this.stopHeartbeatTimer(machine);
    const heartbeatIntervalMs = machine.source.heartbeatIntervalMs;
    if (!machine.available || this.closed || heartbeatIntervalMs === undefined) {
      return;
    }
    machine.heartbeatTimer = setTimeout(() => {
      machine.heartbeatTimer = null;
      if (machine.available) {
        this.handleSourceUnavailable(
          machine,
          `heartbeat silence exceeded ${this.options.heartbeatSilenceMs}ms`, undefined, undefined, "silence",
        );
      }
    }, this.options.heartbeatSilenceMs);
  }

  private stopHeartbeatTimer(machine: MachineState): void {
    if (machine.heartbeatTimer !== null) {
      clearTimeout(machine.heartbeatTimer);
      machine.heartbeatTimer = null;
    }
  }
}

function managedForegroundRows(snapshots: readonly RawAgentSnapshot[]) {
  const panes = new Map<string, number>();
  const terminals = new Map<string, number>();
  for (const snapshot of snapshots) {
    panes.set(snapshot.pane_id, (panes.get(snapshot.pane_id) ?? 0) + 1);
    terminals.set(snapshot.terminal_id, (terminals.get(snapshot.terminal_id) ?? 0) + 1);
  }
  return new Map(snapshots.flatMap(snapshot => {
    const foreground = managedStartForeground(snapshot);
    return foreground === undefined || panes.get(snapshot.pane_id) !== 1 || terminals.get(snapshot.terminal_id) !== 1 ? []
      : [[snapshot.pane_id, { ...foreground, terminalId: snapshot.terminal_id, workspaceId: snapshot.workspace_id }]] as const;
  }));
}

/** Unique agent rows by pane, with or without a session, for matching a connector's ready proof. */
function readyRows(snapshots: readonly RawAgentSnapshot[]) {
  const counts = new Map<string, number>();
  for (const { pane_id, terminal_id } of snapshots) {
    counts.set(`p:${pane_id}`, (counts.get(`p:${pane_id}`) ?? 0) + 1);
    counts.set(`t:${terminal_id}`, (counts.get(`t:${terminal_id}`) ?? 0) + 1);
  }
  return new Map(snapshots.flatMap(snapshot => {
    const { agent, state_change_seq: sequence, agent_session: session } = snapshot;
    const kind = supportedAgentKindFor(agent);
    if ((kind !== "codex" && kind !== "claude" && kind !== "gemini") || agent !== herdrAgentKindFor(kind) || sequence === undefined
      || counts.get(`p:${snapshot.pane_id}`) !== 1 || counts.get(`t:${snapshot.terminal_id}`) !== 1) return [];
    return [[snapshot.pane_id, { kind, name: snapshot.name ? snapshot.name : null, sequence,
      terminalId: snapshot.terminal_id, workspaceId: snapshot.workspace_id,
      sessionId: session?.kind === "id" && typeof session.value === "string" ? session.value : null }]] as const;
  }));
}

function listedTargets(machine: MachineState): readonly RosterTarget[] {
  return Array.from(machine.agents, ([terminalId, record]) => ({
    terminalId,
    occurrenceId: record.occurrenceId,
    sessionId: record.sessionId,
  }));
}

function takeReconnectIdle(machine: MachineState, agentId: string, snapshot: RawAgentSnapshot, sessionId: string | undefined): ReconnectIdle | undefined {
  const reconnect = machine.reconnectIdle.get(agentId);
  machine.reconnectIdle.delete(agentId);
  if (reconnect === undefined) return undefined;
  const prior = reconnect.record;
  if (!sameReconnectSession(sessionId, prior.sessionId) || !samePaneAgent(prior.snapshot, snapshot)) return undefined;
  return snapshot.pane_id === prior.paneId ? reconnect : { ...reconnect, read: { kind: "unconfirmed" } };
}

function reconnectReading(pane: PaneQuestionState, absent: boolean, deadline: number): IdleRead | undefined {
  if (absent) return pane.idleRead === undefined ? undefined : { kind: "unconfirmed" };
  if (pane.idleRead !== undefined) return pane.idleRead;
  return pane.waiting && pane.readOutcome === EMPTY_PROMPT ? { kind: "holding", read: "pending", deadline } : undefined;
}

function sameQuestionOccupant(state: PaneQuestionState, agentId: string, occurrenceId: string, previous: RawAgentSnapshot | undefined, snapshot: RawAgentSnapshot): boolean {
  return state.agentId === agentId && state.occurrenceId === occurrenceId && samePaneAgent(previous, snapshot);
}

function samePaneAgent(previous: RawAgentSnapshot | undefined, snapshot: RawAgentSnapshot): boolean {
  return previous !== undefined && (agentKindForSnapshot(previous) ?? previous.agent) === (agentKindForSnapshot(snapshot) ?? snapshot.agent);
}

/** Away for its switch is decided here only: the switch is open and no listed row in its terminal has its conversation. */
function awayBy(switches: readonly OpenSwitch[] | undefined, listed: ReadonlyMap<string, RawAgentSnapshot>): ReadonlyMap<string, OpenSwitch> {
  return new Map((switches ?? []).flatMap((open) => {
    const row = listed.get(open.terminal_id);
    return row !== undefined && usableSessionId(row) === open.session_id ? [] : [[open.terminal_id, open] as const];
  }));
}

/** Whether an open switch is saved for this conversation, wherever its pane now is. */
function switchHolds(machine: MachineState, sessionId: string | undefined): boolean {
  return machine.openSwitches?.some((open) => open.session_id === sessionId) === true;
}

/** The record of an agent that is there now; an away one would send into a shell. */
function present(machine: MachineState, agentId: string): InternalAgentRecord | undefined {
  const record = machine.agents.get(agentId);
  return record?.away === true ? undefined : record;
}

function listsConversation(listed: ReadonlyMap<string, RawAgentSnapshot>, sessionId: string | undefined): boolean {
  return sessionId !== undefined && [...listed.values()].some((row) => usableSessionId(row) === sessionId);
}

/** An away record left behind by a moved pane, or by a switch that ended, loses its row to the switch. */
function droppedBySwitch(record: InternalAgentRecord, listed: ReadonlyMap<string, RawAgentSnapshot>): SwitchDeparture {
  return record.away === true ? { switched: true, returns: listsConversation(listed, record.sessionId) } : {};
}

/** Terminals an open switch keeps a started agent's place in: only while the switch's pane is there. */
function switchPlaces(machine: MachineState): ReadonlySet<string> {
  return new Set((machine.openSwitches ?? []).filter((open) => machine.inventoryPanes.has(open.pane_id)).map((open) => open.terminal_id));
}

/** Terminals whose started agent keeps its place although the list may not show it. */
function unsettledTerminals(machine: MachineState): ReadonlySet<string> {
  return new Set([...machine.replacement?.missingAgentIds ?? [], ...switchPlaces(machine)]);
}

/** Only the first roster after a loss has a saved one to compare, so a routine list keeps the ids it carried. */
function carriedOccurrences(machine: MachineState): ReadonlyMap<string, string> {
  if (machine.lastCompletedRoster === undefined) return machine.reconnectedOccurrences;
  const byTerminal = new Map(listedTargets(machine).map((target) => [target.terminalId, target]));
  return new Map(machine.lastCompletedRoster.flatMap(({ terminalId, occurrenceId, sessionId }) => {
    const current = byTerminal.get(terminalId);
    return current === undefined || !sameReconnectSession(sessionId, current.sessionId)
      ? [] : [[occurrenceId, current.occurrenceId]] as const;
  }));
}

function sameReconnectSession(previous: string | undefined, current: string | undefined): boolean {
  return previous !== undefined && previous === current;
}

function inventoryRows(
  rows: readonly AgentStateMessage[],
  snapshots: readonly RawAgentSnapshot[],
  previous: readonly AgentStateMessage[],
): readonly AgentStateMessage[] {
  const byAgent = new Map(snapshots.map((snapshot) => [snapshot.terminal_id, snapshot]));
  const worked = new Map(previous.filter((row) => row.hasWorked === true).map((row) => [row.agentId, row]));
  return rows.map((row) => {
    if (row.state !== "starting") return row;
    const prior = worked.get(row.agentId);
    const sameOccupant = prior !== undefined && prior.sessionId === null && prior.paneId === row.paneId
      && prior.agentKind === row.agentKind && prior.name === row.name
      && prior.cairnAgentId === row.cairnAgentId;
    const hasWorked = byAgent.get(row.agentId)?.agent_status === WORKED_STATUS || sameOccupant;
    const current = { ...row };
    delete current.hasWorked;
    return withWorkedMark(current, hasWorked) ?? current;
  });
}

const FEED_METADATA_FIELDS = [
  "slash_commands", "parent_link", "parent_links_unavailable", "dispatch_roster_unavailable",
  "parent_agent_id", "parent_label", "parent_name", "parent_node",
] as const;

function copyOptionalField<TSnapshot, TField extends keyof TSnapshot>(
  target: TSnapshot, source: TSnapshot, field: TField,
): void {
  if (source[field] === undefined) delete target[field];
  else target[field] = source[field];
}

function resetInventory(
  machine: MachineState,
  sessionId: string | undefined,
): void {
  // Losing the feed does not prove that its children stopped affecting another machine's count.
  machine.retainedInventory = machine.inventoryAgents ?? machine.retainedInventory;
  machine.inventorySession = sessionId;
  machine.inventorySequence = 0;
  machine.inventoryAgents = undefined;
  machine.inventoryAt = undefined;
  machine.inventoryPanes = new Set();
  machine.inventoryActivity.clear();
}

/** Whether a new agent.state frame carries nothing a subscriber has not already been sent. */
function attributedState(
  nodeId: string,
  message: AgentStateMessage,
): AttributedAgentStateMessage {
  return { nodeId, message };
}

function mapAgentStateFrame(
  snapshot: RawAgentSnapshot,
  occurrenceId: string,
  readOutcome: ScreenReadOutcome,
  hasWorked: boolean,
  replaces: ReplacedLaunch | undefined,
  mappingContext: SnapshotMappingContext,
  previous: Pick<InternalAgentRecord, "message" | "screenMessage"> | undefined,
  observedAt: string,
  knownStartupScreen: boolean,
  idleRead?: IdleRead,
): Pick<InternalAgentRecord, "message" | "screenMessage"> {
  const candidate = withReplacedLaunch(withWorkedMark(
    mapRawAgentSnapshot(snapshot, occurrenceId, readOutcome, undefined, observedAt, mappingContext), hasWorked,
  ), replaces);
  if (candidate === undefined) return { message: undefined, screenMessage: undefined };
  const waiting = knownStartupScreen || idleRead !== undefined ? undefined : waitingFromHerdr(candidate, snapshot, mappingContext);
  const held = idleRead?.kind === "holding" && isResting(snapshot.agent_status)
    ? withReplacedLaunch(withWorkedMark(mapRawAgentSnapshot(snapshot, occurrenceId, EMPTY_PROMPT, undefined, observedAt, mappingContext), hasWorked), replaces)
    : undefined;
  const screenMessage = waiting === undefined && held === undefined ? undefined
    : dateAgentState(candidate, previous?.screenMessage ?? previous?.message, observedAt);
  return { message: dateAgentState(held ?? waiting ?? candidate, previous?.message, observedAt), screenMessage };
}

function workingWhileDelivering(message: AgentStateMessage): AgentStateMessage {
  const rest: AgentStateMessage = { ...message };
  delete rest.unknownReason;
  return { ...rest, state: "running" };
}

function dateAgentState(message: AgentStateMessage, previous: AgentStateMessage | undefined, observedAt: string): AgentStateMessage {
  return { ...message, changedAt: previous?.state === message.state ? previous.changedAt ?? observedAt : observedAt };
}

export function sameAgentState(
  previousMessage: AgentStateMessage | undefined,
  currentMessage: AgentStateMessage,
): boolean {
  return previousMessage?.agentId === currentMessage.agentId
    && previousMessage.name === currentMessage.name
    && previousMessage.agentName === currentMessage.agentName
    && previousMessage.restoredName === currentMessage.restoredName
    && previousMessage.sessionId === currentMessage.sessionId
    && previousMessage.cwd === currentMessage.cwd
    && previousMessage.githubRepo === currentMessage.githubRepo
    && previousMessage.paneId === currentMessage.paneId
    && previousMessage.parentAgentId === currentMessage.parentAgentId
    && previousMessage.parentLinksUnavailable === currentMessage.parentLinksUnavailable
    && sameParentRef(previousMessage.parentRef, currentMessage.parentRef)
    && previousMessage.parentLabel === currentMessage.parentLabel
    && previousMessage.role === currentMessage.role
    && previousMessage.startedRole === currentMessage.startedRole
    && previousMessage.agentKind === currentMessage.agentKind
    && previousMessage.harness === currentMessage.harness
    && previousMessage.model === currentMessage.model
    && previousMessage.effort === currentMessage.effort
    && previousMessage.nativeRows === currentMessage.nativeRows
    && previousMessage.nativeColumns === currentMessage.nativeColumns
    && previousMessage.launchSource === currentMessage.launchSource
    && previousMessage.modelObservation?.value === currentMessage.modelObservation?.value
    && previousMessage.codexSpeed === currentMessage.codexSpeed
    && previousMessage.modelObservation?.source === currentMessage.modelObservation?.source
    && previousMessage.effortObservation?.value === currentMessage.effortObservation?.value
    && previousMessage.effortObservation?.source === currentMessage.effortObservation?.source
    && previousMessage.questionId === currentMessage.questionId
    && previousMessage.questionAcceptsText === currentMessage.questionAcceptsText
    && previousMessage.unknownReason === currentMessage.unknownReason
    && previousMessage.questionNeedsOpen === currentMessage.questionNeedsOpen
    && previousMessage.background === currentMessage.background
    && previousMessage.activeRun?.label === currentMessage.activeRun?.label
    && previousMessage.activeRun?.startedAt === currentMessage.activeRun?.startedAt
    && previousMessage.inputReady === currentMessage.inputReady
    && previousMessage.hasWorked === currentMessage.hasWorked
    && previousMessage.cairnAgentId === currentMessage.cairnAgentId
    && previousMessage.cairnAgentIdStatus === currentMessage.cairnAgentIdStatus
    && previousMessage.permissionMode === currentMessage.permissionMode
    && previousMessage.livePermissionMode === currentMessage.livePermissionMode
    && JSON.stringify(previousMessage.lastTurn) === JSON.stringify(currentMessage.lastTurn)
    && previousMessage.geminiRoute === currentMessage.geminiRoute
    && JSON.stringify(previousMessage.agentSwitch) === JSON.stringify(currentMessage.agentSwitch)
    && previousMessage.away === currentMessage.away
    && previousMessage.paidKey === currentMessage.paidKey
    && previousMessage.paidRecord === currentMessage.paidRecord
    && ticketReading(previousMessage) === ticketReading(currentMessage)
    && JSON.stringify(previousMessage.slashCommands) === JSON.stringify(currentMessage.slashCommands)
    && previousMessage.replaces?.occurrenceId === currentMessage.replaces?.occurrenceId
    && previousMessage.replaces?.sessionId === currentMessage.replaces?.sessionId
    && previousMessage.state === currentMessage.state;
}

function stampsOf(message: AgentStateMessage, stamps: TicketStamps): Pick<AgentStateMessage, "reviewPullRequest" | "reviewQueueWaiting" | "ticketFinished"> {
  if (message.role !== "lane" || message.ticket?.status !== "known") return {};
  const reviewPullRequest = stamps.reviewPullRequests.get(message.ticket.key);
  const ticketFinished = stamps.finished.get(message.ticket.key);
  return { ...(reviewPullRequest === undefined ? {} : { reviewPullRequest }), ...(stamps.queueWaiting.has(message.ticket.key) ? { reviewQueueWaiting: true } : {}), ...(ticketFinished === undefined ? {} : { ticketFinished }) };
}

function ticketReading(message: AgentStateMessage): string | undefined {
  return message.ticket?.status === "known" ? message.ticket.key : message.ticket?.status;
}

// A tick that publishes no frame decides nothing: the next frame is compared with the last one sent.
function carriedLink(
  previousRecord: InternalAgentRecord | undefined,
  nextSeat: LaunchSeat | undefined,
): ReplacedLaunch | undefined {
  if (previousRecord === undefined || nextSeat === undefined) {
    return previousRecord?.replaces;
  }
  return samePublishedSeat(previousRecord.publishedSeat, nextSeat) ? previousRecord.replaces : undefined;
}

// The seat a frame publishes, read from the frame itself so the browser and this check see one set of values.
function frameSeat(machine: MachineState, frame: AgentStateMessage | undefined): LaunchSeat | undefined {
  return frame === undefined
    ? undefined
    : {
        machine: machine.source.nodeId,
        agentId: frame.agentId,
        paneId: frame.paneId,
        name: frame.name,
        agentKind: frame.agentKind,
      };
}

// A new launch has published nothing yet; otherwise the last frame sent still stands.
function unchangedSeat(previousRecord: InternalAgentRecord | undefined, startsLaunch: boolean): LaunchSeat | undefined {
  return startsLaunch ? undefined : previousRecord?.publishedSeat;
}

function samePublishedSeat(previous: LaunchSeat | undefined, next: LaunchSeat | undefined): boolean {
  return previous !== undefined && next !== undefined && sameLaunchSeat(previous, next);
}

function withReplacedLaunch(
  message: AgentStateMessage | undefined,
  replaces: ReplacedLaunch | undefined,
): AgentStateMessage | undefined {
  return message === undefined || replaces === undefined ? message : { ...message, replaces };
}

/**
 * A reference can change while every other field holds: a placeholder qualifies after a redeploy,
 * or an id re-resolves to a different name under the same parent_agent_id. Suppressing that
 * republish would leave the browser grouping on the reference it first saw.
 */
function sameParentRef(
  previousRef: AgentStateMessage["parentRef"],
  currentRef: AgentStateMessage["parentRef"],
): boolean {
  if (previousRef === undefined || currentRef === undefined) {
    return previousRef === currentRef;
  }
  return fleetParentRefKey(fleetParentRefFromWire(previousRef))
    === fleetParentRefKey(fleetParentRefFromWire(currentRef));
}

function refreshAgentStateSidecarNow(message: AgentStateMessage, sidecarNow: string): AgentStateMessage {
  return { ...message, sidecarNow };
}

function copiedLaunchModels(
  launchModels: LaunchModels,
): NonNullable<ContractAgentFeedStatusMessage["launchModels"]> {
  const copied: Partial<Record<SupportedAgentKind, string[]>> = {};
  for (const kind of SUPPORTED_AGENT_KINDS) {
    const models = launchModels[kind];
    if (models !== undefined) copied[kind] = [...models];
  }
  return copied;
}

function copiedGeminiRouteModels(
  routes: GeminiRouteModels,
): NonNullable<ContractAgentFeedStatusMessage["geminiRouteModels"]> {
  return {
    ...(routes.gateway === undefined ? {} : { gateway: [...routes.gateway] }),
    ...(routes["own-login"] === undefined ? {} : { "own-login": [...routes["own-login"]] }),
  };
}

function bypassField(bypass: HelloBypass | undefined): Pick<ContractAgentFeedStatusMessage, "bypass"> {
  return bypass === undefined ? {} : { bypass };
}
