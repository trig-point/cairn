import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";

let statusCode = 200;
let responseBody = "";
let capturedUrl: URL | undefined;
let capturedOptions: unknown;
mock.module("node:http", { namedExports: { get: (url: URL, options: { signal: AbortSignal }, callback: (response: EventEmitter) => void) => {
  capturedUrl = url;
  capturedOptions = options;
  const request = new EventEmitter();
  queueMicrotask(() => {
    const response = Object.assign(new EventEmitter(), { statusCode, resume: () => undefined,
      destroy: (error: Error) => response.emit("error", error) });
    callback(response);
    response.emit("data", Buffer.from(responseBody));
    response.emit("end");
  });
  return request;
} } });
const { readCodexDashboardSetup, createDashboardSessionTransport } = await import("../src/model-gateway-dashboard.ts");
const fakeTransport = createDashboardSessionTransport((await import("node:http")).get);

void test("dashboard request uses only the fixed loopback session endpoint", async () => {
  responseBody = JSON.stringify({ bootstrapRequired: true, localPasswordConfigured: false });
  statusCode = 200;
  const clock = new SteppedAdmissionClock();
  assert.equal(await readCodexDashboardSetup(12455, clock, 60_000, fakeTransport), "bootstrap-required");
  assert.equal(capturedUrl?.href, "http://127.0.0.1:12455/api/dashboard-auth/session");
  assert.deepEqual(Object.keys(capturedOptions as object), ["signal"]);
  assert.equal(clock.pendingTimers(), 0);
  responseBody = JSON.stringify({ bootstrapRequired: false, localPasswordConfigured: true });
  assert.equal(await readCodexDashboardSetup(12455, clock, 60_000, fakeTransport), "configured");
});

void test("HTTP errors, redirects, malformed JSON and excessive responses refuse", async () => {
  for (const [status, body] of [[503, "private fixture response"], [302, "{}"], [200, "{"], [200, "x".repeat(65_537)]] as const) {
    statusCode = status;
    responseBody = body;
    const clock = new SteppedAdmissionClock();
    await assert.rejects(readCodexDashboardSetup(2455, clock, 60_000, fakeTransport));
    assert.equal(clock.pendingTimers(), 0);
  }
});
