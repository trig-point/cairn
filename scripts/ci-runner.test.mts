import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CI_RUNNER_MAPPING, WINDOWS_SKIPPED_REASON, readJobSnapshot, type FetchLike, type SnapshotRequest } from "./ci-runner.mts";
type FakeResponse = Readonly<{ status: number; body: unknown }>;
type Recorded = { path: string; token: string; signal: AbortSignal };
const API = "http://localhost:1";
function fakeGitHub(
  responses: Readonly<Record<string, FakeResponse>>,
  onRequest: (path: string) => void = () => undefined,
): { fetchJson: FetchLike; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const fetchJson: FetchLike = (url, init) => {
    const path = url.replace(`${API}/repos/trig-point/cairn/`, "");
    requests.push({ path, token: init.headers.Authorization ?? "", signal: init.signal });
    onRequest(path);
    if (init.signal.aborted) return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
    const response = responses[path];
    if (response === undefined) return Promise.reject(new Error(`unexpected request ${path}`));
    return Promise.resolve({ ok: response.status < 400, status: response.status, json: () => Promise.resolve(response.body) });
  };
  return { fetchJson, requests };
}
const linuxLabels = ["self-hosted", "cairn", "Linux"];
const healthyResponses: Record<string, FakeResponse> = {
  "actions/runs?status=queued&per_page=100&page=1": { status: 200, body: { total_count: 1, workflow_runs: [{ id: 11 }] } },
  "actions/runs?status=in_progress&per_page=100&page=1": {
    status: 200,
    body: { total_count: 2, workflow_runs: [{ id: 12 }, { id: 99 }] },
  },
  "actions/runs/11/jobs?filter=latest&per_page=100&page=1": {
    status: 200,
    body: {
      total_count: 1,
      jobs: [{ name: "checks", status: "queued", labels: linuxLabels, runner_name: null, created_at: "2026-10-05T18:59:00Z" }],
    },
  },
  "actions/runs/12/jobs?filter=latest&per_page=100&page=1": {
    status: 200,
    body: {
      total_count: 3,
      jobs: [
        { name: "route", status: "completed", labels: ["ubicloud-standard-2"], runner_name: "gr1", created_at: "2026-10-05T18:50:00Z" },
        { name: "build-test-cli", status: "in_progress", labels: linuxLabels, runner_name: "self-hosted-cairn-2", created_at: "2026-10-05T18:51:00Z" },
        { name: "waiting", status: "waiting", labels: linuxLabels, runner_name: null, created_at: "2026-10-05T18:51:00Z" },
      ],
    },
  },
};
const request: SnapshotRequest = {
  apiUrl: API,
  repository: "trig-point/cairn",
  currentRunId: 99,
  token: "actions-token",
};
void test("the snapshot reads queued and running jobs from other runs with GITHUB_TOKEN", async () => {
  const github = fakeGitHub(healthyResponses);
  const snapshot = await readJobSnapshot({ ...request, fetchJson: github.fetchJson });
  assert.deepEqual(snapshot, {
    ok: true,
    jobs: [
      { runId: 11, name: "checks", status: "queued", labels: linuxLabels, runnerName: null, createdAt: "2026-10-05T18:59:00Z" },
      { runId: 12, name: "build-test-cli", status: "in_progress", labels: linuxLabels, runnerName: "self-hosted-cairn-2", createdAt: "2026-10-05T18:51:00Z" },
    ],
  });
  assert.ok(github.requests.every((entry) => entry.token === "Bearer actions-token"));
  assert.ok(!github.requests.some((entry) => entry.path.includes("runners")), "the runner list needs Administration and is never read");
  assert.ok(!github.requests.some((entry) => entry.path.includes("runs/99/")), "the current run is skipped");
});
async function withTempDirectory(context: { after: (callback: () => Promise<void>) => void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ci-runner-"));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}
function runScript(args: readonly string[], env: Readonly<Record<string, string>>) {
  return spawnSync(process.execPath, ["scripts/ci-runner.mts", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", SELF_HOSTED_RUNNER_PREFIX: "runner-", ...env },
    windowsHide: true,
  });
}
void test("route without a token sends every job to Ubicloud and says why", async (context) => {
  const directory = await withTempDirectory(context);
  const summaryPath = join(directory, "summary.md");
  const outputPath = join(directory, "output.txt");
  const result = runScript(["route", "build-test-cli", "checks"], {
    CI_RUNNER: "",
    GITHUB_API_URL: API,
    GITHUB_REPOSITORY: "trig-point/cairn",
    GITHUB_STEP_SUMMARY: summaryPath,
    GITHUB_OUTPUT: outputPath,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(summaryPath, "utf8"),
    [
      "CI_RUNNER=auto",
      "Runner query failed: no GITHUB_TOKEN",
      "- build-test-cli: ubicloud: runner query failed (no GITHUB_TOKEN)",
      "- checks: ubicloud: runner query failed (no GITHUB_TOKEN)",
      "",
    ].join("\n"),
  );
  const output = await readFile(outputPath, "utf8");
  assert.match(output, /^routes=/u);
  assert.deepEqual(JSON.parse(output.slice("routes=".length)), {
    "build-test-cli": { fleet: "ubicloud", runsOn: "ubicloud-standard-4", reason: "ubicloud: runner query failed (no GITHUB_TOKEN)" },
    checks: { fleet: "ubicloud", runsOn: "ubicloud-standard-4", reason: "ubicloud: runner query failed (no GITHUB_TOKEN)" },
  });
});
void test("route with the self-hosted pin writes the exact labels without querying", async (context) => {
  const directory = await withTempDirectory(context);
  const outputPath = join(directory, "output.txt");
  const result = runScript(["route", "openspec-validate"], {
    CI_RUNNER: "self-hosted",
    GITHUB_STEP_SUMMARY: join(directory, "summary.md"),
    GITHUB_OUTPUT: outputPath,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(outputPath, "utf8"), 'routes={"openspec-validate":{"fleet":"self-hosted","runsOn":["self-hosted","cairn","Linux"],"reason":"self-hosted: pinned by CI_RUNNER"}}\n');
});
const pinsWithMalformedAutoVariables = [
  { setting: "self-hosted", variables: { SELF_HOSTED_QUEUE_STALE_SECONDS: "soon", SELF_HOSTED_SLOTS: "three" },
    route: { fleet: "self-hosted", runsOn: ["self-hosted", "cairn", "Linux"], reason: "self-hosted: pinned by CI_RUNNER" },
  },
  { setting: "ubicloud", variables: { SELF_HOSTED_SLOTS: "three", SELF_HOSTED_QUEUE_STALE_SECONDS: "soon" },
    route: { fleet: "ubicloud", runsOn: "ubicloud-standard-4", reason: "ubicloud: pinned by CI_RUNNER" },
  },
] as const;
void test("route fails on a bad setting, bad variable or unknown job before writing anything", async (context) => {
  const directory = await withTempDirectory(context);
  const summaryPath = join(directory, "summary.md");
  const outputPath = join(directory, "output.txt");
  const environment = { GITHUB_STEP_SUMMARY: summaryPath, GITHUB_OUTPUT: outputPath };
  const badValue = runScript(["route", "checks"], { ...environment, CI_RUNNER: "bad-value" });
  assert.equal(badValue.status, 1);
  assert.match(badValue.stderr, /Invalid CI_RUNNER value 'bad-value'/u);
  const badSlots = runScript(["route", "checks"], { ...environment, CI_RUNNER: "auto", SELF_HOSTED_SLOTS: "three" });
  assert.equal(badSlots.status, 1);
  assert.match(badSlots.stderr, /Invalid SELF_HOSTED_SLOTS value 'three'/u);
  const unknownJob = runScript(["route", "deploy"], { ...environment, CI_RUNNER: "ubicloud" });
  assert.equal(unknownJob.status, 1);
  assert.match(unknownJob.stderr, /Unknown CI workflow job 'deploy'/u);
  const noJobs = runScript(["route"], { ...environment, CI_RUNNER: "ubicloud" });
  assert.equal(noJobs.status, 1);
  assert.match(noJobs.stderr, /Usage/u);
  await assert.rejects(readFile(summaryPath, "utf8"), { code: "ENOENT" });
  await assert.rejects(readFile(outputPath, "utf8"), { code: "ENOENT" });
  const badOverflow = runScript(["route", "windows"], {
    ...environment, CI_RUNNER: "auto", CI_WINDOWS_OVERFLOW: "on", GITHUB_API_URL: API, GITHUB_REPOSITORY: "trig-point/cairn",
  });
  assert.equal(badOverflow.status, 1);
  assert.equal(badOverflow.stderr.trim(), 'Invalid CI_WINDOWS_OVERFLOW value "on". Use "off" or "blacksmith".');
  await assert.rejects(readFile(summaryPath, "utf8"), { code: "ENOENT" });
  await assert.rejects(readFile(outputPath, "utf8"), { code: "ENOENT" });
});

void test("route writes the Windows pin or Blacksmith fallback and explains it in the summary", async (context) => {
  // The pin list above names every pinned setting, so this covers each value CI_RUNNER can hold.
  const settings = ["", "auto", ...pinsWithMalformedAutoVariables.map((pin) => pin.setting)];
  assert.equal(settings.filter((setting) => !["", "auto", "ubicloud"].includes(setting)).length, 1);
  for (const setting of settings) {
    const directory = await withTempDirectory(context);
    const outputPath = join(directory, "output.txt");
    const summaryPath = join(directory, "summary.md");
    const result = runScript(["route", "windows"], {
      CI_RUNNER: setting,
      CI_WINDOWS_OVERFLOW: "blacksmith",
      GITHUB_API_URL: API,
      GITHUB_REPOSITORY: "trig-point/cairn",
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_OUTPUT: outputPath,
    });
    assert.equal(result.status, 0, result.stderr);
    const auto = setting === "" || setting === "auto";
    const expected = auto
      ? { fleet: "blacksmith", runsOn: "blacksmith-4vcpu-windows-2025", reason: "blacksmith: runner query failed (no GITHUB_TOKEN)" }
      : { fleet: setting === "ubicloud" ? "skipped" : "self-hosted", runsOn: ["self-hosted", "cairn", "Windows"],
        reason: setting === "ubicloud" ? WINDOWS_SKIPPED_REASON : "self-hosted: pinned by CI_RUNNER" };
    const output = await readFile(outputPath, "utf8");
    assert.deepEqual(JSON.parse(output.slice("routes=".length)), { windows: expected }, `CI_RUNNER='${setting}'`);
    assert.ok((await readFile(summaryPath, "utf8")).includes(`- windows: ${expected.reason}\n`), `CI_RUNNER='${setting}' summary`);
  }
  assert.equal(WINDOWS_SKIPPED_REASON, "Windows job skipped: no Ubicloud Windows runner");
});
void test("runner mapping preserves four-core build-test overflow and the other fleets", () => {
  assert.deepEqual(CI_RUNNER_MAPPING, {
    "build-test-cli": { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "build-test-sidecar": { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "build-test-rest": { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "web-tests": { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    checks: { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    storybook: { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "journeys": { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "guard-checks": { ubicloud: "ubicloud-standard-4", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "guard-catches": { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "timing-comment": { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "triage": { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "openspec-validate": { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "ci-result": { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    coverage: { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    "platform-result": { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
    drivers: { ubicloud: "ubicloud-standard-2", "self-hosted": ["self-hosted", "cairn", "Linux"] },
  });
});
