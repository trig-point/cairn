import assert from "node:assert/strict";
import { test } from "node:test";
import { checkChangedKeels } from "./ci-keel-check.mts";
import { selectPackages, selectPlatforms, selectionOutputs, type WorkspacePackage } from "./ci-package-selection.mts";

void test("changed plans must have valid keel entries while deleted and archived plans are skipped", async () => {
  const path = "openspec/changes/example/tasks.md";
  const paths = [path, "openspec/changes/deleted/tasks.md", "openspec/changes/archive/old/tasks.md"];
  const row = "- [ ] 1.1 Work";
  const document = (tasks: object[]) => `# Tasks\n\n${row}\n\n## Keel\n\n\`\`\`json keel\n${JSON.stringify({ version: 1, tasks })}\n\`\`\`\n`;
  const entry = { task: "1.1", ticket: null, noPr: null, dependsOn: [], complexity: null, gate: null };
  const read = (content: string) => (file: string) => file === path ? content : file.includes("archive/") ? document([]) : undefined;
  await assert.rejects(checkChangedKeels(paths, read(document([]))), /row-without-task/u);
  await checkChangedKeels(paths, read(document([entry])));
  const packages: WorkspacePackage[] = [{ name: "@cairn/contract", directory: "packages/contract", dependencies: [] }];
  assert.deepEqual(selectionOutputs(paths, selectPackages(paths, packages)), selectionOutputs([path], selectPackages([path], packages)));
  assert.deepEqual(selectPackages([path], packages).packages, []);
  assert.deepEqual(selectPlatforms([path]), { windows: false, macos: false });
});
