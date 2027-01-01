import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TranscriptItem } from "@cairn/contract/fleet";
import { CAIRN_CODEX_SESSION_LINE } from "../src/codex-thread.ts";
import { GeminiFileReaderError, readGeminiSessionAfter } from "../src/transcript/gemini/file-reader.ts";
import { GeminiTranscriptReader } from "../src/transcript/gemini/mapping.ts";
import { geminiWaiting } from "../src/transcript/gemini/waiting.ts";
import { transcriptMask } from "../src/transcript/mask.ts";
import { TranscriptReadRefusal, TranscriptReaderRegistry } from "../src/transcript/registry.ts";

const SESSION_ID = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
const CLIP = 4096;

async function withGeminiHome(run: (geminiHome: string) => Promise<void>): Promise<void> {
  const geminiHome = await mkdtemp(join(tmpdir(), "cairn-gemini-transcript-"));
  try { await run(geminiHome); } finally { await rm(geminiHome, { recursive: true, force: true }); }
}

async function writeTranscript(geminiHome: string, lines: readonly unknown[], filename = "transcript_full.jsonl"): Promise<string> {
  const dir = join(geminiHome, "brain", SESSION_ID, ".system_generated", "logs");
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, filename);
  await writeFile(filePath, lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n") + "\n", "utf8");
  return filePath;
}

void test("maps user prompts, assistant text, and checkpoints while counting skipped and unknown records and tailing appends", async () => {
  await withGeminiHome(async (geminiHome) => {
    const filePath = await writeTranscript(geminiHome, [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-09T14:00:00Z", content: `<USER_REQUEST>\nFix chat view\n\nAttached image: C:\\shot.png\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal\n</ADDITIONAL_METADATA>` },
      { step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-09T14:00:01Z", content: CAIRN_CODEX_SESSION_LINE },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-09T14:00:02Z", thinking: "plan", tool_calls: [{ name: "read_file" }] },
      { step_index: 3, type: "GENERIC", created_at: "2026-12-09T14:00:03Z", status: "DONE", content: "file body" },
      { step_index: 4, type: "SYSTEM_MESSAGE", created_at: "2026-12-09T14:00:04Z", content: "Background task done" },
      { step_index: 5, type: "FUTURE_AGY_EVENT", created_at: "2026-12-09T14:00:05Z", payload: { ok: true } },
      "{not valid json",
      { step_index: 6, type: "PLANNER_RESPONSE", created_at: "2026-12-09T14:00:06Z", content: "Found the cause.", tool_calls: [{ name: "edit_file" }] },
      { step_index: 7, type: "CHECKPOINT", created_at: "2026-12-09T14:00:07Z", summary: "Compacted" },
    ]);
    const diagnostics: string[] = [];
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP, onDiagnostic: (m) => diagnostics.push(m) });
    const signal = new AbortController().signal;

    const first = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 3, envelopeBytes: 128, signal });
    assert.deepEqual(first.entries.map((entry) => entry.item.kind), ["divider", "tool", "agent"]);
    assert.equal(first.reachedEnd, false);

    const older = await reader.read({ sessionId: SESSION_ID, direction: "before", cursor: first.cursor, limit: 5, envelopeBytes: 128, signal });
    assert.equal(older.reachedEnd, true);
    assert.deepEqual(older.entries.map((entry) => entry.item.kind), ["tool", "you"]);
    const prompt = older.entries[1]?.item;
    assert.equal(prompt?.kind === "you" ? prompt.text : undefined, "Fix chat view\n\nAttached image: C:\\shot.png");

    const drops = reader.droppedKinds(SESSION_ID);
    assert.equal(drops?.get("cairn-session-line"), 1);
    assert.equal(drops?.get("record:SYSTEM_MESSAGE"), 1);
    assert.equal(drops?.get("record:FUTURE_AGY_EVENT"), 1);
    assert.equal(drops?.get("malformed-json"), 1);
    assert.equal(diagnostics.length, 1);

    const anchor = await reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, envelopeBytes: 128, signal });
    assert.equal(anchor.entries.length, 5);
    await appendFile(filePath, JSON.stringify({ step_index: 8, type: "PLANNER_RESPONSE", created_at: "2026-12-09T14:00:08Z", content: "Done." }) + "\n", "utf8");
    const tail = await reader.read({ sessionId: SESSION_ID, direction: "after", cursor: anchor.cursor, limit: 10, envelopeBytes: 128, signal });
    assert.deepEqual(tail.entries.map((entry) => entry.item.kind === "agent" ? entry.item.text : ""), ["Done."]);
  });
});

type Call = Readonly<{ name: string; args?: Record<string, unknown> }>;

function response(step: number, calls: readonly unknown[], content?: string): Record<string, unknown> {
  return { step_index: step, type: "PLANNER_RESPONSE", source: "MODEL", created_at: "2026-12-09T14:00:00Z", tool_calls: calls, ...(content === undefined ? {} : { content }) };
}

function result(step: number, content: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { step_index: step, type: "GENERIC", source: "MODEL", status: "DONE", created_at: "2026-12-09T14:00:01Z", content: `Created At: 2026-12-09T14:00:00Z\nCompleted At: 2026-12-09T14:00:01Z\n${content}`, ...extra };
}

function command(line: string): Call {
  return { name: "run_command", args: { CommandLine: line } };
}

function readerFor(geminiHome: string, inlineClipBytes = CLIP): GeminiTranscriptReader {
  return new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes, onDiagnostic: () => {} });
}

// The reader's items oldest first, as a chat opened now shows them.
async function itemsOf(reader: GeminiTranscriptReader): Promise<TranscriptItem[]> {
  const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 50, envelopeBytes: 128, signal: new AbortController().signal });
  return page.entries.map((entry) => entry.item).reverse();
}

function toolRows(items: readonly TranscriptItem[]): unknown[] {
  return items.flatMap((item) => item.kind === "tool" ? [[item.toolName, item.inputSummary, item.text]] : []);
}

void test("shows each agy tool call as a row after its response text, with the result found by step number", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, [
      response(4, [
        command("pnpm test"),
        { name: "read_file", args: { Path: "/work/example/a.ts", StartLine: 1 } },
        { name: "call_mcp_tool", args: { ServerName: "docs", ToolName: "lookup" } },
        { name: "update_steps", args: { steps: [] } },
      ], "Checking."),
      result(5, "2 passed"),
      result(6, "Started in the background", { status: "RUNNING" }),
      result(7, "", { status: "ERROR", error: "no such tool" }),
      result(8, "Canceled by the user", { status: "CANCELED" }),
    ]);
    const items = await itemsOf(readerFor(geminiHome));
    assert.deepEqual(items.map((item) => item.kind), ["agent", "tool", "tool", "tool", "tool"]);
    assert.deepEqual(toolRows(items), [
      ["run_command", "pnpm test", "2 passed"],
      ["read_file", "/work/example/a.ts", "Started in the background"],
      ["docs.lookup", "", "no such tool"],
      ["update_steps", '{"steps":[]}', "Canceled by the user"],
    ]);
  });
});

// The calls and result lines of agy 1.6.4, with made-up servers; one turn held the first four calls.
void test("names an agy call to a tool server by server and tool, and marks the ones that did not end well", async () => {
  const call = (ServerName: string, extra: Record<string, unknown> = {}): Call => ({ name: "call_mcp_tool", args: { Arguments: {}, ServerName, ToolName: "index_status", ...extra } });
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, [
      response(1, [call("cairn-corpus"), call("other"), call("cairn-corpus", { notAllowed: "x" }), call("no-such-server")], "Checking."),
      result(2, "engine: cairn-corpus\ndocs: 3"),
      result(3, "engine: other\ndocs: 3"),
      result(4, "Error invalid tool call: invalid arguments:\n- additional properties 'notAllowed' not allowed",
        { status: "INVALID", error: "invalid arguments:\n- additional properties 'notAllowed' not allowed" }),
      result(5, "Encountered error in step execution", { status: "ERROR", error: "tool index_status is not enabled for server no-such-server" }),
      response(6, [call("docs", { Arguments: { query: "rows" } }), command("sleep 60"), command("pnpm dev")]),
      result(7, "3 hits"),
      result(8, "Canceled by the user", { status: "CANCELED" }),
      result(9, "Started in the background", { status: "RUNNING" }),
      response(10, [{ name: "call_mcp_tool", args: { Arguments: '{"query":"rows"}', ServerName: '"cairn-corpus"', ToolName: '"index_status"' } }]),
      result(11, "engine: from transcript.jsonl"),
      response(12, [call("docs", { Arguments: "unparsed arguments" })]),
      result(13, "done"),
    ]);
    const items = await itemsOf(readerFor(geminiHome));
    assert.deepEqual(items.flatMap((item) => item.kind === "tool" ? [[item.toolName, item.inputSummary, item.text?.split("\n")[0], item.failed]] : []), [
      ["cairn-corpus.index_status", "{}", "engine: cairn-corpus", undefined],
      ["other.index_status", "{}", "engine: other", undefined],
      ["cairn-corpus.index_status", "{}", "Error invalid tool call: invalid arguments:", true],
      ["no-such-server.index_status", "{}", "tool index_status is not enabled for server no-such-server", true],
      ["docs.index_status", "rows", "3 hits", undefined],
      ["run_command", "sleep 60", "Canceled by the user", true],
      ["run_command", "pnpm dev", "Started in the background", undefined],
      ["cairn-corpus.index_status", "rows", "engine: from transcript.jsonl", undefined],
      ["docs.index_status", "unparsed arguments", "done", undefined],
    ]);
  });
});

void test("leaves an agy call open when no result stands at its step and never moves a result to another call", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, [
      response(0, ["not a call", command("first"), command("second")]),
      result(1, "for the unreadable call"),
      { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user." },
      result(3, "second output"),
      { step_index: 4, type: "ERROR_MESSAGE", error: "example API error" },
      result(9, "claimed by no call"),
    ]);
    const reader = readerFor(geminiHome);
    assert.deepEqual(toolRows(await itemsOf(reader)), [["run_command", "first", null], ["run_command", "second", "second output"]]);
    const drops = reader.droppedKinds(SESSION_ID);
    assert.equal(drops?.get("tool-call:malformed"), 1);
    assert.equal(drops?.get("orphan-tool-result"), 2);
    assert.equal(drops?.get("record:SYSTEM_MESSAGE"), 1);
  });
});

void test("shows an agy API error as an agent row and never as the result of a call", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, [
      response(0, [command("first")]),
      { step_index: 1, type: "ERROR_MESSAGE", error: "example API error" },
      { step_index: 2, type: "ERROR_MESSAGE" },
    ]);
    const reader = readerFor(geminiHome, 8);
    const items = await itemsOf(reader);
    assert.deepEqual(items.map((item) => item.kind === "tool" || item.kind === "agent" ? [item.kind, item.text] : [item.kind]), [["tool", null], ["agent", "example "]]);
    assert.deepEqual(items[1]?.kind === "agent" ? items[1].clip : undefined, { clipped: true, shownBytes: 8, totalBytes: 17 });
    assert.equal(reader.droppedKinds(SESSION_ID)?.get("record:ERROR_MESSAGE"), 1);
  });
});

void test("a check's agy log returns only the 429 status and cooldown code", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, [{ step_index: 0, type: "USER_INPUT", content: "check" }]);
    const logPath = join(geminiHome, "check.log");
    await writeFile(logPath, 'E0101 02:03:13.123 1 server.go:1] request error: Error 429, body: {"error":{"code":"model_cooldown","last_upstream_error":"private account","message":"private prompt","model":"example","reset_seconds":148833}}, Status: 429 Too Many Requests\n');
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP,
      onDiagnostic: () => {}, setupCheckLog: () => logPath });
    const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal: new AbortController().signal });
    assert.deepEqual(page.providerError, { status: 429, code: "model_cooldown" });
    assert.equal(JSON.stringify(page).includes("private"), false);
  });
});

void test("a check's agy log keeps an unknown error class", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, [{ step_index: 0, type: "USER_INPUT", content: "check" }]);
    const logPath = join(geminiHome, "check.log");
    await writeFile(logPath, 'E0101 02:03:13.123 1 server.go:1] request error: Error 503, body: {"error":{"code":"new_refusal","message":"private prompt"}}, Status: 503 Service Unavailable\n');
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP,
      onDiagnostic: () => {}, setupCheckLog: () => logPath });
    const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal: new AbortController().signal });
    assert.deepEqual(page.providerError, { status: 503, code: "new_refusal" });
    assert.equal(JSON.stringify(page).includes("private"), false);
  });
});

void test("a check's agy log reports the provider's resource-exhausted class", async () => {
  await withGeminiHome(async (geminiHome) => {
    const logPath = join(geminiHome, "check.log");
    await writeFile(logPath, 'E0101 02:03:13.123 1 server.go:1] request error: Error 429, body: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"private account"}}, Status: 429 Too Many Requests\n');
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP,
      onDiagnostic: () => {}, setupCheckLog: () => logPath });
    const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal: new AbortController().signal });
    assert.deepEqual(page.providerError, { status: 429, code: "RESOURCE_EXHAUSTED" });
    assert.equal(JSON.stringify(page).includes("private"), false);
  });
});

void test("a check's agy log reports a refusal before its transcript exists", async () => {
  await withGeminiHome(async (geminiHome) => {
    const logPath = join(geminiHome, "check.log");
    await writeFile(logPath, 'E0101 02:03:13.123 1 server.go:1] request error: Error 429, body: {"error":{"code":"model_cooldown"}}, Status: 429 Too Many Requests\n');
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP,
      onDiagnostic: () => {}, setupCheckLog: () => logPath });
    const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal: new AbortController().signal });
    assert.deepEqual(page.providerError, { status: 429, code: "model_cooldown" });
  });
});

for (const state of ["missing", "without an error"] as const) {
  void test(`a check's agy log ${state} reports no provider error`, async () => {
    await withGeminiHome(async (geminiHome) => {
      await writeTranscript(geminiHome, [{ step_index: 0, type: "USER_INPUT", content: "check" }]);
      const logPath = join(geminiHome, "check.log");
      if (state === "without an error") await writeFile(logPath, "I0101 02:03:13.123 1 server.go:1] waiting\n");
      const diagnostics: string[] = [];
      const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP,
        onDiagnostic: message => diagnostics.push(message), setupCheckLog: () => logPath });
      const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal: new AbortController().signal });
      assert.equal(page.providerError, undefined);
      assert.equal(diagnostics.some(message => message.includes("check log")), false);
    });
  });
}

void test("an agy result that arrives later updates its row in an open chat and keeps its item id", async () => {
  await withGeminiHome(async (geminiHome) => {
    const filePath = await writeTranscript(geminiHome, [response(0, [command("pnpm build")])]);
    const reader = readerFor(geminiHome);
    const signal = new AbortController().signal;
    const open = await reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, envelopeBytes: 128, signal });
    const before = open.entries[0]?.item;
    assert.equal(before?.kind === "tool" ? before.text : undefined, null);

    await appendFile(filePath, JSON.stringify(result(1, "built")) + "\n", "utf8");
    const tail = await reader.read({ sessionId: SESSION_ID, direction: "after", cursor: open.cursor, limit: 10, envelopeBytes: 128, signal });
    const after = tail.entries[0]?.item;
    assert.equal(after?.kind === "tool" ? after.text : undefined, "built");
    assert.equal(after?.itemId, before?.itemId);
    assert.ok(after !== undefined && before !== undefined && after.revision > before.revision);
    assert.deepEqual((await itemsOf(readerFor(geminiHome))).map((item) => item.itemId), [before.itemId]);
  });
});

void test("readItem returns the full result of a clipped agy tool call and refuses one without a result", async () => {
  await withGeminiHome(async (geminiHome) => {
    // The last line is longer than the follow anchor, so rewriting the result does not rebuild the index.
    const filePath = await writeTranscript(geminiHome, [
      response(0, [command("cat log"), command("sleep 60")]),
      result(1, "0123456789abcdef"),
      { step_index: 3, type: "CHECKPOINT", summary: "x".repeat(8192) },
    ]);
    const reader = readerFor(geminiHome, 8);
    const signal = new AbortController().signal;
    const [done, pending] = await itemsOf(reader);
    assert.ok(done?.kind === "tool" && pending !== undefined);
    assert.equal(done.text, "01234567");
    assert.deepEqual(done.clip, { clipped: true, shownBytes: 8, totalBytes: 16 });

    const rest = await reader.readItem({ sessionId: SESSION_ID, itemId: done.itemId, offset: 8, maxBytes: 1024, signal });
    assert.equal(Buffer.from(rest.bytes).toString("utf8"), "89abcdef");
    assert.equal(rest.totalBytes, 16);
    await assert.rejects(
      () => reader.readItem({ sessionId: SESSION_ID, itemId: pending.itemId, offset: 0, maxBytes: 1024, signal }),
      { code: "output-unavailable", message: "the item is not a tool call with a recorded result" },
    );

    // Same length, so only the record check can see it.
    const rewritten = (await readFile(filePath, "utf8")).replace("89abcdef", "89ABCDEF");
    await writeFile(filePath, rewritten, "utf8");
    await assert.rejects(
      () => reader.readItem({ sessionId: SESSION_ID, itemId: done.itemId, offset: 8, maxBytes: 1024, signal }),
      { code: "output-unavailable" },
    );
  });
});

void test("falls back to transcript.jsonl, refuses symlinked files, and handles empty sessions and readItem", async () => {
  await withGeminiHome(async (geminiHome) => {
    const signal = new AbortController().signal;
    const emptyReader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP, onDiagnostic: () => {} });
    const empty = await emptyReader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, envelopeBytes: 128, signal });
    assert.deepEqual(empty, { entries: [], cursor: "g1.none", reachedEnd: true });

    const fallbackPath = await writeTranscript(geminiHome, [
      { step_index: 0, type: "PLANNER_RESPONSE", created_at: "2026-12-09T14:00:00Z", content: "From compact log" },
    ], "transcript.jsonl");
    const fallback = await emptyReader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, envelopeBytes: 128, signal });
    assert.equal(fallback.entries.length, 1);
    const itemId = fallback.entries[0]!.item.itemId;
    await assert.rejects(
      () => emptyReader.readItem({ sessionId: SESSION_ID, itemId, offset: 0, maxBytes: 1024, signal }),
      (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "output-unavailable",
    );
    await assert.rejects(
      () => emptyReader.readItem({ sessionId: SESSION_ID, itemId: "missing", offset: 0, maxBytes: 1024, signal }),
      (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "not-found",
    );

    const symlinkReader = new GeminiTranscriptReader({
      openMask: transcriptMask([]),
      geminiHome,
      inlineClipBytes: CLIP,
      onDiagnostic: () => {},
      fileSystem: {
        readdir: () => Promise.resolve([]),
        open,
        lstat: (async (path: Parameters<typeof lstat>[0]) => {
          const stats = await lstat(path);
          return path === fallbackPath ? { ...stats, isFile: () => false, isDirectory: () => false } as typeof stats : stats;
        }) as typeof lstat,
      },
    });
    const refused = await symlinkReader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, envelopeBytes: 128, signal });
    assert.deepEqual(refused, { entries: [], cursor: "g1.none", reachedEnd: true });
  });
});

void test("TranscriptReaderRegistry dispatches gemini reads to the registered reader", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, [{ step_index: 0, type: "USER_INPUT", created_at: "2026-12-09T14:00:00Z", content: "Hello" }]);
    const registry = new TranscriptReaderRegistry({ gemini: new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP, onDiagnostic: () => {} }) });
    const page = await registry.readerFor("gemini").read({ sessionId: SESSION_ID, direction: "before", limit: 5, envelopeBytes: 128, signal: new AbortController().signal });
    assert.equal(page.entries.length, 1);
    assert.equal(page.entries[0]?.item.kind, "you");
  });
});

void test("readGeminiSessionAfter rejects null and non-object cursors as invalid-payload rather than TypeError", async () => {
  for (const badCursor of [null, "not-an-object"]) {
    await assert.rejects(
      () => readGeminiSessionAfter({
        geminiHome: "/unused",
        sessionId: SESSION_ID,
        cursor: badCursor as unknown as Parameters<typeof readGeminiSessionAfter>[0]["cursor"],
      }),
      (error: unknown) => error instanceof GeminiFileReaderError && error.code === "invalid-payload",
    );
  }
});

void test("an agy prompt names its sent IDs from the whole record, and a dropped one that holds an ID is counted", async () => {
  await withGeminiHome(async (geminiHome) => {
    const sent = "[cairn-sender: operator id=0123456789abcdef]";
    const input = (step: number, source: string, text: string) => ({ step_index: step, type: "USER_INPUT", source, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
    const filePath = await writeTranscript(geminiHome, [input(0, "USER_EXPLICIT", `typed text ${sent}`), input(1, "SYSTEM", sent)]);
    const diagnostics: string[] = [];
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: 8, onDiagnostic: (message) => diagnostics.push(message) });
    assert.deepEqual((await itemsOf(reader)).map((item) => item.kind === "you" ? item.sentIds : null), [[{ id: "0123456789abcdef", offset: 12 }]]);
    await appendFile(filePath, `${JSON.stringify(input(2, "SYSTEM", sent))}\n`, "utf8");
    await itemsOf(reader);
    assert.deepEqual(diagnostics.slice(1), [1, 2].map((count) =>
      `gemini transcript ${SESSION_ID}: prompt records with a sender ID problem: dropped-with-readable-id (gemini unknown)=${String(count)}`));
  });
});

const captured = readFileSync(new URL("fixtures/gemini-queue/history.jsonl", import.meta.url), "utf8").trimEnd().split("\n");
const capturedPrompts = readFileSync(new URL("fixtures/gemini-queue/transcript-user-input.jsonl", import.meta.url), "utf8").trimEnd().split("\n")
  .map((line) => (JSON.parse(line) as { content: string }).content);
const capturedDelivered = {
  sendIds: new Set(capturedPrompts.flatMap((content) => [...content.matchAll(/id=([0-9a-f]{32})/gu)].map((match) => match[1]!))),
  // No time given, so each may be any line of its text.
  prompts: capturedPrompts.map((content) => ({ text: /<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/u.exec(content)![1]!.trim(), at: Infinity })),
};
const CONVERSATION = "00000000-0000-4000-8000-000000000000";
const TAKEN_BACK = "2".repeat(32);

void test("what waits in a captured agy history is what was typed after the last delivered line", () => {
  const waitingAfter = (lines: number, tookBack: readonly string[] = [], since = 0) =>
    geminiWaiting(`${captured.slice(0, lines).join("\n")}\n`, CONVERSATION, since, capturedDelivered, new Set(tookBack))?.map(({ sendId }) => sendId?.slice(0, 1));
  assert.deepEqual(waitingAfter(3), ["6", "6"]);
  assert.deepEqual(waitingAfter(6), [], "a delivered line ends what waited before it");
  assert.deepEqual(waitingAfter(17), ["2"]);
  assert.deepEqual(waitingAfter(17, [TAKEN_BACK]), [], "a taken-back line stays in the file and waits no more");
  assert.deepEqual(waitingAfter(3, [], Number.MAX_SAFE_INTEGER), [], "an earlier process's lines left with it");
  assert.equal(geminiWaiting(captured[0]!, CONVERSATION, 0, capturedDelivered, new Set()), undefined, "an unfinished last line");
});

void test("a Gemini reader says nothing waits only with a known process start and a readable history", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, []);
    let started: number | undefined = 0;
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP, onDiagnostic: () => undefined,
      processStartedAt: () => started, keptSince: 0 });
    assert.equal(await reader.readQueue(SESSION_ID), undefined, "no history.jsonl");
    const line = { display: `[cairn-sender: operator id=${TAKEN_BACK}]\nwait`, timestamp: 5, conversationId: SESSION_ID };
    await writeFile(join(geminiHome, "history.jsonl"), `${JSON.stringify(line)}\n`);
    assert.deepEqual((await reader.readQueue(SESSION_ID))?.waiting.map(({ sendId }) => sendId), [TAKEN_BACK]);
    const newest = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, envelopeBytes: 0, signal: new AbortController().signal });
    assert.deepEqual(newest.waiting, [TAKEN_BACK], "the newest page names what waits");
    reader.tookBack(SESSION_ID, [TAKEN_BACK]);
    assert.deepEqual((await reader.readQueue(SESSION_ID))?.waiting, []);
    await writeFile(join(geminiHome, "history.jsonl"), `${JSON.stringify(line)}\n${JSON.stringify({ ...line, display: "typed later" })}\n`);
    assert.deepEqual((await reader.readQueue(SESSION_ID))?.waiting.map(({ content }) => content), ["typed later"], "a changed history is read again");
    started = undefined;
    assert.equal(await reader.readQueue(SESSION_ID), undefined);
  });
});

void test("a delivered text ends only what was typed before it, so the same text again hides nothing", () => {
  const line = (display: string, timestamp: number) => `${JSON.stringify({ display, timestamp, conversationId: CONVERSATION })}\n`;
  const history = line("yes", 1_000) + line(`[cairn-sender: operator id=${"7".repeat(32)}]\nfirst`, 5_000) + line("second", 6_000) + line("yes", 7_000);
  const waiting = geminiWaiting(history, CONVERSATION, 0, { sendIds: new Set(), prompts: [{ text: "yes", at: 1_000 }] }, new Set());
  assert.deepEqual(waiting?.map(({ at }) => at), [5_000, 6_000, 7_000]);
  const after = geminiWaiting(history + line("third", 8_000), CONVERSATION, 0, { sendIds: new Set(), prompts: [{ text: "yes", at: 1_000 }] }, new Set());
  assert.equal(after?.length, 4, "a repeated text after them");
  // Delivered late, so its time alone would let it take either line.
  const late = geminiWaiting(line("yes", 1_000) + line("first", 2_000) + line("yes", 3_000) + line("second", 4_000), CONVERSATION, 0,
    { sendIds: new Set(), prompts: [{ text: "yes", at: 9_000 }] }, new Set());
  assert.deepEqual(late?.map(({ at }) => at), [2_000, 3_000, 4_000], "one delivery takes one line, between two that wait");
  // The delivery's own line is gone, as one typed before this agy started is.
  const earlier = geminiWaiting(line("first", 5_000) + line("yes", 7_000), CONVERSATION, 0, { sendIds: new Set(), prompts: [{ text: "yes", at: 1_000 }] }, new Set());
  assert.deepEqual(earlier?.map(({ at }) => at), [5_000, 7_000], "no delivery takes a line typed after it");
});

void test("a line older than the reader makes a Gemini queue unknown, and another conversation's broken line does not", () => {
  const mine = `${JSON.stringify({ display: "wait", timestamp: 5_000, conversationId: CONVERSATION })}\n`;
  const none = { sendIds: new Set<string>(), prompts: [] };
  assert.equal(geminiWaiting(mine, CONVERSATION, 0, none, new Set(), 6_000), undefined);
  assert.equal(geminiWaiting(mine, CONVERSATION, 0, none, new Set(), 5_000)?.length, 1);
  assert.equal(geminiWaiting(`{"conversationId":"other", broken\n${mine}`, CONVERSATION, 0, none, new Set())?.length, 1);
  assert.equal(geminiWaiting(`{"conversationId":"${CONVERSATION}", broken\n`, CONVERSATION, 0, none, new Set())?.[0]?.sendId, undefined);
});

void test("a half-written transcript record makes a Gemini queue unknown", async () => {
  await withGeminiHome(async (geminiHome) => {
    await writeTranscript(geminiHome, []);
    await writeFile(join(geminiHome, "history.jsonl"), "");
    await appendFile(join(geminiHome, "brain", SESSION_ID, ".system_generated", "logs", "transcript_full.jsonl"), '{"step_index":1,');
    const reader = new GeminiTranscriptReader({ openMask: transcriptMask([]), geminiHome, inlineClipBytes: CLIP, onDiagnostic: () => undefined,
      processStartedAt: () => 0, keptSince: 0 });
    assert.equal(await reader.readQueue(SESSION_ID), undefined);
  });
});
