import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import test from "node:test";

import type { MaskedText } from "../src/transcript/mask.ts";
import { MuseTranscriptReader } from "../src/transcript/muse/reader.ts";
import { MuseServeClient, type MuseServeChild } from "../src/transcript/muse/serve-client.ts";
import { TranscriptReaderRegistry, type TranscriptReaderPage, type TranscriptReadRequest } from "../src/transcript/registry.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeout } from "./support/await-with-deadline.mts";

type Event = { method: string; params: { viewCursor: string } };
const SESSION = "00000000-0000-7000-8000-000000000001";

async function events(name: string): Promise<Event[]> {
  const text = await readFile(new URL(`./fixtures/muse-view-page-${name}.json`, import.meta.url), "utf8");
  return (JSON.parse(text) as { result: { events: Event[] } }).result.events;
}

/** A `muse serve` child that pages a held list of events as view/page does. */
function fakeChild(held: Event[], refusal?: { code: number }) {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const cursors: (string | undefined)[] = [];
  const child = Object.assign(emitter, {
    stdin, stdout, stderr: new PassThrough(), pid: 1,
    kill: () => { queueMicrotask(() => emitter.emit("exit", 0)); return true; },
  }) as unknown as MuseServeChild;
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(Boolean)) {
      const message = JSON.parse(line) as { id?: number; method: string; params: { cursor?: string; limit: number } };
      if (message.id === undefined) continue;
      let reply: object = { result: {} };
      if (message.method === "view/page") {
        const { cursor, limit } = message.params;
        cursors.push(cursor);
        const from = cursor === undefined ? 0 : held.findIndex((event) => event.params.viewCursor === cursor) + 1;
        const page = held.slice(from, from + limit);
        reply = refusal === undefined
          ? { result: { events: page, nextCursor: from + page.length < held.length ? page.at(-1)?.params.viewCursor : null } }
          : { error: refusal };
      }
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })}\n`);
    }
  });
  return { child, cursors, exit: () => emitter.emit("exit", 0) };
}

function harness(held: Event[], refusal?: { code: number }) {
  const children: ReturnType<typeof fakeChild>[] = [];
  const timers = new Set<() => void>();
  const diagnostics: string[] = [];
  const reader = new MuseTranscriptReader({
    startClient: () => {
      const made = fakeChild(held, refusal);
      children.push(made);
      return new MuseServeClient({ cwd: ".", clientVersion: "0", onDiagnostic: () => undefined, startChild: () => made.child });
    },
    idleStopMilliseconds: 1,
    timer: { setTimeout: (callback) => { timers.add(callback); return callback; }, clearTimeout: (handle) => { timers.delete(handle as () => void); } },
    inlineClipBytes: 1_000,
    onDiagnostic: (message) => diagnostics.push(message),
    openMask: () => (text) => text as MaskedText,
  });
  const read = (request: Partial<TranscriptReadRequest> = {}) => reader.read(
    { sessionId: SESSION, direction: "after", limit: 50, signal: new AbortController().signal, ...request });
  return { reader, read, children, timers, diagnostics };
}

const shown = (page: TranscriptReaderPage) => page.entries.map(({ item }) =>
  item.kind === "divider" ? "divider" : item.kind === "tool" ? `tool:${item.toolName}:${item.inputSummary}:${String(item.text)}` : `${item.kind}:${item.text}`);

test("a captured Muse conversation shows what the person, the agent and the shell said", { timeout }, async () => {
  const { read, reader } = harness(await events("echo"));
  assert.equal(new TranscriptReaderRegistry({ muse: reader }).readerFor("muse"), reader);
  const items = shown(await read());
  assert.deepEqual(items.map((item) => item.split(":")[0]), ["you", "agent", "tool"]);
  assert.match(items[2] ?? "", /^tool:shell:/u);
});

test("tool calls, compaction and a failed turn are shown and every other Muse kind is counted", { timeout }, async () => {
  const { read, diagnostics } = harness(await events("schema-only-tool-and-compaction"));
  assert.deepEqual(shown(await read()), [
    "tool:bash:cat example.txt:example output",
    "divider",
    "agent:not logged in: run /login to add an API key",
  ]);
  assert.match(diagnostics.join(" "), /item:aKindAddedLater=1, item:reasoning=1, item:subagent=1/u);
});

test("reading a Muse conversation an item at a time gives what one read gives", { timeout }, async () => {
  const { read } = harness(await events("echo"));
  const whole = shown(await read());
  const walked: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await read({ direction: "before", limit: 1, ...(cursor === undefined ? {} : { cursor }) });
    walked.unshift(...shown(page));
    cursor = page.cursor;
    if (page.reachedEnd) break;
  }
  assert.deepEqual(walked, whole);
});

test("an empty Muse follow read is read again from the same place, losing and repeating nothing", { timeout }, async () => {
  const all = await events("schema-only-tool-and-compaction");
  const held = all.slice(0, 2);
  const { read, children } = harness(held);
  const first = await read();
  assert.deepEqual(shown(first), ["tool:bash:cat example.txt:null"]);
  const empty = await read({ cursor: first.cursor });
  held.push(...all.slice(2));
  const next = await read({ cursor: empty.cursor });
  assert.deepEqual(shown(next), ["tool:bash:cat example.txt:example output", "divider", "agent:not logged in: run /login to add an API key"]);
  const asked = all[1]?.params.viewCursor;
  assert.deepEqual(children[0]?.cursors, [undefined, asked, asked]);
});

test("two chats share one muse serve, which ends when idle and is replaced after it dies", { timeout }, async () => {
  const { read, children, timers, reader } = harness(await events("echo"));
  await Promise.all([read(), read({ sessionId: "other" })]);
  assert.equal(children.length, 1);
  children[0]?.exit();
  await read();
  assert.equal(children.length, 2);
  for (const fire of [...timers]) fire();
  await read();
  assert.equal(children.length, 3);
  await reader.stop();
  await assert.rejects(read(), { code: "reader-unavailable" });
  assert.equal(children.length, 3);
});

test("a muse serve that refuses reads as an unavailable reader and an unknown conversation as empty", { timeout }, async () => {
  await assert.rejects(harness([], { code: -32603 }).read(), { code: "reader-unavailable" });
  assert.deepEqual((await harness([], { code: -32020 }).read()).entries, []);
});
