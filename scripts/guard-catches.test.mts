import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { compareGuardCatches, compareGuardCollections, findBaseline, previousNightly, readGuardJob, recordGuardCatch, withGuardCatchSink, type CatchRecord } from "./guard-catches.mts";

void test("guard catches preserve identity and the telemetry envelope without run-sensitive comparison", () => {
  const records: CatchRecord[] = [];
  const started = process.hrtime.bigint();
  withGuardCatchSink(record => records.push(record), () => recordGuardCatch({ guard: "fixture", file: join(process.cwd(), "scripts/example.mts"), line: 7, shape: "unsupported-shape" }, started));
  assert.equal(records.length, 1);
  const record = records[0]!;
  assert.equal(record.file, "scripts/example.mts");
  const payload = JSON.stringify(record.telemetry);
  for (const field of ["cairn.guard_outcome", "duration_ms", "exit_code", "comparand.base_ref", "comparand.base_sha", "transport", "control.result", "lane.id", "agent.kind", "repo", "machine", "pane"]) assert.ok(payload.includes(field), field);
  assert.equal(payload.includes('"run_id"'), !!process.env.CAIRN_RUN_ID);
  assert.ok(payload.includes("Guard input could not be analyzed"));
  const old = { ...record, line: 20, run: { id: "previous", attempt: "2", job: "checks" } };
  assert.deepEqual(compareGuardCatches(records, [old]), { failed: false, text: "No new guard catches\n" });
  assert.equal(compareGuardCatches(records, []).failed, true);
  assert.equal(compareGuardCatches([record, record], [old]).failed, true);
  assert.equal(compareGuardCatches([{ ...record, shape: "other-shape" }], [old]).failed, true);
});

void test("the nightly comparison accepts a previous line scan and still requires every remaining scan", () => {
  const collection = (id: string, scans: string[]) => ({
    manifest: { version: 1 as const, run: { id, attempt: "1", job: "guard-checks" }, scans, outcomes: scans.map(() => "success"), complete: true, files: {} },
    records: [],
  });
  const current = collection("2", ["lint", "config", "references"]);
  const previous = collection("1", ["lint", "config", "lines", "references"]);
  const compare = () => compareGuardCollections(current, previous, current.manifest.run, previous.manifest.run);
  assert.deepEqual(compare(), { failed: false, text: "No new guard catches\n" });
  current.manifest.scans.pop();
  assert.throws(compare, /Guard baseline run or scan coverage differs/u);
});

void test("previous nightly skips cancelled and unfinished checks or reports no baseline", async () => {
  for (const complete of [true, false]) {
    const runs = [1, 2, 3, 4, 5].map(id => ({ id, head_sha: "sha", head_branch: "main", display_title: "Nightly", status: "completed", conclusion: id === 5 ? "cancelled" : "success" }));
    const readCollector = (run: number) => readGuardJob("http://localhost:1", "owner/repo", "token", run, () => {
      assert.notEqual(run, 5, "cancelled run must not be read");
      const jobs = run === 4 ? [] : [{ name: run === 3 ? "guard-checks" : "checks", run_attempt: 2, status: run === 3 ? "queued" : "completed", conclusion: run === 2 ? "skipped" : run === 3 ? null : complete ? "success" : "cancelled" }];
      if (run === 3) jobs.push({ name: "checks", run_attempt: 3, status: "completed", conclusion: "success" });
      return Promise.resolve(new Response(JSON.stringify({ total_count: jobs.length, jobs })));
    });
    const result = previousNightly(runs, 6, "main", readCollector, true);
    if (complete) assert.deepEqual(await result, { ...runs[0], job: "checks", attempt: 2, skipped: [4, 3, 2] });
    else await assert.rejects(result, /^Error: No previous nightly baseline; skipped checks: 4, 3, 2, 1$/u);
  }
});

void test("only a dispatched branch's first nightly skips the guard comparison", async () => {
  const nightly = (id: number, head_branch: string) => ({ id, head_sha: "sha", head_branch, display_title: "Nightly", status: "completed", conclusion: "success" });
  const env = { GITHUB_API_URL: "http://localhost:1", GITHUB_REPOSITORY: "owner/repo", GITHUB_TOKEN: "token", GITHUB_RUN_ID: "9", GITHUB_EVENT_NAME: "workflow_dispatch", DEFAULT_BRANCH: "main" };
  const rows = [
    ["no earlier run on this branch", "agent/new", 200, {}, { missing: "no earlier Nightly on agent/new" }],
    ["history lookup failed", "agent/new", 502, {}, /Nightly history failed: HTTP 502/u],
    ["normal comparison", "agent/old", 200, {}, { run: 7, previousAttempt: 1, previousJob: "checks", currentAttempt: 2, currentJob: "guard-checks", skipped: [] }],
    ["main without a baseline", "main", 200, {}, /No previous nightly baseline/u],
    ["scheduled main without a default branch", "main", 200, { GITHUB_EVENT_NAME: "schedule", DEFAULT_BRANCH: "" }, /No previous nightly baseline/u],
    ["dispatch without a default branch", "agent/new", 200, { DEFAULT_BRANCH: "" }, /Missing default branch/u],
  ] as const;
  for (const [name, branch, status, override, expected] of rows) {
    const request = (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("/workflows/")) {
        return Promise.resolve(new Response(JSON.stringify({ total_count: 2, workflow_runs: [nightly(7, "agent/old"), nightly(9, branch)] }), { status }));
      }
      const currentRun = url.includes("/runs/9/");
      return Promise.resolve(new Response(JSON.stringify({ total_count: currentRun ? 3 : 1, jobs: [
        { name: "checks", run_attempt: 1, status: "completed", conclusion: "success" },
        ...(currentRun ? [{ name: "guard-checks", run_attempt: 1, status: "completed", conclusion: "success" }, { name: "guard-checks", run_attempt: 2, status: "completed", conclusion: "failure" }] : []),
      ] })));
    };
    const result = findBaseline({ ...env, GITHUB_REF_NAME: branch, ...override }, request);
    if (expected instanceof RegExp) await assert.rejects(result, expected, name);
    else assert.deepEqual(await result, expected, name);
  }
});
