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

void test("a trigger-gated task is refused with guidance to Known issues", async () => {
  const document = tasksFile([]).replace('"gate":null', '"gate":null,"waitsFor":"Trigger: adoption"');
  const result = await check(["check", "-"], document);
  assert.equal(result.exitCode, 4);
  assert.match(result.stderr[0]!, /task 1\.1.*Known issues/u);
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

void test("with --base a changed keel needs a log line added since that base", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-keel-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const tasks = join(directory, "tasks.md");
  await writeFile(tasks, tasksFile(["1.1"]));
  const committed = new Map([["tasks.md", tasksFile([])]]);
  const against = async (ref: string, failure?: object) => {
    const stderr: string[] = [];
    const git = (args: string[], cwd: string): Promise<string> => {
      assert.equal(cwd, directory);
      if (failure !== undefined) return Promise.reject(Object.assign(new Error("git failed"), failure));
      if (args[0] === "merge-base") return Promise.resolve("abc\n");
      if (args[0] === "ls-tree") return Promise.resolve([...committed.keys()].join("\0"));
      return Promise.resolve(committed.get(args[1]!.replace("abc:./", ""))!);
    };
    const exitCode = await runKeelCommand(["check", tasks, "--base", ref], { environment: {}, stdin: Readable.from([]), print: () => {}, warn: line => stderr.push(line), git });
    return { exitCode, stderr };
  };
  const refused = await against("main");
  assert.equal(refused.exitCode, 4);
  assert.match(refused.stderr[1]!, /^- \d{4}-\d{2}-\d{2} \| 1\.2 \| dependency \| <reason> \| <words>$/u);
  await writeFile(join(directory, "keel-log.md"), `${refused.stderr[1]!.replace("<reason>", "review").replace("<words>", "Order found in review.")}\n`);
  assert.equal((await against("main")).exitCode, 0);
  assert.deepEqual(await against("no-such-ref", { stderr: "fatal: Not a valid object name no-such-ref\n" }),
    { exitCode: 1, stderr: ["cairn: cannot compare with --base no-such-ref: fatal: Not a valid object name no-such-ref"] });
  assert.deepEqual(await against("main", { code: "ENOENT" }), { exitCode: 1, stderr: ["cairn: git is not installed or not on PATH"] });
});

void test("without --base a malformed keel-log.md beside the file is refused", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-keel-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "tasks.md"), tasksFile(["1.1"]));
  await writeFile(join(directory, "keel-log.md"), "# Log\n- a note\n");
  assert.deepEqual(await check(["check", join(directory, "tasks.md")]),
    { exitCode: 4, stdout: [], stderr: ['cairn: keel-log.md line 2 is not "- YYYY-MM-DD | tasks | what | reason | words"'] });
});

void test("a section named by a catch-all word exits 4 and names the heading's line, from a file and from stdin", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-keel-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const document = tasksFile(["1.1"]).replace("# Tasks\n\n", "# Tasks\n\n## 1. The rest\n\n");
  await writeFile(join(directory, "tasks.md"), document);
  const refusal = { exitCode: 4, stdout: [], stderr: ['cairn: line 3: section "The rest" names no work; move each open ticket to the section of its work'] };
  assert.deepEqual(await check(["check", join(directory, "tasks.md")]), refusal);
  assert.deepEqual(await check(["check", "-"], document), refusal);
});
