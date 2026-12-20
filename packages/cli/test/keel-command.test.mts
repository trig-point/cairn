import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { runKeelCommand } from "../src/keel-command.ts";

const entry = (task: string, dependsOn: readonly string[], ticket: string | null = null) => ({ task, ticket, noPr: null, dependsOn, complexity: null, gate: null });
const tasksFile = (dependsOn: readonly string[], firstTicket: string | null = null, firstId = "1.1") =>
  `# Tasks\n\n- [ ] 1.1 A\n- [ ] 1.2 B\n\n## Keel\n\n\`\`\`json keel\n${JSON.stringify({ version: 1, tasks: [entry(firstId, [], firstTicket), entry("1.2", dependsOn)] })}\n\`\`\`\n`;

async function check(args: readonly string[], input = "") {
  const stdout: string[] = [], stderr: string[] = [];
  const exitCode = await runKeelCommand(args, { environment: {}, stdin: Readable.from([input]), print: line => stdout.push(line), warn: line => stderr.push(line) });
  return { exitCode, stdout, stderr };
}

void test("a valid tasks.md path exits 0 with the task and ready counts", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-keel-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "tasks.md"), tasksFile(["1.1"]));
  assert.deepEqual(await check(["check", join(directory, "tasks.md")]), { exitCode: 0, stdout: ["Valid: 2 tasks, 1 ready"], stderr: [] });
});

void test("stdin without a keel block exits 3 and points at the conversion", async () => {
  assert.deepEqual(await check(["check", "-"], "# Tasks\n\n- [ ] 1.1 A\n"),
    { exitCode: 3, stdout: [], stderr: ["cairn: no keel block; convert this file to a json keel block first"] });
});

void test("a rejected block exits 4 with the reason and the offending task", async () => {
  assert.deepEqual(await check(["check", "-"], tasksFile(["1.9"])),
    { exitCode: 4, stdout: [], stderr: ["cairn: unknown-dependency at task 1.2: 1.9 is not a task"] });
});

void test("a ticketed task counts as unknown, since check reads no ticket state", async () => {
  assert.deepEqual(await check(["check", "-"], tasksFile(["1.1"], "CAI-1")),
    { exitCode: 0, stdout: ["Valid: 2 tasks, 0 ready, 1 ticket state unknown"], stderr: [] });
});

void test("a rejection stays on one line when the block's task ID holds a line separator", async () => {
  for (const separator of ["\n", "\r", "\u2028", "\u2029", "\u0085", "\v", "\f"]) {
    const result = await check(["check", "-"], tasksFile([], null, `1.1${separator}X`));
    assert.equal(result.exitCode, 4);
    assert.equal(result.stderr.length, 1);
    assert.doesNotMatch(result.stderr[0]!, /[\n\r\u2028\u2029\u0085\v\f]/u, JSON.stringify(separator));
  }
});
