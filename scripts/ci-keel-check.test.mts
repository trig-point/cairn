import assert from "node:assert/strict";
import { test } from "node:test";
import { checkChangedKeels } from "./ci-keel-check.mts";

void test("changed plans must have valid keel entries while deleted and archived plans are skipped", async () => {
  const path = "openspec/changes/example/tasks.md";
  const paths = [path, "openspec/changes/deleted/tasks.md", "openspec/changes/archive/old/tasks.md"];
  const row = "- [ ] 1.1 Work";
  const document = (tasks: object[]) => `# Tasks\n\n${row}\n\n## Keel\n\n\`\`\`json keel\n${JSON.stringify({ version: 1, tasks })}\n\`\`\`\n`;
  const entry = { task: "1.1", ticket: null, noPr: null, dependsOn: [], complexity: null, gate: null };
  const read = (content: string) => (file: string) => file === path ? content : file.includes("archive/") ? document([]) : undefined;
  assert.deepEqual(await checkChangedKeels(paths, read(document([]))), [
    `${path}: row-without-task at line 3, task 1.1: a checkbox row has no task in the block`,
  ]);
  assert.deepEqual(await checkChangedKeels(paths, read(document([entry]))), []);
});

void test("all invalid changed plans report their locations and a missing block gives the CLI guidance", async () => {
  const paths = ["openspec/changes/first/tasks.md", "openspec/changes/second/tasks.md"];
  const invalid = '# Tasks\n\n- [ ] 1.1 Work\n\n## Keel\n\n```json keel\n{"version":1,"tasks":[]}\n```\n';
  const findings = await checkChangedKeels(paths, (path) => path === paths[0] ? invalid : "# Tasks\n");
  assert.deepEqual(findings, [
    `${paths[0]}: row-without-task at line 3, task 1.1: a checkbox row has no task in the block`,
    `${paths[1]}: no keel block; convert this file to a json keel block first`,
  ]);
});
