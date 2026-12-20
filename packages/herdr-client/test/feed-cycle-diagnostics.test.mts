import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { HerdrSocketFeedSource } from "../src/index.ts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const RECONNECT_DELAY_MS = 777;

type FailingSource = Readonly<{
  lines: readonly string[];
  closedCount: () => number;
  closesReached: (count: number) => Promise<void>;
  reconnectScheduled: () => boolean;
  scheduledDelaysMs: () => readonly number[];
  reconnect: () => void;
  stop: () => Promise<void>;
}>;

type FailingSourceOptions = Readonly<{
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number | null;
  retryForProcessLifetime?: boolean;
}>;

/** A source whose every cycle fails, since nothing listens on its socket; reconnects are stepped by hand. */
async function failingSource(
  maxReconnectAttempts: number | undefined,
  sink: (message: string) => void = () => undefined,
  options: FailingSourceOptions = {},
): Promise<FailingSource> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "herdr-cycle-"));
  const lines: string[] = [];
  const scheduledDelays: number[] = [];
  // Waits on the lifecycle's close, which every failed cycle reports whether or not it logs.
  let closedCount = 0;
  const closeWaiters: Array<Readonly<{ count: number; resolve: () => void }>> = [];
  let scheduledReconnect: (() => void) | undefined;
  const source = new HerdrSocketFeedSource({
    nodeId: "node-cycle",
    stateFeedUrl: socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, temporaryDirectory).socketUrl,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 60_000,
    agentListTimeoutMs: 5_000,
    ...(maxReconnectAttempts === undefined ? {} : { maxReconnectAttempts }),
    retryForProcessLifetime: options.retryForProcessLifetime ?? false,
    ...(options.reconnectDelayMs === null
      ? {}
      : { reconnectDelayMs: options.reconnectDelayMs ?? RECONNECT_DELAY_MS }),
    onDiagnostic: (message) => {
      lines.push(message);
      sink(message);
    },
    timer: {
      setTimeout: (callback, delayMs) => {
        scheduledDelays.push(delayMs);
        if (delayMs === RECONNECT_DELAY_MS || delayMs > 5_000) {
          scheduledReconnect = callback;
          return setTimeout(() => undefined, 0);
        }
        return setTimeout(callback, delayMs);
      },
      clearTimeout: (handle) => clearTimeout(handle),
      setInterval: () => setTimeout(() => undefined, 0),
      clearInterval: () => undefined,
    },
  });
  const unsubscribe = source.subscribe(() => undefined, {
    open: () => undefined,
    closed: () => {
      closedCount += 1;
      for (const waiter of closeWaiters.filter((entry) => closedCount >= entry.count)) {
        closeWaiters.splice(closeWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    },
    error: () => undefined,
  });
  return {
    lines,
    closedCount: () => closedCount,
    reconnectScheduled: () => scheduledReconnect !== undefined,
    scheduledDelaysMs: () => scheduledDelays,
    closesReached: (count) => new Promise((resolve) => {
      if (closedCount >= count) {
        resolve();
      } else {
        closeWaiters.push({ count, resolve });
      }
    }),
    reconnect: () => {
      assert.ok(scheduledReconnect !== undefined, "the failure scheduled a reconnect");
      scheduledReconnect();
    },
    stop: async () => {
      unsubscribe();
      await rm(temporaryDirectory, { force: true, recursive: true });
    },
  };
}

void test("a 60-second heartbeat never schedules a reconnect delay above the 30-second cap", async () => {
  const source = await failingSource(undefined, () => undefined, {
    heartbeatIntervalMs: 60_000,
    reconnectDelayMs: null,
    retryForProcessLifetime: true,
  });
  try {
    await source.closesReached(1);
    assert.ok(source.scheduledDelaysMs().length > 0, "the failed cycle scheduled its reconnect");
    assert.ok(
      source.scheduledDelaysMs().every((delayMs) => delayMs <= 30_000),
      `scheduled delays exceeded 30,000 ms: ${source.scheduledDelaysMs().join(", ")}`,
    );
  } finally {
    await source.stop();
  }
});
