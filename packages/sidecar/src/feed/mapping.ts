import {
  fleetParentRefToWire,
  fleetParentRefFromWire,
  parseServerMessage,
  supportedAgentKindFor,
  stableAgentRef,
  AGENT_REPORT_MODEL_PATTERN,
  UNRECORDED_LAUNCH_VALUE,
  type AgentParentLink,
  type AgentRole,
  type AgentStateMessage,
  type FleetParentRef,
  type SupportedAgentKind,
} from "@cairn/contract";
import type { ClaudeSessionStatusReading } from "@cairn/contract/fleet";
import type {
  InternalAgentState,
  RawAgentSnapshot,
} from "./types.ts";
import { reportedLaunch, type LaunchRecordLookup } from "./launch-records.ts";
import { NOT_READ, inferInputState, type ScreenReadOutcome } from "./input-inference.ts";

const modelPattern = new RegExp(AGENT_REPORT_MODEL_PATTERN, "u");

/**
 * What the mapper needs to qualify a legacy reference: the node the snapshot came from, and the
 * names its own node is currently handing out. A legacy id is only ever looked up here, keeping an
 * unqualified parent local.
 */
export type SnapshotMappingContext = Readonly<{
  nodeId: string;
  roleForRefs?: ((refs: readonly AgentParentLink["ref"][], terminalId: string) => AgentRole | "unreadable" | "ambiguous" | undefined) | undefined;
  nameForTerminalId: (terminalId: string) => string | undefined;
  /** What this process recorded when it spawned the agent; absent for every other launch. */
  launchRecordFor?: LaunchRecordLookup;
  /** The node's hello said it stamps Claude agents with their session file's status (CAI-2472). */
  readsClaudeSessionStatus?: boolean;
}>;

/**
 * What a resting Claude agent's session status does to its reading: background is running with a
 * shell behind the prompt, screen keeps the screen's reading, and unread replaces an idle reading
 * with unknown, because nothing proved the agent is idle.
 */
export const RESTING_CLAUDE_SESSION_READING = {
  busy: "screen",
  shell: "background",
  idle: "screen",
  waiting: "screen",
  unread: "unread",
} as const satisfies Readonly<Record<ClaudeSessionStatusReading, "screen" | "background" | "unread">>;

/** The same context with no session file applied: what this sidecar mapped before browser protocol 32. */
export function withoutSessionStatus(context: SnapshotMappingContext): SnapshotMappingContext {
  return { ...context, readsClaudeSessionStatus: false };
}

function restingClaudeSessionReading(
  snapshot: RawAgentSnapshot,
  mappingContext: SnapshotMappingContext | undefined,
): "screen" | "background" | "unread" {
  if (mappingContext?.readsClaudeSessionStatus !== true || agentKindForSnapshot(snapshot) !== "claude") {
    return "screen";
  }
  return RESTING_CLAUDE_SESSION_READING[snapshot.claude_session_status ?? "unread"];
}

const PARENT_NAME_PREFIX = "name:";

/**
 * The one place a parent reference is normalized. Every parented record leaves here carrying a
 * qualified parentRef, so the resolver, the preflight walk and the browser rollup never have to
 * decide what an unqualified name or a bare terminal id meant (CAI-1828, AMENDMENT-1).
 */
export function parentRefForSnapshot(
  snapshot: RawAgentSnapshot,
  context: SnapshotMappingContext,
): FleetParentRef | undefined {
  if (snapshot.parent_link !== undefined) return snapshot.parent_link === null ? undefined : fleetParentRefFromWire(snapshot.parent_link.ref);
  const parentNode = snapshot.parent_node;
  const parentName = snapshot.parent_name;
  if (parentNode !== undefined && parentNode !== null
    && parentName !== undefined && parentName !== null
    && parentName.trim().length > 0) {
    return { kind: "name", node: parentNode, name: parentName };
  }
  const parentAgentId = snapshot.parent_agent_id;
  if (parentAgentId === undefined || parentAgentId === null) {
    return undefined;
  }
  if (parentAgentId.startsWith(PARENT_NAME_PREFIX)) {
    const name = parentAgentId.slice(PARENT_NAME_PREFIX.length);
    if (name.trim().length === 0) {
      return undefined;
    }
    return {
      kind: "name",
      node: context.nodeId,
      name,
    };
  }
  const liveName = context.nameForTerminalId(parentAgentId);
  // An id nothing answers to stays an id: resolving it by name would bind the child to whichever
  // agent happens to be NAMED like that terminal (AMENDMENT-1a).
  // A blank display name is not a parent identity, so keep the terminal reference instead.
  return liveName === undefined || liveName.trim().length === 0
    ? { kind: "id", node: context.nodeId, id: parentAgentId }
    : { kind: "name", node: context.nodeId, name: liveName };
}

export function classifyRawAgent(snapshot: RawAgentSnapshot): InternalAgentState {
  if (snapshot.agent_status === "blocked") {
    return "blocked";
  }
  if (snapshot.agent_status === "idle" || snapshot.agent_status === "done") {
    return "waiting";
  }
  if (snapshot.agent_status === "working") {
    return "running";
  }
  // Unknown statuses remain in the internal none state.
  return "none";
}

export function agentKindForSnapshot(
  snapshot: RawAgentSnapshot,
): SupportedAgentKind | undefined {
  return supportedAgentKindFor(snapshot.agent);
}

/**
 * `readOutcome` is what the latest fenced screen read saw; absent means no read has completed, so
 * an idle agent maps to unknown screen-pending rather than to waiting (CAI-2040).
 */
export function mapRawAgentSnapshot(
  snapshot: RawAgentSnapshot,
  occurrenceId: string,
  readOutcome: ScreenReadOutcome = NOT_READ,
  changedAt?: string,
  sidecarNow?: string,
  mappingContext?: SnapshotMappingContext,
  includeUnknown = false,
): AgentStateMessage | undefined {
  if (!hasAgentShape(snapshot)) {
    return undefined;
  }
  const sessionId = usableSessionId(snapshot);
  if (sessionId !== undefined && classifyRawAgent(snapshot) === "none" && !includeUnknown) return undefined;
  const message = sessionId === undefined
    ? startingStateMessage(snapshot, occurrenceId, readOutcome, changedAt, sidecarNow, mappingContext)
    : liveStateMessage(
        snapshot,
        sessionId,
        occurrenceId,
        readOutcome,
        changedAt,
        sidecarNow,
        mappingContext,
      );
  if (message === undefined) {
    return undefined;
  }
  const parsedMessage = parseServerMessage(message);
  if (parsedMessage.type !== "agent.state") {
    throw new Error("Agent state mapping produced an unexpected server message");
  }
  return parsedMessage;
}

function parentRefFields(
  snapshot: AgentShapedSnapshot,
  mappingContext: SnapshotMappingContext | undefined,
): Pick<AgentStateMessage, "parentRef" | "parentLinksUnavailable"> {
  const unavailable = snapshot.parent_links_unavailable === true ? { parentLinksUnavailable: true } : {};
  if (mappingContext === undefined) {
    return unavailable;
  }
  const parentRef = parentRefForSnapshot(snapshot, mappingContext);
  return { ...unavailable, ...(parentRef === undefined ? {} : { parentRef: fleetParentRefToWire(parentRef) }) };
}

function agentKindField(
  snapshot: RawAgentSnapshot,
): Pick<AgentStateMessage, "agentKind"> {
  const kind = agentKindForSnapshot(snapshot);
  return kind === undefined ? {} : { agentKind: kind };
}

function launchFields(
  snapshot: RawAgentSnapshot,
  mappingContext: SnapshotMappingContext | undefined,
): Pick<AgentStateMessage, "harness" | "model" | "effort" | "launchSource" | "modelObservation" | "effortObservation" | "codexSpeed"> {
  const record = mappingContext?.launchRecordFor?.(snapshot.pane_id, snapshot.name ?? "", snapshot.terminal_id, snapshot.cairn_agent_id);
  const kind = agentKindForSnapshot(snapshot);
  const otherGeminiModel = kind === "gemini" && snapshot.agent_switch?.reason === "other-model";
  const reported = reportedLaunch(otherGeminiModel ? undefined : record, kind, snapshot.observed_launch);
  return kind === undefined ? reported : { ...reported, ...launchObservations(reported, snapshot.live_launch),
    ...(kind === "codex" && snapshot.codex_speed !== undefined ? { codexSpeed: snapshot.codex_speed } : {}) };
}

// The last answer's value where there is one, else the start value, and which of the two it is.
function launchObservations(
  start: Pick<AgentStateMessage, "model" | "effort">,
  live: RawAgentSnapshot["live_launch"],
): Pick<AgentStateMessage, "effort" | "modelObservation" | "effortObservation"> {
  const model = live?.model ?? start.model;
  const startEffort = live?.effortUnnamed === true || start.effort === UNRECORDED_LAUNCH_VALUE ? undefined : start.effort;
  const effort = live?.effort ?? startEffort;
  // A switch of model can move the effort with it.
  const switching = live?.switching === true;
  const effortSource = live?.unconfirmed === true || switching ? "unconfirmed" : live?.effort === undefined ? "at-start" : "live";
  return {
    // The start's effort is no longer what the session runs on.
    ...(live?.effortUnnamed === true ? { effort: UNRECORDED_LAUNCH_VALUE } : {}),
    // A start alias such as `opus[1m]` is not a model name the field accepts.
    ...(model === undefined || model === UNRECORDED_LAUNCH_VALUE || !modelPattern.test(model) ? {}
      : { modelObservation: { value: model, source: switching ? "unconfirmed" : live?.model === undefined ? "at-start" : "live" } }),
    ...(effort === undefined ? {} : { effortObservation: { value: effort, source: effortSource } }),
  };
}

export function roleField(
  snapshot: RawAgentSnapshot,
  sessionId: string | null,
  mappingContext: SnapshotMappingContext | undefined,
): Readonly<{ role?: AgentRole }> {
  const lookup = mappingContext?.roleForRefs;
  if (mappingContext === undefined || lookup === undefined) return snapshot.role === undefined ? {} : { role: snapshot.role };
  const sessionIdentity = { nodeId: mappingContext.nodeId, agentKind: agentKindForSnapshot(snapshot), sessionId };
  const ref = stableAgentRef({ ...sessionIdentity, ...cairnAgentIdFields(snapshot) });
  const sessionRef = ref?.kind === "cairn" ? stableAgentRef(sessionIdentity) : undefined;
  // Once the Cairn ID is bound the start's role no longer speaks, or "Use name" would bring it back.
  const startedRole = ref?.kind === "cairn" ? undefined : snapshot.started_role;
  const stored = lookup([ref, sessionRef].filter(candidate => candidate !== undefined), snapshot.terminal_id);
  if (stored === "ambiguous") return {};
  const role = stored === "unreadable" ? snapshot.role : stored ?? startedRole ?? snapshot.role;
  return role === undefined ? {} : { role };
}

function startingStateMessage(
  snapshot: AgentShapedSnapshot,
  occurrenceId: string,
  readOutcome: ScreenReadOutcome,
  changedAt: string | undefined,
  sidecarNow: string | undefined,
  mappingContext: SnapshotMappingContext | undefined,
): AgentStateMessage {
  // Every raw status reads as starting while the session is missing, because none of
  // them can be routed, prompted, or killed without one (CAI-1553, decision-43).
  return {
    type: "agent.state",
    agentId: snapshot.terminal_id,
    name: displayNameForSnapshot(snapshot),
    ...restoredNameField(snapshot),
    ...agentNameField(snapshot),
    sessionId: null,
    paneId: snapshot.pane_id,
    parentAgentId: snapshot.parent_agent_id ?? null,
    ...parentRefFields(snapshot, mappingContext),
    ...agentKindField(snapshot),
    ...launchFields(snapshot, mappingContext),
    ...roleField(snapshot, null, mappingContext),
    ...(snapshot.parent_label === undefined || snapshot.parent_label === null
      ? {}
      : { parentLabel: snapshot.parent_label }),
    questionId: null,
    occurrenceId,
    ...(changedAt === undefined ? {} : { changedAt }),
    ...(sidecarNow === undefined ? {} : { sidecarNow }),
    ...(snapshot.native_rows === undefined ? {} : { nativeRows: snapshot.native_rows }),
    ...(snapshot.native_columns === undefined ? {} : { nativeColumns: snapshot.native_columns }),
    // Herdr can report ready over Codex startup dialogs, so require an observed empty prompt.
    ...(snapshot.interactive_ready === undefined ? {} : {
      inputReady: snapshot.interactive_ready
        && (agentKindForSnapshot(snapshot) !== "codex" || readOutcome.kind === "empty-prompt"),
    }),
    ...cairnAgentIdFields(snapshot),
    ...permissionModeField(snapshot),
    ticket: laneTicket(snapshot),
    ...cwdField(snapshot),
    ...githubRepoField(snapshot),
    ...(snapshot.slash_commands === undefined ? {} : { slashCommands: [...snapshot.slash_commands] }),
    state: "starting",
  };
}

function liveStateMessage(
  snapshot: AgentShapedSnapshot,
  sessionId: string,
  occurrenceId: string,
  readOutcome: ScreenReadOutcome,
  changedAt: string | undefined,
  sidecarNow: string | undefined,
  mappingContext: SnapshotMappingContext | undefined,
): AgentStateMessage | undefined {
  const state = classifyRawAgent(snapshot);
  const identity = {
    type: "agent.state",
    agentId: snapshot.terminal_id,
    name: displayNameForSnapshot(snapshot),
    ...restoredNameField(snapshot),
    ...agentNameField(snapshot),
    sessionId,
    paneId: snapshot.pane_id,
    parentAgentId: snapshot.parent_agent_id ?? null,
    ...parentRefFields(snapshot, mappingContext),
    ...agentKindField(snapshot),
    ...launchFields(snapshot, mappingContext),
    ...roleField(snapshot, sessionId, mappingContext),
    ...(snapshot.parent_label === undefined || snapshot.parent_label === null
      ? {}
      : { parentLabel: snapshot.parent_label }),
    occurrenceId,
    ...(changedAt === undefined ? {} : { changedAt }),
    ...(sidecarNow === undefined ? {} : { sidecarNow }),
    ...(snapshot.native_rows === undefined ? {} : { nativeRows: snapshot.native_rows }),
    ...(snapshot.native_columns === undefined ? {} : { nativeColumns: snapshot.native_columns }),
    ...cairnAgentIdFields(snapshot),
    ...permissionModeField(snapshot),
    ticket: laneTicket(snapshot),
    ...cwdField(snapshot),
    ...githubRepoField(snapshot),
    ...(snapshot.slash_commands === undefined ? {} : { slashCommands: [...snapshot.slash_commands] }),
  } as const;
  if (state === "none") return { ...identity, questionId: null, state: "unknown", unknownReason: "not-observed" };
  if (state === "running") {
    return { ...identity, questionId: null, state };
  }
  const sessionReading = state === "waiting" ? restingClaudeSessionReading(snapshot, mappingContext) : "screen";
  if (sessionReading === "background") {
    return { ...identity, questionId: null, background: true, state: "running" };
  }
  const inference = inferInputState(snapshot.agent_status, agentKindForSnapshot(snapshot), readOutcome);
  if (sessionReading === "unread" && inference.state === "waiting") {
    return { ...identity, questionId: null, unknownReason: "background-unread", state: "unknown" };
  }
  if (inference.state === "question") {
    return {
      ...identity,
      questionId: inference.questionId,
      ...(inference.acceptsFreeText === true ? { questionAcceptsText: true } : {}),
      ...(inference.needsOpen === true ? { questionNeedsOpen: true } : {}),
      state: "question",
    };
  }
  if (inference.state === "unknown") {
    return { ...identity, questionId: null, unknownReason: inference.unknownReason, state: "unknown" };
  }
  return { ...identity, questionId: null, ...(inference.state === "waiting" ? activeRunField(snapshot) : {}), ...inference };
}

export function waitingFromHerdr(
  message: AgentStateMessage,
  snapshot: RawAgentSnapshot,
  context: SnapshotMappingContext,
): AgentStateMessage | undefined {
  if (message.unknownReason !== "prompt-unrecognized"
    || (snapshot.agent_status !== "idle" && snapshot.agent_status !== "done")
    || snapshot.interactive_ready !== true || message.agentKind === "gemini"
    || restingClaudeSessionReading(snapshot, context) !== "screen") {
    return undefined;
  }
  const atPrompt: AgentStateMessage = { ...message, ...activeRunField(snapshot), state: "waiting" };
  delete atPrompt.unknownReason;
  return atPrompt;
}

// Only an agent resting at its prompt can be waiting on a run; any other state is more specific.
function activeRunField(snapshot: RawAgentSnapshot): Pick<AgentStateMessage, "activeRun"> {
  const run = snapshot.active_run;
  return run === undefined ? {} : { activeRun: { label: run.label, startedAt: run.started_at } };
}

/** The connector's stamp from the last complete list, copied as is; the sidecar never infers one. */
function cairnAgentIdFields(
  snapshot: RawAgentSnapshot,
): Pick<AgentStateMessage, "cairnAgentId" | "cairnAgentIdStatus"> {
  return snapshot.cairn_agent_id_status === undefined
    ? {}
    : { cairnAgentId: snapshot.cairn_agent_id ?? null, cairnAgentIdStatus: snapshot.cairn_agent_id_status };
}

// A connector that predates the stamp, or cannot speak for the lane, sends none: that is unknown.
function laneTicket(snapshot: RawAgentSnapshot): NonNullable<AgentStateMessage["ticket"]> {
  return snapshot.lane_ticket === undefined ? { status: "unknown" } : { status: "known", key: snapshot.lane_ticket };
}

// The page resolves a relative path in the chat against it; an empty one says nothing.
function cwdField(snapshot: RawAgentSnapshot): Pick<AgentStateMessage, "cwd"> {
  return typeof snapshot.cwd === "string" && snapshot.cwd.length > 0 ? { cwd: snapshot.cwd } : {};
}

function githubRepoField(snapshot: RawAgentSnapshot): Pick<AgentStateMessage, "githubRepo"> {
  return snapshot.github_repo === undefined ? {} : { githubRepo: snapshot.github_repo };
}

function permissionModeField(snapshot: RawAgentSnapshot): Pick<AgentStateMessage, "permissionMode" | "livePermissionMode" | "lastTurn" | "agentSwitch" | "geminiRoute" | "paidKey" | "paidRecord" | "startedRole"> {
  return {
    ...(snapshot.started_role === undefined ? {} : { startedRole: snapshot.started_role }),
    ...(snapshot.gemini_route === undefined ? {} : { geminiRoute: snapshot.gemini_route }),
    ...(snapshot.paid_key === undefined ? {} : { paidKey: snapshot.paid_key }),
    ...(snapshot.paid_record === undefined ? {} : { paidRecord: snapshot.paid_record }),
    ...(snapshot.permission_mode === undefined ? {} : { permissionMode: snapshot.permission_mode }),
    ...(snapshot.live_permission_mode === undefined ? {} : { livePermissionMode: snapshot.live_permission_mode }),
    ...(snapshot.last_turn === undefined || snapshot.agent_status === "working" ? {} : { lastTurn: snapshot.last_turn }),
    ...(snapshot.agent_switch === undefined ? {} : { agentSwitch: snapshot.agent_switch }),
  };
}

type AgentShapedSnapshot = RawAgentSnapshot & { agent: string };

function hasAgentShape(
  snapshot: RawAgentSnapshot,
): snapshot is AgentShapedSnapshot {
  // Herdr's agent kind identifies the agent even after a restart clears its display name (A12).
  return snapshot.terminal_id.trim().length > 0
    && snapshot.pane_id.trim().length > 0
    && snapshot.agent !== undefined
    && snapshot.agent.trim().length > 0;
}

export function displayNameForSnapshot(snapshot: Pick<RawAgentSnapshot, "name" | "pane_id">): string {
  const name = snapshot.name;
  return name === undefined || name === null || name.trim().length === 0
    ? `unnamed agent (${snapshot.pane_id})`
    : name;
}

function restoredNameField(snapshot: AgentShapedSnapshot): Pick<AgentStateMessage, "restoredName"> {
  const { name, restored_name: restoredName } = snapshot;
  return name?.trim() || !restoredName?.trim() ? {} : { restoredName };
}

function agentNameField(snapshot: AgentShapedSnapshot): Pick<AgentStateMessage, "agentName"> {
  const agentName = snapshot.name;
  return agentName === undefined || agentName === null || agentName.trim().length === 0
    ? {}
    : { agentName };
}

export function usableSessionId(snapshot: RawAgentSnapshot): string | undefined {
  const sessionId = snapshot.agent_session?.value;
  if (sessionId === undefined || sessionId.trim().length === 0) {
    return undefined;
  }
  return sessionId;
}
