import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { SUGGEST_TOPICS_INTERNAL_READ } from "@cairn/contract";
import { APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { resolveCorpusRelaySocketPath } from "@cairn/contract/config";
import { CORPUS_RELAY_LOCAL_VERSION, parseConnectorFrame, parseCorpusReadLocalReply, serializeFrame, type CorpusReadLocalReply, type CorpusReadLocalRequest, type CorpusReadResult } from "@cairn/contract/fleet";
import { createKeptSearchStore } from "@cairn/corpus-core";
import { startCorpusRelayListener } from "../src/corpus-relay/listener.ts";
import { shutdownFixture } from "./support/shutdown-fixture.mts";
import { edgeShapedPeer, closePeer } from "./support/edge-shaped-peer.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { settle, waitUntil } from "./support/settle.mts";
import { CorpusReader, CORPUS_READER_CLOSE_MS, CORPUS_READER_EXIT_WINDOW_MS, CORPUS_READER_MEMORY_LIMIT_BYTES, CORPUS_READER_REPLACE_HOUR_MS,
  CORPUS_READER_REPLACE_QUIET_MS, CORPUS_READER_WAIT_MS, type CorpusReaderPort } from "../src/corpus/reader.ts";
import type { CorpusReaderSession } from "../src/corpus/reader-transport.ts";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

function deferred<TValue>() {
  let resolve!: (value: TValue) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<TValue>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function fixture(nodeId = "host", canonicalNodeId = "host") {
  let now = 0;
  const sessions: ReturnType<typeof session>[] = [];
  const timer = new ManualTimer();
  function session() {
    const ready = deferred<void>();
    const closed = deferred<void>();
    const closeRequested = deferred<void>();
    type PeerReply = Awaited<ReturnType<CorpusReaderSession["call"]>>;
    const calls: ReturnType<typeof deferred<PeerReply>>[] = [];
    const pings: ReturnType<typeof deferred<void>>[] = [];
    const port: CorpusReaderSession = {
      pid: sessions.length + 1, initialize: () => ready.promise,
      ping: () => { const asked = deferred<void>(); pings.push(asked); return asked.promise; },
      call: (_tool, _args, signal) => {
        const called = deferred<PeerReply>();
        calls.push(called);
        const abort = () => called.reject(new Error("Aborted"));
        signal?.addEventListener("abort", abort, { once: true });
        return called.promise.finally(() => signal?.removeEventListener("abort", abort));
      },
      close: () => { closeRequested.resolve(); return closed.promise; }, onExit: () => undefined,
    };
    return { port, ready, closed, closeRequested, calls, pings, exit: () => { closed.resolve(); port.onExit(); } };
  }
  const reader = new CorpusReader({ nodeId, canonicalNodeId, command: { nodePath: "unused", serverPath: "unused" },
    timer, now: () => now, createSession: () => { const created = session(); sessions.push(created); return created.port; } });
  return { reader, sessions, timer, setNow: (value: number) => { now = value; },
    restart: async (delay: number) => {
      assert.equal(await waitUntil(() => timer.countDelay(delay) === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
      now += delay; timer.runDelay(delay); },
  };
}

void test("a foreign connector starts no reader and refuses before process access", async () => {
  const world = fixture("member"); world.reader.start();
  assert.deepEqual(await world.reader.call("aidb_get", {}), { outcome: "refused", refusal: "not-canonical-host", message: "member is not the canonical corpus host" });
  assert.equal(world.sessions.length, 0); await world.reader.stop();
});

void test("host section reads require configured protection and only return granted Markdown", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-section-read-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ["notes", "notes/private", "notes/public"]) await mkdir(join(root, folder));
  for (const path of ["notes/other.md", "notes/private/secret.md", "notes/public/note.md", "notes/public/page.html"]) {
    await writeFile(join(root, path), "# Harbour\n\nA harbour note.");
  }
  const options = { canonicalNodeId: "gateway", nodeId: "gateway", corpusRoot: root };
  const scope = { canonicalNodeId: "gateway", allowedPrefixes: ["notes"] };
  const get = { type: "corpus.section.get", requestId: "section-1", scope, arguments: { path: "notes/public/note.md" } } as const;
  const missing = { outcome: "refused", refusal: "NOT_FOUND", message: "No such corpus document" };
  for (const protectedPrefixes of [undefined, []]) {
    assert.deepEqual(await CorpusReader.callSection({ ...options, protectedPrefixes }, get), missing);
  }
  const protectedPrefixes = ["notes/private"];
  const read = (frame: Parameters<typeof CorpusReader.callSection>[1]) => CorpusReader.callSection({ ...options, protectedPrefixes }, frame);
  assert.deepEqual(await read({ ...get, scope: null }), missing);
  const getWithFilter = { ...get, arguments: { ...get.arguments, pathPrefix: "other" } };
  assert.deepEqual(await read(getWithFilter), missing);
  assert.deepEqual(await read({ ...get, scope: { ...scope, allowedPrefixes: ["../notes"] } }), missing);
  assert.deepEqual(await read({ ...get, scope: { ...scope, canonicalNodeId: "member" } }), missing);
  assert.deepEqual(await CorpusReader.callSection({ ...options, nodeId: "member", protectedPrefixes }, get), missing);
  for (const path of ["notes/private/secret.md", "notes/public/page.html", "notes/missing.md"]) {
    assert.deepEqual(await read({ ...get, arguments: { path } }), missing);
  }
  const document = await read(get);
  assert.equal(document.outcome === "answered" && APP_SURFACE_SCHEMAS.corpusDocResponse.parse(JSON.parse(document.text)).content, "# Harbour\n\nA harbour note.");
  const list = await read({ ...get, type: "corpus.section.list", arguments: {} });
  assert.deepEqual(list.outcome === "answered" && APP_SURFACE_SCHEMAS.corpusListResponse.parse(JSON.parse(list.text)).docs.map((doc) => doc.path),
    ["notes/other.md", "notes/public/note.md"]);
  const search = await read({ ...get, type: "corpus.section.search", arguments: { query: "harbour", pathPrefix: "notes/public", limit: 1 } });
  assert.deepEqual(search.outcome === "answered" && APP_SURFACE_SCHEMAS.corpusSearchResponse.parse(JSON.parse(search.text)).hits.map((hit) => hit.path),
    ["notes/public/note.md"]);
  const peer = await edgeShapedPeer();
  const connector = shutdownFixture({ uplinkUrl: peer.url, readCorpusSection: read }, true);
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    const received = () => peer.received.map((text) => parseConnectorFrame(text));
    assert.equal(await waitUntil(() => received().some((frame) => frame.type === "connector.hello" && frame.corpusSectionRead === true),
      CONNECTOR_TEST_HANG_CEILING_MS), true);
    socket.send(serializeFrame(get));
    assert.equal(await waitUntil(() => received().some((frame) => frame.type === "connector.corpus.serve.reply"), CONNECTOR_TEST_HANG_CEILING_MS), true);
    assert.deepEqual(received().find((frame) => frame.type === "connector.corpus.serve.reply"),
      { type: "connector.corpus.serve.reply", requestId: get.requestId, result: document });
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("host section scans refuse excess calls until active reads settle", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-section-limit-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "notes"));
  const options = { canonicalNodeId: "host", nodeId: "host", corpusRoot: root, protectedPrefixes: ["private"] };
  const frame = { type: "corpus.section.list", requestId: "scan", scope: { canonicalNodeId: "host", allowedPrefixes: ["notes"] }, arguments: {} } as const;
  const read = () => CorpusReader.callSection(options, frame);
  const pending = [read(), read(), read()];
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((result) => result.outcome === "refused" ? result.refusal : result.outcome),
    ["answered", "answered", "read-limit-reached"]);
  assert.equal((await read()).outcome, "answered");
});

void test("the host uplink serves picked topics with unset protection and refuses other topics",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    const root = await mkdtemp(join(tmpdir(), "cairn-topic-read-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const picked = "picked.md";
    const other = "other.md";
    await mkdir(join(root, "_topics"));
    await mkdir(join(root, "_topics", "unreadable.md"));
    for (const path of [picked, other]) {
      await writeFile(join(root, path), "# Fixture document\n");
      await writeFile(join(root, "_topics", path), `---\ndocs:\n  - ${path}\n---\n`);
    }

    const peer = await edgeShapedPeer();
    const diagnostics: [message: string, error?: unknown][] = [];
    const connector = shutdownFixture({ uplinkUrl: peer.url, readCorpusSection: (frame) => CorpusReader.callSection({
      canonicalNodeId: "gateway", nodeId: "gateway", corpusRoot: root, protectedPrefixes: undefined,
      onDiagnostic: (...diagnostic) => { diagnostics.push(diagnostic); },
    }, frame) }, true);
    try {
      connector.start();
      const socket = await peer.awaitConnection();
      const scope = { kind: "topics", canonicalNodeId: "gateway", topicSlugs: ["picked", "missing", "unreadable"] } as const;
      async function read(path: string, requestId = path) {
        socket.send(serializeFrame({ type: "corpus.section.get", requestId, scope, arguments: { path } }));
        const reply = () => peer.received.map((text) => parseConnectorFrame(text))
          .find((frame) => frame.type === "connector.corpus.serve.reply" && frame.requestId === requestId);
        assert.equal(await waitUntil(() => reply() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true);
        const response = reply();
        assert.ok(response?.type === "connector.corpus.serve.reply");
        return response.result;
      }
      const visible = await read(picked);
      assert.equal(visible.outcome === "answered" && APP_SURFACE_SCHEMAS.corpusDocResponse.parse(JSON.parse(visible.text)).path, picked);
      assert.deepEqual(diagnostics, [["Could not read corpus topic unreadable (NOT_FOUND)"]]);
      context.diagnostic(diagnostics[0]![0]);
      const denied = await read(other);
      assert.deepEqual(denied, { outcome: "refused", refusal: "NOT_FOUND", message: "No such corpus document" });
      assert.deepEqual(await read("absent.md"), denied);

      await writeFile(join(root, "_topics", picked), "---\ndocs: []\n---\n");
      assert.deepEqual(await read(picked, "after-reset"), denied);
      context.diagnostic("Canonical host uplink: picked document answered, other and absent documents refused as NOT_FOUND, reset removed access");
    } finally {
      await connector.stop();
      await closePeer(peer);
    }
  });

void test("one initialized reader serves ten calls, settles an exit, replaces it and awaits reaping", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); const { reader } = world; reader.start(); reader.start();
  const first = world.sessions[0]!;
  first.ready.resolve(); await first.ready.promise;
  assert.equal(reader.current().state, "ready");
  for (let index = 0; index < 10; index += 1) {
    const replied = reader.call("aidb_get", {}); first.calls[index]!.resolve({ isError: index === 0, text: `reply-${index}` });
    assert.deepEqual(await replied, { outcome: "answered", isError: index === 0, text: `reply-${index}` });
  }
  assert.equal(world.sessions.length, 1);
  const pending = reader.call("aidb_search", {}); first.exit();
  assert.deepEqual(await pending, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader on host is restarting" });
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
    call: () => Promise.reject(new Error("reader gone")) }, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader on gateway is restarting" }],
  ["refuses on a machine with no reader", undefined, { outcome: "refused", refusal: "not-canonical-host", message: "gateway is not the canonical corpus host" }],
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

void test("a read waits for a starting reader, is sent once, and is refused when its wait ends", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  const first = world.sessions[0]!;
  const late = world.reader.call("aidb_get", {});
  world.timer.runDelay(CORPUS_READER_WAIT_MS);
  assert.equal((await late).outcome, "refused");
  const waiting = world.reader.call("aidb_get", {});
  assert.equal(first.calls.length, 0);
  first.ready.resolve();
  assert.equal(await waitUntil(() => first.calls.length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
  first.calls[0]!.resolve({ isError: false, text: "answer" });
  assert.deepEqual(await waiting, { outcome: "answered", isError: false, text: "answer" });
  first.closed.resolve(); await world.reader.stop();
});

void test("a failing reader refuses at once, also a read that was already waiting", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  const waiting = world.reader.call("aidb_get", {});
  for (const delay of [1_000, 2_000]) { world.sessions.at(-1)!.exit(); await world.restart(delay); }
  world.sessions.at(-1)!.exit();
  assert.equal((await waiting).outcome, "refused");
  assert.equal((await world.reader.call("aidb_get", {})).outcome, "refused");
  assert.equal(world.timer.countDelay(CORPUS_READER_WAIT_MS), 0);
  await world.reader.stop();
});

async function answeredWith(world: ReturnType<typeof fixture>, residentBytes: number): Promise<void> {
  const session = world.sessions.at(-1)!;
  const sent = session.calls.length;
  const replied = world.reader.call("aidb_get", {});
  session.calls[sent]!.resolve({ isError: false, text: "answer", residentBytes });
  assert.equal((await replied).outcome, "answered");
}
const OVER = CORPUS_READER_MEMORY_LIMIT_BYTES + 1;

void test("a reader over its memory limit is replaced after a quiet minute, at most hourly, and that is no exit", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  world.sessions[0]!.ready.resolve(); await world.sessions[0]!.ready.promise;
  await answeredWith(world, CORPUS_READER_MEMORY_LIMIT_BYTES);
  assert.equal(world.timer.countDelay(CORPUS_READER_REPLACE_QUIET_MS), 0);
  await answeredWith(world, OVER);
  const busy = world.reader.call("aidb_get", {});
  assert.equal(world.timer.countDelay(CORPUS_READER_REPLACE_QUIET_MS), 0);
  world.sessions[0]!.calls.at(-1)!.resolve({ isError: false, text: "answer", residentBytes: OVER });
  await busy;
  world.timer.runDelay(CORPUS_READER_REPLACE_QUIET_MS);
  world.sessions[0]!.closed.resolve();
  assert.equal(await waitUntil(() => world.sessions.length === 2, CONNECTOR_TEST_HANG_CEILING_MS), true);
  assert.equal(world.reader.current().exitsInWindow, 0);
  world.sessions[1]!.ready.resolve(); await world.sessions[1]!.ready.promise;
  await answeredWith(world, OVER);
  assert.equal(world.timer.countDelay(CORPUS_READER_REPLACE_QUIET_MS), 0);
  assert.equal(world.timer.countDelay(CORPUS_READER_REPLACE_HOUR_MS), 1);
  world.sessions[1]!.closed.resolve(); await world.reader.stop();
});

void test("a reader over its limit for an hour is replaced at the first moment with no read", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  world.sessions[0]!.ready.resolve(); await world.sessions[0]!.ready.promise;
  await answeredWith(world, OVER);
  world.setNow(CORPUS_READER_REPLACE_HOUR_MS);
  await answeredWith(world, OVER);
  world.sessions[0]!.closed.resolve();
  assert.equal(await waitUntil(() => world.sessions.length === 2, CONNECTOR_TEST_HANG_CEILING_MS), true);
  world.sessions[1]!.closed.resolve(); await world.reader.stop();
});

void test("a reader that cannot be ended refuses the reads that wait at once", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  world.sessions[0]!.ready.resolve(); await world.sessions[0]!.ready.promise;
  await answeredWith(world, OVER);
  world.timer.runDelay(CORPUS_READER_REPLACE_QUIET_MS);
  const waiting = world.reader.call("aidb_get", {});
  world.sessions[0]!.closed.reject(new Error("still running"));
  assert.equal((await waiting).outcome, "refused");
  assert.equal(world.reader.current().state, "failing");
  await assert.rejects(world.reader.stop(), /still running/u);
});

void test("a helper that does not end in time fails the reader until it has ended", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  world.sessions[0]!.ready.resolve(); await world.sessions[0]!.ready.promise;
  world.sessions[0]!.port.onExit();
  await world.sessions[0]!.closeRequested.promise;
  const waiting = world.reader.call("aidb_get", {});
  world.timer.runDelay(CORPUS_READER_CLOSE_MS);
  assert.equal((await waiting).outcome, "refused");
  assert.equal(world.reader.current().state, "failing");
  assert.equal(world.sessions.length, 1);
  world.sessions[0]!.closed.resolve();
  await world.restart(1_000);
  assert.equal(world.reader.current().state, "restarting");
  world.sessions[1]!.closed.resolve(); await world.reader.stop();
});

void test("a waiting read ends at once when it is canceled or the reader stops", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  const controller = new AbortController();
  const canceled = world.reader.call("aidb_get", {}, controller.signal);
  controller.abort();
  await assert.rejects(canceled, { name: "AbortError" });
  assert.equal(world.timer.countDelay(CORPUS_READER_WAIT_MS), 0);
  const stopped = world.reader.call("aidb_get", {});
  world.sessions[0]!.closed.resolve();
  await world.reader.stop();
  assert.equal((await stopped).outcome, "refused");
  assert.equal(world.timer.countDelay(CORPUS_READER_WAIT_MS), 0);
});

const stalled = () => new McpError(ErrorCode.RequestTimeout, "Request timed out");

void test("long searches that time out leave a helper that answers a ping", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  const helper = world.sessions[0]!;
  helper.ready.resolve(); await helper.ready.promise;
  for (const round of [0, 1]) {
    const long = world.reader.call("aidb_suggest_bridges", {});
    const behind = world.reader.call("aidb_get", {});
    helper.calls[round * 2]!.reject(stalled());
    helper.calls[round * 2 + 1]!.reject(stalled());
    assert.deepEqual(await long, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader on host did not answer in time" });
    await behind;
    assert.equal(helper.pings.length, round + 1);
    helper.pings[round]!.resolve(); await helper.pings[round]!.promise;
  }
  const controller = new AbortController();
  const canceled = world.reader.call("aidb_get", {}, controller.signal);
  controller.abort();
  await assert.rejects(canceled);
  assert.equal(helper.pings.length, 2);
  assert.equal(world.reader.current().state, "ready");
  assert.equal(world.sessions.length, 1);
  helper.closed.resolve(); await world.reader.stop();
});

void test("a helper that answers nothing is replaced after one timeout", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  const helper = world.sessions[0]!;
  helper.ready.resolve(); await helper.ready.promise;
  const read = world.reader.call("aidb_get", {});
  helper.calls[0]!.reject(stalled()); await read;
  helper.pings[0]!.reject(stalled());
  await helper.closeRequested.promise;
  assert.equal(world.reader.current().state, "restarting");
  helper.closed.resolve(); await world.reader.stop();
});

void test("a helper over its limit for an hour waits for the last of two reads", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture(); world.reader.start();
  const helper = world.sessions[0]!;
  helper.ready.resolve(); await helper.ready.promise;
  await answeredWith(world, OVER);
  world.setNow(CORPUS_READER_REPLACE_HOUR_MS);
  const one = world.reader.call("aidb_get", {});
  const two = world.reader.call("aidb_get", {});
  let closing = false;
  void helper.closeRequested.promise.then(() => { closing = true; });
  helper.calls[1]!.resolve({ isError: false, text: "one", residentBytes: OVER }); await one;
  await settle();
  assert.equal(closing, false);
  helper.calls[2]!.resolve({ isError: false, text: "two", residentBytes: OVER }); await two;
  await helper.closeRequested.promise;
  helper.closed.resolve(); await world.reader.stop();
});

void test("a replacement during a kept bridge search drops it so the next ask starts a new one", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  let now = 0;
  const readerTimer = new ManualTimer();
  const helperTimer = new ManualTimer();
  const sessions: { ready: ReturnType<typeof deferred<void>>; closed: ReturnType<typeof deferred<void>>; closeRequested: ReturnType<typeof deferred<void>> }[] = [];
  const scans: ReturnType<typeof deferred<{ value: string; corpusId: number; cacheable: boolean }>>[] = [];
  const reader = new CorpusReader({
    nodeId: "host", canonicalNodeId: "host", command: { nodePath: "unused", serverPath: "unused" }, timer: readerTimer, now: () => now,
    createSession: () => {
      const ready = deferred<void>(), closed = deferred<void>(), closeRequested = deferred<void>();
      // Each helper process owns its own in-memory kept searches; replacement drops them.
      const kept = createKeptSearchStore<string>({ now: () => now, timer: helperTimer });
      sessions.push({ ready, closed, closeRequested });
      return {
        pid: sessions.length, initialize: () => ready.promise, ping: () => Promise.resolve(),
        call: async (tool, arguments_, signal) => {
          const outcome = await kept.call({
            corpusRoot: "/corpus", tool, args: arguments_, ...(signal === undefined ? {} : { signal }), checkCorpusId: () => Promise.resolve(1),
            run: () => { const scan = deferred<{ value: string; corpusId: number; cacheable: boolean }>(); scans.push(scan); return scan.promise; },
          });
          const text = outcome.status === "searching" ? "Still searching. Ask again in a few minutes." : outcome.status === "result" ? outcome.value : "queue-full";
          return { isError: false, text, residentBytes: OVER };
        },
        close: () => { closeRequested.resolve(); return closed.promise; }, onExit: () => undefined,
      };
    },
  });
  reader.start();
  sessions[0]!.ready.resolve(); await sessions[0]!.ready.promise;
  const firstAsk = reader.call("aidb_suggest_bridges", {});
  assert.equal(await waitUntil(() => scans.length === 1 && helperTimer.countDelay(20_000) === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
  now += 20_000; helperTimer.runDelay(20_000);
  assert.deepEqual(await firstAsk, { outcome: "answered", isError: false, text: "Still searching. Ask again in a few minutes." });
  // First search is still unfinished, yet it holds no read open so the quiet-minute replacement runs.
  assert.equal(readerTimer.countDelay(CORPUS_READER_REPLACE_QUIET_MS), 1);
  now += CORPUS_READER_REPLACE_QUIET_MS; readerTimer.runDelay(CORPUS_READER_REPLACE_QUIET_MS);
  await sessions[0]!.closeRequested.promise; sessions[0]!.closed.resolve();
  assert.equal(await waitUntil(() => sessions.length === 2, CONNECTOR_TEST_HANG_CEILING_MS), true);
  sessions[1]!.ready.resolve(); await sessions[1]!.ready.promise;
  const secondAsk = reader.call("aidb_suggest_bridges", {});
  await settle(2);
  assert.equal(scans.length, 2);
  scans[1]!.resolve({ value: "fresh-bridge-result", corpusId: 1, cacheable: true });
  assert.deepEqual(await secondAsk, { outcome: "answered", isError: false, text: "fresh-bridge-result" });
  sessions[1]!.closed.resolve(); await reader.stop();
});

async function sendLocalRead(socketPath: string, request: CorpusReadLocalRequest): Promise<CorpusReadLocalReply> {
  return await new Promise<CorpusReadLocalReply>((resolveReply, rejectReply) => {
    const socket = connect(socketPath);
    let received = "";
    socket.on("connect", () => { socket.write(`${JSON.stringify(request)}\n`); });
    socket.on("data", (chunk: Buffer) => { received += chunk.toString("utf8"); });
    socket.on("end", () => {
      try { resolveReply(parseCorpusReadLocalReply(received.split("\n", 1)[0] ?? "")); }
      catch (error) { rejectReply(error instanceof Error ? error : new Error(String(error))); }
    });
    socket.on("error", (error) => { rejectReply(error); });
  });
}

void test("a host read passes through the connector local relay socket to its own reading process with the sidecar stopped", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const world = fixture("gateway", "gateway");
  const root = await mkdtemp(join(tmpdir(), "cairn-host-read-relay-"));
  const socketPath = resolveCorpusRelaySocketPath(root);
  const calls: { tool: string; args: Readonly<Record<string, unknown>> }[] = [];
  const corpusReader: CorpusReaderPort = {
    start: () => world.reader.start(),
    stop: () => world.reader.stop(),
    current: () => world.reader.current(),
    call: (tool, args, signal) => { calls.push({ tool, args }); return world.reader.call(tool, args, signal); },
  };
  // Default shutdownFixture uses a fake socket to an unreachable uplink, proving no sidecar is needed.
  const connector = shutdownFixture({ corpusReader });
  const listener = await startCorpusRelayListener({
    socketPath,
    relay: (request) => connector.relayCorpusWrite(request),
    readRelay: (request) => connector.relayCorpusRead(request),
  });
  try {
    connector.start();
    const session = world.sessions[0]!;
    // While the reader is still starting, a host read over the local socket waits instead of failing at once.
    const pending = sendLocalRead(socketPath, {
      relay: CORPUS_RELAY_LOCAL_VERSION,
      type: "connector.corpus.read",
      requestId: "host-local-1",
      canonicalNodeId: "gateway",
      tool: "aidb_search",
      arguments: { query: "harbour" },
    });
    assert.equal(await waitUntil(() => calls.length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
    session.ready.resolve();
    assert.equal(await waitUntil(() => session.calls.length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
    session.calls[0]!.resolve({ isError: false, text: "1 hit(s):\nharbour.md\nread root: canonical-authoring" });
    assert.deepEqual(await pending, {
      relay: CORPUS_RELAY_LOCAL_VERSION,
      type: "connector.corpus.read.reply",
      requestId: "host-local-1",
      result: { outcome: "answered", isError: false, text: "1 hit(s):\nharbour.md\nread root: canonical-authoring" },
    });
    assert.deepEqual(calls, [{ tool: "aidb_search", args: { query: "harbour" } }]);

    // A connector without a configured corpusReader refuses host reads cleanly without touching the uplink.
    const noReaderConnector = shutdownFixture();
    assert.deepEqual(await noReaderConnector.relayCorpusRead({
      relay: CORPUS_RELAY_LOCAL_VERSION,
      type: "connector.corpus.read",
      requestId: "host-no-reader",
      canonicalNodeId: "gateway",
      tool: "aidb_get",
      arguments: { relative_path: "harbour.md" },
    }), {
      relay: CORPUS_RELAY_LOCAL_VERSION,
      type: "connector.corpus.read.reply",
      requestId: "host-no-reader",
      result: { outcome: "refused", refusal: "not-canonical-host", message: "Restart the connector on gateway: it started before the corpus was set up." },
    });
    await noReaderConnector.stop();
  } finally {
    world.sessions[0]?.closed.resolve();
    await listener.close();
    await connector.stop();
    await rm(root, { recursive: true, force: true });
  }
});

void test("a read arriving before the reader starts waits for start and settles on stop", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const starting = fixture();
  const waiting = starting.reader.call("aidb_get", { relative_path: "a.md" });
  assert.equal(starting.timer.countDelay(CORPUS_READER_WAIT_MS), 1);
  starting.reader.start();
  const session = starting.sessions[0]!;
  session.ready.resolve();
  assert.equal(await waitUntil(() => session.calls.length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
  session.calls[0]!.resolve({ isError: false, text: "ready-after-boot" });
  assert.deepEqual(await waiting, { outcome: "answered", isError: false, text: "ready-after-boot" });
  session.closed.resolve();
  await starting.reader.stop();

  const stopped = fixture();
  const stoppedWait = stopped.reader.call("aidb_get", { relative_path: "a.md" });
  await stopped.reader.stop();
  assert.deepEqual(await stoppedWait, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader on host is restarting" });
  assert.equal(stopped.timer.countDelay(CORPUS_READER_WAIT_MS), 0);

  // A configured host reader that never starts still settles after the 20 s wait with the named status.
  const unstarted = fixture();
  const timedOut = unstarted.reader.call("aidb_get", { relative_path: "a.md" });
  assert.equal(unstarted.timer.countDelay(CORPUS_READER_WAIT_MS), 1);
  unstarted.timer.runDelay(CORPUS_READER_WAIT_MS);
  assert.deepEqual(await timedOut, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader on host is restarting" });
  await unstarted.reader.stop();
});

void test("internal topic-suggestion reads refuse immediately when the reader is starting or stopped and reject unknown tool names", async () => {
  const world = fixture();
  world.reader.start();
  const whileStarting = await world.reader.call(SUGGEST_TOPICS_INTERNAL_READ, { embed_text: "# Note\n" });
  assert.deepEqual(whileStarting, { outcome: "refused", refusal: "host-corpus-restarting", message: "Corpus reader on host is restarting" });
  assert.equal(world.timer.countDelay(CORPUS_READER_WAIT_MS), 0);

  world.sessions[0]!.ready.resolve();
  await world.sessions[0]!.ready.promise;
  const readyReply = world.reader.call(SUGGEST_TOPICS_INTERNAL_READ, { embed_text: "# Note\n" });
  world.sessions[0]!.calls[0]!.resolve({ isError: false, text: JSON.stringify({ status: "ok", suggestions: [] }) });
  assert.deepEqual(await readyReply, { outcome: "answered", isError: false, text: JSON.stringify({ status: "ok", suggestions: [] }) });

  await assert.rejects(
    world.reader.call("aidb_unknown_internal_read" as never, {}),
    /Forbidden corpus read tool/u,
  );
  world.sessions[0]!.closed.resolve();
  await world.reader.stop();
  const whenStopped = await world.reader.call(SUGGEST_TOPICS_INTERNAL_READ, { embed_text: "# Note\n" });
  assert.equal(whenStopped.outcome, "refused");
});
