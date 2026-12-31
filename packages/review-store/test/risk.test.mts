import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { openReviewHistory, openReviewRoundWriter } from "../src/index.ts";
import { diffFacts } from "../src/risk/diff-facts.ts";
import { parseRiskModel, readPullFiles, readRisk, riskScore } from "../src/risk/index.ts";
import type { ReviewRoundInput } from "../src/round/index.ts";
import { loadSql } from "./support.mts";

const rows = [
  [79, 4, 1, 0.935937, 0.303797, 0, 0.088608, 0, 0, 8, 2, 0.35567017],
  [274, 9, 2, 0.834004, 0.30292, 0, 0.062044, 0.222222, 0, 49, 4, 0.46776338],
  [672, 11, 5, 0.655485, 0.330357, 0.008929, 0.748512, 0, 1, 3, 2, 0.36081395],
  [175, 9, 4, 0.88067, 1, 0, 0.377143, 0, 0, 0, 0, 0.12674484],
  [28, 18, 2, 0.793687, 0.857143, 0, 0.142857, 0.777778, 0, 12, 2, 0.07787229],
  [754, 10, 6, 0.679675, 0.224138, 0, 0.111406, 0.4, 1, 66, 6, 0.70476343],
  [31, 3, 1, 0.9629, 0.612903, 0, 0.16129, 0, 0, 0, 0, 0.14634967],
  [91, 3, 1, 0.707358, 0.758242, 0, 0.131868, 0, 0, 14, 1, 0.21032821],
  [63, 4, 2, 0.821713, 0.793651, 0, 0.111111, 0, 0, 3, 1, 0.20233621],
  [83, 2, 1, 0.994863, 0.542169, 0, 0.096386, 0, 0, 4, 1, 0.309100],
  [176, 6, 1, 0.546174, 0.318182, 0, 0.232955, 0, 0, 88, 3, 0.32644748],
  [128, 3, 1, 0.79936, 0.632813, 0, 0.125, 0, 0, 11, 1, 0.26969201],
  [182, 3, 2, 0.994737, 0.384615, 0, 0.021978, 0, 0, 1, 2, 0.46424832],
  [804, 11, 4, 0.714463, 0.258706, 0, 0.047264, 0.181818, 0, 122, 6, 0.63432175],
  [18, 1, 1, 0, 1, 0, 0.055556, 0, 0, 0, 0, 0.05556185],
  [28, 2, 1, 0.940286, 0.642857, 0, 0.214286, 0, 0, 7, 1, 0.18969077],
] as const;

// Same columns as the reference rows.
const missedByQuickPanel = [
  [77, 2, 1, 0.998905, 0.480519, 0, 0.441558, 0, 0, 13, 1, 0.23836134],
  [300, 9, 1, 0.861173, 0.44, 0, 0.066667, 0.333333, 0, 77, 3, 0.37733372],
  [139, 8, 2, 0.781834, 0.410072, 0.129496, 0.201439, 0, 0, 9, 5, 0.30883183],
  [386, 4, 1, 0.912443, 0.681347, 0, 0.160622, 0, 0, 62, 2, 0.38922229],
  [406, 4, 1, 0.716763, 0.487685, 0, 0.004926, 0.5, 0, 58, 1, 0.35804438],
  [558, 12, 1, 0.816814, 0.473118, 0, 0.268817, 0, 0, 52, 6, 0.39734180],
  [59, 5, 2, 0.668651, 0.644068, 0, 0.169492, 0, 0, 26, 3, 0.24259297],
  [79, 2, 1, 0.870188, 0.291139, 0, 0.341772, 0, 0, 80, 1, 0.31864374],
  [82, 8, 3, 0.704, 0.378049, 0, 0.256098, 0, 0, 20, 2, 0.28073484],
] as const;

const scoreOf = ([lines, files, areas, entropy, tests, docs, deleted, fresh, ci, prs30, hot60]: readonly number[]) =>
  riskScore({ lines: lines!, files: files!, areas: areas!, entropy: entropy!, tests: tests!, docs: docs!, deleted: deleted!,
    fresh: fresh!, ci: ci!, prs30: prs30!, hot60: hot60! });

void test("changes in which a quick panel missed a serious finding keep their scores", () => {
  // Six places, as a distance: the listed facts are themselves rounded to six.
  for (const row of missedByQuickPanel) assert.ok(Math.abs(scoreOf(row) - row[11]) < 5e-7, `${scoreOf(row)} is not ${row[11]}`);
});

void test("no change in which a quick panel missed a serious finding is under the no-review limit", () => {
  // The limit for "no review"; CAI-2874 gives it an owner.
  for (const row of missedByQuickPanel) assert.ok(scoreOf(row) >= 0.05, `${scoreOf(row)}`);
});

void test("the reference rows score to six places", () => {
  for (const row of rows) assert.equal(scoreOf(row).toFixed(6), row[11].toFixed(6));
});

void test("a model file with its facts in another order is refused", () => {
  const model = JSON.parse(readFileSync(new URL("../src/risk/model.json", import.meta.url), "utf8")) as { facts: string[] };
  assert.doesNotThrow(() => parseRiskModel(model));
  const [first, second, ...rest] = model.facts;
  assert.throws(() => parseRiskModel({ ...model, facts: [second, first, ...rest] }), /invalid/);
});

const captured = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
  fixtures: { input: ReviewRoundInput }[];
};
const base = captured.fixtures[0]!.input;
const at = "2026-12-01T00:00:00.000Z";
const headSha = "a".repeat(40);
const other = "b".repeat(40);

const answering = (files: Record<string, unknown>[]) => (route: string) => Promise.resolve(route.includes("/commits/") ? [{ number: 1 }] : {
  status: "ahead", total_commits: 1, commits: [{ sha: headSha }],
  files: files.map((file) => ({ status: "modified", additions: 1, deletions: 0, ...file })),
});
const scored = { repository: "owner/rounds", pr: 1, base: "main", headSha, at };

function store(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "review-risk-"));
  const databasePath = join(directory, "history.db");
  const sql = new DatabaseSync(databasePath);
  loadSql(sql, readFileSync(new URL("./revision-2.sql", import.meta.url), "utf8"),
    "INSERT INTO store_meta VALUES ('schema_revision', '2')");
  sql.close();
  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  const history = openReviewHistory({ databasePath, environment: {} });
  context.after(() => {
    writer.close();
    history.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const record = (pr: number, recordedAt: string, changedFiles: string[], label = `pr:${pr}`, repo = "Owner/Rounds",
    replaces?: string, extra: { unnumbered?: boolean; targetRef?: string } = {}) => {
    const result = writer.recordRound({ ...base, pr: extra.unnumbered ? undefined : pr, repo, correlationId: label,
      targetRef: extra.targetRef ?? `${label}-${recordedAt}`, changedFiles,
      ...(replaces === undefined ? {} : { supersedesRoundKey: replaces }) }, recordedAt);
    assert.ok(result.ok, JSON.stringify(result));
    return result.roundKey;
  };
  const read = async (files: Record<string, unknown>[], earlierNames?: readonly string[]) => {
    const reading = await readRisk({ ...scored, ...(earlierNames === undefined ? {} : { earlierNames }) }, answering(files), history);
    assert.ok(reading.read);
    return { prs30: reading.facts.prs30, hot60: reading.facts.hot60 };
  };
  return { record, read, history };
}

void test("a rename out of a folder counts the history of the old path", async (context) => {
  const { record, read } = store(context);
  record(2, "2026-11-20T00:00:00.000Z", ["src/old/worker.ts"]);
  assert.deepEqual(await read([{ filename: "src/new/worker.ts", previous_filename: "src/old/worker.ts", status: "renamed" }]),
    { prs30: 1, hot60: 1 });
});

void test("a later round, the same pull request, a sweep round and another repository change nothing", async (context) => {
  const { record, read } = store(context);
  record(2, at, ["src/worker.ts"]);
  record(1, "2026-11-20T00:00:00.000Z", ["src/worker.ts"]);
  record(3, "2026-11-20T00:00:00.000Z", ["src/worker.ts"], "backfill:owner/rounds#3:devin");
  record(4, "2026-11-20T00:00:00.000Z", ["src/worker.ts"], "pr:4", "other/elsewhere");
  record(5, "2026-11-20T00:00:00.000Z", ["src/worker.ts"], "pr:5", "Owner/Rounds", undefined, { targetRef: `main@${headSha}` });
  assert.deepEqual(await read([{ filename: "src/worker.ts" }]), { prs30: 0, hot60: 0 });
});

void test("pull requests count for 30 days and accepted high findings for 60", async (context) => {
  const { record, read } = store(context);
  record(2, "2026-10-15T00:00:00.000Z", ["src/worker.ts"]);
  record(3, "2026-09-15T00:00:00.000Z", ["src/older.ts"]);
  record(4, "2026-11-20T00:00:00.000Z", ["src/recent.ts"]);
  record(4, "2026-11-21T00:00:00.000Z", ["src/recent.ts"]);
  assert.deepEqual(await read([{ filename: "src/worker.ts" }, { filename: "src/older.ts" }, { filename: "src/recent.ts" }]),
    { prs30: 1, hot60: 2 });
});

void test("a correction replaces a round only when it was recorded before the scoring time", async (context) => {
  const { record, read } = store(context);
  const late = record(2, "2026-11-20T00:00:00.000Z", ["src/worker.ts"]);
  record(2, at, ["src/corrected.ts"], "pr:2-late", "Owner/Rounds", late);
  const early = record(3, "2026-11-20T00:00:00.000Z", ["src/worker.ts"]);
  record(3, "2026-11-21T00:00:00.000Z", ["src/corrected.ts"], "pr:3-early", "Owner/Rounds", early);
  assert.deepEqual(await read([{ filename: "src/worker.ts" }]), { prs30: 1, hot60: 1 });
});

const changed = [{ filename: "src/worker.ts" }];
const before = "2026-11-20T00:00:00.000Z";

void test("rounds recorded under an earlier name count like the repository's own", async (context) => {
  const { record, read } = store(context);
  record(2, before, ["src/worker.ts"], "pr:2", "owner/rounds-archive");
  assert.deepEqual(await read(changed), { prs30: 0, hot60: 0 });
  assert.deepEqual(await read(changed, ["Owner/Rounds-Archive"]), { prs30: 1, hot60: 1 });
});

void test("a number of an earlier name is not the same pull request as that number today", async (context) => {
  const { record, read } = store(context);
  record(1, before, ["src/worker.ts"], "old-1", "owner/rounds-archive");
  record(2, before, ["src/worker.ts"], "old-2", "owner/rounds-archive");
  record(2, before, ["src/worker.ts"], "new-2");
  assert.deepEqual(await read(changed, ["owner/rounds-archive"]), { prs30: 3, hot60: 1 });
});

void test("a correction without a number takes the replaced round's pull request and the first round's time", async (context) => {
  const { record, read } = store(context);
  const first = record(2, "2026-10-15T00:00:00.000Z", ["src/worker.ts"]);
  record(2, before, ["src/worker.ts"], "correction", "Owner/Rounds", first, { unnumbered: true });
  assert.deepEqual(await read(changed), { prs30: 0, hot60: 1 });
});

void test("a number that stands only in the round key counts", async (context) => {
  const { record, read } = store(context);
  record(9, before, ["src/worker.ts"], "unlabelled", "Owner/Rounds", undefined, { unnumbered: true, targetRef: "refs/pull/9/head" });
  assert.deepEqual(await read(changed), { prs30: 1, hot60: 1 });
});

void test("a spelling first recorded after the scoring time changes nothing", async (context) => {
  const { record, read } = store(context);
  record(2, before, ["src/worker.ts"], "pr:2", "rounds");
  record(3, at, ["src/worker.ts"], "pr:3", "other/rounds");
  assert.deepEqual(await read(changed), { prs30: 1, hot60: 1 });
});

void test("a round of another repository does not replace this one", async (context) => {
  const { record, read } = store(context);
  const own = record(2, before, ["src/worker.ts"]);
  record(3, "2026-11-21T00:00:00.000Z", ["src/worker.ts"], "pr:3", "other/elsewhere", own);
  assert.deepEqual(await read(changed), { prs30: 1, hot60: 1 });
});

void test("a closed store is not read as an empty history", async (context) => {
  const { history } = store(context);
  history.close();
  const reading = await readRisk(scored, answering([{ filename: "src/worker.ts" }]), history);
  assert.ok(!reading.read);
  assert.equal(reading.missing, "store");
});

const target = { repository: "owner/name", pr: 7, base: "main", headSha };
const pull = "repos/owner/name/pulls/7";
const page = (number: number) => `${pull}/files?per_page=100&page=${number}`;
const compared = `repos/owner/name/compare/main...${headSha}`;
const metadata = (changed_files: number, head = headSha) => ({ head: { sha: head }, base: { sha: other, ref: "main" }, changed_files });
const file = (filename: string, additions = 1, deletions = 0, status = "modified") =>
  ({ filename, additions, deletions, status, contents_url: `${GITHUB_API_ORIGIN}/repos/owner/name/contents/x?ref=${headSha}` });
const comparison = (files: unknown[], status = "ahead", last = headSha) =>
  ({ status, total_commits: 1, commits: [{ sha: last }], merge_base_commit: { sha: status === "behind" ? headSha : other }, files });
const request = (routes: Record<string, unknown>) => (route: string): Promise<unknown> => {
  if (Object.hasOwn(routes, route)) return Promise.resolve(routes[route]);
  if (route === `repos/owner/name/commits/${headSha}/pulls?per_page=100`) return Promise.resolve([{ number: target.pr }]);
  return Promise.reject(new Error(`Unexpected request ${route}`));
};
const many = (count: number) => Array.from({ length: count }, (_, index) => file(`src/file-${index}.ts`));
const atCap = { [compared]: comparison(many(300)) };
const missing = async (routes: Record<string, unknown>, change: Parameters<typeof readPullFiles>[0] = target) => {
  const reading = await readPullFiles(change, request(routes));
  return reading.read ? "read" : reading.missing;
};

void test("a failed second page at 300 files is missing, not a smaller change", async () => {
  assert.equal(await missing({ ...atCap, [pull]: metadata(300), [page(1)]: many(100) }), "files-page");
});

void test("a failed request keeps its cause in the answer", async () => {
  const reading = await readPullFiles(target, request({}));
  assert.ok(!reading.read && reading.missing === "comparison");
  assert.match(String(reading.cause), /Unexpected request/);
});

void test("a file page of another head is missing", async () => {
  const moved = { ...file("src/a.ts"), contents_url: `${GITHUB_API_ORIGIN}/repos/owner/name/contents/x?ref=${other}` };
  assert.equal(await missing({ ...atCap, [pull]: metadata(1), [page(1)]: [moved] }), "head");
});

void test("a commit that is not text is a bad target", async () => {
  assert.equal(await missing({}, { ...target, headSha: undefined as unknown as string }), "target");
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

void test("a paged list against another base than the named one is missing", async () => {
  const retargeted = { ...metadata(1), base: { sha: other, ref: "release" } };
  assert.equal(await missing({ ...atCap, [pull]: retargeted, [page(1)]: [file("src/a.ts")] }), "changed");
  assert.equal(await missing({ [compared]: comparison([], "behind"), [pull]: retargeted, [page(1)]: [file("src/a.ts")] }), "changed");
});

void test("a list that changes while it is read is missing", async () => {
  let asked = 0;
  const answer = (route: string) => Promise.resolve(route.includes("/commits/") ? [{ number: target.pr }] : route === compared ? comparison(many(300))
    : route === pull ? metadata(asked++ === 0 ? 1 : 2) : [file("src/a.ts")]);
  const reading = await readPullFiles(target, answer);
  assert.deepEqual(reading, { read: false, missing: "changed" });
});

void test("a pinned risk read refuses a base tip move during file pagination", async () => {
  const baseCommit = "d".repeat(40);
  const pinned = { ...target, baseCommit, mergeBase: other };
  const answer = async (route: string): Promise<unknown> => {
    if (route.includes("/compare/")) return comparison(many(300));
    if (route === pull) return { ...metadata(1), number: target.pr, base: { sha: baseCommit, ref: "main" } };
    if (route === page(1)) return [file("src/a.ts")];
    return request({})(route);
  };
  const good = await readPullFiles(pinned, answer);
  assert.equal(good.read && good.mergeBaseSha, other);
  let paged = false;
  const moved = await readPullFiles(pinned, async (route) => {
    if (route === page(1)) paged = true;
    if (route === pull && paged) return { ...metadata(1), number: target.pr };
    return answer(route);
  });
  assert.deepEqual(moved, { read: false, missing: "changed" });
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
