import assert from "node:assert/strict";
import test from "node:test";
import { gatewayHealthBinding, type UplinkSocket } from "@cairn/connector";
import { CONNECTOR_PROTOCOL_VERSION } from "@cairn/contract/fleet";
import {
  FeedConsumer,
  type AgentFeedMessage,
  type AttributedAgentStateMessage,
  type RawAgentSnapshot,
} from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { countLiveLanes, readFleetOccupancy } from "../src/feed/lane-counts.ts";
import {
  SessionKillHandler,
  type KillCloseOutcome,
  type KillCloseRequest,
} from "../src/kill/index.ts";
import { fenceHarness, HARNESS_NODE_ID } from "./fleet-fence-harness.mts";

const HARNESS_SECRET = "node-alpha-secret-value-here";
const SESSIONLESS_AGENT_ID = "terminal-feed-incarnation";
const SESSIONFUL_AGENT_ID = "terminal-sessionful-incarnation";
const SHARED_PANE_ID = "pane-feed-incarnation";
const SESSIONFUL_PANE_ID = "pane-sessionful-incarnation";
const OWNER_ID = "feed-incarnation-owner";
const HELLO_FRAME = {
  type: "connector.hello",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  forkCommit: "8504e5cf",
  daemonProtocolVersion: 20,
} as const;

function agentSnapshot(
  terminalId: string,
  paneId: string,
  sessionId: string | undefined,
): RawAgentSnapshot {
  return {
    terminal_id: terminalId,
    agent_status: "working",
    agent: "claude",
    name: terminalId,
    pane_id: paneId,
    workspace_id: "workspace-feed-incarnation",
    ...(sessionId === undefined
      ? { agent_session: null }
      : {
          agent_session: {
            source: "herdr:claude",
            agent: "claude",
            kind: "id",
            value: sessionId,
          },
        }),
  };
}

function stateMessagesFor(
  messages: readonly AgentFeedMessage[],
  agentId: string,
): AttributedAgentStateMessage[] {
  return messages.flatMap((entry) => {
    if (entry.message.type !== "agent.state" || entry.message.agentId !== agentId) {
      return [];
    }
    return [entry];
  });
}

function sendAgentList(socket: UplinkSocket, agents: readonly RawAgentSnapshot[]): void {
  socket.send(JSON.stringify({
    type: "connector.feed",
    event: { event: "agent.list", agents },
  }));
}


function openRawControl(
  secret: string,
  harness: Awaited<ReturnType<typeof fenceHarness>>,
  legId: string,
  protocolVersion = CONNECTOR_PROTOCOL_VERSION,
): UplinkSocket {
  const socket = harness.uplink.dialRawLeg(secret);
  if (socket === undefined) {
    throw new Error(`raw control leg ${legId} was not admitted`);
  }
  socket.onMessage((text) => {
    const frame = JSON.parse(text) as Readonly<{ type?: unknown; fence?: unknown }>;
    if (frame.type !== "connector.fence" || typeof frame.fence !== "number") {
      return;
    }
    socket.send(JSON.stringify({
      type: "connector.fence.ack",
      fence: frame.fence,
      legId,
      daemonGeneration: 1,
    }));
  });
  socket.send(JSON.stringify({ ...HELLO_FRAME, protocolVersion }));
  return socket;
}

void test("an older connector installs its next observed list after a control handoff", async () => {
  const harness = await fenceHarness();
  await harness.connector.stop();
  const consumer = new FeedConsumer([harness.server.feedSourceFor(HARNESS_NODE_ID)], { heartbeatSilenceMs: 30_000 });
  harness.server.useFeedConsumer(consumer);
  try {
    const snapshot = agentSnapshot(SESSIONFUL_AGENT_ID, SESSIONFUL_PANE_ID, "session-stable");
    const first = openRawControl(HARNESS_SECRET, harness, "legacy-first", CONNECTOR_PROTOCOL_VERSION - 1);
    first.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    sendAgentList(first, [snapshot]);
    await harness.settle();
    assert.equal(countLiveLanes(consumer.laneCountInventory()).total, 1);
    const next = openRawControl(HARNESS_SECRET, harness, "legacy-next", CONNECTOR_PROTOCOL_VERSION - 1);
    next.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    await harness.settle();
    assert.equal(countLiveLanes(consumer.laneCountInventory()).total, null);
    sendAgentList(next, [snapshot]);
    await harness.settle();
    assert.equal(countLiveLanes(consumer.laneCountInventory()).total, 1);
  } finally {
    consumer.close();
    await harness.stop();
  }
});

void test("machine load and gateway evidence follow the current control leg", async () => {
  const gateway = { mode: "gateway", relayUrl: new URL("wss://localhost").href, gatewayNodeId: "gateway-node" } as const;
  const binding = gatewayHealthBinding(gateway);
  const harness = await fenceHarness({ modelGatewayFor: () => gateway });
  await harness.connector.stop();
  await harness.settle();
  const send = (socket: UplinkSocket, sequence: number, cpuBusy: number) => socket.send(JSON.stringify({
    type: "connector.heartbeat", nonce: `load-${sequence}`, sentAtMilliseconds: sequence, machineLoad: {
      sequence, cpuBusy, cpuCount: 4, loadAverage: [0, 0, 0], loadAverageUnsupported: false,
      memory: { freeBytes: 0, totalBytes: 100 },
    },
    laneCredentials: { gatewayBinding: sequence === 1 ? "a".repeat(64) : binding, codex: { setup: "present", qualification: "allowed", authMode: "own-login",
      login: { state: "signed-in", source: "local-status", ageMs: 5 } } },
    gatewayHealth: { binding, routes: ["claude"], ...(sequence === 2 ? { claude: { reachable: true, ageMs: 50 } } : {}) },
  }));
  const readGateway = (generation = 0, expectedGateway: Parameters<typeof harness.server.gatewayHealthFor>[2] = gateway) =>
    harness.server.gatewayHealthFor(HARNESS_NODE_ID, generation, expectedGateway);
  const read = () => harness.server.machineLoads().find(([nodeId]) => nodeId === HARNESS_NODE_ID)?.[1];
  try {
    const first = openRawControl(HARNESS_SECRET, harness, "load-first");
    sendAgentList(first, []);
    send(first, 2, 0);
    send(first, 1, 1);
    await harness.settle();
    const initial = read();
    assert.equal(initial?.sample.cpuBusy, 0);
    assert.deepEqual(harness.server.machineLoadFor(HARNESS_NODE_ID, 0), initial);
    assert.equal(harness.server.machineLoadFor(HARNESS_NODE_ID, 1), undefined);
    const evidence = readGateway();
    assert.equal(typeof evidence === "object" && evidence.claude?.reachable, true);
    assert.equal(readGateway(1), undefined);
    assert.equal(harness.server.laneCredentialsFor(HARNESS_NODE_ID, 0)?.readings.codex?.login?.state, "signed-in");
    assert.equal(harness.server.laneCredentialsFor(HARNESS_NODE_ID, 1), undefined);
    assert.equal(readGateway(0, { ...gateway, gatewayNodeId: "different-gateway" }), "waiting");
    const next = openRawControl(HARNESS_SECRET, harness, "load-next");
    sendAgentList(next, []);
    await harness.settle();
    assert.equal(read(), undefined);
    assert.equal(readGateway(), "waiting");
    assert.equal(harness.server.laneCredentialsFor(HARNESS_NODE_ID, 0), undefined);
    send(next, 1, 1);
    await harness.settle();
    assert.equal(read()?.sample.cpuBusy, 1);
    assert.notEqual(read()?.sessionId, initial?.sessionId);
  } finally {
    await harness.stop();
  }
});

void test("control-leg replacement evicts sessionless occurrences before a stale kill can write", async () => {
  const harness = await fenceHarness();
  await harness.connector.stop();
  await harness.settle();
  const consumer = new FeedConsumer([harness.server.feedSourceFor(HARNESS_NODE_ID)], {
    heartbeatSilenceMs: 30_000,
  });
  harness.server.useFeedConsumer(consumer);
  const messages: AgentFeedMessage[] = [];
  const removeSubscription = consumer.subscribe((message) => messages.push(message));
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  const closeRequests: KillCloseRequest[] = [];
  const port = {
    closePane: (request: KillCloseRequest): Promise<KillCloseOutcome> => {
      closeRequests.push(request);
      return Promise.resolve({ kind: "accepted" });
    },
  };
  const handler = new SessionKillHandler({
    feed: consumer,
    leases,
    port,
    deadlineMs: 1_000,
  });

  try {
    const firstLeg = openRawControl(HARNESS_SECRET, harness, "first-leg");
    sendAgentList(firstLeg, [
      agentSnapshot(SESSIONLESS_AGENT_ID, SHARED_PANE_ID, undefined),
      agentSnapshot(SESSIONFUL_AGENT_ID, SESSIONFUL_PANE_ID, "session-stable"),
    ]);
    await harness.settle();

    const firstSessionlessState = stateMessagesFor(messages, SESSIONLESS_AGENT_ID);
    const firstSessionfulState = stateMessagesFor(messages, SESSIONFUL_AGENT_ID);
    assert.equal(firstSessionlessState.length, 1);
    assert.equal(firstSessionfulState.length, 1);
    const firstSessionlessOccurrence = firstSessionlessState[0]!.message.occurrenceId;
    const firstSessionfulOccurrence = firstSessionfulState[0]!.message.occurrenceId;
    assert.equal(firstSessionlessState[0]!.message.sessionId, null);
    assert.equal(firstSessionfulState[0]!.message.sessionId, "session-stable");
    assert.equal(harness.authority.inspect(HARNESS_NODE_ID).legAcknowledged, true);
    const firstFence = harness.authority.announcedFence(HARNESS_NODE_ID);

    const secondLeg = openRawControl(HARNESS_SECRET, harness, "second-leg");
    sendAgentList(secondLeg, [
      agentSnapshot(SESSIONLESS_AGENT_ID, SHARED_PANE_ID, "session-successor"),
      agentSnapshot(SESSIONFUL_AGENT_ID, SESSIONFUL_PANE_ID, "session-stable"),
    ]);
    await harness.settle();

    const secondSessionlessState = stateMessagesFor(messages, SESSIONLESS_AGENT_ID);
    const secondSessionfulState = stateMessagesFor(messages, SESSIONFUL_AGENT_ID);
    assert.equal(secondSessionlessState.length, 2);
    assert.notEqual(
      secondSessionlessState[1]!.message.occurrenceId,
      firstSessionlessOccurrence,
      "the sessionless predecessor is not reused by the successor",
    );
    assert.equal(secondSessionlessState[1]!.message.sessionId, "session-successor");
    assert.equal(secondSessionfulState.length, 1);
    assert.equal(
      secondSessionfulState[0]!.message.occurrenceId,
      firstSessionfulOccurrence,
      "a usable-session record keeps its occurrence across replacement",
    );
    const statusMessages = messages.flatMap((entry) => {
      if (entry.message.type !== "agent.feed.status") {
        return [];
      }
      return [entry.message];
    });
    assert.deepEqual(statusMessages.map((message) => message.status), [
      "feed-unavailable",
      "feed-available",
      "feed-available",
      "feed-available",
    ]);
    assert.equal(
      statusMessages.filter((message) => message.status === "feed-unavailable").length,
      1,
      "replacement does not flap the machine feed status",
    );
    assert.equal(
      harness.authority.announcedFence(HARNESS_NODE_ID),
      firstFence + 1,
      "replacement keeps the existing monotonic fence sequence",
    );
    assert.equal(harness.authority.inspect(HARNESS_NODE_ID).legAcknowledged, true);

    const control = harness.dispatchAs(
      {
        sessionKey: { nodeId: HARNESS_NODE_ID, sessionId: "session-successor" },
        ownerId: OWNER_ID,
        epoch: 1,
      },
      "pane.occupancy",
      { paneId: SHARED_PANE_ID },
      false,
    );
    assert.equal(control.kind, "dispatched", "a control still passes after replacement acknowledgement");

    const lease = leases.claim(
      { nodeId: HARNESS_NODE_ID, sessionId: "session-successor" },
      OWNER_ID,
      "claim-feed-incarnation",
    );
    assert.equal(lease.type, "lease.granted");
    if (lease.type !== "lease.granted") {
      return;
    }
    const staleKill = await handler.handleClientMessage(
      {
        type: "agent.kill",
        requestId: "kill-old-occurrence",
        nodeId: HARNESS_NODE_ID,
        sessionId: "session-successor",
        agentId: SESSIONLESS_AGENT_ID,
        occurrenceId: firstSessionlessOccurrence,
        paneId: SHARED_PANE_ID,
        epoch: lease.epoch,
      },
      OWNER_ID,
      () => undefined,
    );
    assert.equal(staleKill.type, "error");
    if (staleKill.type !== "error") {
      return;
    }
    assert.equal(staleKill.code, "target-not-found");
    assert.equal(closeRequests.length, 0, "the predecessor occurrence never reaches the daemon port");
  } finally {
    removeSubscription();
    consumer.close();
    leases.disconnect(OWNER_ID);
    await harness.stop();
  }
});

void test("push-check evidence follows current control, sample order and receipt age", async (context) => {
  const harness = await fenceHarness();
  context.after(() => context.mock.restoreAll());
  context.after(() => harness.stop());
  await harness.connector.stop();
  await harness.settle();
  // A fractional receipt can round the computed age past the exact limit.
  let receiptTime = Math.floor(performance.now()) + 1;
  context.mock.method(performance, "now", () => receiptTime);
  const send = (socket: UplinkSocket, sequence: number, count: number | null) => socket.send(JSON.stringify({
    type: "connector.heartbeat", nonce: "push-checks-" + sequence, sentAtMilliseconds: sequence,
    pushChecks: { sequence, count, unavailable: count === null ? "ledger-unreadable" : null },
  }));
  const readings = () => harness.server.pushCheckReadings();
  const first = openRawControl(HARNESS_SECRET, harness, "push-check-first");
  sendAgentList(first, []);
  send(first, 2, 0);
  const { receivedAt, sample } = readings()[0]![1];
  assert.equal(receivedAt, receiptTime);
  receiptTime += 1;
  send(first, 2, 7);
  send(first, 1, 7);
  assert.equal(readings()[0]?.[1].receivedAt, receivedAt);
  assert.deepEqual(readings()[0]?.[1].sample, sample);
  const read = (age: number) => readFleetOccupancy([], [], receivedAt + age, 100, 90, readings()).nodes[HARNESS_NODE_ID];
  assert.equal(read(90)?.runningPushChecks, 0);
  assert.equal(read(91)?.pushCheckUnavailable, "expired");
  send(first, 3, null);
  assert.equal(readings()[0]?.[1].sample.unavailable, "ledger-unreadable");
  const next = openRawControl(HARNESS_SECRET, harness, "push-check-next");
  sendAgentList(next, []);
  assert.deepEqual(readings(), []);
  send(next, 1, 4);
  assert.equal(readings()[0]?.[1].sample.count, 4);
  next.close(1000, "test complete");
  assert.deepEqual(readings(), []);
});
