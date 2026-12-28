import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { PROTOCOL_VERSION_MAX, serverMessageSchema, type AgentFeedStatusMessage, type ServerMessage } from "@cairn/contract";
import {
  AGENT_CONFIG_REASON_MAX,
  CONNECTOR_PROTOCOL_VERSION,
  serializeFrame,
  type AgentConfigHead,
  type ConnectorToSidecarFrame,
  type DaemonFeedSource,
  type FeedSourceLifecycle,
  type HarnessReport,
} from "@cairn/contract/fleet";
import { composeHarnessStatus, type HarnessStatusComposition } from "../src/compose.ts";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { deriveHarnessStatuses, type HarnessSnapshot } from "../src/harness-status.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, type RouterHandlerContext } from "../src/router/index.ts";
import { memoryUplink, type MemoryUplink } from "./connector-uplink-memory-transport.mts";
import { startUplink } from "./connector-uplink-harness.mts";
import { withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const HOST = { nodeId: "host", secret: "host-credential" };
const MEMBER = { nodeId: "member", secret: "member-credential" };
const commitA = "a".repeat(40);
const commitB = "b".repeat(40);
const SILENCE_MS = 1_000;
const SYNCED = new Date().toISOString();
const COMPARED = ["cairn", "claudeCode", "codex"] as const;
const REFERENCE_UNKNOWN = { state: "unknown", reason: "reference-unknown" } as const;

function harness(commit: string, generation: number): HarnessReport {
  return {
    cairn: { status: "read", value: { version: "0.1.0", build: commit, generation } },
    agentConfig: { status: "read", value: { result: "success", commit, time: SYNCED, reason: "" } },
    claudeCode: { status: "read", value: { version: "2.1.296" } },
    codex: { status: "read", value: { version: "0.161.0" } },
    routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } } },
  };
}

/** The host's own daemon feed, as the sidecar reads it: not through the uplink. */
class LocalDaemonFeed implements DaemonFeedSource {
  public readonly nodeId = HOST.nodeId;
  public readonly heartbeatIntervalMs = SILENCE_MS / 4;
  private lifecycle: FeedSourceLifecycle | undefined;

  public subscribe(_listener: unknown, lifecycle: FeedSourceLifecycle): () => void {
    this.lifecycle = lifecycle;
    return () => { this.lifecycle = undefined; };
  }

  public open(): void {
    this.lifecycle?.open(1);
  }

  public close(): void {
    this.lifecycle?.closed("daemon feed closed");
  }
}

function openLeg(memory: MemoryUplink, secret: string, report: HarnessReport | undefined) {
  const socket = memory.dialRawLeg(secret, "none");
  assert.ok(socket);
  const send = (frame: ConnectorToSidecarFrame): void => socket.send(serializeFrame(frame));
  send({
    type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20,
    ...(report === undefined ? {} : { harness: report }),
  });
  send({ type: "connector.feed.status", status: "feed-available" });
  return {
    socket,
    send,
    heartbeat: (nonce: string, next: HarnessReport) => send({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1, harness: next }),
  };
}

type HostFeed = "local daemon" | "uplink";

/**
 * The sidecar's composition: the host machine reaches the feed from its local daemon, as compose
 * wires it, unless a case asks for the host's feed to come through its connector instead.
 */
function fixture(hostFeed: HostFeed) {
  return async (register: (cleanup: () => void | Promise<void>) => void) => {
    const memory = memoryUplink((secret) => [HOST, MEMBER].find((credential) => credential.secret === secret)?.nodeId);
    const holder: { status: HarnessStatusComposition | undefined } = { status: undefined };
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([HOST, MEMBER]),
      helloTimeoutMs: 2000, keepaliveTimeoutMs: 600_000, transportFactory: memory.transportFactory, localNodeId: HOST.nodeId,
      onHarnessInputChange: () => holder.status?.inputsChanged() });
    const localDaemon = new LocalDaemonFeed();
    const hostSource = hostFeed === "local daemon" ? localDaemon : server.feedSourceFor(HOST.nodeId);
    const consumerHolder: { current: FeedConsumer | undefined } = { current: undefined };
    const master: { head?: AgentConfigHead } = {};
    const status = composeHarnessStatus({ hostNodeId: HOST.nodeId, uplink: () => server, feed: () => consumerHolder.current, agentConfigHead: () => master.head });
    holder.status = status;
    const consumer = new FeedConsumer([hostSource, server.feedSourceFor(MEMBER.nodeId)], {
      heartbeatSilenceMs: SILENCE_MS, harnessFor: status.harnessFor, harnessReadFor: status.harnessRead, onAvailabilityChange: () => status.inputsChanged(),
    });
    consumerHolder.current = consumer;
    register(() => consumer.close());
    server.useFeedConsumer(consumer);
    const messages: ServerMessage[] = [];
    const leases = new LeaseRegistry({ ttlMs: 60000, onListenerError: () => undefined });
    const router = new FeedLeaseRouterController(consumer, leases, () => undefined);
    register(() => router.close());
    const context: RouterHandlerContext = { ownerId: "harness-browser", nodeIdDefault: HOST.nodeId, version: PROTOCOL_VERSION_MAX,
      peerCapabilities: [], send: (message) => messages.push(message), sendWithCompletion: (message) => { messages.push(message); return Promise.resolve(); }, terminate: () => undefined };
    router.openConnection(context);
    const disposition = router.createDispositionTable()["agent.feed.subscribe"];
    assert.equal(disposition.kind, "handler");
    if (disposition.kind === "handler") await disposition.handle({ type: "agent.feed.subscribe", requestId: "harness-subscribe" }, context);
    if (hostFeed === "local daemon") localDaemon.open();
    const latest = (nodeId: string): AgentFeedStatusMessage | undefined => messages
      .filter((message): message is AgentFeedStatusMessage & { nodeId?: string } => message.type === "agent.feed.status")
      .filter((message) => (message as { nodeId?: string }).nodeId === nodeId)
      .at(-1);
    /** What the browser was last told agrees with itself: members lose the reference exactly when the host's row does. */
    const assertConsistent = (step: string): void => {
      const host = latest(HOST.nodeId);
      const hostUsable = host?.status === "feed-available" && host.harness?.freshness === "current" && host.harness.report !== null;
      const memberDrift = latest(MEMBER.nodeId)?.harness?.drift;
      for (const field of COMPARED) {
        const withdrawn = isDeepStrictEqual(memberDrift?.[field], REFERENCE_UNKNOWN);
        assert.equal(withdrawn, !hostUsable, `${step}: ${field} is ${JSON.stringify(memberDrift?.[field])} while the host row is ${host?.status}/${host?.harness?.freshness}`);
      }
    };
    const readMaster = (commit: string): void => {
      master.head = { commit, requestedAt: Date.now() + 60_000 };
      status.inputsChanged();
    };
    return { memory, server, latest, localDaemon, assertConsistent, readMaster, consumer, master, status };
  };
}

void test("an old connector's hello without the report reads unknown on every field, never current", async () => {
  await withBoundedUplinkFixture(fixture("local daemon"), ({ memory, latest }) => {
    openLeg(memory, HOST.secret, harness(commitA, 712));
    openLeg(memory, MEMBER.secret, undefined);
    const status = latest(MEMBER.nodeId)?.harness;
    assert.ok(status);
    assert.equal(status.report, null);
    for (const field of [...COMPARED, "agentConfig"] as const) {
      assert.deepEqual(status.drift[field], { state: "unknown", reason: "not-reported" }, field);
    }
    assert.equal(latest(HOST.nodeId)?.harness?.drift.cairn.state, "current");
    return Promise.resolve();
  }, "old connector harness");
});

void test("a machine one commit behind is flagged, and its next report clears it on the same leg", async () => {
  await withBoundedUplinkFixture(fixture("local daemon"), ({ memory, latest }) => {
    openLeg(memory, HOST.secret, harness(commitA, 712));
    const member = openLeg(memory, MEMBER.secret, harness(commitB, 711));
    assert.deepEqual(latest(MEMBER.nodeId)?.harness?.drift.cairn, { state: "behind" });
    assert.equal(latest(MEMBER.nodeId)?.harness?.report?.cairn.status, "read");
    member.heartbeat("restored", harness(commitA, 712));
    assert.deepEqual(latest(MEMBER.nodeId)?.harness?.drift.cairn, { state: "current" });
    return Promise.resolve();
  }, "member drift clears");
});

void test("a new master commit reaches the browser without a connector report", async () => {
  await withBoundedUplinkFixture(fixture("local daemon"), ({ memory, latest, readMaster }) => {
    openLeg(memory, MEMBER.secret, harness(commitA, 712));
    assert.deepEqual(latest(MEMBER.nodeId)?.harness?.drift.agentConfig, { state: "unknown", reason: "head-unknown" });
    readMaster(commitA);
    assert.deepEqual(latest(MEMBER.nodeId)?.harness?.drift.agentConfig, { state: "current" });
    readMaster(commitB);
    assert.deepEqual(latest(MEMBER.nodeId)?.harness?.drift.agentConfig, { state: "behind" });
    return Promise.resolve();
  }, "agent config head");
});

void test("a reader that is not the page leaves the next change for the page to be told", async () => {
  await withBoundedUplinkFixture(fixture("local daemon"), ({ memory, latest, consumer, master, status }) => {
    openLeg(memory, MEMBER.secret, harness(commitA, 712));
    master.head = { commit: commitA, requestedAt: Date.now() + 60_000 };
    const read = consumer.readFeedStatuses().find(({ nodeId }) => nodeId === MEMBER.nodeId);
    assert.deepEqual(read?.message.harness?.drift.agentConfig, { state: "current" });
    status.inputsChanged();
    assert.deepEqual(latest(MEMBER.nodeId)?.harness?.drift.agentConfig, { state: "current" });
    return Promise.resolve();
  }, "unnoted read");
});

void test("the Agent config row is judged while the host's own machine is disconnected", () => {
  const snapshot: HarnessSnapshot = { hostNodeId: HOST.nodeId, hostLegConnected: false, now: Date.now(),
    agentConfigHead: { commit: commitB, requestedAt: Date.now() + 60_000 },
    machines: new Map([[MEMBER.nodeId, { available: true, reading: { report: harness(commitA, 712), freshness: "current" } }]]) };
  assert.deepEqual(deriveHarnessStatuses(snapshot).get(MEMBER.nodeId)?.drift.agentConfig, { state: "behind" });
});

void test("drift is a pure function of the snapshot: the host is a reference only with its leg up, its feed available and its report fresh", () => {
  const fresh = { report: harness(commitA, 712), freshness: "current" } as const;
  const member = { available: true, reading: { report: harness(commitA, 712), freshness: "current" } } as const;
  const snapshot = (hostLegConnected: boolean, available: boolean, freshness: "current" | "stale"): HarnessSnapshot => ({
    hostNodeId: HOST.nodeId,
    hostLegConnected,
    agentConfigHead: undefined,
    now: 0,
    machines: new Map([[HOST.nodeId, { available, reading: { ...fresh, freshness } }], [MEMBER.nodeId, member]]),
  });
  for (const hostLegConnected of [true, false]) {
    for (const available of [true, false]) {
      for (const freshness of ["current", "stale"] as const) {
        const input = snapshot(hostLegConnected, available, freshness);
        const before = structuredClone(input);
        const drift = deriveHarnessStatuses(input).get(MEMBER.nodeId)?.drift.cairn;
        const eligible = hostLegConnected && available && freshness === "current";
        assert.deepEqual(drift, eligible ? { state: "current" } : REFERENCE_UNKNOWN, JSON.stringify({ hostLegConnected, available, freshness }));
        assert.deepEqual(deriveHarnessStatuses(input), deriveHarnessStatuses(input), "same snapshot, same answer");
        assert.deepEqual(input, before, "the snapshot is not mutated");
      }
    }
  }
  const withoutHost: HarnessSnapshot = { hostNodeId: HOST.nodeId, hostLegConnected: true, agentConfigHead: undefined, now: 0, machines: new Map([[MEMBER.nodeId, member]]) };
  assert.deepEqual(deriveHarnessStatuses(withoutHost).get(MEMBER.nodeId)?.drift.cairn, REFERENCE_UNKNOWN);
});

void test("a pane-sourced reading with alternates reaches the browser from the hello and the heartbeat, and passes the browser validator", async () => {
  await withBoundedUplinkFixture(fixture("local daemon"), ({ memory, latest }) => {
    const alternate = { path: "/opt/homebrew/bin/codex", origin: "both", version: { status: "read", value: { version: "0.170.0" } } } as const;
    const withPane = (version: string): HarnessReport => ({ ...harness(commitA, 712),
      codex: { status: "read", value: { version }, source: "pane", path: "/opt/member/bin/codex", alternates: [alternate], alternatesTruncated: { total: 9 } },
      muse: { status: "unknown", reason: "not-a-file", source: "pane" },
      agy: { status: "read", value: { version: "1.6.1" }, source: "pane", path: "/opt/member/bin/agy",
        alternates: [{ path: "/opt/homebrew/bin/agy", origin: "service", version: { status: "read", value: { version: "1.5.0" } } }] } });
    openLeg(memory, HOST.secret, harness(commitA, 712));
    const member = openLeg(memory, MEMBER.secret, withPane("0.180.0"));
    assert.deepEqual(latest(MEMBER.nodeId)?.harness?.report, withPane("0.180.0"));
    member.heartbeat("pane", withPane("0.181.0"));
    const status = latest(MEMBER.nodeId);
    assert.deepEqual(status?.harness?.report, withPane("0.181.0"));
    assert.equal(serverMessageSchema.safeParse(status).success, true);
    const long = { ...withPane("0.181.0"), agentConfig: { status: "read", value: { result: "success", commit: commitA, time: SYNCED, reason: "x".repeat(AGENT_CONFIG_REASON_MAX + 1) } } };
    assert.equal(serverMessageSchema.safeParse({ ...status, harness: { ...status?.harness, report: long } }).success, false);
    return Promise.resolve();
  }, "pane harness round trip");
});
