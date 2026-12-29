import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { adoptHeld, buildGo, classifyJournal, classifyReading, cleanOldStages, copyToStage, stageCleanupScript, decide, factsScript, gateProblems, holdBuild, isMainModule, journalStatusLine, judgeWaitLine, judgeWaitMs, LAUNCHER_HERDR, LAUNCHER_SOCKET, POLL_DEADLINE_MS, pollNext, pollScript, preflight, readArgs, readDeployFacts, readTargetArchive, readWindowsResult, releaseHeldBuilds, retireScript, run, sendGo, stagePlan, STEPS, takeOverLateReceipt, unwindFrom, uploadBatch, watchdogRecord, type GateFacts, type Plan, type Reading, type WatchdogState } from "./host-deploy-go.mts";
import { JOURNAL_DEAD_AFTER_MS, parseGo, RUN_DEADLINE_MS, RUN_TASK_MINUTES, sha256, UPDATE_JOURNAL_STEPS, type JudgeWait } from "./host-deploy-runner.mts";
import type { RunJournal } from "../packages/contract/src/run-journal.ts";
import { releasePublication } from "./deploy-release.mts";
import { readSpawnEvidence, type SpawnEvidenceReceipt } from "./spawn-evidence.mts";
import * as hostDeploy from "./host-deploy-go.mts";

const target = "a226ca4adcd3c951edc7412736b2cbdfe297817a";
const live = "1642a099d9e88e71de51f4706b321219d13b27b2";
const digest = "2".repeat(64);
const watchdog: WatchdogState = { expected: live, deploy: { release: live, previous: "f".repeat(40), stage: "C:/work/cairn-stage-1642a099-20261208", previousStage: "C:/work/cairn-stage-ffffffff-20261208", mode: "live" } };
const idle = { name: "darkroom", pane: "w01:p1", sessionId: "3382181b-7641-431a-8ed9-335679050387", status: "idle", terminalId: undefined };
const herdrExe = String.raw`D:\Profiles\op\AppData\Local\Cairn\tools\herdr-0.9.5\herdr.exe`;
const direct = [String.raw`$env:HERDR_SOCKET_PATH = 'D:\op''s\herdr.sock'`, `$program = '${herdrExe}'`, "$programArguments = @('server')"].join("\r\n");
const startGuard = String.raw`$program = 'C:\node\node.exe'` + "\r\n" + String.raw`$programArguments = @('E:\x\headless-herdr-start.js', '--herdr', 'D:\tools\herdr.exe', '--socket-path', 'D:\tools\herdr.sock')`;
const pipeUrl = (path: string): string => "unix:///" + encodeURIComponent(path.slice(1));
const spawnReceipt: SpawnEvidenceReceipt = {
  schemaVersion: 1, sha: target, installedBuildSha: target, archiveSha256: digest, platform: "win32",
  herdrEndpoint: pipeUrl("//./pipe/C:/runtime/herdr.sock"), startedAgentId: "smoke-agent",
  stoppedAgentId: "smoke-agent", outcome: "passed", sourceLog: "replica-run-81.log",
};

const runUrl = (id: number): string => `https://127.0.0.1/actions/runs/${String(id)}`;
const successfulWindows = {
  kind: "job" as const, runId: 42, attempt: 1, jobId: 81, runUrl: runUrl(42),
  runStatus: "completed", status: "completed", conclusion: "success",
};

const facts = (candidate = target): GateFacts => ({
  target: candidate, track: "herdr", checkConclusions: ["success"], compareStatus: "ahead", processes: ["/bin/zsh -l"], agents: [idle], skewMs: 1200,
  runnerSha256: "d".repeat(64), repoRunnerSha256: "d".repeat(64), runnerState: "Ready", runnerLimit: `PT${String(Math.floor(RUN_TASK_MINUTES / 60))}H${String(RUN_TASK_MINUTES % 60)}M`, resumeState: "Ready", served: live, watchdog, launcher: direct,
  runnerAction: { execute: "C:\\Windows\\System32\\conhost.exe", arguments: '--headless "D:\\op\\.local\\node-v22\\node.exe" "D:\\op\\.local\\cairn-deploy-runner\\host-deploy-runner.mts"' },
  windows: successfulWindows, archiveSha256: digest,
  spawnEvidence: { kind: "receipt", path: join("spawn-evidence", candidate + ".json"), receipt: { ...spawnReceipt, sha: candidate, installedBuildSha: candidate } },
});

void test("the Windows deploy gates require Linux CI, Windows CI and spawn evidence", () => {
  const clean = facts();
  const dispatch = `gh api --silent repos/trig-point/cairn/git/ref/tags/nightly-${target} || gh api --silent repos/trig-point/cairn/git/refs -f ref=refs/tags/nightly-${target} -f sha=${target}; ` +
    `gh workflow run nightly.yml --repo trig-point/cairn --ref nightly-${target} -f windows-only=true`;
  const missingEvidence = { kind: "missing" as const, path: "receipt.json", error: "receipt file is missing" };
  assert.deepEqual({
    redWindows: gateProblems({ ...clean, windows: { ...successfulWindows, conclusion: "failure" } }),
    missingWindows: gateProblems({ ...clean, windows: { kind: "missing", error: "no eligible nightly run" } }),
    allGreen: gateProblems(clean),
    missingSpawn: gateProblems({ ...clean, spawnEvidence: missingEvidence }),
  }, {
    redWindows: [`windows is not green on ${target}: failure. ${dispatch}`],
    missingWindows: [`windows is not green on ${target}: no eligible nightly run. ${dispatch}`],
    allGreen: [],
    missingSpawn: [`no Windows spawn evidence on ${target}: receipt file is missing`],
  });
  assert.deepEqual(gateProblems({ ...clean, track: "cairn", spawnEvidence: missingEvidence }),
    [`no Windows spawn evidence on ${target}: receipt file is missing`]);
});

void test("spawn evidence must identify the deployed archive and a completed native Windows agent", () => {
  const clean = facts();
  const rows: [string, Partial<SpawnEvidenceReceipt>][] = [
    ["target SHA differs", { sha: live }],
    ["installed build SHA differs", { installedBuildSha: live }],
    ["archive digest differs", { archiveSha256: "4".repeat(64) }],
    ["Herdr endpoint is not a Windows named pipe", { herdrEndpoint: pipeUrl("/tmp/herdr.sock") }],
    ["Herdr endpoint is invalid", { herdrEndpoint: "invalid endpoint" }],
    ["platform is not win32", { platform: "linux" }],
    ["spawn smoke did not pass", { outcome: "failed" }],
    ["agent.start did not succeed", { startedAgentId: null }],
    ["agent stop was not confirmed", { stoppedAgentId: null }],
    ["agent stop was not confirmed", { stoppedAgentId: "different-agent" }],
  ];
  assert.deepEqual(rows.map(([, change]) => gateProblems({
    ...clean, spawnEvidence: { kind: "receipt", path: "receipt.json", receipt: { ...spawnReceipt, ...change } },
  })), rows.map(([problem]) => [`no Windows spawn evidence on ${target}: ${problem}`]));
});

void test("the spawn evidence reader reports absent and malformed receipts at the candidate path", () => {
  const directory = mkdtempSync(join(tmpdir(), "host-deploy-spawn-"));
  try {
    const path = join(directory, target + ".json");
    const missing = readSpawnEvidence(target, directory);
    writeFileSync(path, "{");
    const malformed = readSpawnEvidence(target, directory);
    writeFileSync(path, JSON.stringify({ ...spawnReceipt, schemaVersion: 2 }));
    const version = readSpawnEvidence(target, directory);
    writeFileSync(path, JSON.stringify({ ...spawnReceipt, sourceLog: "" }));
    const shape = readSpawnEvidence(target, directory);
    const invalidFormats = [{ sha: target.slice(1) }, { installedBuildSha: "not-a-sha" }, { archiveSha256: `sha256:${digest}` }];
    const formats = invalidFormats.map((fields) => {
      writeFileSync(path, JSON.stringify({ ...spawnReceipt, ...fields }));
      return readSpawnEvidence(target, directory);
    });
    writeFileSync(path, JSON.stringify(spawnReceipt));
    const valid = readSpawnEvidence(target, directory);
    assert.deepEqual({ missing, malformed, version, shape, valid }, {
      missing: { kind: "missing", path, error: "receipt file is missing" },
      malformed: { kind: "malformed", path, error: "receipt is not JSON" },
      version: { kind: "malformed", path, error: "unsupported receipt schema" },
      shape: { kind: "malformed", path, error: "receipt has invalid fields" },
      valid: { kind: "receipt", path, receipt: spawnReceipt },
    });
    assert.deepEqual(formats, invalidFormats.map(() => ({ kind: "malformed", path, error: "receipt has invalid fields" })));
    assert.deepEqual(gateProblems({ ...facts(), spawnEvidence: malformed }),
      [`no Windows spawn evidence on ${target}: receipt is not JSON`]);
    assert.deepEqual(gateProblems({ ...facts(), spawnEvidence: valid }), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

void test("deploy preflight refuses a live run with missing spawn evidence and reports it in dry mode", () => {
  const now = Date.parse("2026-12-09T05:00:00.000Z");
  const go = buildGo({
    mode: "run", track: "herdr", nodeId: "host-a", now, target, targetStage: "cairn-stage-a226ca4a-ci-20261209", digest,
    watchdog, rollbackArchiveSha256: "4".repeat(64),
    agents: [idle], tasks: { "cairn.herdr": "Running" }, runnerSha256: "d".repeat(64),
  });
  const gate = gateProblems({ ...facts(), spawnEvidence: { kind: "missing", path: "receipt.json", error: "receipt file is missing" } });
  const problems = [`no Windows spawn evidence on ${target}: receipt file is missing`];
  assert.deepEqual({
    run: preflight("run", gate, go, now),
    dry: preflight("dry", gate, { ...go, mode: "dry" }, now),
  }, {
    run: { refuse: true, problems },
    dry: { refuse: false, problems },
  });
});

const actionsPath = "repos/trig-point/cairn/actions";
const nightlyPath = `${actionsPath}/workflows/nightly.yml/runs?head_sha=${target}&per_page=100`;
const jobsPath = (id: number, attempt: number) => `${actionsPath}/runs/${String(id)}/attempts/${String(attempt)}/jobs?per_page=100`;
const nightlyRun = (id: number) => ({
  id, run_attempt: 1, html_url: runUrl(id), status: "completed",
  created_at: new Date(Date.UTC(2026, 11, 15, 18, 0, id)).toISOString(),
  head_sha: target, head_branch: "main", event: "schedule", display_title: "Nightly",
});
const windowsJob = (status = "completed", conclusion: string | null = "success") => ({ id: 81, name: "windows", status, conclusion });
const windowsFrom = (workflowRuns: unknown[], jobPages: Record<string, unknown[]>) =>
  readWindowsResult(target, (path) => {
    if (path === nightlyPath) return JSON.stringify({ workflow_runs: workflowRuns });
    const jobs = jobPages[path];
    assert.notEqual(jobs, undefined, path);
    return JSON.stringify({ jobs });
  });

void test("the Windows reader ignores probes, other SHAs and runs with skipped Windows jobs", () => {
  const green = nightlyRun(42);
  const skipped = nightlyRun(43);
  const otherSha = { ...nightlyRun(44), head_sha: live };
  const probe = { ...nightlyRun(45), display_title: "Runner probe", event: "workflow_dispatch" };
  const wrongEvent = { ...nightlyRun(46), event: "push" };
  const pages = { [jobsPath(42, 1)]: [windowsJob()], [jobsPath(43, 1)]: [windowsJob("completed", "skipped")] };
  assert.deepEqual({
    chosen: windowsFrom([skipped, green, otherSha, probe, wrongEvent], pages),
    onlySkipped: windowsFrom([skipped], pages),
  }, {
    chosen: successfulWindows,
    onlySkipped: { kind: "missing", error: "no eligible nightly run" },
  });
});

void test("a Windows-only nightly dispatch on the candidate SHA counts across refs", () => {
  const buildTag = { ...nightlyRun(42), event: "workflow_dispatch", display_title: "Nightly Windows only", head_branch: `nightly-${target}` };
  const branch = { ...buildTag, head_branch: "agent/nightly-check" };
  const fullDispatch = { ...nightlyRun(42), event: "workflow_dispatch" };
  const pages = { [jobsPath(42, 1)]: [windowsJob()] };
  assert.deepEqual([buildTag, branch, fullDispatch].map((run) => windowsFrom([run], pages)),
    [successfulWindows, successfulWindows, { kind: "missing", error: "no eligible nightly run" }]);
});

void test("a pending or failed nightly Windows job refuses with the run URL or dispatch command", () => {
  const clean = facts();
  const dispatch = `gh api --silent repos/trig-point/cairn/git/ref/tags/nightly-${target} || gh api --silent repos/trig-point/cairn/git/refs -f ref=refs/tags/nightly-${target} -f sha=${target}; ` +
    `gh workflow run nightly.yml --repo trig-point/cairn --ref nightly-${target} -f windows-only=true`;
  const wait = `Wait for ${successfulWindows.runUrl}`;
  const cases: [string, ReturnType<typeof windowsJob>[], string, string][] = [
    ["queued", [], "nightly run is queued with no windows job", wait],
    ["pending", [], "nightly run is pending with no windows job", wait],
    ["in_progress", [], "nightly run is in_progress with no windows job", wait],
    ["completed", [], "nightly run is completed with no windows job", dispatch],
    ["queued", [windowsJob("queued", null)], "windows job is queued", wait],
    ["in_progress", [windowsJob("in_progress", null)], "windows job is in_progress", wait],
    ["in_progress", [windowsJob("completed", "failure")], "failure", dispatch],
    ["completed", [{ ...windowsJob(), name: "windows-pair" }], "nightly run is completed with no windows job", dispatch],
    ["completed", [windowsJob("completed", "cancelled")], "cancelled", dispatch],
    ["completed", [windowsJob("completed", "timed_out")], "timed_out", dispatch],
    ["completed", [windowsJob("completed", null)], "windows job has no conclusion", dispatch],
  ];
  assert.deepEqual(cases.map(([status, jobs]) => {
    const windows = windowsFrom([{ ...nightlyRun(42), status }], { [jobsPath(42, 1)]: jobs });
    return gateProblems({ ...clean, windows });
  }), cases.map(([, , problem, next]) => [`windows is not green on ${target}: ${problem}. ${next}`]));
});

void test("a failed host read leaves the Windows and receipt readings in the deploy journal", () => {
  const stateDirectory = mkdtempSync(join(tmpdir(), "host-deploy-journal-"));
  try {
    const folder = join(stateDirectory, "deploy");
    const evidenceDirectory = join(stateDirectory, "spawn-evidence");
    const receiptPath = join(evidenceDirectory, target + ".json");
    mkdirSync(evidenceDirectory);
    writeFileSync(receiptPath, JSON.stringify(spawnReceipt));
    const responses = new Map<string, unknown>([
      [nightlyPath, { workflow_runs: [nightlyRun(42)] }],
      [jobsPath(42, 1), { jobs: [windowsJob()] }],
    ]);
    assert.throws(() => readDeployFacts({
      target, asset: { id: 7, digest, size: 10 }, mode: "run", track: "cairn", folder, evidenceDirectory,
    }, () => { throw new Error("host transport failed"); }, (path) => {
      assert.ok(responses.has(path), path);
      return JSON.stringify(responses.get(path));
    }), /host transport failed/u);
    const first = readFileSync(join(folder, "journal.jsonl"), "utf8").split("\n")[0]!;
    const entry = JSON.parse(first) as { step: unknown; windows: unknown; spawnEvidence: unknown };
    assert.equal(entry.step, "gate-readings");
    assert.deepEqual(entry.windows, successfulWindows);
    assert.deepEqual(entry.spawnEvidence, { path: receiptPath, verdict: "passed" });
  } finally { rmSync(stateDirectory, { recursive: true, force: true }); }
});

void test("the latest attempt of the newest nightly Windows run supersedes earlier results", () => {
  const older = nightlyRun(41);
  const latest = { ...nightlyRun(42), run_attempt: 2 };
  const staleGreen = { [jobsPath(41, 1)]: [windowsJob()], [jobsPath(42, 1)]: [windowsJob()] };
  const staleRed = { [jobsPath(41, 1)]: [windowsJob("completed", "failure")], [jobsPath(42, 1)]: [windowsJob("completed", "failure")] };
  assert.deepEqual({
    red: windowsFrom([older, latest], { ...staleGreen, [jobsPath(42, 2)]: [windowsJob("completed", "failure")] }),
    green: windowsFrom([older, { ...latest, status: "in_progress" }], { ...staleRed, [jobsPath(42, 2)]: [windowsJob()] }),
  }, {
    red: { ...successfulWindows, attempt: 2, conclusion: "failure" },
    green: { ...successfulWindows, attempt: 2, runStatus: "in_progress" },
  });
});

void test("GitHub read and payload errors give a missing Windows reading", () => {
  const badJson = readWindowsResult(target, () => "{");
  const badRun = windowsFrom([{ ...nightlyRun(42), run_attempt: null }], {});
  const badJob = windowsFrom([nightlyRun(42)], { [jobsPath(42, 1)]: [{ ...windowsJob(), status: null }] });
  const failedApi = readWindowsResult(target, () => { throw new Error("GitHub API unavailable"); });
  const run = { runId: 42, attempt: 1, runUrl: successfulWindows.runUrl, runStatus: "completed" };
  assert.deepEqual({ badJson, badRun, badJob, failedApi }, {
    badJson: { kind: "missing", error: "nightly run list is not JSON" },
    badRun: { kind: "missing", error: "invalid nightly run" },
    badJob: { kind: "missing", ...run, error: "invalid windows job" },
    failedApi: { kind: "missing", error: "GitHub API unavailable" },
  });
});

void test("the target archive comes from the shared pre-release only, else the operator picks another build", () => {
  const asset = { id: 7, name: `cairn-${target}.tar.gz`, state: "uploaded", digest: `sha256:${digest}`, size: 10, uploader: { login: "github-actions[bot]" } };
  const others = Array.from({ length: 100 }, (_, index) => ({ ...asset, id: 100 + index, name: `cairn-${index.toString(16).padStart(40, "0")}.tar.gz` }));
  const asked: string[] = [];
  const api = (shared: object[] | undefined) => (path: string): string => {
    asked.push(path);
    const page = Number(/^repos\/trig-point\/cairn\/releases\/5\/assets\?per_page=100&page=(\d+)$/u.exec(path)?.[1]);
    if (page && shared) return JSON.stringify(shared.slice((page - 1) * 100, page * 100));
    if (path.endsWith("/releases/tags/builds") && shared) return JSON.stringify({ id: 5 });
    throw new Error("gh api exited 1: gh: Not Found (HTTP 404)");
  };
  const found = { asset: { id: 7, digest, size: 10 } }, none = { problem: `build ${target} has no published archive. Pick one of the newest 180 builds.` };
  assert.deepEqual({
    second: readTargetArchive(target, api([...others, asset])),
    unfinished: readTargetArchive(target, api([{ ...asset, state: "starter" }])),
    stranger: readTargetArchive(target, api([{ ...asset, uploader: { login: "someone" } }])),
    noDigest: readTargetArchive(target, api([{ ...asset, digest: "" }])),
  }, { second: found, unfinished: none, stranger: none, noDigest: { problem: `Cannot verify build ${target}: build ${target} has invalid archive metadata` } });
  for (const [shared, requests] of [[[], ["tags/builds", "5/assets?per_page=100&page=1"]], [undefined, ["tags/builds"]]] as const) {
    asked.length = 0;
    assert.deepEqual(readTargetArchive(target, api(shared && [...shared])), none);
    assert.deepEqual(asked, requests.map(path => `repos/trig-point/cairn/releases/${path}`));
  }
  const unread = readTargetArchive(target, () => { throw new Error("gh api exited 1: HTTP 502"); });
  assert.deepEqual(unread, { problem: `Cannot verify build ${target}: gh api exited 1: HTTP 502` });
});

void test("an update tags its build once, and refuses a tag on another commit", () => {
  const tag = (commit: string, sha = commit) => ({ ref: `refs/tags/nightly-${commit}`, object: { type: "commit", sha } });
  const changes = (tags: object[], act: (command: (args: string[]) => string) => void) => {
    const calls: string[] = [];
    act((args) => {
      if (args.includes("--paginate")) { assert.equal(args.at(-1), "repos/trig-point/cairn/git/matching-refs/tags/nightly-"); return JSON.stringify([tags]); }
      calls.push(args.slice(2).join(" "));
      return "";
    });
    return calls;
  };
  assert.deepEqual(changes([tag(live)], (command) => { holdBuild(target, command); }), [`--method POST -f ref=refs/tags/nightly-${target} -f sha=${target} repos/trig-point/cairn/git/refs`]);
  assert.deepEqual(changes([tag(target)], (command) => { holdBuild(target, command); }), []);
  assert.throws(() => changes([tag(target, live)], (command) => { holdBuild(target, command); }), /names another commit/u);
});

void test("after a deploy the nightly tags of the rollback and of newer commits stay, and a failure stops nothing", (context) => {
  const printed = context.mock.method(console, "error", () => {});
  const [older, side, newer, unread, stuck] = ["1", "2", "3", "4", "5"].map((digit) => digit.repeat(40)) as [string, string, string, string, string];
  const statuses = new Map([[live, "behind"], [older, "behind"], [stuck, "behind"], [target, "identical"], [side, "diverged"], [newer, "ahead"]]);
  const removed: string[] = [];
  releaseHeldBuilds(target, live, (args) => {
    const endpoint = args.at(-1)!, commit = endpoint.slice(-40);
    if (args.includes("--paginate")) return JSON.stringify([[stuck, live, unread, newer, older, side, target].map((sha) => ({ ref: `refs/tags/nightly-${sha}`, object: { type: "commit", sha } }))]);
    if (endpoint === `repos/trig-point/cairn/compare/${target}...${commit}` && commit !== unread) return `${statuses.get(commit)!}\n`;
    if (args.includes("DELETE") && commit !== stuck) { removed.push(endpoint); return ""; }
    throw new Error("gh api exited 1: HTTP 502");
  });
  assert.deepEqual(removed, [older, side, target].map((commit) => `repos/trig-point/cairn/git/refs/tags/nightly-${commit}`));
  assert.equal(printed.mock.callCount(), 2);
  releaseHeldBuilds(target, live, () => { throw new Error("gh api exited 1: HTTP 502"); });
  assert.equal(printed.mock.callCount(), 3);
});

void test("a clean fleet passes the gates, and each condition the operator used to answer refuses on its own", () => {
  assert.deepEqual(gateProblems(facts()), []);
  const cases: [string, Partial<GateFacts>, RegExp][] = [
    ["red required check", { checkConclusions: ["failure"] }, /ci-result is not green/u],
    ["no required check", { checkConclusions: [] }, /ci-result is not green/u],
    ["not on main", { compareStatus: "diverged" }, /not on main/u],
    ["a live review round", { processes: ["node /x/run-and-notify.mts --pane w0C:p1"] }, /1 review rounds/u],
    ["a lane mid-push", { processes: ["git -C /w push origin agent/x"] }, /1 pushes/u],
    ["an agent the host cannot resume", { agents: [{ ...idle, sessionId: undefined }] }, /darkroom on w01:p1 is not allowed/u],
    ["an unnamed agent the host cannot resume", { agents: [{ ...idle, name: null, sessionId: undefined }] }, /agent unnamed on w01:p1 is not allowed/u],
    ["a working agent", { agents: [{ ...idle, status: "working" }] }, /darkroom on w01:p1 is working/u],
    ["clock skew", { skewMs: -31_000 }, /clock is -31 s off/u],
    ["a changed runner", { runnerSha256: "e".repeat(64) }, /installed runner differs/u],
    ["a hand-edited task action", { runnerAction: { ...facts().runnerAction, arguments: '--headless "E:\\x\\node.exe" "D:\\op\\other.mts"' } }, /task action/u],
    ["no task that ends a cut-off restore", { resumeState: "" }, /Cairn-deploy-resume is missing; run the runner's register/u],
    ["that task switched off", { resumeState: "Disabled" }, /Cairn-deploy-resume is Disabled; run the runner's register/u],
    ["a restore that goes on right now", { resumeState: "Running" }, /Cairn-deploy-resume is Running$/u],
    ["a runner already running", { runnerState: "Running" }, /runner task is Running/u],
    ["a runner task that may run only 15 minutes", { runnerLimit: "PT15M" }, new RegExp(`runner task limit is PT15M, less than ${String(RUN_TASK_MINUTES)} min; .*node scripts/host-deploy-runner\\.mts register$`, "u")],
    ["a runner task without a readable limit", { runnerLimit: "" }, new RegExp(`runner task limit is missing, less than ${String(RUN_TASK_MINUTES)} min`, "u")],
    ["an installing watchdog", { watchdog: { ...watchdog, deploy: { ...watchdog.deploy!, mode: "installing" } } }, /not a live deploy/u],
    ["a served build that is not the live release", { served: "f".repeat(40) }, /served build/u],
    ["target already live", { target: live, spawnEvidence: facts(live).spawnEvidence }, /already the live release/u],
  ];
  for (const [name, change, expected] of cases) {
    const problems = gateProblems({ ...facts(), ...change });
    assert.equal(problems.length, 1, `${name}: ${problems.join("; ")}`);
    assert.match(problems[0]!, expected, name);
  }
});

void test("the host facts read Herdr and its socket from either launcher shape", () => {
  // Mirrors the facts script's Pick: the first pattern that matches wins, and '' doubles a quote.
  const pick = (launcher: string, patterns: string[]) => patterns.map((pattern) => new RegExp(pattern, "mu").exec(launcher)?.[1]).find((found) => found !== undefined)?.replaceAll("''", "'");
  assert.deepEqual([pick(direct, LAUNCHER_HERDR), pick(direct, LAUNCHER_SOCKET)], [herdrExe, String.raw`D:\op's\herdr.sock`]);
  assert.deepEqual([pick(startGuard, LAUNCHER_HERDR), pick(startGuard, LAUNCHER_SOCKET)], [String.raw`D:\tools\herdr.exe`, String.raw`D:\tools\herdr.sock`]);
});

void test("both tracks refuse a legacy launcher and require readable launcher arguments", () => {
  assert.deepEqual(gateProblems({ ...facts(), track: "cairn", agents: [{ ...idle, sessionId: undefined, status: "working" }] }), []);
  for (const track of ["cairn", "herdr"] as const) {
    const legacy = gateProblems({ ...facts(), track, launcher: startGuard });
    assert.equal(legacy.length, 1, track);
    assert.match(legacy[0]!, /Close its lanes and stop Herdr before running cairn install --role host --restart-herdr/u, track);
    const malformed = gateProblems({ ...facts(), track, launcher: direct.replace("$programArguments", "$other") });
    assert.deepEqual(malformed, ["cairn.herdr launcher has no readable $programArguments line"], track);
  }
});

const machineFile = (folder: string): string => {
  const path = join(folder, "machine.json");
  writeFileSync(path, JSON.stringify({ sshHost: "host", origin: "https://[::1]", stateFile: join(folder, "state.json"), folder, alertCommand: ["unused"] }));
  return path;
};

void test("an update starts from a state file that still has receiptDir and drops the field", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "deploy-old-state-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "state.json"), JSON.stringify({ ...watchdog, deploy: { ...watchdog.deploy, receiptDir: "deploy-20261208-d17-host" } }));
  const read = hostDeploy.readDeployRequest(["--target", target, "--track", "cairn", "--mode", "run", "--node-id", "host-a", "--ssh-host", "host", "--watchdog", machineFile(folder)]);
  assert.deepEqual(gateProblems({ ...facts(), watchdog: read.watchdog }), []);
  const installing = JSON.parse(watchdogRecord("installing", target, "cairn-stage-a226ca4a-ci-20261212", read.live, 0, digest)) as WatchdogState;
  assert.deepEqual(installing, { expected: live, deploy: { release: target, previous: live, stage: "C:/work/cairn-stage-a226ca4a-ci-20261212",
    previousStage: watchdog.deploy!.stage, mode: "installing", goDigest: digest, startedAt: "1970-01-01T00:00:00.000Z" } });
});

void test("--track is required, with no default", () => {
  const base = ["--target", target, "--mode", "dry", "--node-id", "host-a", "--ssh-host", "host", "--watchdog", "machine.json"];
  assert.equal(readArgs([...base, "--track", "cairn"]).track, "cairn");
  assert.equal(readArgs([...base, "--track", "herdr"]).track, "herdr");
  assert.throws(() => readArgs(base), /--track cairn\|herdr/u, "no --track");
  assert.throws(() => readArgs([...base, "--track", "keep"]), /--track cairn\|herdr/u, "an unknown track");
});

void test("only the herdr track asks the host for its agent list", () => {
  const rollback = watchdog.deploy!;
  assert.equal(factsScript("herdr", "stage", target, rollback).includes(" agent list"), true);
  const cairn = factsScript("cairn", "stage", target, rollback);
  assert.equal(cairn.includes(" agent list"), false);
});

void test("the host facts script reads the launcher as a plain string on both tracks", () => {
  for (const track of ["cairn", "herdr"] as const) {
    const script = factsScript(track, "stage", target, watchdog.deploy!);
    assert.match(script, /^\$launcher=\[string\]\(Get-Content -LiteralPath .+ -Raw\)$/mu, track);
  }
});

void test("a symlinked path to the script counts as the script, and an unrelated path does not", () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "host-deploy-go-main-")));
  try {
    const script = join(folder, "host-deploy-go.mts");
    const link = join(folder, "linked-script.mts");
    const other = join(folder, "other.mts");
    writeFileSync(script, "");
    writeFileSync(other, "");
    symlinkSync(script, link);
    const moduleUrl = pathToFileURL(script).href;
    assert.equal(isMainModule(script, moduleUrl), true, "the real path");
    assert.equal(isMainModule(link, moduleUrl), true, "a symlink to it");
    assert.equal(isMainModule(other, moduleUrl), false, "another file");
    assert.equal(isMainModule(undefined, moduleUrl), false, "no entry path");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

void test("the go file the M5 writes for each track is one the runner's own parser accepts", () => {
  const now = Date.parse("2026-12-09T05:00:00.000Z");
  for (const track of ["cairn", "herdr"] as const) {
    const go = buildGo({
      mode: "dry", track, nodeId: "host-a", now, target, targetStage: "cairn-stage-a226ca4a-ci-20261209", digest, watchdog, rollbackArchiveSha256: "4".repeat(64),
      agents: [idle, { ...idle, name: "fresh", pane: "w02:p1", sessionId: undefined },
        { ...idle, name: null, pane: "w03:p1" }, { ...idle, name: null, pane: "w04:p1", sessionId: undefined }], tasks: { "cairn.sidecar": "Running", "cairn.herdr": "Running", "cairn.old": "Disabled" }, runnerSha256: "d".repeat(64),
    });
    assert.deepEqual(parseGo(Buffer.from(JSON.stringify(go)), now + 1000), go, track);
    assert.deepEqual({ track: go.track, rollback: [go.rollback.sha, go.rollback.stage], tasks: go.expectedTasks, herdr: Object.hasOwn(go, "herdr") }, { track, rollback: [live, "cairn-stage-1642a099-20261208"], tasks: ["cairn.herdr", "cairn.sidecar"], herdr: false }, track);
    assert.deepEqual(go.allow.map((entry) => [entry.name, entry.pane]), track === "herdr" ? [["darkroom", "w01:p1"], [null, "w03:p1"]] : [], track);
  }
});

void test("a dropped upload leaves only a temp file, so the retry sends the archive again", () => {
  const archive = `cairn-${target}.tar.gz`;
  const onHost = (host: unknown) => ({ name: archive, sha256: digest, host });
  const batch = uploadBatch([{ local: "/tmp/a", remote: `/C:/work/stage/${archive}`, final: "'C:\\work\\stage\\a'", sha256: digest }], ["/C:/work/stage"]);
  assert.equal(batch, `-mkdir /C:/work/stage\nput /tmp/a /C:/work/stage/${archive}.${digest}.tmp\n`);
  assert.deepEqual(stagePlan(onHost(null), "run"), { problems: [], send: true });
  assert.deepEqual(stagePlan(onHost(digest), "run"), { problems: [], send: false });
  assert.deepEqual(stagePlan(onHost("6".repeat(64)), "run"), { problems: [`the host holds a different ${archive} under the target stage`], send: false });
  assert.deepEqual(stagePlan(onHost(null), "dry").problems, ["target is not staged; a dry go stages nothing"]);
});

void test("the installing watchdog record names the go digest and expects the old release until DONE", () => {
  const goDigest = "7".repeat(64);
  const installing = JSON.parse(watchdogRecord("installing", target, "cairn-stage-a226ca4a-ci-20261212", watchdog.deploy!, 0, goDigest)) as WatchdogState;
  const done = JSON.parse(watchdogRecord("live", target, "cairn-stage-a226ca4a-ci-20261212", watchdog.deploy!, 0, goDigest)) as WatchdogState;
  assert.deepEqual([installing.expected, installing.deploy?.mode, (installing.deploy as { goDigest?: string }).goDigest], [live, "installing", goDigest]);
  assert.deepEqual([done.expected, done.deploy?.mode, done.deploy?.release, done.deploy?.previous], [target, "live", target, live]);
});

void test("publish-only retries the pinned live receipt with its original rollback", () => {
  const options = { digest, alias: "host", machinePath: "machine.json" };
  assert.deepEqual(hostDeploy.readPublishOnlyArgs([
    "--publish-only", digest, "--ssh-host", options.alias, "--watchdog", options.machinePath,
  ]), options);
  const state = JSON.parse(watchdogRecord("live", target, "target-stage", watchdog.deploy!, 0, digest)) as WatchdogState;
  const receipt = { digest, mode: "run", outcome: "DONE", target: { sha: target, stage: "target-stage" },
    rollback: { sha: live, stage: "cairn-stage-1642a099-20261208" } };
  const reading = { claimed: true, taskState: "Ready", served: target, receipt };
  const published: string[][] = [];
  const publish = (releaseSha: string, rollbackSha: string): string => {
    published.push([releaseSha, rollbackSha]);
    return "v0.24.1";
  };
  assert.match(gateProblems({ ...facts(), target, watchdog: state, served: target }).join("\n"), /already the live release/u);
  assert.equal(hostDeploy.retryDeployPublication(state, digest, reading, publish), "v0.24.1");
  for (const invalid of [
    { ...reading, receipt: undefined },
    { ...reading, claimed: false },
    { ...reading, taskState: "Running" },
    { ...reading, served: live },
    { ...reading, receipt: { ...receipt, digest: "f".repeat(64) } },
    { ...reading, receipt: { ...receipt, mode: "dry" } },
    { ...reading, receipt: { ...receipt, outcome: "ROLLED-BACK" } },
    { ...reading, receipt: { ...receipt, outcome: "RESUME-UNCONFIRMED" } },
    { ...reading, receipt: { ...receipt, rollback: { ...receipt.rollback, sha: "f".repeat(40) } } },
  ]) {
    assert.throws(() => hostDeploy.retryDeployPublication(state, digest, invalid, publish), /live deploy receipt/u);
  }
  assert.throws(() => hostDeploy.retryDeployPublication(watchdog, digest, reading, publish), /live deploy receipt/u);
  assert.deepEqual(published, [[target, live]]);
});

void test("first publication waits for a stopped runner and matching live readback", async () => {
  const state = JSON.parse(watchdogRecord("live", target, "target-stage", watchdog.deploy!, 0, digest)) as WatchdogState;
  const receipt = { digest, mode: "run", outcome: "DONE", target: { sha: target, stage: "target-stage" },
    rollback: { sha: live, stage: "cairn-stage-1642a099-20261208" } };
  const ready = { claimed: true, taskState: "Ready", served: target, receipt };
  const running = { ...ready, taskState: "Running" };
  const events: string[] = [];
  const publish = (releaseSha: string, rollbackSha: string) => {
    events.push("publish");
    assert.equal(releaseSha, target);
    assert.equal(rollbackSha, live);
    return "v0.24.1";
  };
  const wait = () => { events.push("wait"); return Promise.resolve(); };
  const answers = [running, { ...ready, served: live }, ready];
  const tag = await hostDeploy.publishAfterReadback(state, digest, () => {
    const answer = answers.shift()!;
    events.push("read");
    return answer;
  }, wait, publish);
  assert.equal(tag, "v0.24.1");
  assert.deepEqual(events, ["read", "wait", "read", "wait", "read", "publish"]);

  events.length = 0;
  await assert.rejects(hostDeploy.publishAfterReadback(state, digest, () => {
    events.push("read");
    return running;
  }, wait, publish), /live deploy receipt.*3 attempts/u);
  assert.deepEqual(events, ["read", "wait", "read", "wait", "read"]);
});

void test("the poll reads the claim, then the task state, then the receipt", () => {
  const script = pollScript(digest);
  const order = ["$claimed=", "$state=", "$receipt="].map((marker) => script.indexOf(marker));
  assert.ok(order.every((index) => index >= 0), order.join(","));
  assert.deepEqual([...order].sort((left, right) => left - right), order);
});

// The same table as the PR body, written out by hand: U untouched, R restore, K keep, L live, A alert-only, then the exit code.
// Columns are the retire's reading: confirmed, contradicted, unread. Receipt rows are split by the receipt's outcome.
const UNWIND_SPEC: Record<"run" | "dry", Record<string, [string, string, string]>> = {
  run: {
    "not-started": ["U2", "U2", "U2"], staged: ["U1", "U1", "U1"], placed: ["U1", "U1", "U1"],
    armed: ["R1", "K1", "K1"], published: ["R2", "K1", "K1"], started: ["R1", "K1", "K1"], claimed: ["K1", "K1", "K1"],
    "receipt DONE": ["L0", "L0", "L1"], "receipt REFUSED": ["R2", "R2", "R2"], "receipt FAILED": ["K1", "K1", "K1"], "receipt DRY": ["K1", "K1", "K1"],
    "receipt ROLLED-BACK": ["R1", "R1", "R1"], "receipt RESUME-UNCONFIRMED": ["L5", "L5", "L5"],
    "receipt EXTERNAL-OUTAGE": ["A3", "A3", "A3"], "receipt ROLLBACK-UNSAFE": ["A3", "A3", "A3"],
  },
  dry: {
    "not-started": ["U2", "U2", "U2"], staged: ["U1", "U1", "U1"], placed: ["U1", "U1", "U1"],
    armed: ["U1", "U1", "U1"], published: ["U2", "U1", "U1"], started: ["U1", "U1", "U1"], claimed: ["U1", "U1", "U1"],
    "receipt DONE": ["U1", "U1", "U1"], "receipt REFUSED": ["U2", "U2", "U2"], "receipt FAILED": ["U1", "U1", "U1"], "receipt DRY": ["U0", "U0", "U1"],
    "receipt ROLLED-BACK": ["U1", "U1", "U1"], "receipt RESUME-UNCONFIRMED": ["U1", "U1", "U1"],
    "receipt EXTERNAL-OUTAGE": ["U3", "U3", "U3"], "receipt ROLLBACK-UNSAFE": ["U3", "U3", "U3"],
  },
};

void test("every step reached and host reading has one watchdog result and exit code", () => {
  const letter: Record<Plan["watchdog"], string> = { untouched: "U", restore: "R", keep: "K", live: "L", "alert-only": "A" };
  const readings: Reading[] = ["confirmed", "contradicted", "unread"];
  const outcomes = ["DONE", "REFUSED", "FAILED", "DRY", "ROLLED-BACK", "RESUME-UNCONFIRMED", "EXTERNAL-OUTAGE", "ROLLBACK-UNSAFE"];
  const rows = [...STEPS.filter((step) => step !== "receipt"), ...outcomes.map((outcome) => `receipt ${outcome}`)];
  for (const outcome of outcomes) {
    assert.deepEqual(pollNext({ reached: "claimed" }, { claimed: true, taskState: "Ready", receipt: { outcome } }, 0, 0),
      { progress: { reached: "receipt", outcome }, done: true });
    assert.deepEqual(unwindFrom({ reached: "claimed" }, { claimed: true, taskState: "Ready", receipt: { outcome } }),
      { step: "receipt", reading: "confirmed", outcome });
  }
  for (const mode of ["run", "dry"] as const) {
    assert.deepEqual(Object.keys(UNWIND_SPEC[mode]).sort(), [...rows].sort(), mode);
    for (const row of rows) {
      const [step, outcome] = row.split(" ") as [(typeof STEPS)[number], string | undefined];
      const actual = readings.map((reading) => {
        const plan = decide(mode, step, reading, outcome, 0);
        return `${letter[plan.watchdog]}${String(plan.exitCode)}`;
      });
      assert.deepEqual(actual, UNWIND_SPEC[mode][row], `${mode} ${row}`);
    }
  }
  // A dry go with M5 problems cannot pass, though its outcome stays DRY.
  assert.deepEqual(decide("dry", "receipt", "confirmed", "DRY", 1), { watchdog: "untouched", exitCode: 2 });
});

void test("a held outcome records no deploy in run mode and never publishes", async (context) => {
  const folder = mkdtempSync(join(tmpdir(), "deploy-hold-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const statePath = join(folder, "state.json");
  const machinePath = machineFile(folder);
  const beforePath = join(folder, "watchdog-before.json");
  const originalState = Buffer.from(JSON.stringify(watchdog));
  for (const outcome of ["EXTERNAL-OUTAGE", "ROLLBACK-UNSAFE"]) {
    writeFileSync(statePath, originalState);
    const details = { statePath, originalState, outcome, target, digest, folder };
    const makeLive = () => { throw new Error("a held outcome must never build a live record"); };
    const dry = decide("dry", "receipt", "confirmed", outcome, 0);
    assert.deepEqual(dry, { watchdog: "untouched", exitCode: 3 });
    assert.equal(hostDeploy.applyWatchdogPlan(dry, details, makeLive), undefined);
    assert.deepEqual(readFileSync(statePath), originalState);
    const plan = decide("run", "receipt", "unread", outcome, 0);
    assert.deepEqual(plan, { watchdog: "alert-only", exitCode: 3 });
    assert.equal(hostDeploy.applyWatchdogPlan(plan, details, makeLive), undefined);
    const held = JSON.parse(readFileSync(statePath, "utf8")) as WatchdogState;
    assert.deepEqual(held, { expected: target, deploy: null });
    assert.deepEqual(JSON.parse(readFileSync(`${statePath}.held.json`, "utf8")), { outcome, target, digest, beforePath });
    for (const args of [["--publish-only", digest], ["--target", target, "--track", "cairn", "--mode", "run", "--node-id", "host-a"]]) {
      assert.throws(() => hostDeploy.readDeployRequest([...args, "--ssh-host", "host", "--watchdog", machinePath]),
        (error: Error) => error.message.includes(digest) && error.message.includes(beforePath));
    }
    let published = false;
    const publish = () => { published = true; return "v0.24.1"; };
    assert.equal(await releasePublication("run", plan.exitCode, outcome, publish), undefined);
    assert.throws(() => hostDeploy.retryDeployPublication(held, digest, {}, publish), /live deploy receipt/u);
    assert.equal(published, false);
  }
});

void test("a held restore that left Cairn off sends a person to the page, never to the tasks", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "deploy-restore-hold-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const statePath = join(folder, "state.json");
  const originalState = Buffer.from(JSON.stringify(watchdog));
  const outcome = "ROLLBACK-UNSAFE";
  const details = { statePath, originalState, outcome, target, digest, folder,
    receipt: { outcome, rollbackFailure: { step: "rollback-restore", reason: "tracked-work restore timed out" } } };
  hostDeploy.applyWatchdogPlan(decide("run", "receipt", "confirmed", outcome, 0), details, () => assert.fail("unexpected live record"));
  const args = ["--publish-only", digest, "--ssh-host", "host", "--watchdog", machineFile(folder)];
  const recovery = `Cairn may be half restored there. Do not start its tasks. Follow docs/wiki/install/go-back.md. Run --adopt-held ${digest} only once the new release or the old one serves again.`;
  assert.throws(() => hostDeploy.readDeployRequest(args), (error: Error) => {
    assert.match(error.message, new RegExp(`${recovery}$`, "u"));
    return true;
  });
  hostDeploy.applyWatchdogPlan(decide("run", "receipt", "confirmed", outcome, 0), {
    ...details, receipt: { ...details.receipt, rollbackRestart: { healthy: false } },
  }, () => assert.fail("unexpected live record"));
  assert.throws(() => hostDeploy.readDeployRequest(args), (error: Error) => {
    assert.ok(!error.message.includes(recovery), error.message);
    return true;
  });
});

void test("adopt-held requires the pinned receipt and served build and leaves publication disabled", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "deploy-adopt-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const statePath = join(folder, "state.json");
  const targetStage = `cairn-stage-${target.slice(0, 8)}-fixture`;
  const outcome = "ROLLBACK-UNSAFE";
  const originalState = Buffer.from(JSON.stringify(watchdog));
  const go = buildGo({ mode: "run", track: "cairn", nodeId: "host-a", now: Date.now(), target, targetStage,
    digest, watchdog, rollbackArchiveSha256: digest,
    agents: [], tasks: { "cairn.herdr": "Running" }, runnerSha256: digest });
  const goBytes = Buffer.from(JSON.stringify(go));
  const goDigest = sha256(goBytes);
  writeFileSync(join(folder, "go.json"), goBytes);
  writeFileSync(join(folder, "watchdog-before.json"), originalState);
  const plan = decide("run", "receipt", "confirmed", outcome, 0);
  assert.equal(plan.watchdog, "alert-only");
  hostDeploy.applyWatchdogPlan(plan, { statePath, originalState, outcome, target, digest: goDigest, folder }, () => assert.fail("unexpected live record"));
  const held = readFileSync(statePath);
  const receipt = { digest: goDigest, mode: "run", outcome, target: { sha: target, stage: targetStage },
    rollback: { sha: live, stage: "cairn-stage-1642a099-20261208" } };
  const reading = { served: target, health: "ok", unfinishedRestores: 0, claimed: true, taskState: "Ready", receipt };
  assert.throws(() => hostDeploy.adoptHeld(statePath, held, digest, () => assert.fail("unexpected host read")), /held deployment/u);
  const back = { ...reading, served: live, receipt: { ...receipt, outcome: "ROLLED-BACK", earlier: { outcome } } };
  const byHand = { ...reading, served: live };
  for (const wrong of [{ ...byHand, unfinishedRestores: 1 }, { ...byHand, unfinishedRestores: undefined }, ...[reading, back, byHand].flatMap((one) => [{ ...one, health: "HTTP 503" }, { ...one, health: undefined }]), { ...back, served: target }, { ...back, receipt: { ...back.receipt, earlier: undefined } }, { ...reading, receipt: { ...receipt, digest } },
    { ...reading, receipt: { ...receipt, outcome: "DONE" } }, { ...reading, taskState: "Running" }]) {
    assert.throws(() => hostDeploy.adoptHeld(statePath, held, goDigest, () => wrong), /matching held receipt/u);
    assert.deepEqual(readFileSync(statePath), held);
    assert.equal(existsSync(`${statePath}.held.json`), true);
  }
  const hold = readFileSync(`${statePath}.held.json`);
  for (const old of [back, byHand]) {
    hostDeploy.adoptHeld(statePath, held, goDigest, () => old);
    assert.deepEqual([readFileSync(statePath), existsSync(`${statePath}.held.json`)], [originalState, false], "the old release is the live one again");
    writeFileSync(statePath, held);
    writeFileSync(`${statePath}.held.json`, hold);
  }
  hostDeploy.adoptHeld(statePath, held, goDigest, () => reading);
  const adopted = JSON.parse(readFileSync(statePath, "utf8")) as WatchdogState;
  assert.deepEqual([adopted.expected, adopted.deploy?.previous, adopted.deploy?.mode], [target, live, "live"]);
  assert.equal(existsSync(`${statePath}.held.json`), false);
  assert.throws(() => hostDeploy.retryDeployPublication(adopted, goDigest, reading, () => assert.fail("unexpected publication")), /live deploy receipt/u);
});

void test("the retire reading confirms only a host that shows the runner went no further and is not running", () => {
  assert.equal(classifyReading("armed", { claimed: false, taskState: "Ready" }), "confirmed");
  assert.equal(classifyReading("published", { claimed: true, taskState: "Ready" }), "contradicted");
  assert.equal(classifyReading("started", { claimed: false, taskState: "Running" }), "contradicted");
  assert.equal(classifyReading("claimed", { claimed: true, taskState: "Ready" }), "confirmed");
  assert.equal(classifyReading("claimed", { claimed: true, taskState: "Running" }), "contradicted");
  assert.equal(classifyReading("receipt", { claimed: true, taskState: "Ready" }), "confirmed");
  assert.equal(classifyReading("armed", { claimed: false }), "contradicted");
  assert.equal(classifyReading("armed", undefined), "unread");
});

void test("the poll follows the host to the furthest step and stops only on evidence or the deadline", () => {
  const read = (claimed: boolean, taskState: string, outcome?: string) => ({ claimed, taskState, receipt: outcome === undefined ? null : { outcome } });
  const next = (reached: (typeof STEPS)[number], poll: Parameters<typeof pollNext>[1], sinceStartMs = 10_000, sinceArmMs = 10_000) => pollNext({ reached }, poll, sinceStartMs, sinceArmMs);
  const cases: [string, ReturnType<typeof pollNext>, ReturnType<typeof pollNext>][] = [
    ["an unread host after an unacknowledged publish", next("armed", undefined), { progress: { reached: "armed" }, done: false }],
    ["an idle host after an unacknowledged publish", next("armed", read(false, "Ready")), { progress: { reached: "armed" }, done: true }],
    ["a runner that started before the ssh drop", next("armed", read(false, "Running")), { progress: { reached: "started" }, done: false }],
    ["a published go not started yet", next("published", read(false, "Ready"), 30_000), { progress: { reached: "published" }, done: false }],
    ["a published go never started", next("published", read(false, "Ready"), 90_000), { progress: { reached: "published" }, done: true }],
    ["a runner that stopped before its claim", next("started", read(false, "Ready")), { progress: { reached: "started" }, done: true }],
    ["a claimed runner still working", next("published", read(true, "Running")), { progress: { reached: "claimed" }, done: false }],
    ["a claimed runner that died", next("published", read(true, "Ready")), { progress: { reached: "claimed" }, done: true }],
    ["a receipt", next("claimed", read(true, "Ready", "DONE")), { progress: { reached: "receipt", outcome: "DONE" }, done: true }],
    ["a receipt the runner rolled back itself", next("claimed", read(true, "Ready", "ROLLED-BACK")), { progress: { reached: "receipt", outcome: "ROLLED-BACK" }, done: true }],
    ["a receipt with an unknown outcome", next("claimed", read(true, "Ready", "MAYBE")), { progress: { reached: "receipt", outcome: "FAILED" }, done: true }],
    ["the deadline", next("claimed", undefined, POLL_DEADLINE_MS, POLL_DEADLINE_MS), { progress: { reached: "claimed" }, done: true }],
  ];
  for (const [name, actual, expected] of cases) assert.deepEqual(actual, expected, name);
});

void test("the poll leaves the runner's wait for a judge out of its deadline, also once the wait is over or the host is not read", () => {
  const armed = Date.parse("2026-12-09T05:00:00.000Z"), at = (minutes: number) => armed + minutes * 60_000;
  const deadlineMin = POLL_DEADLINE_MS / 60_000;
  const wait = { waitedMs: 0, rounds: ["round-1"], since: new Date(at(1)).toISOString(), until: new Date(at(41)).toISOString() };
  const poll = (minutes: number, seen: JudgeWait | undefined, read = true) =>
    pollNext({ reached: "claimed", ...(read || seen === undefined ? {} : { wait: seen }) }, read ? { claimed: true, taskState: "Running", receipt: null, wait: seen ?? null } : undefined, 0, at(minutes) - armed, at(minutes)).done;
  assert.deepEqual([poll(deadlineMin - 0.1, undefined), poll(deadlineMin, undefined)], [false, true]);
  assert.equal(poll(40, wait), false, "a running wait");
  assert.deepEqual([poll(deadlineMin + 39.9, wait, false), poll(deadlineMin + 40, wait, false)], [false, true], "an unread host counts up to the last known end");
  const over = { waitedMs: 30 * 60_000 };
  assert.deepEqual([poll(deadlineMin + 29.9, over), poll(deadlineMin + 30, over)], [false, true], "a finished wait");
  assert.equal(judgeWaitLine(wait, at(20)), "Waiting for the review judge of round round-1: 19 min so far, until 12:41 AM ET at the latest");
  assert.equal(judgeWaitLine(over, at(20)), undefined);
  assert.equal(judgeWaitMs({ ...wait, until: "never" }, at(20)), 0, "an unreadable wait never holds the poll open");
});

void test("a backup that runs while the go is written isn't expected to run after the update", () => {
  const go = buildGo({ mode: "run", track: "cairn", nodeId: "host-a", now: Date.now(), target, targetStage: "cairn-stage-a226ca4a-ci-20261209", digest, watchdog, rollbackArchiveSha256: "4".repeat(64),
    agents: [], tasks: { "cairn.herdr": "Running", "cairn.sidecar": "Running", "cairn.backup-canonical": "Running" }, runnerSha256: "d".repeat(64) });
  assert.deepEqual(go.expectedTasks, ["cairn.herdr", "cairn.sidecar"]);
});

void test("a go file the runner would refuse stops a dry go and a run before anything is staged", () => {
  const now = Date.parse("2026-12-09T05:00:00.000Z");
  const input = {
    mode: "run" as const, track: "herdr" as const, nodeId: "host-a", now, target, targetStage: "cairn-stage-a226ca4a-ci-20261209", digest, watchdog, rollbackArchiveSha256: "4".repeat(64),
    agents: [idle], tasks: { "cairn.herdr": "Running" }, runnerSha256: "d".repeat(64),
  };
  // A stage name reused from the live deploy, as `--target-stage` from shell history would give.
  const reused = buildGo({ ...input, targetStage: "cairn-stage-1642a099-20261208" });
  assert.deepEqual(preflight("dry", [], reused, now), { refuse: true, problems: ["go.target.stage does not name go.target.sha"] });
  assert.deepEqual(preflight("run", [], buildGo({ ...input, tasks: { "cairn.herdr": "Ready" } }), now), { refuse: true, problems: ["go.expectedTasks must include cairn.herdr"] });
  // Other M5 problems stop a run, while a dry go still goes on to the runner's preflight.
  assert.deepEqual(preflight("dry", ["1 pushes are running"], buildGo(input), now), { refuse: false, problems: ["1 pushes are running"] });
  assert.deepEqual(preflight("run", ["1 pushes are running"], buildGo(input), now), { refuse: true, problems: ["1 pushes are running"] });
  assert.deepEqual(preflight("run", [], buildGo(input), now), { refuse: false, problems: [] });
});

void test("the retire removes the temp file, moves the go file aside, then reads the claim, the task state and the receipt", () => {
  const script = retireScript(digest);
  assert.ok(script.includes(`go.json.${digest}.tmp`), "names the temp file sendGo writes");
  const order = ["Remove-Item", "Move-Item", "$claimed=", "$state=", "$receipt="].map((marker) => script.indexOf(marker));
  assert.ok(order.every((index) => index >= 0), order.join(","));
  assert.deepEqual([...order].sort((left, right) => left - right), order);
});

void test("a receipt read at the retire is the result when the last polls were unread", () => {
  // The host was unreadable until the deadline and readable again at the retire, after the runner finished.
  const finished = unwindFrom({ reached: "claimed" }, { claimed: true, taskState: "Ready", receipt: { outcome: "DONE" } });
  assert.deepEqual(finished, { step: "receipt", reading: "confirmed", outcome: "DONE" });
  assert.deepEqual(decide("run", finished.step, finished.reading, finished.outcome, 0), { watchdog: "live", exitCode: 0 });
  assert.deepEqual(unwindFrom({ reached: "claimed" }, { claimed: true, taskState: "Ready", receipt: null }), { step: "claimed", reading: "confirmed", outcome: undefined });
  assert.deepEqual(unwindFrom({ reached: "receipt", outcome: "REFUSED" }, undefined), { step: "receipt", reading: "unread", outcome: "REFUSED" });
});

void test("a Queued or Unknown task keeps the watchdog armed and the poll waiting", () => {
  for (const taskState of ["Queued", "Unknown"]) {
    for (const step of ["armed", "published", "started"] as const) {
      const reading = classifyReading(step, { claimed: false, taskState });
      assert.equal(reading, "contradicted", `${taskState} at ${step}`);
      assert.deepEqual(decide("run", step, reading, undefined, 0), { watchdog: "keep", exitCode: 1 }, `${taskState} at ${step}`);
    }
    assert.equal(classifyReading("claimed", { claimed: true, taskState }), "contradicted", taskState);
    assert.equal(pollNext({ reached: "armed" }, { claimed: false, taskState, receipt: null }, 10_000, 10_000).done, false, taskState);
    assert.equal(pollNext({ reached: "published" }, { claimed: true, taskState, receipt: null }, 10_000, 10_000).done, false, taskState);
  }
  assert.equal(classifyReading("armed", { claimed: false, taskState: "Disabled" }), "confirmed");
});

const keptStages = ["cairn-stage-a226ca4a-ci-20261223", "cairn-stage-1642a099-20261208"];

void test("the stage cleanup script deletes only real, fitting, unkept directories and reports each one that stayed", () => {
  const script = stageCleanupScript(keptStages, "C:\\it's");
  for (const part of [
    `$keep=@('${keptStages[0]!}','${keptStages[1]!}')`,
    "Get-ChildItem -LiteralPath 'C:\\it''s' -Directory -Force",
    "$folder.Name -cnotmatch '^cairn-stage-([0-9a-f]{8})-[A-Za-z0-9-]{1,32}$' -or $keep -contains $folder.Name -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)){ continue }",
    "try { [IO.Directory]::Delete($folder.FullName,$true); $removed++ } catch { $stayed+=",
    "Emit ([pscustomobject]@{removed=$removed;stayed=@($stayed)})",
  ]) assert.ok(script.includes(part), part);
});

const cleanupCase = (context: { after: (cleanup: () => void) => void }, stage = keptStages[0], previousStage: string | undefined = keptStages[1]) => {
  const folder = mkdtempSync(join(tmpdir(), "deploy-clean-state-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const statePath = join(folder, "state.json");
  const liveRecord = JSON.stringify({ expected: target, deploy: { stage: `C:/work/${String(stage)}`, previousStage: previousStage === undefined ? undefined : `C:/work/${previousStage}`, mode: "live" } });
  writeFileSync(statePath, liveRecord);
  return { mode: "run" as const, outcome: "DONE", liveRecord, statePath };
};

void test("a finished update keeps the two stages its live record names and reports what the host did", (context) => {
  const input = cleanupCase(context);
  const events: string[] = [];
  const saved: string[] = [];
  const report = (answer: Record<string, unknown>) => cleanOldStages(input, (script) => {
    assert.ok(script.includes(`$keep=@('${keptStages[0]!}','${keptStages[1]!}')`), script);
    events.push("call");
    return answer;
  }, () => events.push("announce"), (result) => saved.push(result));
  const shown = [
    report({ removed: 3, stayed: [] }),
    report({ removed: 1, stayed: [{ name: "cairn-stage-bbbbbbbb-x", reason: "in use" }] }),
    report({ removed: 0, stayed: [] }),
  ];
  assert.deepEqual(shown, [
    "Old staging folders deleted: 3, not fully deleted: 0",
    "Old staging folders deleted: 1, not fully deleted: 1\n  cairn-stage-bbbbbbbb-x: in use",
    "No old staging folders to delete",
  ]);
  assert.deepEqual(saved, shown);
  assert.deepEqual(events.slice(0, 2), ["announce", "call"]);
});

void test("only a DONE run with a live record asks the host to delete stage folders", (context) => {
  const input = cleanupCase(context);
  const others = ["REFUSED", "FAILED", "ROLLED-BACK", "RESUME-UNCONFIRMED", "ROLLBACK-UNSAFE", "EXTERNAL-OUTAGE", undefined].map((outcome) => ({ ...input, outcome }));
  for (const skipped of [...others, { ...input, mode: "dry" as const }, { ...input, liveRecord: undefined }]) {
    assert.equal(cleanOldStages(skipped, () => assert.fail("unexpected host call"), () => assert.fail("unexpected line"), () => assert.fail("unexpected journal line")), undefined, String(skipped.outcome));
  }
});

void test("a stage cleanup that cannot be trusted deletes nothing, and a failed call is reported instead of thrown", (context) => {
  const refused = (input: ReturnType<typeof cleanupCase>) => cleanOldStages(input, () => assert.fail("unexpected host call"), () => assert.fail("unexpected line"), () => {});
  const unnamed = "Kept all staging folders: the live record does not name both stages to keep";
  assert.equal(refused(cleanupCase(context, keptStages[0], "kit")), unnamed);
  const missing = cleanupCase(context);
  missing.liveRecord = JSON.stringify({ expected: target, deploy: { stage: `C:/work/${keptStages[0]!}` } });
  writeFileSync(missing.statePath, missing.liveRecord);
  assert.equal(refused(missing), unnamed);
  const changed = cleanupCase(context);
  writeFileSync(changed.statePath, "{}");
  assert.equal(refused(changed), "Kept all staging folders: the watchdog state changed");
  assert.equal(cleanOldStages(cleanupCase(context), () => { throw new Error("ssh timed out"); }, () => {}, () => {}),
    "Old staging folder cleanup not confirmed: ssh timed out");
  assert.equal(cleanOldStages(cleanupCase(context), () => ({}), () => {}, () => {}),
    "Old staging folder cleanup not confirmed: the host answer has no counts");
  assert.equal(cleanOldStages(cleanupCase(context), () => ({ removed: 1, stayed: [] }), () => {}, () => { throw new Error("disk full"); }),
    "Old staging folders deleted: 1, not fully deleted: 0\nThis result is not in the journal: disk full");
});

void test("a command that its limit ends is named with that limit", () => {
  assert.throws(() => run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], undefined, 200),
    { message: `${process.execPath} was stopped after 0.2 s` });
});

void test("a command that fails by itself keeps its exit code and error text", () => {
  assert.throws(() => run(process.execPath, ["-e", "process.stderr.write('no such host'); process.exit(3)"]),
    { message: `${process.execPath} -e exited 3: no such host` });
});

void test("the build copy gets the long limit and the go file keeps the usual one", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "host-deploy-copy-"));
  context.after(() => { rmSync(folder, { recursive: true, force: true }); });
  writeFileSync(join(folder, "build.tar.gz"), "x".repeat(200_000));
  const announced = context.mock.method(console, "error", () => {});
  const limits: (number | undefined)[] = [];
  const command = (_file: string, _args: string[], _input?: string, timeout?: number): string => { limits.push(timeout); return ""; };
  copyToStage("host", [{ local: join(folder, "build.tar.gz"), remote: "/C:/work/stage/build.tar.gz", final: "'stage'", sha256: digest }], ["/C:/work/stage"], command);
  sendGo("host", Buffer.from("{}"), digest, command);
  assert.deepEqual(limits, [15 * 60_000, undefined]);
  assert.deepEqual(announced.mock.calls.map((call) => call.arguments), [["Copying 0.2 MB to the host (up to 15 min)"]]);
});

const makeJournal = (overrides: Partial<RunJournal> = {}): RunJournal => ({
  version: 1, run: "host-update", id: digest, startedAt: "2026-12-29T10:00:00.000Z",
  direction: "forward", reason: null, end: null,
  steps: UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: name === "preflight" ? "begun" : "waiting", at: name === "preflight" ? "2026-12-29T10:00:01.000Z" : null, reason: null })),
  ...overrides,
});

void test("sender distinguishes interrupted from dead by the host clock, reports way-back, and ignores task state alone when a journal exists", () => {
  const mtime = "2026-12-29T10:00:00.000Z";
  const freshNow = new Date(Date.parse(mtime) + JOURNAL_DEAD_AFTER_MS - 1_000).toISOString();
  const deadNow = new Date(Date.parse(mtime) + JOURNAL_DEAD_AFTER_MS).toISOString();
  const prepJournal = makeJournal();
  const interrupted = pollNext({ reached: "claimed" }, { claimed: true, taskState: "Ready", receipt: null, journal: prepJournal, journalMtime: mtime, hostNow: freshNow, stoppedList: false }, 10_000, 10_000);
  assert.equal(interrupted.done, false, "task Ready alone does not end polling before two minutes");
  assert.deepEqual(interrupted.progress.journalStatus, { kind: "interrupted", direction: "forward", step: "preflight", beforeStop: true });
  assert.match(journalStatusLine(interrupted.progress.journalStatus) ?? "", /interrupted before it stopped anything; interrupted runs do not go on by themselves yet/u);

  const deadPrep = pollNext({ reached: "claimed" }, { claimed: true, taskState: "Ready", receipt: null, journal: prepJournal, journalMtime: mtime, hostNow: deadNow, stoppedList: false }, 10_000, 10_000);
  assert.equal(deadPrep.done, true);
  assert.deepEqual(deadPrep.progress.journalStatus, { kind: "dead", direction: "forward", step: "preflight", beforeStop: true });

  const backJournal = makeJournal({
    direction: "back",
    steps: [...UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: name === "stop-tasks" ? "finished" as const : "waiting" as const, at: "2026-12-29T10:01:00.000Z", reason: null })),
      { name: "rollback-restore", state: "undoing" as const, at: "2026-12-29T10:01:30.000Z", reason: null }],
  });
  const goingBack = pollNext({ reached: "claimed" }, { claimed: true, taskState: "Running", receipt: null, journal: backJournal, journalMtime: mtime, hostNow: freshNow, stoppedList: true }, 10_000, 10_000);
  assert.equal(goingBack.done, false);
  assert.equal(journalStatusLine(goingBack.progress.journalStatus), "Update is going back (rollback-restore)");

  // Rule 4: a live run (runner OR resume task Running) is never called dead, even past 2 min.
  assert.equal(classifyJournal({ journal: prepJournal, journalMtime: mtime, hostNow: deadNow, stoppedList: false }, "Running", "Ready").kind, "running");
  assert.equal(classifyJournal({ journal: backJournal, journalMtime: mtime, hostNow: deadNow, stoppedList: true }, "Ready", "Running").kind, "running");
  // Rule 4: one unreadable reading is not an answer; a second consecutive one stops polling.
  const firstUnread = pollNext({ reached: "claimed" }, { claimed: true, taskState: "Running", receipt: null, journal: { unreadable: true, cause: "busy" }, journalMtime: mtime, hostNow: freshNow }, 10_000, 10_000);
  assert.equal(firstUnread.done, false);
  const secondUnread = pollNext(firstUnread.progress, { claimed: true, taskState: "Running", receipt: null, journal: { unreadable: true, cause: "busy" }, journalMtime: mtime, hostNow: freshNow }, 15_000, 15_000);
  assert.equal(secondUnread.done, true);
  assert.ok(pollScript(digest).includes("-Encoding UTF8"));
  assert.equal(POLL_DEADLINE_MS, RUN_DEADLINE_MS + 90_000 + JOURNAL_DEAD_AFTER_MS);
  assert.equal(RUN_TASK_MINUTES, 80);

  // Rule 1: dead before stop restores watchdog in decide().
  assert.deepEqual(decide("run", "claimed", "confirmed", undefined, 0, { kind: "dead", direction: "forward", step: "preflight", beforeStop: true }), { watchdog: "restore", exitCode: 1 });
  assert.deepEqual(decide("run", "claimed", "confirmed", undefined, 0, { kind: "dead", direction: "forward", step: "install", beforeStop: false }), { watchdog: "keep", exitCode: 1 });

  // classifyReading uses the ended journal, not taskState alone; stoppedList flips beforeStop to false even on a prep step.
  assert.equal(classifyReading("claimed", { claimed: true, taskState: "Ready", journal: prepJournal, journalMtime: mtime, hostNow: freshNow }), "contradicted");
  assert.equal(classifyReading("receipt", { claimed: true, taskState: "Running", journal: makeJournal({ end: "completed" }), journalMtime: mtime, hostNow: freshNow }), "confirmed");
  const deadWithStoppedList = classifyJournal({ journal: prepJournal, journalMtime: mtime, hostNow: deadNow, stoppedList: true }, "Ready");
  assert.deepEqual(deadWithStoppedList, { kind: "dead", direction: "forward", step: "preflight", beforeStop: false });
});

void test("takeOverLateReceipt uses sender run folder, settles from journal without receipt, supports --adopt-held for both held outcomes, and handles unread host", (context) => {
  const root = mkdtempSync(join(tmpdir(), "host-deploy-late-"));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const statePath = join(root, "state.json");
  const senderFolder = join(root, "sender-runs", "20261229-run-1");
  mkdirSync(senderFolder, { recursive: true });
  const beforeState: WatchdogState = { expected: live, deploy: { release: live, previous: "f".repeat(40), stage: "C:/work/cairn-stage-1642a099-20261208", previousStage: "C:/work/cairn-stage-ffffffff-20261208", mode: "live", goDigest: "9".repeat(64) } };
  const beforeBytes = Buffer.from(`${JSON.stringify(beforeState, null, 2)}\n`);
  const goObj = buildGo({ mode: "run", track: "cairn", nodeId: "host-a", now: Date.now(), target, targetStage: "cairn-stage-a226ca4a-ci-20261229", digest: "3".repeat(64), watchdog: beforeState, rollbackArchiveSha256: "4".repeat(64), agents: [], tasks: { "cairn.herdr": "Running" }, runnerSha256: "d".repeat(64) });
  const goBytes = Buffer.from(`${JSON.stringify(goObj, null, 2)}\n`);
  const runDigest = sha256(goBytes);
  writeFileSync(join(senderFolder, "go.json"), goBytes);
  writeFileSync(join(senderFolder, "watchdog-before.json"), beforeBytes);
  const installing = watchdogRecord("installing", target, "cairn-stage-a226ca4a-ci-20261229", beforeState.deploy!, Date.now(), runDigest, senderFolder);
  context.mock.method(console, "error", () => {});

  // Late DONE keeps previous and goDigest.
  writeFileSync(statePath, installing);
  const liveTaken = takeOverLateReceipt(statePath, readFileSync(statePath), () => ({ receipt: { outcome: "DONE" } }));
  assert.equal(liveTaken.takenOver, "DONE");
  assert.equal(liveTaken.watchdog.deploy?.mode, "live");
  assert.equal(liveTaken.watchdog.deploy?.goDigest, runDigest);
  assert.equal(liveTaken.watchdog.deploy?.previous, live);

  // Late ROLLED-BACK restores exact original bytes (keeping original goDigest and previous).
  writeFileSync(statePath, installing);
  const rolledTaken = takeOverLateReceipt(statePath, readFileSync(statePath), () => ({ receipt: { outcome: "ROLLED-BACK" } }));
  assert.equal(rolledTaken.takenOver, "ROLLED-BACK");
  assert.deepEqual(readFileSync(statePath), beforeBytes);

  // Late held outcomes (EXTERNAL-OUTAGE and ROLLBACK-UNSAFE) point at senderFolder's watchdog-before.json so adoptHeld works.
  for (const outcome of ["EXTERNAL-OUTAGE", "ROLLBACK-UNSAFE"] as const) {
    writeFileSync(statePath, installing);
    const heldTaken = takeOverLateReceipt(statePath, readFileSync(statePath), () => ({ receipt: { outcome } }));
    assert.equal(heldTaken.takenOver, outcome);
    assert.equal(heldTaken.watchdog.deploy, null);
    adoptHeld(statePath, readFileSync(statePath), runDigest, () => ({
      served: target, health: "ok", claimed: true, taskState: "Ready", unfinishedRestores: 0,
      journal: makeJournal({ id: runDigest, end: "stayed" }),
      receipt: { digest: runDigest, mode: "run", outcome, target: goObj.target, rollback: goObj.rollback },
    }));
    const adopted = JSON.parse(readFileSync(statePath, "utf8")) as WatchdogState;
    assert.equal(adopted.deploy?.mode, "live");
    assert.equal(adopted.expected, target);
  }

  // Without a receipt: dead before stop restores original bytes so gateProblems accepts the next update.
  const mtime = "2026-12-29T10:00:00.000Z";
  const deadNow = new Date(Date.parse(mtime) + JOURNAL_DEAD_AFTER_MS).toISOString();
  writeFileSync(statePath, installing);
  const deadPrep = takeOverLateReceipt(statePath, readFileSync(statePath), () => ({
    receipt: null, taskState: "Ready", resumeTaskState: "Ready", stoppedList: false,
    journal: makeJournal({ id: runDigest }), journalMtime: mtime, hostNow: deadNow,
  }));
  assert.equal(deadPrep.takenOver, "dead-before-stop");
  assert.deepEqual(readFileSync(statePath), beforeBytes);
  assert.deepEqual(gateProblems({ ...facts(), watchdog: deadPrep.watchdog }), []);

  // Without a receipt: close-journal `went-back` restores original; `stayed` follows healthy served build; missing folder or unread host changes nothing.
  writeFileSync(statePath, installing);
  const wentBack = takeOverLateReceipt(statePath, readFileSync(statePath), () => ({
    receipt: null, taskState: "Ready", journal: makeJournal({ id: runDigest, end: "went-back" }),
  }));
  assert.equal(wentBack.takenOver, "went-back");
  assert.deepEqual(readFileSync(statePath), beforeBytes);

  writeFileSync(statePath, installing);
  const stayedLive = takeOverLateReceipt(statePath, readFileSync(statePath), () => ({
    receipt: null, taskState: "Ready", health: "ok", served: target, journal: makeJournal({ id: runDigest, end: "stayed" }),
  }));
  assert.equal(stayedLive.takenOver, "stayed-live");
  assert.equal(stayedLive.watchdog.expected, target);

  writeFileSync(statePath, watchdogRecord("installing", target, "cairn-stage-a226ca4a-ci-20261229", beforeState.deploy!, Date.now(), runDigest, join(root, "gone")));
  const missingFolder = takeOverLateReceipt(statePath, readFileSync(statePath), () => ({ receipt: { outcome: "ROLLED-BACK" } }));
  assert.equal(missingFolder.takenOver, undefined);
  assert.equal(missingFolder.watchdog.deploy?.mode, "installing");

  writeFileSync(statePath, installing);
  const unreadHost = takeOverLateReceipt(statePath, readFileSync(statePath), () => { throw new Error("ssh timed out"); });
  assert.equal(unreadHost.takenOver, undefined);
  assert.equal(unreadHost.watchdog.deploy?.mode, "installing");
});
