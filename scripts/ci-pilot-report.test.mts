import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GITHUB_HOST } from "../packages/contract/src/config.ts";
import { pilotCommand, type GhRunner } from "./ci-pilot-report.mts";

const args = ["--before", "2026-11-27..2026-11-28", "--pilot", "2026-11-29..2026-11-29"];
const time = (day: number, clock: string) => `2026-11-${day}T${clock}:00Z`;
const job = (name: string, labels: string[], conclusion = "success", attempt = 1) => ({
  id: attempt * 10 + ["checks", "web-tests", "macos", "fast-ci"].indexOf(name), run_attempt: attempt, name, labels, conclusion, status: "completed", runner_name: "runner",
  started_at: time(28, "15:00"), completed_at: time(28, "15:02"),
});
const run = (id: number, day: number, pr: number) => ({
  id, run_attempt: 1, created_at: time(day, "14:00"), status: "completed",
  head_sha: id === 3 ? "fix" : "original", pull_requests: [{ number: pr }],
});
const ready = { __typename: "ReadyForReviewEvent", createdAt: time(28, "14:00") };
const fix = { __typename: "PullRequestCommit", commit: { oid: "fix", committedDate: time(28, "16:00") } };
const finding = {
  url: `https://${GITHUB_HOST}/trig-point/cairn/pull/10#discussion_r30`,
  author: { __typename: "Bot", login: "coderabbitai" },
  createdAt: time(28, "15:03"),
};
const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });

function pullGraphFixture(query: string) {
  const repository = Object.fromEntries<unknown>([...query.matchAll(/(item\d+): (?:pullRequest\(number: (\d+)\)|object\(expression: "([^"]+)"\))/gu)]
    .map(([, alias, number, head]) => [alias!, number ? {
      timelineItems: connection(number === "10" ? [ready, fix] : []),
      comments: connection([]), reviews: connection([]),
      reviewThreads: connection(number === "10" ? [{ comments: connection([finding]) }] : []),
    } : {
      checkSuites: connection(head === "fix" ? [{ checkRuns: connection([
        { id: "review-44", name: "review-panel", status: "COMPLETED", conclusion: "SUCCESS", completedAt: time(28, "15:04") },
      ]) }] : []),
    }] as const));
  return { data: { repository } };
}

function ciRunsFixture(fields: readonly string[], empty: boolean, fail: boolean, inProgress: boolean) {
  if (fail) throw new Error("fixture read refused");
  const before = fields.some((field) => field.includes("2026-11-27T05"));
  if (before) return { workflow_runs: [run(1, 28, 10)] };
  return { workflow_runs: empty ? [] : [{ ...run(2, 29, 11), status: inProgress ? "in_progress" : "completed" }] };
}

function fakeGh({ empty = false, fail = false, remaining = 1_500, blacksmith = false, inProgress = false, calls = [] as string[] } = {}): GhRunner {
  return (path, fields) => Promise.resolve().then(() => {
    calls.push(path);
    if (path === "rate_limit") return { resources: { core: { remaining, reset: Date.parse(time(29, "16:00")) / 1_000 } } };
    if (path.endsWith("/ci.yml/runs")) return ciRunsFixture(fields, empty, fail, inProgress);
    if (path.endsWith("/fast-ci.yml/runs")) {
      const before = fields.some((field) => field.includes("2026-11-27T05"));
      return { workflow_runs: before ? [{ ...run(3, 28, 10), run_attempt: 2 }] : [] };
    }
    if (path.includes("/runs/1/")) return { jobs: [
      job("checks", ["ubicloud-standard-4"]), job("web-tests", ["ubuntu-latest"], "failure"),
      ...(blacksmith ? [job("windows", ["blacksmith-4vcpu-windows-2025"])] : []),
      job("macos", ["self-hosted", "cairn"]),
    ] };
    if (path.includes("/runs/3/")) return { jobs: [1, 2].map((attempt) => ({ ...job("fast-ci", ["ubuntu-latest"], "success", attempt), completed_at: time(28, "15:00") })) };
    if (path.includes("/runs/2/")) return { jobs: [job("checks", ["ubuntu-latest"])] };
    if (path === "graphql") return pullGraphFixture(fields[0] ?? "");
    throw new Error(`Unexpected fixture endpoint ${path}`);
  });
}

async function invoke(options?: Parameters<typeof fakeGh>[0], extraArgs: string[] = [], cacheDir?: string) {
  const output: string[] = [];
  const errors: string[] = [];
  const code = await pilotCommand([...args, ...extraArgs], fakeGh(options), (line) => output.push(line), (line) => errors.push(line), cacheDir);
  return { code, output: output.join("\n"), errors: errors.join("\n") };
}

void test("splits billed fast and heavy minutes", async () => {
  const result = await invoke();
  assert.equal(result.code, 0, result.errors);
  assert.match(result.output, /\| PR #10 \| 4\.00 \/ 2\.00 \/ 0\.00 \/ 2\.00 \|/u);
  assert.match(result.output, /\| 2026-11-28 \| 4\.00 \/ 2\.00 \/ 0\.00 \/ 2\.00 \|/u);
});

void test("counts Blacksmith Windows minutes as billed heavy time", async () => {
  const result = await invoke({ blacksmith: true });
  assert.equal(result.code, 0, result.errors);
  assert.match(result.output, /\| PR #10 \| 4\.00 \/ 4\.00 \/ 0\.00 \/ 2\.00 \|/u);
});

void test("reports self-hosted minutes separately", async () => {
  const { output } = await invoke();
  assert.match(output, /self-hosted fast \/ self-hosted heavy/u);
  assert.match(output, /\| PR #10 \| [\d.]+ \/ [\d.]+ \/ 0\.00 \/ 2\.00 \|/u);
});

void test("tags a post-ready fix with the earliest signal and retains bot findings", async () => {
  const { output } = await invoke();
  assert.match(output, /fix: failing heavy job.*bot findings: coderabbitai\[bot\] #30/u);
  assert.match(output, /PR #10.*review rounds: 1/u);
  assert.match(output, /PR #11.*review rounds: not readable/u);
});

void test("fails when the pilot window is empty", async () => {
  const { code, output, errors } = await invoke({ empty: true });
  assert.equal(code, 1);
  assert.match(errors, /Pilot window .* is empty/u);
  assert.match(output, /Before.*2026-11-27\.\.2026-11-28/u);
});

void test("fails when a GitHub read fails", async () => {
  const { code, errors } = await invoke({ fail: true });
  assert.equal(code, 1);
  assert.match(errors, /fixture read refused/u);
});

void test("stops at the GitHub call budget", async () => {
  const calls: string[] = [];
  const { code, errors } = await invoke({ calls }, ["--max-calls", "3"]);
  assert.equal(code, 1);
  assert.match(errors, /GitHub call budget exhausted .*3/u);
  assert.equal(calls.length, 3);
});

void test("refuses to start below the quota reserve", async () => {
  const calls: string[] = [];
  const { code, errors } = await invoke({ calls, remaining: 1_499 });
  assert.equal(code, 1);
  assert.match(errors, /GitHub REST quota too low.*1499.*1500/u);
  assert.deepEqual(calls, ["rate_limit"]);
});

void test("prints the number of GitHub calls used", async () => {
  const calls: string[] = [];
  const { code, output } = await invoke({ calls });
  assert.equal(code, 0);
  assert.equal(calls.length, 12);
  assert.match(output, /GitHub calls used \(list\): 5\nGitHub calls used \(jobs\): 3\nGitHub calls used \(PR batches\): 4\nGitHub calls used \(REST fallbacks\): 0/u);
  assert.ok(output.endsWith(`GitHub calls used: ${calls.length}`));
});

function temporaryCache(context: { after: (cleanup: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), "ci-pilot-report-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}

void test("a warm cache needs no jobs calls and preserves minutes", async (context) => {
  const cache = temporaryCache(context);
  const cold = await invoke({}, [], cache);
  assert.equal(cold.code, 0, cold.errors);
  const calls: string[] = [];
  const warm = await invoke({ calls }, [], cache);
  assert.equal(warm.code, 0, warm.errors);
  assert.deepEqual(calls.filter((path) => path.endsWith("/jobs")), []);
  assert.equal(warm.output.split("\n").find((line) => line.startsWith("| Total")),
    cold.output.split("\n").find((line) => line.startsWith("| Total")));
});

void test("a cap hit reports saved progress and suppresses tables", async (context) => {
  const cache = temporaryCache(context);
  const partial = await invoke({}, ["--max-calls", "6"], cache);
  assert.equal(partial.code, 1);
  assert.match(partial.errors, /partial: 1 of 3 runs cached; rerun after Nov 29, 11:00 AM ET to continue/u);
  assert.doesNotMatch(partial.output, /\| Scope/u);
  const calls: string[] = [];
  const resumed = await invoke({ calls }, [], cache);
  assert.equal(resumed.code, 0, resumed.errors);
  assert.equal(calls.filter((path) => path.endsWith("/jobs")).length, 2);
});

void test("an in-progress run is fetched again on resume", async (context) => {
  const cache = temporaryCache(context);
  const first = await invoke({ inProgress: true }, [], cache);
  assert.equal(first.code, 0, first.errors);
  const calls: string[] = [];
  const second = await invoke({ calls }, [], cache);
  assert.equal(second.code, 0, second.errors);
  assert.deepEqual(calls.filter((path) => path.endsWith("/jobs")), ["repos/trig-point/cairn/actions/runs/2/jobs"]);
});

void test("rejects a call cap above 500 before reading GitHub", async () => {
  const calls: string[] = [];
  const result = await invoke({ calls, remaining: 1_501 }, ["--max-calls", "501"]);
  assert.equal(result.code, 1);
  assert.match(result.errors, /--max-calls must be an integer from 1 to 500/u);
  assert.deepEqual(calls, []);
  assert.equal((await invoke({}, ["--max-calls", "500"])).code, 0);
});

void test("reports partial progress and the ET reset during listing", async () => {
  const calls: string[] = [];
  const result = await invoke({ calls }, ["--max-calls", "4"]);
  assert.equal(result.code, 1);
  assert.match(result.errors, /partial: listed 1 of 2 windows; no jobs checked; rerun after Nov 29, 11:00 AM ET to continue/u);
  assert.match(result.output, /GitHub calls used \(jobs\): 0/u);
  assert.doesNotMatch(result.output, /\| Scope/u);
  assert.equal(calls.length, 4);
});

void test("bills from GitHub job labels even when the environment matches the runner name", async (context) => {
  const previous = process.env.SELF_HOSTED_RUNNER_PREFIX;
  process.env.SELF_HOSTED_RUNNER_PREFIX = "runner";
  context.after(() => {
    if (previous === undefined) delete process.env.SELF_HOSTED_RUNNER_PREFIX;
    else process.env.SELF_HOSTED_RUNNER_PREFIX = previous;
  });
  const result = await invoke();
  assert.equal(result.code, 0, result.errors);
  assert.match(result.output, /\| PR #10 \| 4\.00 \/ 2\.00 \/ 0\.00 \/ 2\.00 \|/u);
});

void test("refetches cached measurements with unrecognized or missing runner labels", async (context) => {
  const cache = temporaryCache(context);
  writeFileSync(join(cache, "1-1.json"), JSON.stringify([
    { ...job("checks", ["custom"]), steps: [{ name: "self-hosted" }] },
  ]));
  writeFileSync(join(cache, "2-1.json"), JSON.stringify([{ ...job("checks", []), labels: undefined }]));
  const calls: string[] = [];
  const result = await invoke({ calls }, [], cache);
  assert.equal(result.code, 0, result.errors);
  assert.ok(calls.includes("repos/trig-point/cairn/actions/runs/1/jobs"));
  assert.ok(calls.includes("repos/trig-point/cairn/actions/runs/2/jobs"));
  assert.match(result.output, /\| PR #10 \| 4\.00 \/ 2\.00 \/ 0\.00 \/ 2\.00 \|/u);
});
