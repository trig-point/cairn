import assert from "node:assert/strict";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { test } from "node:test";
import { diffFacts } from "../src/risk/diff-facts.ts";
import { readPullFiles } from "../src/risk/index.ts";

const headSha = "a".repeat(40);
const other = "b".repeat(40);
const target = { repository: "owner/name", pr: 7, base: "main", headSha };
const pull = "repos/owner/name/pulls/7";
const page = (number: number) => `${pull}/files?per_page=100&page=${number}`;
const compared = `repos/owner/name/compare/main...${headSha}`;
const metadata = (changed_files: number, head = headSha) => ({ head: { sha: head }, base: { sha: other, ref: "main" }, changed_files });
const file = (filename: string, additions = 1, deletions = 0, status = "modified") =>
  ({ filename, additions, deletions, status, contents_url: `${GITHUB_API_ORIGIN}/repos/owner/name/contents/x?ref=${headSha}` });
const comparison = (files: unknown[], status = "ahead", last = headSha) =>
  ({ status, total_commits: 1, commits: [{ sha: last }], merge_base_commit: { sha: status === "behind" ? headSha : other }, files });
const request = (routes: Record<string, unknown>) => (route: string): Promise<unknown> =>
  Object.hasOwn(routes, route) ? Promise.resolve(routes[route]) : Promise.reject(new Error(`Unexpected request ${route}`));
const many = (count: number) => Array.from({ length: count }, (_, index) => file(`src/file-${index}.ts`));
const atCap = { [compared]: comparison(many(300)) };
const missing = async (routes: Record<string, unknown>, change: Parameters<typeof readPullFiles>[0] = target) => {
  const reading = await readPullFiles(change, request(routes));
  return reading.read ? "read" : reading.missing;
};

void test("a failed second page at 300 files is missing, not a smaller change", async () => {
  assert.equal(await missing({ ...atCap, [pull]: metadata(300), [page(1)]: many(100) }), "files-page");
});

void test("another head at 300 files is its own missing answer", async () => {
  assert.equal(await missing({ ...atCap, [pull]: metadata(300, other) }), "head");
});

void test("the page limit is its own missing answer", async () => {
  assert.equal(await missing({ ...atCap, [pull]: metadata(3000) }), "page-limit");
});

void test("300 files are read from the paged list of the pull request", async () => {
  const files = many(301);
  const reading = await readPullFiles(target, request({
    ...atCap, [pull]: metadata(301), [page(1)]: files.slice(0, 100), [page(2)]: files.slice(100, 200),
    [page(3)]: files.slice(200, 300), [page(4)]: files.slice(300),
  }));
  assert.equal(reading.read && reading.files.length, 301);
});

void test("a list that changes while it is read is missing", async () => {
  let asked = 0;
  const answer = (route: string) => Promise.resolve(route === compared ? comparison(many(300))
    : route === pull ? metadata(asked++ === 0 ? 1 : 2) : [file("src/a.ts")]);
  const reading = await readPullFiles(target, answer);
  assert.deepEqual(reading, { read: false, missing: "changed" });
});

void test("a commit that is no longer the head is read by comparing it", async () => {
  assert.equal(await missing({ [compared]: comparison([file("src/a.ts")], "diverged") }), "read");
});

void test("a comparison that ends at another commit is missing", async () => {
  assert.equal(await missing({ [compared]: comparison([file("src/a.ts")], "ahead", other) }), "answer-commit");
});

void test("a long range is checked by asking for its last commit", async () => {
  const long = { ...comparison([file("src/a.ts")], "ahead", other), total_commits: 251 };
  assert.equal(await missing({ [compared]: long, [`${compared}?per_page=1&page=251`]: { commits: [{ sha: headSha }] } }), "read");
});

void test("a commit already in the base is not a tiny change", async () => {
  for (const status of ["behind", "identical"]) {
    const answer = { ...comparison([], status), merge_base_commit: { sha: headSha } };
    assert.equal(await missing({ [compared]: answer, [pull]: metadata(1, other) }), "in-base");
  }
});

void test("a commit already in the base is read from the pull request it heads", async () => {
  assert.equal(await missing({ [compared]: comparison([], "behind"), [pull]: metadata(1), [page(1)]: [file("src/a.ts")] }), "read");
});

void test("an empty file list is missing", async () => {
  assert.equal(await missing({ [compared]: comparison([]) }), "empty");
});

void test("without a named base the pull request gives it", async () => {
  assert.equal(await missing({ [pull]: metadata(1), [compared]: comparison([file("src/a.ts")]) }, { ...target, base: undefined }), "read");
});

void test("without a number the one open pull request at the commit gives the base", async () => {
  const open = { number: 7, state: "open", head: { sha: headSha } };
  const unnamed = { ...target, pr: undefined, base: undefined };
  const routes = { [pull]: metadata(1), [compared]: comparison([file("src/a.ts")]) };
  const at = (pulls: unknown[]) => ({ ...routes, [`repos/owner/name/commits/${headSha}/pulls?per_page=100`]: pulls });
  const reading = await readPullFiles(unnamed, request(at([open, { ...open, number: 8, state: "closed" }])));
  assert.equal(reading.read && reading.pr, 7);
  for (const pulls of [[], [open, { ...open, number: 8 }], [{ ...open, head: { sha: other } }]]) {
    assert.equal(await missing(at(pulls), unnamed), "no-base");
  }
});

void test("a change that lines do not count is flagged", () => {
  assert.equal(diffFacts([file("src/a.ts")]).linesNotCounted, false);
  assert.equal(diffFacts([file("src/a.ts"), file("logo.png", 0, 0)]).linesNotCounted, true);
});

void test("a moved submodule is flagged although it counts two lines", async () => {
  const moved = { ...file("vendor/lib", 1, 1), patch: `@@ -1 +1 @@\n-Subproject commit ${other}\n+Subproject commit ${headSha}` };
  const reading = await readPullFiles(target, request({ [compared]: comparison([moved]) }));
  assert.ok(reading.read);
  assert.equal(diffFacts(reading.files).linesNotCounted, true);
});

void test("two manifest lines beside 900 lockfile lines are 2 hand-written lines", () => {
  const facts = diffFacts([file("package.json", 1, 1), file("pnpm-lock.yaml", 450, 450)]);
  assert.deepEqual([facts.lines, facts.files, facts.ci], [2, 2, 1]);
});

void test("Markdown that instructs an agent is not documentation", () => {
  const instructions = ["docs/AGENTS.md", "CLAUDE.md", "a/SKILL.md", "skills/x.md", "commands/x.md", "agents/x.md",
    "hooks/x.md", "rules/x.md", "openspec/changes/x.md"];
  assert.equal(diffFacts(instructions.map((name) => file(name))).docs, 0);
  assert.equal(diffFacts(["README.md", "docs/a.mdx", "notes.txt"].map((name) => file(name))).docs, 1);
});
