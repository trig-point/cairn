import { machineDiskReader } from "../src/machine-disks.ts";
import { machineLoadSampler } from "../src/machine-load.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeProviderUsageFrame,
  decodeProviderUsageUpdate,
  MAX_USAGE_FRESHNESS_MS,
  parseConnectorFrame,
  PROVIDER_USAGE_VERSION,
  serializeFrame,
  type ProviderUsageEcho,
} from "@cairn/contract/fleet";
import type { CorpusPublicationSample } from "@cairn/contract";
import { WebSocket } from "ws";
import { FleetConnector } from "../src/connector.ts";
import { ProviderUsageHeartbeat } from "../src/uplink/provider-usage.ts";
import { webSocketUplink, type OwnedSocket, type UplinkKeepaliveOptions } from "../src/uplink/socket.ts";
import { ManualTimer } from "./support/manual-timer.mts";
import { waitUntil } from "./support/settle.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { closePeer, edgeShapedPeer, type EdgeShapedPeer } from "./support/edge-shaped-peer.mts";
import { fakeObservations } from "./support/fake-observation.mts";

const INTERVAL_MS = 20;
const TIMEOUT_MS = 10;

/**
 * The first frame on every leg. The sidecar closes a leg whose first frame is not the hello, so a
 * heartbeat may only follow it, never precede it.
 */
const HELLO_FRAME = serializeFrame({
  type: "connector.hello",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  forkCommit: "8504e5cf",
  daemonProtocolVersion: 20,
});

/** The sidecar's answer to the hello, which admits the leg. */
const ADMISSION_FRAME = serializeFrame({
  type: "connector.hello.ack",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  nodeId: "heartbeat-node",
  fence: 0,
});

type ConnectedUplink = Readonly<{
  socket: WebSocket;
  handoff: (listener: (text: string, matched?: boolean) => void) => void;
  timer: ManualTimer;
  diagnostics: string[];
  /** Frames the owner's router saw: every inbound frame the keepalive did not consume. */
  inbound: string[];
  /** The first frame on every leg, which starts the heartbeat. */
  sendHello: () => void;
  /** Sends the sidecar's first answer and waits for the connector to have taken it in. */
  admit: () => Promise<void>;
}>;

async function connectedUplink(
  peer: EdgeShapedPeer,
  heartbeatFields?: UplinkKeepaliveOptions["heartbeatFields"],
  corpusPublication?: () => CorpusPublicationSample | undefined,
): Promise<ConnectedUplink> {
  const socket = await openSocket(peer.url);
  const diagnostics: string[] = [];
  const inbound: string[] = [];
  const timer = new ManualTimer();
  const uplink = webSocketUplink(socket, {
    keepaliveIntervalMilliseconds: INTERVAL_MS,
    keepaliveTimeoutMilliseconds: TIMEOUT_MS,
    onDiagnostic: (message) => diagnostics.push(message),
    timer,
    ...(heartbeatFields === undefined ? {} : { heartbeatFields }),
    ...(corpusPublication === undefined ? {} : { corpusPublication }),
  });
  uplink.onMessage((text) => inbound.push(text));
  return {
    socket,
    handoff: (listener) => uplink.onHeartbeatAck?.(listener),
    timer,
    diagnostics,
    inbound,
    sendHello: () => {
      uplink.send(HELLO_FRAME);
    },
    admit: async () => {
      const peerSocket = await peer.awaitConnection();
      uplink.send(HELLO_FRAME);
      peerSocket.send(ADMISSION_FRAME);
      assert.equal(
        await waitUntil(() => inbound.includes(ADMISSION_FRAME), CONNECTOR_TEST_HANG_CEILING_MS),
        true,
        "the connector took in the sidecar's answer",
      );
    },
  };
}

async function openSocket(url: string): Promise<WebSocket> {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return socket;
}

function heartbeatNonces(received: readonly string[]): string[] {
  return received
    .map((text) => parseConnectorFrame(text))
    .filter((frame) => frame.type === "connector.heartbeat")
    .map((frame) => frame.nonce);
}

/** Settles the peer's pong, which is what leaves the echo deadline alone on its delay. */
async function awaitPongCleared(timer: ManualTimer): Promise<void> {
  assert.equal(
    await waitUntil(() => timer.countDelay(TIMEOUT_MS) === 1, CONNECTOR_TEST_HANG_CEILING_MS),
    true,
    "the peer's pong cleared the pong deadline and left the echo deadline armed",
  );
}

void test("an edge that answers protocol pings but swallows application frames is terminated", async () => {
  const peer = await edgeShapedPeer();
  const uplink = await connectedUplink(peer);

  try {
    await uplink.admit();
    const closed = once(uplink.socket, "close");
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(
      await waitUntil(() => heartbeatNonces(peer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS),
      true,
      "the connector sent an application heartbeat the edge cannot answer for the sidecar",
    );
    await awaitPongCleared(uplink.timer);
    uplink.timer.runDelay(TIMEOUT_MS);
    await closed;
    assert.equal(
      uplink.diagnostics.includes(
        `uplink keepalive: no heartbeat echo within ${String(TIMEOUT_MS)} ms`,
      ),
      true,
      "the diagnostic names the check that fired",
    );
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

void test("a peer that echoes every heartbeat keeps the socket open", async () => {
  const peer = await edgeShapedPeer();
  const uplink = await connectedUplink(peer);

  const matches: (boolean | undefined)[] = [];
  uplink.handoff((_text, matched) => matches.push(matched));
  try {
    await uplink.admit();
    for (const expectedCount of [1, 2, 3]) {
      uplink.timer.runDelay(INTERVAL_MS);
      assert.equal(
        await waitUntil(() => heartbeatNonces(peer.received).length === expectedCount, CONNECTOR_TEST_HANG_CEILING_MS),
        true,
        "the connector sent its heartbeat on the interval",
      );
      const nonces = heartbeatNonces(peer.received);
      peer.echo(nonces[nonces.length - 1] as string);
      assert.equal(
        await waitUntil(() => uplink.timer.countDelay(TIMEOUT_MS) === 0, CONNECTOR_TEST_HANG_CEILING_MS),
        true,
        "the echo cleared the deadline it answered",
      );
    }
    assert.equal(
      uplink.socket.readyState,
      WebSocket.OPEN,
      "an answered heartbeat holds the socket open",
    );
    assert.deepEqual(matches, [true, true, true]);
    assert.deepEqual(uplink.diagnostics, []);
    assert.deepEqual(uplink.inbound, [ADMISSION_FRAME], "the router never saw an echo");
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

void test("an echo carrying an earlier nonce cannot clear the current deadline", async () => {
  const peer = await edgeShapedPeer();
  const uplink = await connectedUplink(peer);

  const matches: (boolean | undefined)[] = [];
  uplink.handoff((_text, matched) => matches.push(matched));
  try {
    await uplink.admit();
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(
      await waitUntil(() => heartbeatNonces(peer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS),
      true,
    );
    const staleNonce = heartbeatNonces(peer.received)[0] as string;
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(
      await waitUntil(() => heartbeatNonces(peer.received).length === 2, CONNECTOR_TEST_HANG_CEILING_MS),
      true,
    );
    peer.echo(staleNonce);
    assert.equal(
      await waitUntil(
        () => uplink.diagnostics.includes(
          "uplink keepalive: ignored a heartbeat echo for an earlier nonce",
        ),
        CONNECTOR_TEST_HANG_CEILING_MS,
      ),
      true,
      "the stale echo was named rather than counted",
    );
    assert.deepEqual(matches, [false]);
    await awaitPongCleared(uplink.timer);
    const closed = once(uplink.socket, "close");
    uplink.timer.runDelay(TIMEOUT_MS);
    await closed;
    assert.equal(
      uplink.diagnostics.includes(
        `uplink keepalive: no heartbeat echo within ${String(TIMEOUT_MS)} ms`,
      ),
      true,
    );
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

void test("a peer that upgrades and pongs but never answers the hello is terminated", async () => {
  const peer = await edgeShapedPeer();
  const uplink = await connectedUplink(peer);

  try {
    await peer.awaitConnection();
    uplink.sendHello();
    const closed = once(uplink.socket, "close");
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(
      await waitUntil(() => heartbeatNonces(peer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS),
      true,
      "the hello alone starts the heartbeat, so an unanswered hello is still bounded",
    );
    await awaitPongCleared(uplink.timer);
    uplink.timer.runDelay(TIMEOUT_MS);
    await closed;
    assert.equal(
      uplink.diagnostics.includes(
        `uplink keepalive: no heartbeat echo within ${String(TIMEOUT_MS)} ms`,
      ),
      true,
      "the leg is released rather than stranded on edge pongs before admission",
    );
    assert.deepEqual(uplink.inbound, [], "the sidecar never answered anything at all");
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

void test("no heartbeat goes out before the leg has sent its hello", async () => {
  const peer = await edgeShapedPeer();
  const uplink = await connectedUplink(peer);

  try {
    await peer.awaitConnection();
    uplink.timer.runDelay(INTERVAL_MS);
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(
      await waitUntil(() => uplink.timer.countDelay(TIMEOUT_MS) === 0, CONNECTOR_TEST_HANG_CEILING_MS),
      true,
      "the peer's pongs cleared every pong deadline",
    );
    assert.deepEqual(
      peer.received,
      [],
      "the sidecar closes a leg whose first frame is not the hello, so nothing may precede it",
    );
    uplink.sendHello();
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(
      await waitUntil(() => heartbeatNonces(peer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS),
      true,
      "the hello is what starts the heartbeat",
    );
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

function heartbeats(received: readonly string[]): unknown[] {
  return received
    .map((text) => parseConnectorFrame(text))
    .filter((frame) => frame.type === "connector.heartbeat");
}

void test("a heartbeat carries the launch routes and the key baseline", async () => {
  const peer = await edgeShapedPeer();
  const uplink = await connectedUplink(peer, () => ({
    launchRoutes: { claude: { route: "configured", label: "MITM" } },
    launchEnvironment: { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 5 },
  }));
  try {
    await uplink.admit();
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(await waitUntil(() => heartbeats(peer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
    const [first] = heartbeats(peer.received) as Array<Record<string, unknown>>;
    assert.deepEqual(first?.launchRoutes, { claude: { route: "configured", label: "MITM" } });
    assert.deepEqual(first?.launchEnvironment, { anthropicApiKey: { status: "absent" }, observedAgeMilliseconds: 5 });
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

void test("a heartbeat carries the gateway key report read at that send", async () => {
  const peer = await edgeShapedPeer();
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  let fingerprint = first;
  const uplink = await connectedUplink(peer, () => ({ gatewayKey: { state: "present", fingerprint } }));
  try {
    await uplink.admit();
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(await waitUntil(() => heartbeats(peer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
    fingerprint = second;
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(await waitUntil(() => heartbeats(peer.received).length === 2, CONNECTOR_TEST_HANG_CEILING_MS), true);
    assert.deepEqual((heartbeats(peer.received) as Array<Record<string, unknown>>).map((heartbeat) => heartbeat.gatewayKey),
      [{ state: "present", fingerprint: first }, { state: "present", fingerprint: second }]);
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

void test("a heartbeat whose launch fields throw still goes out, without them", async () => {
  const peer = await edgeShapedPeer();
  const uplink = await connectedUplink(peer, () => {
    throw new Error("unreadable");
  });
  try {
    await uplink.admit();
    uplink.timer.runDelay(INTERVAL_MS);
    assert.equal(await waitUntil(() => heartbeats(peer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
    const [first] = heartbeats(peer.received) as Array<Record<string, unknown>>;
    assert.equal(Object.hasOwn(first ?? {}, "launchRoutes"), false);
    assert.ok(uplink.diagnostics.some((line) => line.startsWith("uplink keepalive: heartbeat fields could not be read")));
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }
});

void test("each heartbeat carries the publication sample read at that send, and none without a supplier", async () => {
  const peer = await edgeShapedPeer();
  const samples: CorpusPublicationSample[] = [
    { sampleId: 1, sampleAgeMilliseconds: 5, result: { kind: "none-yet" } },
    { sampleId: 2, sampleAgeMilliseconds: 40, result: { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 } },
  ];
  let sends = 0;
  const uplink = await connectedUplink(peer, undefined, () => samples[Math.min(sends++, samples.length - 1)]);
  try {
    await uplink.admit();
    for (const expected of samples) {
      uplink.timer.runDelay(INTERVAL_MS);
      const nonces = await waitUntil(() => heartbeatNonces(peer.received).length === expected.sampleId, CONNECTOR_TEST_HANG_CEILING_MS);
      assert.equal(nonces, true, "the connector sent its heartbeat on the interval");
      const frames = peer.received.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.heartbeat");
      assert.deepEqual(frames.at(-1)?.corpusPublication, { kind: "sample", sample: expected });
      peer.echo(heartbeatNonces(peer.received).at(-1) as string);
      await waitUntil(() => uplink.timer.countDelay(TIMEOUT_MS) === 0, CONNECTOR_TEST_HANG_CEILING_MS);
    }
  } finally {
    uplink.socket.terminate();
    await closePeer(peer);
  }

  const plainPeer = await edgeShapedPeer();
  const plain = await connectedUplink(plainPeer);
  try {
    await plain.admit();
    plain.timer.runDelay(INTERVAL_MS);
    assert.equal(await waitUntil(() => heartbeatNonces(plainPeer.received).length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
    const heartbeat = plainPeer.received.map((text) => JSON.parse(text) as Record<string, unknown>).find((frame) => frame.type === "connector.heartbeat");
    assert.equal(heartbeat !== undefined && Object.hasOwn(heartbeat, "corpusPublication"), false);
  } finally {
    plain.socket.terminate();
    await closePeer(plainPeer);
  }
});


void test("machine CPU resets independently of Windows load and RAM", () => {
  let user = 10;
  const sample = machineLoadSampler({
    platform: "win32", loadavg: () => [0, 0, 0], freemem: () => 0, totalmem: () => 8,
    cpus: () => [{ model: "test", speed: 0, times: { user, sys: 0, nice: 0, idle: 0, irq: 0 } }],
  });
  assert.deepEqual(sample(), { sequence: 1, cpuBusy: null, cpuCount: 1, loadAverage: null, loadAverageUnsupported: true, memory: { freeBytes: 0, totalBytes: 8 } });
  user += 1;
  assert.equal(sample().cpuBusy, 1);
  user = 1;
  assert.equal(sample().cpuBusy, null);
});

void test("the heartbeat carries the last disk reading, never waits for a disk, and drops one that got old", async () => {
  const gigabyte = 1e9;
  const probe = (device: number, free: number) => ({ device, space: { freeBytes: free * gigabyte, totalBytes: 100 * gigabyte } });
  const answers = new Map<string, () => Promise<ReturnType<typeof probe>>>([
    ["/state", () => Promise.resolve(probe(1, 30))], ["/lanes", () => Promise.resolve(probe(1, 30))]]);
  const diagnostics: string[] = [];
  let now = 0;
  const read = machineDiskReader({ state: "/state", lanes: "/lanes" }, message => { diagnostics.push(message); },
    folder => answers.get(folder)!(), () => now);
  const sample = machineLoadSampler(undefined, read);
  const later = async (milliseconds: number) => { now += milliseconds; sample(); await nextTurn(); return sample().disks; };
  assert.equal("disks" in sample(), false, "nothing is known before the first answer");
  const space = (free: number) => probe(1, free).space;
  assert.deepEqual(await later(1), { state: space(30) }, "one disk is told once");
  answers.set("/lanes", () => Promise.resolve(probe(2, 4)));
  assert.deepEqual(await later(60_000), { state: space(30), lanes: space(4) });
  answers.set("/lanes", () => Promise.reject(new Error("gone")));
  assert.deepEqual(await later(60_000), { state: space(30), lanes: null });
  assert.deepEqual(await later(60_000), { state: space(30), lanes: null });
  assert.deepEqual(diagnostics, ["The lanes disk could not be read"]);
  answers.set("/lanes", () => new Promise(() => undefined));
  answers.set("/state", () => Promise.resolve(probe(1, 29)));
  assert.deepEqual(await later(60_000), { state: space(29), lanes: null });
  answers.set("/state", () => Promise.resolve(probe(1, 28)));
  assert.deepEqual(await later(240_000), { state: space(28), lanes: null }, "a hanging folder never holds up the other one");
  answers.set("/state", () => new Promise(() => undefined));
  assert.deepEqual(await later(60_000), { state: space(28), lanes: null }, "a hanging disk leaves the last reading");
  assert.deepEqual(await later(180_000), { state: null, lanes: null });
});

void test("one disk never looks like two while a folder has not answered or fails", async () => {
  const space = { freeBytes: 3, totalBytes: 100 };
  const good = () => Promise.resolve({ device: 1, space });
  let state: () => ReturnType<typeof good> = () => new Promise(() => undefined);
  let now = 0;
  const reader = () => machineDiskReader({ state: "/state", lanes: "/lanes" }, () => undefined, folder => folder === "/state" ? state() : good(), () => now);
  const hanging = reader();
  await nextTurn();
  assert.equal(hanging(), undefined);
  now = 180_001;
  hanging();
  await nextTurn();
  assert.deepEqual(hanging(), { state: null, lanes: space }, "a folder that never answers is not read");
  state = good;
  const failing = reader();
  await nextTurn();
  assert.deepEqual(failing(), { state: space });
  state = () => Promise.reject(new Error("denied"));
  now += 60_000;
  failing();
  await nextTurn();
  assert.deepEqual(failing(), { state: space });
});

void test("the disk reader reads this machine's own disk", async () => {
  const read = machineDiskReader({ state: tmpdir(), lanes: tmpdir() }, message => { assert.fail(message); });
  assert.ok(await waitUntil(() => read() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
  const disks = read()!;
  assert.ok(disks.state !== null && disks.state.freeBytes > 0 && disks.state.freeBytes <= disks.state.totalBytes);
  assert.equal(disks.lanes, undefined);
});

void test("provider usage stays independent and fenced to its admitted connection", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async () => {
  const peer = await edgeShapedPeer();
  const heartbeatTimer = new ManualTimer();
  const pollTimer = new ManualTimer();
  const reconnectTimer = new ManualTimer();
  let now = 0.25;
  let current = true;
  let checks = 0;
  let claudePolls = 0;
  let hung: AbortSignal | undefined;
  let admissions = 0;
  const connector = new FleetConnector({
    uplinkUrl: peer.url,
    credential: { nodeId: "heartbeat-node", secret: "heartbeat-fixture-secret" },
    daemon: { clientSocketPath: "/unused", forkCommit: "8504e5cf", protocolVersion: 20, helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536,
      reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
    feedSource: { nodeId: "heartbeat-node", subscribe: (_event, lifecycle) => {
      lifecycle?.open?.(1);
      return () => undefined;
    } },
    observationFactory: fakeObservations().factory,
    onDiagnostic: (message) => { if (message === "connector admitted as node heartbeat-node") admissions += 1; },
    reconnectInitialDelayMs: INTERVAL_MS, reconnectMaxDelayMs: INTERVAL_MS, reconnectDelayTimer: reconnectTimer,
    keepaliveIntervalMs: INTERVAL_MS, keepaliveTimeoutMs: TIMEOUT_MS, keepaliveTimer: heartbeatTimer,
    providerUsage: {
      now: () => now, timer: pollTimer,
      sources: { claude: { port: 47001 }, codex: { port: 47002, guestPasswordPath: "/unused" } },
      readers: {
        claude: () => Promise.resolve({
          read: () => {
            claudePolls += 1;
            return Promise.resolve({ provider: "claude", version: PROVIDER_USAGE_VERSION,
              status: "available", observedAt: new Date(now).toISOString(), accounts: [] });
          },
          isCurrent: () => { checks += 1; return Promise.resolve(current); },
        }),
        codex: () => Promise.resolve({
          read: (signal) => {
            hung = signal;
            return new Promise<never>((_resolve, reject) =>
              signal.addEventListener("abort", () => reject(new Error("poll aborted")), { once: true }));
          },
          isCurrent: () => Promise.resolve(true),
        }),
      },
    },
  });
  const grants: ProviderUsageEcho = { version: PROVIDER_USAGE_VERSION, grants: {
    claude: { port: 47001, generation: 1 }, codex: { port: 47002, generation: 1 },
  } };
  const until = async (condition: () => boolean, message: string) => {
    assert.ok(await waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS), message);
  };
  const updates = () => peer.received.flatMap((text) => decodeProviderUsageFrame(text) ?? []);
  const isHeartbeat = (text: string) => text.startsWith('{"type":"connector.heartbeat",');
  async function heartbeat(socket: WebSocket, echo?: unknown, beforeEcho?: () => void): Promise<string> {
    const before = peer.received.length;
    heartbeatTimer.runDelay(INTERVAL_MS);
    await until(() => peer.received.slice(before).some(isHeartbeat), "heartbeat");
    const raw = peer.received.slice(before).find(isHeartbeat);
    const frame = parseConnectorFrame(raw ?? "");
    assert.ok(frame.type === "connector.heartbeat");
    assert.deepEqual(frame.providerUsageProbe?.ports, { claude: 47001, codex: 47002 });
    beforeEcho?.();
    socket.send(JSON.stringify({ type: "connector.heartbeat.ack", nonce: frame.nonce, providerUsage: echo }));
    await until(() => heartbeatTimer.countDelay(TIMEOUT_MS) === 0, "heartbeat echo matched");
    return frame.nonce;
  }
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    socket.send(ADMISSION_FRAME);
    await until(() => admissions === 1, "older plane admitted the connector");
    await heartbeat(socket);
    await heartbeat(socket, { ...grants, version: -1 });
    assert.equal(claudePolls, 0);
    const pollNonce = await heartbeat(socket, grants);
    await until(() => hung !== undefined && updates().length === 1, "Claude publishes while Codex hangs");
    const first = updates()[0];
    assert.equal(first?.pollNonce, pollNonce);
    assert.equal(decodeProviderUsageUpdate(first?.body)?.status, "available");
    socket.send(serializeFrame({ type: "connector.heartbeat.ack", nonce: pollNonce, providerUsage: grants }));
    await heartbeat(socket);
    assert.equal(updates().length, 1);
    await heartbeat(socket, grants);
    await until(() => updates().length === 2, "unacknowledged revision retried");
    assert.deepEqual(updates()[1], first);
    current = false;
    await heartbeat(socket, grants);
    await until(() => checks === 3, "retry credential check refused");
    current = true;
    await heartbeat(socket, grants);
    now = 18_000;
    pollTimer.runDelay(18_000);
    await until(() => updates().length >= 3, "hung provider withdrew at its deadline");
    assert.deepEqual(updates().slice(2).map((frame) => decodeProviderUsageUpdate(frame.body)),
      [{ provider: "codex", version: PROVIDER_USAGE_VERSION, status: "unavailable", reason: "read-failed" }]);
    assert.ok(hung?.aborted);
    socket.close();
    await until(() => reconnectTimer.countDelay(INTERVAL_MS) === 1, "reconnect scheduled");
    reconnectTimer.runNext();
    const nextPeer = await once(peer.server, "connection");
    const next = nextPeer[0] as WebSocket;
    next.send(ADMISSION_FRAME);
    await until(() => admissions === 2, "new control link admitted");
    const newNonce = await heartbeat(next, grants);
    await until(() => updates().length === 4, "new connection polled without waiting for the interval");
    assert.equal(claudePolls, 2);
    assert.deepEqual(updates()[3] && [updates()[3]?.revision, updates()[3]?.pollNonce], [1, newNonce]);
    await until(() => hung?.aborted === false, "new Codex poll started");
    const retired = hung;
    const confirmed = { ...grants, grants: {
      claude: { port: 47001, generation: 1, receivedRevision: 1 }, codex: { port: 47002, generation: 2 },
    } };
    const nextPermit = await heartbeat(next, confirmed);
    assert.equal(retired?.aborted, true, "new grant canceled prior work");
    await until(() => hung !== retired, "replacement grant started fresh work");
    now += 60_000;
    pollTimer.runDelay(60_000);
    await until(() => updates().length === 5, "poll was due at 60 seconds");
    assert.deepEqual(updates().slice(4).map(({ revision, pollNonce }) => [revision, pollNonce]), [[2, nextPermit]]);
    const expired = await heartbeat(next, confirmed, () => { now += MAX_USAGE_FRESHNESS_MS; });
    const fresh = await heartbeat(next, confirmed);
    await until(() => updates().length >= 6, "fresh echo restarted polling");
    assert.notEqual(fresh, expired);
    assert.equal(updates()[5]?.pollNonce, fresh);
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("logs the provider and count of unknown accounts when the count changes", async () => {
  let now = 0;
  let unknown = 0;
  let sends = 0;
  let current = true;
  let checks = 0;
  const logged: string[] = [];
  const observedAt = "2026-11-22T06:00:00.000Z";
  const row = { provider: "claude", displayLabel: null, observedAt, fiveHour: { status: "unavailable" },
    weekly: { status: "unavailable" } } as const;
  const heartbeat = new ProviderUsageHeartbeat({
    now: () => now, timer: new ManualTimer(), sources: { claude: { port: 47001 } },
    readers: { claude: () => Promise.resolve({
      read: () => Promise.resolve({ provider: "claude", version: PROVIDER_USAGE_VERSION, status: "available", observedAt,
        accounts: [{ ...row, accountState: "active" },
          ...Array.from({ length: unknown }, () => ({ ...row, accountState: "unknown" as const }))] }),
      isCurrent: () => { checks += 1; return Promise.resolve(current); },
    }) },
  }, () => ({ socket: { bufferedBytes: () => 0 }, sendChecked: () => { sends += 1; return true; } }) as unknown as OwnedSocket,
  (message) => logged.push(message));
  let nonce = 0;
  for (const [count, stillCurrent] of [[0, true], [2, true], [2, true], [3, false], [3, true], [1, true], [0, true]] as const) {
    unknown = count;
    current = stillCurrent;
    now += 60_000;
    nonce += 1;
    const before = sends;
    const checked = checks;
    const lines = logged.length;
    heartbeat.fields(String(nonce), now);
    heartbeat.acknowledge(String(nonce), { version: PROVIDER_USAGE_VERSION, grants: { claude: { port: 47001, generation: 1 } } });
    assert.ok(await waitUntil(() => stillCurrent ? sends > before : checks > checked, CONNECTOR_TEST_HANG_CEILING_MS), "reading settled");
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!stillCurrent) assert.deepEqual([sends, logged.length], [before, lines], "a discarded reading is not logged");
  }
  heartbeat.close();
  assert.deepEqual(logged, [2, 3, 1, 0].map((count) => `claude accounts in an unknown state: ${count}`));
});
