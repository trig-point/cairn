import {
  fleetParentRefFromWire,
  JOIN_REQUESTS_CAPABILITY,
  type AgentFeedStatusMessage,
  type AgentGoneMessage,
  type AgentStateMessage,
  type AgentSpawnedMessage,
  type LaunchModels,
  type FleetJoinRequestsMessage,
} from "@cairn/contract";

import {
  realAgentName,
  type AgentReadings,
  type AgentRow,
  type DepartedAgent,
  type FeedState,
  type FleetSnapshot,
  type FleetJoinRequestsState,
  type MachineFeed,
  type MachineVersionMismatch,
  type QuietAgeReference,
  type SuccessorLaunch,
} from "./model.ts";
import { retainUnreachableAgents } from "./pendingRows.ts";

export type FleetFeedMessage =
  | AgentFeedStatusMessage
  | AgentGoneMessage
  | AgentStateMessage;

/** The occurrence values the browser mints itself, before any feed frame names a state. */
export type FleetLocalOrigin = "pending" | "starting";

export const FLEET_WIRE_MAPPING = {
  agentState: {
    // Sidecar waiting means the live process is at its prompt and asking for nothing.
    waiting: { liveness: "idle", assignment: "waiting" },
    // The wire enum carries one value per frame, so a blocked or question frame has said
    // nothing about the process. unknown records that silence; live or idle here
    // would be a guess the feed does not support. running carries the working assignment
    // separately from liveness so surfaces can omit idle age without losing state.
    blocked: { liveness: "unknown", assignment: "blocked" },
    question: { liveness: "unknown", assignment: "question" },
    running: { liveness: "live", assignment: "working" },
    starting: { liveness: "starting", assignment: "waiting" },
    // The wire carries no daemon status, so an unknown input state says nothing about the process
    // either; its reason rides beside it as inputUnknownReason (CAI-2040).
    unknown: { liveness: "unknown", assignment: "unknown" },
  },
  localOrigin: {
    pending: { liveness: "pending", assignment: "waiting" },
    // A locally minted starting row reads the same as the wire's, so the two seams cannot
    // drift into different pairs for the same occurrence.
    starting: { liveness: "starting", assignment: "waiting" },
  },
  feedStatus: {
    "feed-available": "live",
    "feed-unavailable": "unreachable",
  },
  machine: "nodeId",
} as const satisfies {
  agentState: Readonly<Record<AgentStateMessage["state"], AgentReadings>>;
  localOrigin: Readonly<Record<FleetLocalOrigin, AgentReadings>>;
  feedStatus: Readonly<Record<AgentFeedStatusMessage["status"], FeedState>>;
  machine: "nodeId";
};

/** The sidecar has already qualified the reference, so the browser only decodes it. */
function parentRefField(
  wireRef: AgentStateMessage["parentRef"],
): Pick<AgentRow, "parentRef"> {
  return wireRef === undefined ? {} : { parentRef: fleetParentRefFromWire(wireRef) };
}

function namesFromMessage(message: AgentStateMessage): Pick<AgentRow, "name" | "agentName" | "publishedName"> {
  const { name, agentName, paneId, restoredName } = message;
  return {
    name: restoredName ?? name,
    ...(restoredName === undefined ? {} : { publishedName: name }),
    agentName: realAgentName(agentName === undefined ? { name, paneId } : { agentName, name, paneId }) ?? null,
  };
}

/**
 * The states whose changedAt is an age worth showing: waiting is idle time, blocked or question
 * tracks how long the row has waited on the operator, and unknown is a resting agent whose screen
 * Cairn cannot read. running has no such age (CAI-1894).
 */
const statesWithAnAge: readonly AgentStateMessage["state"][] = ["waiting", "blocked", "question", "unknown"];

function inputReadyField(inputReady: boolean | null | undefined): Pick<AgentRow, "inputReady"> {
  return inputReady == null ? {} : { inputReady };
}

function inputUnknownReasonField(
  unknownReason: AgentStateMessage["unknownReason"],
): Pick<AgentRow, "inputUnknownReason"> {
  return unknownReason === undefined ? {} : { inputUnknownReason: unknownReason };
}

function oneShotField(oneShot: boolean | undefined): Pick<AgentRow, "oneShot"> {
  return oneShot === true ? { oneShot } : {};
}

function reviewPullRequestField(reviewPullRequest: number | undefined, reviewQueueWaiting: true | undefined): Pick<AgentRow, "reviewPullRequest" | "reviewQueueWaiting"> {
  return { ...(reviewPullRequest === undefined ? {} : { reviewPullRequest }), ...(reviewQueueWaiting === true ? { reviewQueueWaiting } : {}) };
}

function hasWorkedField(hasWorked: boolean | undefined): Pick<AgentRow, "hasWorked"> {
  return hasWorked === true ? { hasWorked } : {};
}

function cairnAgentIdField(cairnAgentId: AgentStateMessage["cairnAgentId"]): Pick<AgentRow, "cairnAgentId"> {
  return cairnAgentId == null ? {} : { cairnAgentId };
}

function cairnAgentIdStatusField(cairnAgentIdStatus: AgentStateMessage["cairnAgentIdStatus"]): Pick<AgentRow, "cairnAgentIdStatus"> {
  return cairnAgentIdStatus === undefined ? {} : { cairnAgentIdStatus };
}

function agentSwitchField(agentSwitch: AgentStateMessage["agentSwitch"], away: boolean | undefined): Pick<AgentRow, "agentSwitch" | "away"> {
  return agentSwitch === undefined ? {} : { agentSwitch, ...(away === true ? { away } : {}) };
}

function bypassMarkField(permissionMode: AgentStateMessage["permissionMode"]): Pick<AgentRow, "permissionMode"> {
  return permissionMode === "bypass" ? { permissionMode } : {};
}

function backgroundField(background: AgentStateMessage["background"]): Pick<AgentRow, "background"> {
  return background === true ? { background } : {};
}

function livePermissionModeField(
  livePermissionMode: AgentStateMessage["livePermissionMode"],
): Pick<AgentRow, "livePermissionMode"> {
  return livePermissionMode === undefined ? {} : { livePermissionMode };
}

function launchValueFields({ model, effort, modelObservation, effortObservation, codexSpeed }: AgentStateMessage): Pick<AgentRow, "model" | "effort" | "modelSource" | "effortSource" | "codexSpeed"> {
  const shownModel = modelObservation?.value ?? model;
  const shownEffort = effortObservation?.value ?? effort;
  return {
    ...(shownModel === undefined ? {} : { model: shownModel }),
    ...(shownEffort === undefined ? {} : { effort: shownEffort }),
    ...(modelObservation === undefined ? {} : { modelSource: modelObservation.source }),
    ...(effortObservation === undefined ? {} : { effortSource: effortObservation.source }),
    ...(codexSpeed === undefined ? {} : { codexSpeed }),
  };
}

function geminiRouteField(geminiRoute: AgentStateMessage["geminiRoute"]): Pick<AgentRow, "geminiRoute"> {
  return geminiRoute === undefined ? {} : { geminiRoute };
}

function paidFields({ paidKey, paidRecord }: AgentStateMessage): Pick<AgentRow, "paidKey" | "paidRecord"> {
  return { ...(paidKey === undefined ? {} : { paidKey }), ...(paidRecord === undefined ? {} : { paidRecord }) };
}

function questionFields(
  message: Pick<AgentStateMessage, "questionAcceptsText" | "questionNeedsOpen">,
): Pick<AgentRow, "questionAcceptsText" | "questionNeedsOpen"> {
  return {
    ...(message.questionAcceptsText === true ? { questionAcceptsText: true } : {}),
    ...(message.questionNeedsOpen === true ? { questionNeedsOpen: true } : {}),
  };
}

function projectSlashCommandsField(commands: AgentStateMessage["slashCommands"]): Pick<AgentRow, "slashCommands"> {
  return commands === undefined ? {} : { slashCommands: commands };
}

function apiErrorRetryField(apiErrorRetry: AgentStateMessage["apiErrorRetry"]): Pick<AgentRow, "apiErrorRetry"> {
  return apiErrorRetry === undefined ? {} : { apiErrorRetry };
}

function compactPressField(compactPress: AgentStateMessage["compactPress"]): Pick<AgentRow, "compactPress"> {
  return compactPress === undefined ? {} : { compactPress };
}

export function mapAgentStateMessage(
  message: AgentStateMessage,
  feed: FeedState,
  receivedAtMs?: number,
): AgentRow {
  const machine = requireMachineId(message.nodeId);
  const carriesAnAge = statesWithAnAge.includes(message.state);
  const quietAgeReference = !carriesAnAge || receivedAtMs === undefined
    ? undefined
    : ageReferenceFor(message, receivedAtMs);
  const startingAgeReference = message.state !== "starting" || receivedAtMs === undefined
    ? undefined
    : ageReferenceFor(message, receivedAtMs);
  const quietSecondsUnavailableReason = message.state === "running"
    ? "working"
    : quietAgeReference === undefined && carriesAnAge
      ? "unknown"
      : undefined;
  return {
    id: message.agentId,
    ...namesFromMessage(message),
    machine,
    parentId: message.parentAgentId,
    ...parentRefField(message.parentRef),
    ...(message.role === undefined ? {} : { role: message.role }),
    ...(message.startedRole === undefined ? {} : { startedRole: message.startedRole }),
    ...(message.agentKind === undefined ? {} : { agentKind: message.agentKind }),
    ...(message.harness === undefined ? {} : { harness: message.harness }),
    ...launchValueFields(message),
    ...(message.launchSource === undefined ? {} : { launchSource: message.launchSource }),
    ...(message.parentLabel === undefined ? {} : { parentLabel: message.parentLabel }),
    sessionId: message.sessionId,
    ...cwdField(message.cwd),
    ...githubRepoField(message.githubRepo),
    ...projectSlashCommandsField(message.slashCommands),
    paneId: message.paneId,
    ...(message.nativeRows === undefined ? {} : { nativeRows: message.nativeRows }),
    ...(message.nativeColumns === undefined ? {} : { nativeColumns: message.nativeColumns }),
    ...(message.paneSize === undefined ? {} : { paneSize: message.paneSize }),
    ...compactPressField(message.compactPress),
    ...inputReadyField(message.inputReady),
    ...hasWorkedField(message.hasWorked),
    ...reviewPullRequestField(message.reviewPullRequest, message.reviewQueueWaiting),
    ...oneShotField(message.oneShot),
    questionId: message.questionId,
    ...questionFields(message),
    ...FLEET_WIRE_MAPPING.agentState[message.state],
    ...inputUnknownReasonField(message.unknownReason),
    ...(message.changedAt === undefined ? {} : { changedAt: message.changedAt }),
    ...apiErrorRetryField(message.apiErrorRetry),
    ...(quietAgeReference === undefined ? {} : { quietAgeReference }),
    ...(startingAgeReference === undefined ? {} : { startingAgeReference }),
    quietSeconds: quietAgeReference?.baseSeconds ?? null,
    ...(startingAgeReference === undefined ? {} : { startingSeconds: startingAgeReference.baseSeconds }),
    ...(quietSecondsUnavailableReason === undefined ? {} : { quietSecondsUnavailableReason }),
    asOf: null,
    feed,
    occurrenceId: message.occurrenceId,
    ...replacesField(message.replaces),
    ...cairnAgentIdField(message.cairnAgentId),
    ...cairnAgentIdStatusField(message.cairnAgentIdStatus),
    ...bypassMarkField(message.permissionMode),
    ...livePermissionModeField(message.livePermissionMode),
    ...agentSwitchField(message.agentSwitch, message.away),
    ...geminiRouteField(message.geminiRoute),
    ...paidFields(message),
    ...backgroundField(message.background),
    ...activeRunField(message, receivedAtMs),
  };
}

function cwdField(cwd: AgentStateMessage["cwd"]): Pick<AgentRow, "cwd"> {
  return cwd === undefined ? {} : { cwd };
}

function githubRepoField(githubRepo: AgentStateMessage["githubRepo"]): Pick<AgentRow, "githubRepo"> {
  return githubRepo === undefined ? {} : { githubRepo };
}

function replacesField(replaces: AgentStateMessage["replaces"]): Pick<AgentRow, "replaces"> {
  return replaces === undefined
    ? {}
    : { replaces: { occurrenceId: replaces.occurrenceId, sessionId: replaces.sessionId } };
}

export function joinRequestsForConnection(version: number | undefined, capabilities: readonly string[]): FleetJoinRequestsState {
  const state = version === undefined
    ? "disconnected"
    : capabilities.includes(JOIN_REQUESTS_CAPABILITY)
      ? "loading"
      : "unsupported";
  return { state, requests: [] };
}

export function reduceJoinRequests(state: FleetJoinRequestsState, message: FleetJoinRequestsMessage): FleetJoinRequestsState {
  if (state.state !== "loading" && state.state !== "ready") return state;
  return { state: "ready", requests: message.requests.map((request) => ({ ...request })) };
}

export function reduceFleetMessage(
  snapshot: FleetSnapshot,
  message: FleetFeedMessage,
  observedAt: string,
  receivedAtMs?: number,
): FleetSnapshot {
  if (message.type === "agent.state") {
    return reduceAgentState(snapshot, message, receivedAtMs);
  }

  if (message.type === "agent.gone") {
    return reduceAgentGone(snapshot, message);
  }

  return reduceFeedStatus(snapshot, message, observedAt);
}

function reduceAgentState(
  snapshot: FleetSnapshot,
  message: AgentStateMessage,
  receivedAtMs?: number,
): FleetSnapshot {
  const machine = requireMachineId(message.nodeId);
  const currentFeed = snapshot.feeds.find(
    (machineFeed) => machineFeed.machine === machine,
  );
  // The launch named in this frame was buried, so it is a delayed or replayed frame from
  // an occurrence the feed already reported gone, regardless of what runs on that terminal now.
  if (hasDepartedLaunch(snapshot, machine, message.occurrenceId)) {
    return carryForward(snapshot);
  }
  if (currentFeed?.feed === "unreachable") {
    return carryForward(snapshot);
  }

  const existingAgentIndex = snapshot.agents.findIndex(
    (agent) => agent.machine === machine && agent.id === message.agentId,
  );
  const existingAgent = existingAgentIndex === -1
    ? undefined
    : snapshot.agents[existingAgentIndex];
  // The hand-over runs one way within a launch: a starting frame for a launch a seated
  // row already claimed a session for is that session's stale predecessor. A frame naming
  // a different launch replaces the row instead of being dropped.
  if (
    message.sessionId === null
    && existingAgent?.sessionId != null
    && existingAgent.occurrenceId === message.occurrenceId
  ) {
    return carryForward(snapshot);
  }

  const mappedAgentFromState = mapAgentStateMessage(
    message,
    currentFeed?.feed ?? "live",
    receivedAtMs,
  );
  const mappedAgent = keepsSpawnReadiness(existingAgent, message)
    ? { ...mappedAgentFromState, inputReady: true }
    : mappedAgentFromState;
  const agents = existingAgentIndex === -1
    ? insertAtReclaimedSlot(snapshot, machine, message.agentId, mappedAgent)
    : snapshot.agents.map((agent, agentIndex) => (
        agentIndex === existingAgentIndex ? mappedAgent : agent
      ));
  const feeds = currentFeed === undefined
    ? [
        ...snapshot.feeds,
        { machine, feed: "live" as const, since: null },
      ]
    : [...snapshot.feeds];

  return {
    agents,
    feeds,
    departures: [...snapshot.departures],
    transport: snapshot.transport,
  };
}

function insertAtReclaimedSlot(
  snapshot: FleetSnapshot,
  machine: string,
  agentId: string,
  agent: AgentRow,
): AgentRow[] {
  const agents = [...snapshot.agents];
  const vacatedSlot = lastVacatedSlot(snapshot, machine, agentId, agent);
  if (vacatedSlot === undefined || vacatedSlot > agents.length) {
    agents.push(agent);
    return agents;
  }
  agents.splice(vacatedSlot, 0, agent);
  return agents;
}

function lastVacatedSlot(
  snapshot: FleetSnapshot,
  machine: string,
  agentId: string,
  agent: AgentRow,
): number | undefined {
  const slottedDepartures = snapshot.departures.filter(
    (departure) => departure.machine === machine
      && departure.agentId === agentId
      && departure.boardIndex !== undefined
      && (departure.switched !== true || isSuccessor(departure, agent)),
  );
  return slottedDepartures[slottedDepartures.length - 1]?.boardIndex;
}

function reduceAgentGone(
  snapshot: FleetSnapshot,
  message: AgentGoneMessage,
): FleetSnapshot {
  const machine = requireMachineId(message.nodeId);
  if (hasDepartedLaunch(snapshot, machine, message.occurrenceId)) {
    return carryForward(snapshot);
  }
  // The departure targets the launch that left rather than whatever the terminal runs now.
  // A gone carrying a session proves its launch reached one, burying that launch's row
  // regardless of the session the row shows; a null session names only a starting row.
  const departingAgentIndex = snapshot.agents.findIndex(
    (agent) => agent.machine === machine
      && agent.id === message.agentId
      && agent.occurrenceId === message.occurrenceId
      && (message.sessionId !== null || agent.sessionId === null),
  );
  // A departure for a launch this browser never rendered is still recorded, so the open
  // route reads departed; a null session names a launch no route could address.
  if (departingAgentIndex === -1 && message.sessionId === null) {
    return carryForward(snapshot);
  }

  return buryAgent(snapshot, machine, message, departingAgentIndex);
}

function buryAgent(
  snapshot: FleetSnapshot,
  machine: string,
  message: AgentGoneMessage,
  departingAgentIndex: number,
): FleetSnapshot {
  const departingAgent = departingAgentIndex === -1
    ? undefined
    : snapshot.agents[departingAgentIndex];
  const departure: DepartedAgent = {
    machine,
    sessionId: message.sessionId,
    agentId: message.agentId,
    occurrenceId: message.occurrenceId,
    name: departingAgent?.name ?? message.agentId,
    ...(departingAgent?.publishedName === undefined ? {} : { publishedName: departingAgent.publishedName }),
    reason: message.reason,
    paneId: message.paneId,
    ...(departingAgent?.agentKind === undefined ? {} : { agentKind: departingAgent.agentKind }),
    ...(message.replacedBy === undefined ? {} : { replacedBy: successorOf(message.replacedBy) }),
    ...switchedField(message.switched),
    ...(departingAgentIndex === -1 ? {} : { boardIndex: departingAgentIndex }),
  };
  const remainingAgents = snapshot.agents.filter(
    (_agent, agentIndex) => agentIndex !== departingAgentIndex,
  );
  const currentFeed = snapshot.feeds.find(
    (machineFeed) => machineFeed.machine === machine,
  );
  // A pending row can hold a parent stub open on an unreachable machine, so the
  // stub set is re-derived once the row it was standing in for is gone.
  const agents = currentFeed?.feed === "unreachable"
    ? retainUnreachableAgents(remainingAgents, currentFeed)
    : remainingAgents;

  return {
    agents,
    feeds: [...snapshot.feeds],
    departures: [...snapshot.departures, departure],
    transport: snapshot.transport,
  };
}

/** A switched row's slot is nobody else's: only the launch it names, or its own conversation, takes it. */
function isSuccessor({ replacedBy, sessionId }: DepartedAgent, agent: AgentRow): boolean {
  return replacedBy !== undefined && (agent.occurrenceId === replacedBy.occurrenceId || agent.sessionId === sessionId);
}

function switchedField(switched: boolean | undefined): Pick<DepartedAgent, "switched"> {
  return switched === true ? { switched } : {};
}

function successorOf(replacedBy: NonNullable<AgentGoneMessage["replacedBy"]>): SuccessorLaunch {
  return replacedBy.sessionId === undefined
    ? { occurrenceId: replacedBy.occurrenceId }
    : { occurrenceId: replacedBy.occurrenceId, sessionId: replacedBy.sessionId };
}

/**
 * Whether the feed already buried this launch on this machine.
 *
 * Equal ids prove a single launch, the only direction the producer guarantees: a feed reset
 * re-mints ids for occupants that never stopped, so mismatched ids prove nothing.
 */
export function hasDepartedLaunch(
  snapshot: FleetSnapshot,
  machine: string,
  occurrenceId: string,
): boolean {
  return snapshot.departures.some(
    (departure) => departure.machine === machine && departure.occurrenceId === occurrenceId,
  );
}

// A sidecar that predates the feed's own reading omits it; only then does the spawn
// acknowledgement's reading carry over to the same launch.
function keepsSpawnReadiness(
  existingAgent: AgentRow | undefined,
  message: AgentStateMessage,
): boolean {
  return existingAgent?.occurrenceId === message.occurrenceId
    && message.sessionId === null
    && message.inputReady == null
    && existingAgent.inputReady === true;
}

function carryForward(snapshot: FleetSnapshot): FleetSnapshot {
  return {
    agents: [...snapshot.agents],
    feeds: [...snapshot.feeds],
    departures: [...snapshot.departures],
    transport: snapshot.transport,
  };
}

export function pendingAgentFromSpawn(
  message: AgentSpawnedMessage,
  feed: FeedState,
): AgentRow {
  return {
    id: message.agentId,
    name: message.name,
    agentName: message.name,
    machine: message.nodeId,
    parentId: message.parentAgentId,
    ...parentRefField(message.parentRef),
    ...(message.role === undefined ? {} : { role: message.role }),
    ...(message.agentKind === undefined ? {} : { agentKind: message.agentKind }),
    ...(message.harness === undefined ? {} : { harness: message.harness }),
    ...(message.model === undefined ? {} : { model: message.model }),
    ...(message.effort === undefined ? {} : { effort: message.effort }),
    ...(message.groupingStatus === undefined ? {} : { groupingStatus: message.groupingStatus }),
    ...(message.groupingReason === undefined ? {} : { groupingReason: message.groupingReason }),
    sessionId: message.sessionId,
    paneId: message.paneId,
    questionId: null,
    ...FLEET_WIRE_MAPPING.localOrigin.pending,
    quietSeconds: null,
    asOf: null,
    feed,
    ...(message.sessionId === null ? { inputReady: message.startedState === "interactive_ready" } : {}),
    occurrenceId: message.occurrenceId,
    // Only a recorded id will be bound by the feed; an unrecorded one never names this agent.
    ...(message.cairnAgentIdStatus === "recorded" ? cairnAgentIdField(message.cairnAgentId) : {}),
    ...bypassMarkField(message.permissionMode),
  };
}

export function quietSecondsFromReference(
  reference: QuietAgeReference,
  nowMs: number,
): number {
  const elapsedMs = Math.max(0, nowMs - reference.receivedAtMs);
  return Math.max(0, reference.baseSeconds + Math.floor(elapsedMs / 1_000));
}

// The run's start is the runner machine's clock, measured against the host's sidecarNow.
function activeRunField(message: AgentStateMessage, receivedAtMs: number | undefined): Pick<AgentRow, "activeRun"> {
  if (message.activeRun === undefined) return {};
  const reference = receivedAtMs === undefined ? undefined : ageReferenceFor(message, receivedAtMs, message.activeRun.startedAt);
  return {
    activeRun: { label: message.activeRun.label, elapsedSeconds: reference?.baseSeconds ?? null, ...(reference === undefined ? {} : { reference }) },
  };
}

function ageReferenceFor(
  message: AgentStateMessage,
  receivedAtMs: number,
  since: string | undefined = message.changedAt,
): QuietAgeReference | undefined {
  if (since === undefined || message.sidecarNow === undefined) {
    return undefined;
  }
  const changedAtMs = Date.parse(since);
  const sidecarNowMs = Date.parse(message.sidecarNow);
  if (!Number.isFinite(changedAtMs) || !Number.isFinite(sidecarNowMs)) {
    return undefined;
  }
  const baseSeconds = Math.max(0, Math.floor((sidecarNowMs - changedAtMs) / 1_000));
  return { baseSeconds, receivedAtMs };
}

function versionMismatchOf(
  wire: NonNullable<AgentFeedStatusMessage["versionMismatch"]>,
): MachineVersionMismatch {
  return {
    connector: { protocolVersion: wire.connector.protocolVersion, build: wire.connector.build },
    plane: { protocolVersion: wire.plane.protocolVersion, build: wire.plane.build },
  };
}

/** An unreachable machine keeps its last harness, marked stale, as it keeps its settings. */
function harnessField(
  reported: AgentFeedStatusMessage["harness"],
  currentFeed: MachineFeed | undefined,
  feed: MachineFeed["feed"],
): Pick<MachineFeed, "harness"> {
  const harness = reported ?? (feed === "unreachable" ? currentFeed?.harness : undefined);
  return harness === undefined
    ? {}
    : { harness: { ...structuredClone(harness), freshness: feed === "unreachable" ? "stale" : harness.freshness } };
}

function machineSlashCommandsField(reported: AgentFeedStatusMessage["slashCommands"], currentFeed: MachineFeed | undefined): Pick<MachineFeed, "slashCommands"> {
  const commands = reported === undefined ? currentFeed?.slashCommands : reported;
  return commands == null ? {} : { slashCommands: commands };
}

function agentPresenceField(presence: AgentFeedStatusMessage["agentCliPresence"]): Pick<MachineFeed, "agentCliPresence"> {
  return presence === undefined ? {} : { agentCliPresence: { ...presence } };
}

function corpusHelperField(message: AgentFeedStatusMessage, feed: MachineFeed["feed"]): Pick<MachineFeed, "corpusHelper"> {
  return feed === "live" && message.corpusHelper != null ? { corpusHelper: message.corpusHelper } : {};
}

function corpusHostField(message: AgentFeedStatusMessage, feed: MachineFeed["feed"]): Pick<MachineFeed, "corpusHost"> {
  return feed === "live" && message.corpusHost != null ? { corpusHost: message.corpusHost } : {};
}

function rosterCompleteField(message: AgentFeedStatusMessage): Pick<MachineFeed, "rosterComplete"> {
  return message.rosterComplete === undefined ? {} : { rosterComplete: message.rosterComplete };
}

function terminalFields(message: AgentFeedStatusMessage): Pick<MachineFeed, "terminals" | "updateCommand" | "updateBuild" | "updateBlocked" | "hostUpdate"> {
  return {
    ...(message.terminals === true ? { terminals: true } : {}),
    ...(message.updateCommand === undefined ? {} : { updateCommand: message.updateCommand }),
    ...(message.updateBuild === undefined ? {} : { updateBuild: message.updateBuild }),
    ...(message.updateBlocked === undefined ? {} : { updateBlocked: message.updateBlocked }),
    ...(message.hostUpdate === undefined ? {} : { hostUpdate: message.hostUpdate }),
  };
}

function inputOfferFields(message: AgentFeedStatusMessage): Pick<MachineFeed, "guardedStop" | "clearLine" | "museSwitch"> {
  return { ...(message.guardedStop === true ? { guardedStop: true } : {}), ...(message.clearLine === true ? { clearLine: true } : {}),
    ...(message.status === "feed-available" && message.museSwitch === true ? { museSwitch: true } : {}) };
}

function reduceFeedStatus(
  snapshot: FleetSnapshot,
  message: AgentFeedStatusMessage,
  observedAt: string,
): FleetSnapshot {
  const machine = requireMachineId(message.nodeId);
  const currentFeed = snapshot.feeds.find(
    (machineFeed) => machineFeed.machine === machine,
  );
  const feed = FLEET_WIRE_MAPPING.feedStatus[message.status];
  let since: string | null = observedAt;
  if (feed === "live") {
    since = null;
  } else if (currentFeed?.feed === feed && currentFeed.since !== null) {
    since = currentFeed.since;
  }
  const fleetSettings = message.fleetSettings
    ?? (feed === "unreachable" ? currentFeed?.fleetSettings : undefined);
  const nextFeed: MachineFeed = {
    machine,
    ...(message.machineName === undefined ? {} : { machineName: message.machineName }),
    ...(message.os === undefined ? {} : { os: message.os }),
    feed,
    since,
    ...rosterCompleteField(message),
    ...(message.unavailable === undefined ? {} : { unavailable: message.unavailable }),
    ...(message.versionMismatch === undefined
      ? {}
      : { versionMismatch: versionMismatchOf(message.versionMismatch) }),
    ...(message.reason === undefined ? {} : { reason: message.reason }),
    ...(message.actionCapabilities === undefined
      ? {}
      : { actionCapabilities: [...message.actionCapabilities] }),
    ...inputOfferFields(message),
    ...(message.promptAttachments === true ? { promptAttachments: true } : {}),
    ...terminalFields(message),
    ...(message.bypass === undefined ? {} : { bypass: message.bypass }),
    ...modelFields(message),
    ...agentPresenceField(message.agentCliPresence),
    ...(message.launchRoutes === undefined ? {} : { launchRoutes: message.launchRoutes }),
    ...(message.launchEnvironment === undefined ? {} : { launchEnvironment: message.launchEnvironment }),
    ...corpusHelperField(message, feed),
    ...corpusHostField(message, feed),
    ...(message.fleetDefaultsSource === undefined ? {} : { fleetDefaultsSource: { ...message.fleetDefaultsSource } }),
    ...(fleetSettings === undefined ? {} : {
      fleetSettings: {
        ...fleetSettings,
        pinned: [...fleetSettings.pinned],
        freshness: feed === "unreachable" ? "stale" : fleetSettings.freshness,
      },
    }),
    ...harnessField(message.harness, currentFeed, feed),
    ...machineSlashCommandsField(message.slashCommands, currentFeed),
  };
  const feeds = replaceMachineFeed(snapshot.feeds, nextFeed);
  const agents = feed === "unreachable"
    ? retainUnreachableAgents(snapshot.agents, nextFeed)
    : snapshot.agents.filter((agent) => (
        agent.machine !== machine || agent.isParentStub !== true
      ));

  return {
    agents,
    feeds,
    departures: [...snapshot.departures],
    transport: snapshot.transport,
  };
}

function replaceMachineFeed(
  feeds: readonly MachineFeed[],
  nextFeed: MachineFeed,
): MachineFeed[] {
  const existingFeedIndex = feeds.findIndex(
    (machineFeed) => machineFeed.machine === nextFeed.machine,
  );
  if (existingFeedIndex === -1) {
    return [...feeds, nextFeed];
  }

  return feeds.map((machineFeed, feedIndex) => (
    feedIndex === existingFeedIndex ? nextFeed : machineFeed
  ));
}

function requireMachineId(nodeId: string | undefined): string {
  if (nodeId === undefined) {
    throw new Error("Fleet feed messages require nodeId attribution");
  }
  return nodeId;
}

function modelFields({ launchModels, geminiRouteModels, codexModelEfforts }: AgentFeedStatusMessage): Pick<MachineFeed, "launchModels" | "geminiRouteModels" | "codexModelEfforts"> {
  return {
    ...(launchModels === undefined ? {} : { launchModels: launchModelsOf(launchModels) }),
    ...(geminiRouteModels === undefined ? {} : { geminiRouteModels: {
      ...(geminiRouteModels.gateway === undefined ? {} : { gateway: [...geminiRouteModels.gateway] }),
      ...(geminiRouteModels["own-login"] === undefined ? {} : { "own-login": [...geminiRouteModels["own-login"]] }),
    } }),
    ...(codexModelEfforts === undefined ? {} : { codexModelEfforts }),
  };
}

function launchModelsOf(
  launchModels: NonNullable<AgentFeedStatusMessage["launchModels"]>,
): LaunchModels {
  return {
    ...(launchModels.claude === undefined ? {} : { claude: [...launchModels.claude] }),
    ...(launchModels.codex === undefined ? {} : { codex: [...launchModels.codex] }),
    ...(launchModels.gemini === undefined ? {} : { gemini: [...launchModels.gemini] }),
    ...(launchModels.muse === undefined ? {} : { muse: [...launchModels.muse] }),
  };
}
