import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { parseConnectorFrame, serializeFrame, type CorpusReadResult } from "@cairn/contract/fleet";
import { shutdownFixture } from "./support/shutdown-fixture.mts";
import { edgeShapedPeer, closePeer } from "./support/edge-shaped-peer.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { settle, waitUntil } from "./support/settle.mts";
import { CorpusReader, CORPUS_READER_EXIT_WINDOW_MS, type CorpusReaderPort } from "../src/corpus/reader.ts";
import type { CorpusReaderSession } from "../src/corpus/reader-transport.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

function deferred<TValue>() {
  let resolve!: (value: TValue) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<TValue>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function fixture(nodeId = "host") {
  let now = 0;
  const sessions: ReturnType<typeof session>[] = [];
  const timer = new ManualTimer();
  function session() {
    const ready = deferred<void>();
    const closed = deferred<void>();
    const closeRequested = deferred<void>();
    type PeerReply = Awaited<ReturnType<CorpusReaderSession["call"]>>;
    const calls: ReturnType<typeof deferred<PeerReply>>[] = [];
    const port: CorpusReaderSession = {
      pid: sessions.length + 1, initialize: () => ready.promise,
      call: (_tool, _args, signal) => {
        const called = deferred<PeerReply>();
        calls.push(called);
        const abort = () => called.reject(new Error("Aborted"));
        signal?.addEventListener("abort", abort, { once: true });
        return called.promise.finally(() => signal?.removeEventListener("abort", abort));
      },
      close: () => { closeRequested.resolve(); return closed.promise; }, onExit: () => undefined,
    };
    return { port, ready, closed, closeRequested, calls, exit: () => { closed.resolve(); port.onExit(); } };
  }
  const reader = new CorpusReader({ nodeId, canonicalNodeId: "host", command: { nodePath: "unused", serverPath: "unused" },
    timer, now: () => now, createSession: () => { const created = session(); sessions.push(created); return created.port; } });
  return { reader, sessions, timer, setNow: (value: number) => { now = value; },
    restart: async (delay: number) => {
      assert.equal(await waitUntil(() => timer.countDelay(delay) === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
      now += delay; timer.runDelay(delay); },
  };
}

void test("a foreign connector starts no reader and refuses before process access", async () => {
  const world = fixture("member"); world.reader.start();
  assert.deepEqual(await world.reader.call("aidb_get", {}), { outcome: "refused", refusal: "not-canonical-host", message: "This machine is not the canonical corpus host" });
  assert.equal(world.sessions.length, 0); await world.reader.stop();
});

void test("one initialized reader serves ten calls, settles an exit, replaces it and awaits reaping", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); const { reader } = world; reader.start(); reader.start();
  const first = world.sessions[0]!;
  assert.equal((await reader.call("aidb_get", {})).outcome, "refused");
  first.ready.resolve(); await first.ready.promise;
  assert.equal(reader.current().state, "ready");
  for (let index = 0; index < 10; index += 1) {
    const replied = reader.call("aidb_get", {}); first.calls[index]!.resolve({ isError: index === 0, text: `reply-${index}` });
    assert.deepEqual(await replied, { outcome: "answered", isError: index === 0, text: `reply-${index}` });
  }
  assert.equal(world.sessions.length, 1);
  const pending = reader.call("aidb_search", {}); first.exit();
  assert.deepEqual(await pending, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader restarting" });
  await world.restart(1_000); const second = world.sessions[1]!;
  first.calls[10]!.resolve({ isError: false, text: "late" });
  second.ready.resolve(); await second.ready.promise;
  const recovered = reader.call("aidb_get", {}); second.calls[0]!.resolve({ isError: false, text: "replacement" });
  assert.equal((await recovered).outcome, "answered");
  let stopped = false; const stop = reader.stop().then(() => { stopped = true; });
  await second.closeRequested.promise;
  await settle(1); assert.equal(stopped, false);
  second.exit(); await stop; assert.equal(stopped, true); assert.equal(world.timer.countDelay(2_000), 0);
});

void test("the stdio reader refuses absent and malformed structured documents", async () => {
  const { reader, sessions } = fixture();
  reader.start();
  const peer = sessions[0]!;
  peer.ready.resolve();
  await peer.ready.promise;
  for (const [index, structuredContent] of [undefined, { redactions: "1" }].entries()) {
    const pending = reader.call("aidb_get", { include_typed: true });
    peer.calls[index]!.resolve({ isError: false, text: "plausible banner", structuredContent });
    const result = await pending;
    assert.equal(result.outcome === "refused" && result.refusal, "typed-read-unavailable");
  }
  peer.closed.resolve();
  await reader.stop();
});

void test("aborting a corpus reader call keeps the initialized helper ready", async () => {
  const { reader, sessions } = fixture();
  reader.start();
  const peer = sessions[0]!;
  peer.ready.resolve();
  await peer.ready.promise;
  const controller = new AbortController();
  const pending = reader.call("aidb_get", { include_typed: true }, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(reader.current().state, "ready");
  peer.closed.resolve();
  await reader.stop();
});

void test("connector starts its reader, sends its health and waits for reader shutdown", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const peer = await edgeShapedPeer(); const timer = new ManualTimer();
  const stopping = deferred<void>(); const stopped = deferred<void>(); let starts = 0;
  const reading = { state: "failing", exitsInWindow: 3 } as const;
  const connector = shutdownFixture({ uplinkUrl: peer.url, keepaliveTimer: timer, keepaliveIntervalMs: 20, keepaliveTimeoutMs: 10,
    corpusReader: { start: () => { starts += 1; }, current: () => reading,
      call: () => Promise.reject(new Error("unused")), stop: () => { stopping.resolve(); return stopped.promise; } } }, true);
  try {
    connector.start(); const socket = await peer.awaitConnection();
    assert.equal(await waitUntil(() => peer.received.some((text) => parseConnectorFrame(text).type === "connector.hello"), CONNECTOR_TEST_HANG_CEILING_MS), true);
    const heartbeat = once(socket, "message"); timer.runDelay(20);
    const frame = parseConnectorFrame(String((await heartbeat as unknown[])[0]));
    assert.equal(frame.type, "connector.heartbeat");
    assert.deepEqual("corpusHelper" in frame ? frame.corpusHelper : undefined, reading); assert.equal(starts, 1);
    let finished = false; const stop = connector.stop().then(() => { finished = true; }); await stopping.promise;
    await settle(1); assert.equal(finished, false);
    stopped.resolve(); await stop; assert.equal(finished, true);
  } finally { stopped.resolve(); await connector.stop(); await closePeer(peer); }
});

const SERVED: ReadonlyArray<readonly [string, CorpusReaderPort | undefined, CorpusReadResult]> = [
  ["passes the reader's answer, tool errors included", { start: () => undefined, current: () => ({ state: "ready", exitsInWindow: 0 }), stop: () => Promise.resolve(),
    call: (tool, args) => Promise.resolve({ outcome: "answered", isError: true, text: `${tool} ${JSON.stringify(args)} IS_INBOX` }) },
  { outcome: "answered", isError: true, text: "aidb_get {\"relative_path\":\"_inbox/a.md\"} IS_INBOX" }],
  ["names a failed reader call as restarting", { start: () => undefined, current: () => ({ state: "ready", exitsInWindow: 0 }), stop: () => Promise.resolve(),
    call: () => Promise.reject(new Error("reader gone")) }, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader restarting" }],
  ["refuses on a machine with no reader", undefined, { outcome: "refused", refusal: "not-canonical-host", message: "This machine is not the canonical corpus host" }],
];

for (const [name, corpusReader, expected] of SERVED) {
  void test(`the host connector's serve reply ${name}`, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
    const peer = await edgeShapedPeer();
    const connector = shutdownFixture({ uplinkUrl: peer.url, ...(corpusReader === undefined ? {} : { corpusReader }) }, true);
    try {
      connector.start(); const socket = await peer.awaitConnection();
      socket.send(serializeFrame({ type: "connector.corpus.serve", requestId: "host-1", tool: "aidb_get", arguments: { relative_path: "_inbox/a.md" } }));
      const replied = (): unknown => peer.received.map((text) => parseConnectorFrame(text)).find((frame) => frame.type === "connector.corpus.serve.reply");
      assert.equal(await waitUntil(() => replied() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true);
      assert.deepEqual(replied(), { type: "connector.corpus.serve.reply", requestId: "host-1", result: expected });
    } finally { await connector.stop(); await closePeer(peer); }
  });
}

void test("three exits in five minutes fail health while capped backoff continues and stop cancels it", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  world.sessions[0]!.ready.reject(new Error("initialize refused"));
  await world.sessions[0]!.closeRequested.promise;
  for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    world.sessions.at(-1)!.exit(); await world.restart(delay);
    if (world.sessions.length === 4) assert.deepEqual(world.reader.current(), { state: "failing", exitsInWindow: 3 });
  }
  world.setNow(CORPUS_READER_EXIT_WINDOW_MS + 100_000);
  assert.deepEqual(world.reader.current(), { state: "restarting", exitsInWindow: 0 });
  world.sessions.at(-1)!.exit();
  await world.sessions.at(-1)!.closeRequested.promise;
  await settle(1); assert.equal(world.timer.countDelay(1_000), 1);
  await world.restart(1_000); world.sessions.at(-1)!.exit();
  await world.reader.stop();
  assert.equal(world.timer.countDelay(2_000), 0);
});
