import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MAX_USAGE_REPLY_BYTES, USAGE_REQUEST_DEADLINE_MS, wireMessageTable, type ClientMessage, type ServerMessage } from "@cairn/contract";
import WebSocket from "ws";
import { LANE_MESSAGE_TYPES, MAX_USAGE_SNAPSHOT_BYTES, type UsageSnapshot } from "@cairn/contract/fleet";
import { createMuseUsage } from "../src/connector-uplink/muse-usage.ts";
import { createGeminiUsage } from "../src/connector-uplink/gemini-usage.ts";
import { MessageRouter, type RouterDispositionTable, type RouterHandlerContext } from "../src/router/index.ts";
import type { SidecarConnection } from "../src/sidecar.ts";
import { createTrackedWorkDispositions } from "../src/tracked-work-read.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

const LANE_NODE_ID = "member-a";

class LaneTestSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;
  public bufferedAmount = 0;
  public readonly sentFrames: ServerMessage[] = [];

  public send(data: string, callback?: (error?: Error) => void): void {
    this.sentFrames.push(JSON.parse(data) as ServerMessage);
    callback?.();
  }

  public close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1000, Buffer.alloc(0));
  }

  public terminate(): void {
    this.close();
  }
}

async function flushDispatch(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Every client message type reaches a handler that records it, so a refusal is the router's alone. */
function recordingTable(handled: ClientMessage[]): RouterDispositionTable {
  const clientTypes = Object.entries(wireMessageTable)
    .filter(([, definition]) => definition.direction === "client-to-server")
    .map(([messageType]) => messageType);
  return Object.fromEntries(clientTypes.map((messageType) => [messageType, {
    kind: "handler",
    handle: (message: ClientMessage) => {
      handled.push(message);
    },
  }])) as unknown as RouterDispositionTable;
}

function connect(router: MessageRouter, laneNodeId: string | undefined,
  authority: Pick<SidecarConnection, "operatorAccess" | "setupHostCurrent" | "laneCredentialCurrent" | "revoked"> = {}): LaneTestSocket {
  const socket = new LaneTestSocket();
  router.onConnection({
    socket: socket as unknown as WebSocket,
    version: 33,
    peerCapabilities: [],
    ownerId: "lane-owner",
    inputOrigin: authority.operatorAccess !== undefined ? "operator" : "automation",
    ...(laneNodeId === undefined ? {} : { laneNodeId }),
    ...authority,
  });
  return socket;
}

const usageGet = { type: "usage.get", requestId: "usage-probe", version: 2 };
const usage: UsageSnapshot = { version: 2, evaluatedAt: "2026-11-22T00:00:00.000Z", nextFreshnessInMs: null,
  providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } };

function sendUsage(socket: LaneTestSocket, frame = usageGet): void {
  socket.emit("message", Buffer.from(JSON.stringify(frame)), false);
}

void test("usage checks authority and version before returning a strict bounded snapshot", () => {
  let reads = 0;
  let connection: RouterHandlerContext | undefined;
  const router = new MessageRouter({ dispositions: recordingTable([]), nodeIdDefault: "host",
    onConnectionOpen: (opened) => { if (opened.operatorAccess !== undefined) connection = opened; },
    readUsageSnapshot: () => { reads += 1; return { ...usage, email: "private@example.invalid", credential: "private-credential" }; } });
  const operator = connect(router, undefined, { operatorAccess: TEST_OPERATOR_ACCESS });
  for (const [socket, frame, code, requestId] of [
    [connect(router, undefined, { setupHostCurrent: () => true }), { ...usageGet, version: 3 }, "unauthorized", usageGet.requestId],
    [operator, { ...usageGet, version: 3 }, "unknown-message-type", usageGet.requestId],
    [operator, { ...usageGet, type: "usage.snapshot", requestId: "x".repeat(65) }, "unknown-message-type", undefined],
    [operator, usageGet, "internal", usageGet.requestId],
  ] as const) {
    sendUsage(socket, frame);
    const reply = socket.sentFrames.at(-1);
    assert.deepEqual(reply?.type === "error" && [reply.code, reply.requestId], [code, requestId]);
  }
  assert.equal(reads, 1);
  assert.doesNotMatch(JSON.stringify(operator.sentFrames), /private@example|private-credential/u);
  const longest = { machine: "x".repeat(64) };
  const frame = { type: "usage.snapshot" as const, requestId: "x".repeat(64), snapshot: '"'.repeat(MAX_USAGE_SNAPSHOT_BYTES),
    balancers: { claude: longest, codex: longest, gemini: longest } };
  assert.equal(Buffer.byteLength(JSON.stringify(frame)), MAX_USAGE_REPLY_BYTES);
  connection?.send({ ...frame, snapshot: "界" + frame.snapshot.slice(1) });
  assert.deepEqual(operator.sentFrames.at(-1), { type: "error", requestId: frame.requestId, code: "reply-over-cap", message: "Usage reply too large" });
});

void test("a Gemini read that fails or answers wrongly leaves the Claude and Codex parts as they are", () => {
  for (const [gemini, expectedName] of [
    [(): never => { throw new Error("made-up"); }, "Error"],
    [() => ({ status: "available", email: "made-up@example.invalid" }) as never, "ZodError"],
  ] as const) {
    const logged: unknown[] = [];
    const router = new MessageRouter({ dispositions: recordingTable([]), nodeIdDefault: "host",
      diagnostics: (...words: unknown[]) => { logged.push(words); }, readUsageSnapshot: () => usage, readGeminiUsage: gemini });
    const socket = connect(router, undefined, { operatorAccess: TEST_OPERATOR_ACCESS });
    sendUsage(socket);
    // In the same turn: no reply waits for Gemini.
    const reply = socket.sentFrames.at(-1);
    assert.deepEqual(reply?.type === "usage.snapshot" && JSON.parse(reply.snapshot), usage);
    assert.doesNotMatch(JSON.stringify(logged), /made-up/u);
    assert.equal(logged.length, 1);
    assert.match(JSON.stringify(logged[0]), new RegExp(`the Gemini read failed \\(${expectedName}\\)`, "u"));
  }
});

void test("usage.get limits is refused from browsers, omitted without the flag even when warm, and oversized replies fail without dropping Gemini", async () => {
  const measuredAt = "2026-12-28T12:00:00.000Z";
  const resetAt = "2026-12-28T17:00:00.000Z";
  const readWindow = { status: "read" as const, percentUsed: 30, resetAt, measuredAt, after: null };
  let snapshotReads = 0;
  const readGemini = createGeminiUsage({
    gateway: () => ({ capabilities: ["balancer.accounts"] }),
    clock: () => ({ wallMs: Date.parse(measuredAt), monotonicMs: 0 }),
    dispatch: () => Promise.resolve({
      status: "usage",
      accounts: { status: "read", rows: [{ state: "active", pausedUntil: null, counts: null, limits: { fiveHour: readWindow, weekly: readWindow } }] },
      keys: { status: "read", rows: [] },
    }),
  });
  const router = new MessageRouter({
    dispositions: recordingTable([]), nodeIdDefault: "host",
    readUsageSnapshot: () => { snapshotReads += 1; return usage; },
    readGeminiUsage: readGemini,
  });
  const operator = connect(router, undefined, { operatorAccess: TEST_OPERATOR_ACCESS });
  const lane = connect(router, LANE_NODE_ID, { laneCredentialCurrent: () => true, revoked: new AbortController().signal });

  sendUsage(operator, { ...usageGet, limits: true } as typeof usageGet);
  assert.deepEqual(operator.sentFrames.at(-1), { type: "error", code: "unauthorized", requestId: usageGet.requestId, message: "Usage access denied" });
  assert.equal(snapshotReads, 0, "browser limits request is refused before reading usage");

  sendUsage(operator, { ...usageGet, limits: false } as unknown as typeof usageGet);
  assert.equal(operator.sentFrames.at(-1)?.type === "error" && operator.sentFrames.at(-1)?.code, "validation-failed");

  sendUsage(lane, { ...usageGet, limits: true } as typeof usageGet);
  await flushDispatch();
  sendUsage(lane, { ...usageGet, limits: true } as typeof usageGet);
  const withLimits = lane.sentFrames.at(-1);
  assert.equal(withLimits?.type, "usage.snapshot");
  const parsedWith = JSON.parse(withLimits.snapshot) as UsageSnapshot;
  assert.ok(parsedWith.gemini?.status === "available" && parsedWith.gemini.accounts.status === "read");
  assert.equal(parsedWith.gemini.accounts.rows[0]?.fiveHour?.status, "available");

  for (const socket of [lane, operator]) {
    sendUsage(socket, usageGet);
    const plain = socket.sentFrames.at(-1);
    assert.equal(plain?.type, "usage.snapshot");
    const parsedPlain = JSON.parse(plain.snapshot) as UsageSnapshot;
    assert.ok(parsedPlain.gemini?.status === "available" && parsedPlain.gemini.accounts.status === "read");
    assert.equal(parsedPlain.gemini.accounts.rows[0]?.fiveHour, undefined, "no windows without limits: true, even with a warm cache");
    assert.equal(parsedPlain.gemini.accounts.rows[0]?.weekly, undefined);
  }

  const tightRouter = new MessageRouter({
    dispositions: recordingTable([]), nodeIdDefault: "host",
    readUsageSnapshot: () => usage,
    readGeminiUsage: readGemini,
    maxUsageSnapshotBytes: Buffer.byteLength(JSON.stringify(usage)) + 5,
  });
  const tightLane = connect(tightRouter, LANE_NODE_ID, { laneCredentialCurrent: () => true, revoked: new AbortController().signal });
  sendUsage(tightLane, { ...usageGet, limits: true } as typeof usageGet);
  assert.deepEqual(tightLane.sentFrames.at(-1), {
    type: "error", requestId: usageGet.requestId, code: "reply-over-cap", message: "Usage reply too large",
  });
});

void test("Muse demand stays off browser and count reads and settles a rejected connector operation separately", async () => {
  const sent: unknown[] = [];
  let gateway = "gateway";
  let now = 0, busy = true;
  const diagnostics: string[] = [];
  const measuredAt = usage.evaluatedAt;
  const muse = { status: "available", measuredAt, fiveHour: { percentUsed: 0, resetAt: null }, weekly: "not-reported" } as const;
  const readMuseUsage = createMuseUsage(() => gateway, (nodeId, request, budgetMs) => {
    sent.push([nodeId, request, budgetMs]);
    if (nodeId === "destination") return Promise.resolve({ status: "muse-usage",
      muse: busy ? { status: "unavailable", reason: "reading" } : muse });
    if (nodeId === "other") return Promise.resolve({ status: "unavailable", reason: "not-in-gateway" });
    return Promise.reject(new Error("old connector"));
  }, message => diagnostics.push(message), () => ({ wallMs: Date.parse(measuredAt), monotonicMs: now }));
  let invalid = false;
  const router = new MessageRouter({ dispositions: recordingTable([]), nodeIdDefault: "host",
    diagnostics: (message: unknown) => diagnostics.push(String(message)),
    readUsageSnapshot: () => usage,
    readMuseUsage: () => invalid ? { ...muse, stale: { fiveHour: false, weekly: false }, measuredAt: "invalid" } : readMuseUsage() });
  const browser = connect(router, undefined, { operatorAccess: TEST_OPERATOR_ACCESS });
  const lane = connect(router, LANE_NODE_ID, { laneCredentialCurrent: () => true, revoked: new AbortController().signal });
  const limits = { ...usageGet, limits: true, museUsage: true };
  sendUsage(browser, limits);
  sendUsage(lane);
  sendUsage(lane, { ...usageGet, museUsage: true });
  sendUsage(lane, { ...usageGet, limits: true });
  const legacy = lane.sentFrames.at(-1);
  assert.equal(legacy?.type, "usage.snapshot");
  assert.deepEqual(JSON.parse(legacy.snapshot), usage);
  assert.deepEqual(sent, []);
  const read = () => {
    sendUsage(lane, limits);
    const reply = lane.sentFrames.at(-1);
    assert.equal(reply?.type, "usage.snapshot");
    return JSON.parse(reply.snapshot) as UsageSnapshot;
  };
  assert.deepEqual(read().muse, { status: "unavailable", reason: "reading", limitsReading: true });
  await flushDispatch();
  assert.deepEqual(read(), { ...usage, muse: { status: "unavailable", reason: "failed" } });
  assert.deepEqual(diagnostics, ["muse usage: read failed (Error)"]);
  assert.deepEqual(sent, [["gateway", { balancer: "gemini", op: "muse-usage", limits: true }, 18_000]]);
  gateway = "destination";
  assert.equal(read().muse?.status, "unavailable");
  await flushDispatch();
  assert.deepEqual(read().muse, { status: "unavailable", reason: "reading", limitsReading: true });
  busy = false;
  now += 1_000;
  read();
  await flushDispatch();
  assert.deepEqual(read().muse, { ...muse, stale: { fiveHour: false, weekly: false } });
  const limited = new MessageRouter({ dispositions: recordingTable([]), nodeIdDefault: "host",
    readUsageSnapshot: () => usage, readMuseUsage, maxUsageSnapshotBytes: Buffer.byteLength(JSON.stringify(usage)) });
  const tightLane = connect(limited, LANE_NODE_ID, { laneCredentialCurrent: () => true, revoked: new AbortController().signal });
  sendUsage(tightLane, limits);
  const reply = tightLane.sentFrames.at(-1);
  assert.equal(reply?.type, "usage.snapshot");
  assert.deepEqual(JSON.parse(reply.snapshot), usage);
  gateway = "other";
  read();
  await flushDispatch();
  assert.deepEqual(read().muse, { status: "not-installed" });
  invalid = true;
  assert.deepEqual(read(), { ...usage, muse: { status: "unavailable", reason: "failed" } });
  assert.match(diagnostics.at(-1) ?? "", /usage: Muse read failed \(ZodError\)/u);
});

void test("the balancers' machines travel beside the snapshot, and a failed read leaves the snapshot as it is", () => {
  const balancers = { claude: { machine: "gateway-box" }, gemini: {} };
  for (const [readBalancerMachines, sent] of [
    [() => balancers, balancers],
    [(): never => { throw new Error("made-up"); }, undefined],
  ] as const) {
    const router = new MessageRouter({ dispositions: recordingTable([]), nodeIdDefault: "host",
      readUsageSnapshot: () => usage, readBalancerMachines });
    const socket = connect(router, undefined, { operatorAccess: TEST_OPERATOR_ACCESS });
    sendUsage(socket);
    const reply = socket.sentFrames.at(-1);
    assert.deepEqual(reply?.type === "usage.snapshot" && [JSON.parse(reply.snapshot), reply.balancers], [usage, sent]);
  }
});

void test("usage drops expired, backpressured and no longer admitted replies at the send boundary", (context) => {
  let now = 0;
  let admitted = true;
  let afterRead = (): void => undefined;
  const revoked = new AbortController();
  const router = new MessageRouter({ dispositions: recordingTable([]), nodeIdDefault: "host", monotonicNow: () => now,
    readUsageSnapshot: () => { afterRead(); return usage; } });
  const socket = connect(router, LANE_NODE_ID, { revoked: revoked.signal, laneCredentialCurrent: () => admitted });
  for (const fence of [() => { socket.bufferedAmount = 1; }, () => { admitted = false; },
    () => { now += USAGE_REQUEST_DEADLINE_MS; }, () => revoked.abort()]) {
    afterRead = fence;
    sendUsage(socket);
    socket.bufferedAmount = 0;
    admitted = true;
  }
  const wallTime = Date.now();
  context.mock.timers.enable({ apis: ["Date"], now: wallTime });
  const operator = connect(router, undefined, {
    operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: wallTime + 1 } });
  afterRead = () => context.mock.timers.tick(1);
  sendUsage(operator);
  assert.deepEqual([socket.sentFrames, operator.sentFrames], [[], []]);
});

void test("a lane connection is refused every message outside the lane list, before any handler runs", async () => {
  const handled: ClientMessage[] = [];
  const router = new MessageRouter({ dispositions: recordingTable(handled), nodeIdDefault: "host-node" });
  const socket = connect(router, LANE_NODE_ID);
  const mustRefuse = ["agent.rename", "agent.restart", "agent.forget", "fleet.join.answer", "corpus.approval",
    "corpus.cancel", "session.input", "session.keys", "occurrence.keys",
    "pane.attach", "agent.question.answer", "directory.list", "tracked-work.register", "tracked-work.remove", "tracked-work.orchestrator.set", "tracked-work.workflow.set", "tracked-work.board-setting.request", "tracked-work.workflow-setting.request"];
  // hello is refused earlier, as a handshake-only message, whatever the connection.
  const refused = Object.entries(wireMessageTable)
    .filter(([messageType, definition]) => definition.direction === "client-to-server" && messageType !== "hello"
      && !LANE_MESSAGE_TYPES.has(messageType as ClientMessage["type"]))
    .map(([messageType]) => messageType);
  assert.deepEqual(mustRefuse.filter((messageType) => !refused.includes(messageType)), [], "every named type is outside the lane list");
  for (const messageType of refused) {
    socket.emit("message", Buffer.from(JSON.stringify({ type: messageType, requestId: `refused-${messageType}` })), false);
  }
  await flushDispatch();
  assert.deepEqual(handled, []);
  const replies = socket.sentFrames.map((frame) => frame.type === "error" ? `${frame.requestId ?? ""} ${frame.code}` : frame.type);
  assert.deepEqual([...replies].sort(), refused.map((messageType) => `refused-${messageType} unauthorized`).sort());
});

void test("CAI-5905: a lane's agent.parent.set reaches its handler, while agent.rename stays refused", async () => {
  const handled: ClientMessage[] = [];
  const router = new MessageRouter({ dispositions: recordingTable(handled), nodeIdDefault: "host-node" });
  const socket = connect(router, LANE_NODE_ID, { laneCredentialCurrent: () => true, revoked: new AbortController().signal });
  const target = { nodeId: LANE_NODE_ID, agentId: "agent-1", occurrenceId: "occurrence-1", epoch: 1 };
  const parentSet = { type: "agent.parent.set", requestId: "lane-parent", ...target, parentNodeId: null, parentAgentId: null } as const;
  socket.emit("message", Buffer.from(JSON.stringify(parentSet)), false);
  socket.emit("message", Buffer.from(JSON.stringify({ type: "agent.rename", requestId: "lane-rename", ...target, name: "renamed" })), false);
  await flushDispatch();
  assert.deepEqual(handled, [parentSet]);
  assert.deepEqual(socket.sentFrames, [{ type: "error", requestId: "lane-rename", code: "unauthorized",
    message: "A lane connection cannot send agent.rename", fieldPath: "type" }]);
});

void test("CAI-5803: a lane's valid tracked-work register, remove and orchestrator frames are refused by the router before any handler runs", async () => {
  const handled: ClientMessage[] = [];
  const router = new MessageRouter({ dispositions: recordingTable(handled), nodeIdDefault: "host-node" });
  const socket = connect(router, LANE_NODE_ID, { laneCredentialCurrent: () => true, revoked: new AbortController().signal });
  const writes = [
    { type: "tracked-work.register", requestId: "lane-register", version: "1", registration: "{" },
    { type: "tracked-work.remove", requestId: "lane-remove", version: "1", itemId: "item-1" },
    { type: "tracked-work.orchestrator.set", requestId: "lane-orchestrator", version: "1", itemId: "item-1", name: "lane-1" },
    { type: "tracked-work.workflow.set", requestId: "lane-workflow", version: "1", itemId: "item-1", value: null },
  ] as const;
  for (const frame of writes) socket.emit("message", Buffer.from(JSON.stringify(frame)), false);
  await flushDispatch();
  assert.deepEqual(handled, []);
  assert.deepEqual(socket.sentFrames, writes.map(({ type, requestId }) =>
    ({ type: "error", requestId, code: "unauthorized", message: `A lane connection cannot send ${type}`, fieldPath: "type" })));
});

void test("CAI-5803: a lane's tracked-work read is answered while current, refused on the wire once stale, and dropped unsent once revoked in the queue", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "router-lane-"));
  const opened = TrackedWorkStore.open(join(directory, "state.tracked-work"));
  assert.equal(opened.kind, "opened");
  context.after(() => { opened.store.close(); rmSync(directory, { recursive: true, force: true }); });
  const tracked = createTrackedWorkDispositions({ store: () => opened.store, connections: [{ connectionId: "linear" }], policyFor: () => assert.fail("no items"),
    refreshItem: () => undefined, cancelItem: () => undefined });
  const reads: string[] = [];
  const pageRoute = tracked["tracked-work.page.get"];
  if (pageRoute.kind !== "handler") return assert.fail("no page handler");
  let releaseQueue = (): void => undefined;
  const queued = new Promise<void>((resolve) => { releaseQueue = resolve; });
  const router = new MessageRouter({ nodeIdDefault: "host-node", dispositions: { ...recordingTable([]), ...tracked,
    "agent.spawn.stuck.list": { kind: "handler", handle: () => queued },
    "tracked-work.page.get": { kind: "handler", handle: (message, handlerContext) => { reads.push(message.requestId); return pageRoute.handle(message, handlerContext); } } } });
  let current = true;
  const lane = connect(router, LANE_NODE_ID, { laneCredentialCurrent: () => current, revoked: new AbortController().signal });
  const readFrame = (requestId: string) => Buffer.from(JSON.stringify({ type: "tracked-work.page.get", requestId, version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) }));
  lane.emit("message", readFrame("live"), false);
  await flushDispatch();
  current = false;
  lane.emit("message", readFrame("stale"), false);
  await flushDispatch();
  assert.deepEqual(lane.sentFrames.map((frame) => [frame.type, "requestId" in frame ? frame.requestId : undefined]),
    [["tracked-work.page.snapshot", "live"], ["error", "stale"]]);
  assert.deepEqual(lane.sentFrames[1], { type: "error", requestId: "stale", code: "unauthorized", message: "Tracked work access denied" });

  current = true;
  const revocation = new AbortController();
  const revoked = connect(router, LANE_NODE_ID, { laneCredentialCurrent: () => current, revoked: revocation.signal });
  revoked.emit("message", Buffer.from(JSON.stringify({ type: "agent.spawn.stuck.list", requestId: "holds-queue", nodeId: LANE_NODE_ID })), false);
  revoked.emit("message", readFrame("queued"), false);
  await flushDispatch();
  revocation.abort();
  releaseQueue();
  await flushDispatch();
  assert.deepEqual([reads, revoked.sentFrames], [["live", "stale"], []]);
});
