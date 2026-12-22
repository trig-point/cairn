import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { countLiveLanes } from "../src/feed/lane-counts.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  openUplinkSocket,
  startUplink,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };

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
    await waitForUplinkCondition(() => consumer.getRoster().length === 1, "cached list reaches the browser feed");
    assert.equal(total(), null);
    send({ type: "connector.feed.status", status: "feed-available" });
    send({ type: "connector.feed", event: { event: "agent.list", agents: [] } });
    await waitForUplinkCondition(() => consumer.getRoster().length === 0, "fresh empty list reaches the browser feed");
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
      // the last three transitions rather than the whole list.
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
