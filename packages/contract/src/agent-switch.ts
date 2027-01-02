import type { AgentEffortLevel } from "./agent-effort.ts";
import type { SupportedAgentKind } from "./agent-kinds.ts";
import type { AgentRole } from "./agent-role.ts";
import type { AgentPermissionMode } from "./fleet/launch-route.ts";
import type { ManagedRoute } from "./fleet/spawn-relay.ts";

const WAITING_HARNESSES = ["claude", "codex", "muse", "gemini"] as const satisfies readonly SupportedAgentKind[];
export type WaitingHarness = (typeof WAITING_HARNESSES)[number];

export function isWaitingHarness(kind: string): kind is WaitingHarness {
  return WAITING_HARNESSES.some(candidate => candidate === kind);
}

export function isWaitingStartName(name: string): boolean {
  return name.startsWith(WAITING_START_NAME_PREFIX) && /^[0-9a-z]{25}$/u.test(name.slice(WAITING_START_NAME_PREFIX.length));
}

const WAITING_START_NAME_PREFIX = "switch-";

export function waitingStartName(id: string): string {
  return `${WAITING_START_NAME_PREFIX}${BigInt(`0x${id.replaceAll("-", "")}`).toString(36).padStart(25, "0")}`;
}

export type HarnessSwitchSource = Readonly<{
  nodeId: string;
  paneId: string;
  terminalId: string;
  cairnAgentId: string;
  occurrenceId: string;
}>;

export type WaitingStartAnswer =
  | Readonly<{ kind: "waiting"; agent: HarnessSwitchSource; workingDirectory: string; permissionMode: AgentPermissionMode }>
  | Readonly<{ kind: "trust" | "sign-in" | "hooks-review" | "wait" | "refused"; reason: string }>;

/** A permission switch as it is saved on the agent's own machine, and what a row may show of it. */

export const AGENT_SWITCH_STEPS = ["save", "end", "start", "cancel"] as const;

/** `waiting`: the agent still runs. `stopped`: a person decides, with Start or Cancel. */
export const AGENT_SWITCH_STATES = ["waiting", "starting", "stopped", "switched", "closed"] as const;
export type AgentSwitchState = (typeof AGENT_SWITCH_STATES)[number];

export const AGENT_SWITCH_REASONS = [
  "not-stopped", "conversation-changed", "other-process", "other-mode", "mode-unread", "other-model",
  "no-home-pane", "start-unconfirmed", "start-refused", "cancelled",
] as const;
export type AgentSwitchReason = (typeof AGENT_SWITCH_REASONS)[number];

/** The `detail` of a waiting switch whose Claude still asks, in its terminal, what to do with its background work. */
export const SWITCH_ASKS_ABOUT_BACKGROUND_WORK = "Claude asks about background work";

/** `effort: null` says that the model runs without one. */
export type ModelPair = Readonly<{ model: string; effort: AgentEffortLevel | null }>;

export const SWITCH_MODEL_CHOICES = ["to", "from"] as const;
type SwitchModelChoice = (typeof SWITCH_MODEL_CHOICES)[number];
/** A model switch's pair to start with, and the one it left. `from` is absent where that could not be read. */
export type SwitchLaunch = Readonly<{ to: ModelPair; from?: ModelPair; next?: SwitchModelChoice }>;

export function chosenSwitchModel(launch: SwitchLaunch): ModelPair {
  if (launch.next !== "from") return launch.to;
  if (launch.from === undefined) throw new Error(AGENT_SWITCH_REFUSALS.previousModelUnknown);
  return launch.from;
}

export const CODEX_SPEEDS = ["default", "priority"] as const;
export type CodexSpeed = (typeof CODEX_SPEEDS)[number];

export function isCodexSpeed(value: unknown): value is CodexSpeed {
  return CODEX_SPEEDS.some(speed => speed === value);
}

/** What rows carry. `detail` holds Cairn's own words, never text from a screen or a key. */
export type AgentSwitch = Readonly<{
  id: string;
  permissionMode: AgentPermissionMode;
  state: AgentSwitchState;
  reason?: AgentSwitchReason;
  detail?: string;
  /** Present on a model switch alone. */
  launch?: SwitchLaunch;
  codexSpeed?: CodexSpeed;
  /** A restart for the role, not a change of permissions. */
  forRole?: true;
}>;

/** `cancel` of a closed switch dismisses it. */
export type AgentSwitchActionPayload =
  | Readonly<{
    step: "save";
    switchId: string;
    paneId: string;
    terminalId: string;
    sessionId: string;
    /** Exactly one switch target. With `forRole` the mode is ignored. */
    permissionMode?: AgentPermissionMode;
    launch?: Readonly<{ to: ModelPair }>;
    codexSpeed?: CodexSpeed;
    expectedRoute?: ManagedRoute;
    paidKey?: string;
    /** The role the start takes; null is none, absent leaves the machine's saved one. */
    agentRole?: AgentRole | null;
    forRole?: true;
  }>
  | Readonly<{ step: "end"; switchId: string }>
  | Readonly<{ step: "start"; switchId: string; next?: SwitchModelChoice }>
  /** `onlyOpen`: a closed switch stays, for its row to say why. Without it a cancel also dismisses. */
  | Readonly<{ step: "cancel"; switchId: string; onlyOpen?: true }>;

export type AgentSwitchActionResult = Readonly<{ switch: AgentSwitch }>;

/** The fixed words a refused switch step carries to the caller, beside its code. */
export const AGENT_SWITCH_REFUSALS = Object.freeze({
  unsupported: "This connector saves no switch",
  notBuilt: "Not built yet",
  running: "The switch is still running",
  waiting: "Still waiting for Herdr",
  notFound: "No such switch",
  unrecorded: "Could not record the cancel",
  unreadable: "Saved agents unreadable",
  open: "A switch is already open",
  twice: "Conversation saved twice",
  twoPanes: "Conversation open twice",
  changed: "Conversation changed",
  bypass: "Bypass not allowed here",
  gone: "Agent gone",
  unnamed: "Give it a name first",
  folder: "Folder unread",
  process: "Process unread",
  paneUnread: "Pane unread",
  processChanged: "Process changed",
  folderUnavailable: "Folder unavailable",
  nameTaken: "Agent name is taken",
  conversationUnavailable: "Conversation unavailable",
  conversationUnreadable: "Conversation unreadable",
  profile: "Claude profile unavailable",
  codexProfile: "Codex profile is pinned",
  routeChanged: "Sign-in route changed",
  signIn: "Sign-in unavailable",
  paidChanged: "Paid key changed",
  paidUnreadable: "Paid key unreadable",
  grokChanged: "Grok account changed",
  grokUnreadable: "Grok account unreadable",
  launchUnreadable: "Could not recognize Claude in this pane",
  github: "GitHub worktree unavailable",
  trust: "Claude workspace trust unconfirmed",
  codexTrust: "Codex workspace trust unconfirmed",
  codexHomeMismatch: "Pane and connector use different Codex folders",
  codexHomeUnread: "Codex folders could not be read",
  codexHooksUnread: "Codex hook trust unread",
  codexHooksReview: "Codex hooks need review",
  codexLaunchUnreadable: "Could not recognize Codex in this pane",
  geminiTrust: "Gemini workspace trust unconfirmed",
  museTrust: "Muse workspace trust unconfirmed",
  busy: "Agent is busy",
  question: "A question is waiting",
  geminiElsewhere: "Another Gemini agent runs here",
  draft: "Input box is not empty",
  modeUnread: "Cairn can't read this agent's permission mode",
  input: "Input box unreadable",
  outsideChild: "Shell has another child",
  tree: "Process tree unreadable",
  endUnrecorded: "Could not record the end",
  endUnconfirmed: "Could not confirm the agent ended",
  endLate: "End took too long",
  endFailed: "Could not end the agent",
  backgroundTask: "A background task is running",
  queued: "A message is queued",
  sameMode: "Already runs that permission mode",
  sameModel: "Already runs that model",
  sameSpeed: "Already runs at that speed",
  otherSpeed: "Codex started at another speed",
  speedUnread: "Codex speed unread",
  anotherModelQueued: "Another model is already queued",
  previousModelUnknown: "Previous model unknown",
  modelNotServed: "That model is not served here",
  modelsUnread: "Model list unread",
  modelNotPassed: "The start would not pass the model",
} as const);
