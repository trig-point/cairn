#!/usr/bin/env node
// A publisher that answers like the real one and then stays alive, as a warm-up thread can keep it.
// FAKE_PUBLISHER_MODE: "written" (audit line, then reply), "reply-then-audit" (audit line on a later tick),
// "split-audit" (audit line in two stderr writes around the reply), "named" (a topic naming receipt), "refusal", "silent" (never answers), or
// "budget" (refuses with the budget it was given and its own process start time).
// For the AIDB research_rule_claim tool: FAKE_RULE_RECORD (JSONL of every request), FAKE_RULE_RESULT (the reply
// text) and FAKE_RULE_MODE ("crash", "silent", "error", or any other value, such as "reply", to answer).
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

type CapturedReply = Readonly<{ isError: boolean; text: string; stderr: string }>;
const fixture = JSON.parse(readFileSync(new URL("./fixtures/corpus-publisher-replies.json", import.meta.url), "utf8")) as Readonly<{
  cases: ReadonlyArray<Readonly<{ name: string; reply: CapturedReply }>>;
}>;
const mode = process.env.FAKE_PUBLISHER_MODE ?? "written";
const written = fixture.cases.find((entry) => entry.name === "write")?.reply;
if (written === undefined) throw new Error("the fixture has no write case");

setInterval(() => undefined, 60_000);
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const request = JSON.parse(line) as { id?: number; method: string; params?: { name?: string } };
  const recordPath = process.env.FAKE_RULE_RECORD;
  if (recordPath !== undefined) {
    appendFileSync(recordPath, `${JSON.stringify({ ...request, pid: process.pid, databasePath: process.env.CAIRN_RUN_DB })}\n`);
  }
  if (request.id === undefined) continue;
  if (request.method === "initialize") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { serverInfo: { version: "lingering" } } })}\n`);
    continue;
  }
  if (mode === "silent") continue;
  if (request.params?.name === "research_rule_claim") {
    if (process.env.FAKE_RULE_MODE === "crash") process.exit(9);
    if (process.env.FAKE_RULE_MODE === "silent") continue;
    const text = process.env.FAKE_RULE_RESULT;
    if (text === undefined) throw new Error("FAKE_RULE_RESULT is required");
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id,
      result: { content: [{ type: "text", text }], isError: process.env.FAKE_RULE_MODE === "error" } })}\n`);
    continue;
  }
  if (mode === "named") {
    const receipt = { topicId: "11111111-1111-4111-8111-111111111111", alreadyRecorded: false };
    process.stderr.write(`[cairn-mcp audit] ${JSON.stringify({ tool: "knowledge_name_topic", outcome: "knowledge-topic-named", receipt })}\n`);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id,
      result: { isError: false, content: [{ type: "text", text: JSON.stringify(receipt) }], structuredContent: receipt } })}\n`);
    continue;
  }
  const reply = mode === "refusal"
    ? { isError: true, text: "[ALREADY_EXISTS] a document already exists at that path", stderr: "" }
    : mode === "budget"
      ? { isError: true, text: `[BUDGET] ${String(process.env.CAIRN_PUBLISHER_BUDGET_MS)} ${String(performance.timeOrigin)}`, stderr: "" }
      : written;
  const answer = `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { isError: reply.isError, content: [{ type: "text", text: reply.text }] } })}\n`;
  if (mode === "reply-then-audit") {
    process.stdout.write(answer, () => setTimeout(() => process.stderr.write(reply.stderr), 50));
  } else if (mode === "split-audit") {
    const half = Math.floor(reply.stderr.length / 2);
    process.stderr.write(reply.stderr.slice(0, half));
    process.stdout.write(answer, () => setTimeout(() => process.stderr.write(reply.stderr.slice(half)), 50));
  } else {
    process.stderr.write(reply.stderr);
    process.stdout.write(answer);
    if (mode === "late-cache-write") {
      const cache = process.env.FAKE_PUBLISHER_CACHE_PATH;
      if (cache === undefined) throw new Error("the late cache writer has no cache path");
      const writeWhenReleased = (): void => {
        if (!existsSync(join(cache, "release-write"))) {
          setImmediate(writeWhenReleased);
          return;
        }
        writeFileSync(join(cache, "late-model-file"), "");
        const writePidWhenReleased = (): void => {
          if (!existsSync(join(cache, "release-pid-write"))) {
            setImmediate(writePidWhenReleased);
            return;
          }
          writeFileSync(join(cache, "late-model-file"), String(process.pid));
        };
        setImmediate(writePidWhenReleased);
      };
      setImmediate(writeWhenReleased);
    }
  }
}
