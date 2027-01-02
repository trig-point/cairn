import type { IncomingHttpHeaders } from "node:http";
import { WebSocketServer, type WebSocket as FakeSocket } from "ws";

import { isValidAgentName, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, type AgentFeedStatusMessage, type AgentSpawnReleaseMessage, type AgentSpawnStuckListMessage, type AgentStateMessage, type ClientMessage, type ServerMessage, type TranscriptPageMessage, type AgentGoneMessage, type OperatorAskRequestMessage, type OperatorRulingRequestMessage } from "@cairn/contract";
import { occurrenceLeaseKey } from "@cairn/sidecar";

import type { AgentInboxRequestMessage, DirectorInboxRequestMessage, DesignDecisionRequestMessage, FleetAgentsRequestMessage, WorkflowChangeRequestMessage, ReceiptCheckRequestMessage } from "@cairn/contract";
import type { PlaneEndpoint } from "@cairn/host-service/plane-client";

const REMOTE_NODE = "linux-member";
export { REMOTE_NODE };
const ORCHESTRATOR_AGENT_ID = "agent-orch";
const LANE_OCCURRENCE = "occurrence-lane";
const LANE_SESSION = "session-lane";

type SpawnOutcome = "spawned" | "at-prompt-starting" | "pending" | "failed" | "bypass-refused" | "node-unavailable" | "pin-unavailable" | "held";
type PromptOutcome = "accepted" | "pending" | "text-then-running" | "text-only" | "working" | "text" | "error" | "closed" | "gone" | "wrong-session";

export type FakePlaneOptions = Readonly<{
  statuses: readonly AgentFeedStatusMessage[];
  agents?: readonly ServerMessage[];
  feedError?: () => boolean;
  protocols?: readonly string[];
  path?: string;
  localNodeId?: string;
  leaseEpoch?: number;
  output?: string | (() => string);
  coverage?: "complete" | "screen-only";
  readError?: boolean | "absent";
  wrongPane?: boolean;
  promptError?: Extract<ServerMessage, { type: "error" }>["code"];
  concurrentPrompts?: number;
  spawn?: SpawnOutcome;
  /** Answers agent.spawn with this error in place of a start. */
  spawnError?: Omit<Extract<ServerMessage, { type: "error" }>, "type" | "requestId">;
  prompt?: PromptOutcome;
  transcript?: Readonly<{ items: readonly TranscriptPageMessage["items"][number][]; sessionId?: string }> | "error" | "offline" | "gone" | "absent";
  briefTranscript?: FakePlaneOptions["transcript"];
  kill?: "refused" | "unknown" | "stalled" | "absent";
  goneIdentity?: Partial<Pick<AgentGoneMessage, "nodeId" | "agentId" | "occurrenceId" | "sessionId" | "paneId">>;
  killLease?: "wrong-owner" | "refused" | "absent";
  initialBriefError?: boolean;
  /** Refuses this many lane-start briefs as operator-session-required, each followed by one reading. */
  briefRefusals?: Readonly<{ count: number; readingAfter?: AgentStateMessage["state"] }>;
  /** A reading of the spawned agent sent right after its brief is accepted. */
  readingAfterBrief?: AgentStateMessage["state"];
  sessionAfterBrief?: string;
  delaySessionAfterBrief?: boolean;
  checkPromptError?: boolean | "pending" | "held";
  releaseError?: boolean | "absent";
  onRequest?: (message: ClientMessage) => void;
  requestReplies?: (message: ClientMessage) => readonly ServerMessage[] | undefined;
  startManagement?: (message: AgentSpawnStuckListMessage | AgentSpawnReleaseMessage) => ServerMessage;
  usageReplies?: (requestId: string, version: number, limits?: true) => readonly ServerMessage[];
  askReplies?: (message: OperatorAskRequestMessage) => readonly ServerMessage[];
  /** Replies to each operator.ruling request; an empty list leaves it unanswered. */
  rulingReplies?: (message: OperatorRulingRequestMessage) => readonly ServerMessage[];
  agentInboxReplies?: (message: AgentInboxRequestMessage) => readonly ServerMessage[];
  fleetAgentsReplies?: (message: FleetAgentsRequestMessage) => readonly ServerMessage[];
  directorReplies?: (message: DirectorInboxRequestMessage, protocols: string | undefined) => readonly ServerMessage[];
  workflowReplies?: (message: WorkflowChangeRequestMessage) => readonly ServerMessage[];
  decisionReplies?: (message: DesignDecisionRequestMessage) => readonly ServerMessage[];
  receiptReplies?: (message: ReceiptCheckRequestMessage) => readonly ServerMessage[];
  /** Replies to each tracked-work read; the hello.ack offers `capabilities`. */
  trackedWorkReplies?: (message: ClientMessage) => readonly ServerMessage[];
  capabilities?: readonly string[];
  /** Accepts the socket but never acks the hello, like a hung host. */
  silentHello?: boolean;
  /** Answers the connection request with HTTP 401 while it returns true. */
  unauthorized?: () => boolean;
  /** Rejects the first N upgrades with HTTP 503 before accepting. */
  transientConnectFailures?: number;
}>;

export type FakePlane = Readonly<{
  endpoint: PlaneEndpoint;
  received: ClientMessage[];
  handshakeHeaders: IncomingHttpHeaders[];
  broadcast: (message: ServerMessage) => void;
  closePeers: () => void;
  close: () => Promise<void>;
}>;

function laneState(state: AgentStateMessage["state"], sessionId: string | null): AgentStateMessage {
  return { type: "agent.state", nodeId: REMOTE_NODE, agentId: "agent-lane", occurrenceId: LANE_OCCURRENCE,
    name: "child-lane", sessionId, paneId: "w9:p1", parentAgentId: ORCHESTRATOR_AGENT_ID, questionId: state === "question" ? "question-lane" : null, state };
}

/** The case's own replies for this message type, else the shared script's. */
function repliesFor(message: ClientMessage, protocols: string | undefined, options: FakePlaneOptions): readonly ServerMessage[] | undefined {
  const response = options.requestReplies?.(message);
  if (response !== undefined) return response;
  if (message.type === "agent.inbox.request") return options.agentInboxReplies?.(message);
  if (message.type === "fleet-agents-request") return options.fleetAgentsReplies?.(message);
  if (message.type === "director.inbox.request") return options.directorReplies?.(message, protocols);
  if (message.type === "workflow-change.request") return options.workflowReplies?.(message);
  if (message.type === "design-decision.request") return options.decisionReplies?.(message);
  if (message.type === "receipt-check.request") return options.receiptReplies?.(message);
  return scriptedReplies(message, options);
}

/** A plane on a real local socket that answers each request the way the deployed sidecar does. */
export async function startFakePlane(options: FakePlaneOptions): Promise<FakePlane> {
  let transientFailures = options.transientConnectFailures ?? 0;
  const server = new WebSocketServer({
    host: "127.0.0.1", port: 0, path: options.path,
    verifyClient: (_info, done) => {
      if (options.unauthorized?.() === true) { done(false, 401, "Unauthorized"); return; }
      if (transientFailures > 0) { transientFailures -= 1; done(false, 503, "Service Unavailable"); return; }
      done(true);
    },
    handleProtocols: () => options.protocols?.[0] ?? "cairn-auth-v1",
  });
  await new Promise<void>(resolveListening => server.once("listening", resolveListening));
  const received: ClientMessage[] = [];
  const peers: { socket: FakeSocket; reply: (message: ServerMessage) => void; ownerId: string }[] = [];
  const prompts: { message: Extract<ClientMessage, { type: "session.prompt" }>; peer: typeof peers[number] }[] = [];
  const handshakeHeaders: IncomingHttpHeaders[] = [];
  const world: PlaneWorld = {
    spawnedName: "child-lane", spawnedKind: "codex", briefRefusals: options.briefRefusals?.count ?? 0,
    briefAccepted: false, markerSent: false, laneGone: false, sessionId: null, occurrenceLeaseOwner: undefined,
    leaseEpoch: options.leaseEpoch ?? 7,
  };
  server.on("connection", (socket, request) => {
    handshakeHeaders.push(request.headers);
    const reply = (message: ServerMessage): void => { socket.send(JSON.stringify(message)); };
    const peer = { socket, reply, ownerId: `owner-${String(peers.length + 1)}` };
    peers.push(peer);
    socket.on("message", (data) => {
      const message = JSON.parse(Buffer.from(Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data).toString("utf8")) as ClientMessage;
      received.push(message);
      options.onRequest?.(message);
      const scripted = repliesFor(message, request.headers["sec-websocket-protocol"], options);
      if (scripted !== undefined) {
        for (const response of scripted) reply(response);
        return;
      }
      if (message.type === "session.prompt" && options.concurrentPrompts !== undefined) {
        prompts.push({ message, peer });
        if (prompts.length === options.concurrentPrompts) {
          for (const pending of prompts) broadcastGrant(pending.message, pending.peer.ownerId, options.leaseEpoch ?? 7, peers);
          for (const pending of prompts) answerPrompt(pending.message, pending.peer.reply, options, pending.peer.socket, world);
        }
        return;
      }
      answer(message, reply, options, socket, peer.ownerId, world);
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fake plane has no socket address");
  const port = address.port;
  return {
    endpoint: {
      url: `ws://127.0.0.1:${String(port)}/ws`,
      origin: `http://127.0.0.1:${String(port)}`,
      protocols: ["cairn-auth-v1", "cairn-token.cGFzcw"],
      headers: { Origin: `http://127.0.0.1:${String(port)}`, "CF-Access-Client-Id": "test-client" },
      credentialFiles: [],
    },
    received, handshakeHeaders,
    broadcast: message => {
      if (message.type === "agent.state" && message.sessionId !== null) world.sessionId = message.sessionId;
      if (message.type === "lease.transferred") world.sessionId = message.sessionId;
      for (const peer of peers) peer.reply(message);
    },
    closePeers: () => { for (const socket of server.clients) socket.close(); },
    close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
  };
}

/** The replies a test scripted for this message, or undefined when the fake answers it itself. */
function scriptedReplies(message: ClientMessage, options: FakePlaneOptions): readonly ServerMessage[] | undefined {
  if (message.type === "session.prompt" && message.requestId === "setup-check-prompt" && options.checkPromptError === "held") return [];
  if (message.type === "operator.ask.request") return options.askReplies?.(message) ?? [];
  if (message.type === "operator.ruling.request") return options.rulingReplies?.(message);
  if (message.type.startsWith("tracked-work.")) return options.trackedWorkReplies?.(message);
  return undefined;
}

function broadcastGrant(message: Extract<ClientMessage, { type: "session.prompt" }>, ownerId: string,
  epoch: number, peers: readonly { reply: (message: ServerMessage) => void }[]): void {
  for (const peer of peers) peer.reply({ type: "lease.granted", requestId: message.requestId,
    nodeId: message.nodeId, sessionId: message.sessionId, ownerId, epoch, expiresAt: "2026-10-19T18:00:00.000Z" });
}

function paneOutput(options: FakePlaneOptions): string {
  return typeof options.output === "function" ? options.output() : options.output ?? "hello from remote\n";
}

type PlaneWorld = {
  spawnedName: string;
  spawnedKind: string;
  briefRefusals: number;
  briefAccepted: boolean;
  markerSent: boolean;
  laneGone: boolean;
  sessionId: string | null;
  occurrenceLeaseOwner: string | undefined;
  leaseEpoch: number;
};

function answer(message: ClientMessage, reply: (message: ServerMessage) => void,
  options: FakePlaneOptions, socket: FakeSocket, ownerId: string, world: PlaneWorld): void {
  const requestId = message.requestId;
  switch (message.type) {
    case "usage.get":
      for (const response of options.usageReplies?.(requestId, message.version, message.limits) ?? []) reply(response);
      return;
    case "hello":
      if (options.silentHello === true) return;
      reply({ type: "hello.ack", requestId, protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [...(options.capabilities ?? [])], ownerId, nodeId: options.localNodeId ?? "mac-node" });
      return;
    case "agent.feed.subscribe":
      if (options.feedError?.()) {
        reply({ type: "error", requestId, code: "unauthorized", message: "Feed refused" });
        return;
      }
      for (const agent of options.agents ?? []) reply(agent);
      for (const status of options.statuses) reply(status);
      return;
    case "agent.spawn.stuck.list":
    case "agent.spawn.release":
      answerStartManagement(message, reply, options.startManagement);
      return;
    case "agent.spawn":
      world.spawnedName = message.name; world.spawnedKind = message.kind;
      world.briefAccepted = false; world.markerSent = false; world.laneGone = false;
      world.sessionId = null; world.occurrenceLeaseOwner = undefined; world.leaseEpoch = options.leaseEpoch ?? 7;
      answerSpawn(message, reply, options.spawnError ?? options.spawn ?? "spawned", options.prompt === "text-only", world);
      return;
    case "lease.claim":
      answerClaim(message, reply, options, ownerId, world);
      return;
    case "session.prompt":
      answerPrompt(message, reply, options, socket, world);
      return;
    case "occurrence.keys":
      answerOccurrenceKeys(message, reply, options, socket, world);
      return;
    case "lease.release":
      answerRelease(message, reply, options, world);
      return;
    case "transcript.read":
      answerTranscript(message, reply, options, world);
      return;
    case "agent.kill":
      answerKill(message, reply, options, world);
      return;
    case "pane.recent.read":
      if (options.readError === "absent") return;
      if (options.readError) reply({ type: "error", requestId, code: "not-found", message: "pane gone" });
      else reply({ type: "pane.recent", requestId, nodeId: message.nodeId,
        paneId: options.wrongPane ? "wrong-pane" : message.paneId, text: paneOutput(options),
        truncated: false, coverage: options.coverage ?? "complete" });
      return;
    default:
      reply({ type: "error", requestId, code: "unknown-message-type", message: `Unknown message type: ${message.type}` });
  }
}

function answerClaim(message: Extract<ClientMessage, { type: "lease.claim" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, ownerId: string, world: PlaneWorld): void {
  const check = message.requestId.startsWith("check-lease");
  const occurrenceClaim = "occurrenceId" in message;
  const target = occurrenceClaim
    ? { occurrenceId: message.occurrenceId }
    : { sessionId: world.sessionId ?? LANE_SESSION };
  if (check && options.killLease === "absent") return;
  if (check && options.killLease === "refused") {
    reply({ type: "lease.rejected", nodeId: message.nodeId, requestId: message.requestId, ...target, reason: "no-lease" });
    return;
  }
  const effectiveOwner = check && options.killLease === "wrong-owner" ? "another-owner" : ownerId;
  if (occurrenceClaim) world.occurrenceLeaseOwner = effectiveOwner;
  reply({ type: "lease.granted", nodeId: message.nodeId, requestId: message.requestId,
    ownerId: effectiveOwner, epoch: world.leaseEpoch, expiresAt: "2026-10-19T18:00:00.000Z", ...target });
}

function answerRelease(message: Extract<ClientMessage, { type: "lease.release" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, world: PlaneWorld): void {
  const requestId = message.requestId;
  const occurrenceRelease = "occurrenceId" in message;
  const expectedOccurrenceSession = occurrenceLeaseKey(message.nodeId, LANE_OCCURRENCE).sessionId;
  const currentSession = world.sessionId ?? expectedOccurrenceSession;
  if (occurrenceRelease) world.occurrenceLeaseOwner = undefined;
  // A departed agent's lease is already gone, so its release falls through to the refusal below.
  if (requestId.startsWith("check-release") && !world.laneGone) {
    if (options.releaseError === "absent") return;
    if (options.releaseError) reply({ type: "error", requestId, code: "delivery-unconfirmed", message: "Lease release refused" });
    else reply({ type: "lease.released", requestId, ...(occurrenceRelease ? { occurrenceId: message.occurrenceId } : { sessionId: currentSession }), epoch: message.epoch, reason: "released" });
    return;
  }
  if (!world.laneGone && (occurrenceRelease || message.sessionId === currentSession)) {
    reply({ type: "lease.released", requestId, ...(occurrenceRelease ? { occurrenceId: message.occurrenceId } : { sessionId: currentSession }), epoch: message.epoch, reason: "released" });
    return;
  }
  reply({ type: "lease.rejected", nodeId: message.nodeId, requestId, reason: "no-lease",
    ...("sessionId" in message ? { sessionId: message.sessionId } : { occurrenceId: message.occurrenceId }) });
}

function answerTranscript(message: Extract<ClientMessage, { type: "transcript.read" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, world: PlaneWorld): void {
  const brief = world.briefAccepted && !world.markerSent;
  const transcript = brief ? options.briefTranscript ?? { items: [{ itemId: "brief-answer", revision: 0, recordedAt: null,
    kind: "agent" as const, text: "READY", clip: { clipped: false }, abandoned: false }] } : options.transcript;
  if (transcript === "absent") return;
  if (transcript === "offline") return reply({ type: "error", requestId: message.requestId, code: "machine-not-connected", message: "The machine is not connected: offline." });
  if (transcript === "error") return reply({ type: "error", requestId: message.requestId, code: "not-found", message: "Reader unavailable" });
  if (transcript === "gone") reply({ ...laneState("waiting", LANE_SESSION), type: "agent.gone", reason: "pane-closed" });
  reply({ type: "transcript.page", requestId: message.requestId, nodeId: message.nodeId,
    sessionId: typeof transcript === "object" ? transcript.sessionId ?? message.sessionId : message.sessionId,
    ...pagedTranscript(typeof transcript === "object" ? transcript.items : [], message.limit, message.cursor) });
  if (brief && options.readingAfterBrief === undefined) reply({ ...laneState("waiting", message.sessionId), name: world.spawnedName });
}

/** Pages rows given oldest first as the connector does: newest first, from the cursor's position down. */
function pagedTranscript(rows: readonly TranscriptPageMessage["items"][number][], limit: number, from: string | undefined): Pick<TranscriptPageMessage, "items" | "cursor" | "reachedEnd"> {
  const below = from === undefined ? rows.length : Number(from);
  const first = Math.max(0, below - limit);
  return { items: rows.slice(first, below).reverse(), cursor: String(first), reachedEnd: first === 0 };
}

function answerKill(message: Extract<ClientMessage, { type: "agent.kill" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, world: PlaneWorld): void {
  const { requestId, nodeId, agentId, occurrenceId, sessionId, paneId } = message;
  const expectedSession = world.sessionId ?? occurrenceLeaseKey(nodeId, occurrenceId).sessionId;
  if (options.kill === "refused" || sessionId !== expectedSession) {
    reply({ type: "error", requestId, code: "not-found", message: "Kill refused for session" });
    return;
  }
  reply({ type: "agent.kill.ack", requestId, nodeId, agentId, occurrenceId, sessionId, paneId,
    daemonResult: options.kill === "unknown" ? "unknown" : "accepted" });
  if (options.kill === "absent") return;
  if (options.kill === "stalled") {
    reply({ type: "agent.kill.stalled", requestId, nodeId, agentId, occurrenceId, sessionId, paneId,
      waitedMs: 1, evidence: "departure-timeout" });
  } else {
    world.laneGone = true;
    reply({ type: "agent.gone", nodeId, agentId, occurrenceId, sessionId: world.sessionId, paneId, reason: "pane-closed", ...options.goneIdentity });
  }
}

function refuseBrief(message: Extract<ClientMessage, { type: "session.prompt" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, world: PlaneWorld, spawnedReading: (state: AgentStateMessage["state"]) => AgentStateMessage): boolean {
  if (world.briefRefusals === 0) return false;
  world.briefRefusals -= 1;
  reply({ type: "error", requestId: message.requestId, code: "operator-session-required",
    message: `Session ${message.sessionId} on node ${message.nodeId} has an unknown input state, so only the operator's own session may type into it` });
  const readingAfter = options.briefRefusals?.readingAfter;
  if (readingAfter !== undefined) reply(spawnedReading(readingAfter));
  return true;
}

function answerOccurrenceKeys(message: Extract<ClientMessage, { type: "occurrence.keys" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, socket: FakeSocket, world: PlaneWorld): void {
  const { requestId, nodeId, occurrenceId, epoch } = message;
  const brief = requestId.startsWith("lane-start-brief");
  const spawnedReading = (state: AgentStateMessage["state"], sessionId: string | null): AgentStateMessage => ({
    ...laneState(state, sessionId), name: world.spawnedName, ...(state === "unknown" ? { unknownReason: "screen-pending" } : {}),
  });
  if (brief && world.briefRefusals > 0) {
    world.briefRefusals -= 1;
    reply({ type: "error", requestId, code: "operator-session-required",
      message: `Occurrence ${occurrenceId} on node ${nodeId} has an unknown input state, so only the operator's own session may type into it` });
    const readingAfter = options.briefRefusals?.readingAfter;
    if (readingAfter !== undefined) reply({ ...spawnedReading(readingAfter, world.sessionId), inputReady: readingAfter === "starting" });
    return;
  }
  if (options.initialBriefError && requestId === "lane-start-brief") {
    reply({ type: "error", requestId, code: "delivery-unconfirmed", message: "Initial brief refused" });
    return;
  }
  if (options.promptError !== undefined) {
    reply({ type: "error", requestId, code: options.promptError, message: "prompt refused" });
    return;
  }
  reply({ type: "keys.accepted", requestId, nodeId, occurrenceId });
  const textOnly = options.prompt === "text-only" || options.prompt === "text-then-running" || options.prompt === "text";
  reply({ type: "prompt.accepted", requestId, nodeId, occurrenceId, epoch, startedBy: textOnly ? "text" : "working" });
  if (options.prompt === "closed") { socket.close(); return; }
  if (options.prompt === "gone") {
    reply({ type: "agent.gone", nodeId, agentId: "agent-lane", paneId: "w9:p1", sessionId: world.sessionId, occurrenceId, reason: "pane-closed" });
    return;
  }
  if (brief) world.briefAccepted = true;
  if (options.prompt === "text-then-running") reply(spawnedReading("running", world.sessionId));
  if (options.delaySessionAfterBrief === true) return;
  const createdSession = options.sessionAfterBrief ?? LANE_SESSION;
  world.sessionId = createdSession;
  if (world.occurrenceLeaseOwner !== undefined) {
    world.leaseEpoch += 1;
    reply({ type: "lease.transferred", nodeId, sessionId: createdSession, replacedOccurrenceId: occurrenceId,
      ownerId: world.occurrenceLeaseOwner, epoch: world.leaseEpoch, expiresAt: "2026-10-19T18:00:00.000Z", expiresInMilliseconds: 60_000 });
  }
  if (options.readingAfterBrief === "starting") reply({ ...spawnedReading("starting", null), inputReady: true });
  else reply(spawnedReading(options.readingAfterBrief ?? "waiting", createdSession));
}

function answerPrompt(message: Extract<ClientMessage, { type: "session.prompt" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, socket: FakeSocket, world: PlaneWorld): void {
  const { requestId, nodeId, sessionId } = message;
  const epoch = world.leaseEpoch;
  const brief = requestId.startsWith("lane-start-brief");
  if (requestId === "setup-check-prompt") world.markerSent = true;
  const spawnedReading = (state: AgentStateMessage["state"]): AgentStateMessage => ({ ...laneState(state, sessionId), name: world.spawnedName,
    ...(state === "unknown" ? { unknownReason: "screen-pending" } : {}) });
  if (brief && refuseBrief(message, reply, options, world, spawnedReading)) return;
  if (options.initialBriefError && requestId === "lane-start-brief") {
    reply({ type: "error", requestId, code: "delivery-unconfirmed", message: "Initial brief refused" });
    return;
  }
  if (options.checkPromptError && !brief) {
    reply(options.checkPromptError === "pending"
      ? { type: "prompt.pending", requestId, nodeId, sessionId, epoch, waitedMs: 15_000, deliveryNote: "Enter sent; activity not observed." }
      : { type: "error", requestId, code: "not-found", message: "Prompt refused" });
    return;
  }
  if (options.promptError !== undefined) {
    reply({ type: "error", requestId, code: options.promptError, message: "prompt refused" });
    return;
  }
  reply({ type: "prompt.delivered", requestId, sessionId, epoch });
  if (options.prompt === "closed") { socket.close(); return; }
  if (options.prompt === "gone") {
    reply({ type: "agent.gone", nodeId, agentId: "lane-id", paneId: "w1:p2", sessionId,
      occurrenceId: message.occurrenceId ?? LANE_OCCURRENCE, reason: "pane-closed" });
    return;
  }
  if (options.prompt === "pending") return reply({ type: "prompt.pending", requestId, nodeId, epoch, waitedMs: 15_000, sessionId });
  if (options.prompt === "error") return reply({ type: "error", requestId, code: "delivery-unconfirmed", message: "write uncertain" });
  if (brief) world.briefAccepted = true;
  if (brief && options.readingAfterBrief === "starting") reply({ ...spawnedReading("starting"), sessionId: null });
  acceptPrompt(message, reply, options, epoch);
  if (brief && options.readingAfterBrief !== undefined && options.readingAfterBrief !== "starting") reply({ ...spawnedReading(options.readingAfterBrief), sessionId: options.sessionAfterBrief ?? sessionId });
}

function acceptPrompt(message: Extract<ClientMessage, { type: "session.prompt" }>,
  reply: (message: ServerMessage) => void, options: FakePlaneOptions, epoch: number): void {
  const { requestId, nodeId, sessionId } = message;
  const textOnly = options.prompt === "text-only" || options.prompt === "text-then-running" || options.prompt === "text";
  reply({ type: "prompt.accepted", requestId, nodeId, epoch, startedBy: textOnly ? "text" : "working",
    sessionId: options.prompt === "wrong-session" ? "wrong" : sessionId });
  if (options.prompt === "text-then-running") reply(laneState("running", sessionId));
}

function answerStartManagement(
  message: AgentSpawnStuckListMessage | AgentSpawnReleaseMessage,
  reply: (message: ServerMessage) => void,
  startManagement: FakePlaneOptions["startManagement"],
): void {
  if (startManagement !== undefined) reply(startManagement(message));
}

function answerSpawn(
  message: Extract<ClientMessage, { type: "agent.spawn" }>,
  reply: (message: ServerMessage) => void,
  outcome: SpawnOutcome | NonNullable<FakePlaneOptions["spawnError"]>,
  runsWhileStarting: boolean,
  world: PlaneWorld,
): void {
  const requestId = message.requestId;
  if (outcome === "held") return;
  if (typeof outcome !== "string") return reply({ type: "error", requestId, ...outcome });
  if (!isValidAgentName(message.name)) return reply({ type: "error", requestId, code: "spawn-failed", message: `${message.name} is not a valid agent name` });
  if (outcome === "pin-unavailable") return reply({ type: "error", requestId, code: "spawn-failed", message: "Repository Node pin is unavailable" });
  if (outcome === "node-unavailable") return reply({ type: "error", requestId, code: "spawn-failed", message: "Node 22.23.4 is not installed" });
  if (outcome === "bypass-refused") return reply({ type: "error", requestId, code: "spawn-failed", message: "this machine's config does not allow bypass" });
  if (outcome === "failed") return reply({ type: "error", requestId, code: "spawn-failed", message: "herdr agent start exited 1" });
  reply({ type: "agent.spawn.delivered", requestId, nodeId: REMOTE_NODE, name: "child-lane", paneId: "w9:p1" });
  if (outcome === "pending") return reply({ type: "agent.spawn.pending", requestId, nodeId: REMOTE_NODE, name: "child-lane", paneId: "w9:p1", waitedMs: 30_000 });
  const grouped = message.parentAgentId !== null;
  reply({ type: "agent.spawned", requestId, nodeId: REMOTE_NODE, agentId: "agent-lane", name: message.name,
    sessionId: null, paneId: "w9:p1", parentAgentId: grouped ? ORCHESTRATOR_AGENT_ID : null,
    occurrenceId: LANE_OCCURRENCE, cairnAgentId: "cai-agent-lane", cairnAgentIdStatus: "recorded",
    ...(grouped ? { groupingStatus: "grouped" as const } : {}) });
  const state = (value: AgentStateMessage["state"], sessionId: string | null): AgentStateMessage => ({
    ...laneState(value, sessionId), name: message.name, parentAgentId: message.parentAgentId,
  });
  if (outcome === "at-prompt-starting" || message.kind === "gemini") {
    reply({ ...state("starting", null), inputReady: true });
    return;
  }
  reply(state("starting", null));
  if (runsWhileStarting) reply(state("running", LANE_SESSION));
  world.sessionId = LANE_SESSION;
  reply(state("waiting", LANE_SESSION));
}
