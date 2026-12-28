import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createCommandProofReader } from "../src/claude-command-proof.ts";

const SESSION = "11111111-2222-3333-4444-555555555555";
const LINE = "Handoff current press-1";

const reply = (id: string, text: string, stop = "end_turn", extra: object = {}) =>
  ({ type: "assistant", message: { id, model: "claude", stop_reason: stop, content: [{ type: "text", text }] }, ...extra });
const thinking = (id: string) =>
  ({ type: "assistant", message: { id, model: "claude", stop_reason: "end_turn", content: [{ type: "thinking", thinking: LINE }] } });
const prompt = (text: string, extra: object = {}) =>
  ({ type: "user", origin: { kind: "human" }, message: { content: text }, ...extra });
const toolCall = { type: "assistant", message: { id: "m2", model: "claude", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "Bash" }] } };
const toolResult = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" }] } };
const queuedCommand = { type: "attachment", attachment: { type: "queued_command", prompt: "and this", origin: { kind: "human" } } };
const enqueue = { type: "queue-operation", operation: "enqueue", content: "and this", timestamp: "2026-01-01T00:00:00Z" };
const boundary = { type: "system", subtype: "compact_boundary" };
const commandRecords = [
  prompt("<local-command-caveat>not sent to you</local-command-caveat>", { isMeta: true }),
  { type: "user", message: { content: "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>" } },
  { type: "user", message: { content: "<local-command-stdout>Compacted</local-command-stdout>" } },
];
const stopHook = [prompt("Stop hook feedback:\ngo on", { isMeta: true }), { type: "attachment", attachment: { type: "hook_blocking_error" } }];

const queueTook = (operation: string, content?: string) =>
  ({ type: "queue-operation", operation, ...(content === undefined ? {} : { content }), timestamp: "2026-01-01T00:00:01Z" });
const shellLine = { type: "user", message: { content: "<bash-input>ls</bash-input>" } };
const report = "<task-notification>done</task-notification>";
const askCall = { type: "assistant", message: { id: "m5", model: "claude", stop_reason: "tool_use", content: [{ type: "tool_use", id: "q", name: "AskUserQuestion" }] } };
const answer = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q" }] }, toolUseResult: "the second" };
const otherAnswers = { ...toolResult, toolUseResult: { answers: {} } };
const skill = prompt("<command-message>watch</command-message>\n<command-name>/watch</command-name>");
const pasted = (tag: string) => prompt(`<pasted_content id="p"><${tag}>read this</${tag}></pasted_content id="p">`);
const typedTag = prompt("<system-reminder>what the operator pasted</system-reminder>");
const taskReport = { type: "user", origin: { kind: "task-notification" }, message: { content: report } };
const attached = (type: string) => ({ type: "attachment", attachment: { type } });
const refusedResult = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", is_error: true }] } };
const modelCommand = { type: "user", message: { content: "<command-name>/model</command-name>\n<command-args>opus</command-args>" } };
const planCall = { type: "assistant", message: { id: "m6", model: "claude", stop_reason: "tool_use", content: [{ type: "tool_use", id: "p", name: "ExitPlanMode" }] } };
const planResult = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "p" }] } };
const resultWithText = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" }, { type: "text", text: "and this" }] } };
const bookkeeping = ["system", "last-prompt", "file-history-snapshot", "api-request-route", "session-owner", "agent-name"].map((type) => ({ type }));

const ASKED = prompt(`Bring the handoff up to date, then end with: ${LINE}`);
const CONFIRMED = [ASKED, thinking("m1"), reply("m1", `Done.\n\n${LINE}`)];

const AGAIN = reply("m4", LINE);

const CASES: readonly (readonly [name: string, records: readonly object[], state: string])[] = [
  ["the line as the last line of an ended reply", CONFIRMED, "confirmed"],
  ["only our own prompt, which holds the line", [ASKED], "pending"],
  ["thinking with the line and no text yet", [ASKED, thinking("m1")], "pending"],
  ["a reply still calling a tool", [ASKED, reply("m1", LINE, "tool_use")], "pending"],
  ["a reply that ends without the line", [ASKED, reply("m1", "Done.")], "no-line"],
  ["the line followed by more text", [ASKED, reply("m1", `${LINE}\nOne more thing.`)], "no-line"],
  ["another press's line", [ASKED, reply("m1", "Handoff current press-0")], "no-line"],
  ["the line from a subagent", [ASKED, reply("s", LINE, "end_turn", { isSidechain: true })], "pending"],
  ["an API error", [ASKED, reply("e", LINE, "end_turn", { isApiErrorMessage: true })], "no-line"],
  ["an interrupt", [ASKED, prompt("[Request interrupted by user]", { interruptedMessageId: "m1", uuid: "u", timestamp: "2026-01-01T00:00:00Z" })], "no-line"],
  ["a synthetic record after the line", [...CONFIRMED, { type: "assistant", message: { id: "x", model: "<synthetic>", content: [] } }], "confirmed"],
  ["the /compact command's records after the line", [...CONFIRMED, ...commandRecords], "confirmed"],
  ["a message before the line", [ASKED, queuedCommand, reply("m1", LINE)], "confirmed"],
  ["a prompt after the line", [...CONFIRMED, prompt("also do this")], "outdated"],
  ["a queued message taken up after the line", [...CONFIRMED, queuedCommand], "outdated"],
  ["an answer or tool result after the line", [...CONFIRMED, toolResult], "outdated"],
  ["a tool call after the line", [...CONFIRMED, toolCall], "outdated"],
  ["a turn a Stop hook continues, before its next reply", [...CONFIRMED, ...stopHook], "pending"],
  ["a turn a Stop hook continues", [...CONFIRMED, ...stopHook, reply("m3", "continued")], "no-line"],
  ["a Stop hook, then the line again", [...CONFIRMED, ...stopHook, AGAIN], "confirmed"],
  ["a queued message dequeued, before its prompt record", [...CONFIRMED, enqueue, queueTook("dequeue")], "outdated"],
  ["a queued message removed, before its prompt record", [...CONFIRMED, enqueue, queueTook("remove", "and this")], "outdated"],
  ["a queued message given back unsent", [...CONFIRMED, enqueue, queueTook("popAll", "and this")], "confirmed"],
  ["a task report taken from the queue", [...CONFIRMED, queueTook("enqueue", report), queueTook("dequeue")], "confirmed"],
  ["a shell line of the person", [...CONFIRMED, shellLine], "outdated"],
  ["the line again after a prompt", [...CONFIRMED, prompt("also do this"), AGAIN], "outdated"],
  ["the line again after a message was taken from the queue", [...CONFIRMED, enqueue, queueTook("dequeue"), AGAIN], "outdated"],
  ["the line again after a shell line", [...CONFIRMED, shellLine, AGAIN], "outdated"],
  ["the line again after an answer", [...CONFIRMED, askCall, answer, AGAIN], "outdated"],
  ["the line again after a skill command", [...CONFIRMED, skill, AGAIN], "outdated"],
  ["the line again after a pasted reminder", [...CONFIRMED, pasted("system-reminder"), AGAIN], "outdated"],
  ["the line again after a pasted task report", [...CONFIRMED, pasted("task-notification"), AGAIN], "outdated"],
  ["the line again after a message that starts with a harness tag", [...CONFIRMED, typedTag, AGAIN], "outdated"],
  ["the line again after a user record of no known shape", [...CONFIRMED, { type: "user", message: {} }, AGAIN], "outdated"],
  ["the line again after another tool's result with answers", [...CONFIRMED, toolCall, otherAnswers, AGAIN], "confirmed"],
  ["a meta record", [...CONFIRMED, prompt("Caveat", { isMeta: true })], "confirmed"],
  ["a task report Claude Code wrote", [...CONFIRMED, taskReport], "confirmed"],
  ["a hook's success note and records without conversation", [...CONFIRMED, attached("hook_success"), ...bookkeeping], "confirmed"],
  ["the line again after an attachment of no known kind", [...CONFIRMED, attached("something_new"), AGAIN], "outdated"],
  ["the line again after a record type of no known kind", [...CONFIRMED, { type: "something-new" }, AGAIN], "outdated"],
  ["the line again after a refused tool", [...CONFIRMED, toolCall, refusedResult, AGAIN], "outdated"],
  ["the line again after a /model command", [...CONFIRMED, modelCommand, AGAIN], "outdated"],
  ["the line again after a prompt that begins with /compact's tags", [...CONFIRMED, prompt("<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>\nplease"), AGAIN], "outdated"],
  ["the line again after an approved plan", [...CONFIRMED, planCall, planResult, AGAIN], "outdated"],
  ["the line again after a tool result that brings text", [...CONFIRMED, toolCall, resultWithText, AGAIN], "outdated"],
  ["the line again after the agent's own tool call", [...CONFIRMED, toolCall, toolResult, AGAIN], "confirmed"],
  ["a message still queued", [...CONFIRMED, enqueue], "queued"],
  ["a compaction since the mark", [...CONFIRMED, boundary, ...commandRecords], "compacted"],
];

async function session(content: string): Promise<{ home: string; read: (pressId?: string, from?: number) => Promise<string> }> {
  const home = await mkdtemp(join(tmpdir(), "compact-proof-"));
  await mkdir(join(home, "projects", "p"), { recursive: true });
  await writeFile(join(home, "projects", "p", `${SESSION}.jsonl`), content);
  const reader = createCommandProofReader(home);
  return { home, read: async (pressId, from = 0) => (await reader.compact(SESSION, from, pressId)).state };
}

const lines = (records: readonly object[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

void test("the conversation after the mark says whether a press's handoff is still confirmed", async (context) => {
  for (const [name, records, state] of CASES) {
    await context.test(name, async () => {
      const { home, read } = await session(lines(records));
      try {
        assert.equal(await read("press-1"), state);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  }
});

void test("a conversation that cannot be read to its end is never read as nothing came after", async () => {
  const whole = lines(CONFIRMED);
  for (const [content, from] of [[`${whole}{"type":"us`, 0], [`${whole}not json\n`, 0], [whole, Buffer.byteLength(whole) + 1]] as const) {
    const { home, read } = await session(content);
    try {
      assert.equal(await read("press-1", from), "unreadable");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
});

void test("an aborted read stops and names no state", async () => {
  const { home } = await session(lines(CONFIRMED));
  try {
    await assert.rejects(createCommandProofReader(home).compact(SESSION, 0, "press-1", AbortSignal.abort()), { name: "AbortError" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

void test("a session ID of another shape is refused before any file is looked for", async () => {
  const { home } = await session(lines(CONFIRMED));
  try {
    await assert.rejects(createCommandProofReader(home).compact(`../p/${SESSION}`, 0, "press-1"), /invalid shape/u);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

void test("the mark is the end of the last whole line, and reading starts there", async () => {
  const before = lines([boundary, ...CONFIRMED]);
  const { home, read } = await session(`${before}{"half`);
  try {
    const reader = createCommandProofReader(home);
    assert.equal(await reader.mark(SESSION), Buffer.byteLength(before));
    await writeFile(join(home, "projects", "p", `${SESSION}.jsonl`), before);
    assert.equal(await read(undefined, Buffer.byteLength(before)), "pending");
    assert.equal(await read(undefined), "compacted");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
