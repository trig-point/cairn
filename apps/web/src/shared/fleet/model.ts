import type {
  AgentFeedStatusMessage,
  AgentGoneMessage,
  AgentRole,
  AgentStateMessage,
  CorpusHelperReading,
  FleetParentRef,
  FleetJoinRequestsMessage,
  GeminiRouteModels,
  LaunchModels,
  CodexModelEfforts,
  SupportedAgentKind,
} from "@cairn/contract";

/**
 * The process reading for one agent occurrence.
 *
 * pending and starting are the two values that precede any observation: pending means a
 * spawn was acknowledged and no machine feed frame has arrived yet, starting means the
 * daemon holds a terminal with no session. live means the process is active, idle means it
 * is at its prompt, and unknown means the frame named only what the agent needs.
 */
export type AgentLiveness =
  | "pending"
  | "starting"
  | "live"
  | "idle"
  | "unknown";

/**
 * What the agent needs from the operator, which liveness cannot express.
 *
 * waiting is the resting state: the agent is asking for nothing. working is the
 * explicit running state, separate from process liveness.
 */
export type AgentAssignment = "waiting" | "working" | "blocked" | "question" | "unknown";

/**
 * Why an agent's input state is unknown (CAI-2040). The wire reasons come from the sidecar's
 * screen inference; inference-unavailable is the page's own, while it is not connected.
 */
export type InputUnknownReason =
  | NonNullable<AgentStateMessage["unknownReason"]>
  | "inference-unavailable";

/**
 * A pending check and a screen Cairn never reads are quiet because the reading is expected.
 */
export function isQuietInputUnknown(reason: InputUnknownReason | undefined): boolean {
  return reason === "screen-pending" || reason === "not-observed";
}

/** Distinguishes an unreadable input state from the quiet readings and past dismissals. */
export function needsHumanInputUnknown(
  agent: Pick<AgentRow, "assignment" | "inputUnknownReason" | "inputUnknownDismissed">,
): boolean {
  return agent.assignment === "unknown"
    && agent.inputUnknownDismissed !== true
    && !isQuietInputUnknown(agent.inputUnknownReason);
}

export type QuietSecondsUnavailableReason = "working" | "unknown";

/** The two readings a row keeps apart, carried together where a mapping yields both. */
export interface AgentReadings {
  readonly liveness: AgentLiveness;
  readonly assignment: AgentAssignment;
}

export interface QuietAgeReference {
  baseSeconds: number;
  receivedAtMs: number;
}

interface ActiveRunReading {
  readonly label: string;
  readonly elapsedSeconds: number | null;
  readonly reference?: QuietAgeReference;
}

export type FeedState = "live" | "dropped" | "unreachable";
export type MachineUnavailableState = NonNullable<AgentFeedStatusMessage["unavailable"]>;
/** Both sides of a refused connector hello, as the sidecar recorded them. */
export type MachineVersionMismatch = NonNullable<AgentFeedStatusMessage["versionMismatch"]>;

export function machineUnavailableLabel(state: MachineUnavailableState): string {
  switch (state) {
    case "never-connected":
      return "never connected";
    case "offline":
      return "offline";
    case "revoked":
      return "revoked";
    case "version-mismatch":
      return "version mismatch";
  }
}

/** True when the host reported the machine removed from the fleet registry. */
export function machineRevoked(feed: Pick<MachineFeed, "feed" | "unavailable">): boolean {
  return feed.feed === "unreachable" && feed.unavailable === "revoked";
}

export type FleetTransportState = "connecting" | "live" | "down" | "unauthenticated";
export type DisplayGrace = Readonly<{ drop: number; active: readonly number[] }>;

export interface FleetTransport {
  state: FleetTransportState;
  since: string | null;
  reason: string | null;
  noticeDelay?: "waiting" | "finished";
  displayGrace?: DisplayGrace;
  /** Set from the host's notice of an update until it answers again. */
  update?: Readonly<{ usualSeconds?: number; late: boolean }>;
}

/** A saved permission switch as the feed and the not-back list carry it. */
export type RowSwitch = NonNullable<AgentStateMessage["agentSwitch"]>;

export interface AgentRow {
  id: string;
  name: string;
  publishedName?: string;
  agentName?: string | null;
  machine: string;
  parentId: string | null;
  /**
   * The parent this row answers to, qualified by machine. Absent on an unparented row; the sidecar
   * stamps it on every parented one, so the rollup never has to read a bare id or name.
   */
  parentRef?: FleetParentRef;
  /**
   * Only a synthesized parent stub carries one: its display name holds the machine, so its own
   * name cannot serve as the reference other rows point at.
   */
  identityRef?: FleetParentRef;
  parentLabel?: string;
  role?: AgentRole;
  /** The role the running session was started with; absent is unknown. */
  startedRole?: AgentRole;
  agentKind?: SupportedAgentKind;
  slashCommands?: readonly NonNullable<AgentStateMessage["slashCommands"]>[number][];
  /**
   * What the spawn asked for. The literal "unknown" means the sidecar holds no record; absent
   * means a sidecar too old to say, and the two render the same placeholder (CAI-1879).
   */
  harness?: string;
  model?: string;
  effort?: string;
  /** Where model and effort came from; absent means a sidecar too old to say. */
  launchSource?: "requested" | "observed" | "unknown";
  /** Whether model and effort are the last answer's; absent where the host does not say. */
  modelSource?: NonNullable<AgentStateMessage["modelObservation"]>["source"];
  effortSource?: NonNullable<AgentStateMessage["effortObservation"]>["source"];
  groupingStatus?: "grouped" | "ungrouped";
  groupingReason?: string;
  // Null while the occurrence is starting: the daemon has a terminal but no session
  // to address yet, so route and kill have nothing to act on.
  sessionId: string | null;
  /** The session's working directory as the feed reports it; absent when unknown or from an older sidecar. */
  cwd?: string;
  /** The `owner/repo` verified for the current launch; absent if unverified or from an older sidecar. */
  githubRepo?: string;
  paneId: string;
  nativeRows?: number;
  nativeColumns?: number;
  /** Whether the host keeps this pane at one size; absent from an older host or an agent with no Cairn ID. */
  paneSize?: AgentStateMessage["paneSize"];
  compactPress?: AgentStateMessage["compactPress"];
  questionId: string | null;
  questionAcceptsText?: boolean;
  questionNeedsOpen?: boolean;
  // Two readings, never merged into one value: an agent can be live and asking at
  // once, and one field would have to drop whichever the mapper wrote second.
  liveness: AgentLiveness;
  assignment: AgentAssignment;
  /** Present exactly when assignment is unknown. */
  inputUnknownReason?: InputUnknownReason;
  /** A saved dismissal keeps this reading quiet in the status word. */
  inputUnknownDismissed?: true;
  changedAt?: string | null;
  apiErrorRetry?: AgentStateMessage["apiErrorRetry"];
  quietAgeReference?: QuietAgeReference;
  startingAgeReference?: QuietAgeReference;
  quietSeconds: number | null;
  startingSeconds?: number | null;
  quietSecondsUnavailableReason?: QuietSecondsUnavailableReason;
  /** A live run-and-notify run the resting agent waits on (CAI-6101). */
  activeRun?: ActiveRunReading;
  asOf: string | null;
  feed: FeedState;
  /** A row can stay visible while its machine replays the roster. */
  rosterPending?: true;
  inputReady?: boolean;
  // A sessionless row herdr has seen finish a turn: it has run, whatever its session.
  hasWorked?: boolean;
  /** The open pull request of the lane's ticket. */
  reviewPullRequest?: number;
  reviewQueueWaiting?: true;
  /** The lane is closed once its completion report reached its parent. */
  oneShot?: boolean;
  // The launch the feed named for this row scopes departure and replay rejection while
  // machine plus id remains the terminal identity. Absent on rows the live feed never
  // produced: fixture rows and the synthetic parent stub, which no launch frame can name.
  occurrenceId?: string;
  isParentStub?: boolean;
  /** Set only on the rollup's stub for a Cairn agent ID nothing answers: a parent proven gone (CAI-2036). */
  isOrphanedParent?: boolean;
  /** The launch this one directly replaced in the same pane, so an old link can still find it (CAI-2219). */
  replaces?: ReplacedLaunch;
  /** The Cairn agent ID the feed bound to this agent's session; absent until bound (CAI-2034). */
  cairnAgentId?: string;
  cairnAgentIdStatus?: AgentStateMessage["cairnAgentIdStatus"];
  /** The mode of the start. The rail label and the restart direction use the live mode, and until there is one, this. */
  permissionMode?: "bypass";
  livePermissionMode?: AgentStateMessage["livePermissionMode"];
  /** A permission switch saved on the agent's machine: open, or closed with its reason. */
  agentSwitch?: RowSwitch | undefined;
  codexSpeed?: AgentStateMessage["codexSpeed"];
  /** The agent is away for that switch: its row is kept, and nothing reaches it. */
  away?: true;
  /** A Gemini lane on the gateway, which offers no permission switch. */
  geminiRoute?: AgentStateMessage["geminiRoute"];
  /** The name of the paid key the agent bills; absent for a subscription. */
  paidKey?: string;
  paidRecord?: "unreadable" | "unmatched";
  /** Present only on working: the turn ended and a background task is still running. */
  background?: true;
}

/** A launch whose session the feed saw change directly in its pane (CAI-2219). */
interface ReplacedLaunch {
  readonly occurrenceId: string;
  readonly sessionId: string;
}

/** The launch that replaced a departed one; it has no session yet while it is still starting. */
export interface SuccessorLaunch {
  readonly occurrenceId: string;
  readonly sessionId?: string;
}

export { agentIdentityRef, realAgentName } from "@cairn/contract";

export type DepartureReason = AgentGoneMessage["reason"];

/**
 * One agent occurrence the feed reported gone, kept so the open route can name
 * the departure instead of falling back to a not-found page.
 */
export interface DepartedAgent {
  machine: string;
  sessionId: string | null;
  agentId: string;
  // The launch that departed. A terminal outlives its launches, so later frames are
  // checked against this value; the agent id alone would bury every launch after the first.
  occurrenceId: string;
  name: string;
  publishedName?: string;
  reason: DepartureReason;
  // Kept so a replacement's successor is matched on the same pane, not on the terminal alone.
  // Absent only on records built before departures carried it.
  paneId?: string;
  // The departing row's agent kind, so a successor of another kind in the same pane is not followed.
  agentKind?: SupportedAgentKind;
  replacedBy?: SuccessorLaunch;
  // Set once a completed roster for the machine arrived without listing the successor, which ends
  // the wait for it: the page then reads this launch as departed (CAI-2219).
  successorMissing?: true;
  // The board slot the departing row vacated, so a replacement occurrence on the same
  // terminal reclaims it instead of reappearing at the bottom. Absent when no row was held.
  boardIndex?: number;
  /** A permission switch took the row: a return keeps the session, and no other agent gets the slot. */
  switched?: true;
}

/** An agent row the session route can address, which a starting row cannot. */
export type SessionAgentRow = AgentRow & { sessionId: string };

export type SaveMachineName = (nodeId: string, name: string, settled?: (saved: boolean) => void) => void;

export interface MachineFeed {
  machineName?: string;
  machine: string;
  os?: AgentFeedStatusMessage["os"];
  isHost?: true;
  feed: FeedState;
  since: string | null;
  /** True once the machine reports that its full agent list has arrived. */
  rosterComplete?: boolean;
  rosterPending?: true;
  unavailable?: MachineUnavailableState;
  /** Present only with the version-mismatch state; absent there means neither side was reported. */
  versionMismatch?: MachineVersionMismatch;
  reason?: string;
  actionCapabilities?: readonly string[];
  /** True when this machine's connector and this connection's sidecar both take prompt images. */
  promptAttachments?: boolean;
  /** The offer was withdrawn with the connection and no status has answered since. */
  promptAttachmentsAwaited?: boolean;
  guardedStop?: boolean;
  /** True when the machine's connector clears a Claude input line. */
  clearLine?: boolean;
  museSwitch?: boolean;
  /** True when this machine's connector takes plain terminals. */
  terminals?: boolean;
  /** The host's command that brings this machine to the host's build; absent when it offers none. */
  updateCommand?: string;
  updateBuild?: string;
  updateBlocked?: AgentFeedStatusMessage["updateBlocked"];
  /** On the host only: a proven build it can move to. */
  hostUpdate?: import("@cairn/contract").AgentFeedStatusMessage["hostUpdate"];
  /** Whether the machine's config allows a bypass spawn; absent when its connector cannot start one. */
  bypass?: "allowed" | "not-allowed";
  /** Absent until this machine's connector reports; a kind it could not list is absent too. */
  launchModels?: LaunchModels;
  /** Gemini models per route; a route whose list could not be read is absent, never empty. */
  geminiRouteModels?: GeminiRouteModels;
  codexModelEfforts?: CodexModelEfforts;
  agentCliPresence?: NonNullable<AgentFeedStatusMessage["agentCliPresence"]>;
  /** Each CLI's route as the machine reported it; absent if the machine has not reported one (CAI-2049). */
  launchRoutes?: MachineLaunchRoutes;
  /** Whether a fresh pane on the machine has ANTHROPIC_API_KEY set, as of the connector's last probe. */
  launchEnvironment?: MachineLaunchEnvironment;
  corpusHelper?: CorpusHelperReading;
  corpusHost?: NonNullable<AgentFeedStatusMessage["corpusHost"]>;
  fleetSettings?: NonNullable<AgentFeedStatusMessage["fleetSettings"]>;
  fleetDefaultsSource?: NonNullable<AgentFeedStatusMessage["fleetDefaultsSource"]>;
  /** The machine's harness versions judged against the host's; absent from a sidecar that predates them. */
  harness?: NonNullable<AgentFeedStatusMessage["harness"]>;
  slashCommands?: NonNullable<AgentFeedStatusMessage["slashCommands"]>;
}

type MachineLaunchRoutes = NonNullable<AgentFeedStatusMessage["launchRoutes"]>;
export type MachineLaunchEnvironment = NonNullable<AgentFeedStatusMessage["launchEnvironment"]>;

export interface FleetSnapshot {
  agents: AgentRow[];
  feeds: MachineFeed[];
  departures: DepartedAgent[];
  transport: FleetTransport;
  display?: FleetPicture;
  localSignInRevision?: number;
  joinRequests?: FleetJoinRequestsState;
  joinAnswers?: { sending: string[]; notices: { joinRequestId: string; text: string }[] };
}

export interface FleetPicture {
  readonly kind: "display";
  readonly agents: readonly AgentRow[];
  readonly feeds: readonly MachineFeed[];
  readonly heldMachines: readonly string[];
}

export interface FleetJoinRequestsState {
  state: "disconnected" | "unsupported" | "loading" | "ready";
  requests: FleetJoinRequestsMessage["requests"];
}

export interface NeedsYouItem {
  id: string;
  machine: string;
  sessionId: string;
  agentName: string;
  kind: "question" | "blocked" | "unknown";
  /** Present on an unknown item: the reason the screen did not settle the input state. */
  inputUnknownReason?: InputUnknownReason;
  /** When the row's reading last changed, so a dismissal names this exact reading. */
  changedAt?: string | null;
  ageSeconds: number | null;
  stale: boolean;
  asOf: string | null;
}
