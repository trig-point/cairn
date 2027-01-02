import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import fc from "fast-check";

import { DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES, MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import { serializeFrame, type TranscriptItem } from "@cairn/contract/fleet";

import { CodexAppServerError, type CodexAppServerCall } from "../src/transcript/codex/app-server.ts";
import {
  agentListNamesThread,
  CodexTranscriptReader,
  type ListingBound,
} from "../src/transcript/codex/mapping.ts";
import { transcriptMask } from "../src/transcript/mask.ts";
import {
  fitTranscriptPage,
  TranscriptReadRefusal,
  type TranscriptReaderPage,
  type TranscriptReadRequest,
} from "../src/transcript/registry.ts";
import { fakeAppServerWorld, standardReply } from "./support/fake-app-server.mts";

type VendorEntry = Readonly<{
  turnId: string;
  item: Record<string, unknown>;
  startedAtMs: number | null;
  completedAtMs: number | null;
}>;

type FixtureExchange = Readonly<{
  atMs: number;
  server: string;
  method: string;
  params: Record<string, unknown>;
  reply: Readonly<{ result?: { data: VendorEntry[]; nextCursor: string | null }; error?: { code: number; message: string } }>;
}>;

const fixtureDirectory = fileURLToPath(new URL("./fixtures/transcript/codex/", import.meta.url));
const webSpawned: readonly FixtureExchange[] = readFileSync(`${fixtureDirectory}web-spawned-thread.jsonl`, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as FixtureExchange);
const reasoningThread = JSON.parse(readFileSync(`${fixtureDirectory}reasoning-thread.json`, "utf8")) as FixtureExchange;
const THREAD_ID = "00000000-0000-4000-8000-000000000003";
const OTHER_THREAD_ID = "00000000-0000-4000-8000-0000000000aa";

const finalWebPage = webSpawned.at(-1)?.reply.result?.data ?? [];
/** The fixture's newest page lists newest first; the thread's own order is the reverse. */
const webThreadAscending = (): VendorEntry[] => [...finalWebPage].reverse();

/** The id the reader must give a vendor item, derived here without the reader's code. */
function expectedId(vendorId: string): string {
  return `cx-${createHash("sha256").update(vendorId, "utf8").digest("base64url").slice(0, 32)}`;
}

function vendorId(entry: VendorEntry): string {
  return entry.item.id as string;
}

/** Pages like codex 0.159.0: positions hold as the thread grows, and a cursor names a position. */
class FakeThread {
  public entries: VendorEntry[];
  public readonly sent: Array<Readonly<{ method: string; params: Record<string, unknown> }>> = [];
  public answerNotSupportedYet = false;

  public constructor(entries: readonly VendorEntry[]) {
    this.entries = [...entries];
  }

  public readonly call = (request: CodexAppServerCall): Promise<unknown> => {
    const params = request.params as Record<string, unknown>;
    this.sent.push({ method: request.method, params });
    if (request.method !== "thread/items/list") {
      return Promise.reject(new Error(`the fake thread does not answer ${request.method}`));
    }
    if (this.answerNotSupportedYet) {
      return Promise.reject(new CodexAppServerError("rpc-error", "codex app-server refused thread/items/list: -32601", -32601));
    }
    const limit = params.limit as number;
    const cursor = typeof params.cursor === "string" ? Number(params.cursor.slice(2)) : undefined;
    if (params.sortDirection === "desc") {
      const below = cursor ?? this.entries.length;
      const start = Math.max(0, below - limit);
      const data = this.entries.slice(start, below).reverse();
      return Promise.resolve({ data, nextCursor: start > 0 ? `d:${String(start)}` : null, backwardsCursor: null });
    }
    const above = cursor ?? 0;
    const end = Math.min(this.entries.length, above + limit);
    return Promise.resolve({
      data: this.entries.slice(above, end),
      nextCursor: end < this.entries.length ? `a:${String(end)}` : null,
      backwardsCursor: null,
    });
  };
}

type Listing = (threadId: string, bound: ListingBound) => Promise<boolean>;

function readerOver(thread: FakeThread, threadListed: Listing = () => Promise.resolve(true), codexSkills?: (threadId: string) => readonly string[]) {
  const diagnostics: string[] = [];
  const reader = new CodexTranscriptReader({
    openMask: transcriptMask([]),
    server: { call: thread.call, codexVersion: "0.159.0" },
    threadListed,
    codexSkills,
    onDiagnostic: (message) => diagnostics.push(message),
    now: () => 0,
  });
  return { reader, diagnostics };
}

function request(overrides: Partial<TranscriptReadRequest> = {}): TranscriptReadRequest {
  return {
    sessionId: THREAD_ID,
    direction: "before",
    limit: 50,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function items(page: TranscriptReaderPage): TranscriptItem[] {
  return page.entries.map((entry) => entry.item);
}

void test("Codex transcript displays only known leading dollar skills with a slash", async () => {
  const thread = new FakeThread([
    messageEntry("userMessage", "bare", "$watch"),
    messageEntry("userMessage", "args", "$logbook  this lane"),
    messageEntry("userMessage", "capitals", "$Watch_1.0:beta"),
    messageEntry("userMessage", "multiline", "$watch\nsecond line"),
    messageEntry("userMessage", "image", "$watch\n\nAttached image: /tmp/shot.png"),
    messageEntry("userMessage", "envpath", "$path is set"),
    messageEntry("userMessage", "native", "$status"),
    messageEntry("userMessage", "path", "$watch/log"),
  ]);
  const { reader } = readerOver(thread, () => Promise.resolve(true), () => ["/watch", "/logbook", "/Watch_1.0:beta", "/status"]);
  const texts = items(await reader.read(request())).flatMap((item) => item.kind === "you" ? [item.text] : []);
  assert.deepEqual(texts, [
    "$watch/log", "$status", "$path is set", "/watch\n\nAttached image: /tmp/shot.png",
    "$watch\nsecond line", "/Watch_1.0:beta", "/logbook  this lane", "/watch",
  ]);
  const withoutSkills = items(await readerOver(thread).reader.read(request())).flatMap((item) => item.kind === "you" ? [item.text] : []);
  assert.equal(withoutSkills.at(-1), "$watch");
});

function commandEntry(id: string, status: "inProgress" | "completed", output: string | null): VendorEntry {
  const template = finalWebPage.find((entry) => entry.item.type === "commandExecution");
  assert.ok(template, "the web-spawned fixture holds a command");
  return {
    ...template,
    item: { ...template.item, id, status, aggregatedOutput: output, exitCode: status === "completed" ? 0 : null },
    completedAtMs: status === "completed" ? template.completedAtMs : null,
  };
}

function messageEntry(type: "userMessage" | "agentMessage", id: string, text: string, startedAtMs = 1_790_737_624_129): VendorEntry {
  const item = type === "userMessage"
    ? { type, id, clientId: null, content: [{ type: "text", text, text_elements: [] }] }
    : { type, id, text, phase: "final_answer", memoryCitation: null, delivery: null, questions: null };
  return { turnId: "00000000-0000-4000-8000-0000000000f1", item, startedAtMs, completedAtMs: startedAtMs };
}

function executorBudget(inlineClipBytes: number, replyFrameBytes: number) {
  return {
    inlineClipBytes,
    replyFrameBytes,
    frameBytes: (result: Parameters<Parameters<typeof fitTranscriptPage>[1]["frameBytes"]>[0]) => Buffer.byteLength(serializeFrame({
      type: "connector.action.reply",
      requestId: "00000000-0000-4000-8000-00000000beef",
      action: "transcript.read",
      outcome: "ok",
      result,
      executionDurationMs: Number.MAX_SAFE_INTEGER,
    }), "utf8"),
  };
}

function limitedReader(thread: FakeThread, inlineClipBytes: number, replyFrameBytes: number): CodexTranscriptReader {
  return new CodexTranscriptReader({
    openMask: transcriptMask([]),
    server: { call: thread.call },
    threadListed: () => Promise.resolve(true),
    onDiagnostic: () => undefined,
    inlineClipBytes,
    replyFrameBytes,
    now: () => 0,
  });
}

/** One web poll: the reader's page as the executor would send it, and the cursor the web keeps. */
async function pollThroughExecutor(reader: CodexTranscriptReader, cursor: string | undefined, limit: number, budget: ReturnType<typeof executorBudget>) {
  const page = await reader.read(request({ direction: "after", limit, ...(cursor === undefined ? {} : { cursor }) }));
  const fitted = fitTranscriptPage(page, budget);
  assert.equal(fitted.kind, "fits");
  return fitted.kind === "fits" ? fitted.result : { items: [], cursor: page.cursor, reachedEnd: false };
}

void test("each mapped item kind renders as its row kind", async () => {
  const synthetic: VendorEntry[] = [
    { turnId: "t", item: { type: "mcpToolCall", id: "call_mcp", server: "cairn", tool: "search", status: "completed", arguments: { query: "rows" }, result: { content: [{ type: "text", text: "3 hits" }], structuredContent: null, _meta: null }, error: null, durationMs: 4 }, startedAtMs: 10, completedAtMs: 14 },
    { turnId: "t", item: { type: "dynamicToolCall", id: "call_dynamic", namespace: "ext", tool: "lookup", arguments: "id=4", status: "completed", contentItems: [{ type: "inputText", text: "found" }], success: true, durationMs: 1 }, startedAtMs: 11, completedAtMs: 12 },
    { turnId: "t", item: { type: "webSearch", id: "ws_1", query: "codex app server", action: null, results: null }, startedAtMs: 12, completedAtMs: 13 },
    { turnId: "t", item: { type: "imageView", id: "img_1", path: "/redacted/work/shot.png" }, startedAtMs: 13, completedAtMs: 13 },
    { turnId: "t", item: { type: "collabAgentToolCall", id: "collab_1", tool: "spawnAgent", status: "completed", senderThreadId: "a", receiverThreadIds: [], prompt: "check the logs", model: null, reasoningEffort: null, agentsStates: {} }, startedAtMs: 14, completedAtMs: 15 },
    { turnId: "t", item: { type: "functionCallOutput", id: "fco_1", name: "read_file", namespace: null, output: "file body" }, startedAtMs: 15, completedAtMs: 15 },
  ];
  const thread = new FakeThread([...webThreadAscending(), ...synthetic]);
  const page = await readerOver(thread).reader.read(request({ direction: "after" }));
  const rowFor = new Map<string, readonly [TranscriptItem["kind"], string | undefined]>([
    ["userMessage", ["you", undefined]],
    ["agentMessage", ["agent", undefined]],
    ["commandExecution", ["tool", "shell"]],
    ["fileChange", ["tool", "apply_patch"]],
    ["contextCompaction", ["divider", undefined]],
    ["mcpToolCall", ["tool", "cairn.search"]],
    ["dynamicToolCall", ["tool", "ext.lookup"]],
    ["webSearch", ["tool", "web_search"]],
    ["imageView", ["tool", "view_image"]],
    ["collabAgentToolCall", ["tool", "spawnAgent"]],
    ["functionCallOutput", ["tool", "read_file"]],
  ]);

  assert.deepEqual(
    items(page).map((item) => [item.itemId, item.kind, item.kind === "tool" ? item.toolName : undefined]),
    thread.entries.map((entry) => [expectedId(vendorId(entry)), ...(rowFor.get(entry.item.type as string) ?? ["missing", undefined])]),
  );
  const command = items(page).find((item) => item.kind === "tool" && item.toolName === "shell");
  assert.deepEqual(command?.kind === "tool" ? [command.inputSummary, command.text] : [], [
    "sleep 6; printf 'one\\ntwo\\nthree\\n'",
    "one\ntwo\nthree\n",
  ]);
  const divider = items(page).find((item) => item.kind === "divider");
  assert.equal(divider?.kind === "divider" ? divider.reason : undefined, "compaction");
});

void test("a call that Codex records as failed or declined is marked as failed, and no other call is", async () => {
  const entries = (["completed", "failed", "declined", "inProgress"] as const).map((state, at): VendorEntry => ({ turnId: "t", startedAtMs: at, completedAtMs: at,
    item: { type: "mcpToolCall", id: `call_${state}`, server: "cairn-corpus", tool: "index_status", status: state, arguments: {}, result: null, error: null, durationMs: 1 } }));
  const page = await readerOver(new FakeThread(entries)).reader.read(request({ direction: "after" }));
  assert.deepEqual(items(page).map((item) => item.kind === "tool" ? item.failed : "not a call"), [undefined, true, true, undefined]);
});

void test("a follow opens one mask and masks each text once, however often it asks for an entry", async () => {
  const texts = Array.from({ length: 6 }, (_, index) => `message ${String(index)}`);
  const thread = new FakeThread(texts.slice(0, 2).map((text) => messageEntry("agentMessage", text, text)));
  let masks: string[][] = [];
  const reader = new CodexTranscriptReader({
    server: { call: thread.call },
    threadListed: () => Promise.resolve(true),
    onDiagnostic: () => undefined,
    openMask: () => {
      const seen: string[] = [];
      masks.push(seen);
      const mask = transcriptMask([])();
      return (text) => {
        seen.push(text);
        return mask(text);
      };
    },
    now: () => 0,
  });
  const { cursor } = await reader.read(request());
  thread.entries.push(...texts.slice(2).map((text) => messageEntry("agentMessage", text, text)));
  masks = [];
  assert.equal((await reader.read(request({ direction: "after", cursor }))).entries.length, 5);
  assert.deepEqual(masks.map((seen) => [...seen].sort()), [texts.slice(1)]);
});

void test("reasoning items produce nothing", async () => {
  const entries = [...(reasoningThread.reply.result?.data ?? [])].reverse();
  assert.equal(entries.filter((entry) => entry.item.type === "reasoning").length, 1, "the real capture holds one reasoning item");
  const { reader, diagnostics } = readerOver(new FakeThread(entries));
  const page = await reader.read(request());
  assert.deepEqual(items(page).map((item) => item.kind), ["agent", "tool", "agent", "you"]);
  assert.ok(!items(page).some((item) => item.itemId === expectedId(vendorId(entries.find((entry) => entry.item.type === "reasoning") as VendorEntry))));
  assert.deepEqual(diagnostics, [], "reasoning is dropped by rule, not counted as unknown");
});

void test("a web-spawned thread's Cairn agent session line produces nothing", async () => {
  const injected = webSpawned.find((exchange) => exchange.method === "thread/inject_items");
  assert.equal(
    ((injected?.params.items as Array<{ content: Array<{ text: string }> }>)[0])?.content[0]?.text,
    "Cairn agent session.",
    "the fixture thread was started the way a web spawn starts one",
  );
  const listedAfterInject = webSpawned.filter((exchange) => exchange.method === "thread/items/list" && exchange.atMs > (injected?.atMs ?? 0));
  const beforeFirstPrompt = listedAfterInject[0]?.reply.result?.data ?? [];
  assert.deepEqual(beforeFirstPrompt, [], "codex 0.159.0 lists no item for the injected line");
  // Were codex to list the injected line, it would be a user message in the shape the inject sends.
  const injectedShape: VendorEntry = {
    turnId: "00000000-0000-4000-8000-0000000000f0",
    item: { type: "userMessage", id: "00000000-0000-4000-8000-0000000000c0", clientId: null, content: injected?.params.items && (injected.params.items as Array<{ content: unknown }>)[0]?.content },
    startedAtMs: 1_790_737_624_000,
    completedAtMs: 1_790_737_624_000,
  };
  const onlyLine = await readerOver(new FakeThread([injectedShape])).reader.read(request());
  assert.deepEqual(items(onlyLine), [], "the injected line shows nothing");
  assert.equal(onlyLine.reachedEnd, true);
  const typedPrompt = { ...injectedShape, item: { ...injectedShape.item, id: "u-input-text", content: [{ type: "input_text", text: "a prompt sent as input_text" }] } };
  const prompt = await readerOver(new FakeThread([typedPrompt])).reader.read(request());
  assert.deepEqual(items(prompt).map((item) => (item.kind === "you" ? item.text : item.kind)), ["a prompt sent as input_text"]);

  const surfaced = [messageEntry("userMessage", "01a0f047-0000-7000-8000-00000000c1a1", "Cairn agent session."), ...webThreadAscending()];
  const page = await readerOver(new FakeThread(surfaced)).reader.read(request({ direction: "after" }));
  const first = items(page)[0];
  assert.equal(first?.kind, "you");
  assert.match(first?.kind === "you" ? first.text : "", /^Do exactly these steps/u, "the first message shown is the operator's first prompt");
  assert.ok(!items(page).some((item) => (item.kind === "you" || item.kind === "agent") && item.text.includes("Cairn agent session")));
});

void test("a completed command item replaces the same item id shown earlier, never appended twice", async () => {
  const thread = new FakeThread([
    messageEntry("userMessage", "u1", "run it"),
    messageEntry("agentMessage", "a1", "running"),
    commandEntry("call_running", "inProgress", null),
  ]);
  const { reader } = readerOver(thread);
  const first = await reader.read(request({ direction: "before" }));
  const shown = items(first).find((item) => item.itemId === expectedId("call_running"));
  assert.deepEqual(shown?.kind === "tool" ? [shown.revision, shown.text] : [], [0, null], "a running command has no output yet");

  thread.entries[2] = commandEntry("call_running", "completed", "one\ntwo\n");
  thread.entries.push(messageEntry("agentMessage", "a2", "done"));
  const next = await reader.read(request({ direction: "after", cursor: first.cursor }));
  const again = items(next).filter((item) => item.itemId === expectedId("call_running"));
  assert.equal(again.length, 1, "the follow page carries the command once");
  assert.deepEqual(again[0]?.kind === "tool" ? [again[0].revision, again[0].text] : [], [1, "one\ntwo\n"]);

  const view = new Map<string, TranscriptItem>();
  for (const item of [...items(first).reverse(), ...items(next)]) {
    const held = view.get(item.itemId);
    if (held === undefined || item.revision > held.revision) {
      view.set(item.itemId, item);
    }
  }
  assert.deepEqual([...view.values()].map((item) => item.kind), ["you", "agent", "tool", "agent"], "one row per item");
});

void test("\"not supported yet\" with no listed thread is an empty conversation", async () => {
  const realAnswer = webSpawned.find((exchange) => exchange.reply.error !== undefined)?.reply.error;
  assert.deepEqual(realAnswer, { code: -32601, message: "thread/items/list is not supported yet" });
  const world = fakeAppServerWorld(standardReply({
    "thread/items/list": (id) => JSON.stringify({ id, error: realAnswer }),
    "thread/read": (id) => JSON.stringify({ id, result: { thread: { id: THREAD_ID } } }),
  }));
  const asked: string[] = [];
  const reader = new CodexTranscriptReader({
    openMask: transcriptMask([]),
    server: world.server,
    threadListed: (threadId) => {
      asked.push(threadId);
      return Promise.resolve(false);
    },
    onDiagnostic: () => undefined,
    now: () => 0,
  });
  const page = await reader.read(request());
  assert.deepEqual(page.entries, []);
  assert.equal(page.reachedEnd, true);
  assert.deepEqual(asked, [THREAD_ID]);
  await assert.rejects(
    reader.read(request({ requireExisting: true })),
    (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "reader-unavailable",
  );
  assert.deepEqual(asked, [THREAD_ID], "requireExisting refuses without asking Herdr for a live pane");
  world.server.stop();
});

void test("recordedAtOrBefore bounds a real Codex thread before masking and deleted thread with end cursor refuses", async () => {
  const real = webThreadAscending();
  assert.ok(real.every((entry) => typeof entry.startedAtMs === "number" && typeof entry.completedAtMs === "number"), "real Codex thread items carry startedAtMs and completedAtMs");
  const cutoffMs = real[2]!.completedAtMs as number, masked: string[] = [];
  const thread = new FakeThread([real[0]!, { turnId: "t-untimed", item: { type: "agentMessage", id: "untimed-1", text: "never-mask-untimed" }, startedAtMs: null, completedAtMs: null }, ...real.slice(1)]);
  let readAnswer: "missing" | "exists" = "missing";
  const reader = new CodexTranscriptReader({ openMask: () => (text) => { masked.push(text); return transcriptMask([])()(text); }, server: { codexVersion: "0.159.0", call: (call) => call.method === "thread/read" ? (readAnswer === "missing" ? Promise.reject(new CodexAppServerError("rpc-error", "not loaded", -32600)) : Promise.resolve({ thread: { id: THREAD_ID } })) : thread.call(call) }, threadListed: () => Promise.resolve(false), onDiagnostic: () => undefined, now: () => 0 });
  const bounded = await reader.read(request({ requireExisting: true, recordedAtOrBefore: new Date(cutoffMs).toISOString() }));
  assert.deepEqual([items(bounded).map((item) => item.itemId), bounded.reachedEnd, masked.some((text) => text.includes("never-mask-untimed"))], [real.slice(0, 3).reverse().map((entry) => expectedId(vendorId(entry))), true, false]);
  thread.answerNotSupportedYet = true;
  await assert.rejects(reader.read(request({ cursor: bounded.cursor, requireExisting: true })), (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "not-found");
  readAnswer = "exists";
  await assert.rejects(reader.read(request({ cursor: bounded.cursor, requireExisting: true })), (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "reader-unavailable");
});

void test("\"not supported yet\" with a listed thread is a typed unsupported-version failure", async () => {
  const thread = new FakeThread([]);
  thread.answerNotSupportedYet = true;
  const listed = readerOver(thread, () => Promise.resolve(true));
  await assert.rejects(listed.reader.read(request()), (error: unknown) => {
    assert.ok(error instanceof TranscriptReadRefusal);
    assert.equal(error.code, "reader-version-unsupported");
    return true;
  });
  const unknown = readerOver(thread, () => Promise.reject(new Error("agent.list timed out")));
  await assert.rejects(unknown.reader.read(request()), (error: unknown) => {
    assert.ok(error instanceof TranscriptReadRefusal);
    assert.equal(error.code, "reader-unavailable", "a listing that cannot be read never shows an empty conversation");
    return true;
  });
});

void test("following the captured live thread poll by poll shows each item once, in thread order", async () => {
  const polls = webSpawned.filter((exchange) => exchange.server === "reader" && exchange.params.limit === 50);
  assert.ok(polls.length >= 6, "the capture holds the live polls");
  const thread = new FakeThread([]);
  const { reader } = readerOver(thread);
  const view: TranscriptItem[] = [];
  let cursor: string | undefined;
  for (const poll of polls) {
    thread.entries = [...(poll.reply.result?.data ?? [])].reverse();
    const page = await reader.read(request({ direction: "after", ...(cursor === undefined ? {} : { cursor }) }));
    for (const item of items(page)) {
      const at = view.findIndex((held) => held.itemId === item.itemId);
      if (at < 0) {
        view.push(item);
      } else if (item.revision > (view[at] as TranscriptItem).revision) {
        view[at] = item;
      }
    }
    cursor = page.cursor;
  }
  assert.deepEqual(view.map((item) => item.itemId), webThreadAscending().map((entry) => expectedId(vendorId(entry))));
  assert.deepEqual(view.map((item) => item.kind), ["you", "agent", "tool", "tool", "agent", "divider"]);
});

void test("a read with no cursor returns the newest items in either direction", async () => {
  const entries = Array.from({ length: 10 }, (_unused, index) => messageEntry("agentMessage", `n${String(index)}`, `reply ${String(index)}`));
  const { reader } = readerOver(new FakeThread(entries));
  const newest = ["n9", "n8", "n7"].map(expectedId);
  const before = await reader.read(request({ direction: "before", limit: 3 }));
  const after = await reader.read(request({ direction: "after", limit: 3 }));
  assert.deepEqual(items(before).map((item) => item.itemId), newest, "newest first reading before");
  assert.deepEqual(items(after).map((item) => item.itemId), [...newest].reverse(), "oldest first reading after, still the newest page");
  const next = await reader.read(request({ direction: "after", limit: 3, cursor: after.cursor }));
  assert.deepEqual(items(next).map((item) => item.itemId), [expectedId("n9")], "an after cursor continues from where the page ended");
});

void test("a before walk from a cut newest page continues where it stopped after the thread grows", async () => {
  const entries = Array.from({ length: 10 }, (_unused, index) => messageEntry("agentMessage", `h${String(index)}`, `reply ${String(index)}`));
  const thread = new FakeThread(entries);
  const { reader } = readerOver(thread);
  const newest = await reader.read(request({ direction: "before", limit: 3 }));
  assert.deepEqual(items(newest).map((item) => item.itemId), ["h9", "h8", "h7"].map(expectedId));
  const cutAfterSecond = newest.entries[1]?.resumeCursor;
  assert.ok(cutAfterSecond);
  thread.entries.push(...["g0", "g1", "g2", "g3"].map((id) => messageEntry("agentMessage", id, "later")));
  const resumed = await reader.read(request({ direction: "before", limit: 3, cursor: cutAfterSecond }));
  assert.deepEqual(items(resumed).map((item) => item.itemId), ["h7", "h6", "h5"].map(expectedId), "the entry after the cut, then older");
  const afterWholePage = await reader.read(request({ direction: "before", limit: 3, cursor: newest.cursor }));
  assert.deepEqual(items(afterWholePage).map((item) => item.itemId), ["h6", "h5", "h4"].map(expectedId), "the page cursor also holds its place");
});

void test("paging back from the newest page reaches the session start with every item once", async () => {
  const entries = [...webThreadAscending(), ...[...(reasoningThread.reply.result?.data ?? [])].reverse()];
  const thread = new FakeThread(entries);
  const { reader } = readerOver(thread);
  const walked: TranscriptItem[] = [];
  let page = await reader.read(request({ limit: 2 }));
  walked.push(...items(page));
  let reads = 1;
  while (!page.reachedEnd) {
    page = await reader.read(request({ limit: 2, cursor: page.cursor }));
    walked.push(...items(page));
    reads += 1;
    assert.ok(reads < 20, "the walk ends");
  }
  const onePass = items(await reader.read(request({ limit: 200 })));
  assert.deepEqual(walked.map((item) => item.itemId), onePass.map((item) => item.itemId));
  assert.equal(new Set(walked.map((item) => item.itemId)).size, walked.length);

  const resumed = await reader.read(request({ limit: 3 }));
  const cut = resumed.entries[0];
  assert.ok(cut);
  const fromCut = await reader.read(request({ limit: 1, cursor: cut.resumeCursor }));
  assert.equal(fromCut.entries[0]?.item.itemId, resumed.entries[1]?.item.itemId, "an entry's resume cursor continues just after it");
});

void test("a cursor from another thread or not minted here is stale", async () => {
  const thread = new FakeThread(webThreadAscending());
  const { reader } = readerOver(thread);
  const page = await reader.read(request());
  for (const cursor of [page.cursor, "not-a-cursor", Buffer.from("{}", "utf8").toString("base64url")]) {
    await assert.rejects(reader.read(request({ sessionId: OTHER_THREAD_ID, cursor })), (error: unknown) => {
      assert.ok(error instanceof TranscriptReadRefusal);
      assert.equal(error.code, "cursor-stale");
      return true;
    });
  }
});

void test("the largest real item fits one reply frame at the default limits", async () => {
  const measuredLongestOutput = "y".repeat(1_033_893);
  const thread = new FakeThread([commandEntry(`call_${"z".repeat(200)}`, "completed", measuredLongestOutput)]);
  const page = await readerOver(thread).reader.read(request());
  const fitted = fitTranscriptPage(page, {
    inlineClipBytes: DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
    replyFrameBytes: MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
    frameBytes: (result) => Buffer.byteLength(serializeFrame({
      type: "connector.action.reply",
      requestId: "00000000-0000-4000-8000-00000000beef",
      action: "transcript.read",
      outcome: "ok",
      result,
      executionDurationMs: Number.MAX_SAFE_INTEGER,
    }), "utf8"),
  });
  assert.equal(fitted.kind, "fits");
  const item = fitted.kind === "fits" ? fitted.result.items[0] : undefined;
  assert.deepEqual(item?.kind === "tool" ? item.clip : undefined, {
    clipped: true,
    shownBytes: DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
    totalBytes: 1_033_893,
  });
});

void test("a follow page puts its repeats first, ends them with the anchor, and then only new items", async () => {
  const thread = new FakeThread([
    messageEntry("userMessage", "u1", "run both"),
    commandEntry("call_one", "inProgress", null),
    commandEntry("call_two", "inProgress", null),
    messageEntry("agentMessage", "a1", "both started"),
  ]);
  const { reader } = readerOver(thread);
  const first = await reader.read(request({ direction: "before" }));
  thread.entries[1] = commandEntry("call_one", "completed", "one done\n");
  thread.entries.push(messageEntry("agentMessage", "a2", "one finished"));
  const page = await reader.read(request({ direction: "after", cursor: first.cursor }));
  assert.deepEqual(items(page).map((item) => [item.itemId, item.revision]), [
    [expectedId("call_one"), 1],
    [expectedId("call_two"), 0],
    [expectedId("a1"), 0],
    [expectedId("a2"), 0],
  ], "the two running tools, then the anchor, then the one new item");
});

void test("a follow makes progress when the anchor and the next message cannot share a frame", async () => {
  const clipBytes = 32_768;
  const frameBytes = 40_000;
  const thread = new FakeThread([messageEntry("agentMessage", "big1", "p".repeat(clipBytes))]);
  const reader = limitedReader(thread, clipBytes, frameBytes);
  const budget = executorBudget(clipBytes, frameBytes);
  const first = await pollThroughExecutor(reader, undefined, 50, budget);
  assert.deepEqual(first.items.map((item) => item.itemId), [expectedId("big1")]);
  thread.entries.push(messageEntry("agentMessage", "big2", "q".repeat(clipBytes)));
  let cursor = first.cursor;
  const delivered: string[] = [];
  for (let poll = 0; poll < 3; poll += 1) {
    const reply = await pollThroughExecutor(reader, cursor, 50, budget);
    delivered.push(...reply.items.map((item) => item.itemId));
    cursor = reply.cursor;
  }
  assert.ok(delivered.includes(expectedId("big2")), "the newer message arrives");
});

void test("at limit 2 a newer message is delivered while a tool keeps running", async () => {
  const thread = new FakeThread([
    messageEntry("userMessage", "u1", "start it"),
    commandEntry("call_long", "inProgress", null),
    messageEntry("agentMessage", "a1", "it runs"),
  ]);
  const { reader } = readerOver(thread);
  const first = await reader.read(request({ direction: "before", limit: 50 }));
  thread.entries.push(messageEntry("agentMessage", "a2", "still running"));
  const page = await reader.read(request({ direction: "after", limit: 2, cursor: first.cursor }));
  assert.ok(items(page).some((item) => item.itemId === expectedId("a2")), "the new message, not the running tool again");
  assert.equal(items(page).at(-1)?.itemId, expectedId("a2"));
});

void test("an unfinished tool that is the anchor at limit 1 finishes and is re-sent", async () => {
  const thread = new FakeThread([messageEntry("userMessage", "u1", "go"), commandEntry("call_anchor", "inProgress", null)]);
  const { reader } = readerOver(thread);
  const first = await reader.read(request({ direction: "after", limit: 1 }));
  assert.deepEqual(items(first).map((item) => [item.itemId, item.revision]), [[expectedId("call_anchor"), 0]]);
  thread.entries[1] = commandEntry("call_anchor", "completed", "done\n");
  const next = await reader.read(request({ direction: "after", limit: 1, cursor: first.cursor }));
  assert.deepEqual(items(next).map((item) => [item.itemId, item.revision]), [[expectedId("call_anchor"), 1]]);
});

void test("a tool left behind at limit 1 stays pending and finishes on the next wider follow", async () => {
  const thread = new FakeThread([messageEntry("userMessage", "u1", "go"), commandEntry("call_left", "inProgress", null)]);
  const { reader } = readerOver(thread);
  const first = await reader.read(request({ direction: "after", limit: 1 }));
  thread.entries.push(messageEntry("agentMessage", "a1", "moving on"));
  const moved = await reader.read(request({ direction: "after", limit: 1, cursor: first.cursor }));
  assert.deepEqual(items(moved).map((item) => item.itemId), [expectedId("a1")], "progress first at limit 1");
  thread.entries[1] = commandEntry("call_left", "completed", "finished\n");
  const idle = await reader.read(request({ direction: "after", limit: 1, cursor: moved.cursor }));
  assert.deepEqual(items(idle).map((item) => item.itemId), [expectedId("a1")], "at limit 1 a repeat cannot come without the anchor");
  const wider = await reader.read(request({ direction: "after", limit: 2, cursor: idle.cursor }));
  assert.deepEqual(items(wider).map((item) => [item.itemId, item.revision]), [[expectedId("call_left"), 1], [expectedId("a1"), 0]]);
});

void test("a follow with room for one item moves past its anchor", async () => {
  const thread = new FakeThread([messageEntry("userMessage", "u1", "one")]);
  const { reader } = readerOver(thread);
  const first = await reader.read(request({ direction: "after", limit: 1 }));
  thread.entries.push(messageEntry("agentMessage", "a1", "two"), messageEntry("agentMessage", "a2", "three"));
  const second = await reader.read(request({ direction: "after", limit: 1, cursor: first.cursor }));
  const third = await reader.read(request({ direction: "after", limit: 1, cursor: second.cursor }));
  assert.deepEqual([first, second, third].map((page) => items(page).map((item) => item.itemId)), [
    [expectedId("u1")],
    [expectedId("a1")],
    [expectedId("a2")],
  ]);
  assert.deepEqual([second.reachedEnd, third.reachedEnd], [false, true]);
});

void test("agent.list names a thread only as a pane's session value", () => {
  const listing = { agents: [
    { pane_id: "w1:p1", agent_session: { value: THREAD_ID.toUpperCase() } },
    { pane_id: "w1:p2", agent_session: null },
    { pane_id: "w1:p3" },
  ] };
  assert.equal(agentListNamesThread(listing, THREAD_ID), true);
  assert.equal(agentListNamesThread(listing, OTHER_THREAD_ID), false);
  assert.equal(agentListNamesThread({ agents: [] }, THREAD_ID), false);
  assert.throws(() => agentListNamesThread({}, THREAD_ID), /not an array/u);
});

// Convergence (task 13.5 properties line). The expected rows and the consumer are written here from
// the vendor shapes alone, never through the reader's mapping.
type Step = Readonly<{ kind: "user" | "agent" | "command" | "reasoning"; completesAfter: number }>;

const ROW_KIND: Readonly<Record<Exclude<Step["kind"], "reasoning">, TranscriptItem["kind"]>> = {
  user: "you",
  agent: "agent",
  command: "tool",
};

function vendorEntryFor(step: Step, index: number, snapshot: number): VendorEntry {
  const id = `v${String(index)}`;
  switch (step.kind) {
    case "user":
      return messageEntry("userMessage", id, `prompt ${String(index)}`, 1_000 + index);
    case "agent":
      return messageEntry("agentMessage", id, `reply ${String(index)}`, 1_000 + index);
    case "reasoning":
      return { turnId: "t", item: { type: "reasoning", id, summary: ["thinking"], content: [] }, startedAtMs: 1_000 + index, completedAtMs: 1_000 + index };
    case "command": {
      const done = snapshot >= index + step.completesAfter;
      return { ...commandEntry(id, done ? "completed" : "inProgress", done ? `out ${String(index)}` : null), startedAtMs: 1_000 + index };
    }
  }
}

type Expected = Readonly<{ itemId: string; kind: TranscriptItem["kind"]; revision: number; text: string | null }>;

/** Rule 3: before the anchor only repeats, after it only new items, and no repeat without the anchor. */
function assertRepeatsEndAtAnchor(pages: ReadonlyArray<readonly TranscriptItem[]>): void {
  const seen = new Set<string>();
  let anchor: string | undefined;
  for (const [pageIndex, page] of pages.entries()) {
    const ids = page.map((item) => item.itemId);
    const at = anchor === undefined ? -1 : ids.indexOf(anchor);
    if (pageIndex > 0) {
      const repeats = at < 0 ? [] : ids.slice(0, at);
      const fresh = ids.slice(at + 1);
      assert.ok(repeats.every((itemId) => seen.has(itemId)), `page ${String(pageIndex)} has a new item before its anchor`);
      assert.ok(fresh.every((itemId) => !seen.has(itemId)), `page ${String(pageIndex)} repeats an item after its anchor`);
    }
    for (const itemId of ids) {
      seen.add(itemId);
    }
    anchor = ids.at(-1) ?? anchor;
  }
}

function expectedFinal(steps: readonly Step[], finalSnapshot: number): Expected[] {
  return steps.flatMap((step, index): Expected[] => {
    if (step.kind === "reasoning") {
      return [];
    }
    const itemId = expectedId(`v${String(index)}`);
    if (step.kind === "command") {
      const done = finalSnapshot >= index + step.completesAfter;
      return [{ itemId, kind: "tool", revision: done ? 1 : 0, text: done ? `out ${String(index)}` : null }];
    }
    return [{ itemId, kind: ROW_KIND[step.kind], revision: 0, text: `${step.kind === "user" ? "prompt" : "reply"} ${String(index)}` }];
  });
}

/** Keeps the highest revision per id; order comes from which item follows which inside any page. */
function applyPages(pages: ReadonlyArray<readonly TranscriptItem[]>): Expected[] {
  const held = new Map<string, TranscriptItem>();
  const successors = new Map<string, Set<string>>();
  for (const page of pages) {
    for (const [index, item] of page.entries()) {
      const current = held.get(item.itemId);
      if (current === undefined || item.revision > current.revision) {
        held.set(item.itemId, item);
      }
      const next = page[index + 1];
      if (next !== undefined) {
        successors.set(item.itemId, (successors.get(item.itemId) ?? new Set()).add(next.itemId));
      }
    }
  }
  const incoming = new Map<string, number>([...held.keys()].map((itemId) => [itemId, 0]));
  for (const targets of successors.values()) {
    for (const target of targets) {
      incoming.set(target, (incoming.get(target) ?? 0) + 1);
    }
  }
  const ordered: string[] = [];
  const ready = [...incoming.entries()].filter(([, count]) => count === 0).map(([itemId]) => itemId).sort();
  while (ready.length > 0) {
    const itemId = ready.shift() as string;
    ordered.push(itemId);
    for (const target of successors.get(itemId) ?? []) {
      const remaining = (incoming.get(target) ?? 0) - 1;
      incoming.set(target, remaining);
      if (remaining === 0) {
        ready.push(target);
        ready.sort();
      }
    }
  }
  return ordered.map((itemId) => {
    const item = held.get(itemId) as TranscriptItem;
    return { itemId, kind: item.kind, revision: item.revision, text: item.kind === "divider" ? null : item.text };
  });
}

const steps = fc.array(fc.record({
  kind: fc.constantFrom<Step["kind"]>("user", "agent", "command", "reasoning"),
  completesAfter: fc.integer({ min: 0, max: 3 }),
}), { minLength: 1, maxLength: 14 }).filter((generated) => (
  generated.some((step) => step.kind !== "reasoning")
  // A follow keeps reading again at most 8 unfinished tool items at once.
  && generated.filter((step) => step.kind === "command").length <= 8
));

/** One follow session: a newest read, then a poll per snapshot as the thread grows and commands finish. */
async function followPages(generated: readonly Step[], growth: readonly number[], limit: number) {
  const thread = new FakeThread([]);
  const { reader } = readerOver(thread);
  const pages: TranscriptItem[][] = [];
  const progressOwed: boolean[] = [];
  const delivered = new Set<string>();
  let visible = 0;
  let cursor: string | undefined;
  let snapshot = 0;
  // At limit 2 finished commands come back one per read after the last new item; the reader holds 8 (MAX_PENDING_ITEMS).
  const visibility = [...[1, ...growth], ...Array.from({ length: generated.length + 8 }, () => generated.length)];
  for (const [step, value] of visibility.entries()) {
    visible = step <= growth.length ? Math.min(generated.length, visible + value) : generated.length;
    thread.entries = generated.slice(0, visible).map((generatedStep, index) => vendorEntryFor(generatedStep, index, snapshot));
    progressOwed.push(generated.slice(0, visible).some((generatedStep, index) => (
      generatedStep.kind !== "reasoning" && !delivered.has(expectedId(`v${String(index)}`))
    )));
    const page = await reader.read(request({ direction: "after", limit, ...(cursor === undefined ? {} : { cursor }) }));
    pages.push(items(page));
    for (const item of items(page)) {
      delivered.add(item.itemId);
    }
    cursor = page.cursor;
    snapshot += 1;
  }
  return { pages, finalSnapshot: snapshot - 1, progressOwed };
}

const scenario = fc.record({
  generated: steps,
  growth: fc.array(fc.integer({ min: 0, max: 4 }), { maxLength: 8 }),
  limit: fc.integer({ min: 1, max: 5 }),
});

// At limit 1 a page has no room for a repeat beside the anchor, so a tool that finished after a
// newer item waits for a wider follow; convergence is asserted from limit 2.

void test("property: applying the same follow pages any number of times yields the same list", async () => {
  await fc.assert(fc.asyncProperty(scenario, fc.array(fc.nat(), { maxLength: 12 }), async ({ generated, growth, limit }, repeats) => {
    const { pages, finalSnapshot, progressOwed } = await followPages(generated, growth, limit);
    assertRepeatsEndAtAnchor(pages);
    for (const [pageIndex, owed] of progressOwed.entries()) {
      assert.ok(!owed || (pages[pageIndex] ?? []).some((item) => !pages.slice(0, pageIndex).flat().some((earlier) => earlier.itemId === item.itemId)), `page ${String(pageIndex)} delivered no new item while one waited`);
    }
    if (limit < 2) {
      return;
    }
    const once = applyPages(pages);
    const repeated = [...pages, ...repeats.map((pick) => pages[pick % pages.length] as TranscriptItem[])];
    assert.deepEqual(applyPages(repeated), once, "a duplicated page changes nothing");
    assert.deepEqual(once, expectedFinal(generated, finalSnapshot));
  }), { numRuns: 200 });
});

void test("a Codex prompt names its sent IDs, and polling it again does not count its problem again", async () => {
  const sent = "[cairn-sender: operator id=0123456789abcdef]";
  const broken = "[cairn-sender: operator id=01";
  const thread = new FakeThread([messageEntry("userMessage", "one", `typed ${sent}\nhello`), messageEntry("userMessage", "two", broken), messageEntry("agentMessage", "three", broken)]);
  const { reader, diagnostics } = readerOver(thread);
  const first = await reader.read(request());
  assert.deepEqual(items(first).map((item) => item.kind === "you" ? item.sentIds : null), [null, undefined, [{ id: "0123456789abcdef", offset: 7 }]]);
  await reader.read(request({ direction: "after", cursor: first.cursor }));
  await reader.read(request());
  const counted = (count: number) => `codex transcript ${THREAD_ID}: prompt records with a sender ID problem: no-readable-id (codex, version of the reader 0.159.0)=${String(count)}`;
  assert.deepEqual(diagnostics, [counted(1)]);
  thread.entries.push(messageEntry("userMessage", "four", broken));
  await reader.read(request());
  assert.deepEqual(diagnostics, [counted(1), counted(2)]);
});
