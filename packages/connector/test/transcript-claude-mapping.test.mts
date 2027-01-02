import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { parsePromptSenderHeaders } from "@cairn/contract";
import type { ConnectorActionReplyFrame, TranscriptItem } from "@cairn/contract/fleet";
import { ActionExecutor } from "../src/actions/executor.ts";
import { CAIRN_CODEX_SESSION_LINE } from "../src/codex-thread.ts";
import {
  ClaudeTranscriptReader,
  claudeTranscriptReaderFromConfig,
  resolveClaudeHome,
} from "../src/transcript/claude/mapping.ts";
import { itemIdFor } from "../src/transcript/indexed-paging.ts";
import type { ClaudeFileSystem } from "../src/transcript/claude/file-reader.ts";
import { transcriptMask } from "../src/transcript/mask.ts";
import { TranscriptReadRefusal, TranscriptReaderRegistry } from "../src/transcript/registry.ts";

const SESSION_ID = "00000000-0000-4000-8000-00000000abcd";
const OTHER_SESSION_ID = "00000000-0000-4000-8000-00000000ef01";
const FIXTURES = join(import.meta.dirname, "fixtures", "transcript", "claude");
const DEFAULT_INLINE_CLIP_BYTES = 32_768;
const DEFAULT_REPLY_FRAME_BYTES = 131_072;

type JsonRecord = Record<string, unknown>;

type Session = Readonly<{
  claudeHome: string;
  sessionPath: string;
  toolResults: string;
  diagnostics: string[];
  reader: ClaudeTranscriptReader;
  write: (records: readonly JsonRecord[]) => Promise<void>;
  append: (records: readonly JsonRecord[]) => Promise<void>;
}>;

type SessionOptions = Readonly<{
  inlineClipBytes?: number;
  maxSessions?: number;
  idleMilliseconds?: number;
  now?: () => number;
  fileSystem?: ClaudeFileSystem;
  recordPageLimit?: number;
  tailTargetItems?: number;
  tailMaxRecords?: number;
  tailMaxBytes?: number;
  replyFrameBytes?: number;
  /** No start: the session's process is not known. */
  unknownStart?: true;
  processStart?: () => number | undefined;
}>;

async function withSession(options: SessionOptions, run: (session: Session) => Promise<void>): Promise<void> {
  // The macOS temp directory sits behind a symlink; a real home keeps the confinement check the only guard.
  const claudeHome = await realpath(await mkdtemp(join(tmpdir(), "cairn-claude-mapping-")));
  const projectDirectory = join(claudeHome, "projects", "test-project");
  const sessionPath = join(projectDirectory, `${SESSION_ID}.jsonl`);
  const toolResults = join(projectDirectory, SESSION_ID, "tool-results");
  await mkdir(toolResults, { recursive: true });
  const diagnostics: string[] = [];
  const reader = new ClaudeTranscriptReader({
    openMask: transcriptMask([]),
    claudeHome,
    inlineClipBytes: options.inlineClipBytes ?? DEFAULT_INLINE_CLIP_BYTES,
    onDiagnostic: (line) => diagnostics.push(line),
    ...(options.unknownStart === true ? {} : { processStartedAt: () => Promise.resolve(options.processStart === undefined ? 0 : options.processStart()) }),
    ...(options.maxSessions === undefined ? {} : { maxSessions: options.maxSessions }),
    ...(options.idleMilliseconds === undefined ? {} : { idleMilliseconds: options.idleMilliseconds }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    ...(options.recordPageLimit === undefined ? {} : { recordPageLimit: options.recordPageLimit }),
    ...(options.tailTargetItems === undefined ? {} : { tailTargetItems: options.tailTargetItems }),
    ...(options.tailMaxRecords === undefined ? {} : { tailMaxRecords: options.tailMaxRecords }),
    ...(options.tailMaxBytes === undefined ? {} : { tailMaxBytes: options.tailMaxBytes }),
    ...(options.replyFrameBytes === undefined ? {} : { replyFrameBytes: options.replyFrameBytes }),
  });
  // The path is spliced into JSON text, so a Windows path needs its backslashes escaped.
  const jsonToolResults = JSON.stringify(toolResults).slice(1, -1);
  const serialize = (records: readonly JsonRecord[]): string =>
    records.map((record) => `${JSON.stringify(record).replaceAll("${TOOL_RESULTS}", jsonToolResults)}\n`).join("");
  try {
    await run({
      claudeHome,
      sessionPath,
      toolResults,
      diagnostics,
      reader,
      write: async (records) => await writeFile(sessionPath, serialize(records)),
      append: async (records) => await appendFile(sessionPath, serialize(records)),
    });
  } finally {
    await rm(claudeHome, { recursive: true, force: true });
  }
}

async function fixture(name: string): Promise<JsonRecord[]> {
  const text = await readFile(join(FIXTURES, name), "utf8");
  return text.split("\n").filter((line) => line.length > 0).map((line) => {
    const record = JSON.parse(line) as JsonRecord;
    return JSON.parse(JSON.stringify(record).replaceAll("${CAIRN_SESSION_LINE}", CAIRN_CODEX_SESSION_LINE)) as JsonRecord;
  });
}

let relinkCounter = 0;

/** Gives each record a fresh uuid and chains it to the one before, so single-record fixtures compose. */
function chain(records: readonly JsonRecord[], parentUuid: string | null = null): JsonRecord[] {
  let parent = parentUuid;
  return records.map((record) => {
    relinkCounter += 1;
    const uuid = `10000000-0000-4000-8000-${String(relinkCounter).padStart(12, "0")}`;
    const linked = { ...record, uuid, parentUuid: parent };
    parent = uuid;
    return linked;
  });
}

async function prompt(text: string): Promise<JsonRecord> {
  const [record] = await fixture("cairn-session-line.jsonl");
  return { ...record, message: { ...(record?.message as JsonRecord), content: text } };
}

async function reply(text: string, messageId = `msg_reply_${text.length}_${relinkCounter}`): Promise<JsonRecord> {
  const [record] = await fixture("assistant-text.jsonl");
  const message = record?.message as JsonRecord;
  return { ...record, message: { ...message, id: messageId, content: [{ type: "text", text }] } };
}

const signal = new AbortController().signal;

/** Every item, oldest first, by walking backwards from the newest the way the chat pages history. */
async function readAll(reader: ClaudeTranscriptReader, limit = 200): Promise<TranscriptItem[]> {
  const items: TranscriptItem[] = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 10_000; pageNumber += 1) {
    const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit, signal, ...(cursor === undefined ? {} : { cursor }) });
    items.push(...page.entries.map((entry) => entry.item));
    cursor = page.cursor;
    if (page.reachedEnd) {
      return items.reverse();
    }
  }
  throw new Error("the walk never reached the end");
}

function summary(items: readonly TranscriptItem[]): string[] {
  return items.map((item) => {
    if (item.kind === "divider") {
      return `divider:${item.reason}`;
    }
    const abandoned = item.abandoned ? " (abandoned)" : "";
    return item.kind === "tool" ? `tool:${item.toolName}${abandoned}` : `${item.kind}:${item.text}${abandoned}`;
  });
}

const SUPPRESSED: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["meta.jsonl", ["meta"]],
  ["attachment.jsonl", ["attachment:edited_text_file"]],
  ["hook-output.jsonl", ["attachment:hook_success", "attachment:hook_additional_context", "system:stop_hook_summary"]],
  ["compact-summary.jsonl", ["compact-summary"]],
  ["slash-command.jsonl", ["tag:command-name"]],
  ["local-command-stdout.jsonl", ["tag:local-command-stdout"]],
  ["interrupt.jsonl", ["interrupt"]],
  ["sidechain.jsonl", ["sidechain"]],
  ["task-notification.jsonl", ["tag:task-notification"]],
  ["bash-input.jsonl", ["tag:bash-input"]],
  ["bash-stdout.jsonl", ["tag:bash-stdout"]],
  ["bash-stderr.jsonl", ["tag:bash-stderr"]],
  ["queued-command-task-notification.jsonl", ["attachment:queued_command"]],
];

for (const [name, kinds] of SUPPRESSED) {
  void test(`suppressed: the real ${name.replace(".jsonl", "")} record produces no item and is counted by kind`, async () => {
    await withSession({}, async (session) => {
      const suppressed = await fixture(join("suppressed", name));
      await session.write(chain([await prompt("before"), ...suppressed, await reply("after")]));
      assert.deepEqual(summary(await readAll(session.reader)), ["you:before", "agent:after"]);
      const dropped = session.reader.droppedKinds(SESSION_ID);
      for (const kind of kinds) {
        assert.ok((dropped?.get(kind) ?? 0) >= 1, `${kind} is counted`);
      }
      assert.match(session.diagnostics.join("\n"), new RegExp(`${kinds[0]}=`));
    });
  });
}

void test("the Cairn agent session line produces no item, and the operator's first prompt is the first item", async () => {
  await withSession({}, async (session) => {
    const [line] = await fixture("cairn-session-line.jsonl");
    assert.equal((line?.message as JsonRecord).content, CAIRN_CODEX_SESSION_LINE);
    await session.write(chain([line as JsonRecord, await prompt("first real prompt"), await reply("answer")]));
    assert.deepEqual(summary(await readAll(session.reader)), ["you:first real prompt", "agent:answer"]);
    assert.equal(session.reader.droppedKinds(SESSION_ID)?.get("cairn-session-line"), 1);
  });
});

void test("a queued prompt the operator typed renders as you, and a later user record with the same text is a second send", async () => {
  await withSession({}, async (session) => {
    const [queued] = await fixture("queued-prompt.jsonl");
    const attachment = queued?.attachment as JsonRecord;
    const typed = { ...queued, attachment: { ...attachment, prompt: "keep going" } };
    await session.write(chain([await prompt("start"), await reply("working"), typed, await reply("done"), await prompt("keep going")]));
    assert.deepEqual(summary(await readAll(session.reader)), [
      "you:start",
      "agent:working",
      "you:keep going",
      "agent:done",
      "you:keep going",
    ]);
  });
});

void test("a queued prompt is never a fork child: two queued prompts under one parent place no rewind divider", async () => {
  await withSession({}, async (session) => {
    const [queued] = await fixture("queued-prompt.jsonl");
    const attachment = queued?.attachment as JsonRecord;
    const [start, working] = chain([await prompt("start"), await reply("working")]);
    const parentUuid = (working as JsonRecord).uuid as string;
    const first = { ...queued, uuid: "20000000-0000-4000-8000-000000000001", parentUuid, attachment: { ...attachment, prompt: "one" } };
    const second = { ...queued, uuid: "20000000-0000-4000-8000-000000000002", parentUuid, attachment: { ...attachment, prompt: "two" } };
    await session.write([start as JsonRecord, working as JsonRecord, first, second]);
    assert.deepEqual(summary(await readAll(session.reader)), ["you:start", "agent:working", "you:one", "you:two"]);
  });
});

void test("a captured queued pasted prompt renders without its wrapper before clipping", async () => {
  const captured = await fixture("queued-pasted-prompt.jsonl");
  for (const inlineClipBytes of [32_768, 12]) {
    await withSession({ inlineClipBytes }, async (session) => {
      await session.write(captured);
      const items = await readAll(session.reader, 1);
      assert.equal(items.length, 1);
      const item = items[0];
      assert.ok(item?.kind === "you");
      const expected = "\nPlease continue with the queued message.\n";
      assert.equal(item.text, expected.slice(0, inlineClipBytes));
      assert.deepEqual(item.clip, inlineClipBytes === 12
        ? { clipped: true, shownBytes: 12, totalBytes: Buffer.byteLength(expected) }
        : { clipped: false });
    });
  }
});

void test("a captured pasted prompt after blank lines still names its Cairn sender", async () => {
  await withSession({}, async (session) => {
    await session.write(await fixture("pasted-prompt-after-blank-lines.jsonl"));
    const [item] = await readAll(session.reader, 1);
    assert.ok(item?.kind === "you");
    const leading = parsePromptSenderHeaders(item.text)?.leading;
    assert.deepEqual([leading?.deliveryId, leading?.imagePrefix, item.text.slice(leading?.end).trimEnd()], ["0123456789abcdef", "", "redacted text"]);
  });
});

void test("pasted user prompts keep surrounding text and leave incomplete wrappers intact", async () => {
  const cases = [
    ["before <pasted_content id=\"1\">first</pasted_content id=\"1\"> after", "before first after"],
    ["<pasted_content id=\"1\">first</pasted_content>\n<pasted_content id=\"2\">second</pasted_content>", "first\nsecond"],
    ["<pasted_content id=\"1\">", "<pasted_content id=\"1\">"],
    ["<pasted_content id=\"1\">text</pasted_content id=\"2\">", "<pasted_content id=\"1\">text</pasted_content id=\"2\">"],
    ["<pasted_content id=\"1\"> </pasted_content id=\"1\">", undefined],
  ] as const;
  for (const [text, expected] of cases) {
    await withSession({}, async (session) => {
      await session.write(chain([await prompt(text)]));
      assert.deepEqual(summary(await readAll(session.reader)), expected === undefined ? [] : [`you:${expected}`]);
    });
  }
});

void test("assistant text split across records with one message id renders as one reply whose revision rises with each block", async () => {
  await withSession({}, async (session) => {
    const [start, firstPart] = chain([await prompt("question"), await reply("first part", "msg_split")]);
    await session.write([start as JsonRecord, firstPart as JsonRecord]);
    const before = await readAll(session.reader);
    assert.deepEqual(summary(before), ["you:question", "agent:first part"]);
    const firstPage = await session.reader.read({ sessionId: SESSION_ID, direction: "before", limit: 1, signal });
    const followCursor = firstPage.entries[0]?.resumeCursor;
    assert.ok(followCursor !== undefined);

    await session.append(chain([await reply("second part", "msg_split")], (firstPart as JsonRecord).uuid as string));
    const followed = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 50, signal, cursor: followCursor });
    const merged = followed.entries.map((entry) => entry.item).find((item) => item.kind === "agent");
    assert.equal(merged?.kind === "agent" ? merged.text : undefined, "first part\n\nsecond part");
    assert.equal(merged?.revision, 1);
    assert.equal(merged?.itemId, before[1]?.itemId);
    assert.deepEqual(summary(await readAll(session.reader)), ["you:question", "agent:first part\n\nsecond part"]);
  });
});

void test("a tool_use renders with its matching tool_result's output, clipped inline with the stored output's whole size", async () => {
  await withSession({ inlineClipBytes: 16_384 }, async (session) => {
    const turn = await fixture("turn-with-stored-output.jsonl");
    const stored = "0123456789\n".repeat(10_000);
    for (const storedIndex of [1, 2, 3, 4]) {
      await writeFile(join(session.toolResults, `stored-output-${storedIndex}.txt`), stored);
    }
    await session.write(turn);
    const tools = (await readAll(session.reader)).filter((item) => item.kind === "tool");
    const toolUses = turn.flatMap((record) => {
      const content = (record.message as JsonRecord | undefined)?.content;
      return Array.isArray(content) ? (content as JsonRecord[]).filter((block) => block.type === "tool_use") : [];
    });
    assert.equal(tools.length, toolUses.length);
    for (const tool of tools) {
      assert.ok(tool.kind === "tool" && tool.text !== null, "every call in the turn has its result");
      assert.equal(tool.revision, 1);
    }
    const clipped = tools.filter((tool) => tool.kind === "tool" && tool.clip.clipped);
    assert.equal(clipped.length, 1, "the one stored output is read and clipped");
    const [storedTool] = clipped;
    assert.ok(storedTool?.kind === "tool" && storedTool.clip.clipped);
    assert.equal(storedTool.clip.totalBytes, Buffer.byteLength(stored));
    assert.equal(storedTool.clip.shownBytes, 16_384);
    assert.equal(storedTool.text, stored.slice(0, 16_384));
  });
});

void test("an inline tool_result longer than the clip is clipped with its whole size stated", async () => {
  await withSession({ inlineClipBytes: 16_384 }, async (session) => {
    const turn = await fixture("turn-with-stored-output.jsonl");
    const long = "é".repeat(20_000);
    const edited = turn.map((record) => {
      const content = (record.message as JsonRecord | undefined)?.content;
      if (!Array.isArray(content) || !content.some((block: JsonRecord) => block.type === "tool_result") || record.toolUseResult !== undefined && JSON.stringify(record.toolUseResult).includes("persistedOutputPath")) {
        return record;
      }
      return { ...record, message: { ...(record.message as JsonRecord), content: content.map((block: JsonRecord) => ({ ...block, content: long })) } };
    });
    await session.write(edited);
    const clipped = (await readAll(session.reader)).filter((item) => item.kind === "tool" && item.clip.clipped);
    assert.ok(clipped.length > 0);
    for (const tool of clipped) {
      assert.ok(tool.kind === "tool" && tool.clip.clipped);
      assert.equal(tool.clip.totalBytes, Buffer.byteLength(long));
      assert.equal(tool.clip.shownBytes, 16_384);
      assert.equal(tool.text, "é".repeat(8_192));
    }
  });
});

void test("a call whose tool_result is an error is marked as failed, and no other call is", async () => {
  await withSession({}, async (session) => {
    const { calls, results } = await toolCallTurn(3);
    const marked = results.map((record, call) => {
      const { content: [block] } = record.message as { content: [JsonRecord] };
      return { ...record, message: { role: "user", content: [call === 2 ? block : { ...block, is_error: call === 1 }] } };
    });
    await session.write(chain([await prompt("run three"), ...calls, ...marked]));
    assert.deepEqual((await readAll(session.reader)).flatMap((item) => item.kind === "tool" ? [[item.text, item.failed]] : []),
      [["result 0", undefined], ["result 1", true], ["result 2", undefined]]);
  });
});

async function storedPathSession(storedPath: (session: Session) => Promise<string>): Promise<Readonly<{ text: string | null; diagnostics: string[] }>> {
  let result: Readonly<{ text: string | null; diagnostics: string[] }> | undefined;
  await withSession({}, async (session) => {
    const turn = await fixture("turn-with-stored-output.jsonl");
    const path = await storedPath(session);
    const edited = turn.map((record) => {
      const toolUseResult = record.toolUseResult as JsonRecord | undefined;
      return toolUseResult?.persistedOutputPath === undefined ? record : { ...record, toolUseResult: { ...toolUseResult, persistedOutputPath: path } };
    });
    await session.write(edited);
    const storedTool = (await readAll(session.reader)).find((item) => item.kind === "tool" && item.text?.startsWith("Output unavailable") === true)
      ?? (await readAll(session.reader)).find((item) => item.kind === "tool" && item.text === "secret outside");
    result = { text: storedTool?.kind === "tool" ? storedTool.text : null, diagnostics: session.diagnostics };
  });
  assert.ok(result !== undefined);
  return result;
}

const OUTSIDE_ROW = "Output unavailable: the stored output lies outside this session's tool-results directory.";

void test("a tool_result path that resolves outside through a symlink is refused, and the row says the output is unavailable", { skip: fileSymlinkSkip }, async () => {
  const result = await storedPathSession(async (session) => {
    const outside = join(session.claudeHome, "outside.txt");
    await writeFile(outside, "secret outside");
    const link = join(session.toolResults, "linked.txt");
    await symlink(outside, link);
    return link;
  });
  assert.equal(result.text, OUTSIDE_ROW);
  assert.match(result.diagnostics.join("\n"), new RegExp(`claude transcript ${SESSION_ID}: refused a stored tool output \\(outside`));
  assert.doesNotMatch(result.diagnostics.join("\n"), /outside\.txt|linked\.txt/u, "the diagnostic never names the path");
});

void test("a tool_result path that climbs out with dot-dot is refused, and the row says the output is unavailable", async () => {
  const result = await storedPathSession(async (session) => {
    await writeFile(join(session.claudeHome, "outside.txt"), "secret outside");
    // Built as text: join would normalize the dot-dot segments away before the reader saw them.
    return `${session.toolResults}/../../../../outside.txt`;
  });
  assert.equal(result.text, OUTSIDE_ROW);
});

void test("a stored output under the session's subagents directory or another session's tool-results is refused", async () => {
  for (const place of ["subagents", "other-session"] as const) {
    const result = await storedPathSession(async (session) => {
      const directory = place === "subagents"
        ? join(session.toolResults, "..", "subagents", "tool-results")
        : join(session.claudeHome, "projects", "test-project", OTHER_SESSION_ID, "tool-results");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "stored.txt"), "secret outside");
      return join(directory, "stored.txt");
    });
    assert.equal(result.text, OUTSIDE_ROW, place);
  }
});

void test("a session that moved to another project stores its outputs under that project, and those are read", async () => {
  await withSession({}, async (session) => {
    const moved = join(session.claudeHome, "projects", "moved-project", SESSION_ID, "tool-results");
    await mkdir(moved, { recursive: true });
    await writeFile(join(moved, "stored.txt"), "moved output");
    const turn = await fixture("turn-with-stored-output.jsonl");
    await session.write(turn.map((record) => {
      const toolUseResult = record.toolUseResult as JsonRecord | undefined;
      return toolUseResult?.persistedOutputPath === undefined ? record : { ...record, toolUseResult: { ...toolUseResult, persistedOutputPath: join(moved, "stored.txt") } };
    }));
    const tools = await readAll(session.reader);
    assert.ok(tools.some((item) => item.kind === "tool" && item.text === "moved output"));
  });
});

void test("a rewound session places the divider before the later user-text child and marks the abandoned messages", async () => {
  await withSession({}, async (session) => {
    const records = await fixture("rewind.jsonl");
    await session.write(records);
    assert.deepEqual(summary(await readAll(session.reader)), [
      "you:redacted text (abandoned)",
      "divider:rewind",
      "you:redacted text",
    ]);
  });
});

void test("a rewind written after the abandoned branch was read re-sends that branch with its mark and a higher revision", async () => {
  await withSession({}, async (session) => {
    const [parent, earlier, reply1] = chain([await prompt("start"), await prompt("first try"), await reply("first answer")]);
    await session.write([parent, earlier, reply1] as JsonRecord[]);
    const firstRead = await readAll(session.reader);
    const firstPage = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 200, signal });
    const later = { ...(await prompt("second try")), uuid: "30000000-0000-4000-8000-000000000001", parentUuid: (parent as JsonRecord).uuid };
    await session.append([later]);
    const followed = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 200, signal, cursor: firstPage.cursor });
    assert.deepEqual(summary(followed.entries.map((entry) => entry.item)), [
      "you:first try (abandoned)",
      "agent:first answer (abandoned)",
      "divider:rewind",
      "you:second try",
    ], "the repeats end with the anchor, the answer the first page ended on, and only new items follow it");
    assertFollowPage(followed.entries.map((entry) => entry.item), {
      anchorId: firstPage.entries.at(-1)?.item.itemId,
      order: await sessionOrder(session.reader),
    });
    for (const item of followed.entries.map((entry) => entry.item).filter((entry) => entry.kind !== "divider" && entry.abandoned)) {
      const earlierRead = firstRead.find((entry) => entry.itemId === item.itemId);
      assert.ok(earlierRead !== undefined && item.revision > earlierRead.revision, "the mark raises the revision");
    }
  });
});

void test("a compaction shows as a divider and its summary does not render", async () => {
  await withSession({}, async (session) => {
    await session.write([...await fixture("compaction.jsonl"), ...chain([await prompt("after compaction")])]);
    assert.deepEqual(summary(await readAll(session.reader)), ["divider:compaction", "you:after compaction"]);
    assert.equal(session.reader.droppedKinds(SESSION_ID)?.get("compact-summary"), 1);
  });
});

void test("an unknown record kind is counted and not rendered", async () => {
  await withSession({}, async (session) => {
    const [record] = await fixture("suppressed/attachment.jsonl");
    await session.write(chain([await prompt("before"), { ...record, type: "future-kind" }, await reply("after")]));
    assert.deepEqual(summary(await readAll(session.reader)), ["you:before", "agent:after"]);
    assert.equal(session.reader.droppedKinds(SESSION_ID)?.get("unknown:future-kind"), 1);
    assert.match(session.diagnostics.join("\n"), /unknown:future-kind=1/u);
  });
});

void test("a tool row gains its result in place when a follow read comes after the result is written", async () => {
  await withSession({}, async (session) => {
    const turn = await fixture("turn-with-stored-output.jsonl");
    const resultIndex = turn.findIndex((record) => Array.isArray((record.message as JsonRecord | undefined)?.content)
      && ((record.message as JsonRecord).content as JsonRecord[]).some((block) => block.type === "tool_result"));
    await session.write(turn.slice(0, resultIndex));
    const page = await session.reader.read({ sessionId: SESSION_ID, direction: "before", limit: 1, signal });
    const pending = page.entries[0]?.item;
    assert.ok(pending?.kind === "tool" && pending.text === null && pending.revision === 0);

    await session.append(turn.slice(resultIndex, resultIndex + 1));
    const resumeCursor = page.entries[0]?.resumeCursor;
    assert.ok(resumeCursor !== undefined);
    const followed = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 50, signal, cursor: resumeCursor });
    const completed = followed.entries.map((entry) => entry.item).find((item) => item.itemId === pending.itemId);
    assert.ok(completed?.kind === "tool" && completed.text !== null);
    assert.equal(completed.revision, 1);
  });
});

void test("the largest real item fits the reply frame at the default limits, served through the executor", async () => {
  await withSession({}, async (session) => {
    const turn = await fixture("turn-with-stored-output.jsonl");
    // Control characters grow six-fold under JSON escaping, so the clip's worth of them is the worst-case text.
    await writeFile(join(session.toolResults, "stored-output-2.txt"), "\u0001".repeat(200_000));
    await writeFile(join(session.toolResults, "stored-output-1.txt"), "\u0001".repeat(200_000));
    await session.write(turn);
    const executor = new ActionExecutor({
      nodeId: "node-a",
      client: { request: () => Promise.reject(new Error("a transcript read never asks the daemon")) },
      maxBudgetMilliseconds: 5_000,
      maxOutstandingActions: 4,
      isCurrentLink: () => true,
      transcripts: {
        registry: new TranscriptReaderRegistry({ claude: session.reader }),
        inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES,
        replyFrameBytes: DEFAULT_REPLY_FRAME_BYTES,
      },
      controlBufferedBytes: () => 0,
    });
    const frames: string[] = [];
    let cursor: string | undefined;
    const seen: TranscriptItem[] = [];
    for (let pageNumber = 0; pageNumber < 200; pageNumber += 1) {
      const settled = new Promise<void>((resolve) => {
        executor.receive({
          type: "connector.action.request",
          requestId: `page-${pageNumber}`,
          nodeId: "node-a",
          budgetMs: 5_000,
          fence: 1,
          daemonGeneration: 1,
          action: "transcript.read",
          payload: { sessionId: SESSION_ID, vendor: "claude", direction: "before", limit: 200, ...(cursor === undefined ? {} : { cursor }) },
        }, { send: (text) => { frames.push(text); resolve(); } });
      });
      await settled;
      const reply = JSON.parse(frames.at(-1) ?? "{}") as ConnectorActionReplyFrame;
      assert.equal(reply.outcome, "ok");
      assert.ok(Buffer.byteLength(frames.at(-1) ?? "", "utf8") <= DEFAULT_REPLY_FRAME_BYTES);
      if (reply.outcome !== "ok" || reply.action !== "transcript.read") {
        return;
      }
      seen.push(...reply.result.items);
      cursor = reply.result.cursor;
      if (reply.result.reachedEnd) {
        break;
      }
    }
    executor.stop();
    const stored = seen.find((item) => item.kind === "tool" && item.clip.clipped && item.clip.totalBytes === 200_000);
    assert.ok(stored !== undefined, "the largest item was served");
  });
});

void test("a session with no file yet reads as empty, and its empty cursor follows the file once it appears", async () => {
  await withSession({}, async (session) => {
    const empty = await session.reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal });
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.reachedEnd, true);
    await session.write(chain([await prompt("hello")]));
    const followed = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, signal, cursor: empty.cursor });
    assert.deepEqual(summary(followed.entries.map((entry) => entry.item)), ["you:hello"]);
  });
});

void test("a replaced session file or a cursor the reader did not mint is refused as cursor-stale", async () => {
  await withSession({}, async (session) => {
    await session.write(chain([await prompt("one"), await reply("two")]));
    const page = await session.reader.read({ sessionId: SESSION_ID, direction: "before", limit: 1, signal });
    await assert.rejects(
      session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, signal, cursor: "c1.not.a.cursor" }),
      (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "cursor-stale",
    );
    const replacement = `${session.sessionPath}.new`;
    await writeFile(replacement, (await readFile(session.sessionPath, "utf8")));
    await rename(replacement, session.sessionPath);
    assert.notEqual((await stat(session.sessionPath)).ino, undefined);
    await assert.rejects(
      session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, signal, cursor: page.cursor }),
      (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "cursor-stale",
    );
  });
});

void test("the reader from config reads sessions under the user's .claude directory when no home is configured", async () => {
  const homeDirectory = await realpath(await mkdtemp(join(tmpdir(), "cairn-claude-default-home-")));
  try {
    const projectDirectory = join(homeDirectory, ".claude", "projects", "test-project");
    await mkdir(projectDirectory, { recursive: true });
    await writeFile(join(projectDirectory, `${SESSION_ID}.jsonl`), `${JSON.stringify(chain([await prompt("from the default home")])[0])}\n`);
    const reader = claudeTranscriptReaderFromConfig({ inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES }, homeDirectory, () => undefined, transcriptMask([]), {});
    assert.deepEqual(summary(await readAll(reader)), ["you:from the default home"]);
  } finally {
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

void test("a read with no cursor returns the newest items in either direction", async () => {
  await withSession({}, async (session) => {
    await session.write(chain([await prompt("one"), await reply("two"), await prompt("three"), await reply("four")]));
    const after = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 2, signal });
    assert.deepEqual(summary(after.entries.map((entry) => entry.item)), ["you:three", "agent:four"]);
    assert.equal(after.reachedEnd, true);
    const before = await session.reader.read({ sessionId: SESSION_ID, direction: "before", limit: 2, signal });
    assert.deepEqual(summary(before.entries.map((entry) => entry.item)), ["agent:four", "you:three"]);
    assert.equal(before.reachedEnd, false);
  });
});

void test("an after read from a page's cursor returns only items new or changed since that page", async () => {
  await withSession({}, async (session) => {
    const records = chain([await prompt("one"), await reply("two")]);
    await session.write(records);
    const newest = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 50, signal });
    const unchanged = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 50, signal, cursor: newest.cursor });
    assert.deepEqual(unchanged.entries, [], "nothing new, nothing repeated");
    assert.equal(unchanged.reachedEnd, true);
    await session.append(chain([await prompt("three")], (records[1] as JsonRecord).uuid as string));
    const grown = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 50, signal, cursor: unchanged.cursor });
    assert.deepEqual(summary(grown.entries.map((entry) => entry.item)), ["you:three"]);
  });
});

type FollowCheck = Readonly<{ anchorId: string | undefined; order: ReadonlyMap<string, number> }>;

/**
 * Rule 3 of transcript.read, judged by session order rather than by what a chat happens to hold: any
 * item at or before the anchor is a repeat, repeats come first and end with the anchor, and every item
 * after it is new, in session order.
 */
function assertFollowPage(items: readonly TranscriptItem[], check: FollowCheck): void {
  const anchorOrder = check.anchorId === undefined ? -1 : check.order.get(check.anchorId) ?? -1;
  const orders = items.map((item) => check.order.get(item.itemId) ?? Number.NaN);
  assert.ok(orders.every((order) => !Number.isNaN(order)), "every item is in the session");
  if (!orders.some((order) => order <= anchorOrder)) {
    return;
  }
  const anchorPosition = items.findIndex((item) => item.itemId === check.anchorId);
  assert.ok(anchorPosition >= 0, "a page that repeats anything carries the anchor");
  assert.ok(orders.slice(0, anchorPosition).every((order) => order < anchorOrder), "nothing new sits before the anchor");
  const after = orders.slice(anchorPosition + 1);
  assert.ok(after.every((order, position) => order > anchorOrder && (position === 0 || order > (after[position - 1] as number))), "every item after the anchor is new, in session order");
}

async function sessionOrder(reader: ClaudeTranscriptReader): Promise<ReadonlyMap<string, number>> {
  return new Map((await readAll(reader)).map((item, position) => [item.itemId, position]));
}

async function toolCallTurn(count: number): Promise<Readonly<{ calls: JsonRecord[]; results: JsonRecord[] }>> {
  const turn = await fixture("turn-with-stored-output.jsonl");
  const toolUse = turn.find((record) => JSON.stringify(record.message ?? {}).includes("\"tool_use\"")) as JsonRecord;
  const toolResult = turn.find((record) => JSON.stringify(record.message ?? {}).includes("\"tool_result\"")) as JsonRecord;
  const calls = Array.from({ length: count }, (_unused, call) => ({
    ...toolUse,
    message: { ...(toolUse.message as JsonRecord), id: "msg_parallel", content: [{ type: "tool_use", id: `toolu_parallel_${call}`, name: "Bash", input: { command: `step ${call}` } }] },
  }));
  const results = Array.from({ length: count }, (_unused, call) => ({
    ...toolResult,
    toolUseResult: { stdout: "redacted text" },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_parallel_${call}`, content: `result ${call}` }] },
  }));
  return { calls, results };
}

void test("a follow page after an older call gains its result repeats that call before the anchor, with nothing new ahead of it", async () => {
  await withSession({}, async (session) => {
    const { calls, results } = await toolCallTurn(3);
    const shown = chain([await prompt("run three"), ...calls]);
    await session.write(shown);
    const newest = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, signal });
    const held = new Set(newest.entries.map((entry) => entry.item.itemId));
    const anchorId = newest.entries.at(-1)?.item.itemId;

    const lastUuid = (shown.at(-1) as JsonRecord).uuid as string;
    await session.append(chain([results[0] as JsonRecord, await reply("first result is in")], lastUuid));
    const followed = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, signal, cursor: newest.cursor });
    const items = followed.entries.map((entry) => entry.item);
    assert.ok(items.slice(0, 2).every((item) => held.has(item.itemId)));
    assertFollowPage(items, { anchorId, order: await sessionOrder(session.reader) });
    assert.deepEqual(summary(items), ["tool:Bash", "tool:Bash", "agent:first result is in"], "the call, the anchor, then the new reply");
    assert.equal(items[0]?.kind === "tool" ? items[0].text : undefined, "result 0");
    assert.equal(items[0]?.revision, 1);
    assert.equal(items[1]?.itemId, anchorId);
  });
});

void test("follow pages keep the anchor inside the default reply frame when large results are repeated", async () => {
  await withSession({}, async (session) => {
    const { calls, results } = await toolCallTurn(4);
    const shown = chain([await prompt("run four"), ...calls]);
    await session.write(shown);
    const executor = new ActionExecutor({
      nodeId: "node-a",
      client: { request: () => Promise.reject(new Error("a transcript read never asks the daemon")) },
      maxBudgetMilliseconds: 5_000,
      maxOutstandingActions: 4,
      isCurrentLink: () => true,
      transcripts: {
        registry: new TranscriptReaderRegistry({ claude: session.reader }),
        inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES,
        replyFrameBytes: DEFAULT_REPLY_FRAME_BYTES,
      },
      controlBufferedBytes: () => 0,
    });
    let requestNumber = 0;
    const page = async (cursor?: string): Promise<Readonly<{ items: readonly TranscriptItem[]; cursor: string; reachedEnd: boolean; bytes: number }>> => {
      requestNumber += 1;
      const text = await new Promise<string>((resolve) => {
        executor.receive({
          type: "connector.action.request",
          requestId: `follow-${requestNumber}`,
          nodeId: "node-a",
          budgetMs: 5_000,
          fence: 1,
          daemonGeneration: 1,
          action: "transcript.read",
          payload: { sessionId: SESSION_ID, vendor: "claude", direction: "after", limit: 200, ...(cursor === undefined ? {} : { cursor }) },
        }, { send: resolve });
      });
      const reply = JSON.parse(text) as ConnectorActionReplyFrame;
      assert.ok(reply.outcome === "ok" && reply.action === "transcript.read");
      return { ...reply.result, bytes: Buffer.byteLength(text, "utf8") };
    };
    const newest = await page();
    const held = new Set(newest.items.map((item) => item.itemId));
    let anchorId = newest.items.at(-1)?.itemId;
    const large = results.map((result, call) => ({ ...result, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_parallel_${call}`, content: `${call}`.repeat(DEFAULT_INLINE_CLIP_BYTES) }] } }));
    await session.append(chain(large, (shown.at(-1) as JsonRecord).uuid as string));

    let cursor = newest.cursor;
    let pagesWithRepeats = 0;
    const pages: Array<Readonly<{ items: readonly TranscriptItem[]; anchorId: string | undefined }>> = [];
    for (let follow = 0; follow < 10; follow += 1) {
      const followed = await page(cursor);
      assert.ok(followed.bytes <= DEFAULT_REPLY_FRAME_BYTES, "the reply fits the frame");
      pagesWithRepeats += followed.items.some((item) => held.has(item.itemId)) ? 1 : 0;
      pages.push({ items: followed.items, anchorId });
      for (const item of followed.items) {
        held.add(item.itemId);
      }
      anchorId = followed.items.at(-1)?.itemId ?? anchorId;
      cursor = followed.cursor;
      if (followed.reachedEnd) {
        break;
      }
    }
    executor.stop();
    const order = await sessionOrder(session.reader);
    for (const followPage of pages) {
      assertFollowPage(followPage.items, { anchorId: followPage.anchorId, order });
    }
    assert.ok(pagesWithRepeats >= 2, "the four large results did not fit one frame, so they came over several pages");
    const tools = (await readAll(session.reader)).filter((item) => item.kind === "tool");
    assert.ok(tools.every((tool) => tool.kind === "tool" && tool.text?.length === DEFAULT_INLINE_CLIP_BYTES), "no repeat was shrunk to squeeze in");
  });
});

void test("a note the agent writes between tool calls, stored as updates-display thinking, shows as the agent's text", async () => {
  await withSession({}, async (session) => {
    const turn = await fixture("narration-between-tool-calls.jsonl");
    await session.write(chain([await prompt("delete the paused branch"), ...turn]));
    assert.deepEqual(summary(await readAll(session.reader)), [
      "you:delete the paused branch",
      "agent:Both answers were partly right. Now checking whether the paused branch still exists.",
      "tool:Bash",
      "agent:That branch is already gone.",
    ]);
    assert.equal(session.reader.droppedKinds(SESSION_ID)?.get("assistant-block:thinking"), 2, "the empty thinking blocks stay dropped");
  });
});

void test("thinking text without the updates display stays dropped", async () => {
  await withSession({}, async (session) => {
    const turn = (await fixture("narration-between-tool-calls.jsonl")).map((record) => ({ ...record, thinkingDisplay: undefined }));
    await session.write(chain([await prompt("delete the paused branch"), ...turn]));
    assert.deepEqual(summary(await readAll(session.reader)), ["you:delete the paused branch", "tool:Bash", "agent:That branch is already gone."]);
    assert.equal(session.reader.droppedKinds(SESSION_ID)?.get("assistant-block:thinking"), 3);
  });
});

void test("the Claude home is the config key, then an inherited CLAUDE_CONFIG_DIR, then the user's .claude directory", () => {
  const homeDirectory = join(tmpdir(), "someone");
  const inherited = join(tmpdir(), "claude-config-dir");
  const configured = join(tmpdir(), "configured-claude-home");
  assert.deepEqual(resolveClaudeHome(configured, { CLAUDE_CONFIG_DIR: inherited }, homeDirectory), { path: configured, source: "config" });
  assert.deepEqual(resolveClaudeHome(undefined, { CLAUDE_CONFIG_DIR: inherited }, homeDirectory), { path: inherited, source: "environment" });
  assert.deepEqual(resolveClaudeHome(undefined, { CLAUDE_CONFIG_DIR: "" }, homeDirectory), { path: join(homeDirectory, ".claude"), source: "default" });
  assert.deepEqual(resolveClaudeHome(undefined, {}, homeDirectory), { path: join(homeDirectory, ".claude"), source: "default" });
});

void test("on a machine that sets CLAUDE_CONFIG_DIR, the reader from config reads the sessions under it", async () => {
  const configDirectory = await realpath(await mkdtemp(join(tmpdir(), "cairn-claude-config-dir-")));
  const homeDirectory = await realpath(await mkdtemp(join(tmpdir(), "cairn-claude-empty-home-")));
  try {
    const projectDirectory = join(configDirectory, "projects", "test-project");
    await mkdir(projectDirectory, { recursive: true });
    await writeFile(join(projectDirectory, `${SESSION_ID}.jsonl`), `${JSON.stringify(chain([await prompt("from CLAUDE_CONFIG_DIR")])[0])}\n`);
    const reader = claudeTranscriptReaderFromConfig({ inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES }, homeDirectory, () => undefined, transcriptMask([]), { CLAUDE_CONFIG_DIR: configDirectory });
    assert.deepEqual(summary(await readAll(reader)), ["you:from CLAUDE_CONFIG_DIR"]);
  } finally {
    await rm(configDirectory, { recursive: true, force: true });
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

type ExecutorPage = Readonly<{ items: readonly TranscriptItem[]; cursor: string; reachedEnd: boolean; bytes: number }>;

type ExecutorReads = Readonly<{ page: (limit: number, cursor?: string) => Promise<ExecutorPage>; stop: () => void }>;

/** transcript.read "after" through the real executor, which measures its envelope with each request id. */
function executorReads(session: Session, limits: Readonly<{ inlineClipBytes: number; replyFrameBytes: number }>, requestIdFor: (requestNumber: number) => string): ExecutorReads {
  const executor = new ActionExecutor({
    nodeId: "node-a",
    client: { request: () => Promise.reject(new Error("a transcript read never asks the daemon")) },
    maxBudgetMilliseconds: 5_000,
    maxOutstandingActions: 4,
    isCurrentLink: () => true,
    transcripts: { registry: new TranscriptReaderRegistry({ claude: session.reader }), ...limits },
    controlBufferedBytes: () => 0,
  });
  let requestNumber = 0;
  const page = async (limit: number, cursor?: string): Promise<ExecutorPage> => {
    requestNumber += 1;
    const text = await new Promise<string>((resolve) => {
      executor.receive({
        type: "connector.action.request",
        requestId: requestIdFor(requestNumber),
        nodeId: "node-a",
        budgetMs: 5_000,
        fence: 1,
        daemonGeneration: 1,
        action: "transcript.read",
        payload: { sessionId: SESSION_ID, vendor: "claude", direction: "after", limit, ...(cursor === undefined ? {} : { cursor }) },
      }, { send: resolve });
    });
    const reply = JSON.parse(text) as ConnectorActionReplyFrame;
    assert.ok(reply.outcome === "ok" && reply.action === "transcript.read", text.slice(0, 200));
    return { ...reply.result, bytes: Buffer.byteLength(text, "utf8") };
  };
  return { page, stop: () => executor.stop() };
}

function sidecarRequestId(requestNumber: number): string {
  return `00000000-0000-4000-8000-${String(requestNumber).padStart(12, "0")}`;
}

async function followThroughExecutor(requestIdFor: (requestNumber: number) => string): Promise<void> {
  await withSession({}, async (session) => {
    const { calls, results } = await toolCallTurn(4);
    const shown = chain([await prompt("run four"), ...calls]);
    await session.write(shown);
    const executor = executorReads(session, { inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES, replyFrameBytes: DEFAULT_REPLY_FRAME_BYTES }, requestIdFor);
    const page = async (cursor?: string): Promise<ExecutorPage> => await executor.page(200, cursor);
    const newest = await page();
    let anchorId = newest.items.at(-1)?.itemId;
    // Control characters grow six-fold under JSON escaping, so these repeats are the heaviest text.
    const heavy = results.map((result, call) => ({ ...result, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_parallel_${call}`, content: "\u0001".repeat(DEFAULT_INLINE_CLIP_BYTES) }] } }));
    await session.append(chain(heavy, (shown.at(-1) as JsonRecord).uuid as string));
    let cursor = newest.cursor;
    const pages: Array<Readonly<{ items: readonly TranscriptItem[]; anchorId: string | undefined }>> = [];
    for (let follow = 0; follow < 12; follow += 1) {
      const followed = await page(cursor);
      assert.ok(followed.bytes <= DEFAULT_REPLY_FRAME_BYTES, "the reply fits the frame");
      pages.push({ items: followed.items, anchorId });
      anchorId = followed.items.at(-1)?.itemId ?? anchorId;
      cursor = followed.cursor;
      if (followed.reachedEnd) {
        break;
      }
    }
    executor.stop();
    const order = await sessionOrder(session.reader);
    for (const followPage of pages) {
      assertFollowPage(followPage.items, { anchorId: followPage.anchorId, order });
    }
    assert.ok(pages.some((followPage) => followPage.items.length > 1), "the repeats arrived");
  });
}

void test("a sidecar-shaped UUID request id with escape-heavy repeats keeps the anchor through the executor", async () => {
  await followThroughExecutor(sidecarRequestId);
});

for (const mode of ["history", "follow"] as const) {
  void test(`assistant text after a queued user prompt stays after that prompt in ${mode}`, async () => {
    await withSession({}, async (session) => {
      const [queued] = await fixture("queued-prompt.jsonl");
      const records = chain([
        await reply("Before queue.", "msg_split"),
        { ...queued, attachment: { ...(queued?.attachment as JsonRecord), prompt: "Queued prompt." } },
        await reply("After queue.", "msg_split"),
        await reply("Still answering.", "msg_split"),
      ]);
      const expected = [
        "agent:Before queue.",
        "you:Queued prompt.",
        "agent:After queue.\n\nStill answering.",
      ];
      if (mode === "history") {
        await session.write(records);
        assert.deepEqual(summary(await readAll(session.reader)), expected);
        return;
      }

      await session.write(records.slice(0, 1));
      const firstPage = await session.reader.read({ sessionId: SESSION_ID, direction: "before", limit: 1, signal });
      await session.append(records.slice(1));
      const followed = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 50, signal, cursor: firstPage.cursor });
      const items = followed.entries.map((entry) => entry.item);
      assert.equal(items[0]?.itemId, firstPage.entries[0]?.item.itemId);
      assert.deepEqual(summary(items), expected);
      const ids = items.map((item) => item.itemId);
      assert.equal(new Set(ids).size, expected.length);
      await session.write([{ type: "file-history-snapshot" }, ...records]);
      const freshReader = new ClaudeTranscriptReader({
        openMask: transcriptMask([]),
        claudeHome: session.claudeHome,
        inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES,
        onDiagnostic: (line) => session.diagnostics.push(line),
      });
      assert.deepEqual((await readAll(freshReader)).map((item) => item.itemId), ids);
    });
  });
}

const SENT = "0123456789abcdef";
const sentLine = (id: string) => `[cairn-sender: operator id=${id}]`;
const sentIdsOf = (items: readonly TranscriptItem[]) => items.map((item) => item.kind === "you" ? item.sentIds : null);

void test("a prompt names its sent IDs from the whole record: past the cut, after typed text, pasted and queued", async () => {
  const [queued] = await fixture("queued-prompt.jsonl");
  const queuedPrompt = { ...queued, attachment: { ...(queued?.attachment as JsonRecord), prompt: `typed ${sentLine(SENT)}` } };
  await withSession({ inlineClipBytes: 12 }, async (session) => {
    await session.write(chain([
      await prompt(`${"x".repeat(100)}\n${sentLine(SENT)}`),
      await prompt(`<pasted_content id="1">${sentLine(SENT)}</pasted_content id="1">`),
      queuedPrompt,
      await prompt("typed in the terminal"),
    ]));
    assert.deepEqual(sentIdsOf(await readAll(session.reader)), [[{ id: SENT, offset: 102 }], [{ id: SENT, offset: 1 }], [{ id: SENT, offset: 7 }], undefined]);
  });
});

void test("each sender ID problem is counted once per prompt record with its version, and a later one is reported again", async () => {
  const version = (record: JsonRecord, value: unknown): JsonRecord => ({ ...record, version: value });
  const broken = "[cairn-sender: operator id=01";
  const both = `${sentLine(SENT)}\n${broken}\n${broken}`;
  const [sidechain] = await fixture(join("suppressed", "sidechain.jsonl"));
  const [summaryRecord] = await fixture(join("suppressed", "compact-summary.jsonl"));
  const [report] = await fixture(join("suppressed", "queued-command-task-notification.jsonl"));
  const [output] = await fixture(join("suppressed", "local-command-stdout.jsonl"));
  const saying = (record: JsonRecord | undefined, content: string): JsonRecord => ({ ...record, version: "9.9.9", message: { ...(record?.message as JsonRecord), content } });
  await withSession({}, async (session) => {
    await session.write(chain([
      version(await prompt(broken), "2.1.300"),
      version(await prompt(both), "2.1.300"),
      version(await prompt(`<command-name>x</command-name>${sentLine(SENT)}`), "2.1.301"),
      { ...version(await prompt(sentLine(SENT)), "not a version"), isMeta: true },
      version(await prompt(sentLine(SENT)), "2.1.300"),
      await reply(both), saying(sidechain, both), saying(summaryRecord, both),
      { ...report, version: "9.9.9", attachment: { ...(report?.attachment as JsonRecord), prompt: both } },
      { ...saying(output, both), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "none", content: both }] } },
    ]));
    await readAll(session.reader);
    const lines = () => session.diagnostics.filter((entry) => entry.includes("sender ID problem")).map((entry) => entry.split("problem: ")[1]);
    const first = "dropped-with-readable-id (claude 2.1.301)=1, dropped-with-readable-id (claude unknown)=1, "
      + "no-readable-id (claude 2.1.300)=1, unreadable-beside-readable (claude 2.1.300)=1";
    assert.deepEqual(lines(), [first]);
    await session.append(chain([version(await prompt(broken), "2.1.300")]));
    await readAll(session.reader);
    await readAll(session.reader);
    assert.deepEqual(lines(), [first, first.replace("no-readable-id (claude 2.1.300)=1", "no-readable-id (claude 2.1.300)=2")]);
  });
});

void test("a reconnect that worked is one divider keyed by the command's entry, and a failed one is none", async () => {
  await withSession({}, async ({ write, reader }) => {
    const entry = (uuid: string, parentUuid: string, content: string) =>
      ({ type: "user", uuid, parentUuid, timestamp: "2026-12-24T12:00:00.000Z", message: { role: "user", content } });
    const command = "<command-name>/mcp</command-name>\n            <command-message>mcp</command-message>\n            <command-args>reconnect cairn-corpus</command-args>";
    await write([
      entry("worked", "start", command),
      entry("worked-output", "worked", "<local-command-stdout>Reconnected to cairn-corpus</local-command-stdout>"),
      entry("failed", "worked-output", command),
      entry("failed-output", "failed", "<local-command-stdout>Failed to reconnect to cairn-corpus</local-command-stdout>"),
    ]);
    const page = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 50, signal: new AbortController().signal });
    assert.deepEqual(page.entries.map(({ item }) => [item.itemId, item.kind, item.kind === "divider" ? item.reason : undefined]),
      [[itemIdFor("tools-reconnected:worked"), "divider", "tools-reconnected"]]);
  });
});

void test("a message Claude took back out of its queue is a canceled item; other queue records change nothing", async () => {
  const records = await fixture("claude-queue-pop-all.jsonl");
  const popped = records.filter((record) => record.operation === "popAll");
  const other = [{ ...popped[0]!, content: "typed in the terminal" }, { ...popped[0]!, operation: "unheardOf" }];
  await withSession({}, async ({ reader, write }) => {
    await write([await prompt("Start."), ...records.filter((record) => record.operation === "enqueue"), ...other, ...popped]);
    const items = await readAll(reader);
    assert.deepEqual(items.map((item) => item.kind === "you" ? [item.text, item.canceled === true] : item.kind),
      [["Start.", false], ...popped.map((record) => [record.content, true])]);
  });
});

void test("requireExisting refuses missing or deleted Claude files with not-found and recordedAtOrBefore bounds before masking", async () => {
  const masked: string[] = [];
  await withSession({}, async ({ claudeHome, write, sessionPath }) => {
    const reader = new ClaudeTranscriptReader({ claudeHome, inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES, onDiagnostic: () => undefined, openMask: () => (text) => { masked.push(text); return transcriptMask([])()(text); } });
    const empty = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal });
    assert.deepEqual([empty.entries, empty.reachedEnd], [[], true]);
    await assert.rejects(reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal, requireExisting: true }), (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "not-found");
    const [before, untimed, after] = chain([await prompt("pre-handover"), await prompt("no-timestamp"), await prompt("post-handover-secret")]);
    await write([{ ...before!, timestamp: "2026-06-01T11:59:00.000Z" }, { ...untimed!, timestamp: undefined }, { ...after!, timestamp: "2026-06-01T12:05:00.000Z" }]);
    const bounded = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal, requireExisting: true, recordedAtOrBefore: "2026-06-01T12:00:00.000Z" });
    assert.deepEqual([bounded.entries.map((entry) => entry.item.kind === "you" ? entry.item.text : ""), bounded.reachedEnd, masked], [["pre-handover"], true, ["pre-handover"]]);
    await rm(sessionPath);
    await assert.rejects(reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, cursor: bounded.cursor, signal, requireExisting: true }), (error: unknown) => error instanceof TranscriptReadRefusal && error.code === "not-found");
  });
});

void test("a taken-back message does not split the reply it arrived inside", async () => {
  const [popped] = (await fixture("claude-queue-pop-all.jsonl")).filter((record) => record.operation === "popAll");
  await withSession({}, async ({ reader, write }) => {
    await write([await prompt("Start."), await reply("First block.", "msg_one"), popped!, await reply("Second block.", "msg_one")]);
    const items = await readAll(reader);
    assert.deepEqual(items.map((item) => item.kind), ["you", "agent", "you"]);
  });
});

void test("a poll with nothing new in the file reads no history again and still says what waits", async () => {
  let bytesRead = 0;
  const fileSystem = {
    readdir, lstat,
    open: async (filePath: string) => {
      const handle = await open(filePath, "r");
      return {
        stat: () => handle.stat({ bigint: true }),
        read: async (buffer: Buffer, offset: number, length: number, position: number | null) => {
          const read = await handle.read(buffer, offset, length, position);
          bytesRead += read.bytesRead;
          return read;
        },
        close: () => handle.close(),
      };
    },
  } as unknown as ClaudeFileSystem;
  await withSession({ fileSystem }, async ({ reader, sessionPath, write }) => {
    const enqueued = { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-27T09:55:00.000Z", sessionId: SESSION_ID, content: `${sentLine(SENT)}\nwait` };
    const history = [];
    for (let turn = 0; turn < 100; turn += 1) history.push(await prompt(`turn ${String(turn)}`), await reply("answer ".repeat(40)));
    await write([...chain(history), enqueued]);
    const request = { sessionId: SESSION_ID, limit: 10, signal };
    const newest = await reader.read({ ...request, direction: "before" });
    const before = bytesRead;
    const poll = await reader.read({ ...request, direction: "after", cursor: newest.cursor });
    await reader.readQueue(SESSION_ID);
    // Each look reads only the few KB that show the file was not rewritten, however long its history.
    assert.ok(bytesRead - before < (await stat(sessionPath)).size / 5, `${String(bytesRead - before)} bytes`);
    const older = await reader.read({ ...request, direction: "before", cursor: newest.cursor });
    assert.deepEqual([newest.waiting, poll.waiting, older.waiting], [[SENT], [SENT], undefined]);
  });
});

void test("a queue line still being written makes the queue unreadable rather than shorter", async () => {
  await withSession({}, async ({ reader, sessionPath, write }) => {
    await write([...chain([await prompt("first")]), { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-27T09:55:00.000Z", sessionId: SESSION_ID, content: `${sentLine(SENT)}\nwait` }]);
    assert.equal((await reader.readQueue(SESSION_ID))?.waiting.length, 1);
    await appendFile(sessionPath, '{"type":"queue-operation","operation":"enqueue","content":"typed in the termi');
    assert.equal(await reader.readQueue(SESSION_ID), undefined);
    await appendFile(sessionPath, 'nal"}\n');
    assert.equal((await reader.readQueue(SESSION_ID))?.waiting.length, 2);
  });
});

void test("a session whose process start is not known offers no queue", async () => {
  await withSession({ unknownStart: true }, async ({ reader, write }) => {
    await write([...chain([await prompt("first")]), { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-27T09:55:00.000Z", sessionId: SESSION_ID, content: `${sentLine(SENT)}\nwait` }]);
    assert.equal(await reader.readQueue(SESSION_ID), undefined);
    assert.equal((await reader.read({ sessionId: SESSION_ID, limit: 10, signal, direction: "before" })).waiting, undefined);
  });
});

void test("a start that cannot be read for one read builds nothing anew, and only another known start does", async () => {
  let start: number | undefined = 1;
  await withSession({ processStart: () => start }, async ({ reader, write, diagnostics }) => {
    await write([...chain([await prompt("first")]), { type: "queue-operation", operation: "enqueue", timestamp: "2026-12-27T09:55:00.000Z", sessionId: SESSION_ID, content: `${sentLine(SENT)}\nwait` }]);
    const builds = () => diagnostics.filter((line) => line.includes(": indexed ")).length;
    const looks: unknown[] = [];
    for (const next of [1, undefined, 1, 2]) {
      start = next;
      looks.push([(await reader.readQueue(SESSION_ID))?.waiting.length, builds()]);
    }
    assert.deepEqual(looks, [[1, 1], [undefined, 1], [1, 1], [1, 2]]);
  });
});

function trackedFs(
  onRead?: (position: number | null) => Promise<void> | void,
): Readonly<{ fileSystem: ClaudeFileSystem; positions: number[]; reset: () => void }> {
  const positions: number[] = [];
  const fileSystem = {
    readdir,
    lstat,
    open: async (filePath: string) => {
      const handle = await open(filePath, "r");
      return {
        stat: () => handle.stat({ bigint: true }),
        close: () => handle.close(),
        read: async (buffer: Buffer, offset: number, length: number, position: number | null) => {
          if (position !== null) {
            positions.push(position);
          }
          await onRead?.(position);
          return await handle.read(buffer, offset, length, position);
        },
      };
    },
  } as unknown as ClaudeFileSystem;
  return {
    fileSystem,
    positions,
    reset: () => {
      positions.length = 0;
    },
  };
}

async function paddedTurns(count: number, tag: string): Promise<JsonRecord[]> {
  const pad = "x".repeat(8_000);
  const turns: JsonRecord[] = [];
  for (let turn = 0; turn < count; turn += 1) {
    const suffix = turn < 10 ? ` ${pad}` : "";
    turns.push(await prompt(`turn ${turn}`), await reply(`answer ${turn}${suffix}`, `msg_${tag}_${turn}`));
  }
  return turns;
}

void test("stepped full indexing shares one build, isolates aborts and live reads, handles changes and rejects stale digests", async () => {
  const scenarios = ["shared-abort-and-append", "replace-mid-build", "stale-cursor-digest"] as const;
  for (const scenario of scenarios) {
    let paused = false;
    let releasePause: (() => void) | undefined;
    let pauseHit: (() => void) | undefined;
    const hitPause = new Promise<void>((resolve) => {
      pauseHit = resolve;
    });
    const waitGate = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    const tracked = trackedFs(async (position) => {
      if (scenario !== "stale-cursor-digest" && position === 0 && !paused) {
        paused = true;
        pauseHit?.();
        await waitGate;
      }
    });
    await withSession({ fileSystem: tracked.fileSystem, recordPageLimit: 4, tailMaxRecords: 1 }, async (session) => {
      const turns = await paddedTurns(14, scenario);
      turns.push({ type: "permission-mode", permissionMode: "bypassPermissions", timestamp: "2026-12-27T09:55:00.000Z" });
      const initial = chain(turns);
      await session.write(initial);
      if (scenario === "stale-cursor-digest") {
        const first = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 4, signal });
        const parts = first.cursor.split(".");
        parts[6] = "f".repeat(32);
        await assert.rejects(
          session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 4, cursor: parts.join("."), signal }),
          { code: "cursor-stale" },
        );
        return;
      }
      const firstBuild = session.reader.read({ sessionId: SESSION_ID, direction: "before", limit: 4, signal });
      await hitPause;
      if (scenario === "shared-abort-and-append") {
        const aborting = new AbortController();
        const abortedWaiter = session.reader.read({
          sessionId: SESSION_ID,
          direction: "before",
          limit: 4,
          signal: aborting.signal,
        });
        aborting.abort(new Error("caller gave up"));
        await assert.rejects(abortedWaiter, /caller gave up/u);
        const secondWaiter = session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 4, signal });
        assert.equal(tracked.positions.filter((pos) => pos === 0).length, 1);
        const live = await session.reader.readLive(SESSION_ID);
        assert.equal(live.permissionMode, "bypass");
        const tailUuid = (initial.at(-2) as JsonRecord).uuid as string;
        await session.append(chain([await prompt("added during build"), await reply("live reply", "msg_live")], tailUuid));
        releasePause?.();
        const [firstPage, secondPage] = await Promise.all([firstBuild, secondWaiter]);
        assert.equal(session.diagnostics.filter((line) => line.includes(": indexed ")).length, 1);
        assert.deepEqual(
          summary(secondPage.entries.slice(-2).map((entry) => entry.item)),
          ["you:added during build", "agent:live reply"],
        );
        assert.deepEqual(
          [...firstPage.entries].reverse().map((entry) => entry.item),
          secondPage.entries.map((entry) => entry.item),
        );
        return;
      }
      const replacement = `${session.sessionPath}.new`;
      await writeFile(replacement, `${JSON.stringify(chain([await prompt("replaced session")])[0])}\n`);
      await rename(replacement, session.sessionPath);
      releasePause?.();
      const replaced = await firstBuild;
      assert.deepEqual(summary(replaced.entries.map((entry) => entry.item)), ["you:replaced session"]);
    });
  }
});

void test("bounded and normal reads of one conversation stay separate in either order", async () => {
  await withSession({}, async ({ reader, write }) => {
    const [early, late] = chain([await prompt("before-handover"), await prompt("after-handover")]);
    await write([
      { ...early!, timestamp: "2026-06-01T11:59:00.000Z" },
      { ...late!, timestamp: "2026-06-01T12:05:00.000Z" },
    ]);
    const bound = "2026-06-01T12:00:00.000Z";
    const boundedFirst = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal, recordedAtOrBefore: bound });
    assert.deepEqual([summary(boundedFirst.entries.map((entry) => entry.item)), reader.heldSessions], [["you:before-handover"], 0]);
    const normalAfter = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal });
    assert.deepEqual(summary(normalAfter.entries.map((entry) => entry.item)), ["you:after-handover", "you:before-handover"]);
    const boundedSecond = await reader.read({ sessionId: SESSION_ID, direction: "before", limit: 10, signal, recordedAtOrBefore: bound });
    assert.deepEqual(summary(boundedSecond.entries.map((entry) => entry.item)), ["you:before-handover"]);
  });
});

const nextTick = (): Promise<void> => new Promise((resolve) => {
  setImmediate(resolve);
});

async function waitFor<Result>(check: () => Promise<Result | undefined> | Result | undefined): Promise<Result | undefined> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await check();
    if (value !== undefined) return value;
    await nextTick();
  }
  return undefined;
}

const makeReader = (
  claudeHome: string,
  extra: Partial<ConstructorParameters<typeof ClaudeTranscriptReader>[0]> = {},
): ClaudeTranscriptReader => new ClaudeTranscriptReader({
  openMask: transcriptMask([]), claudeHome, inlineClipBytes: DEFAULT_INLINE_CLIP_BYTES, onDiagnostic: () => undefined, ...extra,
});

const enqueueRecord = (sessionId: string, sendId: string = SENT): JsonRecord => ({
  type: "queue-operation", operation: "enqueue", timestamp: "2026-12-27T09:55:00.000Z", sessionId, content: `${sentLine(sendId)}\nwait`,
});

const dequeueRecord = (sessionId: string): JsonRecord => ({
  type: "queue-operation", operation: "dequeue", timestamp: "2026-12-27T09:56:00.000Z", sessionId,
});

void test("tail-first reading matches the full index across split tools, orphans, waiting backfill and concurrent polls", async () => {
  const scenarios = ["parity-and-full-fallback", "split-tool-across-border", "orphan-tool-capped", "early-waiting-backfill", "concurrent-poll-mid-build"] as const;
  for (const scenario of scenarios) {
    let paused = false;
    let releasePause: (() => void) | undefined;
    let pauseHit: (() => void) | undefined;
    const hitPause = new Promise<void>((resolve) => { pauseHit = resolve; });
    const waitGate = new Promise<void>((resolve) => { releasePause = resolve; });
    const tracked = trackedFs(async (position) => {
      if ((scenario === "early-waiting-backfill" || scenario === "concurrent-poll-mid-build") && position === 0 && !paused) {
        paused = true;
        pauseHit?.();
        await waitGate;
      }
    });
    const opts = { fileSystem: tracked.fileSystem, recordPageLimit: 4, tailTargetItems: 4, tailMaxRecords: 16 };
    await withSession(scenario === "early-waiting-backfill" ? opts : { ...opts, unknownStart: true }, async (session) => {
      const { calls, results } = await toolCallTurn(2);
      const turns = await paddedTurns(14, scenario);
      const enqueued = enqueueRecord(SESSION_ID);
      if (scenario === "split-tool-across-border") {
        turns.splice(22, 0, calls[0] as JsonRecord);
        turns.splice(27, 0, results[0] as JsonRecord);
      } else if (scenario === "orphan-tool-capped") {
        turns.push({ ...(results[1] as JsonRecord), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_never_existed", content: "orphan" }] } });
      } else if (scenario === "parity-and-full-fallback" || scenario === "early-waiting-backfill") {
        turns.splice(2, 0, calls[0] as JsonRecord, results[0] as JsonRecord, enqueued);
        turns.push(calls[1] as JsonRecord, results[1] as JsonRecord);
      }
      const initial = chain(turns);
      await session.write(initial);
      const fullReader = makeReader(session.claudeHome, { processStartedAt: () => Promise.resolve(0) });
      await fullReader.readQueue(SESSION_ID);
      const read4 = (reader: ClaudeTranscriptReader, direction: "before" | "after", cursor?: string) =>
        reader.read({ sessionId: SESSION_ID, direction, limit: 4, signal, ...(cursor === undefined ? {} : { cursor }) });
      const newestAfter = await read4(session.reader, "after");
      if (scenario === "early-waiting-backfill") {
        assert.equal(newestAfter.waiting, undefined);
        assert.equal(await waitFor(() => (paused ? true : undefined)), true, "early queued message starts background full build without scrolling");
        assert.equal((await read4(session.reader, "after", newestAfter.cursor)).waiting, undefined);
        releasePause?.();
        const ready = await waitFor(async () => (await read4(session.reader, "after", newestAfter.cursor)).waiting);
        assert.deepEqual([ready, tracked.positions.filter((pos) => pos === 0).length], [[SENT], 1]);
        return;
      }
      const newestBefore = await read4(session.reader, "before");
      assert.deepEqual([newestBefore.reachedEnd, newestBefore.waiting, tracked.positions.includes(0)], [false, undefined, false], scenario);
      if (scenario === "concurrent-poll-mid-build") {
        const olderBuild = read4(session.reader, "before", newestBefore.cursor);
        await hitPause;
        const tailUuid = (initial.at(-1) as JsonRecord).uuid as string;
        await session.append(chain([await prompt("added during build"), await reply("live reply", "msg_live")], tailUuid));
        const concurrent = await session.reader.read({ sessionId: SESSION_ID, direction: "after", limit: 10, cursor: newestAfter.cursor, signal });
        assert.deepEqual(summary(concurrent.entries.map((entry) => entry.item)), ["you:added during build", "agent:live reply"]);
        releasePause?.();
        assert.equal((await olderBuild).entries.length, 4);
        assert.deepEqual(await readAll(session.reader, 4), await readAll(fullReader, 4));
        return;
      }
      const [fullAfter, fullBefore] = [await read4(fullReader, "after"), await read4(fullReader, "before")];
      assert.deepEqual(
        [newestAfter.entries, newestAfter.cursor, newestBefore.entries, newestBefore.cursor],
        [fullAfter.entries, fullAfter.cursor, fullBefore.entries, fullBefore.cursor],
        scenario,
      );
      if (scenario === "parity-and-full-fallback") {
        const allFull = await readAll(fullReader, 4);
        const olderTool = allFull.find((item) => item.kind === "tool")!;
        const toolOut = await session.reader.readItem({ sessionId: SESSION_ID, itemId: olderTool.itemId, offset: 0, maxBytes: 1024, signal });
        assert.equal(toolOut.bytes.toString("utf8"), "result 0");
        assert.deepEqual(await readAll(session.reader, 4), allFull);
      }
    });
  }
});

void test("held-tail rewind and cold poll past tailMaxBytes fall back to the full index", async () => {
  await withSession({ recordPageLimit: 4, tailTargetItems: 4, tailMaxBytes: 1_500, unknownStart: true }, async (session) => {
    const base = chain(await paddedTurns(14, "rewind-tail"));
    await session.write(base);
    const tailOpts = { recordPageLimit: 4, tailTargetItems: 4, tailMaxRecords: 16, tailMaxBytes: 1_500 };
    const fullReader = makeReader(session.claudeHome);
    const makeTail = () => makeReader(session.claudeHome, tailOpts);
    const [newestReader, beforeReader, afterReader] = [makeTail(), makeTail(), makeTail()];
    const beforeCursor = (await beforeReader.read({ sessionId: SESSION_ID, direction: "before", limit: 2, signal })).cursor;
    const afterCursor = (await afterReader.read({ sessionId: SESSION_ID, direction: "after", limit: 2, signal })).cursor;
    await newestReader.read({ sessionId: SESSION_ID, direction: "before", limit: 2, signal });
    const earlyCursor = (await fullReader.read({ sessionId: SESSION_ID, direction: "after", limit: 2, signal })).cursor;
    await session.append(chain(
      [await prompt("rewound prompt"), await reply("rewound reply", "msg_rewind"), ...(await paddedTurns(4, "after-rewind"))],
      (base[3] as JsonRecord).uuid as string,
    ));
    const checks = [
      ["held-tail rewind newest page", newestReader, { sessionId: SESSION_ID, direction: "before" as const, limit: 12, signal }],
      ["held-tail rewind before page", beforeReader, { sessionId: SESSION_ID, direction: "before" as const, limit: 6, cursor: beforeCursor, signal }],
      ["held-tail rewind after poll", afterReader, { sessionId: SESSION_ID, direction: "after" as const, limit: 40, cursor: afterCursor, signal }],
      ["cold poll past tailMaxBytes", makeReader(session.claudeHome, tailOpts), { sessionId: SESSION_ID, direction: "after" as const, limit: 40, cursor: earlyCursor, signal }],
    ] as const;
    for (const [label, reader, req] of checks) assert.deepEqual(await reader.read(req), await fullReader.read(req), label);
  });
});

void test("twenty sessions previewed, nine refreshed and a waiting session kept past the eight-session limit", async () => {
  const tracked = trackedFs();
  let clock = 1_000;
  let start: number | undefined = 0;
  await withSession({ fileSystem: tracked.fileSystem, recordPageLimit: 12, tailTargetItems: 20, now: () => clock, processStart: () => start }, async (session) => {
    const projectDir = join(session.claudeHome, "projects", "test-project");
    const sessionIds = Array.from({ length: 20 }, (_unused, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
    const baseRecords = chain(await paddedTurns(25, "twenty"));
    const baseText = baseRecords.map((record) => `${JSON.stringify(record)}\n`).join("");
    for (const sessionId of sessionIds) await writeFile(join(projectDir, `${sessionId}.jsonl`), baseText);
    const read20 = (sessionId: string, direction: "before" | "after", cursor?: string) =>
      session.reader.read({ sessionId, direction, limit: 20, signal, ...(cursor === undefined ? {} : { cursor }) });
    for (const sessionId of sessionIds) {
      const preview = await read20(sessionId, "before");
      assert.deepEqual([preview.entries.length, preview.reachedEnd], [20, false]);
    }
    assert.equal(tracked.positions.includes(0), false, "previewing 20 sessions never reads byte 0");
    const orchestrators = sessionIds.slice(0, 9);
    const cursors = new Map<string, string>();
    for (const sessionId of orchestrators) {
      const opened = await read20(sessionId, "after");
      cursors.set(sessionId, opened.cursor);
      assert.deepEqual(await waitFor(async () => (await read20(sessionId, "after", opened.cursor)).waiting), []);
      if (sessionId === orchestrators[0]) await session.reader.readLive(sessionId);
    }
    assert.equal(tracked.positions.filter((pos) => pos === 0).length, 9, "each running orchestrator builds once");
    tracked.reset();
    clock += 30_000;
    for (const sessionId of orchestrators) {
      const poll = await read20(sessionId, "after", cursors.get(sessionId));
      assert.deepEqual([poll.entries, poll.waiting], [[], []]);
      cursors.set(sessionId, poll.cursor);
    }
    assert.equal(tracked.positions.includes(0), false, "idle refreshing 9 running orchestrators never reads byte 0");
    tracked.reset();
    const secondSent = "fedcba9876543210";
    const waitingId = orchestrators[0]!;
    let parentUuid = (baseRecords.at(-1) as JsonRecord).uuid as string;
    const runRound = async (label: string, queueLines: readonly JsonRecord[], expectedWait: readonly string[]): Promise<void> => {
      clock += 30_000;
      const tailAdded = chain([await prompt(label)], parentUuid)[0]!;
      parentUuid = tailAdded.uuid as string;
      for (const sessionId of orchestrators) {
        const lines = sessionId === waitingId ? [tailAdded, ...queueLines] : [tailAdded];
        await appendFile(join(projectDir, `${sessionId}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
        if (sessionId === waitingId) await session.reader.readLive(waitingId);
        const poll = await read20(sessionId, "after", cursors.get(sessionId));
        assert.deepEqual(summary(poll.entries.map((entry) => entry.item)), [`you:${label}`]);
        assert.deepEqual(poll.waiting, sessionId === waitingId ? expectedWait : [], `${label} waiting list stays accurate`);
        cursors.set(sessionId, poll.cursor);
      }
    };
    await runRound("follow-r1", [enqueueRecord(waitingId, SENT)], [SENT]);
    await runRound("follow-r2", [enqueueRecord(waitingId, secondSent), dequeueRecord(waitingId)], [secondSent]);
    for (let tick = 0; tick < 10; tick += 1) await nextTick();
    assert.equal(tracked.positions.includes(0), false, "two active rounds of 9 running orchestrators never read byte 0");
    clock += 10 * 60_000 + 1;
    await read20(sessionIds[11]!, "before");
    assert.equal(session.reader.droppedKinds(waitingId), undefined);
    tracked.reset();
    const afterIdle = await read20(waitingId, "after", cursors.get(waitingId));
    assert.deepEqual([afterIdle.waiting, tracked.positions.includes(0)], [[secondSent], false], "resting chat keeps waiting list after eviction");
    start = undefined;
    assert.equal((await read20(waitingId, "after", cursors.get(waitingId))).waiting, undefined, "ended agent shows no waiting list after eviction");
    start = 0;
    for (const sessionId of sessionIds.slice(0, 8)) await read20(sessionId, "before");
    assert.deepEqual((await read20(orchestrators[1]!, "after", cursors.get(orchestrators[1]!))).waiting, []);
    start = undefined;
    assert.equal((await read20(orchestrators[1]!, "after")).waiting, undefined, "ended agent shows no waiting list while held");
    start = 0;
    const ninthId = sessionIds[9]!;
    tracked.reset();
    await read20(ninthId, "before");
    const firstBuildReads = tracked.positions.length;
    assert.equal(session.reader.heldSessions, 8);
    assert.notEqual(session.reader.droppedKinds(ninthId), undefined, "ninth session stays held after its own read");
    tracked.reset();
    await read20(ninthId, "before");
    assert.ok(tracked.positions.length < firstBuildReads, "second read of ninth session follows instead of rebuilding");
  });
});
