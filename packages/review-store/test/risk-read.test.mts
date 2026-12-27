import assert from "node:assert/strict";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { test } from "node:test";
import { diffFacts } from "../src/risk/diff-facts.ts";
import { readPullFiles } from "../src/risk/index.ts";

const headSha = "a".repeat(40);
const tip = "b".repeat(40);
const target = { repository: "owner/name", pr: 7, headSha };
const pull = "repos/owner/name/pulls/7";
const page = (number: number) => `${pull}/files?per_page=100&page=${number}`;
const metadata = (changed_files: number, head = headSha) => ({ head: { sha: head }, base: { sha: tip }, changed_files });
const file = (filename: string, additions = 1, deletions = 0, status = "modified") =>
  ({ filename, additions, deletions, status, contents_url: `${GITHUB_API_ORIGIN}/repos/owner/name/contents/x?ref=${headSha}` });
const request = (routes: Record<string, unknown>) => (route: string): Promise<unknown> =>
  Object.hasOwn(routes, route) ? Promise.resolve(routes[route]) : Promise.reject(new Error(`Unexpected request ${route}`));
const full = Array.from({ length: 100 }, (_, index) => file(`src/file-${index}.ts`));

void test("a failed second page is missing, not a smaller change", async () => {
  assert.deepEqual(await readPullFiles(target, request({ [pull]: metadata(101), [page(1)]: full })),
    { read: false, missing: "files-page" });
});

void test("the page limit is its own missing answer", async () => {
  assert.deepEqual(await readPullFiles(target, request({ [pull]: metadata(3000) })), { read: false, missing: "page-limit" });
});

void test("another commit at the head is its own missing answer", async () => {
  assert.deepEqual(await readPullFiles(target, request({ [pull]: metadata(1, tip) })), { read: false, missing: "head" });
});

void test("a list that changes while it is read is missing", async () => {
  let asked = 0;
  const answer = (route: string) => Promise.resolve(route === pull ? metadata(asked++ === 0 ? 1 : 2) : [file("src/a.ts")]);
  assert.deepEqual(await readPullFiles(target, answer), { read: false, missing: "changed" });
});

void test("a branch behind main is compared from its merge base", async () => {
  const removed = file("src/gone.ts", 0, 4, "removed");
  const reading = await readPullFiles(target, request({
    [pull]: metadata(1), [page(1)]: [removed],
    [`repos/owner/name/compare/${tip}...${headSha}`]: { merge_base_commit: { sha: "c".repeat(40) }, files: [removed] },
  }));
  assert.equal(reading.read, true);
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
