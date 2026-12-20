import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CAIRN_CODEX_SESSION_LINE } from "../src/codex-thread.ts";
import { GeminiFileReaderError, readGeminiSessionAfter } from "../src/transcript/gemini/file-reader.ts";
import { GeminiTranscriptReader } from "../src/transcript/gemini/mapping.ts";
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
    const reader = new GeminiTranscriptReader({ geminiHome, inlineClipBytes: CLIP, onDiagnostic: (m) => diagnostics.push(m) });
    const signal = new AbortController().signal;

    const first = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 2, envelopeBytes: 128, signal });
    assert.deepEqual(first.entries.map((entry) => entry.item.kind), ["divider", "agent"]);
    assert.equal(first.reachedEnd, false);

    const older = await reader.read({ sessionId: SESSION_ID, direction: "before", cursor: first.cursor, limit: 5, envelopeBytes: 128, signal });
    assert.equal(older.reachedEnd, true);
    assert.equal(older.entries.length, 1);
    assert.equal(older.entries[0]?.item.kind, "you");
    assert.equal(older.entries[0]?.item.text, "Fix chat view\n\nAttached image: C:\\shot.png");

    const drops = reader.droppedKinds(SESSION_ID);
    assert.equal(drops?.get("cairn-session-line"), 1);
    assert.equal(drops?.get("planner-tool-only"), 1);
    assert.equal(drops?.get("planner-tool-calls"), 1);
    assert.equal(drops?.get("record:GENERIC"), 1);
    assert.equal(drops?.get("record:SYSTEM_MESSAGE"), 1);
    assert.equal(drops?.get("record:FUTURE_AGY_EVENT"), 1);
    assert.equal(drops?.get("malformed-json"), 1);
    assert.equal(diagnostics.length, 1);

    const anchor = await reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, envelopeBytes: 128, signal });
    assert.equal(anchor.entries.length, 3);
    await appendFile(filePath, JSON.stringify({ step_index: 8, type: "PLANNER_RESPONSE", created_at: "2026-12-09T14:00:08Z", content: "Done." }) + "\n", "utf8");
    const tail = await reader.read({ sessionId: SESSION_ID, direction: "after", cursor: anchor.cursor, limit: 10, envelopeBytes: 128, signal });
    assert.deepEqual(tail.entries.map((entry) => entry.item.kind === "agent" ? entry.item.text : ""), ["Done."]);
  });
});

void test("falls back to transcript.jsonl, refuses symlinked files, and handles empty sessions and readItem", async () => {
  await withGeminiHome(async (geminiHome) => {
    const signal = new AbortController().signal;
    const emptyReader = new GeminiTranscriptReader({ geminiHome, inlineClipBytes: CLIP, onDiagnostic: () => {} });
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
    const registry = new TranscriptReaderRegistry({ gemini: new GeminiTranscriptReader({ geminiHome, inlineClipBytes: CLIP, onDiagnostic: () => {} }) });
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
