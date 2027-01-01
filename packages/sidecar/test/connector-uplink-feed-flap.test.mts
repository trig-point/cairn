import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { DEFAULT_INSTALL_CONNECTOR_REDIAL_MS, DEFAULT_INSTALL_FEED } from "@cairn/contract/install-config";
import { Deadline } from "@cairn/herdr-client";
import type { UplinkSocket } from "@cairn/connector";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  parseSidecarFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { FeedConsumer } from "../src/feed/consumer.ts";
import type { AgentFeedMessage, AttributedAgentFeedStatusMessage } from "../src/feed/index.ts";
import { countLiveLanes } from "../src/feed/lane-counts.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  openUplinkSocket,
  scriptedFeedSource,
  startUplink,
  withUplinkFixture,
} from "./connector-uplink-harness.mts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const { heartbeatIntervalMilliseconds: FEED_POLL_MS, heartbeatSilenceMilliseconds: FEED_SILENCE_MS } = DEFAULT_INSTALL_FEED;
const MACHINE_RECOVERY_MS = DEFAULT_INSTALL_CONNECTOR_REDIAL_MS + 2 * (FEED_SILENCE_MS - FEED_POLL_MS);

const AGENT_LIST_EVENT = {
  event: "agent.list",
  agents: [
    {
      terminal_id: "term_1",
      agent_status: "working",
      agent: "claude",
      name: "lane-a",
      pane_id: "w0P:p1",
      workspace_id: "w0P",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-1" },
    },
  ],
};

const HELLO = {
  type: "connector.hello",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  forkCommit: "8504e5cf",
  daemonProtocolVersion: 20,
};

function sendFeedStatus(socket: UplinkSocket, status: "feed-available" | "feed-unavailable", reason?: string): void {
  socket.send(JSON.stringify({ type: "connector.feed.status", status, reason }));
}

function withFeedOutages(run: (fixture: {
  consumer: FeedConsumer;
  server: Awaited<ReturnType<typeof startUplink>>;
  redial: () => UplinkSocket;
  offline: () => AgentFeedMessage[];
  browserStatuses: () => AttributedAgentFeedStatusMessage[];
  corpusStatuses: () => AttributedAgentFeedStatusMessage[];
}) => void | Promise<void>, machineName?: string): Promise<void> {
  const { source: observer } = scriptedFeedSource("corpus-observer");
  return withUplinkFixture(async (register) => {
    const wire = memoryUplink(secret => secret === CREDENTIAL.secret ? CREDENTIAL.nodeId : undefined);
    const server = await startUplink(register, {
      bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([CREDENTIAL]),
      transportFactory: wire.transportFactory, canonicalCorpusNodeId: CREDENTIAL.nodeId,
    });
    const consumer = new FeedConsumer([observer, server.feedSourceFor(CREDENTIAL.nodeId)], {
      heartbeatSilenceMs: FEED_SILENCE_MS,
      machineNameFor: () => machineName,
      actionCapabilitiesFor: nodeId => server.actionCapabilitiesFor(nodeId),
      canonicalCorpusNodeId: CREDENTIAL.nodeId,
      corpusHostFor: (nodeId, browserDisplay) => server.corpusHostFor(nodeId, browserDisplay),
    });
    register(() => consumer.close());
    server.useFeedConsumer(consumer);
    const redial = () => {
      const socket = wire.dialRawLeg(CREDENTIAL.secret);
      assert.ok(socket);
      socket.onMessage(text => {
        const frame = parseSidecarFrame(text);
        if (frame.type === "connector.action.request" && frame.action === "pane.input") {
          socket.send(JSON.stringify({ type: "connector.action.reply", requestId: frame.requestId,
            action: frame.action, outcome: "ok", result: { accepted: true } }));
        }
      });
      socket.send(JSON.stringify({ ...HELLO, capabilities: ["pane.input", "transcript.read"] }));
      return socket;
    };
    const messages: AgentFeedMessage[] = [];
    consumer.subscribe(message => messages.push(message), { browserDisplay: true });
    const statusesFor = (wantedNode: string) => messages.flatMap(({ nodeId, message }) =>
      nodeId === wantedNode && message.type === "agent.feed.status" ? [{ nodeId, message }] : []);
    return {
      consumer, server, redial,
      browserStatuses: () => statusesFor(CREDENTIAL.nodeId),
      offline: () => statusesFor(CREDENTIAL.nodeId).filter(({ message }) => message.unavailable === "offline"),
      corpusStatuses: () => statusesFor(observer.nodeId),
    };
  }, async fixture => run(fixture));
}

function sendFreshRoster(socket: UplinkSocket): void {
  sendFeedStatus(socket, "feed-available");
  socket.send(JSON.stringify({ type: "connector.feed", event: AGENT_LIST_EVENT }));
}

void test("a single control close takes the write route away without showing offline after a clean redial", async (context) => {
  await withFeedOutages(async ({ consumer, server, redial, offline, browserStatuses }) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let writes = 0;
      const { actionDispatcher } = server;
      const write = () => actionDispatcher.dispatch(CREDENTIAL.nodeId, "pane.input",
        { paneId: AGENT_LIST_EVENT.agents[0]!.pane_id, text: "automated input" }, {
          deadline: Deadline.after(FEED_SILENCE_MS, Date.now), fence: 1, daemonGeneration: 1, mutation: true,
          onSent: () => { writes += 1; },
        });
      const socket = redial();
      sendFreshRoster(socket);
      assert.notEqual(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
      assert.partialDeepStrictEqual(await write(), { outcome: "ok" });
      socket.terminate();
      assert.equal(server.hasControlLeg(CREDENTIAL.nodeId), false);
      assert.equal(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
      assert.equal(consumer.getFeedStatuses().find(({ nodeId }) => nodeId === CREDENTIAL.nodeId)?.message.status, "feed-unavailable");
      assert.equal(browserStatuses().at(-1)?.message.status, "feed-available");
      assert.partialDeepStrictEqual(browserStatuses().at(-1)?.message, { reason: "Reconnecting to node-a." });
      assert.deepEqual(browserStatuses().at(-1)?.message.actionCapabilities, []);
      const replay: AgentFeedMessage[] = [];
      const unsubscribe = consumer.subscribe(frame => replay.push(frame), { browserDisplay: true });
      unsubscribe();
      assert.ok(replay.some(({ message }) => message.type === "agent.state" && message.agentId === AGENT_LIST_EVENT.agents[0]?.terminal_id));
      assert.ok(replay.some(({ nodeId, message }) => nodeId === CREDENTIAL.nodeId
        && message.type === "agent.feed.status" && message.status === "feed-available" && message.rosterComplete === true));
      assert.partialDeepStrictEqual(await write(), { outcome: "refused", cause: "no-control-connection" });
      assert.equal(writes, 1);
      context.mock.timers.tick(DEFAULT_INSTALL_CONNECTOR_REDIAL_MS);
      sendFreshRoster(redial());
      assert.notEqual(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
      context.mock.timers.tick(MACHINE_RECOVERY_MS);
      assert.equal(offline().length, 0, "a recovered control close must not publish an offline frame");
    } finally {
      context.mock.timers.reset();
    }
  });
});

void test("the held reason uses the machine name when it was renamed", async () => {
  await withFeedOutages(({ redial, browserStatuses }) => {
    const socket = redial();
    sendFreshRoster(socket);
    socket.terminate();
    assert.equal(browserStatuses().at(-1)?.message.reason, "Reconnecting to Studio Mac.");
  }, "Studio Mac");
});

void test("one daemon feed failure invalidates the roster without showing an outage after recovery", async () => {
  await withFeedOutages(({ consumer, server, redial, offline, browserStatuses }) => {
    const socket = redial();
    sendFreshRoster(socket);
    assert.notEqual(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
    assert.ok(browserStatuses().at(-1)?.message.actionCapabilities?.includes("pane.input"));
    sendFeedStatus(socket, "feed-unavailable");
    assert.equal(server.hasControlLeg(CREDENTIAL.nodeId), true);
    assert.equal(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
    assert.partialDeepStrictEqual(browserStatuses().at(-1)?.message, { reason: "Reconnecting to node-a." });
    assert.deepEqual(browserStatuses().at(-1)?.message.actionCapabilities, ["pane.input", "transcript.read"]);
    sendFreshRoster(socket);
    assert.notEqual(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
    assert.ok(browserStatuses().at(-1)?.message.actionCapabilities?.includes("pane.input"));
    assert.equal(offline().length, 0, "a recovered daemon feed failure must not publish an offline frame");
    sendFeedStatus(socket, "feed-unavailable", "first read failed");
    assert.equal(offline().length, 0);
    sendFeedStatus(socket, "feed-unavailable", "retry failed");
    assert.equal(offline().length, 1, "the next failed daemon recovery confirms the outage");
    assert.partialDeepStrictEqual(offline().at(-1)?.message, { reason: "retry failed" });
    sendFeedStatus(socket, "feed-unavailable", "daemon stopped");
    assert.partialDeepStrictEqual(offline().at(-1)?.message, { reason: "daemon stopped" });
  });
});

void test("a reconnect hello and cached list do not prevent a confirmed offline notice", async (context) => {
  await withFeedOutages(({ consumer, redial, offline, browserStatuses }) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const socket = redial();
      sendFreshRoster(socket);
      assert.notEqual(consumer.latestFeedObservation(CREDENTIAL.nodeId), undefined);
      socket.terminate();
      const replacement = redial();
      replacement.send(JSON.stringify({ type: "connector.feed", event: { ...AGENT_LIST_EVENT, fresh: false } }));
      assert.equal(consumer.latestFeedObservation(CREDENTIAL.nodeId), undefined);
      assert.equal(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
      context.mock.timers.tick(MACHINE_RECOVERY_MS - 1);
      assert.equal(offline().length, 0, "a reconnect awaiting its roster stays inside the recovery window");
      context.mock.timers.tick(1);
      assert.equal(offline().length, 1, "a cached list must not cancel the recovery deadline");
      assert.equal(browserStatuses().at(-1)?.message.status, "feed-unavailable");
      sendFreshRoster(replacement);
      assert.partialDeepStrictEqual(browserStatuses().at(-1)?.message, { status: "feed-available", rosterComplete: true });
      assert.notEqual(consumer.latestFeedObservation(CREDENTIAL.nodeId), undefined);
      assert.notEqual(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
    } finally {
      context.mock.timers.reset();
    }
  });
});

void test("one recovered canonical control close does not show host-unreachable", async (context) => {
  await withFeedOutages(({ redial, corpusStatuses, browserStatuses }) => {
    const corpusWarnings = () => corpusStatuses().filter(({ message }) => message.corpusHost?.state === "host-unreachable");
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const socket = redial();
      sendFreshRoster(socket);
      const previousWarnings = corpusWarnings().length;
      assert.ok(previousWarnings > 0, "the observer received the initial canonical-host warning");
      const beforeClose = browserStatuses().length;
      socket.terminate();
      assert.equal(browserStatuses().length - beforeClose, 1, "the canonical machine receives one close status");
      const replacement = redial();
      sendFreshRoster(replacement);
      assert.equal(corpusWarnings().length, previousWarnings, "a recovered control close must not warn that the corpus host is unreachable");
      sendFeedStatus(replacement, "feed-unavailable", "daemon read failed");
      replacement.terminate();
      context.mock.timers.tick(MACHINE_RECOVERY_MS - DEFAULT_INSTALL_CONNECTOR_REDIAL_MS + FEED_POLL_MS - 1);
      assert.equal(corpusWarnings().length, previousWarnings);
      context.mock.timers.tick(1);
      assert.equal(corpusWarnings().length, previousWarnings + 1);
      assert.equal(browserStatuses().at(-1)?.message.reason, "connector control connection closed");
      const returning = redial();
      sendFeedStatus(returning, "feed-available");
      assert.equal(corpusStatuses().at(-1)?.message.corpusHost, null, "the control leg clears the corpus warning before the roster arrives");
      returning.send(JSON.stringify({ type: "connector.feed", event: AGENT_LIST_EVENT }));
    } finally {
      context.mock.timers.reset();
    }
  });
});

void test("a cached reconnect list cannot prove a known empty inventory", async () => {
  await withBoundedUplinkFixture(async (register) => {
    const server = await startUplink(register, {
      bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([CREDENTIAL]), helloTimeoutMs: 2_000,
    });
    const consumer = new FeedConsumer([server.feedSourceFor(CREDENTIAL.nodeId)], { heartbeatSilenceMs: 30_000 });
    register(() => consumer.close());
    const dial = () => openUplinkSocket(register, server.address().port, machineSubprotocols(CREDENTIAL.secret));
    return { consumer, dial, first: await dial() };
  }, async ({ consumer, dial, first }) => {
    const total = () => countLiveLanes(consumer.laneCountInventory()).total;
    first.send(JSON.stringify(HELLO));
    first.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    first.send(JSON.stringify({ type: "connector.feed", event: AGENT_LIST_EVENT }));
    await waitForUplinkCondition(() => total() === 1, "initial inventory is known");
    first.close();
    await waitForUplinkCondition(() => total() === null, "disconnect invalidates the inventory");
    const next = await dial();
    const send = (frame: unknown) => next.send(JSON.stringify(frame));
    send(HELLO);
    send({ type: "connector.feed", event: AGENT_LIST_EVENT });
    const barrier = once(next, "pong");
    next.ping();
    await awaitUplinkOperation(barrier, "cached list reaches the sidecar");
    assert.equal(total(), null);
    assert.equal(consumer.rosterGenerationFor(CREDENTIAL.nodeId), undefined);
    send({ type: "connector.feed.status", status: "feed-available" });
    send({ type: "connector.feed", event: { event: "agent.list", agents: [] } });
    await waitForUplinkCondition(() => consumer.rosterGenerationFor(CREDENTIAL.nodeId) !== undefined, "fresh empty list completes the roster");
    assert.equal(consumer.getRoster().length, 0);
    assert.equal(total(), 0);
  });
});

/**
 * A daemon feed flap is routine: a herdr restart, or the connector booting first. The machine must
 * come back on its own control connection rather than staying absent until that connection cycles.
 */
void test("a daemon feed flap recovers without cycling the control connection", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
      });
      const consumer = new FeedConsumer([server.feedSourceFor(CREDENTIAL.nodeId)], {
        heartbeatSilenceMs: 30_000,
      });
      register(() => {
        consumer.close();
      });
      const seen: string[] = [];
      consumer.subscribe((message) => {
        seen.push(
          message.message.type === "agent.feed.status"
            ? `${message.message.type}:${message.message.status}`
            : message.message.type,
        );
      });
      const socket = await awaitUplinkOperation(
        openUplinkSocket(
          register,
          server.address().port,
          machineSubprotocols(CREDENTIAL.secret),
        ),
        "feed flap control socket open",
      );
      return { seen, send: (frame: unknown): void => socket.send(JSON.stringify(frame)) };
    },
    async ({ seen, send }) => {
      send(HELLO);
      send({ type: "connector.feed.status", status: "feed-available" });
      await waitForUplinkCondition(
        () => seen.includes("agent.feed.status:feed-available"),
        "the machine's first feed-available",
      );

      send({
        type: "connector.feed.status",
        status: "feed-unavailable",
        reason: "daemon restarted",
      });
      await waitForUplinkCondition(
        () => seen.includes("agent.feed.status:feed-unavailable"),
        "the flap to reach the consumer",
      );

      // The same control connection recovers: the daemon came back, the connector did not reconnect.
      send({ type: "connector.feed.status", status: "feed-available" });
      send({ type: "connector.feed", event: AGENT_LIST_EVENT });
      await waitForUplinkCondition(
        () => seen.includes("agent.state"),
        "the agent list forwarded after recovery to reach the consumer",
      );
      // The consumer announces a machine absent before it has ever been heard from, so the flap is
      // the last four statuses rather than the whole list.
      assert.deepEqual(
        seen.filter((entry) => entry.startsWith("agent.feed.status")).slice(-4),
        [
          "agent.feed.status:feed-available",
          "agent.feed.status:feed-unavailable",
          "agent.feed.status:feed-available",
          "agent.feed.status:feed-available",
        ],
        "the machine reports available, unavailable, then available before and after its list",
      );
      assert.equal(
        seen.lastIndexOf("agent.state") > seen.lastIndexOf("agent.feed.status:feed-unavailable"),
        true,
        "the forwarded agent list arrives after the recovery, not before the flap",
      );
    },
  );
});
