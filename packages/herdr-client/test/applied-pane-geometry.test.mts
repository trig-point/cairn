import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RawFeedEvent } from "@cairn/contract/fleet";

import { AppliedPaneGeometry, HerdrSocketFeedSource, NOT_ADMITTED } from "../src/index.ts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const paneId = "w1J:p1";
const requested = { columns: 105, rows: 33 };
const RECONNECT_DELAY_MS = 777;

void test("an applied resize gives the pane its columns while its rows still match", async () => {
  const store = new AppliedPaneGeometry();
  const outcome = await store.track(paneId, requested, Promise.resolve({ kind: "applied" }));
  assert.equal(outcome.kind, "applied");
  assert.equal(store.columnsFor(paneId, 33), 105);
  assert.equal(store.columnsFor("w1J:p2", 33), undefined);
});

void test("a reverted resize records no width and forgets an earlier one", async () => {
  const store = new AppliedPaneGeometry();
  await store.track(paneId, requested, Promise.resolve({ kind: "reverted" }));
  assert.equal(store.columnsFor(paneId, 33), undefined);
  await store.track(paneId, requested, Promise.resolve({ kind: "applied" }));
  await store.track(paneId, { columns: 90, rows: 33 }, Promise.resolve({ kind: "reverted" }));
  assert.equal(store.columnsFor(paneId, 33), undefined);
});

void test("a resize known never to have been written leaves the recorded width as it was", async () => {
  const store = new AppliedPaneGeometry();
  await store.track(paneId, requested, Promise.resolve({ kind: "applied" }));
  const outcome = await store.track(paneId, { columns: 90, rows: 20 }, Promise.resolve({ kind: NOT_ADMITTED }));
  assert.equal(outcome.kind, "not-admitted");
  assert.equal(store.columnsFor(paneId, 33), 105);
});

void test("unrelated rows retire the old width even with a resize pending", async () => {
  const store = new AppliedPaneGeometry();
  await store.track(paneId, { columns: 201, rows: 63 }, Promise.resolve({ kind: "applied" }));
  const pending = Promise.withResolvers<{ kind: string }>();
  const resize = store.track(paneId, { columns: 60, rows: 45 }, pending.promise);
  assert.equal(store.columnsFor(paneId, 45), undefined);
  assert.equal(store.columnsFor(paneId, 52), undefined);
  assert.equal(store.columnsFor(paneId, 63), undefined);
  pending.resolve({ kind: NOT_ADMITTED });
  await resize;
  assert.equal(store.columnsFor(paneId, 63), undefined);
});

void test("an unwritten resize cannot explain a listing that already changed rows", async () => {
  const store = new AppliedPaneGeometry();
  await store.track(paneId, { columns: 201, rows: 63 }, Promise.resolve({ kind: "applied" }));
  const pending = Promise.withResolvers<{ kind: string }>();
  const resize = store.track(paneId, { columns: 60, rows: 45 }, pending.promise);
  assert.equal(store.columnsFor(paneId, 45), undefined);
  pending.resolve({ kind: NOT_ADMITTED });
  await resize;
  assert.equal(store.columnsFor(paneId, 63), undefined);
});

void test("a resize that resolves after the store is cleared records nothing", async () => {
  for (const clearStore of [
    (store: AppliedPaneGeometry) => store.clear(),
    (store: AppliedPaneGeometry) => store.forget(paneId),
    (store: AppliedPaneGeometry) => store.retainOnly(new Set(["w1J:p2"])),
  ]) {
    const store = new AppliedPaneGeometry();
    let resolveResize: (outcome: { kind: string }) => void = () => undefined;
    const tracked = store.track(paneId, requested, new Promise<{ kind: string }>((resolve) => {
      resolveResize = resolve;
    }));
    clearStore(store);
    resolveResize({ kind: "applied" });
    await tracked;
    assert.equal(store.columnsFor(paneId, 33), undefined);
  }
});

function loggedStore(): Readonly<{ store: AppliedPaneGeometry; lines: string[] }> {
  const lines: string[] = [];
  return { store: new AppliedPaneGeometry({ onDiagnostic: (message) => lines.push(message) }), lines };
}

function deferredResize(): Readonly<{ resize: Promise<{ kind: string }>; settle: (kind: string) => void }> {
  let settle: (kind: string) => void = () => undefined;
  const resize = new Promise<{ kind: string }>((resolve) => {
    settle = (kind) => resolve({ kind });
  });
  return { resize, settle };
}

void test("a resize superseded by one that settles first logs superseded, never cleared", async () => {
  const { store, lines } = loggedStore();
  const first = deferredResize();
  const firstTracked = store.track(paneId, requested, first.resize);
  const second = deferredResize();
  const secondTracked = store.track(paneId, { columns: 90, rows: 33 }, second.resize);
  second.settle("applied");
  await secondTracked;
  first.settle("applied");
  await firstTracked;
  assert.deepEqual(lines, [`pane width not recorded pane=${paneId} requested=105x33 reason=superseded`]);
  assert.equal(store.columnsFor(paneId, 33), 90);
});

void test("a pending resize keeps the confirmed width only for its matching rows", async () => {
  const store = new AppliedPaneGeometry();
  await store.track(paneId, { columns: 201, rows: 63 }, Promise.resolve({ kind: "applied" }));
  const inFlight = deferredResize();
  const tracked = store.track(paneId, { columns: 60, rows: 45 }, inFlight.resize);
  assert.equal(store.columnsFor(paneId, 45), undefined, "requested rows have no confirmed width yet");
  assert.equal(store.columnsFor(paneId, 63), 201);
  inFlight.settle("applied");
  await tracked;
  assert.equal(store.columnsFor(paneId, 45), 60);
});

type ScriptedHerdr = Readonly<{
  socketUrl: string;
  setRows: (rows: number) => void;
  closePane: () => void;
  disconnectEventStreams: () => void;
  close: () => Promise<void>;
}>;

async function startScriptedHerdr(): Promise<ScriptedHerdr> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "herdr-applied-"));
  const { socketPath, socketUrl } = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, temporaryDirectory);
  let viewportRows = 33;
  const eventSockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      for (const line of chunk.split("\n").filter((entry) => entry.trim().length > 0)) {
        const request = JSON.parse(line) as { id: string; method: string };
        const result = request.method === "agent.list"
          ? { type: "agent_list", agents: [{ terminal_id: "term", agent_status: "working", name: "smoke", pane_id: paneId, workspace_id: "w1J" }] }
          : request.method === "pane.list"
            ? { type: "pane_list", panes: [{ pane_id: paneId, scroll: { viewport_rows: viewportRows } }] }
            : request.method === "events.subscribe"
              ? { type: "subscription_started" }
              : undefined;
        if (request.method === "events.subscribe") {
          eventSockets.push(socket);
        }
        if (result !== undefined) {
          socket.write(`${JSON.stringify({ id: request.id, result })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketUrl,
    setRows: (rows) => {
      viewportRows = rows;
    },
    closePane: () => {
      const closed = JSON.stringify({ event: "pane_closed", data: { pane_id: paneId, workspace_id: "w1J" } });
      eventSockets[0]?.write(`${closed}\n`);
    },
    disconnectEventStreams: () => {
      for (const eventSocket of eventSockets) {
        eventSocket.destroy();
      }
    },
    close: async () => {
      for (const socket of eventSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(temporaryDirectory, { force: true, recursive: true });
    },
  };
}

type WatchedSource = Readonly<{
  nextList: () => Promise<Readonly<{ columns: number | undefined; rows: number | undefined }>>;
  nextEvent: (eventName: RawFeedEvent["event"]) => Promise<void>;
  reconnectScheduled: Promise<void>;
  reconnect: () => void;
  stop: () => void;
}>;

// One source for the whole test, with the heartbeat stepped by hand, since a new source reconnects.
function watchSource(herdr: ScriptedHerdr, store: AppliedPaneGeometry): WatchedSource {
  let heartbeat: (() => void) | undefined;
  let reconnectCallback: (() => void) | undefined;
  let resolveReconnectScheduled: () => void = () => undefined;
  const reconnectScheduled = new Promise<void>((resolve) => {
    resolveReconnectScheduled = resolve;
  });
  const waiters: Array<{ eventName: RawFeedEvent["event"]; resolve: (event: RawFeedEvent) => void }> = [];
  const source = new HerdrSocketFeedSource({
    nodeId: "node-applied",
    stateFeedUrl: herdr.socketUrl,
    heartbeatIntervalMs: 60_000,
    agentListTimeoutMs: 5_000,
    maxReconnectAttempts: 1,
    reconnectDelayMs: RECONNECT_DELAY_MS,
    appliedPaneGeometry: store,
    timer: {
      setTimeout: (callback, delayMs) => {
        if (delayMs === RECONNECT_DELAY_MS) {
          reconnectCallback = callback;
          resolveReconnectScheduled();
          return setTimeout(() => undefined, 0);
        }
        return setTimeout(callback, delayMs);
      },
      clearTimeout: (handle) => clearTimeout(handle),
      setInterval: (callback) => {
        heartbeat = callback;
        return setTimeout(() => undefined, 0);
      },
      clearInterval: () => {
        heartbeat = undefined;
      },
    },
  });
  const nextEvent = (eventName: RawFeedEvent["event"]): Promise<RawFeedEvent> => new Promise((resolve) => {
    waiters.push({ eventName, resolve });
  });
  const unsubscribe = source.subscribe((event) => {
    const waiterIndex = waiters.findIndex((waiter) => waiter.eventName === event.event);
    if (waiterIndex >= 0) {
      waiters.splice(waiterIndex, 1)[0]?.resolve(event);
    }
  }, { open: () => undefined, closed: () => undefined, error: () => undefined });
  let firstList: Promise<RawFeedEvent> | undefined = nextEvent("agent.list");
  const nativeGrid = (event: RawFeedEvent) => ({
    columns: event.event === "agent.list" ? event.agents[0]?.native_columns : undefined,
    rows: event.event === "agent.list" ? event.agents[0]?.native_rows : undefined,
  });
  return {
    nextList: async () => {
      if (firstList !== undefined) {
        const listed = firstList;
        firstList = undefined;
        return nativeGrid(await listed);
      }
      const listed = nextEvent("agent.list");
      heartbeat?.();
      return nativeGrid(await listed);
    },
    nextEvent: async (eventName) => {
      await nextEvent(eventName);
    },
    reconnectScheduled,
    reconnect: () => {
      const callback = reconnectCallback;
      if (callback === undefined) {
        throw new Error("the failed source cycle did not schedule a reconnect");
      }
      reconnectCallback = undefined;
      callback();
    },
    stop: unsubscribe,
  };
}

void test("the feed carries the applied width as native_columns and drops it once herdr's rows move", async () => {
  const herdr = await startScriptedHerdr();
  const store = new AppliedPaneGeometry();
  const source = watchSource(herdr, store);
  try {
    assert.deepEqual(await source.nextList(), { columns: undefined, rows: 33 });
    await store.track(paneId, requested, Promise.resolve({ kind: "applied" }));
    assert.deepEqual(await source.nextList(), { columns: 105, rows: 33 });
    herdr.setRows(40);
    assert.deepEqual(await source.nextList(), { columns: undefined, rows: 40 });
    herdr.setRows(33);
    assert.deepEqual(await source.nextList(), { columns: undefined, rows: 33 });
  } finally {
    source.stop();
    await herdr.close();
  }
});

void test("the feed reports pending rows without a width until the matching grid settles", async () => {
  const herdr = await startScriptedHerdr();
  const store = new AppliedPaneGeometry();
  const source = watchSource(herdr, store);
  try {
    const wide = { columns: 201, rows: 63 };
    const narrow = { columns: 60, rows: 45 };
    await source.nextList();
    await store.track(paneId, narrow, Promise.resolve({ kind: "applied" }));
    herdr.setRows(narrow.rows);
    assert.deepEqual(await source.nextList(), narrow);
    const pendingGrids: Awaited<ReturnType<typeof source.nextList>>[] = [];
    for (const [previous, requested] of [[narrow, wide], [wide, narrow]] as const) {
      const pending = deferredResize();
      const tracked = store.track(paneId, requested, pending.resize);
      herdr.setRows(requested.rows);
      pendingGrids.push(await source.nextList());
      herdr.setRows(previous.rows);
      assert.deepEqual(await source.nextList(), previous);
      pending.settle("applied");
      await tracked;
      herdr.setRows(requested.rows);
      assert.deepEqual(await source.nextList(), requested);
    }
    assert.deepEqual(pendingGrids, [{ columns: undefined, rows: wide.rows }, { columns: undefined, rows: narrow.rows }]);
  } finally {
    source.stop();
    await herdr.close();
  }
});

void test("a closed pane's id reused at the same rows reports no width", async () => {
  const herdr = await startScriptedHerdr();
  const store = new AppliedPaneGeometry();
  const source = watchSource(herdr, store);
  try {
    await source.nextList();
    await store.track(paneId, requested, Promise.resolve({ kind: "applied" }));
    assert.deepEqual(await source.nextList(), { columns: 105, rows: 33 });
    const closed = source.nextEvent("pane.closed");
    herdr.closePane();
    await closed;
    assert.deepEqual(await source.nextList(), { columns: undefined, rows: 33 });
  } finally {
    source.stop();
    await herdr.close();
  }
});

void test("a new herdr connection cycle clears the width before its next listing", async () => {
  const herdr = await startScriptedHerdr();
  const store = new AppliedPaneGeometry();
  const source = watchSource(herdr, store);
  try {
    assert.deepEqual(await source.nextList(), { columns: undefined, rows: 33 });
    await store.track(paneId, requested, Promise.resolve({ kind: "applied" }));
    assert.deepEqual(await source.nextList(), { columns: 105, rows: 33 });

    herdr.disconnectEventStreams();
    await source.reconnectScheduled;
    source.reconnect();
    assert.deepEqual(await source.nextList(), { columns: undefined, rows: 33 });
  } finally {
    source.stop();
    await herdr.close();
  }
});
