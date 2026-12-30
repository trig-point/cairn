import assert from "node:assert/strict";
import test from "node:test";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";
import { userNotes } from "./release-notes.mts";

void test("release notes omit conventional commit prefixes from pull request titles", () => {
  const types = ["feat", "fix", "refactor", "perf", "test", "docs", "chore", "ci", "build", "style", "revert"];
  const pulls = types.map((type, index) => ({ number: index + 1, title: `${type}${index % 2 ? "(web/ui)!" : ""}: Visible change ${index} (CAI-123)` }));
  const repository = Object.fromEntries(pulls.map((pull) => [`p${pull.number}`, { body: "", changedFiles: 1, files: { nodes: [{ path: "packages/cli/src/a.ts" }] } }]));
  const webRoot = `${GITHUB_WEB_ORIGIN}/example/project`;
  const notes = userNotes(pulls, { repository: "example/project", webRoot, compare: { label: "compare", url: `${webRoot}/compare` }, command: () => JSON.stringify({ data: { repository } }), report: () => {} });
  assert.ok(notes);
  for (const [index, pull] of pulls.entries()) assert.ok(notes.includes(`- Visible change ${index} ([#${pull.number}](`), pull.title);
});
