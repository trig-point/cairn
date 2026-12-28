import assert from "node:assert/strict";
import test from "node:test";
import { runKeelLogGuard } from "./keel-log.mts";

const keel = (ids: readonly string[]) =>
  `${ids.map((id) => `- [ ] ${id} Title`).join("\n")}\n\n## Keel\n\n\`\`\`json keel\n${JSON.stringify({ version: 1, tasks: ids.map((task) => ({ task, ticket: null, noPr: null, dependsOn: [], complexity: null, gate: null })) })}\n\`\`\`\n`;
const base = "a".repeat(40);
const head = "b".repeat(40);
const path = "openspec/changes/example/tasks.md";

function guard(headFiles: Record<string, string>, eventName = "pull_request") {
  const files = new Map([[base, new Map([[path, keel(["1.1"])]])], [head, new Map(Object.entries(headFiles))]]);
  const event = eventName === "push" ? {} : { pull_request: { base: { sha: base }, head: { sha: head } } };
  return runKeelLogGuard({
    eventPath: "event.json", eventName, date: "2026-12-23", read: () => JSON.stringify(event),
    git: (args) => {
      if (args[0] === "merge-base") return `${base}\n`;
      if (args[0] === "diff") return [...Object.keys(headFiles), "openspec/changes/archive/old/tasks.md", ""].join("\0");
      if (args[0] === "ls-tree") return files.get(args[3]!)!.has(args.at(-1)!) ? args.at(-1)! : "";
      const [revision, file] = args[1]!.split(":");
      return files.get(revision!)!.get(file!)!;
    },
  });
}

void test("a pull request that adds a task needs its log line, and a push passes", () => {
  const grown = { [path]: keel(["1.1", "1.2"]) };
  assert.deepEqual(guard(grown), [`${path}:`, "keel-log.md needs these lines:", "- 2026-12-23 | 1.2 | added | <reason> | <words>", "added: a task new to the plan",
    "Reasons:", "split: one task became several", "operator: the owner asked for it", "bug: a bug called for it", "review: a review found it",
    "missed: planning overlooked it", "moved: it came from another project's plan", "urgent: it cannot wait for its turn", "shared-files: it touches the same files as running work", "other: anything else"]);
  assert.deepEqual(guard({ ...grown, "openspec/changes/example/keel-log.md": "- 2026-12-23 | 1.2 | added | missed | Planning skipped it.\n" }), []);
  assert.equal(guard(grown, "push"), null);
});

void test("a checkbox row with no entry in the block is refused with the reader's line and reason", () => {
  const rowOnly = keel(["1.1"]).replace("\n\n## Keel", "\n- [ ] 1.2 Title\n\n## Keel");
  assert.deepEqual(guard({ [path]: rowOnly }), [`${path}:`, "the keel cannot be read: row-without-task at line 2, task 1.2: a checkbox row has no task in the block"]);
});

void test("a pull request that changes only a log is refused for a bad line, and passes without a new one", () => {
  const log = "openspec/changes/example/keel-log.md";
  assert.deepEqual(guard({ [log]: "# Log\n\n- 2026-12-23 | 1.1 | stalled | bgu | Waiting.\n" }),
    [`${log}:`, 'keel-log.md line 3 is not "- YYYY-MM-DD | tasks | what | reason | words"']);
  assert.deepEqual(guard({ [log]: "- 2026-12-23 | 1.1 | stalled | bug | Waiting.\n" }), []);
});

void test("a changed plan with a section named by a date is refused with the heading's line", () => {
  const dated = `## 1. Added on Dec 19\n\n${keel(["1.1"])}`;
  assert.deepEqual(guard({ [path]: dated }),
    [`${path}:`, 'line 1: section "Added on Dec 19" is named by a date or a catch-all word. Put each open ticket into the section of the work it is part of.']);
});
