import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SessionTokens, SessionTokensQuery } from "@cairn/contract/fleet";
import { createSessionTokensReader } from "../src/sessions/tokens.ts";

const CLAUDE_ID = "00000000-0000-4000-8000-000000000001";
const CODEX_STARTED = new Date(2026, 11, 24, 12);
const WRITTEN_AT = "2026-12-25T01:00:00.000Z";
const LATER = "2026-12-25T02:00:00.000Z";
const ALWAYS = [{ from: "2026-01-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" }];
const running = (): boolean => false;

type Row = Record<string, unknown> & { timestamp?: string; message?: Record<string, unknown>; payload?: Record<string, unknown> };

async function captured(name: string): Promise<Row[]> {
  const text = await readFile(new URL(`./fixtures/session-tokens/${name}.jsonl`, import.meta.url), "utf8");
  return text.trim().split("\n").map((line) => JSON.parse(line) as Row);
}

const fileText = (rows: readonly unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/** A UUIDv7 made at that time, as Codex names its sessions. */
function codexId(startedAt: Date, index = 1): string {
  const time = startedAt.getTime().toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${String(index).padStart(12, "0")}`;
}

function codexFile(sessionId: string, day = CODEX_STARTED): string {
  const folder = [String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")];
  return join("codex", "sessions", ...folder, `rollout-2026-12-24T12-00-00-${sessionId}.jsonl`);
}

const claudeFile = (sessionId = CLAUDE_ID): string => join("claude", "projects", "-work", `${sessionId}.jsonl`);
const subagentFile = (name: string): string => join("claude", "projects", "-work", CLAUDE_ID, "subagents", `agent-${name}.jsonl`);

async function homes(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn-session-tokens-"));
  context.after(async () => await rm(root, { recursive: true, force: true }));
  const reader = createSessionTokensReader({ claudeHome: join(root, "claude"), codexHome: join(root, "codex") });
  return {
    root,
    save: async (path: string, text: string, writtenAt = WRITTEN_AT): Promise<void> => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
      await utimes(join(root, path), new Date(writtenAt), new Date(writtenAt));
    },
    read: async (sessions: readonly SessionTokensQuery[], stopped = running) => await reader(sessions, stopped),
  };
}

const claude = (spans: SessionTokensQuery["spans"] = ALWAYS): SessionTokensQuery => ({ kind: "claude", sessionId: CLAUDE_ID, spans });
const codex = (spans: SessionTokensQuery["spans"] = ALWAYS, sessionId = codexId(CODEX_STARTED)): SessionTokensQuery => ({ kind: "codex", sessionId, spans });
const counted = (newInput: number, cachedInput: number, output: number, lastWrittenAt = WRITTEN_AT): SessionTokens =>
  ({ state: "counted", newInput, cachedInput, output, lastWrittenAt });
const gap = (reason: Extract<SessionTokens, { state: "not-counted" }>["reason"]): SessionTokens => ({ state: "not-counted", reason });

void test("a Claude message on three lines counts once, from its last line", async (context) => {
  const { save, read } = await homes(context);
  const rows = await captured("claude-session");
  const [firstLine] = rows.filter((row) => row.timestamp === "2026-12-01T02:02:01.818Z");
  (firstLine!.message!.usage as Record<string, unknown>).output_tokens = 1;
  await save(claudeFile(), fileText(rows));
  // The message's first line is before the second span, its last line at 02:02:06.426 is inside.
  assert.deepEqual(await read([claude(), claude([{ from: "2026-12-01T02:02:05.000Z", to: "2026-12-01T02:02:10.000Z" }])]),
    [counted(20_740, 121_514, 6_982), counted(8_209, 39_454, 4_450)]);
});

void test("only use inside a span counts, and a session with no use inside is a true 0", async (context) => {
  const { save, read } = await homes(context);
  await save(claudeFile(), fileText(await captured("claude-session")));
  await save(codexFile(codexId(CODEX_STARTED)), fileText(await captured("codex-session")));
  const early = [{ from: "2026-11-01T00:00:00.000Z", to: "2026-11-02T00:00:00.000Z" }];
  const late = [{ from: "2026-12-30T00:00:00.000Z", to: "2026-12-31T00:00:00.000Z" }];
  assert.deepEqual(await read([
    claude([{ from: "2026-12-01T02:00:00.000Z", to: "2026-12-01T02:02:00.000Z" }, { from: "2026-12-01T02:03:08.388Z", to: "2026-12-01T03:00:00.000Z" }]),
    // The third use line lies on the start of the second span; the second and the fourth lie outside both.
    codex([{ from: "2026-12-24T22:50:00.000Z", to: "2026-12-24T22:50:30.000Z" }, { from: "2026-12-24T22:50:45.151Z", to: "2026-12-24T22:50:50.000Z" }]),
    codex(), claude(early), codex(early), claude(late), codex(late),
  ]), [counted(12_531, 82_060, 2_532), counted(38_656, 32_827, 489), counted(56_328, 104_192, 1_039),
    counted(0, 0, 0), counted(0, 0, 0), counted(0, 0, 0), counted(0, 0, 0)]);
});

void test("a Claude session counts its sub-agents by the same spans, and says when one could not be read", async (context) => {
  const { root, save, read } = await homes(context);
  await save(claudeFile(), fileText(await captured("claude-session")));
  await save(subagentFile("one"), fileText(await captured("claude-subagent")), LATER);
  const before = [{ from: "2026-12-01T02:00:00.000Z", to: "2026-12-01T02:02:00.000Z" }];
  assert.deepEqual(await read([claude(), claude(before)]),
    [counted(24_770, 121_514, 7_627, LATER), counted(5_057, 34_399, 563, LATER)]);
  // A folder under a sub-agent's file name cannot be read as a file on any system.
  await mkdir(join(root, subagentFile("two")));
  assert.deepEqual(await read([claude()]), [{ ...counted(24_770, 121_514, 7_627, LATER), partial: true }]);
});

void test("a Claude sub-agent's file in a deeper folder counts, and a linked folder is not followed", async (context) => {
  const { root, save, read } = await homes(context);
  await save(claudeFile(), fileText(await captured("claude-session")));
  const agent = await captured("claude-subagent");
  const agentNamed = (id: string): string => fileText(agent.map((row) => ({ ...row, message: { ...row.message, id } })));
  await save(subagentFile("one"), agentNamed("direct"));
  const folder = dirname(subagentFile("one"));
  await save(join(folder, "deeper", "run", "agent-two.jsonl"), agentNamed("deeper"));
  await save(join(folder, "deeper", "run", "agent-two.meta.json"), agentNamed("description"));
  await save(join(folder, "deeper", "calls.jsonl.record"), agentNamed("record"));
  await save(join("elsewhere", "agent-three.jsonl"), agentNamed("linked"));
  // A junction needs no special right on Windows; other systems ignore the type.
  await symlink(join(root, "elsewhere"), join(root, folder, "linked"), "junction");
  assert.deepEqual(await read([claude()]), [counted(28_800, 121_514, 8_272)]);
});

void test("a use line that was cut off makes the count partial, also when its span holds nothing else", async (context) => {
  const { save, read } = await homes(context);
  const cutOff = async (name: string): Promise<string> => fileText(await captured(name)).slice(0, -20);
  await save(codexFile(codexId(CODEX_STARTED)), await cutOff("codex-session"));
  await save(claudeFile(), fileText((await captured("claude-session")).slice(0, -1)).slice(0, -20));
  assert.deepEqual(await read([
    codex(), codex([{ from: "2026-12-24T22:50:50.000Z", to: "2026-12-24T23:00:00.000Z" }]),
    claude(), claude([{ from: "2026-12-01T02:03:00.000Z", to: "2026-12-01T03:00:00.000Z" }]),
  ]), [counted(45_304, 59_036, 674), counted(0, 0, 0), counted(13_266, 73_853, 5_013), counted(0, 0, 0)]
    .map((entry) => ({ ...entry, partial: true })));
  await save(claudeFile(), fileText(await captured("claude-session")));
  await save(subagentFile("one"), await cutOff("claude-subagent"));
  assert.deepEqual(await read([claude()]), [{ ...counted(24_770, 121_514, 7_627), partial: true }], "in a sub-agent's file");
});

void test("a session without a count says why, and never answers 0", async (context) => {
  const { root, save, read } = await homes(context);
  const [prompt, ...uses] = await captured("claude-session");
  const [meta, firstUse, secondUse] = await captured("codex-session");
  const notice = structuredClone(uses[0]!);
  Object.assign(notice.message!.usage as object, { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 });
  const emptyParts = structuredClone(firstUse!);
  Object.assign((emptyParts.payload!.info as { total_token_usage: object }).total_token_usage,
    { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 4_000 });
  const noInfo = { ...firstUse, payload: { ...firstUse!.payload, info: null } };
  const cases: readonly (readonly ["claude" | "codex", string, string | undefined, SessionTokens])[] = [
    ["claude", "an empty file", "", gap("no-use")],
    ["claude", "a file with a prompt only", fileText([prompt]), gap("no-use")],
    ["claude", "a file whose only answer is Claude Code's own notice", fileText([prompt, notice]), gap("no-use")],
    ["claude", "no file", undefined, gap("file-missing")],
    ["claude", "a broken use line inside the file", `{"message":{"usage":\n${fileText(uses)}`, gap("file-unreadable")],
    ["codex", "an empty file", "", gap("no-use")],
    ["codex", "a total with 0 in every part, and a line without counts", fileText([meta, emptyParts, noInfo]), gap("no-use")],
    ["codex", "no file", undefined, gap("file-missing")],
    ["codex", "a total that falls", fileText([meta, secondUse, firstUse]), gap("file-unreadable")],
    ["claude", "a prompt and a use line that was cut off", fileText([prompt, uses[0]]).slice(0, -20), gap("file-unreadable")],
    ["codex", "only a use line that was cut off", fileText([meta, firstUse]).slice(0, -20), gap("file-unreadable")],
  ];
  for (const [kind, name, text, expected] of cases) {
    const path = kind === "claude" ? claudeFile() : codexFile(codexId(CODEX_STARTED));
    if (text === undefined) await rm(join(root, path));
    else await save(path, text);
    assert.deepEqual(await read([kind === "claude" ? claude() : codex()]), [expected], `${kind}: ${name}`);
  }
  await save(join("claude", "projects", "secret.jsonl"), fileText(uses));
  assert.deepEqual(await read([{ ...claude(), kind: "gemini" }, { ...claude(), kind: "muse" }, { ...claude(), sessionId: "../secret" }]),
    [gap("no-reader"), gap("no-reader"), gap("file-missing")]);
});

void test("a Codex sub-agent's file does not count the total it took over from its parent", async (context) => {
  const { save, read } = await homes(context);
  await save(codexFile(codexId(CODEX_STARTED)), fileText(await captured("codex-subagent")));
  assert.deepEqual(await read([codex()]), [counted(191_283, 263_040, 156)]);
});

void test("a Codex file is found in the day of its ID or a day beside it, and nowhere else", async (context) => {
  const { save, read } = await homes(context);
  const text = fileText(await captured("codex-session"));
  const answers: SessionTokens[] = [];
  for (const [index, offset] of [-2, -1, 1, 2].entries()) {
    const sessionId = codexId(CODEX_STARTED, index + 1);
    await save(codexFile(sessionId, new Date(2026, 11, 24 + offset)), text);
    answers.push(...await read([codex(ALWAYS, sessionId)]));
  }
  const found = counted(56_328, 104_192, 1_039);
  assert.deepEqual(answers, [gap("file-missing"), found, found, gap("file-missing")]);
});

void test("time that runs out inside a file keeps the sessions already counted and names the rest", async (context) => {
  const { save, read } = await homes(context);
  await save(codexFile(codexId(CODEX_STARTED)), fileText(await captured("codex-session")));
  const long = codexId(CODEX_STARTED, 2);
  await save(codexFile(long), fileText(await captured("codex-session")) + `${"x".repeat(1024 * 1024)}\n`);
  let looks = 0;
  // Two looks belong to the first session; the fourth is the second session's first piece.
  const answers = await read([codex(), codex(ALWAYS, long), claude()], () => ++looks > 4);
  assert.deepEqual(answers, [counted(56_328, 104_192, 1_039), gap("not-reached"), gap("not-reached")]);
});
