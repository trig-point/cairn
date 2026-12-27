import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openReviewHistory, openReviewRoundWriter } from "../src/index.ts";
import { parseRiskModel, readRisk, riskScore } from "../src/risk/index.ts";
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

const request = (files: Record<string, unknown>[]) => () => Promise.resolve({
  status: "ahead", total_commits: 1, commits: [{ sha: headSha }],
  files: files.map((file) => ({ status: "modified", additions: 1, deletions: 0, ...file })),
});
const target = { repository: "owner/rounds", pr: 1, base: "main", headSha, at };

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
    replaces?: string) => {
    const result = writer.recordRound({ ...base, repo, pr, correlationId: label, targetRef: `${label}-${recordedAt}`, changedFiles,
      ...(replaces === undefined ? {} : { supersedesRoundKey: replaces }) }, recordedAt);
    assert.ok(result.ok, JSON.stringify(result));
    return result.roundKey;
  };
  const read = async (files: Record<string, unknown>[]) => {
    const reading = await readRisk(target, request(files), history);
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

void test("a closed store is not read as an empty history", async (context) => {
  const { history } = store(context);
  history.close();
  const reading = await readRisk(target, request([{ filename: "src/worker.ts" }]), history);
  assert.ok(!reading.read);
  assert.equal(reading.missing, "store");
});
