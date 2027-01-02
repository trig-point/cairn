import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES } from "@cairn/contract/config";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { transcriptMask, type MaskedText } from "../src/transcript/mask.ts";
import { museSessionLane } from "../src/transcript/muse/file-reader.ts";
import { MuseTranscriptReader } from "../src/transcript/muse/mapping.ts";
import { TranscriptReaderRegistry, type TranscriptReaderPage, type TranscriptReadRequest } from "../src/transcript/registry.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeout } from "./support/await-with-deadline.mts";

const SESSION = "00000000-0000-7000-8000-000000000003";
/** A real session.jsonl with its texts replaced, one line of each kind. */
const RECORDED = (await readFile(new URL("./fixtures/muse-session-file.jsonl", import.meta.url), "utf8")).trimEnd().split("\n");
const COMPACTION = RECORDED.findIndex((line) => line.includes("context_compaction_installed"));
const RESULT = RECORDED.findIndex((line) => line.includes("tool_result_batch_committed"));

/** A Muse data folder whose session began on an earlier day than a newer, unrelated folder. */
async function home(context: test.TestContext, lines: readonly string[]) {
  const museHome = await mkdtemp(join(tmpdir(), "muse-transcript-"));
  context.after(async () => { await rm(museHome, { recursive: true, force: true }); });
  const folder = join(museHome, "sessions", "2026", "12", "27", SESSION);
  await mkdir(folder, { recursive: true });
  await mkdir(join(museHome, "sessions", "2027", "01", "02"), { recursive: true });
  const file = join(folder, "session.jsonl");
  const text = (some: readonly string[]) => some.map((line) => `${line}\n`).join("");
  await writeFile(file, text(lines));
  return { museHome, folder, file, append: async (more: readonly string[]) => { await appendFile(file, text(more)); } };
}

void test("a Muse side header takes precedence over an earlier main header", { timeout }, async context => {
  const stream = { id: SESSION };
  const { museHome, folder } = await home(context, [
    JSON.stringify({ stream, sequence: 1, payload_type: "session.started" }),
    JSON.stringify({ stream, sequence: 2, record_type: "session.side.started", payload: { side_lane: { kind: "side" } } }),
  ]);
  assert.equal(await museSessionLane(museHome, SESSION, folder), "side_lane");
});

function opened(museHome: string) {
  const diagnostics: string[] = [];
  const reader = new MuseTranscriptReader({
    museHome, inlineClipBytes: 1_000, onDiagnostic: (message) => diagnostics.push(message), openMask: () => (text) => text as MaskedText,
  });
  const read = (request: Partial<TranscriptReadRequest> = {}) => reader.read(
    { sessionId: SESSION, direction: "after", limit: 200, signal: new AbortController().signal, ...request });
  return { reader, read, diagnostics };
}

const shown = (page: TranscriptReaderPage) => page.entries.map(({ item }) =>
  item.kind === "divider" ? "divider" : item.kind === "tool" ? `tool:${item.toolName}:${item.inputSummary}:${String(item.text)}` : `${item.kind}:${item.text}`);

const CALL = "tool:bash:seq 1 2:1\n2\n";
const BEFORE_COMPACTION = ["you:example request", "agent:example reply", CALL, "agent:example reply"];

void test("a recorded Muse session shows the messages, each call's output and not its envelope, the compaction and the failed turn", { timeout }, async (context) => {
  const { read, reader, diagnostics } = opened((await home(context, RECORDED)).museHome);
  const served = await new TranscriptReaderRegistry({ muse: reader }).readerFor("muse")
    .read({ sessionId: SESSION, direction: "after", limit: 200, signal: new AbortController().signal });
  assert.deepEqual(served.entries.filter(({ item }) => item.kind === "tool").map(({ item }) => item.kind === "tool" && item.noFullOutput === true), [false, false]);
  const items = shown(await read());
  assert.deepEqual(items.slice(0, 5), [...BEFORE_COMPACTION, "divider"]);
  assert.equal(items.filter((item) => item === CALL).length, 2);
  assert.equal(items.at(-1), "agent:model failed: model `example-model` does not exist or you lack access");
  assert.match(diagnostics.join(" "), /event:reasoning_committed=1.*retained-marker=1/u);
});

void test("messages from before a Muse compaction stay, in an open chat and in a new one", { timeout }, async (context) => {
  const session = await home(context, RECORDED.slice(0, COMPACTION));
  const open = opened(session.museHome);
  const first = await open.read();
  assert.deepEqual(shown(first), BEFORE_COMPACTION);
  await session.append(RECORDED.slice(COMPACTION));
  const more = await open.read({ cursor: first.cursor });
  const fresh = shown(await opened(session.museHome).read());
  assert.deepEqual([...shown(first), ...shown(more)], fresh);
  assert.deepEqual(fresh.slice(0, 4), BEFORE_COMPACTION);
});

void test("a Muse call without a result is running until its result is appended", { timeout }, async (context) => {
  const session = await home(context, RECORDED.slice(0, RESULT));
  const { read } = opened(session.museHome);
  const first = await read();
  assert.equal(shown(first).at(-1), "tool:bash:seq 1 2:null");
  await session.append(RECORDED.slice(RESULT, RESULT + 1));
  assert.deepEqual(shown(await read({ cursor: first.cursor })), [CALL]);
});

void test("reading a Muse session an item at a time gives what one read gives", { timeout }, async (context) => {
  const { read } = opened((await home(context, RECORDED)).museHome);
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

void test("two records framed in one Muse line can be paged between", { timeout }, async (context) => {
  const record = (id: string, text: string) => JSON.stringify({ payload_type: "runtime.session", recorded_at: 1_798_430_000_000_000,
    payload: { kind: "run", event: { kind: "assistant_message_committed", message_id: id, text } } });
  const frame = JSON.stringify({ children: [{ record_json: record("one", "first") }, { record_json: record("two", "second") }] });
  const { read } = opened((await home(context, [frame])).museHome);
  const newest = await read({ direction: "before", limit: 1 });
  assert.deepEqual(shown(newest), ["agent:second"]);
  assert.deepEqual(shown(await read({ direction: "before", limit: 1, cursor: newest.cursor })), ["agent:first"]);
});

void test("a Muse ! command shows as a shell call with its output", { timeout }, async (context) => {
  const record = (payload_type: string, payload: object) => JSON.stringify({ payload_type, recorded_at: 1_798_430_000_000_000, payload: { record: payload } });
  const { read } = opened((await home(context, [
    record("user_shell.command", { command_id: "command-1", command_text: "cat example.txt" }),
    record("user_shell.result", { command_id: "command-1", exit_code: 0, visible_output: "example output" }),
  ])).museHome);
  assert.deepEqual(shown(await read()), ["tool:shell:cat example.txt:example output"]);
});

void test("a symlinked Muse session file reads as no conversation", { timeout, skip: fileSymlinkSkip }, async (context) => {
  const session = await home(context, RECORDED);
  await rm(session.file);
  await writeFile(join(session.folder, "elsewhere"), `${RECORDED.join("\n")}\n`);
  await symlink(join(session.folder, "elsewhere"), session.file);
  assert.deepEqual((await opened(session.museHome).read()).entries, []);
});

void test("a failed Muse turn without a reason is counted as left out", { timeout }, async (context) => {
  const failed = JSON.stringify({ payload_type: "runtime.session", payload: { kind: "run", run_id: "run-1", event: { kind: "terminal", terminal: "failed" } } });
  const { read, diagnostics } = opened((await home(context, [failed])).museHome);
  assert.deepEqual((await read()).entries, []);
  assert.match(diagnostics.join(" "), /turn:failed-without-reason=1/u);
});

void test("an unknown Muse session reads as empty", { timeout }, async (context) => {
  const { museHome } = await home(context, RECORDED);
  assert.deepEqual((await opened(museHome).read({ sessionId: "00000000-0000-7000-8000-000000000099" })).entries, []);
});

void test("a Muse day folder that is a link is not followed", { timeout }, async (context) => {
  const { museHome } = await home(context, RECORDED);
  const day = join(museHome, "sessions", "2026", "12", "27");
  await rename(day, join(museHome, "moved"));
  await linkDirectory(join(museHome, "moved"), day);
  assert.deepEqual((await opened(museHome).read()).entries, []);
});

void test("a Muse session folder replaced by a link after the first read is not followed", { timeout }, async (context) => {
  const session = await home(context, RECORDED);
  const { read } = opened(session.museHome);
  const first = await read();
  await rename(session.folder, join(session.museHome, "moved"));
  await linkDirectory(join(session.museHome, "moved"), session.folder);
  await assert.rejects(read({ cursor: first.cursor }), { code: "cursor-stale" });
});

const museRecord = (payload_type: string, payload: object) => JSON.stringify({ payload_type, recorded_at: 1_798_430_000_000_000, payload });

void test("a failed Muse command says so, with or without output", { timeout }, async (context) => {
  const results = [{ exit_code: 2, terminal_status: "completed", output: "" }, { exit_code: null, terminal_status: "killed", output: "partial" }]
    .map((result, index) => ({ tool_call_id: `call-${String(index)}`, text: JSON.stringify({ chunk_id: "exec", ...result }) }));
  const calls = results.map(({ tool_call_id }) => ({ call_id: tool_call_id, name: "bash", args: '{"command":"false"}' }));
  const run = (event: object) => museRecord("runtime.session", { kind: "run", run_id: "run-1", event });
  const { read } = opened((await home(context, [
    run({ kind: "assistant_tool_calls_committed", tool_calls: calls }), run({ kind: "tool_result_batch_committed", results }),
  ])).museHome);
  assert.deepEqual(shown(await read()), ["tool:bash:false:Exit code 2", "tool:bash:false:Status: killed\npartial"]);
});

void test("a typed Muse slash command shows as typed, once", { timeout }, async (context) => {
  const started = (run_id: string, prompt: string) => museRecord("runtime.session", { kind: "run", run_id, event: { kind: "started", prompt } });
  const accepted = museRecord("runtime.user_intent.accepted", { intent_id: "run-2", surface: "main", model_messages: [{ content: [{ kind: "text", text: "/etc/hosts" }] }] });
  const { read } = opened((await home(context, [started("run-1", "/probe-hello typed-words"), accepted, started("run-2", "/etc/hosts")])).museHome);
  assert.deepEqual(shown(await read()), ["you:/probe-hello typed-words", "you:/etc/hosts"]);
});

void test("Muse full output pages a clipped result to its last line, masked, and keeps each result of one record apart", { timeout }, async (context) => {
  const key = "gh" + "p_" + "a".repeat(36);
  const output = Array.from({ length: 5_000 }, (_line, index) => `line ${String(index + 1)}`).join("\n").replace("line 2500\n", `line 2500 ${key}\n`);
  const run = (event: object) => museRecord("runtime.session", { kind: "run", run_id: "run-1", event });
  const calls = ["short", "long", "pending"].map((id) => ({ call_id: id, name: "bash", args: '{"command":"seq"}' }));
  const results = [
    { tool_call_id: "short", text: "other output" },
    { tool_call_id: "long", text: JSON.stringify({ chunk_id: "exec", exit_code: 2, terminal_status: "completed", output }) },
  ];
  // The last record is longer than the follow anchor, so rewriting the result does not rebuild the index.
  const session = await home(context, [
    run({ kind: "assistant_tool_calls_committed", tool_calls: calls }), run({ kind: "tool_result_batch_committed", results }),
    run({ kind: "assistant_message_committed", message_id: "last", text: "x".repeat(8_192) }),
  ]);
  const reader = new MuseTranscriptReader({ museHome: session.museHome, inlineClipBytes: 1_000, onDiagnostic: () => {}, openMask: transcriptMask([]) });
  const signal = new AbortController().signal;
  const page = await reader.read({ sessionId: SESSION, direction: "after", limit: 10, signal });
  const [, long, pending] = page.entries.map(({ item }) => item);
  assert.ok(long?.kind === "tool" && pending !== undefined);
  assert.equal(long.clip?.clipped, true);
  const readItem = (itemId: string, offset: number) => reader.readItem({ sessionId: SESSION, itemId, offset, maxBytes: 4_096, signal });

  const parts: Buffer[] = [];
  let offset = 0;
  let totalBytes = 1;
  while (offset < totalBytes) {
    const part = await readItem(long.itemId, offset);
    assert.ok(part.bytes.length > 0);
    parts.push(part.bytes);
    offset += part.bytes.length;
    totalBytes = part.totalBytes;
  }
  assert.equal(Buffer.concat(parts).toString("utf8"), `Exit code 2\n${output.replace(key, "‹redacted›")}`);

  await assert.rejects(readItem("missing", 0), { code: "not-found" });
  const at = 1_798_430_000_000_000;
  const line = (id: string, text: string, recorded_at?: number) => JSON.stringify({ payload_type: "runtime.session", ...(recorded_at === undefined ? {} : { recorded_at }), payload: { kind: "run", event: { kind: "assistant_message_committed", message_id: id, text } } });
  const boundSession = await home(context, [line("pre", "before-muse", at), line("nt", "untimed-muse"), line("post", "after-muse", at + 60_000_000)]);
  const boundReader = opened(boundSession.museHome);
  const bounded = await boundReader.read({ direction: "before", limit: 10, requireExisting: true, recordedAtOrBefore: new Date(at / 1_000).toISOString() });
  assert.deepEqual([shown(bounded), bounded.reachedEnd], [["agent:before-muse"], true]);
  await rm(boundSession.file);
  await assert.rejects(boundReader.read({ direction: "before", limit: 10, cursor: bounded.cursor, requireExisting: true }), { code: "not-found" });
  await assert.rejects(readItem(pending.itemId, 0), { code: "output-unavailable" });
  await writeFile(session.file, (await readFile(session.file, "utf8")).replace("line 5000", "LINE 5000"));
  await assert.rejects(readItem(long.itemId, 0), { code: "output-unavailable" });
});

const HEADER = (path: string) => `<persisted-output>\nOutput too large (1.2MB). Full output saved to: ${path}\n\nPreview (first 26.1KB):\n1\n2\n\n...\n</persisted-output>`;

/** A session whose one call Muse cut, naming the stored file that `place` chooses. */
async function cutResult(context: test.TestContext, place: (folder: string, museHome: string) => Promise<string | undefined>) {
  const session = await home(context, []);
  const path = await place(session.folder, session.museHome);
  const run = (event: object) => museRecord("runtime.session", { kind: "run", run_id: "run-1", event });
  const output = path === undefined ? "cut, with no header" : HEADER(path);
  await session.append([
    run({ kind: "assistant_tool_calls_committed", tool_calls: [{ call_id: "cut", name: "bash", args: '{"command":"seq"}' }] }),
    run({ kind: "tool_result_batch_committed", results: [{ tool_call_id: "cut",
      text: JSON.stringify({ chunk_id: "exec", exit_code: 2, terminal_status: "completed", truncated: true, output }) }] }),
  ]);
  const reader = new MuseTranscriptReader({ museHome: session.museHome, inlineClipBytes: 64, onDiagnostic: () => {}, openMask: transcriptMask([]) });
  const signal = new AbortController().signal;
  const item = (await reader.read({ sessionId: SESSION, direction: "after", limit: 10, signal })).entries[0]?.item;
  assert.ok(item?.kind === "tool");
  return { item, readItem: (offset: number) => reader.readItem({ sessionId: SESSION, itemId: item.itemId, offset, maxBytes: 4_096, signal }) };
}

async function stored(directory: string, text: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "call-bash.txt"), text);
  return join(directory, "call-bash.txt");
}

void test("a Muse output cut in the record pages from its stored file to the last line, masked, below the exit line", { timeout }, async (context) => {
  const key = "gh" + "p_" + "b".repeat(36);
  const whole = Array.from({ length: 5_000 }, (_line, index) => `line ${String(index + 1)}`).join("\n");
  const { item, readItem } = await cutResult(context, (folder) => stored(join(folder, "tool-outputs", "one"), `${key}\n${whole}`));
  assert.match(String(item.text), /^Exit code 2\n<persisted-output>/u);
  const parts: Buffer[] = [];
  let offset = 0;
  let totalBytes = 1;
  while (offset < totalBytes) {
    const part = await readItem(offset);
    assert.ok(part.bytes.length > 0);
    parts.push(part.bytes);
    offset += part.bytes.length;
    totalBytes = part.totalBytes;
  }
  assert.equal(Buffer.concat(parts).toString("utf8"), `Exit code 2\n‹redacted›\n${whole}`);
});

void test("a cut Muse output is refused, never shown as whole, when its stored file is missing or out of place", { timeout }, async (context) => {
  const places: Record<string, (folder: string, museHome: string) => Promise<string | undefined>> = {
    "no header": () => Promise.resolve(undefined),
    "missing file": (folder) => Promise.resolve(join(folder, "tool-outputs", "one", "call-bash.txt")),
    "another session": (folder) => stored(join(folder, "..", "00000000-0000-7000-8000-000000000099", "tool-outputs", "one"), "outside"),
    "spool": (folder) => stored(join(folder, "tool-outputs", ".spool"), "partial"),
    "too shallow": (folder) => stored(join(folder, "tool-outputs"), "shallow"),
    "link out": async (folder, museHome) => {
      await stored(join(museHome, "elsewhere"), "outside");
      await mkdir(join(folder, "tool-outputs"), { recursive: true });
      await linkDirectory(join(museHome, "elsewhere"), join(folder, "tool-outputs", "one"));
      return join(folder, "tool-outputs", "one", "call-bash.txt");
    },
  };
  for (const [name, place] of Object.entries(places)) {
    const { readItem } = await cutResult(context, place);
    await assert.rejects(readItem(0), { code: "output-unavailable" }, name);
  }
});

void test("a cut Muse ! command, which has no stored file, pages its recorded text and is not refused", { timeout }, async (context) => {
  const recorded = `<truncated-output>\nOutput too large (1.2MB). It was not saved.\n${"kept line\n".repeat(20)}</truncated-output>`;
  const shell = (payload_type: string, record: object) => museRecord(payload_type, { record: { command_id: "command-1", ...record } });
  const session = await home(context, [
    shell("user_shell.command", { command_text: "seq" }),
    shell("user_shell.result", { exit_code: 0, visible_output: recorded, truncated: true }),
  ]);
  const { reader, read } = opened(session.museHome);
  const item = (await read()).entries[0]?.item;
  assert.ok(item !== undefined);
  const full = await reader.readItem({ sessionId: SESSION, itemId: item.itemId, offset: 0, maxBytes: 4_096, signal: new AbortController().signal });
  assert.equal(Buffer.from(full.bytes).toString("utf8"), recorded);
});

void test("a cut Muse output is marked clipped on the default limit, so the row offers it even when the stored file is gone", { timeout }, async (context) => {
  const clips: unknown[] = [];
  const expected: unknown[] = [];
  for (const kept of [true, false]) {
    const session = await home(context, []);
    const directory = join(session.folder, "tool-outputs", "one");
    const path = kept ? await stored(directory, "whole") : join(directory, "call-bash.txt");
    const output = HEADER(path).replace("...", "kept line\n".repeat(2_700));
    const run = (event: object) => museRecord("runtime.session", { kind: "run", run_id: "run-1", event });
    await session.append([
      run({ kind: "assistant_tool_calls_committed", tool_calls: [{ call_id: "cut", name: "bash", args: '{"command":"seq"}' }] }),
      run({ kind: "tool_result_batch_committed", results: [{ tool_call_id: "cut",
        text: JSON.stringify({ chunk_id: "exec", exit_code: 0, terminal_status: "completed", truncated: true, original_output_bytes: 1_288_895, output }) }] }),
    ]);
    const reader = new MuseTranscriptReader({ museHome: session.museHome, inlineClipBytes: DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
      onDiagnostic: () => {}, openMask: transcriptMask([]) });
    const page = await reader.read({ sessionId: SESSION, direction: "after", limit: 10, signal: new AbortController().signal });
    const item = page.entries[0]?.item;
    assert.ok(item?.kind === "tool");
    assert.equal(item.text, output);
    clips.push({ kept, clip: item.clip });
    expected.push({ kept, clip: { clipped: true, shownBytes: Buffer.byteLength(output), totalBytes: 1_288_895 } });
  }
  assert.deepEqual(clips, expected);
});
