import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { ClientMessage, ServerMessage, UsageGetMessage } from "@cairn/contract";
import type { RetryClock } from "@cairn/contract/connect-retry";
import type { UsageSnapshot } from "@cairn/contract/fleet";
import { WebSocketServer } from "ws";
import { openPlaneConnection, openPlaneConnectionWithRetry, PlaneConnectionError, readPlaneUsageOnConnection, USAGE_LIMITS_POLL_MS, USAGE_LIMITS_WAIT_MS, type PlaneConnection, type PlaneEndpoint } from "../src/plane-client.ts";

/** A retry clock whose waits pass at once, so the test owns the elapsed time. */
function steppedClock(): RetryClock {
  let instant = 0;
  return { now: () => instant, wait: milliseconds => { instant += milliseconds; return Promise.resolve(); } };
}

function endpointAt(port: number): PlaneEndpoint {
  return { url: `ws://127.0.0.1:${String(port)}/ws`, origin: `http://127.0.0.1:${String(port)}`, protocols: ["cairn-auth-v1"], headers: {}, credentialFiles: ["credential.json"] };
}

async function connectCause(endpoint: PlaneEndpoint) {
  const error = await openPlaneConnection(endpoint, new AbortController().signal).then(() => undefined, (failure: unknown) => failure);
  assert.ok(error instanceof PlaneConnectionError, String(error));
  return { cause: error.connectCause, message: error.message };
}

async function listening(context: TestContext, server: { listen(port: number, host: string, done: () => void): unknown; address(): unknown; close(): unknown }): Promise<number> {
  await new Promise<void>(done => { server.listen(0, "127.0.0.1", done); });
  context.after(() => { server.close(); });
  return (server.address() as AddressInfo).port;
}

void test("a refused connection, a 503 upgrade and a 1013 close each keep their cause", async context => {
  const closed = createNetServer();
  const closedPort = await listening(context, closed);
  await new Promise<void>(done => closed.close(() => done()));
  assert.deepEqual(await connectCause(endpointAt(closedPort)), { cause: { errno: "ECONNREFUSED" },
    message: `plane connection to ${endpointAt(closedPort).url} failed with the credentials in credential.json (ECONNREFUSED)` });

  const restarting = createHttpServer();
  restarting.on("upgrade", (_request, socket) => { socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); });
  const restartingPort = await listening(context, restarting);
  assert.deepEqual((await connectCause(endpointAt(restartingPort))).cause, { status: 503 });

  const starting = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => "cairn-auth-v1" });
  await new Promise<void>(done => starting.once("listening", done));
  context.after(() => { starting.close(); });
  starting.on("connection", socket => socket.close(1013, "still starting"));
  assert.deepEqual(await connectCause(endpointAt((starting.address() as AddressInfo).port)),
    { cause: { close: 1013 }, message: "plane connection closed (1013: still starting)" });
});

const endpoint = endpointAt(1);
const refusedOnce = () => Promise.reject(new PlaneConnectionError("plane connection to the host failed (ECONNREFUSED)", { errno: "ECONNREFUSED" }));
const connection = { close: () => undefined } as unknown as PlaneConnection;

void test("the plane is retried while it refuses, and the connection that opens is returned", async () => {
  const clock = steppedClock();
  let opens = 0;
  const opened = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, { clock,
    open: () => ++opens < 4 ? refusedOnce() : Promise.resolve(connection) });
  assert.deepEqual([opened, opens, clock.now()], [connection, 4, 1_750]);
});

void test("a plane refused past the budget fails naming the last cause, with a progress line after 2 s", async () => {
  const clock = steppedClock();
  const lines: string[] = [];
  let opens = 0;
  const failure = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, { clock, report: line => lines.push(line),
    open: () => { opens += 1; return refusedOnce(); } }).then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof PlaneConnectionError);
  assert.equal(failure.message, "plane connection to the host failed (ECONNREFUSED); gave up after 15s");
  assert.deepEqual(failure.connectCause, { errno: "ECONNREFUSED" });
  assert.equal(opens, 11);
  assert.deepEqual(lines, ["3", "5", "7", "9", "11", "13"].map(seconds => `cairn: waiting for the plane: ECONNREFUSED (${seconds}s)`));
});

void test("a refusal that is not a restart is not retried", async () => {
  const clock = steppedClock();
  let opens = 0;
  const unauthorized = new PlaneConnectionError("plane connection failed (HTTP 401)", { status: 401 });
  const hello = new Error("plane refused the hello: unauthorized: no");
  for (const error of [unauthorized, hello]) {
    const failure = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, { clock,
      open: () => { opens += 1; return Promise.reject(error); } }).then(() => undefined, (thrown: unknown) => thrown);
    assert.equal(failure, error);
  }
  assert.deepEqual([opens, clock.now()], [2, 0]);
});

const baseSnapshot = (limitsReading?: true): UsageSnapshot => ({
  version: 2, evaluatedAt: "2026-12-28T12:00:00.000Z", nextFreshnessInMs: null,
  providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } },
  gemini: limitsReading === true
    ? { status: "unavailable", reason: "reading", limitsReading: true }
    : { status: "available", accounts: { status: "read", rows: [], readAt: "2026-12-28T12:00:00.000Z", stale: false },
      keys: { status: "read", rows: [], readAt: "2026-12-28T12:00:00.000Z", stale: false } },
});

function fakeUsagePlane(respond: (request: UsageGetMessage, attempt: number) => ServerMessage | "hang" | "close") {
  const sent: ClientMessage[] = [];
  const received: ServerMessage[] = [];
  let closed: Error | undefined;
  let pending: ((message: ServerMessage) => void) | undefined;
  let pendingFail: ((error: Error) => void) | undefined;
  const plane: PlaneConnection = {
    send(message) {
      sent.push(message);
      if (!("version" in message) || typeof message.version !== "number") return;
      const reply = respond(message, sent.length);
      queueMicrotask(() => {
        if (reply === "hang") return;
        if (reply === "close") {
          closed = new Error("closed");
          pendingFail?.(closed);
          return;
        }
        received.push(reply);
        pending?.(reply);
      });
    },
    history: () => [...received],
    waitFor(match, signal, fromIndex = 0) {
      for (const message of received.slice(fromIndex)) {
        const hit = match(message);
        if (hit !== undefined) return Promise.resolve(hit);
      }
      if (closed !== undefined) return Promise.reject(closed);
      return new Promise((resolve, reject) => {
        const onAbort = (): void => { pending = undefined; pendingFail = undefined; reject(new Error(String(signal.reason))); };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        pending = (message) => {
          const hit = match(message);
          if (hit === undefined) return;
          signal.removeEventListener("abort", onAbort);
          pending = undefined; pendingFail = undefined;
          resolve(hit);
        };
        pendingFail = (error) => {
          signal.removeEventListener("abort", onAbort);
          pending = undefined; pendingFail = undefined;
          reject(error);
        };
      });
    },
    closedError: () => closed,
    close: () => { closed = new Error("closed"); },
  };
  return { plane, sent };
}

void test("the shared usage loop defaults limits off, polls once a second up to 20s, and keeps the last good answer", async () => {
  assert.deepEqual([USAGE_LIMITS_WAIT_MS, USAGE_LIMITS_POLL_MS], [20_000, 1_000]);
  const reading = baseSnapshot(true);
  const settled = baseSnapshot();

  const defaultRun = fakeUsagePlane((request) => ({ type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(settled) }));
  const defaultResult = await readPlaneUsageOnConnection(defaultRun.plane, new AbortController().signal, { clock: steppedClock() });
  assert.equal(defaultResult.ok, true);
  assert.equal("limits" in defaultRun.sent[0]!, false, "limits is off by default");

  const pollClock = steppedClock();
  const polled = fakeUsagePlane((request, attempt) => ({
    type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(attempt < 4 ? reading : settled),
  }));
  const pollResult = await readPlaneUsageOnConnection(polled.plane, new AbortController().signal, { limits: true, clock: pollClock });
  assert.deepEqual(pollResult, { ok: true, snapshot: settled });
  assert.equal(polled.sent.length, 4);
  assert.equal(pollClock.now(), 3_000);
  assert.equal(polled.sent.every((frame) => "limits" in frame && frame.limits === true), true);

  const cappedClock = steppedClock();
  const capped = fakeUsagePlane((request) => ({ type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) }));
  const cappedResult = await readPlaneUsageOnConnection(capped.plane, new AbortController().signal, { limits: true, clock: cappedClock });
  assert.deepEqual(cappedResult, { ok: true, snapshot: reading });
  assert.equal(capped.sent.length, 20);
  assert.equal(cappedClock.now(), 19_000);

  const dropped = fakeUsagePlane((request, attempt) => attempt === 1
    ? { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) } : "close");
  const droppedResult = await readPlaneUsageOnConnection(dropped.plane, new AbortController().signal, { limits: true, clock: steppedClock() });
  assert.deepEqual(droppedResult, { ok: true, snapshot: reading }, "late close still returns the last good answer");

  const recovered = fakeUsagePlane((request, attempt) => attempt === 1 ? "hang"
    : { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(settled) });
  const recoveredResult = await readPlaneUsageOnConnection(recovered.plane, new AbortController().signal,
    { limits: true, clock: steppedClock(), questionMs: 20, totalMs: 70, intervalMs: 10 });
  assert.deepEqual(recoveredResult, { ok: true, snapshot: settled });
  assert.equal(recovered.sent.length, 2);

  const hung = fakeUsagePlane(() => "hang");
  const hungResult = await readPlaneUsageOnConnection(hung.plane, new AbortController().signal,
    { limits: true, clock: steppedClock(), questionMs: 15, totalMs: 30, intervalMs: 10 });
  assert.equal(hungResult.ok, false);
  assert.equal(!hungResult.ok && hungResult.kind, "no-answer");

  const outerTimeout = new AbortController();
  const timedPlane = fakeUsagePlane((request, attempt) => {
    if (attempt === 2) {
      outerTimeout.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      return "hang";
    }
    return { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) };
  });
  assert.deepEqual(
    await readPlaneUsageOnConnection(timedPlane.plane, outerTimeout.signal, { limits: true, clock: steppedClock() }),
    { ok: true, snapshot: reading },
    "outer timeout still returns the last good snapshot",
  );

  const userAbort = new AbortController();
  const cancelledPlane = fakeUsagePlane((request, attempt) => {
    if (attempt === 2) {
      userAbort.abort(new DOMException("The operation was aborted", "AbortError"));
      return "hang";
    }
    return { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) };
  });
  const cancelledResult = await readPlaneUsageOnConnection(cancelledPlane.plane, userAbort.signal, { limits: true, clock: steppedClock() });
  assert.equal(cancelledResult.ok, false, "caller abort ends without an answer even when a prior snapshot existed");
  assert.equal(!cancelledResult.ok && cancelledResult.kind, "no-answer");
});
