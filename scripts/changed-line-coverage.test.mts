import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { addLcov, changedLineRanges, measureChangedCoverage, report, readCoverage } from "./changed-line-coverage.mts";

const from = "packages/notify/src/old.ts";
const target = "packages/notify/src/new name.ts";
const web = "apps/web/src/main.ts";
const raw = (status: string, path: string) => `:100644 100644 aaaaaaa bbbbbbb ${status}\0${path}`;
const record = (path: string, rows: string) => `SF:${path}\n${rows}end_of_record\n`;

void test("changed-line coverage uses rename destinations and exposes missing file records", () => {
  const patch = `${raw("R080", `${from}\0${target}`)}\0${raw("M", web)}\0\0diff --git a/old b/new\n@@ -1 +1,4 @@\n@@ -9 +12,0 @@\ndiff --git a/web b/web\n@@ -1 +1 @@\n`;
  const changes = changedLineRanges(patch);
  assert.deepEqual([...changes], [[target, [{ start: 1, count: 4 }]], [web, [{ start: 1, count: 1 }]]]);
  const result = measureChangedCoverage(changes, new Map(), () => "export function label(): string;\n\n// Entry label\nexport const label = 'entry';\n");
  assert.deepEqual(result, { covered: 0, coverable: 3, webLines: 1, uncovered: [{ path: target, ranges: [{ start: 1, count: 1 }, { start: 3, count: 2 }], missing: true }] });
  assert.deepEqual(measureChangedCoverage(changes, new Map(), () => "export interface Entry { label: string }\n").uncovered, []);
});

void test("Git hunk headers start on LF-delimited patch lines", () => {
  for (const fakeHeader of ["\u2028@@ -1 +1 @@", "\u2029diff --git fake"]) {
    const source = `const value = \`text${fakeHeader}\`;`;
    const patch = `${raw("M", target)}\0\0diff --git a/new b/new\r\n@@ -1 +1 @@\r\n-old\n+${source}\n`;
    const coverage = new Map([[target, new Map([[1, true]])]]);
    const result = measureChangedCoverage(changedLineRanges(patch), coverage, () => source);
    assert.deepEqual([result.covered, result.coverable], [1, 1]);
  }
});

void test("checked Node and Vitest LCOV count runtime lines once", () => {
  const fixtures = [
    { path: "packages/host-service/src/windows-job.ts", start: 13, count: 5, rows: "DA:13,21\nDA:14,21\nDA:15,21\nDA:16,21\nDA:17,21\n", runtime: 4,
      source: 'export type JobStop = Readonly<{ job: "absent" | "ended" }> | Readonly<{ failure: StepFailure }>;\n\n/** How long a stop waits for the job\'s last process to exit after terminating it. */\nconst JOB_END_CEILING_SECONDS = 15;\n// Stop-ScheduledTask can return before the old named job disappears.\n' },
    { path: "packages/corpus-core/src/search-store.ts", start: 50, count: 9, rows: "DA:50,136\nDA:52,136\n", runtime: 2,
      source: "export const BUSY_TIMEOUT_MS = 5_000;\n// A first build writes the whole corpus in one transaction; without a cap its WAL file keeps that size for good.\nconst WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;\n\n/** The embedding adapter a generation's vectors come from (design D3); `dimension` is the stored length. */\nexport interface SearchVectorAdapter {\n\tdigest: string;\n\tdimension: number;\n}\n" },
  ];
  for (const { path, start, count, rows, runtime, source } of fixtures) {
    const coverage = new Map<string, Map<number, boolean>>();
    const directory = path.split("/").slice(0, 2).join("/");
    addLcov(coverage, record(path, rows), directory);
    addLcov(coverage, record(path, `DA:${start},0\n`), directory);
    const result = measureChangedCoverage(new Map([[path, [{ start, count }]]]), coverage, () => "\n".repeat(start - 1) + source);
    assert.deepEqual(result, { covered: runtime, coverable: runtime, webLines: 0, uncovered: [] });
    for (const bad of [record("src/not-rooted.ts", rows), record(path, "DA:0,1\n"), record(path, "DA:999999,1\n"), record(path, rows).replace("end_of_record", "")]) {
      assert.throws(() => addLcov(coverage, bad, directory, () => source), /LCOV/u);
    }
  }
  const coverage = new Map<string, Map<number, boolean>>();
  addLcov(coverage, record(target, "DA:1,55\nDA:2,0\n"), "packages/notify");
  const result = measureChangedCoverage(new Map([[target, [{ start: 1, count: 2 }]]]), coverage, () => "export function label(): string;\nexport function label() { return 'entry'; }\n");
  assert.deepEqual(result, { covered: 1, coverable: 2, webLines: 0, uncovered: [{ path: target, ranges: [{ start: 2, count: 1 }], missing: false }] });
});

void test("recorded files follow LCOV except for blank source lines", () => {
  const fixtures = [
    { name: "zero hit", path: target, source: "export const value = 1;", number: 1, rows: [[1, false]], expected: [1, 0] },
    { name: "positive blank", path: target, source: " \t", number: 1, rows: [[1, true]], expected: [0, 0] },
    { name: "Vitest omitted aidb-parser delimiter", path: "packages/core/src/aidb-parser.ts", source: "\n".repeat(124) + "\t) {}",
      number: 125, rows: [[123, true], [124, true], [128, true]], expected: [0, 0] },
  ] as const;
  for (const { name, path, source, number, rows, expected } of fixtures) {
    const result = measureChangedCoverage(new Map([[path, [{ start: number, count: 1 }]]]), new Map([[path, new Map<number, boolean>(rows)]]), () => source);
    assert.deepEqual([result.coverable, result.covered], expected, name);
  }
});

void test("missing coverage exempts only files without runtime code", () => {
  const changes = new Map([[target, [{ start: 1, count: 1 }]]]);
  const fixtures = [
    { name: "type-only file", source: "interface Shape {}\nexport { type Shape };\n/* notes */", exempt: true },
    { name: "runtime file", source: "export const value = 1;", exempt: false },
    { name: "module side effect", source: 'export { type Shape } from "./shapes";', exempt: false },
    { name: "syntax strip mode refuses", source: "enum Color { Red }", exempt: false },
  ];
  for (const { name, source, exempt } of fixtures) {
    const result = measureChangedCoverage(changes, new Map(), () => source);
    assert.equal(result.coverable, exempt ? 0 : 1, name);
    assert.equal(result.covered, 0, name);
    assert.deepEqual(result.uncovered, exempt ? [] : [{ path: target, ranges: [{ start: 1, count: 1 }], missing: true }], name);
  }
  assert.throws(() => measureChangedCoverage(changes, new Map(), () => "export const = false;"), /new name\.ts: cannot determine whether source has runtime code/u);
});

void test("coverage downloads each shard's newest checked artifact for the current head across reruns", async (context) => {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as { jobs: { coverage: { steps: { id?: string; uses?: string; run?: string; if?: string; with?: Record<string, string> }[] } } };
  const { steps } = workflow.jobs.coverage;
  const script = steps.find(({ id }) => id === "artifacts")?.with?.script;
  assert.ok(script);
  assert.equal(steps.find(({ uses }) => uses === "actions/download-artifact@v4")?.with?.["artifact-ids"], "${{ steps.artifacts.outputs.ids }}");
  const report = steps.find(({ run }) => run === "node --disable-warning=ExperimentalWarning scripts/changed-line-coverage.mts");
  assert.ok(report && report.if === undefined);
  const directory = mkdtempSync(join(tmpdir(), "coverage-artifact-test-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const fake = (id: number, shard: string, head_sha = "head", expired = false, runId = 10) =>
    ({ id, name: `coverage-build-test-${shard}`, expired, workflow_run: { head_sha, id: runId } });
  const select = async (artifacts: ReturnType<typeof fake>[], outputs = new Map<string, string>()) => (await (runInNewContext(`(async () => { ${script} })()`, {
    github: { paginate: () => artifacts, rest: { actions: { listWorkflowRunArtifacts: "list" } } }, process: { env: { RUNNER_TEMP: directory, GITHUB_RUN_ATTEMPT: "2" } },
    context: { repo: {}, runId: 10, payload: { pull_request: { head: { sha: "head" } } } }, require: (name: string) => name === "node:fs" ? { mkdtempSync } : { join },
    core: { setOutput: (name: string, value: string) => outputs.set(name, value) },
  }) as Promise<void>), outputs.get("ids"));
  const rerun = [fake(1, "cli-shard1-1"), fake(11, "cli-shard2-1"), fake(2, "sidecar-shard1-1"), fake(3, "sidecar-shard1-2-unchecked"), fake(12, "sidecar-shard2-2"), fake(4, "rest-shard1-1-unchecked"), fake(5, "rest-shard1-2"),
    fake(6, "rest-shard1-3", "older"), fake(7, "rest-shard1-3", "head", true), fake(8, "rest-shard1-3", "head", false, 9), fake(10, "rest-shard2-1")];
  assert.equal(await select(rerun), "1,11,2,12,5,10");
  await assert.rejects(select([...rerun, fake(9, "rest-shard1-2")]), /Duplicate checked LCOV artifact: coverage-build-test-rest-shard1-2/u);
  for (const folder of [1, 2].map((attempt) => join(directory, `coverage-build-test-rest-${attempt}/packages/notify`))) { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "lcov.lcov"), ""); }
  const failures: string[] = [];
  for (const [job, path] of [["cli", "packages/cli"], ["rest", "packages/notify"]] as const) readCoverage(directory, job, path, new Map(), failures);
  assert.deepEqual(failures, ["packages/cli: missing checked LCOV artifact", "packages/notify: ambiguous checked LCOV artifacts"]);
  // Each shard holds its own report of a package; one shard's artifact missing is a partial measurement.
  const sharded = join(directory, "sharded");
  const shardReport = (shard: number) => {
    const folder = join(sharded, `coverage-build-test-rest-shard${String(shard)}-1/packages/notify`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "node-test.lcov"), "SF:packages/notify/src/index.ts\nDA:1,1\nend_of_record\n");
  };
  const read = () => { const found: string[] = []; readCoverage(sharded, "rest", "packages/notify", new Map(), found); return found; };
  shardReport(1);
  mkdirSync(join(sharded, "coverage-build-test-rest-shard2-1"));
  assert.deepEqual(read(), []);
  shardReport(2);
  assert.deepEqual(read(), []);
  rmSync(join(sharded, "coverage-build-test-rest-shard2-1"), { recursive: true });
  assert.deepEqual(read(), ["packages/notify: a test shard has no checked LCOV artifact"]);
  const empty = (shard: number) => writeFileSync(join(sharded, `coverage-build-test-rest-shard${String(shard)}-1/packages/notify/node-test.lcov`), "TN:\n");
  shardReport(2);
  empty(2);
  assert.deepEqual(read(), []);
  empty(1);
  assert.deepEqual(read(), ["packages/notify: no shard's LCOV report holds any line"]);
});

void test("a browser package's component lines count as web lines, its modules are measured and its stories are left out", () => {
  const lines = [{ start: 1, count: 1 }];
  const changes = new Map(["View.tsx", "text.ts", "View.stories.tsx"].map((name) => [`packages/chat-view/src/${name}`, lines]));
  const result = measureChangedCoverage(changes, new Map(), () => "export const value = 1;\n");
  assert.deepEqual(result, { covered: 0, coverable: 1, webLines: 1, uncovered: [{ path: "packages/chat-view/src/text.ts", ranges: lines, missing: true }] });
});

void test("a package marked not measured has its changed lines counted neither way", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "coverage-not-measured-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const folder = join(directory, "coverage-build-test-rest-1/packages/notify");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "node-test.not-measured"), "cut off\n");
  const failures: string[] = [], unmeasured = new Map<string, string>();
  readCoverage(directory, "rest", "packages/notify", new Map(), failures, unmeasured);
  assert.deepEqual([failures, [...unmeasured]], [[], [["packages/notify", "cut off"]]]);
  const changes = new Map([["packages/notify/src/index.ts", [{ start: 1, count: 2 }]]]);
  const covered = new Map([["packages/notify/src/index.ts", new Map([[1, true], [2, false]])]]);
  const result = measureChangedCoverage(changes, covered, () => "one();\ntwo();\n", unmeasured);
  assert.deepEqual(result,
    { coverable: 0, covered: 0, webLines: 0, uncovered: [], notMeasured: [{ directory: "packages/notify", reason: "cut off", lines: 2 }] });
  const summary = join(directory, "summary.md");
  context.mock.property(process, "env", { ...process.env, GITHUB_STEP_SUMMARY: summary });
  context.mock.method(process.stdout, "write", () => true);
  context.mock.method(console, "log", () => {});
  report(result, []);
  assert.match(readFileSync(summary, "utf8"), /<code>packages\/notify<\/code> not measured \(2 added or modified lines\): cut off/u);
});
