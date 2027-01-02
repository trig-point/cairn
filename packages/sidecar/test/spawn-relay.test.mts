import type { AgentSpawnedMessage, AgentSpawnMessage, AgentStateMessage, ErrorMessage, ServerMessage, SessionPromptMessage, OccurrenceKeysMessage } from "@cairn/contract";
import assert from "node:assert/strict";
import { MAX_SESSION_KEYS_BYTES } from "../src/input/index.ts";
import { prependPromptSenderLine } from "@cairn/contract";
import { roleGuideLine } from "@cairn/contract/guides";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { LiftedStopStore } from "../src/lifted-stops.ts";
import { ReadinessStartStore } from "../src/readiness-start-store.ts";
import { createStartJudge, type StartReasons } from "../src/tracked-work-judge-start.ts";
import { SpawnHandler, type SpawnRequester } from "../src/spawn/index.ts";
import { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { spawnHarness, steppedTimers, withheldFenceOnStart } from "./fleet-spawn-harness.mts";
import { SpawnRelay } from "../src/spawn-relay.ts";
import { fleetMachines } from "../src/spawn-relay-fleet.ts";
import { createSpawnProfileReader, type ReadSpawnProfile } from "../src/connector-uplink/agent-profile.ts";
import { CONNECTOR_PROTOCOL_VERSION, parseConnectorFrame, parseSpawnRelayReply, type ConnectorAgentSpawnFrame } from "@cairn/contract/fleet";
import { LaneReservations } from "../src/spawn/reservations.ts";
import { agentStopPermission } from "../src/kill/agent-permission.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { TEST_HANG_CEILING_MILLISECONDS, waitForTestCondition } from "./helpers.mts";
const frame = { type: "connector.agent.spawn" as const, requestId: "request", nodeId: "target", name: "lane", kind: "codex" as const, workingDirectory: "/work", oneShot: false, firstPrompt: "PRIVATE-CANARY" };
const spawnFacts = { nodeId: "target", name: "lane", agentId: "agent", sessionId: "session", paneId: "pane", occurrenceId: "new", parentAgentId: null };
const spawned = { type: "agent.spawned" as const, requestId: "request", ...spawnFacts };
type Options = ConstructorParameters<typeof SpawnRelay>[0];
type FeedListener = Parameters<Options["feed"]["subscribe"]>[0];
function harness(refusal?: string, sessionId: string | null = "session", spawnReply: AgentSpawnedMessage = spawned) {
  const leases = new LeaseRegistry({ ttlMs: 60_000, clock: () => 0, schedule: () => () => undefined });
  const listeners = new Set<FeedListener>();
  const calls: Array<{ message: AgentSpawnMessage | SessionPromptMessage | OccurrenceKeysMessage; ownerId: string }> = [];
  const requesters: SpawnRequester[] = [];
  const state = (occurrenceId: string, value: "waiting" | "running"): AgentStateMessage => ({ type: "agent.state", name: "lane", parentAgentId: null, questionId: null, agentId: "agent", occurrenceId, sessionId, paneId: "pane", state: sessionId === null && value === "waiting" ? "starting" : value, inputReady: true });
  const emit = (occurrenceId: string, value: "waiting" | "running") => { for (const listener of [...listeners]) listener({ nodeId: "target", message: state(occurrenceId, value) }); };
  const options: Options = {
    launchModelsFor: () => ({ claude: ["claude-haiku-5-5"], codex: ["gpt-6-luna"] }),
    spawn: { handleClientMessage: (message, requester) => { calls.push({ message, ownerId: requester!.ownerId }); requesters.push(requester!); return Promise.resolve(refusal === undefined ? spawnReply : { type: "error", requestId: "request", code: refusal as ErrorMessage["code"], message: "refused" }); } },
    feed: { getRoster: () => [], availability: () => new Map(), absenceProvenFor: nodeId => options.feed.availability().get(nodeId) === true, subscribe(listener) { listeners.add(listener); emit("old", "waiting"); emit("new", "waiting"); return () => { listeners.delete(listener); }; } },
    leases,
    lacksTeam: () => Promise.resolve(false),
    input: {
      deliverOccurrenceKeys: (message, ownerId, _late, _signal, _delivered, _origin, _takeover, onWrite) => {
        onWrite?.();
        calls.push({ message, ownerId });
        const held = leases.heldLeases()[0]!;
        leases.transfer(held.key, { nodeId: "target", sessionId: "new-session" }, ownerId, held.epoch);
        emit("new", "running"); return Promise.resolve({ type: "prompt.accepted", requestId: "request", sessionId: "session", epoch: 1, startedBy: "working" });
      },
      handleClientMessage: (message, ownerId, _late, _delivered, _signal, _origin, _takeover, onWrite) => {
        onWrite?.(); calls.push({ message: message as SessionPromptMessage, ownerId }); emit("old", "running"); emit("new", "running");
        return Promise.resolve({ type: "prompt.accepted", requestId: "request", sessionId: "session", epoch: 1, startedBy: "working" });
      },
    },
  };
  return { relay: new SpawnRelay(options), leases, calls, requesters, listeners, options, state, emit };
}
void test("relay uses leg identity, stamps the source parent and prompts only its new occurrence", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { relay, leases, calls, listeners } = harness();
  assert.equal((await relay.relay("source", frame, new AbortController().signal)).outcome, "started");
  assert.partialDeepStrictEqual(calls, [{ ownerId: "node:source", message: { type: "agent.spawn", parentNodeId: "source" } },
    { message: { type: "session.prompt", occurrenceId: "new", prompt: `${frame.firstPrompt}\nNo parent orchestrator` } }]);
  assert.equal(calls.length, 2);
  assert.deepEqual([leases.heldLeases(), listeners.size], [[], 0]);
});

void test("a lane in its own copy is told its branch, what the copy lacks and where the main checkout is", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const ownCopy = { folder: "/copies/a", branch: "agent/a", mainCheckout: "/main", others: [] };
  const { relay, calls } = harness(undefined, "session", { ...spawned, ownCopy });
  assert.partialDeepStrictEqual(await relay.relay("source", frame, new AbortController().signal), { outcome: "started", ownCopy });
  assert.partialDeepStrictEqual(calls[1]!.message, { prompt: `${frame.firstPrompt}\nYou work in your own copy on branch agent/a. .env files and dependencies are not in it. The main checkout is at /main.\nNo parent orchestrator` });
});

void test("only a Windows lane is told where its helper files go, when the brief has room, with the sender from before the wait", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const laneLine = "Put helper files in %LOCALAPPDATA%\\Temp\\agent-lane (WSL: /var/tmp/agent-lane) and label Docker objects cairn-lane=lane. Remove all of it before your final report.";
  const parent = "No parent orchestrator";
  const sender = { kind: "lane", name: "at start" } as const;
  const deliveryId = "0".repeat(12);
  const fullBrief = "x".repeat(MAX_SESSION_KEYS_BYTES + 1 - Buffer.byteLength(`${prependPromptSenderLine(`x\n${parent}`, sender, deliveryId)}\r`));
  const rows = [
    { folder: "C:\\work", told: true },
    { folder: ".", cwd: "E:\\repo\\lane", told: true },
    { folder: "C:/work", cwd: "/srv/lane", told: false },
    { folder: "/work", told: false },
    { folder: ".", told: false },
    { folder: "C:\\work", name: "..\\lane", told: false },
    { folder: "C:\\work", brief: fullBrief, told: false },
  ];
  for (const { folder, cwd, name = "lane", brief = frame.firstPrompt, told } of rows) {
    const { options, calls } = harness();
    const { subscribe } = options.feed;
    let moment: string = sender.name;
    options.feed.subscribe = listener => {
      moment = "after the wait";
      return subscribe(event => listener(cwd === undefined || event.message.type !== "agent.state" ? event : { ...event, message: { ...event.message, cwd } }));
    };
    options.senders = { deliveryIdLength: deliveryId.length, agentInPane: () => () => ({ ...sender, name: moment }), bindStart: () => undefined };
    let delivered: unknown;
    const { input } = options;
    const relay = new SpawnRelay({ ...options, input: { ...input, handleClientMessage: (...args) => { delivered = args[9]; return input.handleClientMessage(...args); } } });
    const reply = await relay.relay("source", { ...frame, name, firstPrompt: brief, workingDirectory: folder, senderPane: "pane" }, new AbortController().signal);
    assert.partialDeepStrictEqual(reply, { outcome: "started" }, folder);
    assert.equal((calls[1]!.message as SessionPromptMessage).prompt, [brief, ...(told ? [laneLine] : []), parent].join("\n"), folder);
    assert.partialDeepStrictEqual(delivered, { sender }, folder);
  }
});

const approvedProfile = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };

void test("a busy profile read refuses a command before a start", async () => {
  const { options, calls } = harness();
  const relay = new SpawnRelay({ ...options, readSpawnProfile: () => Promise.resolve("busy") });
  assert.deepEqual(await relay.relay("source", { ...frame, profile: { identity: approvedProfile } }, new AbortController().signal),
    { relay: 1, outcome: "refused", code: "profile-busy", message: "(not dispatched)" });
  assert.deepEqual(calls, []);
});

const director = (order: string[] = []): NonNullable<Options["director"]> => ({
  check: (_nodeId, paneId) => paneId === "director-pane" ? { ref: { kind: "cairn", node: "source", value: "maple" }, name: "maple" } : { refused: "not the director" },
  record: (_spawned, _director, orchestrator) => { order.push("recorded"); return orchestrator ? "set" : undefined; },
});

void test("an orchestrator start is refused before anything starts unless it is a fresh one from the director's pane", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, calls } = harness();
  const relay = new SpawnRelay({ ...options, director: director() });
  const asked = { ...frame, orchestrator: true as const, senderPane: "director-pane" };
  for (const [request, message] of [
    [{ ...asked, senderPane: undefined }, /director's own pane/u],
    [{ ...asked, senderPane: "lane-pane" }, /not the director/u],
    [{ ...asked, resumeSessionId: "session" }, /resume/u],
    [{ ...asked, oneShot: true }, /one-shot/u],
  ] as const) {
    const reply = await relay.relay("source", request, new AbortController().signal);
    assert.ok("outcome" in reply && reply.outcome === "refused");
    assert.match(reply.message ?? "", message);
  }
  assert.deepEqual(calls, []);
  const museReply = await relay.relay("source", { ...asked, kind: "muse", profile: null }, new AbortController().signal);
  assert.partialDeepStrictEqual(museReply, { outcome: "started", orchestratorRole: "set" });
});

void test("a relayed Muse orchestrator start succeeds on a machine that reads Muse and is refused before a pane on one that does not", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const createdPanes: string[] = [];
  const recorded: string[] = [];
  const route = { label: "Muse gateway", revision: "a".repeat(64) };
  const pool = LaneReservations.open(":memory:", { ceilings: { "unread-box": 2, "reading-mac": 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { "unread-box": { slotOccupancy: 0, launchCredits: [] }, "reading-mac": { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const spawnHandler = new SpawnHandler({
    accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    reservations: pool,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    museReadFor: (nodeId) => nodeId === "reading-mac",
    placement: { nodes: () => ["unread-box", "reading-mac"], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
    startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
    port: {
      createPane: (nodeId) => {
        createdPanes.push(nodeId);
        return Promise.resolve({ workspaceId: "w1", paneId: "pane", terminalId: "agent" });
      },
      isPaneReady: () => Promise.resolve({ kind: "ready" as const }),
      startAgent: (_nodeId, _pane, options) => Promise.resolve({
        agentId: "agent", agentKind: "muse", role: "orchestrator", startedState: "interactive_ready",
        sessionId: "session", paneId: "pane", occurrenceId: "new",
        cairnAgentId: options.cairnAgentId, cairnAgentIdStatus: "recorded",
      }),
      getPaneOccupancy: () => Promise.resolve({ status: "empty" as const }),
      closePane: () => Promise.resolve(),
    },
  });
  const { options } = harness();
  const baseSubscribe = options.feed.subscribe;
  const relay = new SpawnRelay({
    ...options,
    spawn: spawnHandler,
    director: {
      check: (_nodeId, paneId) => paneId === "director-pane" ? { ref: { kind: "cairn", node: "source", value: "maple" }, name: "maple" } : { refused: "not the director" },
      record: (spawnedAgent, _director, orchestrator) => { recorded.push(spawnedAgent.nodeId); return orchestrator ? "set" : undefined; },
    },
    feed: {
      ...options.feed,
      subscribe(listener, subscribeOptions) {
        return baseSubscribe((event) => {
          listener({ ...event, nodeId: "unread-box" });
          listener({ ...event, nodeId: "reading-mac" });
        }, subscribeOptions);
      },
    },
  });
  try {
    const refused = await relay.relay("source", { ...frame, requestId: "req-unread", nodeId: "unread-box", name: "boss-muse", kind: "muse", profile: null, orchestrator: true, senderPane: "director-pane" }, new AbortController().signal);
    assert.partialDeepStrictEqual(refused, {
      outcome: "refused",
      message: "Muse can't be an orchestrator on unread-box yet. (not dispatched)",
    });
    const managedRefused = await relay.relay("source", {
      type: "connector.agent.spawn", requestId: "req-managed-unread", name: "boss-muse", kind: "muse",
      workingDirectory: "/work", oneShot: false, firstPrompt: "PRIVATE-CANARY", profile: null,
      orchestrator: true, senderPane: "director-pane",
      placement: { mode: "explicit", nodeId: "unread-box", version: "1", startId: "64a3b319-dded-49aa-b61e-47eca196ffce" },
    }, new AbortController().signal);
    assert.partialDeepStrictEqual(managedRefused, {
      outcome: "placement",
      status: "reusable",
      message: "Muse can't be an orchestrator on unread-box yet.",
    });
    assert.deepEqual([createdPanes, recorded], [[], []]);
    const started = await relay.relay("source", { ...frame, requestId: "req-reading", nodeId: "reading-mac", name: "boss-muse", kind: "muse", profile: null, orchestrator: true, senderPane: "director-pane" }, new AbortController().signal);
    assert.partialDeepStrictEqual(started, { outcome: "started", orchestratorRole: "set", nodeId: "reading-mac" });
    assert.deepEqual([createdPanes, recorded], [["reading-mac"], ["reading-mac"]]);
  } finally {
    pool.close();
  }
});

void test("a relayed orchestrator without -orch keeps its role in the start record and reply and is protected", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const pool = LaneReservations.open(":memory:", { ceilings: { target: 4 }, loadAllowsStart: () => true },
    () => ({ nodes: { target: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  context.after(() => { pool.close(); });
  let mode: "timeout" | "reply" = "timeout";
  const spawnHandler = new SpawnHandler({
    accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    reservations: pool,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 50, readinessTimeoutMs: 50, daemonCallTimeoutMs: 1_000,
    port: {
      createPane: (_nodeId, _workingDirectory, requester) => {
        const pane = { workspaceId: "w1", paneId: `pane-${mode}`, terminalId: `term-${mode}` };
        requester.reservation?.beforeCreate(requester.replyFields);
        requester.reservation?.bind(pane);
        return Promise.resolve(pane);
      },
      isPaneReady: () => Promise.resolve({ kind: "ready" as const }),
      startAgent: async (_nodeId, pane, options, requester) => {
        requester?.reservation?.beforeStart({ ...(options.cairnAgentId === undefined ? {} : { cairnAgentId: options.cairnAgentId }) });
        if (mode === "timeout") return await new Promise(() => undefined);
        return {
          agentId: pane.terminalId, agentKind: "codex", role: "lane", startedState: "interactive_ready",
          sessionId: null, paneId: pane.paneId, occurrenceId: "occ-reply",
          cairnAgentId: options.cairnAgentId, cairnAgentIdStatus: "unrecorded", cairnAgentIdReason: "no-session",
        };
      },
      getPaneOccupancy: () => Promise.resolve({ status: "empty" as const }),
      closePane: () => Promise.resolve(),
    },
  });
  const { options } = harness();
  const relay = new SpawnRelay({ ...options, spawn: spawnHandler, director: director() });
  // Case 1: timed-out start keeps role="orchestrator" in replyFields (phase "start") and protects the unproven row.
  await relay.relay("source", { ...frame, requestId: "req-hang", name: "lead", orchestrator: true, senderPane: "director-pane" }, new AbortController().signal);
  const feedRow = (key: "timeout" | "reply", occurrenceId: string) => ({
    nodeId: "target",
    message: {
      type: "agent.state" as const, agentId: `term-${key}`, paneId: `pane-${key}`, name: "Codex",
      agentName: "lead", agentKind: "codex" as const, sessionId: null, parentAgentId: null, questionId: null,
      occurrenceId, state: "starting" as const, cairnAgentId: null, cairnAgentIdStatus: "unproven" as const,
    },
  });
  assert.equal(pool.unconfirmedStart(feedRow("timeout", "occ-hang"))?.role, "orchestrator");
  const checkProtected = (key: "timeout" | "reply", occurrenceId: string) => {
    const row = feedRow(key, occurrenceId);
    const consumer = {
      getRoster: () => [row], getUnlistedAgents: () => [], getFeedStatuses: () => [],
      parentRosterUnread: () => false, absenceProvenFor: () => true, parentRefAbsent: () => true,
    } as unknown as FeedConsumer;
    return agentStopPermission({
      type: "agent.kill", requestId: "stop", nodeId: "target", sessionId: "occ", agentId: row.message.agentId,
      occurrenceId, paneId: row.message.paneId, epoch: 1,
    }, { ownerId: "lane", inputOrigin: "automation", nodeIdDefault: "target", version: 6, peerCapabilities: [],
      send: () => undefined, sendWithCompletion: () => Promise.resolve(), terminate: () => undefined },
    consumer, {
      identities: { resolvePaneIdentity: () => undefined, startedByDirector: () => false, storedRoleForStop: () => undefined },
      asks: { readDirectorDesignation: () => null, readDirectedCrews: () => [], crewTakenOff: () => false },
      unconfirmedStart: targetRow => pool.unconfirmedStart(targetRow),
    }, () => undefined);
  };
  assert.deepEqual(checkProtected("timeout", "occ-hang"), { refused: "only the named director can stop an orchestrator" });
  // Case 2: replied sessionless start overrides identity.role="lane" with "orchestrator" in reply and protects it.
  mode = "reply";
  await relay.relay("source", { ...frame, requestId: "req-reply", name: "lead", orchestrator: true, senderPane: "director-pane" }, new AbortController().signal);
  assert.equal(pool.unconfirmedStart(feedRow("reply", "occ-reply"))?.role, "orchestrator");
  assert.deepEqual(checkProtected("reply", "occ-reply"), { refused: "only the named director can stop an orchestrator" });
});

void test("a director's fresh start is recorded before its brief and a resume is not recorded", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const order: string[] = [];
  const { options, requesters } = harness();
  const input = options.input;
  const relay = new SpawnRelay({ ...options, director: director(order), input: { ...input,
    handleClientMessage: (...args) => { order.push("briefed"); return input.handleClientMessage(...args); } } });
  const reply = await relay.relay("source", { ...frame, orchestrator: true, senderPane: "director-pane" }, new AbortController().signal);
  assert.partialDeepStrictEqual(reply, { outcome: "started", orchestratorRole: "set" });
  assert.deepEqual([order, requesters[0]?.orchestrator], [["recorded", "briefed"], true]);
  order.length = 0;
  await relay.relay("source", { ...frame, requestId: "again", resumeSessionId: "session", senderPane: "director-pane" }, new AbortController().signal);
  assert.deepEqual(order, ["briefed"]);
});

void test("the relay marks its first session prompt as a kickoff", async () => {
  const { options } = harness();
  const normalInput = options.input;
  let kickoff: unknown;
  const relay = new SpawnRelay({ ...options, input: {
    ...normalInput,
    handleClientMessage: (...args) => {
      kickoff = args[9];
      return normalInput.handleClientMessage(...args);
    },
  } });
  assert.equal((await relay.relay("source", frame, new AbortController().signal)).outcome, "started");
  assert.partialDeepStrictEqual(kickoff, { kickoff: true });
});

void test("a relayed caller reads a Gemini gateway refusal without a request number", async () => {
  const { options } = harness();
  const { nodeId, ...request } = frame;
  for (const [message, expected] of [
    ["Gemini gateway port not ready.", "Gemini gateway port not ready."],
    ["Cairn could not write agy's gateway settings.", "Cairn could not write agy's gateway settings."],
    ["Harborwall could not write agy's gateway settings.", "Harborwall could not write agy's gateway settings."],
    ["Update Cairn to use this agy version.", "Update Cairn to use this agy version."],
    ["Update Harborwall to use this agy version.", "Update Harborwall to use this agy version."],
    ["May be open in gem-one.", "May be open in gem-one."],
    ["Installed agy does not list gemini-3.1-flash-lite-preview.", "Installed agy does not list gemini-3.1-flash-lite-preview."],
    ["Agent did not start", "Agent did not start (request=r1)"],
  ] as const) {
    const spawn = { handleManagedMessage: () => Promise.resolve({ type: "error", requestId: "r", code: "spawn-failed", message, dispatch: "request=r1" }) };
    const relay = new SpawnRelay({ ...options, spawn: spawn as never });
    const reply = await relay.relay("source", { ...request, kind: "gemini", profile: null,
      placement: { mode: "explicit", version: "1", nodeId, startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } }, new AbortController().signal);
    assert.partialDeepStrictEqual(reply, { outcome: "refused", message: expected }, message);
  }
});

void test("sidecar admits a Gemini gateway offer and requires its current revision", async context => {
  const { options } = harness();
  const { nodeId, ...request } = frame;
  let route = { label: "Gemini gateway", revision: "a".repeat(64) };
  const world = spawnHarness(nodeId, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  world.capabilities.add("agent.start.attempt");
  world.dispatcher.queue("workspace.create", { outcome: "refused", reason: { code: "profile-unverified" } });
  const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
    launchRouteFor: () => ({ route: "configured", label: route.label }),
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/work" }) },
    placement: { nodes: () => [nodeId], read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) } });
  const relay = new SpawnRelay({ ...options, spawn });
  const placement = { mode: "explicit", version: "1", nodeId, startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
  const signal = new AbortController().signal;
  const launch = { ...request, kind: "gemini", profile: null, placement } as const;
  const reply = await relay.relay("source", launch, signal);
  assert.ok(reply.outcome === "placement" && reply.status === "confirm" && reply.offer !== undefined);
  assert.deepEqual(reply.offer, { nodeId, startId: placement.startId, kind: "gemini", route });

  route = { ...route, revision: "b".repeat(64) };
  const changed = await relay.relay("source", { ...launch, placement: { ...placement, confirmation: reply.offer } }, signal);
  assert.ok(changed.outcome === "placement" && changed.status === "confirm" && changed.offer !== undefined);
  assert.deepEqual(changed.offer.route, route);
  assert.deepEqual(world.dispatcher.actions, []);
  await relay.relay("source", { ...launch, placement: { ...placement, confirmation: changed.offer } }, signal);
  assert.deepEqual(world.dispatcher.actions, ["workspace.create"]);
});

void test("managed relay refuses a stale malformed or unavailable approval before spawn", async () => {
  const identity = approvedProfile;
  const { options, calls, relay: unavailable } = harness();
  const expiry = new AbortController();
  const relay = new SpawnRelay({ ...options, readSpawnProfile: () => Promise.resolve(identity), timeoutSignal: () => expiry.signal });
  const source = new AbortController().signal;
  for (const [profile, code] of [[{ identity: "malformed" }, "profile-malformed"], [{}, "profile-missing"],
    [{ identity: { ...identity, revision: "b".repeat(64) } }, "profile-unverified"]] as const) {
    assert.deepEqual(await relay.relay("source", { ...frame, profile }, source), { relay: 1, outcome: "refused", code, message: "(not dispatched)" });
  }
  assert.deepEqual(await unavailable.relay("source", { ...frame, profile: { identity } }, source),
    { relay: 1, outcome: "refused", code: "profile-unverified", message: "(not dispatched)" });
  const diagnostics: string[] = [];
  const read = createSpawnProfileReader({ approved: () => new Promise(() => undefined) }, () => undefined);
  const stalled = new SpawnRelay({ ...options, readSpawnProfile: read, timeoutSignal: () => expiry.signal, onDiagnostic: error => diagnostics.push(error.message) });
  const reply = stalled.relay("source", { ...frame, profile: { identity } }, source);
  expiry.abort();
  assert.deepEqual(await reply, { relay: 1, outcome: "refused", code: "profile-busy", message: "(not dispatched)" });
  assert.deepEqual(diagnostics, ["Start on target refused: profile read busy"]);
  const cancelledDiagnostics: string[] = [];
  const cancelledRead = createSpawnProfileReader({ approved: () => new Promise(() => undefined) }, () => undefined);
  const cancelledRelay = new SpawnRelay({ ...options, readSpawnProfile: cancelledRead, onDiagnostic: error => cancelledDiagnostics.push(error.message) });
  const cancelled = new AbortController();
  const cancelledReply = cancelledRelay.relay("source", { ...frame, profile: { identity } }, cancelled.signal);
  cancelled.abort();
  await cancelledReply;
  assert.deepEqual(cancelledDiagnostics, []);
  assert.deepEqual(calls, []);
});

void test("an expired relay limit refuses a profile read as busy", async () => {
  const { options, calls } = harness();
  const diagnostics: string[] = [];
  let reads = 0;
  const relay = new SpawnRelay({ ...options, timeoutSignal: () => AbortSignal.abort(),
    readSpawnProfile: () => { reads += 1; return Promise.resolve(approvedProfile); }, onDiagnostic: error => diagnostics.push(error.message) });
  assert.deepEqual(await relay.relay("source", { ...frame, profile: { identity: approvedProfile } }, new AbortController().signal),
    { relay: 1, outcome: "refused", code: "profile-busy", message: "(not dispatched)" });
  assert.equal(reads, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(diagnostics, ["Start on target refused: profile read busy"]);
});

for (const kind of ["claude", "codex"] as const) {
  void test(`a profile-less ${kind} start on a named machine passes the relay after a profile is published`, { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
    const { options, requesters } = harness();
    const relay = new SpawnRelay({ ...options, readSpawnProfile: () => Promise.resolve(approvedProfile) });
    const reply = await relay.relay("source", { ...frame, kind }, new AbortController().signal);
    assert.deepEqual([reply.outcome, "code" in reply ? reply.code : undefined], ["started", undefined]);
    assert.deepEqual(requesters.map(requester => [requester.profile, requester.profileException]), [[null, "unmanaged"]]);
  });
}

function publishedWorld(readSpawnProfile: ReadSpawnProfile, overrides: Partial<Options> = {}, reservations?: LaneReservations) {
  const world = spawnHarness("target", { readSpawnProfile, protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  world.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "daemon-unavailable" } });
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, ...(reservations === undefined ? {} : { reservations }),
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) }, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const relay = new SpawnRelay({ ...harness().options, readSpawnProfile, spawn, ...overrides });
  const create = (): Record<string, unknown> => {
    const index = world.dispatcher.actions.indexOf("workspace.create");
    assert.ok(index >= 0, `No workspace.create in ${JSON.stringify(world.dispatcher.actions)}`);
    return world.dispatcher.payloads[index] as Record<string, unknown>;
  };
  return { world, relay, create };
}
const published: ReadSpawnProfile = () => Promise.resolve(approvedProfile);

const EXPIRED_SCREEN = "Error: account/read failed during TUI bootstrap: PRIVATE-ACCOUNT refresh token was revoked. Please log out and sign\nin again. (code -32603)\ndev@synthetic-mac workspace % ";
async function failedStart(kind: "claude" | "codex", screen: string | undefined) {
  const diagnostics: Error[] = [];
  const reads: unknown[] = [];
  const { relay, world } = publishedWorld(published, {
    onDiagnostic: error => { diagnostics.push(error); },
    observer: { readRecent: (...args) => {
      reads.push(args);
      return screen === undefined ? Promise.reject(new Error("PRIVATE-READ-ERROR")) : Promise.resolve(screen);
    } },
  });
  const reply = await relay.relay("source", { ...frame, kind }, new AbortController().signal);
  return { reply, reads, actions: world.dispatcher.actions, logged: inspect(diagnostics, { depth: null }) };
}

void test("a fresh Codex start that exited on a revoked sign-in names it and leaves its pane open", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { reply, reads, actions, logged } = await failedStart("codex", EXPIRED_SCREEN);
  assert.ok(reply.outcome === "refused");
  assert.equal(reply.code, "codex-sign-in-expired");
  assert.match(reply.message ?? "", /^Codex sign-in expired\. Sign in to Codex on that machine, then start again\. Pane pane-1 was left open\./u);
  assert.equal(reads.length, 1);
  assert.ok(actions.includes("agent.start") && !actions.includes("pane.close"));
  assert.doesNotMatch(JSON.stringify(reply) + logged, /PRIVATE-ACCOUNT|refresh token/u);
});

void test("a failed start keeps today's answer unless its pane shows the expired Codex sign-in", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const [name, kind, screen] of [
    ["Codex still running", "codex", "Please log out and sign in again.\nworking"],
    ["another failure", "codex", "Error: something else\ndev@synthetic-mac workspace % "],
    ["unreadable pane", "codex", undefined],
    ["Claude start", "claude", EXPIRED_SCREEN],
  ] as const) {
    const { reply } = await failedStart(kind, screen);
    assert.notEqual("code" in reply ? reply.code : undefined, "codex-sign-in-expired", name);
    assert.doesNotMatch(JSON.stringify(reply), /Codex sign-in expired/u, name);
  }
});

void test("an unmanaged Claude or Codex relay start reaches workspace.create with a null profile and no exception on the wire", async () => {
  for (const kind of ["claude", "codex"] as const) {
    const { relay, create } = publishedWorld(published);
    await relay.relay("source", { ...frame, kind }, new AbortController().signal);
    const payload = create();
    assert.deepEqual([Object.hasOwn(payload, "profile"), payload.profile, Object.hasOwn(payload, "profileException")], [true, null, false], kind);
  }
});

void test("an unmanaged relay start never reads the published profile, and a profile-bearing start fails closed when it is unavailable", async () => {
  let reads = 0;
  const neverRead: ReadSpawnProfile = () => { reads += 1; return assert.fail("An unmanaged start read the published profile"); };
  for (const kind of ["claude", "codex"] as const) {
    const { relay, create } = publishedWorld(neverRead);
    await relay.relay("source", { ...frame, kind }, new AbortController().signal);
    assert.equal(create().profile, null, kind);
  }
  assert.equal(reads, 0);
  const { relay, world } = publishedWorld(() => Promise.resolve("unavailable"));
  assert.deepEqual(await relay.relay("source", { ...frame, profile: { identity: approvedProfile } }, new AbortController().signal),
    { relay: 1, outcome: "refused", code: "profile-unverified", message: "(not dispatched)" });
  assert.deepEqual(world.dispatcher.actions, []);
});

void test("an unmanaged relay start whose relay signal is already aborted refuses profile-unverified before any workspace", async () => {
  for (const kind of ["claude", "codex"] as const) {
    const { relay, world } = publishedWorld(published, { timeoutSignal: () => AbortSignal.abort() });
    assert.deepEqual(await relay.relay("source", { ...frame, kind }, new AbortController().signal),
      { relay: 1, outcome: "refused", code: "profile-unverified", message: "(not dispatched)" }, kind);
    assert.deepEqual(world.dispatcher.actions, []);
  }
});

void test("a confirmed managed start with no profile refuses profile-unverified and is never marked unmanaged", async context => {
  const { nodeId, ...request } = frame;
  const route = { label: "Own login", revision: "a".repeat(64) };
  const placement = { version: "1", mode: "explicit", nodeId, startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
  const launch = { ...request, workingDirectory: ".", placement: { ...placement, confirmation: { nodeId, startId: placement.startId, kind: request.kind, route } } };
  for (const head of [approvedProfile, "unavailable"] as const) {
    const readSpawnProfile = () => Promise.resolve(head);
    const world = spawnHarness(nodeId, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION, readSpawnProfile });
    world.capabilities.add("agent.start.attempt");
    const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
    context.after(() => reservations.close());
    const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/work" }) }, placement: { nodes: () => [nodeId],
        read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
      startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000 });
    const exceptions: unknown[] = [];
    const relay = new SpawnRelay({ ...harness().options, readSpawnProfile, spawn: {
      handleClientMessage: (...args: Parameters<SpawnHandler["handleClientMessage"]>) => spawn.handleClientMessage(...args),
      handleManagedMessage: (...args: Parameters<SpawnHandler["handleManagedMessage"]>) => {
        exceptions.push(args[1].profileException);
        return spawn.handleManagedMessage(...args);
      },
    } });
    assert.deepEqual(await relay.relay("source", launch, new AbortController().signal),
      { relay: 1, outcome: "placement", status: "reusable", nodeId, message: "profile-unverified (not dispatched)" });
    assert.deepEqual([exceptions, world.dispatcher.actions], [[undefined], []]);
  }
});

void test("a Claude or Codex frame with a null profile on the wire parses as malformed and refuses profile-malformed", async () => {
  const { options, calls } = harness();
  const relay = new SpawnRelay({ ...options, readSpawnProfile: published });
  for (const kind of ["claude", "codex"] as const) {
    const parsed = parseConnectorFrame(JSON.stringify({ ...frame, kind, profile: null })) as ConnectorAgentSpawnFrame;
    assert.deepEqual([parsed.type, "placement" in parsed, parsed.profile, await relay.relay("source", parsed, new AbortController().signal)],
      [frame.type, false, { identity: "malformed" }, { relay: 1, outcome: "refused", code: "profile-malformed", message: "(not dispatched)" }], kind);
  }
  assert.deepEqual(calls, []);
});

void test("profile-less Muse, Gemini and resume relay starts keep their own profile exception", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, requesters } = harness();
  const relay = new SpawnRelay({ ...options, readSpawnProfile: published });
  const resumeSessionId = "11111111-1111-4111-8111-111111111111";
  for (const [launch, exception] of [[{ ...frame, kind: "muse", profile: null }, "muse"], [{ ...frame, kind: "gemini", profile: null }, "gemini"],
    [{ ...frame, kind: "claude", resumeSessionId }, "relay-resume"], [{ ...frame, resumeSessionId }, "resume"]] as const) {
    assert.equal((await relay.relay("source", launch, new AbortController().signal)).outcome, "started", exception);
    assert.deepEqual([requesters.at(-1)?.profile, requesters.at(-1)?.profileException, requesters.at(-1)?.fromLane], [null, exception, true]);
  }
});

void test("a matching profile on a named-machine start reaches workspace.create with the verified identity", async () => {
  for (const kind of ["claude", "codex"] as const) {
    const { relay, create } = publishedWorld(published);
    await relay.relay("source", { ...frame, kind, profile: { identity: approvedProfile } }, new AbortController().signal);
    assert.deepEqual(create().profile, { harness: kind, identity: approvedProfile }, kind);
  }
});

void test("with no published profile a profile-less start still passes and a profile-bearing start still refuses", async () => {
  const unpublished: ReadSpawnProfile = () => Promise.resolve(null);
  const passing = publishedWorld(unpublished);
  await passing.relay.relay("source", frame, new AbortController().signal);
  assert.equal(passing.create().profile, null);
  const refusing = publishedWorld(unpublished);
  assert.deepEqual(await refusing.relay.relay("source", { ...frame, profile: { identity: approvedProfile } }, new AbortController().signal),
    { relay: 1, outcome: "refused", code: "profile-unverified", message: "(not dispatched)" });
  assert.deepEqual(refusing.world.dispatcher.actions, []);
});

void test("a ticketed Claude or Codex start on a named machine passes with a published profile and still reserves an attempt", async context => {
  for (const kind of ["claude", "codex"] as const) {
    const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("Capacity policy is disabled"));
    context.after(() => reservations.close());
    const { relay, world, create } = publishedWorld(published, {}, reservations);
    world.capabilities.add("agent.start.attempt");
    world.offered.add("agent.start.attempt");
    await relay.relay("source", { ...frame, kind, ticket: "CAI-6093" }, new AbortController().signal);
    const payload = create();
    assert.deepEqual([payload.profile, typeof payload.attemptId], [null, "string"], kind);
  }
});

void test("a command line start names itself, the machine it came from and the verified agent in the named pane", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, requesters } = harness();
  options.senders = { deliveryIdLength: 12, agentInPane: () => "unread", bindStart: () => undefined,
    agentNameInPane: (node, pane) => `${node}/${pane}` };
  await new SpawnRelay(options).relay("source", { ...frame, ticket: "CAI-1", senderPane: "pane" }, new AbortController().signal);
  assert.deepEqual([requesters[0]!.source, requesters[0]!.ticket], [{ via: "command", machine: "source", agent: "source/pane" }, "CAI-1"]);
});

void test("a sessionless start receives one prompt and releases its transferred lease", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { relay, leases, calls } = harness(undefined, null);
  assert.equal((await relay.relay("source", frame, new AbortController().signal)).outcome, "started");
  assert.partialDeepStrictEqual(calls[1]!.message, { type: "occurrence.keys", data: `${frame.firstPrompt}\nNo parent orchestrator\r` });
  assert.deepEqual(leases.heldLeases(), []);
});
void test("the relay prefers the source parent, falls back to the target and names both on refusal", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { options, state, calls } = harness(undefined, "session", { ...spawned, parentAgentId: "right",
    parentRef: { kind: "name", node: "source", value: "crew-orch" } });
  const sourceParent = { nodeId: "source", message: { ...state("parent-source", "waiting"), name: "display label", agentName: "parent", agentId: "right" } };
  const targetParent = { nodeId: "target", message: { ...state("parent-target", "waiting"), name: "parent", agentName: "parent", agentId: "target-parent" } };
  options.feed.getRoster = () => [sourceParent, targetParent];
  const relay = new SpawnRelay(options);
  assert.equal((await relay.relay("source", { ...frame, parentName: "parent" }, new AbortController().signal)).outcome, "started");
  assert.partialDeepStrictEqual(calls[0]!.message, { parentAgentId: "right", parentNodeId: "source" });
  assert.equal((calls[1]!.message as SessionPromptMessage).prompt, `${frame.firstPrompt}\nDONE report parent unverified`);
  options.feed.getRoster = () => [targetParent, { ...targetParent, nodeId: "other", message: { ...targetParent.message, agentName: "gone" } }];
  assert.equal((await relay.relay("source", { ...frame, parentName: "parent" }, new AbortController().signal)).outcome, "started");
  assert.partialDeepStrictEqual(calls[2]!.message, { parentAgentId: "target-parent", parentNodeId: "target" });
  assert.deepEqual(await relay.relay("source", { ...frame, parentName: "gone" }, new AbortController().signal),
    { relay: 1, outcome: "refused", code: "parent-not-found", message: "Searched machines source and target (not dispatched)" });
  assert.equal(calls.length, 4);
  const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const { nodeId, ...launch } = frame;
  const route = { label: "Own login", revision: "a".repeat(64) };
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: spawnHarness().port, reservations,
    parentRoster: () => [{ nodeId, agentId: "target-parent", name: "parent", role: "orchestrator", parentAgentId: null }],
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
    placement: { nodes: () => [nodeId], read: (_nodeId, kind) => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0",
      route: kind === "muse" ? { ...route, label: "Muse gateway" } : kind === "gemini" ? { ...route, label: "Gemini gateway" } : route }) } });
  const managed = new SpawnRelay({ ...options, spawn });
  const placement = { mode: "explicit", version: "1", nodeId, startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } as const;
  assert.partialDeepStrictEqual(await managed.relay("source", { ...launch, placement, parentName: "parent" }, new AbortController().signal),
    { outcome: "placement", status: "confirm", offer: { nodeId } });
  for (const [kind, label, startId] of [["gemini", "Gemini gateway", "1d64dda8-17ab-4b62-85d7-726fb7ad7261"],
    ["muse", "Muse gateway", "3d64dda8-17ab-4b62-85d7-726fb7ad7261"]] as const) {
    await context.test(`a managed ${kind} start is offered its gateway`, async () => {
      const request = { ...launch, kind, profile: null, name: `${kind}-worker`, parentName: "parent" };
      const preview = await managed.relay("source", { ...request, placement: { ...placement, startId } }, new AbortController().signal);
      assert.ok(preview.outcome === "placement" && preview.status === "confirm" && preview.offer !== undefined, JSON.stringify(preview));
      assert.equal(preview.offer.route.label, label);
    });
  }
  assert.deepEqual(await managed.relay("source", { ...launch, placement, parentName: "gone" }, new AbortController().signal),
    { relay: 1, outcome: "refused", code: "parent-not-found", message: "Searched machines source and target (not dispatched)" });
  options.feed.getRoster = () => [{ nodeId: "source", message: { ...state("unnamed", "waiting"), name: "unnamed agent (pane)" } }];
  assert.equal((await relay.relay("source", { ...frame, parentName: "unnamed agent (pane)" }, new AbortController().signal)).outcome, "refused");
  assert.equal((await relay.relay("source", { ...frame, parentName: "display label" }, new AbortController().signal)).outcome, "refused");
});
void test("a relayed parent name never attaches a lane to a plain terminal's agent", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, state, calls } = harness();
  options.feed.getRoster = () => [{ nodeId: "source", message: { ...state("parent-source", "waiting"), agentName: "parent" } }];
  const relay = new SpawnRelay({ ...options, parentAllowed: () => false });
  assert.deepEqual(await relay.relay("source", { ...frame, parentName: "parent" }, new AbortController().signal),
    { relay: 1, outcome: "refused", code: "parent-not-found", message: "Searched machines source and target (not dispatched)" });
  assert.equal(calls.length, 0);
});

void test("a named parent search ends with a retry line at a searched machine whose feed is down", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { options, state, calls } = harness(undefined, "session", { ...spawned, parentAgentId: "target-parent" });
  const parent = (nodeId: string, agentId: string) => ({ nodeId, message: { ...state(agentId, "waiting"), agentName: "parent", agentId } });
  const signal = new AbortController().signal;
  const relay = new SpawnRelay(options);
  const feeds = (source: boolean, target: boolean, third = true) =>
    () => new Map([["source", source], ["target", target], ["third-machine", third]]);
  type RosterRow = ReturnType<typeof parent> & { absenceObserved?: boolean };
  const setRoster = (roster: readonly RosterRow[], incomplete?: string) => {
    options.feed.getRoster = ({ completedOnly = false } = {}) => completedOnly
      ? roster.filter(row => row.nodeId !== incomplete && !row.absenceObserved)
      : roster;
  };
  const absenceProvenFor = options.feed.absenceProvenFor;
  for (const { label, available, roster, request, reply, unproven, incomplete } of [
    { label: "reopened source awaiting its roster hides its parent", available: feeds(true, true), unproven: "source", incomplete: "source",
      roster: [parent("target", "target-parent")], request: { ...frame, parentName: "parent" }, reply: "source feed unavailable; retry (not dispatched)" },
    { label: "a source parent marked absent cannot decide the search", available: feeds(true, true), unproven: "source",
      roster: [{ ...parent("source", "source-parent"), absenceObserved: true }, parent("target", "target-parent")],
      request: { ...frame, parentName: "parent" }, reply: "source feed unavailable; retry (not dispatched)" },
    { label: "a saved machine with an open feed and unproven absence refuses", available: feeds(true, true), unproven: "third-machine",
      roster: [parent("source", "source-parent")], request: { ...frame, parentName: "parent", parentNode: "third-machine" },
      reply: "third-machine feed unavailable; retry (not dispatched)" },
    { label: "source down hides its parent", available: feeds(false, true), roster: [parent("target", "target-parent")],
      request: { ...frame, parentName: "parent" }, reply: "source feed unavailable; retry (not dispatched)" },
    { label: "saved machine down", available: feeds(true, true, false), roster: [parent("source", "source-parent")],
      request: { ...frame, parentName: "parent", parentNode: "third-machine" }, reply: "third-machine feed unavailable; retry (not dispatched)" },
    { label: "source and target down, no rows", available: feeds(false, false), roster: [],
      request: { ...frame, parentName: "parent" }, reply: "source feed unavailable; retry (not dispatched)" },
  ]) {
    setRoster(roster, incomplete);
    options.feed.availability = available;
    options.feed.absenceProvenFor = nodeId => nodeId !== unproven && absenceProvenFor(nodeId);
    calls.length = 0;
    assert.deepEqual(await relay.relay("source", request, signal), { relay: 1, outcome: "refused", code: "parent-not-found", message: reply }, label);
    assert.deepEqual(calls, [], label);
  }

  for (const { label, available, roster, node, unproven } of [
    { label: "the source parent is listed while an unrelated absence is unproven", available: feeds(true, true), unproven: "source",
      roster: [parent("target", "target-parent"), parent("source", "source-parent")], node: "source" },
    { label: "an incomplete machine outside the search is ignored", available: feeds(true, true), unproven: "third-machine",
      roster: [parent("target", "target-parent")], node: "target" },
    { label: "every feed up, the source holds the name", available: feeds(true, true), roster: [parent("target", "target-parent"), parent("source", "source-parent")], node: "source" },
    { label: "every feed up, only the target holds the name", available: feeds(true, true), roster: [parent("target", "target-parent")], node: "target" },
    { label: "the source holds the name, so a down target is never searched", available: feeds(true, false), roster: [parent("source", "source-parent")], node: "source" },
  ]) {
    setRoster(roster);
    options.feed.availability = available;
    options.feed.absenceProvenFor = nodeId => nodeId !== unproven && absenceProvenFor(nodeId);
    calls.length = 0;
    assert.equal((await relay.relay("source", { ...frame, parentName: "parent" }, signal)).outcome, "started", label);
    assert.partialDeepStrictEqual(calls[0]!.message, { parentAgentId: `${node}-parent`, parentNodeId: node });
  }

  const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const { nodeId, ...launch } = frame;
  const route = { label: "Own login", revision: "a".repeat(64) };
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: spawnHarness().port, reservations,
    parentRoster: () => [{ nodeId, agentId: "target-parent", name: "parent", role: "orchestrator", parentAgentId: null }],
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
    placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) } });
  options.feed.getRoster = () => [parent("target", "target-parent")];
  options.feed.availability = feeds(false, true);
  const placement = { mode: "explicit", version: "1", nodeId, startId: "4f1c2b7e-9a3d-4e56-8b21-0c9d7e6f5a43" } as const;
  assert.deepEqual(await new SpawnRelay({ ...options, spawn }).relay("source", { ...launch, placement, parentName: "parent" }, signal),
    { relay: 1, outcome: "refused", code: "parent-not-found", message: "source feed unavailable; retry (not dispatched)" });
});
void test("a qualified resume uses its third-machine parent and refuses when only namesakes are live", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const parentName = "crew-orch";
  const parentNode = "third-machine";
  const resumed = { ...frame, resumeSessionId: "11111111-1111-4111-8111-111111111111", parentName, parentNode };
  const { relay, options, state, calls } = harness(undefined, "session", { ...spawned, groupingStatus: "grouped",
    parentAgentId: "saved-parent", parentRef: { kind: "name", node: parentNode, value: parentName } });
  const parent = (nodeId: string, agentId: string) => ({ nodeId, message: { ...state(agentId, "waiting"), agentName: parentName, agentId } });
  const namesakes = [parent("source", "source-parent"), parent("target", "target-parent"), parent("other", "other-parent")];
  const signal = new AbortController().signal;
  options.feed.getRoster = () => [parent(parentNode, "saved-parent"), ...namesakes];
  assert.equal((await relay.relay("source", resumed, signal)).outcome, "started");
  assert.partialDeepStrictEqual(calls.map(call => call.message), [
    { type: "agent.spawn", resumeSessionId: resumed.resumeSessionId, parentAgentId: "saved-parent", parentNodeId: parentNode },
    { type: "session.prompt", prompt: `${frame.firstPrompt}\nDONE report parent {"name":"crew-orch","machine":"third-machine"}` },
  ]);

  calls.length = 0;
  options.feed.getRoster = () => namesakes;
  assert.partialDeepStrictEqual(await relay.relay("source", resumed, signal), { outcome: "refused", code: "parent-not-found" });
  assert.deepEqual(calls, []);
});

void test("the real spawn handler keeps its preflights and fences create after source revocation", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const world = spawnHarness();
  const { options, state } = harness();
  const parent = { nodeId: "source", name: "crew-orch", agentId: "parent", parentAgentId: null, role: "orchestrator" as const };
  options.feed.getRoster = () => [{ nodeId: parent.nodeId, message: { ...state("parent", "waiting"), agentName: parent.name, agentId: parent.agentId } }];
  for (const [mode, pairs, code, parentName] of [["offline", 0, "machine-not-connected"], ["bypass", 0, "validation-failed"],
    ["revoke", 32_756, "machine-not-connected"], ["oversize", 32_756, "validation-failed"],
    ["revoke", 32_738, "machine-not-connected", parent.name], ["oversize", 32_738, "validation-failed", parent.name]] as const) {
    const source = new AbortController();
    const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => mode !== "offline" }, port: world.port,
      parentRoster: () => [parent], supportsQualifiedGrouping: () => true, bypassFor: () => "not-allowed", startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
      directoryResolver: { resolve: (_node, path) => { source.abort(); return Promise.resolve({ absolutePath: path }); } } });
    const result = await new SpawnRelay({ ...options, spawn }).relay("source", { ...frame, parentName, firstPrompt: pairs === 0 ? frame.firstPrompt : "é".repeat(pairs) + (mode === "oversize" ? "x" : ""), ...(mode === "bypass" ? { permissionMode: "bypass" as const } : {}) }, source.signal);
    assert.partialDeepStrictEqual(result, { outcome: "refused", code,
      ...(mode === "oversize" ? { message: "Kickoff exceeds the 64 KiB input limit (not dispatched)" } : {}) });
  }
  assert.deepEqual(world.dispatcher.actions, []);
});

void test("a relay reservation refusal survives the wire with its pre-send dispatch detail", async context => {
  const { options } = harness();
  const world = spawnHarness("target");
  const reservations = LaneReservations.open(":memory:", { ceilings: { target: 1 }, loadAllowsStart: () => true },
    () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const claim = reservations.claim(frame, { ownerId: "node:source", admissionOwner: "node:source" });
  assert.ok(claim !== undefined && "finish" in claim);
  context.after(() => claim.finish());
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000 });
  const reply = await new SpawnRelay({ ...options, spawn }).relay("source", frame, new AbortController().signal);
  assert.partialDeepStrictEqual(parseSpawnRelayReply(JSON.stringify(reply)),
    { outcome: "refused", code: "spawn-failed", message: "Start already pending (not dispatched)" });
  assert.deepEqual(world.dispatcher.actions, []);
});

void test("managed relay replay keeps the stored profile refusal request ID", async context => {
  const { options } = harness();
  const { nodeId, ...request } = frame;
  const route = { label: "Own login", revision: "a".repeat(64) };
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: route.revision };
  const world = spawnHarness(nodeId, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  world.capabilities.add("agent.start.attempt");
  world.dispatcher.queue("workspace.create", { outcome: "refused", reason: { code: "profile-unverified" } });
  const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  context.after(() => reservations.close());
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/work" }) }, placement: { nodes: () => [nodeId],
      read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000 });
  const relay = new SpawnRelay({ ...options, spawn, readSpawnProfile: () => Promise.resolve(identity) });
  const signal = new AbortController().signal;
  const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
  const placement = { version: "1", mode: "explicit", nodeId, startId } as const;
  const launch = { ...request, workingDirectory: ".", profile: { identity }, placement };
  const confirmation = { nodeId, startId, kind: request.kind, route };
  const message = "profile-unverified (request=spawn-request-1)";
  assert.deepEqual(await relay.relay("source", { ...launch, placement: { ...placement, confirmation } }, signal),
    { relay: 1, outcome: "placement", status: "consumed", nodeId, message });
  const replay = await relay.relay("source", { ...launch, requestId: "replay" }, signal);
  // Test contract corrected because: a persisted no-write refusal allows the CLI to clear its journal.
  assert.deepEqual(parseSpawnRelayReply(JSON.stringify(replay)), { relay: 1, outcome: "placement", status: "replay", nodeId, message, ended: true });
  assert.deepEqual(world.dispatcher.actions, ["workspace.create"]);
});

void test("a managed Codex start that exited on an expired sign-in is refused by name", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { nodeId, ...request } = { ...frame, kind: "codex" as const };
  const route = { label: "Own login", revision: "a".repeat(64) };
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: route.revision };
  const world = spawnHarness(nodeId, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  for (const capabilities of [world.capabilities, world.offered]) capabilities.add("agent.start.attempt");
  world.dispatcher.queue("workspace.create", { outcome: "ok", result: {
    paneId: "pane-1", terminalId: "terminal-1", workspaceId: "workspace-1", profileReceipt: identity.epoch,
  } });
  world.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "daemon-unavailable" } });
  world.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "bound", start: "revoked",
    pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" } } });
  const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  context.after(() => reservations.close());
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
    readStartAttempt: (node, id, revoke) => world.port.recoverAttempt(node, id, revoke),
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/work" }) }, placement: { nodes: () => [nodeId],
      read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000 });
  const relay = new SpawnRelay({ ...harness().options, spawn, readSpawnProfile: () => Promise.resolve(identity),
    observer: { readRecent: () => Promise.resolve(EXPIRED_SCREEN) } });
  const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
  const confirmation = { nodeId, startId, kind: request.kind, route };
  const reply = await relay.relay("source", { ...request, workingDirectory: ".", profile: { identity },
    placement: { version: "1", mode: "explicit", nodeId, startId, confirmation } }, new AbortController().signal);
  assert.ok(reply.outcome === "refused", JSON.stringify(reply));
  assert.equal(reply.code, "codex-sign-in-expired");
  assert.match(reply.message ?? "", /Pane pane-1 was left open\./u);
});

void test("managed relay returns an unreadable MCP list, another Codex version or a recorded folder as a refusal", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { nodeId, ...request } = frame;
  const route = { label: "Own login", revision: "a".repeat(64) };
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: route.revision };
  for (const [reason, expected] of [
    [{ code: "mcp-list-unavailable", cause: "Codex MCP server list timed out" }, /Codex MCP server list timed out/u],
    [{ code: "claude-never-opened" }, /was never opened on/u],
    [{ code: "claude-signed-out" }, /is not signed in on/u],
    // packages/cli/test/lane-placement.test.mts injects this same reply to check its printed line and journal.
    [{ code: "codex-version-mismatch", requiredVersion: "0.175.0", found: "0.174.0" },
      { relay: 1, outcome: "refused", code: "codex-version-mismatch", message: "Codex 0.175.0 or newer required, found 0.174.0. (request=spawn-request-3)" }],
    [{ code: "session-not-found", lastFolder: "/srv/work/elsewhere" },
      { relay: 1, outcome: "refused", code: "session-not-found",
        message: "Conversation is recorded in /srv/work/elsewhere on target. (request=spawn-request-3)" }],
  ] as const) {
    const world = spawnHarness(nodeId, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
    for (const capabilities of [world.capabilities, world.offered]) capabilities.add("agent.start.attempt");
    world.dispatcher.queue("workspace.create", { outcome: "ok", result: {
      paneId: "pane-1", terminalId: "terminal-1", workspaceId: "workspace-1", profileReceipt: identity.epoch,
    } });
    world.dispatcher.queue("agent.start", { outcome: "refused", reason });
    world.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "bound", start: "revoked",
      pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" } } });
    const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
    context.after(() => reservations.close());
    const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
      readStartAttempt: (node, id, revoke) => world.port.recoverAttempt(node, id, revoke),
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/work" }) }, placement: { nodes: () => [nodeId],
        read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
      startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000 });
    const relay = new SpawnRelay({ ...harness().options, spawn, readSpawnProfile: () => Promise.resolve(identity) });
    const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
    const confirmation = { nodeId, startId, kind: request.kind, route };
    const reply = await relay.relay("source", { ...request, workingDirectory: ".", profile: { identity },
      placement: { version: "1", mode: "explicit", nodeId, startId, confirmation } }, new AbortController().signal);
    assert.partialDeepStrictEqual(parseSpawnRelayReply(JSON.stringify(reply)), { outcome: "refused", code: reason.code }, JSON.stringify(reply));
    if (expected instanceof RegExp) assert.match("message" in reply ? reply.message ?? "" : "", expected);
    else assert.deepEqual(reply, expected);
    assert.ok(world.dispatcher.actions.includes("agent.start"));
  }
});

void test("managed relay sends no brief on a Gemini model mismatch, marks unproved runs non-reusable with their pane, and keeps the refusal after a connector restart", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const nodeId = "target";
  const route = { label: "Gemini gateway", revision: "a".repeat(64) };
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: route.revision };
  const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
  const geminiRequest = {
    ...frame, kind: "gemini" as const, model: "gemini-3.1-flash-lite-preview", workingDirectory: ".",
    profile: { identity },
    placement: { version: "1" as const, mode: "explicit" as const, nodeId, startId, confirmation: { nodeId, startId, kind: "gemini" as const, route } },
  };
  for (const scenario of [
    { name: "ended", start: { outcome: "refused" as const, reason: { code: "gemini-model-mismatch" as const, requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true } }, withAttempt: true, expectedOutcome: "refused" as const },
    { name: "unproved", start: { outcome: "refused" as const, reason: { code: "gemini-model-mismatch" as const, requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false } }, withAttempt: false, expectedOutcome: "placement" as const },
    { name: "restarted", start: { outcome: "unknown" as const, cause: "connector restarted" }, withAttempt: true, expectedOutcome: "refused" as const },
    { name: "unlisted", start: { outcome: "refused" as const, reason: { code: "launch-precondition-failed" as const,
      cause: "Installed agy does not list gemini-3.1-flash-lite-preview." } }, withAttempt: true, expectedOutcome: "refused" as const },
  ]) {
    const world = spawnHarness(nodeId, {
      managedRouteFor: () => route,
      geminiRouteFor: () => ({ route: "configured", label: "Gemini gateway" }),
      protocolFor: () => CONNECTOR_PROTOCOL_VERSION,
    });
    for (const capabilities of [world.capabilities, world.offered]) capabilities.add("agent.start.attempt");
    world.dispatcher.queue("workspace.create", { outcome: "ok", result: {
      paneId: "pane-1", terminalId: "terminal-1", workspaceId: "workspace-1", profileReceipt: identity.epoch,
    } });
    world.dispatcher.queue("agent.start", scenario.start);
    world.dispatcher.onDispatch = (action) => {
      if (action === "agent.start.attempt" && scenario.withAttempt) {
        const attemptId = (world.dispatcher.payloads.at(-1) as Readonly<{ attemptId: string }>).attemptId;
        world.dispatcher.queue("agent.start.attempt", {
          outcome: "ok",
          result: {
            kind: "bound", start: "consumed",
            pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
            receipt: { result: { paneId: "pane-1", agentId: "terminal-1", sessionId: null } },
            settlement: scenario.name === "unlisted" ? { kind: "no-write", attemptId } : {
              kind: "model-mismatch", attemptId,
              requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true,
            },
          },
        });
      }
    };
    const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
    context.after(() => reservations.close());
    const spawn = new SpawnHandler({
      accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
      readStartAttempt: (node, id, revoke) => world.port.recoverAttempt(node, id, revoke),
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/work" }) },
      placement: { nodes: () => [nodeId], read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
      startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
    });
    const relay = new SpawnRelay({ ...harness().options, spawn, readSpawnProfile: () => Promise.resolve(identity) });
    const reply = await relay.relay("source", geminiRequest, new AbortController().signal);
    assert.equal(reply.outcome, scenario.expectedOutcome, `${scenario.name}: ${JSON.stringify(reply)}`);
    if (scenario.name === "unlisted") {
      assert.partialDeepStrictEqual(reply, { outcome: "refused", code: "gemini_refused" });
      assert.match("message" in reply ? reply.message ?? "" : "", /^Installed agy does not list gemini-3\.1-flash-lite-preview\./u);
    } else {
      assert.match("message" in reply ? reply.message ?? "" : "", /Gemini 4 Neon \(High\)/u, scenario.name);
    }
    assert.match("message" in reply ? reply.message ?? "" : "", /gemini-3\.1-flash-lite-preview/u, scenario.name);
    if (scenario.name === "unproved") {
      assert.equal("message" in reply ? reply.message : "", "agy ran Gemini 4 Neon (High) instead of gemini-3.1-flash-lite-preview. It still runs in pane pane-1; close that pane. (request=spawn-request-3)");
    }
    assert.equal(world.dispatcher.actions.includes("agent.prompt"), false, scenario.name);
    assert.equal(world.dispatcher.actions.includes("pane.send_input"), false, scenario.name);
  }
});

void test("a relay cannot take over another owner's lease", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { relay, leases, calls } = harness();
  leases.claim({ nodeId: "target", sessionId: "session" }, "other-owner", "other-request");
  assert.equal((await relay.relay("source", frame, new AbortController().signal)).outcome, "started-not-delivered");
  assert.equal(calls.length, 1);
  assert.equal(leases.heldLeases()[0]!.ownerId, "other-owner");
  leases.release({ nodeId: "target", sessionId: "session" }, "other-owner", leases.heldLeases()[0]!.epoch, "other-request");
});

void test("a pending remote start timeout reports the pane that remains open", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  let now = 0;
  const timers = new Map<() => void, number>();
  const clock = () => now;
  const timer = (callback: () => void, milliseconds: number) => { timers.set(callback, now + milliseconds); return () => { timers.delete(callback); }; };
  const world = spawnHarness("target", { clock, timer, createdEntryLifetimeMs: 60_000 });
  world.dispatcher.pause("agent.start");
  const entered = Promise.withResolvers<void>();
  world.dispatcher.onDispatch = action => { if (action === "agent.start") entered.resolve(); };
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) }, startTimeoutMs: 60_000, readinessTimeoutMs: 30_000, daemonCallTimeoutMs: 10_000, clock, timer });
  const { options } = harness();
  const diagnostics: string[] = [];
  const result = new SpawnRelay({ ...options, spawn, onDiagnostic: error => diagnostics.push(error.message) }).relay("source", frame, new AbortController().signal);
  await entered.promise;
  now = 60_000;
  for (const [callback, due] of [...timers]) if (due <= now) { timers.delete(callback); callback(); }
  const reply = await result;
  world.dispatcher.resume("agent.start");
  const message = "Starting agent lane on machine target timed out within the 60000ms spawn budget; start still pending, so pane pane-1 was left open. (request=spawn-request-3)";
  assert.deepEqual(reply, { relay: 1, outcome: "delivery-unconfirmed", nodeId: "target", paneId: "pane-1", code: "spawn-failed", message });
  assert.deepEqual(diagnostics.map(line => JSON.parse(line) as unknown), [{ action: "spawn-relay-start-failed", source: "source", target: "target", kind: "codex", paneId: "pane-1", code: "spawn-failed", message }]);
  assert.equal(world.dispatcher.actions.includes("pane.close"), false);
});

void test("a fenced launch closes its empty pane and reports a safe retry", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const world = spawnHarness("target", { protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  world.capabilities.add("agent.start.attempt");
  world.offered.add("agent.start.attempt");
  const reservations = LaneReservations.open(":memory:", { ceilings: { target: 1 }, loadAllowsStart: () => true },
    () => ({ nodes: { target: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  try {
    world.dispatcher.queue("agent.start", { outcome: "unknown" });
    world.dispatcher.onDispatch = action => {
      if (action !== "agent.start") return;
      const { attemptId } = world.dispatcher.payloads[0] as { attemptId: string };
      const pane = { paneId: "pane-1", terminalId: "terminal-1", workspaceId: "workspace-1" };
      world.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "bound", start: "consumed", pane,
        settlement: { kind: "fenced", attemptId } } });
    };
    const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
      directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
      startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
    const { options } = harness();
    const reply = await new SpawnRelay({ ...options, spawn }).relay("source", frame, new AbortController().signal);
    assert.deepEqual(reply, { relay: 1, outcome: "refused", code: "agent-not-started", message: "Safe to retry (request=spawn-request-3)" });
    assert.deepEqual(world.dispatcher.actions.slice(-2), ["pane.occupancy", "pane.close"]);
    assert.deepEqual(world.dispatcher.payloads.at(-1), { paneId: "pane-1", requireEmpty: true });
  } finally { reservations.close(); }
});

const museRoute = { label: "Muse gateway", revision: "a".repeat(64) } as const;

type QueuedOutcome = Readonly<Parameters<ReturnType<typeof spawnHarness>["dispatcher"]["queue"]>>;

async function refusedStart(closeFails: boolean | readonly QueuedOutcome[], reason: unknown, request: Extract<ConnectorAgentSpawnFrame, { nodeId: string }> = frame,
  expectedRoute?: SpawnRequester["expectedRoute"], conditionalClose = false) {
  const readSpawnProfile = () => Promise.resolve(request.kind === "muse" ? approvedProfile : null);
  const world = spawnHarness("target", { readSpawnProfile, protocolFor: () => CONNECTOR_PROTOCOL_VERSION,
    managedRouteFor: (_nodeId, kind) => kind === "muse" ? museRoute : undefined });
  world.dispatcher.queue("agent.start", { outcome: "refused", reason });
  if (closeFails === true) world.dispatcher.queue("pane.close", { outcome: "refused", reason: { code: "daemon-unavailable" } });
  if (typeof closeFails !== "boolean") for (const [action, outcome] of closeFails) world.dispatcher.queue(action, outcome);
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) }, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000, conditionalCloseFor: () => conditionalClose });
  const relay = new SpawnRelay({ ...harness().options, readSpawnProfile, spawn: expectedRoute === undefined ? spawn : {
    handleClientMessage: (message, requester = { ownerId: "fixture" }) => spawn.handleClientMessage(message, { ...requester, expectedRoute }),
  } });
  return { reply: await relay.relay("source", request, new AbortController().signal), actions: world.dispatcher.actions, payloads: world.dispatcher.payloads };
}

void test("ordinary relay forwards the ticket to the connector agent start", async () => {
  const { actions, payloads } = await refusedStart(false, { code: "daemon-unavailable" }, { ...frame, ticket: "CAI-6024" });
  const start = actions.indexOf("agent.start");
  assert.ok(start >= 0);
  assert.partialDeepStrictEqual(payloads[start], { ticket: "CAI-6024" });
});

void test("ordinary ticketed starts reserve an attempt without a capacity policy and replay across ticket changes", async context => {
  const world = spawnHarness("target", { protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("Capacity policy is disabled"));
  context.after(() => reservations.close());
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const relay = new SpawnRelay({ ...harness().options, spawn });
  const signal = new AbortController().signal;
  const ticketed = { ...frame, ticket: "CAI-6024" };
  assert.partialDeepStrictEqual(await relay.relay("source", ticketed, signal), {
    outcome: "refused", code: "validation-failed", message: "Machine target cannot act yet because it lacks agent.start.attempt (not dispatched)",
  });
  assert.deepEqual(world.dispatcher.actions, []);

  world.capabilities.add("agent.start.attempt");
  world.offered.add("agent.start.attempt");
  const unticketed = { ...frame, requestId: "unticketed" };
  world.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "daemon-unavailable" } });
  await relay.relay("source", unticketed, signal);
  const unticketedCreate = world.dispatcher.actions.indexOf("workspace.create");
  const unticketedStart = world.dispatcher.actions.indexOf("agent.start");
  assert.ok(unticketedCreate >= 0 && unticketedStart >= 0);
  assert.equal(Object.hasOwn(world.dispatcher.payloads[unticketedCreate] as object, "attemptId"), false);
  assert.equal(Object.hasOwn(world.dispatcher.payloads[unticketedStart] as object, "attempt"), false);

  const from = world.dispatcher.actions.length;
  const pane = { paneId: "pane-2", terminalId: "terminal-2", workspaceId: "workspace-2" };
  world.dispatcher.queue("workspace.create", { outcome: "ok", result: pane });
  world.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "daemon-unavailable" } });
  const first = await relay.relay("source", ticketed, signal);
  const create = world.dispatcher.actions.indexOf("workspace.create", from);
  const start = world.dispatcher.actions.indexOf("agent.start", from);
  assert.ok(create >= 0 && start >= 0, JSON.stringify({ first, actions: world.dispatcher.actions.slice(from) }));
  const { attemptId } = world.dispatcher.payloads[create] as { attemptId?: string };
  assert.ok(attemptId);
  assert.partialDeepStrictEqual(world.dispatcher.payloads[start], { attempt: { id: attemptId, terminalId: pane.terminalId }, ticket: ticketed.ticket });

  const beforeReplay = world.dispatcher.actions.length;
  const replay = await relay.relay("source", ticketed, signal);
  assert.partialDeepStrictEqual(replay, { outcome: "refused", code: "spawn-failed" });
  assert.match("message" in replay ? replay.message ?? "" : "", /agent\.start refused.*\(dispatch unconfirmed\)$/su);
  assert.deepEqual(await relay.relay("source", frame, signal), replay);
  assert.partialDeepStrictEqual(await relay.relay("source", { ...frame, firstPrompt: "different brief" }, signal), {
    outcome: "refused", message: "Start ID already used (not dispatched)",
  });
  assert.equal(world.dispatcher.actions.length, beforeReplay);
});

void test("a retry from another pane is the same start, and no machine is told the pane", async context => {
  const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("Capacity policy is disabled"));
  context.after(() => reservations.close());
  const { relay, world } = publishedWorld(published, {}, reservations);
  world.capabilities.add("agent.start.attempt");
  world.offered.add("agent.start.attempt");
  const signal = new AbortController().signal;
  const ticketed = { ...frame, ticket: "CAI-5979" };
  // The unnamed first start is one that was reserved before starts named their pane.
  await relay.relay("source", ticketed, signal);
  const dispatched = world.dispatcher.actions.length;
  for (const senderPane of ["w1:p1", "w1:p2"]) {
    const retry = await relay.relay("source", { ...ticketed, senderPane }, signal);
    assert.match("message" in retry ? retry.message ?? "" : "", /dispatch unconfirmed/u);
  }
  assert.equal(world.dispatcher.actions.length, dispatched);
  const { options } = harness();
  const seen: string[] = [];
  options.spawn.handleManagedMessage = (message, requester) => {
    seen.push(JSON.stringify([message, requester.admissionPayload]));
    return Promise.resolve({ ...spawned, requestId: message.requestId });
  };
  const { nodeId, ...launch } = frame;
  const managed = { ...launch, placement: { mode: "explicit", version: "1", nodeId, startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } } as const;
  for (const named of [managed, { ...managed, senderPane: "w1:p1" }]) await new SpawnRelay(options).relay("source", named, signal);
  assert.equal(seen[1], seen[0]);
});

void test("a new managed start for a team no workspace has is refused by name before anything is created", async context => {
  const { options, state } = harness();
  const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const route = { label: "Own login", revision: "a".repeat(64) };
  const world = spawnHarness("target", { protocolFor: () => CONNECTOR_PROTOCOL_VERSION, managedRouteFor: () => route, readSpawnProfile: published });
  world.capabilities.add("agent.start.attempt");
  world.offered.add("agent.start.attempt");
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
    startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
    placement: { nodes: () => ["target"], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) } });
  let gone = true;
  const asked: string[] = [];
  const relay = new SpawnRelay({ ...options, spawn, readSpawnProfile: published,
    lacksTeam: team => { asked.push(team); return Promise.resolve(gone); },
    feed: { ...options.feed, subscribe: listener => { listener({ nodeId: "target", message: state("never", "waiting") }); return () => undefined; } },
    timeoutSignal: () => AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS) });
  const signal = new AbortController().signal;
  const { nodeId, ...launch } = frame;
  const placement = { mode: "explicit", version: "1", nodeId, startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } as const;
  const managed = { ...launch, profile: { identity: approvedProfile }, placement, ticket: "ABC-123" };
  assert.deepEqual(await relay.relay("source", managed, signal),
    { relay: 1, outcome: "refused", code: "lane-team-not-connected", message: "No connected Linear workspace has the team ABC (not dispatched)" });
  assert.deepEqual(world.dispatcher.actions, []);

  // A team that goes between the offer and its confirmation is refused with nothing created.
  gone = false;
  const late = { ...managed, requestId: "late", placement: { ...placement, startId: "3d64dda8-17ab-4b62-85d7-726fb7ad7261" } };
  const early = await relay.relay("source", late, signal);
  assert.ok(early.outcome === "placement" && early.offer, JSON.stringify(early));
  gone = true;
  assert.partialDeepStrictEqual(await relay.relay("source", { ...late, placement: { ...late.placement, confirmation: early.offer } }, signal),
    { outcome: "refused", code: "lane-team-not-connected" });
  assert.deepEqual(world.dispatcher.actions, []);
  gone = false;
  const offered = await relay.relay("source", managed, signal);
  assert.ok(offered.outcome === "placement" && offered.offer, JSON.stringify(offered));
  const confirmed = await relay.relay("source", { ...managed, placement: { ...placement, confirmation: offered.offer } }, signal);
  // The host now knows this start: it used the start ID and created the workspace.
  assert.partialDeepStrictEqual(confirmed, { outcome: "placement", status: "consumed" });
  assert.ok(world.dispatcher.actions.includes("workspace.create"));
  gone = true;
  asked.length = 0;
  assert.partialDeepStrictEqual(await relay.relay("source", managed, signal), { outcome: "placement", status: "replay" });
  // A resume, a start without --managed and the host's own start are not checked.
  await relay.relay("source", { ...managed, requestId: "resume", resumeSessionId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261", profile: undefined,
    placement: { ...placement, startId: "1d64dda8-17ab-4b62-85d7-726fb7ad7261" } }, signal);
  await relay.relay("source", { ...frame, requestId: "unmanaged", ticket: "ABC-123" }, signal);
  await relay.relayForHost("source", { ...managed, requestId: "host", placement: { ...placement, startId: "2d64dda8-17ab-4b62-85d7-726fb7ad7261" } },
    {} as never, signal);
  assert.deepEqual(asked, []);
});

void test("a Muse relay start carrying a route other than its gateway's refuses before creating a workspace", async () => {
  const muse = { ...frame, kind: "muse", profile: null } as const;
  const { reply, actions } = await refusedStart(false, { code: "muse-cli-missing" }, muse, { kind: "muse", route: { label: "Own login", revision: "a".repeat(64), native: "muse" } });
  assert.deepEqual(reply, { relay: 1, outcome: "refused", code: "spawn-failed", message: "This machine offers no Muse gateway now (not dispatched)" });
  assert.deepEqual(actions, []);
});

void test("a member refusal whose pane was closed is a refusal with the member's reason and no pane", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const muse = { ...frame, kind: "muse", profile: null } as const;
  const gemini = { ...frame, kind: "gemini", profile: null } as const;
  for (const [request, refusal, reason] of [[frame, "gateway-unreachable", "Model gateway unreachable"],
    [muse, "muse-cli-missing", "Muse is not installed on this machine"],
    [gemini, "gemini-cli-missing", "Antigravity CLI (agy) is not installed on this machine"]] as const) {
    const { reply, actions, payloads } = await refusedStart(false, { code: refusal }, request);
    assert.deepEqual(reply, { relay: 1, outcome: "refused", code: "spawn-failed", message: `${reason} (request=spawn-request-3)` });
    assert.partialDeepStrictEqual(payloads[0], { profile: null });
    const start = payloads[actions.indexOf("agent.start")];
    assert.partialDeepStrictEqual(start, { kind: request.kind });
    assert.equal(Object.hasOwn(start as object, "expectedRoute"), false);
    assert.equal(actions.at(-1), "pane.close");
    assert.throws(() => parseSpawnRelayReply(JSON.stringify({ ...reply, paneId: "pane-1" })), /spawn-relay-invalid-fields/u);
  }
});

void test("a stale-fence start refusal closes its empty pane and names the refusal", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const conditionalClose of [false, true]) {
    const { reply, actions, payloads } = await refusedStart(false, { code: "stale-fence" }, frame, undefined, conditionalClose);
    assert.partialDeepStrictEqual(parseSpawnRelayReply(JSON.stringify(reply)), { outcome: "refused", code: "stale-fence" });
    assert.match("message" in reply ? reply.message ?? "" : "", /stale-fence/u);
    assert.deepEqual(actions.slice(actions.indexOf("agent.start")), ["agent.start", "pane.occupancy", "pane.close"]);
    assert.deepEqual(payloads.at(-1), conditionalClose ? { paneId: "pane-1", requireEmpty: true } : { paneId: "pane-1" });
  }
});

void test("a stale-fence start whose pane is not proven empty, or whose close fails, keeps the pane and is never a fence refusal", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const refused = { outcome: "refused", reason: { code: "daemon-unavailable" } } as const;
  for (const [script, lastAction, line] of [
    [[["pane.occupancy", { outcome: "ok", result: { status: "occupied" } }]], "pane.occupancy", /left open because occupancy is occupied/u],
    [[["pane.occupancy", refused]], "pane.occupancy", /left open because occupancy is unknown/u],
    [[["pane.close", refused]], "pane.close", /close unconfirmed, pane pane-1 is possibly live/u],
  ] as const) {
    const { reply, actions } = await refusedStart(script, { code: "stale-fence" });
    assert.partialDeepStrictEqual(reply, { outcome: "delivery-unconfirmed", code: "spawn-failed", paneId: "pane-1" });
    assert.match("message" in reply ? reply.message ?? "" : "", line);
    assert.equal(actions.at(-1), lastAction);
    assert.equal(actions.filter(action => action === "pane.close").length, lastAction === "pane.close" ? 1 : 0);
  }
});

void test("an unreadable MCP list or another Codex version remains a refusal when pane cleanup fails", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const [reason, line] of [
    [{ code: "mcp-list-unavailable", cause: "Codex MCP server list timed out" }, /Codex MCP server list timed out/u],
    [{ code: "codex-version-mismatch", requiredVersion: "0.175.0", found: "none" }, /^Codex 0\.175\.0 or newer required, found none\./u],
  ] as const) {
    const { reply, actions } = await refusedStart(true, reason);
    assert.partialDeepStrictEqual(parseSpawnRelayReply(JSON.stringify(reply)), { outcome: "refused", code: reason.code });
    assert.match("message" in reply ? reply.message ?? "" : "", line);
    assert.equal(actions.at(-1), "pane.close");
  }
});

void test("an attempted prompt is never resent after an uncertain result", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const uncertain: ServerMessage[] = [
    ...(["delivery-unconfirmed", "internal", "operator-session-required"] as const).map(code => ({ type: "error" as const, requestId: "request", code, message: "uncertain" })),
    { type: "prompt.pending", requestId: "request", sessionId: "session", epoch: 1, waitedMs: 5_000 },
  ];
  for (const answer of uncertain) {
    const { options } = harness();
    let writes = 0;
    options.input.handleClientMessage = (_message, _owner, _late, _delivered, _signal, origin, _takeover, onWrite) => {
      assert.deepEqual(origin, { firstClaudeTerminalId: "agent" });
      onWrite?.(); writes++;
      return Promise.resolve(answer);
    };
    assert.equal((await new SpawnRelay(options).relay("source", { ...frame, kind: "claude" }, new AbortController().signal)).outcome, "delivery-unconfirmed", inspect(answer));
    assert.deepEqual([writes, options.leases.heldLeases()], [1, []]);
  }
});

void test("a brief seen submitted is delivered with no running state", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, leases, listeners } = harness();
  const relayTimeout = new AbortController();
  options.timeoutSignal = () => relayTimeout.signal;
  // A fast turn on a fresh host ends before the feed reports running, so the relay times out without it.
  options.input.handleClientMessage = (_message, _owner, _late, _delivered, _signal, _origin, _takeover, onWrite) => {
    onWrite?.(); queueMicrotask(() => { relayTimeout.abort(); });
    return Promise.resolve({ type: "prompt.accepted", requestId: "request", sessionId: "session", epoch: 1, startedBy: "text" });
  };
  assert.equal((await new SpawnRelay(options).relay("source", frame, new AbortController().signal)).outcome, "started");
  assert.deepEqual([leases.heldLeases(), listeners.size], [[], 0]);
});

void test("a rejected prompt with no write reports started without delivery", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, leases, listeners } = harness();
  options.input.handleClientMessage = () => Promise.resolve({ type: "error", requestId: "request", code: "validation-failed", message: "not written" });
  assert.equal((await new SpawnRelay(options).relay("source", frame, new AbortController().signal)).outcome, "started-not-delivered");
  assert.deepEqual([leases.heldLeases(), listeners.size], [[], 0]);
});

const AUTO_DEFAULT_SCREEN = `Make auto mode your default permission mode?\n❯ Yes, set auto mode as my default permission mode`;

void test("readiness timeout reports only public startup reasons from one pane read", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const [screen, reasonCode] of [
    [AUTO_DEFAULT_SCREEN, "claude-auto-default"],
    [`Claude Code: log in\n${AUTO_DEFAULT_SCREEN}`, "claude-auto-default"],
    ["auto mode on", "startup-unrecognized"],
    ["The conversation discusses auto mode", "startup-unrecognized"],
    ["Do you trust the files in this folder? Yes, I trust this folder", "folder-trust"],
    ["Do you trust the contents of this project?", "folder-trust"],
    ["Do you trust this workspace?\nWorkspace: /tmp/project\n1 Trust and continue\n2 Quit", "folder-trust"],
    ["Detected a custom API key. Do you want to use this key?", "custom-api-key"],
    ["Detected a custom API key. Do you want to use this API key?", "custom-api-key"],
    ["Hooks need review: 3 hooks are new or changed", "hooks-review"],
    ["Hooks need review. Do you trust the files in this folder?", "hooks-review"],
    ["Detected a custom API key. Use this key? Do you trust the files in this folder?", "custom-api-key"],
    ["Welcome to Claude Code! Let's get started.", "claude-onboarding"],
    ["Claude Code: Press Enter to continue", "claude-onboarding"],
    ["Welcome to Claude Code! Choose the text style that looks best with your terminal. Dark mode. Light mode.", "claude-theme-selection"],
    ["Claude Code: Select your theme", "claude-theme-selection"],
    ["Claude Code: Select login method: Claude account or Anthropic Console account", "claude-login"],
    ["Sign in to your Claude account", "claude-login"],
    ["Welcome to Claude Code!", "claude-welcome"],
    ["zsh: command not found: claude", "agent-command-not-found"],
    ["bash: codex: command not found", "agent-command-not-found"],
    ["'claude' is not recognized as an internal or external command", "agent-command-not-found"],
    ["The term 'codex' is not recognized as a name of a cmdlet", "agent-command-not-found"],
    ["dev@synthetic-mac workspace % ", "shell-prompt"],
    ["synthetic-mac:workspace dev$", "shell-prompt"],
    ["PS C:\\synthetic-work>", "shell-prompt"],
    ["Welcome to Codex. Sign in with ChatGPT", "codex-sign-in"],
    ["Sign in with device code", "codex-sign-in"],
    ["OpenAI Codex: Log in to continue", "codex-sign-in"],
    ["dev@synthetic-mac workspace %\nagent is starting", "startup-unrecognized"],
    ["zsh: command not found: unrelated-tool", "startup-unrecognized"],
    ["Unrecognized startup screen", "startup-unrecognized"],
    ["muse --trust-workspace --model muse-wonder-full-1.0\n  Muse Code 1.4.28", "startup-unrecognized"],
    ["", "startup-unrecognized"],
    [undefined, "pane-read-unavailable"],
  ] as const) {
    const { options, calls } = harness();
    const timeout = new AbortController();
    const diagnostics: Error[] = [];
    const reads: unknown[] = [];
    options.timeoutSignal = () => timeout.signal;
    options.feed.subscribe = () => { timeout.abort(); return () => undefined; };
    options.onDiagnostic = (error: Error) => { diagnostics.push(error); };
    options.observer = { readRecent: (...args) => {
      reads.push(args);
      if (screen === undefined) return Promise.reject(new Error("PRIVATE-READ-ERROR"));
      return Promise.resolve(`PRIVATE-PANE-CANARY\n${screen}`);
    } };
    const result = await new SpawnRelay(options).relay("source", frame, new AbortController().signal);
    assert.deepEqual(result, { relay: 1, outcome: "started-not-delivered", nodeId: "target", agentId: "agent", paneId: "pane", occurrenceId: "new", reasonCode });
    assert.deepEqual(reads, [["target", "pane", 80]]);
    assert.equal(calls.length, 1);
    const diagnostic = JSON.parse(diagnostics[0]!.message) as Record<string, unknown>;
    if (reasonCode === "startup-unrecognized") { assert.ok("startupShape" in diagnostic); delete diagnostic.startupShape; }
    assert.deepEqual(diagnostic, { action: "spawn-relay-failed", source: "source", target: "target", kind: "codex", permissionMode: "default", reasonCode });
    assert.doesNotMatch(JSON.stringify(result) + diagnostics.map(error => error.stack).join(""), /PRIVATE-|Unrecognized startup screen|Detected a custom/u);
  }
});

void test("unmatched startup diagnostics emit one bounded shape without pane text", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const noFragments = { claude: false, codex: false, welcome: false, theme: false, login: false, trust: false, apiKey: false, hooks: false, commandNotFound: false };
  const allFragments = { claude: true, codex: true, welcome: true, theme: true, login: true, trust: true, apiKey: true, hooks: true, commandNotFound: true };
  for (const [screen, startupShape] of [
    ["", { lineCount: 0, finalLineClass: "empty", knownFragments: noFragments }],
    ["\n\n", { lineCount: 3, finalLineClass: "empty", knownFragments: noFragments }],
    ["PRIVATE-SECRET-PANE-MARKER", { lineCount: 1, finalLineClass: "text", knownFragments: noFragments }],
    ["PRIVATE-SECRET-PANE-MARKER?\n", { lineCount: 2, finalLineClass: "question", knownFragments: noFragments }],
    ["PRIVATE-SECRET-PANE-MARKER>", { lineCount: 1, finalLineClass: "prompt", knownFragments: noFragments }],
    [Array.from({ length: 90 }, () => "PRIVATE-SECRET-PANE-MARKER").join("\n"), { lineCount: 80, finalLineClass: "text", knownFragments: noFragments }],
    ["Claude Codex welcome theme login trust API key hooks command not found?\nPRIVATE-SECRET-PANE-MARKER", { lineCount: 2, finalLineClass: "text", knownFragments: allFragments }],
    [undefined, undefined],
    [null, undefined],
  ] as const) {
    const { options, calls } = harness();
    const timeout = new AbortController();
    const diagnostics: Error[] = [];
    options.timeoutSignal = () => timeout.signal;
    options.feed.subscribe = () => { timeout.abort(); return () => undefined; };
    options.onDiagnostic = (error: Error) => { diagnostics.push(error); };
    if (screen !== undefined) options.observer = { readRecent: () => screen === null
      ? Promise.reject(new Error("PRIVATE-SECRET-READ-ERROR")) : Promise.resolve(screen) };
    const result = await new SpawnRelay(options).relay("source", frame, new AbortController().signal);
    const reasonCode = startupShape === undefined ? "pane-read-unavailable" : "startup-unrecognized";
    assert.equal(diagnostics.length, 1);
    assert.deepEqual(JSON.parse(diagnostics[0]!.message), { action: "spawn-relay-failed", source: "source", target: "target", kind: "codex", permissionMode: "default", reasonCode,
      ...(startupShape === undefined ? {} : { startupShape }) });
    assert.deepEqual(result, { relay: 1, outcome: "started-not-delivered", nodeId: "target", agentId: "agent", paneId: "pane", occurrenceId: "new", reasonCode });
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify(result) + inspect(diagnostics, { depth: null }), /PRIVATE-|SECRET-/u);
  }
});

void test("a fleet-only waiting reading does not send the first brief or hide the startup diagnosis", async () => {
  const { options, calls, state } = harness();
  const timeout = new AbortController();
  const diagnostics: Error[] = [];
  options.timeoutSignal = () => timeout.signal;
  options.observer = { readRecent: () => Promise.resolve("Unrecognized startup screen") };
  options.onDiagnostic = (error: Error) => { diagnostics.push(error); };
  options.feed.subscribe = (listener, view) => {
    const waiting = state("new", "waiting");
    listener({ nodeId: "target", message: view?.screenOnly === true
      ? { ...waiting, state: "unknown", unknownReason: "prompt-unrecognized" } : waiting });
    timeout.abort();
    return () => undefined;
  };
  const result = await new SpawnRelay(options).relay("source", frame, new AbortController().signal);
  assert.partialDeepStrictEqual(result, { outcome: "started-not-delivered", reasonCode: "startup-unrecognized" });
  assert.deepEqual(calls.map(({ message }) => message.type), ["agent.spawn"]);
  assert.partialDeepStrictEqual(JSON.parse(diagnostics[0]!.message), {
    reasonCode: "startup-unrecognized", startupShape: { lineCount: 1 },
  });
});

void test("startup diagnosis stays bounded and source revocation never reads the pane", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const revoked of [false, true]) {
    const { options, calls } = harness();
    const timeout = new AbortController();
    const readTimeout = new AbortController();
    const source = new AbortController();
    let reads = 0;
    options.timeoutSignal = milliseconds => {
      assert.equal(milliseconds, calls.length === 0 ? 171_000 : 4_000);
      return milliseconds === 4_000 ? readTimeout.signal : timeout.signal;
    };
    options.feed.subscribe = () => { if (revoked) source.abort(); timeout.abort(); return () => undefined; };
    options.observer = { readRecent: () => { reads++; readTimeout.abort(); return new Promise<string>(() => undefined); } };
    const result = await new SpawnRelay(options).relay("source", frame, source.signal);
    assert.equal(result.outcome, "started-not-delivered");
    assert.equal("reasonCode" in result ? result.reasonCode : undefined, revoked ? undefined : "pane-read-unavailable");
    assert.equal(reads, revoked ? 0 : 1);
    assert.equal(calls.length, 1);
  }
});

void test("a timeout after readiness does not diagnose a startup screen", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, state } = harness();
  const timeout = new AbortController();
  let subscriptions = 0;
  let reads = 0;
  options.timeoutSignal = () => timeout.signal;
  options.feed.subscribe = listener => {
    subscriptions++;
    if (subscriptions === 1) listener({ nodeId: "target", message: state("new", "waiting") });
    else timeout.abort();
    return () => undefined;
  };
  options.input.handleClientMessage = () => Promise.resolve({ type: "error", requestId: "request", code: "delivery-unconfirmed", message: "not written" });
  options.observer = { readRecent: () => { reads++; return Promise.resolve("Unrecognized startup screen"); } };
  const result = await new SpawnRelay(options).relay("source", frame, new AbortController().signal);
  assert.equal(result.outcome, "started-not-delivered");
  assert.equal("reasonCode" in result, false);
  assert.equal(reads, 1);
  assert.equal(subscriptions, 2);
});

// Captured from Codex 0.165.0 on a scratch CODEX_HOME holding one untrusted hook (CAI-3866).
const HOOKS_GATE_SCREEN = "  Hooks need review\n  1 hook is new or changed.\n  Hooks can run outside the sandbox after you trust them.\n\n› 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won't run)\n\n  enter confirm · esc skip";
void test("a person-only startup gate ends the start once two reads agree, and a shell prompt keeps waiting", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const folderGate = "Do you trust the files in this folder? Yes, I trust this folder";
  const museWorkspaceGate = "Do you trust this workspace?\nWorkspace: /tmp/project\n1 Trust and continue\n2 Quit";
  const shell = "dev@synthetic-mac workspace % ";
  for (const [screens, earlyReason] of [
    [[AUTO_DEFAULT_SCREEN, AUTO_DEFAULT_SCREEN], "claude-auto-default"],
    [[HOOKS_GATE_SCREEN, HOOKS_GATE_SCREEN], "hooks-review"],
    [[HOOKS_GATE_SCREEN, folderGate, HOOKS_GATE_SCREEN, HOOKS_GATE_SCREEN], "hooks-review"],
    [[museWorkspaceGate, museWorkspaceGate], "folder-trust"],
    [[shell, shell, shell], undefined],
  ] as const) {
    const { options, calls } = harness();
    const timeout = new AbortController();
    const timers = new Set<() => void>();
    let reads = 0;
    let settled = false;
    options.timeoutSignal = milliseconds => milliseconds === 4_000 ? new AbortController().signal : timeout.signal;
    options.schedule = (callback: () => void) => { timers.add(callback); return () => { timers.delete(callback); }; };
    options.feed.subscribe = () => () => undefined;
    options.observer = { readRecent: () => { reads++; return Promise.resolve(screens[Math.min(reads, screens.length) - 1]!); } };
    const result = new SpawnRelay(options).relay("source", frame, new AbortController().signal).finally(() => { settled = true; });
    const step = async () => { await new Promise(setImmediate); const due = [...timers]; timers.clear(); for (const callback of due) callback(); await new Promise(setImmediate); };
    for (let read = 1; read <= screens.length; read++) {
      await step();
      assert.deepEqual([reads, settled], [read, earlyReason !== undefined && read === screens.length]);
    }
    if (!settled) timeout.abort();
    assert.deepEqual(await result, { relay: 1, outcome: "started-not-delivered", nodeId: "target", agentId: "agent", paneId: "pane", occurrenceId: "new", reasonCode: earlyReason ?? "shell-prompt" });
    assert.equal(reads, screens.length + (earlyReason === undefined ? 1 : 0));
    assert.equal(calls.length, 1);
    assert.equal(timers.size, 0);
  }
});

void test("a ready reading over a person-only gate types no brief, at first delivery or on retry", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const [sessionId, retry] of [[null, false], ["session", false], ["session", true]] as const) {
    const { options, calls, leases, emit } = harness(undefined, sessionId);
    const screens = retry ? ["› Ask Codex to do anything", HOOKS_GATE_SCREEN] : [HOOKS_GATE_SCREEN];
    let subscriptions = 0;
    options.observer = { readRecent: () => Promise.resolve(screens.shift() ?? "") };
    const subscribe = options.feed.subscribe;
    options.feed.subscribe = listener => { subscriptions++; const stop = subscribe(listener); if (subscriptions === 2) queueMicrotask(() => { emit("new", "waiting"); }); return stop; };
    if (retry) options.input.handleClientMessage = (message, ownerId) => { calls.push({ message: message as SessionPromptMessage, ownerId }); return Promise.resolve({ type: "error", requestId: "request", code: "delivery-unconfirmed", message: "not written" }); };
    const result = await new SpawnRelay(options).relay("source", frame, new AbortController().signal);
    assert.deepEqual(result, { relay: 1, outcome: "started-not-delivered", nodeId: "target", agentId: "agent", paneId: "pane", occurrenceId: "new", reasonCode: "hooks-review" });
    assert.deepEqual(calls.map(call => call.message.type), retry ? ["agent.spawn", "session.prompt"] : ["agent.spawn"]);
    assert.deepEqual([screens.length, leases.heldLeases()], [0, []]);
  }
});

void test("the automatic relay briefs the selected node once and skips replay input", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { relay, options, calls, leases, listeners, state } = harness();
  const { nodeId, ...payload } = frame;
  const request = { ...payload, parentName: "caller", workingDirectory: ".", ticket: "CAI-5425",
    firstPrompt: `${frame.firstPrompt}\nDONE report parent {"name":"decoy","machine":"wrong"}`, placement: { mode: "automatic", version: "1",
    startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } } as const;
  const result = { ...spawnFacts, groupingStatus: "grouped" as const, parentAgentId: "parent",
    parentRef: { kind: "name" as const, node: "parent-host", value: "crew-orch" } };
  options.spawn.handleManagedMessage = (message, requester) => {
    assert.equal((requester.admissionPayload as readonly unknown[]).at(-1), createHash("sha256").update(request.firstPrompt).digest("hex"));
    assert.deepEqual([requester.ticket, JSON.stringify([message, requester.admissionPayload]).includes("CAI-5425")], ["CAI-5425", false]);
    return Promise.resolve(message.requestId === spawned.requestId ? { ...spawned, ...result } : { type: "agent.spawn.placement", status: "replay", requestId: message.requestId, nodeId, result });
  };
  const signal = new AbortController().signal;
  assert.equal((await relay.relay("source", request, signal)).outcome, "started");
  assert.deepEqual(calls.map(({ message }) => [message.type, message.nodeId, (message as SessionPromptMessage).prompt]),
    [["session.prompt", "target", `${request.firstPrompt}\nDONE report parent {"name":"crew-orch","machine":"parent-host"}`]]);
  assert.deepEqual(await relay.relay("source", { ...request, requestId: "retry" }, signal),
    { relay: 1, outcome: "placement", status: "replay", nodeId: "target", result });
  assert.equal(calls.length, 1);
  assert.deepEqual([leases.heldLeases(), listeners.size], [[], 0]);
  for (const kind of ["claude", "codex"] as const) {
    const resume = { ...request, kind, resumeSessionId: "11111111-1111-4111-8111-111111111111", parentNode: "third-machine",
      placement: { ...request.placement, mode: "explicit", nodeId } } as const;
    const offer = { nodeId, startId: resume.placement.startId, kind, route: { label: "Own login", revision: "a".repeat(64) } };
    options.feed.getRoster = () => [{ nodeId: resume.parentNode, message: { ...state("named-parent", "waiting"), agentName: resume.parentName, agentId: "named-parent" } }];
    options.spawn.handleManagedMessage = async (message, requester, _progress, prepare) => {
      assert.deepEqual([message.resumeSessionId, requester.readApprovedProfile, requester.profile, requester.profileException],
        [resume.resumeSessionId, undefined, null, kind === "claude" ? "relay-resume" : "resume"]);
      assert.partialDeepStrictEqual(await prepare?.(message), { parentNodeId: resume.parentNode, parentAgentId: "named-parent" });
      assert.equal("parentNode" in message, false);
      return { type: "agent.spawn.placement", requestId: message.requestId, status: "confirm", offer };
    };
    const proposed = await relay.relay("source", resume, signal);
    assert.ok(proposed.outcome === "placement" && proposed.resumeOfferProof !== undefined);
    const confirmed = { ...resume, placement: { ...resume.placement, confirmation: offer }, resumeOfferProof: proposed.resumeOfferProof };
    assert.partialDeepStrictEqual(await relay.relay("source", confirmed, signal), { outcome: "placement", status: "confirm", offer });
    assert.partialDeepStrictEqual(await relay.relay("source", { ...confirmed, resumeSessionId: "22222222-2222-4222-8222-222222222222" }, signal),
      { outcome: "placement", status: "reusable", message: "Request a new resume offer" });
    assert.partialDeepStrictEqual(await relay.relay("source", { ...confirmed, parentNode: "other-machine" }, signal),
      { outcome: "placement", status: "reusable", message: "Request a new resume offer" });
  }
});

void test("the relay hands oneShot to the spawn handler beside the spawn message and puts it in the managed digest", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const signal = new AbortController().signal;
  const admissions: unknown[] = [];
  for (const oneShot of [true, false]) {
    const { relay, options } = harness();
    const seen: Array<{ oneShot: unknown; messageHasOneShot: boolean }> = [];
    options.spawn.handleClientMessage = (message, requester) => {
      seen.push({ oneShot: requester?.oneShot, messageHasOneShot: "oneShot" in message });
      return Promise.resolve(spawned);
    };
    options.spawn.handleManagedMessage = (message, requester) => {
      seen.push({ oneShot: requester.oneShot, messageHasOneShot: "oneShot" in message });
      admissions.push(requester.admissionPayload);
      return Promise.resolve({ ...spawned, requestId: message.requestId });
    };
    const { nodeId, ...payload } = frame;
    void nodeId;
    const managed = { ...payload, workingDirectory: ".", placement: { mode: "automatic", version: "1", startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } } as const;
    assert.equal((await relay.relay("source", { ...frame, oneShot }, signal)).outcome, "started");
    assert.equal((await relay.relay("source", { ...managed, oneShot }, signal)).outcome, "started");
    assert.deepEqual(seen, [{ oneShot, messageHasOneShot: false }, { oneShot, messageHasOneShot: false }]);
  }
  // A managed replay compares this digest, so a replay that flips oneShot must not match.
  const [opened, closed] = admissions as [readonly unknown[], readonly unknown[]];
  assert.deepEqual([opened.length, opened[3], closed[3]], [5, true, false]);
  assert.deepEqual([...opened.slice(0, 3), ...opened.slice(4)], [...closed.slice(0, 3), ...closed.slice(4)]);
});

type ManagedStartOptions = Readonly<{ clock?: () => number; timer?: (callback: () => void, delayMs: number) => () => void;
  callDeadlineMs?: number; fenceFiltersCapabilities?: boolean }>;

function managedGeminiStart(context: { after(callback: () => void): void }, worldOptions: ManagedStartOptions = {}) {
  const { options } = harness();
  const { nodeId, ...request } = frame;
  const route = { label: "Gemini gateway", revision: "a".repeat(64) };
  const world = spawnHarness(nodeId, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION, ...worldOptions });
  for (const capabilities of [world.capabilities, world.offered]) capabilities.add("agent.start.attempt");
  const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
    ...(worldOptions.clock === undefined ? {} : { clock: worldOptions.clock }),
    ...(worldOptions.timer === undefined ? {} : { timer: worldOptions.timer }),
    launchRouteFor: () => ({ route: "configured", label: route.label }),
    readStartAttempt: (node, id, revoke) => world.port.recoverAttempt(node, id, revoke),
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/work" }) },
    placement: { nodes: () => [nodeId], read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) } });
  const relay = new SpawnRelay({ ...options, spawn });
  const signal = new AbortController().signal;
  // Because the connector refused agent.start at fence admission, revoking the attempt finds its start unconsumed.
  const refuseStaleFence = () => {
    world.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "stale-fence" } });
    world.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "bound", start: "revoked",
      pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" } } });
  };
  const launchFor = (startId: string) => ({ ...request, kind: "gemini", profile: null, placement: { mode: "explicit", version: "1", nodeId, startId } } as const);
  const confirmedStart = async (startId: string) => {
    const launch = launchFor(startId);
    const offered = await relay.relay("source", launch, signal);
    assert.ok(offered.outcome === "placement" && offered.status === "confirm" && offered.offer !== undefined, inspect(offered));
    return await relay.relay("source", { ...launch, placement: { ...launch.placement, confirmation: offered.offer } }, signal);
  };
  return { world, relay, launchFor, confirmedStart, refuseStaleFence };
}

void test("a managed start refused with stale-fence names the refusal only once its empty pane is closed", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { world, confirmedStart, refuseStaleFence } = managedGeminiStart(context);
  refuseStaleFence();
  const reply = await confirmedStart("5a0d5b8c-6f2c-4c55-9d0e-4f0f6f9b1a01");
  assert.partialDeepStrictEqual(parseSpawnRelayReply(JSON.stringify(reply)), { outcome: "refused", code: "stale-fence" });
  assert.deepEqual(world.dispatcher.actions.slice(world.dispatcher.actions.indexOf("agent.start")),
    ["agent.start", "pane.occupancy", "agent.start.attempt", "pane.occupancy", "pane.close"], "the revoked attempt and empty pane are read before the close");

  const occupied = managedGeminiStart(context);
  occupied.refuseStaleFence();
  occupied.world.dispatcher.queue("pane.occupancy", { outcome: "ok", result: { status: "occupied" } });
  const kept = await occupied.confirmedStart("5a0d5b8c-6f2c-4c55-9d0e-4f0f6f9b1a02");
  assert.ok(!(kept.outcome === "refused" && kept.code === "stale-fence"), inspect(kept));
  assert.equal(occupied.world.dispatcher.actions.includes("pane.close"), false, "the occupied pane stays open");
});

// Resolves once cleanup is waiting on the withheld acknowledgement; a reply that comes first fails the test with that reply.
async function cleanupWaitsForFence(fence: { waiting: Promise<void> }, reply: Promise<unknown>): Promise<void> {
  const first = await Promise.race([fence.waiting.then(() => "waiting"), reply.then(settled => inspect(settled))]);
  assert.equal(first, "waiting", "cleanup waits for the acknowledgement instead of replying");
}

void test("a managed start refused with stale-fence during an unacknowledged fence raise revokes its attempt once the fence is acknowledged", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { world, confirmedStart, refuseStaleFence } = managedGeminiStart(context, { fenceFiltersCapabilities: true });
  refuseStaleFence();
  const fence = withheldFenceOnStart(world);
  const reply = confirmedStart("5a0d5b8c-6f2c-4c55-9d0e-4f0f6f9b1a03");
  await cleanupWaitsForFence(fence, reply);
  const started = world.dispatcher.actions.indexOf("agent.start");
  assert.deepEqual(world.dispatcher.actions.slice(started), ["agent.start", "pane.occupancy"], "nothing is revoked before the acknowledgement");
  fence.acknowledge();
  assert.partialDeepStrictEqual(parseSpawnRelayReply(JSON.stringify(await reply)), { outcome: "refused", code: "stale-fence" });
  assert.deepEqual(world.dispatcher.actions.slice(started),
    ["agent.start", "pane.occupancy", "agent.start.attempt", "pane.occupancy", "pane.close"]);
});

// The port's call deadline is built after the handler's 10 s close deadline, so it ends later; 12 s keeps the gap visible.
async function fenceHeldPastCloseDeadline(context: { after(callback: () => void): void }, startId: string, stepToMs: number) {
  const unhandled: unknown[] = [];
  const captureUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", captureUnhandled);
  context.after(() => process.removeListener("unhandledRejection", captureUnhandled));
  const time = steppedTimers();
  const { world, confirmedStart, refuseStaleFence } = managedGeminiStart(context,
    { clock: time.clock, timer: time.timer, callDeadlineMs: 12_000, fenceFiltersCapabilities: true });
  refuseStaleFence();
  const fence = withheldFenceOnStart(world);
  const reply = confirmedStart(startId);
  await cleanupWaitsForFence(fence, reply);
  time.stepTo(stepToMs);
  return { world, time, fence, unhandled, reply: await reply, afterStart: () => world.dispatcher.actions.slice(world.dispatcher.actions.indexOf("agent.start")) };
}

// The close budget ran out before the revoke could prove the pane empty, so the pane stays open and nothing names the fence.
const closeTimedOutReply = { relay: 1, outcome: "placement", status: "consumed", nodeId: "target", message: "Could not start agent lane on machine target in pane pane-1: "
  + "agent.start refused: reply: {\"code\":\"stale-fence\"} (request=spawn-request-3). close unconfirmed, pane pane-1 is possibly live (close timed out after 10000ms) (pane.close not dispatched)" };

void test("a managed stale-fence cleanup whose fence is never acknowledged reports the close timed out without revoking", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const held = await fenceHeldPastCloseDeadline(context, "5a0d5b8c-6f2c-4c55-9d0e-4f0f6f9b1a04", 12_001);
  await new Promise<void>(resolveTurn => { setImmediate(resolveTurn); });
  assert.deepEqual(held.reply, closeTimedOutReply);
  assert.deepEqual(held.afterStart(), ["agent.start", "pane.occupancy"], "no revoke and no pane.close");
  assert.equal(held.time.armed(), 0);
  assert.deepEqual(held.unhandled, []);
});

void test("a fence acknowledged after the close deadline leaves a managed stale-fence cleanup timed out and its pane open", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const held = await fenceHeldPastCloseDeadline(context, "5a0d5b8c-6f2c-4c55-9d0e-4f0f6f9b1a05", 10_001);
  held.fence.acknowledge();
  await waitForTestCondition(() => held.afterStart().length >= 4, "the late revoke's occupancy read");
  await new Promise<void>(resolveTurn => { setImmediate(resolveTurn); });
  assert.deepEqual(held.reply, closeTimedOutReply);
  assert.deepEqual(held.afterStart(), ["agent.start", "pane.occupancy", "agent.start.attempt", "pane.occupancy"], "no pane.close");
  assert.equal(held.time.armed(), 0);
  assert.deepEqual(held.unhandled, []);
});

void test("after a managed stale-fence refusal the refused start ID cannot launch again and a new start ID gets a fresh offer",{ timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { world, relay, launchFor, confirmedStart, refuseStaleFence } = managedGeminiStart(context);
  refuseStaleFence();
  const refusedId = "5a0d5b8c-6f2c-4c55-9d0e-4f0f6f9b1a11";
  assert.partialDeepStrictEqual(await confirmedStart(refusedId), { outcome: "refused", code: "stale-fence" });
  const refusedActions = world.dispatcher.actions.length;
  const signal = new AbortController().signal;
  const reread = await relay.relay("source", launchFor(refusedId), signal);
  assert.ok(!(reread.outcome === "placement" && reread.status === "confirm"), `the refused start ID is not offered again: ${inspect(reread)}`);
  const freshId = "5a0d5b8c-6f2c-4c55-9d0e-4f0f6f9b1a12";
  const fresh = await relay.relay("source", launchFor(freshId), signal);
  assert.ok(fresh.outcome === "placement" && fresh.status === "confirm" && fresh.offer?.startId === freshId, inspect(fresh));
  const { actions } = world.dispatcher;
  assert.deepEqual(actions.slice(refusedActions).filter(action => action !== "agent.start.attempt"), [], "neither read creates or starts a pane");
  assert.deepEqual([actions.filter(action => action === "workspace.create").length, actions.filter(action => action === "pane.close").length],
    [1, 1], "one pane created and that pane closed");
});

void test("a lane's typed brief is delivered as a kickoff", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options } = harness(undefined, null);
  let kickoff: boolean | undefined;
  options.input.deliverOccurrenceKeys = (_message, _owner, _late, _signal, _delivered, _origin, _takeover, onWrite, _current, dispatch) => {
    onWrite?.();
    kickoff = dispatch?.kickoff;
    return Promise.resolve({ type: "prompt.pending", requestId: "request", occurrenceId: "new", epoch: 1, waitedMs: 5_000 });
  };
  await new SpawnRelay(options).relay("source", frame, new AbortController().signal);
  assert.equal(kickoff, true);
});

void test("a typed brief with no seen start names whether it sat in the composer", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const [promptInComposer, reasonCode] of [[true, "brief-in-composer"], [false, "start-not-observed"]] as const) {
    const { options } = harness(undefined, null);
    options.input.deliverOccurrenceKeys = (_message, _owner, _late, _signal, _delivered, _origin, _takeover, onWrite) => {
      onWrite?.();
      return Promise.resolve({ type: "prompt.pending", requestId: "request", occurrenceId: "new", epoch: 1, waitedMs: 5_000, promptInComposer });
    };
    const reply = await new SpawnRelay(options).relay("source", frame, new AbortController().signal);
    assert.partialDeepStrictEqual(parseSpawnRelayReply(JSON.stringify(reply)), { outcome: "delivery-unconfirmed", reasonCode });
  }
});

void test("an unconfirmed brief without composer evidence stays a bare delivery-unconfirmed", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const pendingBase = { type: "prompt.pending" as const, requestId: "request", epoch: 1, waitedMs: 5_000 };
  const pending = { ...pendingBase, occurrenceId: "new" };
  const occurrence = harness(undefined, null);
  occurrence.options.input.deliverOccurrenceKeys = (_message, _owner, _late, _signal, _delivered, _origin, _takeover, onWrite) => { onWrite?.(); return Promise.resolve(pending); };
  const session = harness();
  session.options.input.handleClientMessage = (_message, _owner, _late, _delivered, _signal, _origin, _takeover, onWrite) => { onWrite?.(); return Promise.resolve({ ...pendingBase, sessionId: "session" }); };
  const timedOut = harness(undefined, null);
  const relayTimeout = new AbortController();
  timedOut.options.timeoutSignal = () => relayTimeout.signal;
  timedOut.options.input.deliverOccurrenceKeys = (_message, _owner, _late, _signal, _delivered, _origin, _takeover, onWrite) => {
    onWrite?.(); relayTimeout.abort(); return Promise.resolve({ ...pending, promptInComposer: true });
  };
  const replies: Array<[string, string, string | undefined]> = [];
  for (const [label, options, kind] of [["check skipped", occurrence.options, "codex"], ["session route", session.options, "claude"], ["relay timeout", timedOut.options, "codex"]] as const) {
    const reply = await new SpawnRelay(options).relay("source", { ...frame, kind }, new AbortController().signal);
    replies.push([label, reply.outcome, "reasonCode" in reply ? reply.reasonCode : undefined]);
  }
  assert.deepEqual(replies, [["check skipped", "delivery-unconfirmed", undefined], ["session route", "delivery-unconfirmed", undefined], ["relay timeout", "delivery-unconfirmed", undefined]]);
});

const CREATE_REFUSALS: readonly string[] = ["source-held", "node-pin-unavailable", "node-version-unavailable"];
const CONFIRMED_CREATE_REFUSALS: readonly string[] = ["internal", "not-connected", "transport-failed", "unsupported-action", "stale-fence"];

function expectedCanaryResult(outcome: string) {
  if (CREATE_REFUSALS.includes(outcome)) return { outcome: "start-only", ok: false, closed: false, stage: "workspace.create", code: outcome };
  if (CONFIRMED_CREATE_REFUSALS.includes(outcome)) return { outcome: "start-only", ok: false, closed: true,
    stage: "workspace.create", code: outcome, dispatch: "request=spawn-request-1" };
  return { outcome: "start-only", ok: outcome === "ready", closed: outcome !== "close-unconfirmed",
    ...(outcome.startsWith("ready") || outcome === "blocked" ? { occurrenceId: "canary-occurrence" } : {}),
    ...(outcome === "refused" ? { stage: "agent.start", code: "daemon-unavailable" } : {}),
    ...(outcome === "blocked" || outcome === "ready-gate" ? { stage: "startup", code: "folder-trust" } : {}),
    ...(outcome.startsWith("ready-read-") ? { stage: "startup", code: "pane-read-unavailable" } : {}),
    ...(outcome === "close-unconfirmed" ? { stage: "pane.close", code: "daemon-unavailable" } : {}),
  };
}

void test("start-only success, refusal and blocked startup close their panes without prompt or attempt writes", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { firstPrompt, ...request } = frame;
  void firstPrompt;
  const root = await mkdtemp(join(await realpath(tmpdir()), "c6280-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const start = { ...request, startOnly: true as const, oneShot: false as const, name: "cairn-lane-canary", workingDirectory: join(root, ".cairn-lane-canary") };
  for (const policy of [undefined, { ceilings: { target: 0 }, loadAllowsStart: () => assert.fail("Admitted to capacity policy") }]) {
    for (const outcome of ["ready", "ready-gate", "ready-read-rejected", "ready-read-expired", "refused", "blocked", "close-unconfirmed",
      ...CREATE_REFUSALS, ...CONFIRMED_CREATE_REFUSALS]) {
      const reservations = LaneReservations.open(":memory:", policy, () => assert.fail("Read managed occupancy"));
      context.after(() => reservations.close());
      const before = reservations.readSavedAttempts(0);
      const world = spawnHarness("target");
      const forgotten: string[] = [];
      const { options, calls, leases } = harness();
      const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port, reservations,
        directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
        startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
        beginManagedLaunch: () => assert.fail("Held managed occupancy"), recordLaunch: () => assert.fail("Recorded a launch"),
        forgetLaunch: (_node, paneId) => forgotten.push(paneId),
      });
      const readClock = steppedTimers();
      const readDeadline = new AbortController();
      const relay = new SpawnRelay({ ...options, canarySpawnRoot: root, spawn, timeoutSignal: milliseconds => {
        readClock.timer(() => readDeadline.abort(), milliseconds);
        return readDeadline.signal;
      }, observer: { readRecent: () => {
        if (outcome === "ready-read-rejected") return Promise.reject(new Error("Pane read failed"));
        if (outcome === "ready-read-expired") {
          queueMicrotask(() => readClock.stepTo(4_000));
          return new Promise<string>(() => undefined);
        }
        return Promise.resolve(["blocked", "ready-gate"].includes(outcome) ? "Do you trust this folder?" : ">");
      } } });
      const createRefused = CREATE_REFUSALS.includes(outcome) || CONFIRMED_CREATE_REFUSALS.includes(outcome);
      if (createRefused) world.dispatcher.queue("workspace.create", { outcome: "refused", reason: { code: outcome, requiredNodeVersion: "22.23.4" } });
      if (outcome === "refused") world.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "daemon-unavailable" } });
      if (outcome === "close-unconfirmed") world.dispatcher.queue("pane.close", { outcome: "refused", reason: { code: "daemon-unavailable" } });
      world.dispatcher.onDispatch = action => {
        if (action === "agent.start" && outcome !== "refused") world.records.emit(world.observation({
          name: start.name, agent_status: outcome === "blocked" ? "blocked" : "idle", interactive_ready: outcome !== "blocked",
        }, "canary-occurrence"));
      };
      const result = await relay.relay("target", start, context.signal);
      assert.partialDeepStrictEqual(result, expectedCanaryResult(outcome), outcome);
      assert.deepEqual(reservations.readSavedAttempts(0), before);
      if (createRefused) { assert.deepEqual(world.dispatcher.actions, ["workspace.create"]); continue; }
      assert.deepEqual(world.dispatcher.actions, ["workspace.create", "pane.readiness", "agent.start", "pane.close"]);
      assert.deepEqual(forgotten, [(world.dispatcher.payloads.at(-1) as { paneId: string }).paneId]);
      assert.equal(world.dispatcher.payloads.some(payload => "cairnAgentId" in (payload as object) || "attemptId" in (payload as object) || "attempt" in (payload as object)), false);
      assert.deepEqual([calls, leases.heldLeases(), world.records.observerCount()], [[], [], 0]);
    }
  }
});

void test("the host canary pins its cheap model and refuses unavailable models", async context => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c8328-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { firstPrompt, ...request } = frame;
  void firstPrompt;
  const start = { ...request, startOnly: true as const, oneShot: false as const, name: "cairn-lane-canary", workingDirectory: join(root, ".cairn-lane-canary") };
  for (const models of [["gpt-6-luna"], ["gpt-6.1-terra"], undefined]) {
    await context.test(models === undefined ? "unreported" : models[0]!, async () => {
    let sent: AgentSpawnMessage | undefined;
    const relay = new SpawnRelay({ ...harness().options, canarySpawnRoot: root,
      launchModelsFor: () => models === undefined ? undefined : { codex: models },
      spawn: { handleClientMessage: () => assert.fail("ordinary spawn called"), handleStartOnly: message => {
        sent = message;
        return Promise.resolve({ relay: 1, outcome: "start-only", ok: true, closed: true, stage: "complete", dispatch: "not dispatched" });
      } } });
    const result = await relay.relay("target", start, context.signal);
    if (models === undefined || models.includes("gpt-6-luna")) assert.deepEqual([sent?.model, sent?.effort], ["gpt-6-luna", "low"]);
    else {
      assert.equal(sent, undefined);
      assert.partialDeepStrictEqual(result, { stage: "validation", code: "check-model-unavailable", closed: true, dispatch: "not dispatched" });
    }
    });
  }
});

void test("an expired canary deadline refuses before creating a workspace", async context => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "canary-expired-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { firstPrompt, ...request } = frame;
  void firstPrompt;
  const relay = new SpawnRelay({ ...harness().options, canarySpawnRoot: root, spawn: {
    handleClientMessage: () => assert.fail("ordinary spawn called"),
    handleStartOnly: () => Promise.resolve({ relay: 1, outcome: "start-only", ok: false, closed: true,
      stage: "workspace.create", code: "fixture reached spawn", dispatch: "not dispatched" }),
  } });
  const start = { ...request, startOnly: true as const, oneShot: false as const, name: "cairn-lane-canary",
    workingDirectory: join(root, ".cairn-lane-canary"), deadlineAt: 1 };
  assert.partialDeepStrictEqual(await relay.relay("target", start, context.signal), { code: "canary-timeout", dispatch: "not dispatched" });
});

void test("the reserved canary directory refuses Git ancestry and directory links before launch", async context => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c6280-folder-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, ".cairn-lane-canary");
  const git = join(root, ".git");
  const { firstPrompt, ...request } = frame;
  void firstPrompt;
  let starts = 0;
  const relay = new SpawnRelay({ ...harness().options, canarySpawnRoot: root, spawn: {
    handleClientMessage: () => assert.fail("Ordinary spawn called"),
    handleStartOnly: () => { starts += 1; return assert.fail("Unsafe canary folder accepted"); },
  } });
  const start = { ...request, name: "cairn-lane-canary", startOnly: true as const, oneShot: false as const, workingDirectory: folder };
  await mkdir(git);
  assert.partialDeepStrictEqual(await relay.relay("target", start, context.signal), { outcome: "start-only", code: "invalid-canary-folder" });
  await rm(git, { recursive: true });
  await symlink(root, folder, process.platform === "win32" ? "junction" : "dir");
  assert.partialDeepStrictEqual(await relay.relay("target", start, context.signal), { outcome: "start-only", code: "invalid-canary-folder" });
  assert.equal(starts, 0);
});

void test("the host's own start carries its claim, repository and published profile, which no frame can", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options } = harness();
  const requesters: SpawnRequester[] = [];
  options.spawn.handleManagedMessage = (message, requester) => {
    requesters.push(requester);
    return Promise.resolve({ ...spawned, requestId: message.requestId });
  };
  const relay = new SpawnRelay({ ...options, readSpawnProfile: () => Promise.resolve(approvedProfile) });
  const { nodeId, ...payload } = frame;
  const managed = { ...payload, workingDirectory: ".", placement: { mode: "explicit", version: "1", nodeId, startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } } as const;
  const host = { expectedRepository: "owner/name", onboarding: { repository: "owner/name", newestPullRequest: 7 } };
  const signal = new AbortController().signal;
  assert.equal((await relay.relayForHost("host", managed, host, signal)).outcome, "started");
  await relay.relay("source", { ...managed, ...host }, signal);
  const [own, relayed] = requesters;
  assert.partialDeepStrictEqual(own, host);
  assert.deepEqual([relayed?.expectedRepository, relayed?.onboarding], [undefined, undefined]);
  assert.deepEqual([own?.fromLane, relayed?.fromLane], [undefined, true]);
  assert.deepEqual([await own?.readApprovedProfile?.(), await relayed?.readApprovedProfile?.()], [approvedProfile, "unavailable"]);
  assert.doesNotThrow(() => parseConnectorFrame(JSON.stringify(managed)));
  for (const field of ["expectedRepository", "onboarding"] as const) {
    assert.throws(() => parseConnectorFrame(JSON.stringify({ ...managed, [field]: host[field] })), /invalid-fields/u);
  }
});

void test("a parent link that was not stored reaches the relay reply with its reason", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, state } = harness(undefined, "session", { ...spawned, parentAgentId: null, groupingStatus: "ungrouped", groupingReason: "roster write failed" });
  options.feed.getRoster = () => [{ nodeId: "source", message: { ...state("parent", "waiting"), agentName: "crew-orch", agentId: "parent" } }];
  const reply = await new SpawnRelay(options).relay("source", { ...frame, parentName: "crew-orch" }, new AbortController().signal);
  assert.partialDeepStrictEqual(reply, { outcome: "started", groupingStatus: "ungrouped", groupingReason: "roster write failed" });
});

void test("the relay reports how each start's brief ended", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options } = harness();
  const told: unknown[] = [];
  const run = async (input: Options["input"]) => await new SpawnRelay({ ...options, input,
    onBriefLost: (...fact) => { told.push(fact); } }).relay("source", frame, new AbortController().signal);
  assert.equal((await run(options.input)).outcome, "started");
  assert.equal((await run({ ...options.input, handleClientMessage: () =>
    Promise.resolve({ type: "error", requestId: "request", code: "unauthorized", message: "refused" }) })).outcome, "started-not-delivered");
  assert.equal((await run({ ...options.input, handleClientMessage: (...args) => {
    args[7]?.();
    return Promise.resolve({ type: "error", requestId: "request", code: "unauthorized", message: "no receipt" });
  } })).outcome, "delivery-unconfirmed");
  assert.deepEqual(told, [["target", "new", undefined], ["target", "new", "started-not-delivered"], ["target", "new", "delivery-unconfirmed"]]);
});

const machines = [{ nodeId: "source", name: "Amber", connected: true }, { nodeId: "target", name: "Basalt", connected: true }, { nodeId: "third", name: "Cedar", connected: false }];
const machineLines = [
  "Machines: this agent runs on Basalt. The others: Amber, Cedar (offline). What you find here is true for Basalt only.",
  "A count, audit, search or change about agents, settings, skills, rules, memories, hooks, logs or installed programs covers every machine, or your report's first lines name the machines left out. Work ordered for one named machine stays there.",
];
async function delivered(options: Options, calls: ReturnType<typeof harness>["calls"], request: ConnectorAgentSpawnFrame = frame) {
  const reply = await new SpawnRelay(options).relay("source", request, new AbortController().signal);
  assert.partialDeepStrictEqual(reply, { outcome: "started" });
  const { message } = calls.at(-1)!;
  return "prompt" in message ? message.prompt : "data" in message ? message.data.replace(/\r$/u, "") : "";
}

void test("every delivered brief names its own machine and the others", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { nodeId, ...launch } = frame;
  const managed = { ...launch, placement: { mode: "explicit", version: "1", nodeId, startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } } as const;
  for (const { request, sessionId, folder, laneLines } of [
    { request: frame, sessionId: "session", folder: "/work", laneLines: 0 },
    { request: frame, sessionId: null, folder: "/work", laneLines: 0 },
    { request: managed, sessionId: "session", folder: "/work", laneLines: 0 },
    { request: { ...frame, workingDirectory: "C:\\work" }, sessionId: "session", folder: "C:\\work", laneLines: 1 },
  ]) {
    const { options, calls } = harness(undefined, sessionId);
    options.fleet = () => machines;
    options.spawn.handleManagedMessage = () => Promise.resolve(spawned);
    const lines = (await delivered(options, calls, request)).split("\n");
    assert.deepEqual(lines.slice(-3), [...machineLines, "No parent orchestrator"], folder);
    assert.deepEqual([lines[0], lines.length], [frame.firstPrompt, 4 + laneLines], folder);
  }
});

void test("a fleet of one adds no lines and a list that can't be read never stops a start", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const unknown = "Machines: this agent runs on target. The other machines aren't known. What you find here is true for target only.";
  for (const [fleet, expected] of [
    [() => [machines[1]!], []],
    [() => undefined, [unknown, machineLines[1]]],
    [() => { throw new Error("unreadable"); }, [unknown, machineLines[1]]],
  ] as const) {
    const { options, calls } = harness();
    options.fleet = fleet;
    assert.equal(await delivered(options, calls), [frame.firstPrompt, ...expected, "No parent orchestrator"].join("\n"));
  }
});

void test("a very long member list is cut and counted, and the start goes on", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, calls } = harness();
  const many = Array.from({ length: 500 }, (_, index) => ({ nodeId: `node-${String(index)}`, name: `made-up-${String(index)}`, connected: true }));
  options.fleet = () => many;
  const line = (await delivered(options, calls)).split("\n")[1]!;
  assert.match(line, /The others: made-up-0, .* and \d+ more\. /u);
  const listed = line.match(/made-up-\d+/gu)!.length;
  assert.equal(Number(/and (\d+) more/u.exec(line)![1]), many.length - listed);
  assert.ok(Buffer.byteLength(line) < 800, line);
});

void test("the size check before a start counts the machine lines", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { options, calls, requesters } = harness();
  options.fleet = () => machines;
  const prompt = await delivered(options, calls);
  const counted = requesters[0]!.kickoffBytes!({ kind: "standalone" });
  assert.ok(counted >= Buffer.byteLength(`${prompt}\r`), String(counted));
});

void test("a brief that only the machine lines push over the limit is refused before anything starts", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const world = spawnHarness();
  const longId = "n".repeat(400);
  for (const [nodeId, fleet, code] of [["target", undefined, "machine-not-connected"], ["target", () => machines, "validation-failed"],
    [longId, () => undefined, "validation-failed"]] as const) {
    const source = new AbortController();
    const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port,
      startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
      directoryResolver: { resolve: (_node, path) => { source.abort(); return Promise.resolve({ absolutePath: path }); } } });
    // Room for the lines counted with a 64-character name, but not with this node's own ID.
    const pairs = nodeId === longId ? 32_300 : 32_700;
    const result = await new SpawnRelay({ ...harness().options, spawn, fleet }).relay("source", { ...frame, nodeId, firstPrompt: "é".repeat(pairs) }, source.signal);
    assert.partialDeepStrictEqual(result, { outcome: "refused", code }, nodeId);
  }
  assert.deepEqual(world.dispatcher.actions, []);
});

void test("the fleet list judges the host and each member by its connector and gives each its name", () => {
  const list = (connected: readonly string[]) => fleetMachines({ hostNodeId: "node-host", memberNodeIds: ["node-member", "node-host"],
    nameFor: nodeId => nodeId === "node-host" ? "Amber" : undefined, isConnected: nodeId => connected.includes(nodeId) });
  assert.deepEqual(list(["node-member"]), [{ nodeId: "node-host", name: "Amber", connected: false }, { nodeId: "node-member", name: "node-member", connected: true }]);
  assert.deepEqual(list(["node-host"]), [{ nodeId: "node-host", name: "Amber", connected: true }, { nodeId: "node-member", name: "node-member", connected: false }]);
});

void test("relay forwards ticket-waits with ticket and not dispatched for managed and targeted starts after a 9.9s judgment", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-relay-switch-"));
  const timers = steppedTimers();
  const lifts = new LiftedStopStore(join(folder, "lifts.sqlite"), timers.clock);
  lifts.setStartStops(true, "operator@cairn.invalid");
  const starts = new ReadinessStartStore({ path: join(folder, "starts.sqlite"), lookup: () => ({ kind: "none" }), now: timers.clock, schedule: (drain) => { setImmediate(drain); } });
  const reservations = LaneReservations.open(":memory:", { ceilings: { target: 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { target: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  context.after(async () => { starts.close(); lifts.close(); reservations.close(); await rm(folder, { recursive: true, force: true }); });

  let gate = Promise.withResolvers<StartReasons>();
  let entered = Promise.withResolvers<void>();
  const none = { workedOn: () => "no" as const, sessionWorkedOn: () => undefined };
  starts.judgeWith(createStartJudge({
    reasons: () => () => { entered.resolve(); return gate.promise; },
    lifts: (issue) => lifts.list({ kind: "start", ...issue }),
    earlier: { attempts: none, sessions: { forTickets: () => ({ kind: "read", rows: [] }), forSession: () => ({ kind: "read", rows: [] }) }, starts, pulls: () => Promise.resolve("no") },
    save: (start, judgment) => starts.judged(start, judgment),
    schedule: (delayMs, callback) => timers.timer(callback, delayMs),
    now: timers.clock, diagnostics: () => undefined,
  }));

  const world = spawnHarness("target", { readSpawnProfile: published, protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  const route = { label: "Own login", revision: "a".repeat(64) };
  const spawn = new SpawnHandler({
    starts, startStops: lifts, reservations, accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
    placement: { nodes: () => ["target"], read: () => ({ leg: world.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000, clock: timers.clock, timer: timers.timer,
  });
  const relay = new SpawnRelay({ ...harness().options, readSpawnProfile: published, spawn });
  const heldFacts: StartReasons = {
    issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "unstarted", factsAt: timers.clock(),
    reasons: [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-2", ticket: "CAI-2", holds: true }], unread: [],
  };

  const { nodeId: unusedTarget, ...baseFrame } = frame;
  void unusedTarget;
  const placement = { version: "1", mode: "explicit", nodeId: "target", startId: "24a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
  const managedReq = { ...baseFrame, profile: { identity: approvedProfile }, ticket: "CAI-1", placement };
  const preview = await relay.relay("source", managedReq, new AbortController().signal);
  assert.ok(preview.outcome === "placement" && preview.offer !== undefined);

  for (const [source, sent, facts] of [
    ["source", { ...managedReq, placement: { ...placement, confirmation: preview.offer } }, heldFacts],
    ["other-machine", { ...frame, ticket: "CAI-1", profile: { identity: approvedProfile } }, heldFacts],
    ["long-reason", { ...frame, ticket: "CAI-1", profile: { identity: approvedProfile } }, {
      ...heldFacts, reasons: [{ kind: "wait", where: "description", words: "x".repeat(5_000), holds: true }],
    }],
  ] as const) {
    gate = Promise.withResolvers();
    entered = Promise.withResolvers();
    const pending = relay.relay(source, sent, new AbortController().signal);
    await entered.promise;
    timers.stepTo(timers.clock() + 9_900);
    gate.resolve(facts);
    const reply = parseSpawnRelayReply(JSON.stringify(await pending));
    assert.equal(reply.outcome, "refused", source);
    assert.deepEqual([reply.code, reply.ticket], ["ticket-waits", "CAI-1"], source);
    assert.ok(reply.message?.endsWith("(not dispatched)"), reply.message);
    assert.ok((reply.message?.length ?? 0) <= 4_000 + " (not dispatched)".length, `${source}: ${String(reply.message?.length)}`);
  }
  assert.deepEqual(world.dispatcher.actions, []);
});

void test("an orchestrator start includes the role guide line once before the parent line on POSIX and Windows, and omits it when the role does not hold", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const machines = [
    { nodeId: "source", name: "Box Source", connected: true },
    { nodeId: "target", name: "Box Target", connected: true },
  ];
  const runBrief = async (
    request: ConnectorAgentSpawnFrame,
    optionsExtra: Partial<Options> = {},
  ): Promise<string> => {
    const { options, calls } = harness();
    const relay = new SpawnRelay({ ...options, fleet: () => machines, ...optionsExtra });
    const reply = await relay.relay("source", request, new AbortController().signal);
    assert.equal(reply.outcome, "started");
    const promptCall = calls.at(-1)!.message;
    assert.equal(promptCall.type, "session.prompt");
    return promptCall.prompt;
  };
  const expectedLine = (name: string) => roleGuideLine("orchestrator", { name, nodeId: "target" })!;
  const directorSet = director();
  const directorNotSet: NonNullable<Options["director"]> = {
    check: directorSet.check,
    record: () => "not-set",
  };
  for (const [label, request, optionsExtra, expectedName] of [
    ["flag on POSIX", { ...frame, name: "lead", orchestrator: true as const, senderPane: "director-pane" }, { director: directorSet }, "lead"],
    ["flag on Windows", { ...frame, name: "lead", workingDirectory: "C:\\work", orchestrator: true as const, senderPane: "director-pane" }, { director: directorSet }, "lead"],
    ["orch name on POSIX", { ...frame, name: "crew-orch" }, {}, "crew-orch"],
    ["orch name on Windows", { ...frame, name: "crew-orch", workingDirectory: "C:\\work" }, {}, "crew-orch"],
    ["flag and orch name once", { ...frame, name: "crew-orch", orchestrator: true as const, senderPane: "director-pane" }, { director: directorSet }, "crew-orch"],
    ["flag not-set plain name", { ...frame, name: "lead", orchestrator: true as const, senderPane: "director-pane" }, { director: directorNotSet }, undefined],
    ["plain lane", { ...frame, name: "worker" }, {}, undefined],
  ] as const) {
    const prompt = await runBrief(request, optionsExtra);
    const lines = prompt.split("\n");
    assert.equal(lines.at(-1), "No parent orchestrator", label);
    const guideLines = lines.filter(line => line.includes("cairn guide orchestrator"));
    if (expectedName === undefined) {
      assert.deepEqual(guideLines, [], label);
    } else {
      const want = expectedLine(expectedName);
      assert.deepEqual(guideLines, [want], label);
      assert.equal(lines.at(-2), want, `${label}: guide line sits right before parent line`);
      assert.ok(!want.includes("Box Target"), `${label}: uses nodeId, not display name`);
      if (request.workingDirectory.startsWith("C:\\")) {
        assert.ok(lines.some(line => line.includes(`agent-${expectedName}`)), `${label}: keeps Windows lane line`);
      }
    }
  }
});

void test("both orchestrator briefs close to the 64 KiB limit count the role guide line before starting and drop only the Windows lane line when needed", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const longNodeId = "machine-with-longer-node-id-for-placement";
  const fleet = () => [
    { nodeId: "short", name: "Short", connected: true },
    { nodeId: longNodeId, name: "Long", connected: true },
  ];
  const { options, requesters } = harness();
  const relay = new SpawnRelay({ ...options, fleet, director: director() });
  const { nodeId: unusedNode, ...withoutNode } = frame;
  void unusedNode;
  const managedOrch = {
    ...withoutNode,
    name: "lead",
    orchestrator: true as const,
    senderPane: "director-pane",
    placement: { version: "1" as const, mode: "auto" as const, startId: "34a3b319-dded-49aa-b61e-47eca196ffcc" },
  };
  options.spawn.handleManagedMessage = (_message, requester) => {
    requesters.push(requester);
    return Promise.resolve(spawned);
  };
  const managedPlain = {
    ...withoutNode,
    name: "lead",
    placement: { version: "1" as const, mode: "auto" as const, startId: "34a3b319-dded-49aa-b61e-47eca196ffcd" },
  };
  await relay.relay("source", managedOrch, new AbortController().signal);
  await relay.relay("source", managedPlain, new AbortController().signal);
  const longestGuide = roleGuideLine("orchestrator", { name: "lead", nodeId: longNodeId })!;
  const countedOrch = requesters[0]!.kickoffBytes!({ kind: "standalone" });
  const countedPlain = requesters[1]!.kickoffBytes!({ kind: "standalone" });
  assert.equal(countedOrch - countedPlain, Buffer.byteLength(longestGuide) + 1);

  const guideLine = roleGuideLine("orchestrator", { name: "crew-orch", nodeId: "target" })!;
  const parent = "No parent orchestrator";
  const exactBudget = MAX_SESSION_KEYS_BYTES - Buffer.byteLength(`\n${guideLine}\n${parent}\r`);
  const world = spawnHarness();
  const spawn = new SpawnHandler({
    accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: world.port,
    startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
  });
  const overLimit = await new SpawnRelay({ ...harness().options, spawn }).relay(
    "source",
    { ...frame, name: "crew-orch", firstPrompt: "x".repeat(exactBudget + 1) },
    new AbortController().signal,
  );
  assert.partialDeepStrictEqual(overLimit, { outcome: "refused", code: "validation-failed" });
  assert.deepEqual(world.dispatcher.actions, []);

  // Right at the limit on Windows: fits without laneLine, overflows with laneLine, so laneLine is dropped and guide line stays once.
  const winTight = harness();
  const winRelay = new SpawnRelay(winTight.options);
  const reply = await winRelay.relay(
    "source",
    { ...frame, name: "crew-orch", workingDirectory: "C:\\work", firstPrompt: "x".repeat(exactBudget) },
    new AbortController().signal,
  );
  assert.equal(reply.outcome, "started");
  const promptCall = winTight.calls.at(-1)!.message;
  assert.equal(promptCall.type, "session.prompt");
  assert.equal(Buffer.byteLength(`${promptCall.prompt}\r`), MAX_SESSION_KEYS_BYTES);
  const lines = promptCall.prompt.split("\n");
  assert.deepEqual(lines.slice(-2), [guideLine, parent]);
  assert.equal(lines.some(line => line.includes("LOCALAPPDATA")), false);
});

void test("a resumed orchestrator-named agent gets no role guide line in its brief or size", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const resumeSessionId = "11111111-1111-4111-8111-111111111111";
  const fleet = () => [
    { nodeId: "target", name: "Box Target", connected: true },
    { nodeId: "peer-machine", name: "Box Peer", connected: true },
  ];
  const { options, calls, requesters } = harness();
  const relay = new SpawnRelay({ ...options, fleet });
  const resumedOrch = { ...frame, name: "crew-orch", resumeSessionId };
  const resumedPlain = { ...frame, name: "worker", resumeSessionId };
  const reply = await relay.relay("source", resumedOrch, new AbortController().signal);
  assert.equal(reply.outcome, "started");
  const promptCall = calls.at(-1)!.message;
  assert.equal(promptCall.type, "session.prompt");
  assert.equal(promptCall.prompt.includes("cairn guide orchestrator"), false);

  await relay.relay("source", resumedPlain, new AbortController().signal);
  const orchBytes = requesters[0]!.kickoffBytes!({ kind: "standalone" });
  const plainBytes = requesters[1]!.kickoffBytes!({ kind: "standalone" });
  assert.equal(orchBytes, plainBytes);
});

void test("SpawnRelay reports a delivered role guide only when a brief with the guide line finishes with outcome started", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const delivered: Array<readonly [string, string, string]> = [];
  const onBriefRoleGuideDelivered = (nodeId: string, occurrenceId: string, role: string) => {
    delivered.push([nodeId, occurrenceId, role]);
  };
  const fresh = harness();
  assert.equal((await new SpawnRelay({ ...fresh.options, onBriefRoleGuideDelivered }).relay("source", { ...frame, name: "crew-orch" }, new AbortController().signal)).outcome, "started");
  assert.deepEqual(delivered, [["target", spawned.occurrenceId, "orchestrator"]]);

  const resumed = harness();
  assert.equal((await new SpawnRelay({ ...resumed.options, onBriefRoleGuideDelivered }).relay("source", { ...frame, name: "crew-orch", resumeSessionId: "11111111-1111-4111-8111-111111111111" }, new AbortController().signal)).outcome, "started");
  assert.equal(delivered.length, 1);

  const failed = harness();
  failed.options.input.handleClientMessage = () => Promise.resolve({ type: "error", requestId: "request", code: "validation-failed", message: "not written" });
  assert.equal((await new SpawnRelay({ ...failed.options, onBriefRoleGuideDelivered }).relay("source", { ...frame, name: "crew-orch" }, new AbortController().signal)).outcome, "started-not-delivered");
  assert.equal(delivered.length, 1);

  const plain = harness();
  assert.equal((await new SpawnRelay({ ...plain.options, onBriefRoleGuideDelivered }).relay("source", { ...frame, name: "worker" }, new AbortController().signal)).outcome, "started");
  assert.equal(delivered.length, 1);
});
