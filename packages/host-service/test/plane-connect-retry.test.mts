import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { WebSocketServer } from "ws";
import { openPlaneConnection, openPlaneConnectionWithRetry, PlaneConnectionError, type PlaneConnection, type PlaneEndpoint } from "../src/plane-client.ts";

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
