import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FleetConnector, localReviewSeatPath, requestLocalReviewSeat, startLocalReviewSeat, type LocalReviewSeatRequest, type ReviewSeatWorker } from "@cairn/connector";
import { configSchema, DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS } from "@cairn/contract/config";
import { CONNECTOR_PROTOCOL_VERSION, decodeSocketText, machineSubprotocols, MAX_REVIEW_SEAT_FOCUS_BYTES, MEMBER_QUALIFICATION_PATH, MEMBER_QUALIFICATION_REPLY, parseSidecarFrame,
  REVIEW_SEAT_BUDGET_MS, REVIEW_SEAT_REQUEST, REVIEW_SEAT_SETTLE_MS, reviewSeatCancel, reviewSeatReply,
  versionMismatchCloseReason, type MachineCredential, type ReviewSeatClock, type ReviewSeatReply, type ReviewSeatRequest,
  type ReviewSeatStart } from "@cairn/contract/fleet";
import { WebSocketServer } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { ReviewSeatRouter } from "../src/connector-uplink/review-seat.ts";
import { openUplinkSocket, scriptedFeedSource, uplinkUrlFor, type ResourceRegistrar } from "./connector-uplink-harness.mts";
import { waitForUplinkCondition, withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";
import { sidecarConfig, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

// The last protocol version without review seats.
const BEFORE_REVIEW_SEATS = 59;
const service = { nodeId: "review-service", secret: randomUUID() };
const worker = { nodeId: "review-worker", secret: randomUUID() };
const hub = "review-hub";
const start: ReviewSeatStart = {
  type: REVIEW_SEAT_REQUEST, kind: "start", attempt: "a5f5dcb1-0402-4f67-81c6-87205d662f97", requestId: "panel123:codex",
  fingerprint: "a".repeat(64), repository: "cairn", pr: 1, head: "b".repeat(40), baseTip: "c".repeat(40), mergeBase: "d".repeat(40),
  baseBranch: "main", focus: "lens", budgetMs: REVIEW_SEAT_BUDGET_MS,
};
const result = { outcome: "reviewed", text: "reviewed pin" } as const;
const second = { ...start, attempt: "b231ee6e-2865-40e6-914b-5c32235be0f9" };
const posix = { skip: process.platform === "win32", timeout: TEST_HANG_CEILING_MILLISECONDS };

function rig() {
  const caller = { nodeId: service.nodeId, protocolVersion: CONNECTOR_PROTOCOL_VERSION };
  const executor = { nodeId: worker.nodeId, protocolVersion: CONNECTOR_PROTOCOL_VERSION };
  const outsider = { nodeId: "another-member", protocolVersion: CONNECTOR_PROTOCOL_VERSION };
  const legs = new Map([caller, executor, outsider].map(leg => [leg.nodeId, leg]));
  const sent: { leg: typeof caller; frame: ReviewSeatReply | ReviewSeatRequest }[] = [];
  let now = 0;
  const timers = new Map<() => void, number>();
  const clock: ReviewSeatClock = { now: () => now, after: (delay, callback) => {
    timers.set(callback, now + delay); return () => { timers.delete(callback); };
  } };
  const router = new ReviewSeatRouter(service.nodeId, worker.nodeId, nodeId => legs.get(nodeId),
    (leg, frame) => { sent.push({ leg, frame }); return true; }, clock);
  return { router, caller, executor, outsider, sent,
    replace: (leg: typeof caller) => { const replacement = { ...leg }; legs.set(leg.nodeId, replacement); router.legGone(leg); return replacement; },
    advance: (by: number) => {
      now += by;
      for (const [callback, deadline] of timers) if (deadline <= now) { timers.delete(callback); callback(); }
    },
  };
}

void test("refuses a start from another admitted member", () => {
  const { router, outsider, sent } = rig();
  router.receive(outsider, start);
  assert.deepEqual(sent, [{ leg: outsider, frame: reviewSeatReply(start, { outcome: "refused", code: "denied" }) }]);
});

void test("names the worker that speaks an old protocol", posix, async () => {
  await withBoundedUplinkFixture(register => composed(register, worker.nodeId), async ({ call }) => {
    assert.deepEqual(await call(), { outcome: "upgrade", nodeId: worker.nodeId, message: `Upgrade Cairn on ${worker.nodeId}` });
  });
});

void test("binds replies and replay to the request pins and one pending slot", () => {
  const { router, caller, executor, sent } = rig();
  router.receive(caller, start);
  assert.deepEqual(sent.shift(), { leg: executor, frame: { ...start, budgetMs: REVIEW_SEAT_BUDGET_MS - REVIEW_SEAT_SETTLE_MS } });
  router.receive(caller, second);
  assert.deepEqual(sent.shift()?.frame, reviewSeatReply(second, { outcome: "refused", code: "unconfirmed" }));
  const another = { ...second, requestId: "panel456:codex" };
  router.receive(caller, another);
  assert.deepEqual(sent.shift()?.frame, reviewSeatReply(another, { outcome: "refused", code: "busy" }));
  router.receive(executor, reviewSeatReply(second, result));
  router.receive(caller, reviewSeatReply(start, result));
  assert.deepEqual(sent, []);
  router.receive(executor, reviewSeatReply(start, result));
  router.receive(caller, second);
  const changedPin = { ...second, fingerprint: "d".repeat(64) };
  router.receive(caller, changedPin);
  assert.deepEqual(sent, [
    { leg: caller, frame: reviewSeatReply(start, result) },
    { leg: caller, frame: reviewSeatReply(second, result) },
    { leg: caller, frame: reviewSeatReply(changedPin, { outcome: "refused", code: "pin-mismatch" }) },
  ]);
});

void test("caller replacement cancels the worker and ignores its late reply", () => {
  const { router, caller, executor, sent, replace } = rig();
  router.receive(caller, start);
  sent.length = 0;
  const replacement = replace(caller);
  router.receive(executor, reviewSeatReply(start, result));
  router.receive(replacement, second);
  assert.deepEqual(sent, [{ leg: executor, frame: reviewSeatCancel(start) },
    { leg: replacement, frame: reviewSeatReply(second, { outcome: "refused", code: "unconfirmed" }) }]);
});

void test("worker replacement settles the caller and ignores both workers' late replies", () => {
  const { router, caller, executor, sent, replace } = rig();
  router.receive(caller, start);
  sent.length = 0;
  const replacement = replace(executor);
  router.receive(replacement, reviewSeatReply(start, result));
  router.receive(executor, reviewSeatReply(start, result));
  assert.deepEqual(sent, [{ leg: caller, frame: reviewSeatReply(start, { outcome: "refused", code: "unconfirmed" }) }]);
});

void test("hub expiry cancels the worker and tombstones the request", () => {
  const { router, caller, executor, sent, advance } = rig();
  const settled = { ...start, requestId: "panel789:codex", budgetMs: REVIEW_SEAT_BUDGET_MS / 2 };
  router.receive(caller, settled);
  router.receive(executor, reviewSeatReply(settled, result));
  router.receive(caller, start);
  sent.length = 0;
  advance(settled.budgetMs - 1);
  assert.equal(router["receipts"].has(settled.requestId), true);
  advance(1);
  assert.equal(router["receipts"].has(settled.requestId), false);
  advance(start.budgetMs - settled.budgetMs - 1);
  assert.deepEqual(sent, []);
  advance(1);
  assert.equal(sent.length, 2);
  router.receive(executor, reviewSeatReply(start, result));
  router.receive(caller, second);
  assert.deepEqual(sent, [{ leg: executor, frame: reviewSeatCancel(start) },
    { leg: caller, frame: reviewSeatReply(start, { outcome: "refused", code: "expired" }) },
    { leg: caller, frame: reviewSeatReply(second, { outcome: "refused", code: "expired" }) }]);
});

function openConnector(register: ResourceRegistrar, uplinkUrl: string, credential: MachineCredential,
  reviewSeatWorker?: ReviewSeatWorker, onDiagnostic: (message: string) => void = () => undefined) {
  const connector = new FleetConnector({
    uplinkUrl, credential, ...(reviewSeatWorker === undefined ? {} : { reviewSeatWorker }), onDiagnostic,
    feedSource: scriptedFeedSource(credential.nodeId).source,
    reconnectInitialDelayMs: TEST_HANG_CEILING_MILLISECONDS, reconnectMaxDelayMs: TEST_HANG_CEILING_MILLISECONDS,
    daemon: { clientSocketPath: "unused.sock", protocolVersion: 20, forkCommit: "8504e5cf",
      helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS, maxFrameBytes: 4_194_304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
      reobserveBudget: 2, reobserveWindowMs: TEST_HANG_CEILING_MILLISECONDS, baselineTimeoutMs: TEST_HANG_CEILING_MILLISECONDS },
  });
  register(() => connector.stop());
  connector.start();
  return connector;
}

async function composed(register: ResourceRegistrar, seatWorkerNodeId: string | undefined, stub?: ReviewSeatWorker) {
  const directory = await mkdtemp(join(tmpdir(), "rs-"));
  register(() => rm(directory, { recursive: true, force: true }));
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = directory;
  register(() => {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
  });
  const machines = await Promise.all([service, worker].map(async identity => {
    const credentialPath = join(directory, identity.nodeId + ".json");
    await writeFile(credentialPath, JSON.stringify(identity), { mode: 0o600 });
    return { nodeId: identity.nodeId, credentialPath };
  }));
  const config = configSchema.parse({
    sidecar: { ...sidecarConfig(), authToken: null, fleet: { machines, statePath: join(directory, "fleet.json"), uplink: { bindHost: "127.0.0.1", port: 0 } } },
    daemon: { baseUrl: `http://${[127, 0, 0, 1].join(".")}:4000`, stateFeedUrl: socketFixtureAddress(process.platform, undefined, directory).socketUrl, nodeId: hub },
    reviewHistory: { dataHostNodeId: service.nodeId, ...(seatWorkerNodeId === undefined ? {} : { seatWorkerNodeId }) },
    lease: { ttlMilliseconds: TEST_HANG_CEILING_MILLISECONDS },
    attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS },
    input: { daemonCallDeadlineMilliseconds: TEST_HANG_CEILING_MILLISECONDS, maxReplyFrameBytes: 65_536, deliveryTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, pollIntervalMilliseconds: 10, observationLines: 40 },
    spawn: { startTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, readinessTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, daemonCallTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS },
    kill: { deadlineMilliseconds: TEST_HANG_CEILING_MILLISECONDS, daemonCallTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS },
    feed: { heartbeatSilenceMilliseconds: TEST_HANG_CEILING_MILLISECONDS, heartbeatIntervalMilliseconds: 1_000 },
    paths: { sessionRoot: directory, corpusRoot: directory }, tunnel: { name: "cairn" },
  });
  const host = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
  register(() => host.close());
  assert.ok(host.connectorUplink);
  const uplink = host.connectorUplink;
  const port = uplink.address().port;
  const url = uplinkUrlFor(port);
  const caller = openConnector(register, url, service);
  if (stub === undefined) {
    const socket = await openUplinkSocket(register, port, machineSubprotocols(worker.secret));
    socket.on("message", data => assert.notEqual(parseSidecarFrame(decodeSocketText(data)).type, REVIEW_SEAT_REQUEST));
    socket.send(JSON.stringify({ type: "connector.hello", protocolVersion: BEFORE_REVIEW_SEATS, forkCommit: "8504e5cf", daemonProtocolVersion: 20 }));
    socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
  } else openConnector(register, url, worker, stub);
  await waitForUplinkCondition(() => uplink.hasControlLeg(service.nodeId) && uplink.hasControlLeg(worker.nodeId), "both seat control legs");
  const path = localReviewSeatPath(directory);
  const key = Buffer.alloc(32, 7);
  const local = await startLocalReviewSeat(path, key, (frame, signal) => caller.callReviewSeat(frame, signal));
  register(() => local.close());
  return { call: (signal = new AbortController().signal, overrides?: Partial<LocalReviewSeatRequest>) =>
    requestLocalReviewSeat(path, key, { ...start, ...overrides }, signal) };
}

void test("composed sidecar routes the authenticated local request to its configured worker", posix, async () => {
  await withBoundedUplinkFixture(register => composed(register, worker.nodeId, frame => {
    assert.equal(frame.head, start.head);
    return Promise.resolve(result);
  }), async ({ call }) => {
    assert.deepEqual(await call(), result);
    assert.deepEqual(await call(undefined, { focus: "!".repeat(MAX_REVIEW_SEAT_FOCUS_BYTES + 1) }),
      { outcome: "refused", code: "request-too-large" });
  });
});

void test("composed sidecar refuses instead of choosing a default worker", posix, async () => {
  for (const setting of [undefined, ""]) {
    await withBoundedUplinkFixture(register => composed(register, setting, () => Promise.reject(new Error("unconfigured route reached a worker"))),
      async ({ call }) => { assert.deepEqual(await call(), { outcome: "refused", code: "not-configured" }); });
  }
});

void test("closing the authenticated local socket cancels the remote worker", posix, async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  let pulses = 0;
  const writeSocket = Reflect.get(Socket.prototype, "write");
  context.mock.method(Socket.prototype, "write", function (this: Socket, chunk: string | Uint8Array, ...args: unknown[]): boolean {
    if (chunk === "\n") pulses += 1;
    return Reflect.apply(writeSocket, this, [chunk, ...args]) as boolean;
  });
  const started = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  await withBoundedUplinkFixture(register => composed(register, worker.nodeId, async (_frame, signal) => {
    signal.addEventListener("abort", () => canceled.resolve(), { once: true });
    started.resolve();
    await canceled.promise;
    return result;
  }), async ({ call }) => {
    const caller = new AbortController();
    const answer = call(caller.signal);
    await started.promise;
    context.mock.timers.tick(DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
    assert.equal(pulses, 1);
    caller.abort();
    assert.deepEqual(await answer, { outcome: "refused", code: "canceled" });
    await canceled.promise;
  });
});

void test("names the authenticated old hub after a protocol refusal", async () => {
  await withBoundedUplinkFixture(async register => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    register(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await new Promise<void>(resolve => server.once("listening", resolve));
    server.on("connection", (socket, request) => {
      assert.deepEqual(request.headers["sec-websocket-protocol"]?.split(/,\s*/u), [...machineSubprotocols(service.secret)]);
      if (request.url === MEMBER_QUALIFICATION_PATH) {
        socket.send(JSON.stringify({ type: MEMBER_QUALIFICATION_REPLY, nodeId: service.nodeId, hostNodeId: hub,
          incarnation: start.attempt, controlLegId: null, readiness: null }));
      } else {
        socket.once("message", text => {
          assert.partialDeepStrictEqual(JSON.parse(decodeSocketText(text)), { protocolVersion: CONNECTOR_PROTOCOL_VERSION });
          socket.close(1002, versionMismatchCloseReason(CONNECTOR_PROTOCOL_VERSION, BEFORE_REVIEW_SEATS));
        });
      }
    });
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const refused = Promise.withResolvers<void>();
    const connector = openConnector(register, uplinkUrlFor(address.port), service, undefined, message => {
      if (message.includes("so it refused this hello")) refused.resolve();
    });
    await refused.promise;
    return connector;
  }, async connector => {
    assert.deepEqual(await connector.callReviewSeat(start, new AbortController().signal), { outcome: "upgrade", nodeId: hub });
  });
});
