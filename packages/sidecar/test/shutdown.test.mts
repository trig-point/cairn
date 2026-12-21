import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WINDOWS_GRACEFUL_STOP_SECONDS } from "@cairn/host-service";
import { PROTOCOL_VERSION_MAX } from "@cairn/contract";
import WebSocket from "ws";
import { MessageRouter, type RouterDispositionTable } from "../src/router/index.ts";
import {
  armShutdownDeadline,
  drainRouterThenReports,
  drainWithin,
  SIDECAR_DRAIN_MS,
  SIDECAR_SHUTDOWN_HARD_MS,
  type ShutdownTimer,
} from "../src/shutdown.ts";
import { waitForTestCondition, withTestDeadline } from "./helpers.mts";

class DrainTestSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;

  public send(_data: unknown, callback?: (error?: Error) => void): void {
    callback?.();
  }

  public close(code?: number): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.alloc(0));
  }
}

type ScheduledCallback = { callback: () => void; delayMs: number; cancelled: boolean };

/** A stepped clock: nothing fires until the test fires it. */
function steppedTimer(): Readonly<{ timer: ShutdownTimer; scheduled: ScheduledCallback[] }> {
  const scheduled: ScheduledCallback[] = [];
  return {
    scheduled,
    timer: (callback, delayMs) => {
      const entry = { callback, delayMs, cancelled: false };
      scheduled.push(entry);
      return () => { entry.cancelled = true; };
    },
  };
}

void test("the drain waits for in-flight work and cancels its window once the work settles", async () => {
  const { timer, scheduled } = steppedTimer();
  const work = Promise.withResolvers<void>();
  let outcome: string | undefined;
  const draining = drainWithin(work.promise, timer).then((result) => { outcome = result; });
  await Promise.resolve();
  assert.equal(outcome, undefined, "the drain must not finish while the operation is in flight");
  assert.deepEqual(scheduled.map((entry) => entry.delayMs), [SIDECAR_DRAIN_MS]);
  work.resolve();
  await draining;
  assert.equal(outcome, "drained");
  assert.equal(scheduled[0]!.cancelled, true);
});

void test("the drain gives up at its window when an operation never settles", async () => {
  const { timer, scheduled } = steppedTimer();
  const draining = drainWithin(new Promise<void>(() => undefined), timer);
  await Promise.resolve();
  scheduled[0]!.callback();
  assert.equal(await draining, "timed-out");
});

void test("CAI-6397: drainWithin with its timer argument undefined waits the full SIDECAR_DRAIN_MS window on setTimeout", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let outcome: string | undefined;
  const draining = drainWithin(new Promise<void>(() => undefined), undefined).then((result) => { outcome = result; });
  context.mock.timers.tick(SIDECAR_DRAIN_MS - 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, undefined, "the drain ended before its window");
  context.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, "timed-out", "the drain outlasted its window");
  await draining;
});

void test("the hard deadline forces exit 1 and says so", () => {
  const { timer, scheduled } = steppedTimer();
  const exits: number[] = [];
  const lines: string[] = [];
  armShutdownDeadline((code) => exits.push(code), (line) => lines.push(line), timer);
  assert.deepEqual(scheduled.map((entry) => entry.delayMs), [SIDECAR_SHUTDOWN_HARD_MS]);
  assert.deepEqual(exits, []);
  scheduled[0]!.callback();
  assert.deepEqual(exits, [1]);
  assert.match(lines.join(""), /shutdown deadline passed/u);
});

void test("a report queued by a frame still running in the router drain is awaited, not left to be aborted", async () => {
  const slowFrame = Promise.withResolvers<void>();
  let queuedReports = 0;
  let idleWaiter: (() => void) | undefined;
  const reports = {
    pendingFrom: () => queuedReports > 0,
    whenIdle: () => queuedReports === 0 ? Promise.resolve() : new Promise<void>((resolve) => { idleWaiter = resolve; }),
  };
  const router = new MessageRouter({
    dispositions: {
      "session.input": { kind: "handler", handle: () => slowFrame.promise },
      "session.prompt": { kind: "handler", handle: () => { queuedReports += 1; } },
    } as unknown as RouterDispositionTable,
    nodeIdDefault: "node-drain",
  });
  const socket = new DrainTestSocket();
  router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "drain-owner" });
  const target = { nodeId: "node-drain", sessionId: "drain-session", epoch: 1 };
  socket.emit("message", Buffer.from(JSON.stringify({ type: "session.input", requestId: "slow", ...target, data: "x" })), false);
  // Queued behind the slow frame on the same connection, so it has not reached the report queue yet.
  socket.emit("message", Buffer.from(JSON.stringify({ type: "session.prompt", requestId: "report", ...target, prompt: "REPORT done" })), false);
  let drained = false;
  const draining = drainRouterThenReports(router, reports).then(() => { drained = true; });
  try {
    slowFrame.resolve();
    await waitForTestCondition(() => queuedReports === 1, "the queued frame submits its report");
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    assert.equal(drained, false, "the drain must wait for the report the frame queued");
    queuedReports = 0;
    idleWaiter?.();
    await withTestDeadline(draining, "the drain settles once the report finishes");
    assert.equal(drained, true);
  } finally {
    slowFrame.resolve();
    router.close();
  }
});

void test("CAI-5869: the sidecar's hard deadline ends it before a Windows stop's grace runs out", () => {
  assert.ok(SIDECAR_SHUTDOWN_HARD_MS < WINDOWS_GRACEFUL_STOP_SECONDS * 1000, `${String(SIDECAR_SHUTDOWN_HARD_MS)} ms must be below the ${String(WINDOWS_GRACEFUL_STOP_SECONDS)} s grace`);
});
