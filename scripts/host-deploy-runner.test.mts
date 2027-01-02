// These two imports come first: the first points home and state variables at scratch, the second fails the file if it did not.
import { isolatedHome } from "../test-support/isolated-home.mts";
import "../test-support/require-isolated-home.mts";
import { assertWindowsUpdateChildRelay } from "./test-support/windows-update-child-relay.mts";
import { rehearsesStore } from "../packages/sidecar/src/rehearsal.ts";
import { rehearsalFixture, rehearsalStarted } from "./test-support/rehearsal-child.mts";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, watch, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { upgradeOwnsDefinitions, writeInstallRecord } from "../packages/cli/src/host-install-record.ts";
import { installCommandResult } from "../packages/cli/src/install-command-result.ts";
import { HERDR_WENT_BACK } from "../packages/cli/src/host-state.ts";
import { buildHostInstallConfig, HOST_INSTALL_SERVICE_PREFIX } from "../packages/contract/src/install-config.ts";
import { HOST_STATE_CHANGED_EXIT_CODE, HOST_STATE_RESTORE_READY, HOST_STATE_RESTORE_WAIT_EXIT_CODE } from "../packages/contract/src/config-values.ts";
import { HOST_CHECK_PLAN_PREFIX, hostKeepRunningAllowed, HOST_STATE_CHANGED_CODE, HOST_STATE_UNVERIFIED_CODE } from "../packages/cli/src/host-state-snapshot.ts";
import { HOST_INSTALL_CHECK_USAGE } from "../packages/cli/src/install.ts";
import type { InstallRecord } from "../packages/cli/src/install-shared-types.ts";
import type { RecordedService } from "../packages/cli/src/install-shared-types.ts";
import { FIRST_ANSWER_CEILING_MS } from "./bootstrap-checkout.mts";
import { judgeLeaseMilliseconds } from "../packages/review-store/src/judge-owner.ts";
import { adoptHeld, applyWatchdogPlan, outcomeRecord, settleUpdate } from "./host-deploy-go.mts";
import * as runner from "./host-deploy-runner.mts";
import {
  agentLister, agentProblems, archiveProblems, consentProblem, deploy, rollBack, saveStores, herdrDrift, herdrIdentity, herdrReader, installRefusal, keepTail, unpack, windowsArguments, type ChildResult, type DeployIo, type PowerShell, type RunChild,
  EXIT_CODES, freshReleaseFolder, herdrFromLauncher, installRecordFile, placeRelease, releaseInUse, releasesFolder, rollbackRelease, trackPlan, hostProblems, MANAGED_HERDR_DIRECTORY, parseAgents, parseGo, PRODUCT_TASK_PREFIXES,
  probeRehearsal, readLiveJudges, readRehearsalStores, Refused, rehearseRelease, reviewDatabase, runGo, sha256, TASK_NAME, verifiedArchive, writeOnce, type HerdrSnapshot, type HostFacts, type Paths, type Steps,
} from "./host-deploy-runner.mts";

import { programRunProgress, type RunJournal } from "./run-journal.mts";
import { readTestTimeout } from "./run-package-tests.mts";
import { HOST_STATE, UPDATE_NOTICE_FILE_NAME } from "../packages/contract/src/host-state-list.ts";
const target = "1642a099d9e88e71de51f4706b321219d13b27b2";
const rollback = "a226ca4ad0000000000000000000000000000000";
const issued = Date.parse("2026-12-09T04:00:00.000Z");
const goFields = () => ({
  mode: "dry", nodeId: "host-a", issuedAt: "2026-12-09T04:00:00.000Z", notAfter: "2026-12-09T04:05:00.000Z",
  target: { sha: target, stage: "cairn-stage-1642a099-20261209", archiveSha256: "a".repeat(64) },
  rollback: { sha: rollback, stage: "cairn-stage-a226ca4a-20261208", archiveSha256: "b".repeat(64) },
  allow: [{ name: "darkroom", pane: "w01:p1", session_id: "3382181b-7641-431a-8ed9-335679050387" }],
  expectedTasks: ["cairn.herdr", "cairn.relay", "cairn.sidecar", "cairn.connector", "cairn.tunnel"],
  runnerSha256: "d".repeat(64), track: "herdr",
});
const encode = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const goBytesOf = (paths: Paths): Buffer => {
  if (existsSync(paths.go)) return readFileSync(paths.go);
  const retired = readdirSync(paths.root).find((name) => /^go-[0-9a-f]{64}\.json$/u.test(name));
  if (retired === undefined) throw new Error(`no go file in ${paths.root}`);
  return readFileSync(join(paths.root, retired));
};
const goDigestOf = (paths: Paths): string => sha256(goBytesOf(paths));
const canaryHelp = "  cairn lane canary --kind claude|codex --json [--deadline-at <unix-ms>]\n";
// Past the quiet limit with margin so sub-millisecond file mtime never undercuts Date.now().
const pastJournalDeadLimit = (now = Date.now()): number => now + runner.JOURNAL_DEAD_AFTER_MS + 1_000;
const scratch = (context: { after: (done: () => void) => void }): string => {
  const root = mkdtempSync(join(tmpdir(), "deploy-runner-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

function writeJournal(paths: Paths, digest: string, phase: string, end: RunJournal["end"] = null) {
  const startedAt = goAt("run").issuedAt;
  mkdirSync(runner.runDir(paths, digest), { recursive: true });
  writeFileSync(runner.runJournalPath(paths, digest), JSON.stringify({
    version: 1, run: "host-update", id: digest, startedAt, direction: "forward", reason: null, end,
    steps: runner.UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: name === phase ? "begun" : "waiting", at: name === phase ? startedAt : null, reason: null })),
  }));
}

void test("the runner's task name is outside every prefix the product owns", () => {
  for (const name of [TASK_NAME, runner.RESUME_TASK_NAME]) assert.equal(PRODUCT_TASK_PREFIXES.some((prefix) => name.toLowerCase().startsWith(prefix)), false);
});

void test("a well-formed go file parses, and every malformed shape refuses", async (context) => {
  assert.equal(parseGo(encode(goFields()), issued).target.sha, target);
  const cases: [string, (fields: ReturnType<typeof goFields>) => unknown, number?][] = [
    ["an unknown key", (fields) => ({ ...fields, extra: true })],
    ["a missing key", (fields) => Object.fromEntries(Object.entries(fields).filter(([key]) => key !== "runnerSha256"))],
    ["a mode other than dry or run", (fields) => ({ ...fields, mode: "live" })],
    ["a short target sha", (fields) => ({ ...fields, target: { ...fields.target, sha: target.slice(0, 12) } })],
    ["a stage that names another sha", (fields) => ({ ...fields, target: { ...fields.target, stage: "cairn-stage-deadbeef-20261209" } })],
    ["a stage with a path in it", (fields) => ({ ...fields, target: { ...fields.target, stage: "cairn-stage-1642a099-x\\..\\Windows" } })],
    ["the rollback stage as the target", (fields) => ({ ...fields, rollback: { ...fields.rollback, sha: target, stage: fields.target.stage } })],
    ["an allow entry without a session", (fields) => ({ ...fields, allow: [{ name: "darkroom", pane: "w01:p1" }] })],
    ["a task outside the product's names", (fields) => ({ ...fields, expectedTasks: ["Cairn-deploy-runner", "cairn.herdr"] })],
    ["a validity window over ten minutes", (fields) => ({ ...fields, notAfter: "2026-12-09T04:30:00.000Z" })],
    ["an expired go file", (fields) => fields, issued + 6 * 60_000],
    ["a go file issued in the future", (fields) => fields, issued - 60_000],
    ["a go file without a track", (fields) => Object.fromEntries(Object.entries(fields).filter(([key]) => key !== "track"))],
    ["a track other than cairn or herdr", (fields) => ({ ...fields, track: "keep" })],
    ["the old herdr field beside a track", (fields) => ({ ...fields, herdr: "keep" })],
    ["the old herdr field in place of a track", (fields) => ({ ...Object.fromEntries(Object.entries(fields).filter(([key]) => key !== "track")), herdr: "restart" })],
  ];
  for (const [name, change, now] of cases) {
    await context.test(name, () => assert.throws(() => parseGo(encode(change(goFields())), now ?? issued), Refused));
  }
  assert.throws(() => parseGo(Buffer.alloc(20_000, 32), issued), /too large/u);
});

void test("the runner loads from an empty folder with its journal and child job and hashes the three files", async context => {
  const folder = mkdtempSync(join(tmpdir(), "cairn-runner-copy-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const runnerPath = join(folder, "host-deploy-runner.mts");
  const journalPath = join(folder, runner.RUN_JOURNAL_FILENAME);
  const jobPath = join(folder, runner.RUN_JOB_FILENAME);
  writeFileSync(runnerPath, readFileSync(new URL("./host-deploy-runner.mts", import.meta.url)));
  writeFileSync(journalPath, readFileSync(runner.runnerJournalSource()));
  writeFileSync(jobPath, readFileSync(runner.runnerJobSource()));
  const copied = await import(pathToFileURL(runnerPath).href) as typeof runner;
  const expected = runner.runnerBundleHash();
  assert.equal(copied.runnerBundleHash(), expected);
  const originalJob = readFileSync(jobPath);
  writeFileSync(jobPath, "// changed job");
  assert.notEqual(copied.runnerBundleHash(), expected);
  writeFileSync(jobPath, originalJob);
  const originalJournal = readFileSync(journalPath);
  writeFileSync(journalPath, "// changed journal");
  assert.notEqual(copied.runnerBundleHash(), expected, "changing the journal changes the bundle hash");
  writeFileSync(journalPath, originalJournal);
  writeFileSync(runnerPath, "// changed runner");
  assert.notEqual(copied.runnerBundleHash(), expected, "changing the runner changes the bundle hash");
  assert.equal(runner.combineRunnerHashes(runner.sha256(readFileSync(runnerPath)), null), null);
});

void test("the runner self-test checks the copied files without writing", async context => {
  const folder = mkdtempSync(join(tmpdir(), "cairn-runner-self-test-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const runnerPath = join(folder, "host-deploy-runner.mts");
  const journalPath = join(folder, runner.RUN_JOURNAL_FILENAME);
  const jobPath = join(folder, runner.RUN_JOB_FILENAME);
  writeFileSync(runnerPath, readFileSync(new URL("./host-deploy-runner.mts", import.meta.url)));
  writeFileSync(journalPath, readFileSync(runner.runnerJournalSource()));
  writeFileSync(jobPath, readFileSync(runner.runnerJobSource()));
  const expected = runner.runnerBundleHash();
  const selfTest = () => new Promise<{ code: number; error: Error | undefined }>(resolveExit => {
    const worker = new Worker(pathToFileURL(runnerPath), { argv: ["self-test", expected] });
    let error: Error | undefined;
    worker.on("error", caught => { error = caught; });
    worker.on("exit", code => resolveExit({ code, error }));
  });
  const before = readdirSync(folder).sort().map(name => [name, readFileSync(join(folder, name))] as const);
  await context.test("passes without writing", async () => {
    assert.equal((await selfTest()).code, 0);
    assert.deepEqual(readdirSync(folder).sort().map(name => [name, readFileSync(join(folder, name))] as const), before);
  });
  const original = readFileSync(jobPath);
  writeFileSync(jobPath, Buffer.concat([original, Buffer.from("\n// changed\n")]));
  await context.test("refuses a changed file", async () => {
    const result = await selfTest();
    assert.notEqual(result.code, 0);
    assert.match(result.error?.message ?? "", /Runner hash does not match/u);
  });
  rmSync(jobPath);
  await context.test("refuses a missing file", async () => {
    const result = await selfTest();
    assert.notEqual(result.code, 0);
    assert.match(result.error?.message ?? "", /Cannot find module .*windows-run-job-type\.mts/u);
    assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ERR_MODULE_NOT_FOUND");
  });
});

void test("registration keeps matching tasks and refreshes only the runner files", async () => {
  const calls: string[] = [];
  const tasks = { [runner.TASK_NAME]: "kept", [runner.RESUME_TASK_NAME]: "kept" };
  await runner.registerDeployTasks(apply => {
    calls.push(apply ? "apply" : "inspect both");
    return Promise.resolve(tasks);
  }, () => { calls.push("refresh files"); return Promise.resolve(); });
  assert.deepEqual(calls, ["inspect both", "refresh files"]);
});

void test("registration makes a missing or outdated owned task", async () => {
  const calls: string[] = [];
  const result = await runner.registerDeployTasks(apply => {
    calls.push(apply ? "apply" : "inspect both");
    return Promise.resolve({ [runner.TASK_NAME]: "kept", [runner.RESUME_TASK_NAME]: apply ? "made" : "needed" });
  }, () => { calls.push("refresh files"); return Promise.resolve(); });
  assert.deepEqual(calls, ["inspect both", "refresh files", "apply"]);
  assert.deepEqual(result, { [runner.TASK_NAME]: "kept", [runner.RESUME_TASK_NAME]: "made" });
});

void test("registration resumes after changing the pointer before changing the task Node", async (context) => {
  const root = scratch(context);
  const { installRunner, readPointer } = await import("./host-deploy-pointer.mts");
  const nodePath = join(root, "new-node");
  const bundleHash = runner.runnerBundleHash();
  let taskNode = join(root, "old-node");
  let interrupted = true;
  const read = (apply: boolean): Promise<Record<string, unknown>> => {
    if (apply && interrupted) return Promise.reject(new Error("task update interrupted"));
    if (apply) taskNode = nodePath;
    return Promise.resolve({ [runner.TASK_NAME]: apply ? "made" : "needed", [runner.RESUME_TASK_NAME]: "kept" });
  };
  const refresh = () => installRunner(root, runner.runnerFiles(), bundleHash, nodePath, () => Promise.resolve());
  await assert.rejects(runner.registerDeployTasks(read, refresh), /task update interrupted/u);
  assert.equal(taskNode, join(root, "old-node"));
  assert.equal(readPointer(root).current.nodePath, nodePath);
  const starter = join(root, runner.RUNNER_FILENAME);
  const exit = await new Promise<number>((resolve, reject) => {
    const worker = new Worker(pathToFileURL(starter), { argv: ["self-test", bundleHash] });
    worker.on("error", reject);
    worker.on("exit", resolve);
  });
  assert.equal(exit, 0);
  interrupted = false;
  await runner.registerDeployTasks(read, refresh);
  assert.equal(taskNode, nodePath);
  assert.equal(readPointer(root).current.nodePath, nodePath);
});

void test("the start file runs the selected version self-test", async (context) => {
  const root = scratch(context);
  const { installRunner } = await import("./host-deploy-pointer.mts");
  const bundleHash = runner.runnerBundleHash();
  await installRunner(root, runner.runnerFiles(), bundleHash, process.execPath, () => Promise.resolve());
  const worker = new Worker(pathToFileURL(join(root, runner.RUNNER_FILENAME)), { argv: ["self-test", bundleHash], stdout: true });
  let output = "";
  worker.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const ended = new Promise<void>((resolve) => worker.stdout.on("end", resolve));
  const exit = new Promise<number>((resolve, reject) => { worker.on("error", reject); worker.on("exit", resolve); });
  assert.equal(await exit, 0);
  await ended;
  assert.equal(output, `${runner.runnerSelfTestLine(bundleHash)}\n`);
});

void test("runner files use the checkout beside the module before the installed start root", (context) => {
  const root = scratch(context);
  process.env.CAIRN_DEPLOY_START_ROOT = root;
  try {
    const files = runner.runnerFiles();
    assert.equal(files.find(({ name }) => name === "host-deploy-start.mts")?.source, fileURLToPath(new URL("./host-deploy-start.mts", import.meta.url)));
    assert.equal(files.find(({ name }) => name === "host-deploy-pointer.mts")?.source, fileURLToPath(new URL("./host-deploy-pointer.mts", import.meta.url)));
  } finally { delete process.env.CAIRN_DEPLOY_START_ROOT; }
});

void test("runner files use the installed start root when the version has no launcher files", async (context) => {
  const root = scratch(context);
  const version = join(root, "version");
  mkdirSync(version);
  writeFileSync(join(root, "host-deploy-pointer.mts"), readFileSync(new URL("./host-deploy-pointer.mts", import.meta.url)));
  for (const { name, source } of runner.runnerFiles()) {
    if ([runner.RUNNER_FILENAME, runner.RUN_JOURNAL_FILENAME, runner.RUN_JOB_FILENAME].includes(name)) writeFileSync(join(version, name), readFileSync(source));
  }
  process.env.CAIRN_DEPLOY_START_ROOT = root;
  try {
    const selected = await import(pathToFileURL(join(version, runner.RUNNER_FILENAME)).href) as typeof runner;
    const files = selected.runnerFiles();
    assert.equal(files.find(({ name }) => name === "host-deploy-start.mts")?.source, join(root, runner.RUNNER_FILENAME));
    assert.equal(files.find(({ name }) => name === "host-deploy-pointer.mts")?.source, join(root, "host-deploy-pointer.mts"));
  } finally { delete process.env.CAIRN_DEPLOY_START_ROOT; }
});

void test("registration refuses before any writes when the second task is read-only", async () => {
  const calls: string[] = [];
  await assert.rejects(runner.registerDeployTasks(apply => {
    calls.push(apply ? "apply" : "inspect both");
    return Promise.resolve({ [runner.TASK_NAME]: "needed", [runner.RESUME_TASK_NAME]: "refused" });
  }, () => { calls.push("refresh files"); return Promise.resolve(); }), /Cairn-deploy-resume: refused\. When neither deploy task is Running, run Unregister-ScheduledTask -TaskName 'Cairn-deploy-resume' in an administrator window\. Then run register in a normal window\./u);
  assert.deepEqual(calls, ["inspect both"]);
});

void test("registration refuses an open update before changing runner files", async (context) => {
  const root = scratch(context);
  const original = process.cwd();
  const profile = "profile";
  const owned = win32.join(profile, ".local", "cairn-deploy-runner", "private");
  const digest = "c".repeat(64);
  process.chdir(root);
  try {
    const journal = join(owned, "runs", digest, "journal.json");
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(journal, JSON.stringify({ version: 1, run: "host-update", id: digest, startedAt: "2026-01-01T00:00:00Z", direction: "forward", reason: null, end: null, steps: [] }));
    const entry = fileURLToPath(new URL("./host-deploy-runner.mts", import.meta.url));
    const environment = Object.fromEntries(isolatedHome.variables.map((name) => [name, process.env[name]!]));
    Object.assign(environment, { PATH: process.env.PATH ?? "", TMPDIR: root, TEMP: root, TMP: root });
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.USERPROFILE = workerData.profile;
      process.argv[1] = workerData.entry;
      process.argv[2] = "register";
      import(workerData.modulePath).then(() => parentPort.postMessage("unexpected success"), error => parentPort.postMessage(error.message));
    `, { eval: true, env: environment, workerData: { profile, entry, modulePath: pathToFileURL(entry).href } });
    const message = await new Promise<string>((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });
    await worker.terminate();
    assert.equal(message, "An update is open");
    assert.equal(existsSync(win32.join(profile, ".local", "cairn-deploy-runner", "pointer.json")), false);
  } finally { process.chdir(original); }
});

void test("an interrupted update chooses recovery from durable steps and the final word", () => {
  const evidence = { stopped: false, switched: false, word: undefined, ended: false, usable: true, childAlive: false };
  for (const [changes, expected] of [
    [{ ended: true }, "settle"],
    [{ word: "open", switched: true }, "settle"],
    [{ childAlive: true, switched: true }, "wait"],
    [{ usable: false, switched: true }, "fail"],
    [{ switched: true }, "restore"],
    [{ word: "go back", switched: true }, "restore"],
    [{ stopped: true, usable: false }, "start-old"],
    [{}, "refuse"],
  ] as const) assert.equal(runner.interruptedUpdateAction({ ...evidence, ...changes }), expected);
});

function assertRecoveredCandidateAdoptable(paths: Paths, digest: string, receipt: Receipt, candidate: boolean): void {
  if (!candidate) return;
  const go = trackGo("cairn"), outcome = "ROLLBACK-UNSAFE";
  assert.equal(receipt.outcome, outcome);
  const statePath = join(paths.root, "watchdog.json"), folder = join(paths.root, "sender");
  mkdirSync(folder);
  writeFileSync(join(folder, "go.json"), goBytesOf(paths));
  const originalState = encode({ expected: rollback, deploy: { release: rollback, stage: go.rollback.stage, mode: "live" } });
  writeFileSync(join(folder, "watchdog-before.json"), originalState);
  applyWatchdogPlan(outcomeRecord("run", outcome)!, { statePath, originalState, outcome, target, digest, folder, receipt }, () => assert.fail("unexpected live record"));
  adoptHeld(statePath, readFileSync(statePath), digest, () => ({
    served: target, health: "ok", accessVerification: "on", claimed: true, taskState: "Ready", unfinishedRestores: 0, receipt,
  }));
  assert.partialDeepStrictEqual(JSON.parse(readFileSync(statePath, "utf8")) as unknown, { deploy: { release: target, mode: "live" } });
  assert.partialDeepStrictEqual(receipt, { track: go.track, target: go.target, rollback: { sha: rollback, stage: go.rollback.stage } });
}

function writeInterruptedBackup(paths: Paths, digest: string, releases: string, scenario: string): void {
  const folder = runner.runDir(paths, digest);
  writeFileSync(join(folder, "switch-intent.json"), JSON.stringify({ digest }));
  const releaseDir = join(releases, `cairn-${target}`), bin = join(releaseDir, "packages", "cli", "dist", "bin.js");
  const backupFolder = join(paths.owned, `${digest}.stores`);
  mkdirSync(dirname(bin), { recursive: true });
  mkdirSync(backupFolder);
  writeFileSync(bin, "");
  writeFileSync(join(releaseDir, "SOURCE_SHA.txt"), target);
  writeFileSync(join(backupFolder, "set.json"), "{}");
  if (scenario === "healthy candidate") currentNames(paths, releaseDir);
  else if (scenario === "running Herdr") writeFileSync(join(backupFolder, runner.RESTORE_PLAN_FILE), JSON.stringify({ step: "begun" }));
  else writeFileSync(join(backupFolder, "restore-done.json"), JSON.stringify({ step: "files", completedLines: ["Put back the saved state"] }));
  writeFileSync(runner.runFactsPath(paths, digest), JSON.stringify({ digest, go: trackGo("cairn"), backupFolder, releaseDir, bin }));
}

const refuseCandidateRestore = (args: string[]): ChildResult | undefined => args[2] === "restore"
  ? { code: 2, stdout: "", stderr: "Restore blocked by changes.", timedOut: false } : undefined;

async function assertRollbackSurvivesReceiptFailure(paths: Paths, digest: string, io: DeployIo, fake: ReturnType<typeof fakeIo>): Promise<void> {
  const blockedReceipt = join(paths.receipts.run, `${digest}.json`);
  mkdirSync(blockedReceipt, { recursive: true });
  await assert.rejects(runner.recoverUpdate(paths, digest, io));
  const result: unknown = JSON.parse(readFileSync(runner.runResultPath(paths, digest), "utf8"));
  assert.partialDeepStrictEqual(result, { outcome: "ROLLED-BACK" });
  await assert.rejects(runner.scheduledUpdate(paths, true, io));
  assert.equal(fake.scripts.some(({ env }) => env.CAIRN_RECOVERY_ENABLE === "0"), false);
  rmSync(blockedReceipt, { recursive: true });
}

async function assertJobReadFailureLeavesRecoveryOpen(paths: Paths, digest: string, io: DeployIo): Promise<void> {
  const folder = runner.runDir(paths, digest);
  writeFileSync(join(folder, "child.json"), JSON.stringify({ name: "Global\\cairn-update-" + "a".repeat(32), deadline: 100 }));
  const shell = io.powershell;
  let reads = 0;
  io.powershell = (script, env, timeout) => env.CAIRN_DEPLOY_JOB === undefined ? shell(script, env, timeout)
    : Promise.reject(new Error(++reads === 1 ? "job query unavailable" : "job query still unavailable"));
  await assert.rejects(runner.recoverUpdate(paths, digest, io), /job query unavailable; job query still unavailable$/u);
  assert.equal(existsSync(runner.runResultPath(paths, digest)), false);
  assert.equal((JSON.parse(readFileSync(runner.runJournalPath(paths, digest), "utf8")) as RunJournal).end, null);
  io.powershell = shell;
  let now = 0;
  const child = join(folder, "child.json"), prior = readFileSync(child, "utf8"), expired = { ...io, now: () => now, powershell: () => { now = 10; return Promise.resolve({ active: 0 }); } };
  await assert.rejects(runner.runUpdateChild({ paths, digest }, expired, "node", [], 10, {}), /deadline expired/u);
  assert.equal(readFileSync(child, "utf8"), prior);
}

async function verifyUnsafeRecovery(scenario: string, paths: Paths, digest: string, io: DeployIo, fake: ReturnType<typeof fakeIo>): Promise<boolean> {
  if (scenario === "unreadable job") await assertJobReadFailureLeavesRecoveryOpen(paths, digest, io);
  if (scenario === "receipt write failure") await assertRollbackSurvivesReceiptFailure(paths, digest, io, fake);
  if (!["unsafe receipt", "missing set", "restart old", "unheld receipt", "unheld result"].includes(scenario)) return false;
  const held = !scenario.startsWith("unheld"), saved = !held || scenario === "unsafe receipt", replay = scenario === "unheld result";
  if (held) runner.publishHold(paths, digest, parseGo(goBytesOf(paths), Date.now()), io);
  if (saved) {
    mkdirSync(paths.receipts.run, { recursive: true });
    writeFileSync(replay ? runner.runResultPath(paths, digest) : join(paths.receipts.run, `${digest}.json`), JSON.stringify({ digest, outcome: "ROLLBACK-UNSAFE" }));
    writeFileSync(join(runner.runDir(paths, digest), "child.json"), "{");
  } else if (scenario === "restart old") {
    writeFileSync(decisionFile(paths, digest), '{"word":"go back","reason":"refused","restartOld":true}');
    io.loopbackRead = () => Promise.resolve({ served: rollback, health: "unhealthy" });
  } else rmSync(join(paths.owned, `${digest}.stores`, "set.json"));
  assert.equal(await (replay ? runGo(paths, undefined, undefined, { io }) : runner.recoverUpdate(paths, digest, io)), held && saved ? 0 : 1, scenario);
  if (!saved) assertRecoveredCandidateAdoptable(paths, digest, receiptOf(paths), true);
  assert.deepEqual([fake.children.length, existsSync(runner.holdPath(paths, io)), existsSync(paths.go), (JSON.parse(readFileSync(runner.runJournalPath(paths, digest), "utf8")) as RunJournal).end], [0, held, held, held ? null : "stayed"], scenario);
  assert.equal(existsSync(join(paths.root, `go-${digest}.json`)), !held, scenario);
  return true;
}

void test("recovery starts the old tasks before switch intent and uses the finished restore after it", async (context) => {
  for (const scenario of ["before switch", "finished", "exhausted clock", "transient job read", "unreadable job", "running Herdr", "healthy candidate", "receipt write failure", "unsafe receipt", "missing set", "restart old", "unheld receipt", "unheld result"]) {
    const installed = scenario !== "before switch";
    const recoveredOutcome = installed ? "ROLLED-BACK" : "REFUSED";
    const { paths } = harness(context, trackGo("cairn")), digest = sha256(readFileSync(paths.go));
    const folder = runner.runDir(paths, digest);
    writeJournal(paths, digest, installed ? "install" : "store-backup");
    const expectedTasks = goFields().expectedTasks, tasks = expectedTasks.filter((name) => name !== "cairn.herdr");
    writeFileSync(join(paths.owned, `${digest}.stopped.json`), JSON.stringify({ digest, target, rollback, tasks }));
    const candidate = scenario === "healthy candidate";
    const fake = fakeIo({ code: 0 }, { tasks: { "cairn.herdr": "Running" }, ...candidate ? {
      served: target, child: refuseCandidateRestore,
    } : {} }), releases = join(paths.root, "releases");
    if (installed) writeInterruptedBackup(paths, digest, releases, scenario);
    if (scenario === "exhausted clock") {
      writeFileSync(join(folder, "rollback-time.json"), JSON.stringify({ attempts: 2, used: runner.ROLLBACK_RUN_MS }));
    }
    if (scenario === "transient job read") {
      writeFileSync(join(folder, "child.json"), JSON.stringify({ name: "Global\\cairn-update-" + "a".repeat(32), deadline: 100 }));
      const shell = fake.io.powershell;
      let reads = 0;
      fake.io.powershell = (script, env, timeout) => env.CAIRN_DEPLOY_JOB === undefined ? shell(script, env, timeout)
        : ++reads === 1 ? Promise.reject(new Error("job query temporarily unavailable")) : Promise.resolve({ active: 0 });
    }
    const io = { ...fake.io, releasePaths: { releases, recordPath: join(paths.root, "install-record.json") } };
    if (await verifyUnsafeRecovery(scenario, paths, digest, io, fake)) continue;
    await runner.recoverUpdate(paths, digest, io);
    const receipt = receiptOf(paths);
    assertRecoveredCandidateAdoptable(paths, digest, receipt, candidate);
    assert.equal(receipt.outcome, candidate ? "ROLLBACK-UNSAFE" : recoveredOutcome, `${scenario}: ${receipt.reason ?? ""}`);
    assert.equal(fake.events.some((event) => event.startsWith("start ")), true);
    assert.equal(fake.events.includes("host-state restore"), candidate || scenario === "running Herdr");
  }
});

void test("rollback gets a fresh budget and retries one transient failure after the forward clock expires", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn")), digest = sha256(readFileSync(paths.go));
  mkdirSync(runner.runDir(paths, digest), { recursive: true });
  const run = { go: parseGo(readFileSync(paths.go), Date.now()), paths, digest, receipt: {}, step: () => undefined, left: () => 0 };
  let attempts = 0;
  await runner.updateRollback(run, await steps.preflight(run), "bin.js", releaseDir, paths.owned, (wayBack) => {
    assert.equal(wayBack.left(5_000), 5_000);
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error("temporarily unavailable")) : Promise.resolve();
  });
  assert.equal(attempts, 2);
});

void test("a reused go file finds its claim and never replaces the first receipt", (context) => {
  const claim = join(scratch(context), "claim");
  assert.equal(writeOnce(claim, "first"), true);
  assert.equal(writeOnce(claim, "second"), false);
});

void test("a tampered stage refuses: the archive must hash to the pin", (context) => {
  const archive = join(scratch(context), "cairn.tar.gz");
  writeFileSync(archive, "archive bytes");
  assert.equal(verifiedArchive(archive, sha256(Buffer.from("archive bytes"))).toString(), "archive bytes");
  writeFileSync(archive, "archive bytes, changed");
  assert.throws(() => verifiedArchive(archive, sha256(Buffer.from("archive bytes"))), /does not match/u);
});

void test("a planted bin.js beside an intact archive never runs: an existing release folder refuses", (context) => {
  const release = join(scratch(context), `cairn-${target}`);
  assert.equal(freshReleaseFolder(release), release);
  mkdirSync(join(release, "packages", "cli", "dist"), { recursive: true });
  writeFileSync(join(release, "packages", "cli", "dist", "bin.js"), "planted");
  assert.throws(() => freshReleaseFolder(release), /already exists/u);
});

void test("a release unpacks into a dot-named scratch sibling and is renamed into the releases folder", async (context) => {
  const releases = join(scratch(context), "releases"), into: string[] = [];
  const { releaseDir: placed, warning } = await placeRelease(releases, target, "f".repeat(64), (folder) => {
    into.push(folder);
    mkdirSync(join(folder, `cairn-${target}`));
    writeFileSync(join(folder, `cairn-${target}`, "SOURCE_SHA.txt"), target);
    return Promise.resolve(true);
  });
  assert.deepEqual([placed, warning], [join(releases, `cairn-${target}`), undefined]);
  assert.deepEqual(into, [join(releases, ".u-ffffffffffff")]);
  assert.deepEqual(readdirSync(releases), [`cairn-${target}`]);
  assert.equal(readFileSync(join(placed, "SOURCE_SHA.txt"), "utf8"), target);
  assert.throws(() => releasesFolder(undefined), Refused);
  assert.throws(() => releasesFolder("AppData"), Refused);
});

void test("a failed unpack removes only the scratch folder it created and never a folder it did not make", async (context) => {
  const extracts: [string, (folder: string, releaseDir: string) => Promise<boolean>, RegExp][] = [
    ["tar fails partway", (folder) => { mkdirSync(join(folder, `cairn-${target}`)); return Promise.resolve(false); }, /archive unpack failed/u],
    ["the archive unpacks a link, not a folder", (folder) => {
      mkdirSync(join(folder, "elsewhere")); writeFileSync(join(folder, "elsewhere", "planted"), "");
      symlinkSync(join(folder, "elsewhere"), join(folder, `cairn-${target}`), process.platform === "win32" ? "junction" : "dir");
      return Promise.resolve(true);
    }, /archive unpack failed/u],
    ["the archive has no release folder", () => Promise.resolve(true), /archive unpack failed/u],
    ["tar throws", () => Promise.reject(new Error("spawn failed")), /spawn failed/u],
    ["another writer makes the release folder first", (folder, releaseDir) => {
      mkdirSync(join(folder, `cairn-${target}`)); mkdirSync(releaseDir); writeFileSync(join(releaseDir, "theirs"), "");
      return Promise.resolve(true);
    }, /./u],
  ];
  for (const [name, extract, refusal] of extracts) {
    const releases = join(scratch(context), "releases"), releaseDir = join(releases, `cairn-${target}`);
    mkdirSync(join(releases, `cairn-${rollback}`), { recursive: true });
    await assert.rejects(placeRelease(releases, target, "e".repeat(64), (folder) => extract(folder, releaseDir)), refusal, name);
    const theirs = name.startsWith("another") ? [`cairn-${target}`] : [];
    assert.deepEqual(readdirSync(releases).sort(), [`cairn-${rollback}`, ...theirs].sort(), name);
    if (theirs.length > 0) assert.equal(existsSync(join(releaseDir, "theirs")), true);
  }
  const releases = join(scratch(context), "releases"), planted = join(releases, ".u-eeeeeeeeeeee");
  mkdirSync(join(planted, "kept"), { recursive: true });
  await assert.rejects(placeRelease(releases, target, "e".repeat(64), () => Promise.resolve(true)), /cannot create unpack folder .*EEXIST/u);
  assert.equal(existsSync(join(planted, "kept")), true);
  mkdirSync(join(releases, `cairn-${target}`));
  let extracted = false;
  await assert.rejects(placeRelease(releases, target, "d".repeat(64), () => { extracted = true; return Promise.resolve(true); }), { message: `target release folder already exists: ${join(releases, `cairn-${target}`)}` });
  assert.equal(extracted, false);
});

/** A releases folder holding a stale copy of the target, and the reference check the runner uses on it. */
function staleTarget(context: { after: (done: () => void) => void }, rollbackSha = rollback) {
  const root = scratch(context), releases = join(root, "releases"), releaseDir = join(releases, `cairn-${target}`);
  mkdirSync(releaseDir, { recursive: true });
  writeFileSync(join(releaseDir, "stale"), "left by an earlier unpack");
  // Built with this platform's path module: installRecordFile's win32 path is a relative file name on POSIX.
  const recordPath = join(root, "state", "cairn", "install-record.json");
  if (process.platform === "win32") assert.equal(recordPath, installRecordFile(join(root, "profile"), join(root, "state")));
  assert.ok(resolve(recordPath).startsWith(`${resolve(root)}${sep}`), "the record stays in this test's scratch folder");
  return { root, releases, releaseDir, recordPath, inUse: (folder: string) => releaseInUse(folder, { releases, rollbackSha, recordPath }) };
}

const unpacked = (folder: string): Promise<boolean> => {
  mkdirSync(join(folder, `cairn-${target}`));
  writeFileSync(join(folder, `cairn-${target}`, "SOURCE_SHA.txt"), target);
  return Promise.resolve(true);
};

/** An install record as the cli writes it, naming the release only through `field`. */
function recordNaming(releaseDir: string, field: "startedRelease" | "launcherPin" | "flips"): InstallRecord {
  const link = { lastGood: null, intended: null, launcherPin: field === "launcherPin" ? releaseDir : null, flips: field === "flips" ? [{ from: releaseDir, to: `${releaseDir}x`, at: "2026-12-12T00:00:00.000Z" }] : [] };
  const service = { target: { kind: "windows-task" as const, taskName: "cairn.sidecar" }, recorded: null, pending: null, adopted: false, appliedDigest: null,
    ...field === "startedRelease" ? { startedRelease: releaseDir } : {} };
  return { version: 1, services: { "cairn.sidecar": service }, pendingRestarts: [], tunnelDigest: null, releaseLink: link };
}

void test("an existing release folder nothing references is replaced by a fresh unpack", async (context) => {
  const { releases, releaseDir, recordPath, inUse } = staleTarget(context);
  mkdirSync(join(recordPath, ".."), { recursive: true });
  await writeInstallRecord(recordPath, recordNaming(join(releases, `cairn-${rollback}`), "startedRelease"));
  const placed = await placeRelease(releases, target, "f".repeat(64), unpacked, undefined, { inUse });
  assert.deepEqual(placed, { releaseDir, warning: undefined });
  assert.deepEqual(readdirSync(releaseDir), ["SOURCE_SHA.txt"], "nothing from the old folder survives");
  assert.deepEqual(readdirSync(releases), [`cairn-${target}`], "no scratch or aside folder is left");
  for (const sibling of [`${releaseDir}-old`, `${releaseDir}x`, `${releaseDir}.bak`]) {
    await writeInstallRecord(recordPath, recordNaming(sibling, "startedRelease"));
    assert.equal(inUse(releaseDir), undefined, `a record naming only ${sibling} does not name the release`);
  }
  await writeInstallRecord(recordPath, recordNaming(join(releaseDir, "packages", "cli"), "startedRelease"));
  assert.equal(inUse(releaseDir), "the host install record names it", "a path inside the release names it");
});

void test("a release folder the host may run or roll back to refuses before anything unpacks", async (context) => {
  const writes: [string, (setup: ReturnType<typeof staleTarget>) => Promise<void>, string][] = [
    ["the go file's rollback", () => Promise.resolve(), "it is the rollback release"],
    ["releases\\current", ({ releases, releaseDir }) => { symlinkSync(releaseDir, join(releases, "current"), "junction"); return Promise.resolve(); }, "releases\\current names it"],
    ["a real folder at releases\\current", ({ releases }) => { mkdirSync(join(releases, "current")); return Promise.resolve(); }, "releases\\current is not a link"],
    ...(["startedRelease", "launcherPin", "flips"] as const).map((field): [string, (setup: ReturnType<typeof staleTarget>) => Promise<void>, string] =>
      [`the record's ${field}`, async ({ releaseDir, recordPath }) => {
        mkdirSync(join(recordPath, ".."), { recursive: true });
        await writeInstallRecord(recordPath, recordNaming(releaseDir.toUpperCase().replace(`CAIRN-${target.toUpperCase()}`, `cairn-${target}`), field));
      }, "the host install record names it"]),
    ["an unreadable record", ({ recordPath }) => { mkdirSync(join(recordPath, ".."), { recursive: true }); writeFileSync(recordPath, "{"); return Promise.resolve(); }, "the host install record cannot be read"],
  ];
  for (const [name, setup, reason] of writes) {
    const prepared = staleTarget(context, name.startsWith("the go file") ? target : rollback);
    await setup(prepared);
    let extracted = false;
    await assert.rejects(placeRelease(prepared.releases, target, "d".repeat(64), (folder) => { extracted = true; return unpacked(folder); }, undefined, { inUse: prepared.inUse }),
      { message: reason === "it is the rollback release" ? `target release folder is the rollback release; roll back to it instead: ${prepared.releaseDir}`
        : `target release folder is still referenced (${reason}), so it is not replaced: ${prepared.releaseDir}` }, name);
    assert.equal(extracted, false, name);
    assert.equal(readFileSync(join(prepared.releaseDir, "stale"), "utf8"), "left by an earlier unpack", name);
  }
});

void test("a reference names the release by its folder, whatever spelling of the releases path the record uses", async (context) => {
  const { releaseDir, recordPath, inUse } = staleTarget(context);
  mkdirSync(join(recordPath, ".."), { recursive: true });
  await writeInstallRecord(recordPath, recordNaming(win32.join("D:\\elsewhere\\Cairn\\tools\\releases", `cairn-${target}`), "startedRelease"));
  assert.equal(inUse(releaseDir), "the host install record names it");
  await writeInstallRecord(recordPath, recordNaming(win32.join("D:\\elsewhere\\Cairn\\tools\\releases", `cairn-${target}x`), "startedRelease"));
  assert.equal(inUse(releaseDir), undefined, "a longer folder name is another release");
  await writeInstallRecord(recordPath, recordNaming(win32.join("D:\\elsewhere", `old-cairn-${target}`), "startedRelease"));
  assert.equal(inUse(releaseDir), undefined, "a folder whose name only ends like the release is another folder");
});

void test("a missing host install record while releases\\current is a link refuses", (context) => {
  const { releases, releaseDir, inUse } = staleTarget(context);
  const other = join(releases, `cairn-${rollback}`);
  mkdirSync(other);
  assert.equal(inUse(releaseDir), undefined, "no link and no record: nothing references it");
  symlinkSync(other, join(releases, "current"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(inUse(releaseDir), "the host install record is missing");
});

void test("a same-release retry after a rollback refuses with the reference that holds it, not a rollback hint", async (context) => {
  const { releases, releaseDir, recordPath, inUse } = staleTarget(context);
  mkdirSync(join(recordPath, ".."), { recursive: true });
  // The failed run flipped to the target and the rollback flipped back, so the record still names the target.
  await writeInstallRecord(recordPath, recordNaming(releaseDir, "flips"));
  await assert.rejects(placeRelease(releases, target, "d".repeat(64), unpacked, undefined, { inUse }),
    { message: `target release folder is still referenced (the host install record names it), so it is not replaced: ${releaseDir}` });
  const stale = staleTarget(context, target);
  await assert.rejects(placeRelease(stale.releases, target, "d".repeat(64), unpacked, undefined, { inUse: stale.inUse }),
    { message: `target release folder is the rollback release; roll back to it instead: ${stale.releaseDir}` });
});

function stagedRun(context: Parameters<typeof scratch>[0], mode: "dry" | "run", options: {
  refused?: true; checkOutput?: { usage?: string; result: Pick<ChildResult, "code" | "stdout"> };
} = {}) {
  const { paths, steps, neighbour } = harness(context, { ...goAt(mode), track: "cairn" });
  const releases = join(paths.root, "releases"), existing = join(releases, `cairn-${target}`);
  mkdirSync(existing, { recursive: true });
  writeFileSync(join(existing, "stale"), "the release this host deployed before");
  writeFileSync(join(neighbour, ".nvmrc"), process.version.slice(1));
  const checkUsage = options.checkOutput?.usage ?? "  cairn install --role host [--check] [--write-host-state <absolute path>]";
  const help = "usage:\n  cairn install --role host [--restart-herdr] [--expect-host-state <absolute path>] [--update-hold]\n  cairn host-state save <new absolute folder> [--for-update]\n  cairn host-state restore <saved folder> [--from-update-hold]\n" + canaryHelp;
  const checks: string[] = [];
  const calls: string[] = [];
  const unpackTargets: string[] = [];
  const refusalLine = "herdr-change-needs-herdr-track (definition-changed): cairn: Herdr would restart (definition changed: live Task/Settings/Priority)";
  const runChild: RunChild = (_file, args, _timeout, child) => {
    if (args[0] === "-tf") return Promise.resolve({ code: 0, stdout: `cairn-${target}/\ncairn-${target}/SOURCE_SHA.txt\n`, timedOut: false });
    if (args[0] === "-tvf") return Promise.resolve({ code: 0, stdout: "drwxr-xr-x  0 0 0 0 Dec  9 04:00 x\n-rw-r--r--  0 0 0 9 Dec  9 04:00 x\n", timedOut: false });
    if (args[0] === "-xf") {
      unpackTargets.push(args[3]!);
      const release = join(args[3]!, `cairn-${target}`);
      mkdirSync(release);
      writeFileSync(join(release, "SOURCE_SHA.txt"), target);
      writeFileSync(join(release, ".nvmrc"), process.version.slice(1));
      return Promise.resolve({ code: 0, stdout: "", timedOut: false });
    }
    if (args[1] === "--version") return Promise.resolve({ code: 0, stdout: `cairn ${target}\n`, timedOut: false });
    if (args[1] === "--help") return Promise.resolve({ code: 0, stdout: `${help}${checkUsage}\n`, timedOut: false });
    const snapshot = join(paths.owned, `${sha256(readFileSync(paths.go))}.host-state.json`);
    const expectedArgs = mode === "run"
      ? ["install", "--role", "host", "--herdr", "herdr", "--overwrite", "--write-host-state", snapshot, "--check"]
      : ["install", "--role", "host", "--herdr", "herdr", "--overwrite", "--check"];
    assert.deepEqual(args.slice(1), expectedArgs);
    assert.equal(child?.env?.XDG_CONFIG_HOME, win32.join(paths.profile, ".config"));
    if (mode === "run" && options.refused !== true) writeFileSync(snapshot, "{}");
    checks.push(child?.cwd === neighbour ? "rollback" : "target");
    return Promise.resolve(options.refused === true ? { code: 1, stdout: "", stderr: refusalLine, timedOut: false }
      : { ...(options.checkOutput?.result ?? { code: 0, stdout: "Host install check passed\n" }), timedOut: false });
  };
  const recordPath = join(paths.root, "state", "cairn", "install-record.json");
  steps.unpack = (run, checked) => unpack(run, checked, { runChild }, releases, recordPath);
  steps.saveStores = () => { calls.push("stop-tasks"); return Promise.resolve({ folder: paths.owned }); };
  return { paths, steps, releases, existing, checks, calls, refusalLine, unpackTargets };
}

void test("a preparation break repeats with its verified archive and fresh scratch", async (context) => {
  for (const { phase, copy } of [
    { phase: "preflight", copy: "absent" }, { phase: "unpack", copy: "valid" },
    { phase: "rehearsal", copy: "valid" }, { phase: "unpack", copy: "damaged" },
  ]) {
    const { paths, steps, releases, existing, unpackTargets } = stagedRun(context, "run");
    const archive = Buffer.from("the pinned target archive");
    const go = { ...trackGo("cairn"), target: { ...goFields().target, archiveSha256: sha256(archive) } };
    writeFileSync(paths.go, encode(go));
    const digest = goDigestOf(paths);
    mkdirSync(paths.claims);
    writeFileSync(join(paths.claims, digest), go.issuedAt);
    writeJournal(paths, digest, phase);
    const used = { preparation: 2_000, forward: 0, check: 0, judge: 0 };
    const attempts = phase === "rehearsal" ? 1 : 0;
    writeFileSync(runner.runFactsPath(paths, digest), encode({ digest, go: parseGo(encode(go), Date.parse(go.issuedAt)), warnings: [],
      phaseUsedMs: used, preparationAttempts: attempts }));
    const owned = join(paths.owned, `${digest}.tar.gz`);
    if (copy !== "absent") writeFileSync(owned, copy === "valid" ? archive : Buffer.from("partial copy"));
    const scratchNames = [`.u-${digest.slice(0, 12)}`, ".u-aBcD09", ".u-qRsT12", ".u-keep-this"];
    for (const name of scratchNames) mkdirSync(join(releases, name, `cairn-${target}`), { recursive: true });
    const rehearsal = join(paths.owned, "rehearsal-interrupted");
    mkdirSync(rehearsal);
    const before = steps.preflight;
    const events: string[] = [];
    steps.preflight = async (run) => {
      events.push("preflight");
      assert.equal(existsSync(rehearsal), false);
      assert.equal((JSON.parse(readFileSync(runner.runFactsPath(paths, digest), "utf8")) as { preparationAttempts: number }).preparationAttempts, attempts + 1);
      assert.equal(existsSync(join(runner.runDir(paths, digest), "preparation-wake")), false);
      assert.equal(run.left(runner.RUN_DEADLINE_MS), runner.RUN_DEADLINE_MS - used.preparation);
      return { ...await before(run), archiveBytes: archive };
    };
    steps.rehearse = () => {
      events.push("rehearse");
      assert.equal(readFileSync(join(existing, "SOURCE_SHA.txt"), "utf8"), target);
      return Promise.resolve();
    };
    steps.saveStores = () => { events.push("save"); return Promise.reject(new Refused("test stopped before changing tasks")); };
    const { io } = fakeIo();
    io.now = () => Date.parse(go.notAfter) + 3_600_000;
    io.releasePaths = { releases, recordPath: join(paths.root, "install-record.json") };
    const shell = io.powershell;
    let childAlive = true;
    writeFileSync(join(runner.runDir(paths, digest), "child.json"), encode({ name: `Global\\cairn-update-${"a".repeat(32)}`, deadline: io.now() + 60_000 }));
    io.powershell = async (script, env, timeout) => {
      if (env.CAIRN_DEPLOY_JOB !== undefined) return { active: Number(childAlive) };
      if (env.CAIRN_RUNNER_START === TASK_NAME) {
        assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 2);
      }
      return shell(script, env, timeout);
    };
    assert.equal(await runner.scheduledUpdate(paths, true, io, steps), 0);
    assert.deepEqual(scratchNames.filter((name) => existsSync(join(releases, name))), scratchNames);
    assert.deepEqual(events, []);
    childAlive = false;
    assert.equal(await runner.scheduledUpdate(paths, true, io, steps), 0);
    if (copy !== "damaged") assert.match(basename(unpackTargets[0] ?? ""), /^\.u-[a-zA-Z0-9]{6}$/u);
    assert.deepEqual(events, copy === "damaged" ? ["preflight"] : ["preflight", "rehearse", "save"], `${phase}: ${receiptOf(paths).reason}`);
    if (copy === "damaged") assert.match(receiptOf(paths).reason ?? "", /archive does not match/u);
    assert.deepEqual(scratchNames.filter((name) => existsSync(join(releases, name))), [".u-keep-this"]);
  }
});

void test("a refused or unclaimed wake ends preparation without waking again", async (context) => {
  for (const refused of [true, false]) {
    const { paths, steps } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
    writeJournal(paths, digest, "preflight");
    const now = Date.now(), go = parseGo(goBytesOf(paths), now);
    writeFileSync(runner.runFactsPath(paths, digest), encode({ digest, go, phaseUsedMs: {} }));
    const fake = fakeIo({ code: 0 }, refused ? { startFails: new Error("start refused") } : {});
    let clock = now;
    fake.io.now = () => clock;
    assert.equal(await runner.scheduledUpdate(paths, true, fake.io, steps), refused ? 2 : 0);
    if (!refused) {
      assert.equal(await runner.scheduledUpdate(paths, true, fake.io, steps), 0);
      assert.equal(fake.scripts.some(({ env }) => env.CAIRN_RECOVERY_ENABLE === "0"), false);
      clock += runner.RECOVERY_INTERVAL_MS;
      assert.equal(await runner.scheduledUpdate(paths, true, fake.io, steps), 2);
    }
    assert.equal(receiptOf(paths).outcome, "REFUSED");
    assert.equal(fake.events.filter((event) => event === `start ${TASK_NAME}`).length, 1);
    assert.equal(fake.scripts.at(-1)?.env.CAIRN_RECOVERY_ENABLE, "0");
  }
});

void test("an interrupted preparation refuses at the replay limit or without its own go file", async (context) => {
  for (const [problem, reason] of [["limit", /repeat limit/u], ["missing", /go file is missing/u], ["different", /go file belongs to another update/u]] as const) {
    const { paths, steps } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
    writeJournal(paths, digest, "preflight");
    const go = parseGo(goBytesOf(paths), Date.now());
    writeFileSync(runner.runFactsPath(paths, digest), encode({ digest, go, phaseUsedMs: {}, preparationAttempts: problem === "limit" ? 2 : 0 }));
    if (problem === "missing") rmSync(paths.go);
    if (problem === "different") writeFileSync(paths.go, "another update");
    const { io, events } = fakeIo();
    assert.equal(await runner.scheduledUpdate(paths, true, io, steps), 2, problem);
    assert.equal(receiptOf(paths).outcome, "REFUSED", problem);
    assert.match(receiptOf(paths).reason ?? "", /broke off before it stopped Cairn/u);
    assert.match(receiptOf(paths).reason ?? "", reason);
    assert.equal(events.includes(`start ${TASK_NAME}`), false);
  }
});

void test("the journal records forward and check time from the first healthy response", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  const digest = goDigestOf(paths), { io } = fakeIo();
  io.releasePaths = { releases: dirname(releaseDir), recordPath: join(paths.root, "install-record.json") };
  let elapsed = 0, wall = Date.now();
  io.now = () => wall;
  const clock = { ...io, elapsed: () => elapsed,
    pause: (milliseconds: number) => { wall += milliseconds; elapsed += milliseconds; return Promise.resolve(); } };
  const judgeMs = 1_000;
  const facts = () => JSON.parse(readFileSync(runner.runFactsPath(paths, digest), "utf8")) as {
    checkStartedAt?: string;
    phaseUsedMs: { preparation: number; forward: number; check: number; judge: number };
  };
  const reading = io.loopbackRead;
  io.loopbackRead = async (...args) => {
    elapsed += 5;
    const current = await reading(...args);
    return { ...current, held: current.served === target };
  };
  const shell = io.powershell;
  io.powershell = (script, env, timeout) => {
    if (env.CAIRN_RUNNER_TASKS !== undefined) {
      assert.equal(facts().checkStartedAt, new Date(wall).toISOString());
      assert.deepEqual(facts().phaseUsedMs, { preparation: 11, forward: 12, check: 0, judge: judgeMs });
      elapsed += 7;
    }
    return env.CAIRN_RUNNER_TASKS === undefined ? shell(script, env, timeout) : Promise.resolve({
      tasks: Object.fromEntries(env.CAIRN_RUNNER_TASKS.split(",").map((name) => [name, name === runner.NOTIFY_TASK ? "Disabled" : "Running"])),
    });
  };
  wire(steps, releaseDir, io, true);
  const preflight = steps.preflight;
  steps.preflight = async (run) => ({
    ...await preflight(run), configPath: join(paths.root, "config.json"),
    readJudges: () => elapsed < judgeMs ? { rounds: ["round-a"], endsAt: wall + judgeMs - elapsed } : undefined,
  });
  const save = steps.saveStores;
  steps.rehearse = () => {
    elapsed += 11;
    context.mock.timers.tick(runner.JOURNAL_HEARTBEAT_MS);
    assert.deepEqual(facts().phaseUsedMs, { preparation: 11, forward: 0, check: 0, judge: judgeMs });
    return Promise.resolve();
  };
  steps.saveStores = (...args) => { elapsed += 7; return save(...args); };
  steps.canary = () => { wall += 60_000; elapsed += 13; return Promise.reject(new Error("stop after checking the clock")); };
  steps.rollBack = () => Promise.resolve();
  assert.equal(await runGo(paths, steps, clock, { locked: true, io }), 1, receiptOf(paths).reason);
  assert.deepEqual([receiptOf(paths).outcome, receiptOf(paths).reason], ["ROLLED-BACK", "stop after checking the clock"]);
  assert.deepEqual(facts().phaseUsedMs, { preparation: 11, forward: 12, check: 20, judge: judgeMs });
});

void test("preparation after a reboot waits for Herdr and the pinned old host", async () => {
  const go = trackGo("cairn");
  for (const scenario of ["ready", "expires", "read fails once"]) {
    const ready = scenario !== "expires";
    const { io } = fakeIo();
    const before = { bootIdentity: "new", tasks: { "cairn.herdr": "Ready" } };
    const after = { ...before, tasks: { "cairn.herdr": "Running" } };
    let reads = 0, healthReads = 0;
    io.loopbackRead = (_configPath, timeout) => {
      if (scenario === "ready") {
        assert.ok(timeout !== undefined);
        AbortSignal.timeout(timeout);
      }
      healthReads += 1;
      assert.ok(reads > 0);
      return Promise.resolve({ served: ready && healthReads > 1 ? rollback : target, health: "ok", accessVerification: "on" });
    };
    const result = runner.waitForOldHost(go, before, () => {
      reads += 1;
      if (scenario === "read fails once" && reads === 1) return Promise.reject(new Error("Windows read failed"));
      return Promise.resolve(after);
    }, "fake-config", (ceiling) => Math.min(ceiling, 3_001), io);
    if (ready) {
      assert.equal(await result, after);
      assert.equal(healthReads, 2);
    } else {
      await assert.rejects(result, /old release did not become ready/u);
      assert.equal(io.now(), 3_001);
    }
  }
});

void test("the deploy runner accepts the CLI's host check help and success output", async (context) => {
  const outcome = installCommandResult({ status: "checked" });
  const { paths, steps, checks } = stagedRun(context, "dry", {
    checkOutput: { usage: HOST_INSTALL_CHECK_USAGE, result: { code: outcome.exitCode, stdout: outcome.stdout } },
  });
  const exit = await runGo(paths, steps);
  assert.equal(exit, 0, receiptsIn(paths.receipts.dry)[0]?.reason);
  assert.deepEqual(checks, ["target"]);
});

void test("a dry run over an existing unreferenced release folder leaves it byte for byte, and removes only its own scratch", async (context) => {
  const { paths, steps, releases, existing } = stagedRun(context, "dry");
  assert.equal(await runGo(paths, steps), 0);
  assert.equal(receiptsIn(paths.receipts.dry)[0]?.outcome, "DRY", JSON.stringify(receiptsIn(paths.receipts.dry)[0]));
  assert.deepEqual(readdirSync(existing), ["stale"]);
  assert.equal(readFileSync(join(existing, "stale"), "utf8"), "the release this host deployed before");
  assert.deepEqual(readdirSync(releases), [`cairn-${target}`], "the dry run's scratch is gone");
});

void test("deploy checks the target and reports the Herdr refusal before any task stops", async (context) => {
  for (const mode of ["dry", "run"] as const) {
    const { paths, steps, checks, calls, refusalLine } = stagedRun(context, mode, { refused: true });
    assert.equal(await runGo(paths, steps), 2, mode);
    const [receipt] = receiptsIn(paths.receipts[mode]);
    assert.deepEqual(checks, ["target"], receipt?.reason ?? mode);
    assert.deepEqual(calls, [], mode);
    assert.equal(receipt?.outcome, "REFUSED", mode);
    assert.ok(receipt?.reason?.includes(refusalLine), receipt?.reason);
  }
});

void test("a failed move of the new release puts the old one back", async (context) => {
  const { releases, releaseDir, inUse } = staleTarget(context);
  let renames = 0;
  const rename = (from: string, to: string) => { if (++renames === 2) throw new Error("EPERM: the new release is held open"); renameSync(from, to); };
  await assert.rejects(placeRelease(releases, target, "c".repeat(64), unpacked, undefined, { inUse, rename }), /EPERM: the new release is held open/u);
  assert.equal(readFileSync(join(releaseDir, "stale"), "utf8"), "left by an earlier unpack");
  assert.deepEqual(readdirSync(releases), [`cairn-${target}`]);
});

void test("an aside left by a crashed run is never reused or removed by a later replace", async (context) => {
  const { releases, inUse } = staleTarget(context);
  const leftover = join(releases, `.r-${"b".repeat(12)}-000000000000`);
  mkdirSync(leftover);
  writeFileSync(join(leftover, "kept"), "");
  const asides: string[] = [];
  const rename = (from: string, to: string) => { if (from.endsWith(`cairn-${target}`) && !from.includes(".u-")) asides.push(to); renameSync(from, to); };
  for (const attempt of [1, 2]) assert.equal((await placeRelease(releases, target, "b".repeat(64), unpacked, undefined, { inUse, rename })).warning, undefined, String(attempt));
  assert.equal(asides.length, 2);
  assert.notEqual(asides[0], asides[1], "each run moves the old release aside under its own name");
  assert.deepEqual(readdirSync(releases).sort(), [leftover.slice(releases.length + 1), `cairn-${target}`].sort());
  assert.equal(existsSync(join(leftover, "kept")), true);
});

void test("a scratch folder that will not go away is a warning and never hides the unpack result", async (context) => {
  const releases = join(scratch(context), "releases"), stuck = (folder: string) => `could not remove ${folder}: EBUSY`;
  const placed = await placeRelease(releases, target, "c".repeat(64), (folder) => { mkdirSync(join(folder, `cairn-${target}`)); return Promise.resolve(true); }, stuck);
  assert.deepEqual(placed, { releaseDir: join(releases, `cairn-${target}`), warning: `could not remove ${join(releases, ".u-cccccccccccc")}: EBUSY` });
  assert.equal(existsSync(placed.releaseDir), true);
  await assert.rejects(placeRelease(join(scratch(context), "releases"), target, "b".repeat(64), () => Promise.resolve(false), stuck),
    (error: unknown) => error instanceof Refused && /^archive unpack failed; could not remove .*\.u-bbbbbbbbbbbb: EBUSY$/u.test(error.message));
});

void test("the rollback release is read from releases, falling back to its stage folder for the first deploy", (context) => {
  const root = scratch(context), releases = join(root, "releases"), stage = join(root, "stage");
  mkdirSync(releases);
  assert.equal(rollbackRelease(releases, stage, rollback), join(stage, `cairn-${rollback}`));
  mkdirSync(join(releases, `cairn-${rollback}`));
  assert.equal(rollbackRelease(releases, stage, rollback), join(releases, `cairn-${rollback}`));
  rmSync(join(releases, `cairn-${rollback}`), { recursive: true });
  writeFileSync(join(releases, `cairn-${rollback}`), "");
  assert.throws(() => rollbackRelease(releases, stage, rollback), /not a real folder/u);
  rmSync(join(releases, `cairn-${rollback}`));
  mkdirSync(stage);
  symlinkSync(stage, join(releases, `cairn-${rollback}`), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => rollbackRelease(releases, stage, rollback), /not a real folder/u);
});

void test("archive entries outside the release folder, or links, refuse", () => {
  const names = [`cairn-${target}/`, `cairn-${target}/SOURCE SHA.txt`];
  const verbose = ["drwxr-xr-x  0 0 0 0 Dec  9 04:00 x", "-rw-r--r--  0 0 0 9 Dec  9 04:00 x"];
  const check = (extraName: string, extraKind: string): string[] => archiveProblems([...names, extraName].join("\n"), [...verbose, `${extraKind}rw-r--r--  0 0 0 0 Dec  9 04:00 x`].join("\r\n"), target);
  assert.deepEqual(archiveProblems(names.join("\n"), verbose.join("\n"), target), []);
  assert.match(check(`cairn-${target}/bin.js`, "l").join(), /link/u);
  assert.match(check(`cairn-${target}/../evil.js`, "-").join(), /outside/u);
  assert.match(check("other/bin.js", "-").join(), /outside/u);
  assert.deepEqual(archiveProblems(names.join("\n"), verbose.slice(0, 1).join("\n"), target), ["archive listings disagree"]);
});

void test("the archive CI builds passes: a hard link to an earlier file is listed as h and accepted", () => {
  // Captured from `tar -czf` and `tar -tf`/`tar -tvf` (bsdtar 3.5.3, owner names replaced) over an archive holding a hard link, as build-archive.mts packs packages/mcp/dist/server.mjs.
  const names = ["cairn-abc/", "cairn-abc/packages/mcp/dist/", "cairn-abc/packages/mcp/dist/server-1.mjs", "cairn-abc/packages/mcp/dist/server.mjs"].join("\n");
  const verbose = [
    "drwxr-xr-x  0 runner runner       0 Dec  9 15:13 cairn-abc/",
    "drwxr-xr-x  0 runner runner       0 Dec  9 15:13 cairn-abc/packages/mcp/dist/",
    "-rw-r--r--  0 runner runner       1 Dec  9 15:13 cairn-abc/packages/mcp/dist/server-1.mjs",
    "hrw-r--r--  0 runner runner       0 Dec  9 15:13 cairn-abc/packages/mcp/dist/server.mjs link to cairn-abc/packages/mcp/dist/server-1.mjs",
  ].join("\n");
  assert.deepEqual(archiveProblems(names, verbose, "abc"), []);
});

void test("a hard link refuses unless its target is an earlier regular file inside the release", () => {
  const root = `cairn-${target}`;
  const [first, second, third] = [`${root}/a.mjs`, `${root}/b.mjs`, `${root}/c.mjs`];
  const entry = (kind: string, name: string, linkTo?: string) => ({ name, line: `${kind}rw-r--r--  0 user wheel 0 Dec  9 15:13 ${name}${linkTo === undefined ? "" : ` link to ${linkTo}`}` });
  const problems = (entries: { name: string; line: string }[]): string[] => archiveProblems(entries.map((item) => item.name).join("\n"), entries.map((item) => item.line).join("\n"), target);
  assert.deepEqual(problems([entry("-", first), entry("h", second, first)]), []);
  const refused: [string, { name: string; line: string }[]][] = [
    ["a target later in the archive", [entry("h", second, first), entry("-", first)]],
    ["a target outside the release", [entry("-", first), entry("h", second, "other/a.mjs")]],
    ["a target that climbs out", [entry("-", first), entry("h", second, `${root}/../a.mjs`)]],
    ["a target that is a folder", [entry("d", `${root}/dir/`), entry("h", second, `${root}/dir/`)]],
    ["a link to a link", [entry("-", first), entry("h", second, first), entry("h", third, second)]],
    ["a link placed outside the release", [entry("-", first), entry("h", "other/b.mjs", first)]],
    ["a link with no target", [entry("-", first), entry("h", second)]],
  ];
  for (const [name, entries] of refused) assert.equal(problems(entries).length, 1, name);
});

const herdrSnapshot = (change: Partial<HerdrSnapshot> = {}): HerdrSnapshot => ({
  pid: 1234, createdAt: "2026-12-12T09:00:00.0000000Z",
  agents: [{ name: "darkroom", pane: "w01:p1", sessionId: "s-1", status: "working", terminalId: undefined }], ...change,
});
const goAt = (mode: "dry" | "run", offsetMs = 0) => ({
  ...goFields(), mode, issuedAt: new Date(Date.now() + offsetMs).toISOString(), notAfter: new Date(Date.now() + offsetMs + 5 * 60_000).toISOString(),
});
const receiptsIn = (folder: string): { outcome: string; reason?: string }[] =>
  readdirSync(folder).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as { outcome: string });

/** A runner folder, a stage folder and steps that stand in for the Windows-only ones. */
function harness(context: Parameters<typeof scratch>[0], go: unknown, overrides: Partial<Steps> = {}) {
  const root = scratch(context);
  const paths: Paths = {
    profile: root, root, runner: join(root, "runner.mts"), go: join(root, "go.json"), claims: join(root, "claims"),
    receipts: { run: join(root, "receipts"), dry: join(root, "receipts-dry") }, owned: join(root, "private"),
  };
  mkdirSync(paths.owned);
  writeFileSync(paths.go, typeof go === "string" ? go : JSON.stringify(go));
  const releaseDir = join(root, "stage", `cairn-${target}`);
  const neighbour = join(root, "stage", "cairn-rollback-release");
  mkdirSync(neighbour, { recursive: true });
  const steps: Steps = {
    preflight: (run) => Promise.resolve({ managedHerdr: "herdr", configPath: "", archiveBytes: Buffer.alloc(0), readAgents: () => Promise.resolve([]),
      readHerdr: () => Promise.resolve(run.go.track === "herdr" ? resumeSnapshot(false) : herdrSnapshot()), pauseForResume: () => Promise.resolve() }),
    unpack: () => { mkdirSync(releaseDir, { recursive: true }); return Promise.resolve({ releaseDir, bin: "bin.js" }); },
    rehearse: () => Promise.resolve(),
    saveStores: () => Promise.resolve({ folder: join(root, "private", "stores") }),
    deploy: () => Promise.resolve(),
    canary: () => Promise.resolve(),
    rollBack: () => Promise.resolve(),
    recheck: () => Promise.resolve({ keepRunning: [] }),
    ...overrides,
  };
  return { paths, steps, releaseDir, neighbour };
}

void test("rehearsal refusals leave host tasks running and remove snapshots", async context => {
  const cases = ["success", "herdr", "dry", "backup", "disk", "crash", "deadline", "stamp", "traversal", "duplicate", "reserve", "cleanup"] as const;
  for (const scenario of cases) {
    const { paths, steps } = harness(context, { ...goAt(scenario === "dry" ? "dry" : "run"), track: scenario === "herdr" ? "herdr" : "cairn" });
    const live = join(paths.root, "live.sqlite"), stale = join(paths.owned, "rehearsal-old");
    if (scenario !== "dry") mkdirSync(stale);
    if (scenario === "backup") writeFileSync(live, "invalid SQLite");
    else {
      const database = new DatabaseSync(live);
      database.exec("PRAGMA journal_mode=WAL; CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES (zeroblob(300000))");
      database.close();
    }
    const stores = ["tracked-work", "operator-asks"].map(name => ({ entry: { name }, live, saved: name }));
    if (scenario === "traversal") stores[0]!.saved = join("..", "..", "escape");
    if (scenario === "duplicate") stores.push(stores[0]!);
    let elapsed = scenario === "reserve", entered = false, probed = false, stopped = false, diskReads = 0;
    steps.rehearse = (run, configPath, release) => {
      entered = true;
      return rehearseRelease({ ...run, left: ceiling => elapsed ? runner.SWITCH_MS + runner.CANARY_ROLLBACK_RESERVE_MS : run.left(ceiling) }, { configPath }, release, {
        stores: (_release, _configPath, home, timeout) => {
          assert.equal(home.profile, paths.profile);
          assert.ok(timeout <= runner.RUN_DEADLINE_MS - runner.SWITCH_MS - runner.CANARY_ROLLBACK_RESERVE_MS);
          return Promise.resolve(stores);
        },
        freeBytes: () => {
          if (scenario === "success" && ++diskReads === 3) {
            const writer = new DatabaseSync(live);
            try { writer.exec("INSERT INTO fixture VALUES (zeroblob(1000000))"); } finally { writer.close(); }
          }
          return scenario === "disk" ? 0 : Number.MAX_SAFE_INTEGER;
        },
        remove: path => { rmSync(path, { recursive: true }); if (scenario === "cleanup") throw new Error("cleanup blocked"); },
        probe: () => {
          probed = true;
          if (scenario === "crash" || scenario === "cleanup") return Promise.reject(new Error("rehearsal child exited"));
          if (scenario === "stamp") return Promise.reject(new Refused("rehearsal served the wrong SHA"));
          elapsed = scenario === "deadline";
          return Promise.resolve();
        },
      });
    };
    const save = steps.saveStores;
    steps.saveStores = (...args) => { stopped = true; assert.equal(existsSync(stale), false); return save(...args); };
    const ok = scenario === "success" || scenario === "herdr" || scenario === "dry";
    assert.equal(await runGo(paths, steps), ok ? 0 : EXIT_CODES.REFUSED, scenario);
    assert.equal(existsSync(join(paths.owned, "escape")), false);
    assert.equal(entered, scenario !== "dry", scenario);
    assert.equal(probed, !["dry", "backup", "disk", "traversal", "duplicate", "reserve"].includes(scenario), scenario);
    if (scenario === "cleanup") assert.match(receiptsIn(paths.receipts.run)[0]?.reason ?? "", /child exited.*cleanup failed/u);
    assert.equal(stopped, ok && scenario !== "dry", scenario);
    assert.equal(readdirSync(paths.owned).some(name => name.startsWith("rehearsal-")), false, scenario);
  }
});

void test("rehearsal store discovery leaves ask output and live config out of the snapshot", async context => {
  const root = scratch(context), statePath = join(root, "fleet"), configPath = join(root, "config.json");
  const config = buildHostInstallConfig({
    nodeId: "host-a", browserOrigin: "https://127.0.0.1", uplinkHostname: "localhost", tunnelName: "test",
    reviewResearchHostNodeId: "host-a", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "test",
  });
  writeFileSync(configPath, JSON.stringify({ ...config, sidecar: { ...config.sidecar, fleet: { ...config.sidecar?.fleet, statePath } } }));
  for (const suffix of [".tracked-work", ".operator-asks", ".operator-ask-output", ".gateway-keys.json"]) {
    writeFileSync(statePath + suffix, "fixture");
  }
  assert.deepEqual(HOST_STATE.filter(entry => rehearsesStore(entry.name)).map(entry => entry.name),
    HOST_STATE.filter(entry => entry.kind === "sqlite" && !entry.keys && entry.name !== "ask-output").map(entry => entry.name));
  const release = fileURLToPath(new URL("../", import.meta.url));
  const child = await readRehearsalStores(release, configPath, { profile: root }, readTestTimeout(undefined, "hangCeilingMs"));
  assert.deepEqual(child.map(store => store.saved), ["tracked-work", "operator-asks"]);
});

void test("rehearsal store discovery reports the exit code and bounded error tail", { timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
  const release = scratch(context), bin = join(release, "packages", "cli", "dist");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "bin.js"), `process.stderr.write("discard-me" + "x".repeat(10000) + "store failed"); process.exitCode = 7;`);
  await assert.rejects(readRehearsalStores(release, "config", { profile: release }, readTestTimeout(undefined, "hangCeilingMs")), (error: Error) => {
    assert.match(error.message, /exit code 7/u);
    assert.match(error.message, /store failed/u);
    assert.doesNotMatch(error.message, /discard-me/u);
    assert.ok(error.message.length <= 4200);
    return true;
  });
  writeFileSync(join(bin, "bin.js"), "process.stdin.resume();");
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const timers = require("node:timers"), realTimer = timers.setTimeout;
    let advance;
    timers.setTimeout = (callback, delay, ...args) => {
      if (delay !== workerData.deadline) return realTimer(callback, delay, ...args);
      advance = () => callback(...args);
      return { unref() {} };
    };
    import(workerData.runner).then(async ({ readRehearsalStores }) => {
      const result = readRehearsalStores(workerData.release, "config", { profile: workerData.release }, workerData.deadline);
      if (!advance) throw new Error("Child timeout was not scheduled");
      advance();
      try { await result; parentPort.postMessage("unexpected success"); }
      catch (error) { parentPort.postMessage(error.message); }
    }).catch(error => { throw error; });
  `, { eval: true, workerData: { runner: new URL("./host-deploy-runner.mts", import.meta.url).href, release, deadline: 123456 } });
  context.after(() => worker.terminate());
  const message = await new Promise<string>((resolve, reject) => {
    worker.once("message", resolve).once("error", reject).once("exit", code => reject(new Error(`Worker exited ${String(code)} before reporting`)));
  });
  assert.match(message, /timed out.*SIGKILL/u);
});

void test("rehearsal store discovery reports the signal that killed the child", { skip: process.platform === "win32" }, async context => {
  const release = scratch(context), bin = join(release, "packages", "cli", "dist");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "bin.js"), `process.kill(process.pid, "SIGTERM");`);
  await assert.rejects(readRehearsalStores(release, "config", { profile: release }, readTestTimeout(undefined, "hangCeilingMs")), /SIGTERM/u);
});

function markerReady(marker: string): boolean {
  try {
    return readFileSync(marker, "utf8") === rehearsalStarted;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

void test("the rehearsal probe marker is ready only after the full contents are written", context => {
  const marker = join(scratch(context), "started");
  assert.equal(markerReady(marker), false);
  writeFileSync(marker, "");
  assert.equal(markerReady(marker), false);
  writeFileSync(marker, "start");
  assert.equal(markerReady(marker), false);
  writeFileSync(marker, "started");
  assert.equal(markerReady(marker), true);
});

void test("the rehearsal probe rejects a crashing child, the wrong build, and a child that never reports ready",
  { timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
    const release = scratch(context), home = join(release, "home"), dist = join(release, "packages", "sidecar", "dist");
    mkdirSync(home);
    mkdirSync(dist, { recursive: true });
    const bin = join(dist, "bin.js");
    const ceiling = readTestTimeout(undefined, "hangCeilingMs");
    const moduleUrl = new URL("./test-support/rehearsal-child.mts", import.meta.url);
    const fixture = (mode: Parameters<typeof rehearsalFixture>[0], value = "") => {
      const name = rehearsalFixture.name;
      writeFileSync(bin, `import { ${name} } from ${JSON.stringify(moduleUrl.href)}; ${name}(${JSON.stringify(mode)}, ${JSON.stringify(value)});`);
    };
    fixture("crash");
    await assert.rejects(probeRehearsal(release, home, target, ceiling), /child exited \(4\)/u);
    fixture("stamp", rollback);
    await assert.rejects(probeRehearsal(release, home, target, ceiling), /wrong SHA/u);
    const marker = join(home, "started"), abort = new AbortController();
    const check = () => { if (markerReady(marker)) abort.abort(); };
    const watcher = watch(home, check);
    try {
      check();
      fixture("hang", marker);
      await assert.rejects(probeRehearsal(release, home, target, ceiling,
        AbortSignal.any([abort.signal, AbortSignal.timeout(ceiling)])), /deadline exceeded/u);
      assert.equal(abort.signal.aborted, true, "the marker should trigger the abort");
      assert.equal(readFileSync(marker, "utf8"), "started");
    } finally { watcher.close(); }
  });

void test("review database preflight accepts judge writes on the designated data host", () => {
  const databasePath = "C:/fixture/review.sqlite";
  const reviewHistory = { dataHostNodeId: "host-a", serveOnDataHost: true, judgeWrites: true, databasePath };
  const problems = ["existing preflight problem"];
  assert.equal(reviewDatabase(reviewHistory, "host-a", problems), databasePath);
  assert.deepEqual(problems, ["existing preflight problem"]);
  assert.equal(reviewDatabase(reviewHistory, "another-host", problems), undefined);
  assert.equal(reviewDatabase({ ...reviewHistory, databasePath: undefined }, "host-a", problems), undefined);
  assert.deepEqual(problems, ["existing preflight problem", "judge writes require the review data host",
    "review history database path must be absolute and local"]);
});

void test("only claims inside their own limit count as running judges, and the latest of them ends the wait", (context) => {
  const database = new DatabaseSync(":memory:");
  context.after(() => { database.close(); });
  database.exec(`
    CREATE TABLE review_judge_run (round_key TEXT, judge_run_id TEXT, status TEXT, recorded_at TEXT);
    CREATE TABLE review_judge_claim_owner (round_key TEXT, judge_run_id TEXT, boot_id TEXT, expires_at_ms INTEGER);
    INSERT INTO review_judge_run VALUES
      ('first-round', 'first-run', 'claimed', '2026-12-09T04:00:00.000Z'),
      ('later-round', 'later-run', 'claimed', '2026-12-09T04:00:00.000Z'),
      ('lease-from-old-boot', 'old-run', 'claimed', '2026-12-09T04:00:00.000Z'),
      ('expired-lease', 'expired-run', 'claimed', '2026-12-09T04:00:00.000Z'),
      ('legacy-expired', 'legacy-run', 'claimed', '2026-12-09T02:59:59.000Z');
    INSERT INTO review_judge_claim_owner VALUES
      ('first-round', 'first-run', 'boot', 1200),
      ('later-round', 'later-run', 'boot', 9000),
      ('lease-from-old-boot', 'old-run', 'old-boot', 60000),
      ('expired-lease', 'expired-run', 'boot', 999);
  `);
  const read = () => readLiveJudges(database, "boot", 1000, issued);
  assert.deepEqual(read(), { rounds: ["first-round", "later-round"], endsAt: issued + 8000 });
  database.exec("UPDATE review_judge_run SET status = 'completed' WHERE round_key IN ('first-round', 'later-round')");
  assert.equal(read(), undefined);
  database.exec("INSERT INTO review_judge_run VALUES ('legacy-live', 'legacy-live-run', 'claimed', '2026-12-09T03:30:00.000Z')");
  const legacy = { rounds: ["legacy-live"], endsAt: issued + 30 * 60_000 };
  assert.deepEqual(read(), legacy);
  database.exec("DROP TABLE review_judge_claim_owner");
  database.exec("DELETE FROM review_judge_run WHERE round_key != 'legacy-live'");
  assert.deepEqual(read(), legacy);
});

/** An update on a clock that only its waits move. `judges` gives the end of the running judge at a moment, in minutes from the start. */
function judgedRun(context: Parameters<typeof scratch>[0], mode: "dry" | "run", judges: (minute: number, look: number) => number | undefined) {
  const { paths, steps, releaseDir } = harness(context, { ...goAt(mode), track: "cairn", allow: [] });
  const began = Date.now(), calls: string[] = [], compared: (Buffer | undefined)[] = [];
  let now = began, looks = 0;
  const minute = () => Math.round((now - began) / 60_000);
  const { preflight, unpack: place } = steps;
  steps.preflight = async (run, archive) => {
    calls.push(`preflight at ${String(minute())}`);
    compared.push(archive);
    return { ...await preflight(run), archiveBytes: Buffer.from("archive"), readJudges: () => {
      looks += 1;
      const ends = judges(minute(), looks);
      return ends === undefined ? undefined : { rounds: ["round-1", "round-2"], endsAt: began + ends * 60_000 };
    } };
  };
  steps.unpack = (run, checked) => { calls.push(`unpack at ${String(minute())}`); return place(run, checked); };
  const fake = fakeIo();
  wire(steps, releaseDir, { ...fake.io, now: () => now });
  const clock = { now: () => now, pause: (milliseconds: number) => { now += milliseconds; return Promise.resolve(); } };
  const waits = () => readFileSync(join(paths.receipts[mode], `${goDigestOf(paths)}.steps.jsonl`), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { step: string; waitedMs?: number; rounds?: string[]; since?: string; until?: string }).filter((line) => line.waitedMs !== undefined);
  return { paths, calls, compared, fake, began, waits, minute, run: () => runGo(paths, steps, clock) };
}

void test("an update waits for a running judge before it unpacks, and then checks the host again", async (context) => {
  const { paths, calls, compared, began, waits, run } = judgedRun(context, "run", (minute) => minute < 40 ? 55 : undefined);
  assert.equal(await run(), 0);
  assert.deepEqual(calls, ["preflight at 0", "preflight at 40", "unpack at 40"]);
  assert.deepEqual(compared.map(String), ["undefined", "archive"], "the archive is not read twice");
  const at = (minutes: number) => new Date(began + minutes * 60_000).toISOString();
  const [first, last] = [waits()[0]!, waits().at(-1)!];
  assert.deepEqual([first.rounds, first.waitedMs, first.since, first.until], [["round-1", "round-2"], 0, at(0), at(55)]);
  assert.deepEqual([last.since, Math.round(last.waitedMs! / 60_000)], [undefined, 40]);
  assert.equal((receiptOf(paths) as { secondsLeftToSwitch?: number }).secondsLeftToSwitch, 14 * 60, "the wait does not use up the run's own time");
});

void test("a review database that cannot be read refuses the update by name, at every look and with nothing stopped", async (context) => {
  // The first look, one during the wait, and the last one before the stop.
  for (const unread of [1, 3, 2]) {
    const { paths, fake, run } = judgedRun(context, "run", (_minute, look) => {
      if (look === unread) throw new Error("database is locked");
      return unread === 3 ? 20 : undefined;
    });
    assert.equal(await run(), EXIT_CODES.REFUSED);
    assert.deepEqual([receiptOf(paths).outcome, receiptOf(paths).reason, fake.events], ["REFUSED", "review judges are unreadable: database is locked", []]);
  }
});

void test("a judge that starts during the checks is waited for with nothing stopped, and the host is read again", async (context) => {
  const { paths, calls, fake, run } = judgedRun(context, "run", (minute, look) => look > 1 && minute < 10 ? 20 : undefined);
  assert.equal(await run(), 0);
  assert.deepEqual(calls, ["preflight at 0", "unpack at 0", "preflight at 10"]);
  assert.equal(fake.events.filter((event) => event.startsWith("stop ")).length, 1);
  const written = stepsIn(paths.receipts.run);
  assert.ok(written.indexOf("judge-wait-over") < written.indexOf("stop-tasks"));
  assert.equal(written.filter((name) => name === "herdr-snapshot").length, 2);
  assert.equal((receiptOf(paths) as { judgeLook?: { at: string } }).judgeLook !== undefined, true, "the gap up to the stop is recorded");
});

void test("both waits together end after a little more than one judge may take, by round and with nothing stopped", async (context) => {
  assert.ok(runner.JUDGE_WAIT_MS > judgeLeaseMilliseconds);
  // Longer than one lease and the run's own 14 minutes together.
  assert.ok(runner.RUN_TASK_MINUTES * 60_000 > runner.JUDGE_WAIT_MS + 14 * 60_000);
  for (const startsAgain of [false, true]) {
    let free = 0;
    const { paths, calls, fake, minute, run } = judgedRun(context, "run", (now) => {
      // No judge at the end of the first wait and after the second preflight, then one at the last look.
      if (startsAgain && now === 40 && free < 2) { free += 1; return undefined; }
      return now + 60;
    });
    assert.equal(await run(), 2);
    assert.equal(minute(), 62);
    assert.equal(calls.includes("unpack at 40"), startsAgain);
    assert.match(receiptOf(paths).reason ?? "", /^judge round still in flight: round-1, round-2/u);
    assert.deepEqual(fake.events, []);
  }
});

void test("a dry run waits for no judge", async (context) => {
  const { calls, minute, run } = judgedRun(context, "dry", () => 60);
  assert.equal(await run(), 0);
  assert.deepEqual([calls, minute()], [["preflight at 0", "unpack at 0"], 0]);
});

void test("a deploy refuses when an agent starts working during the judge wait", async (context) => {
  const { paths, steps } = harness(context, goAt("run"));
  const preflight = steps.preflight;
  let working = false;
  let installed = false;
  steps.preflight = async (run) => ({
    ...await preflight(run),
    readJudges: () => { const live = working ? undefined : { rounds: ["round-1"], endsAt: Date.now() }; working = true; return live; },
    readAgents: () => Promise.resolve(working ? ["agent darkroom on w01:p1 is working"] : []),
  });
  steps.deploy = () => { installed = true; return Promise.resolve(); };
  assert.equal(await runGo(paths, steps), 2);
  assert.equal(installed, false);
  assert.match(receiptsIn(paths.receipts.run)[0]?.reason ?? "", /darkroom.*working/u);
});

void test("a post-install review history read must return a successful query reply", async (context) => {
  const toolReply = (value: unknown, isError = false) => JSON.stringify({
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(value) }],
  });
  const roundRow = { roundKey: "fixture-round", seat: "first-seat" };
  const cases = [
    { code: 0, stdout: toolReply([]), timedOut: false, expected: 0 },
    { code: 0, stdout: toolReply([roundRow]), timedOut: false, expected: 0 },
    { code: 0, stdout: toolReply([roundRow, { ...roundRow, seat: "second-seat" }]), timedOut: false, expected: 0 },
    { code: 0, stdout: toolReply([roundRow, { ...roundRow, roundKey: "another-round" }]), timedOut: false, expected: 1 },
    { code: 0, stdout: toolReply({ status: "no-form-matched", rounds: [] }), timedOut: false, expected: 1 },
    { code: 0, stdout: toolReply({ code: "STORE_ERROR", message: "Fixture store error" }, true), timedOut: false, expected: 1 },
    { code: 1, stdout: toolReply([]), timedOut: false, stderr: "  fixture CLI error  ", expected: 1, reason: /exit 1\): fixture CLI error$/u },
    { code: 0, stdout: "", timedOut: false, expected: 1 },
    { code: null, stdout: toolReply([]), timedOut: true, expected: 1, reason: /timed out/u },
  ];
  for (const reply of cases) {
    const { paths, steps } = harness(context, goAt("run"));
    const preflight = steps.preflight;
    const calls: string[] = [];
    steps.preflight = async (run) => ({
      ...await preflight(run),
      readReviewHistory: () => { calls.push("read"); return Promise.resolve(reply); },
    });
    steps.deploy = () => { calls.push("install"); return Promise.resolve(); };
    assert.equal(await runGo(paths, steps), reply.expected);
    assert.deepEqual(calls, ["install", "read"]);
    if (reply.expected === 1) {
      const receipt = receiptsIn(paths.receipts.run)[0];
      assert.equal(receipt?.outcome, "ROLLED-BACK");
      assert.match(receipt?.reason ?? "", reply.reason ?? /review history/u);
    }
  }
});

const expectedCanaryFailures = {
  "relay:start-only-unsupported": "rollback", "admission:start-only-unavailable": "rollback", "admission:spawn-unavailable": "rollback",
  "workspace.create:internal": "rollback", "workspace.create:transport-failed": "rollback", "workspace.create:unsupported-action": "rollback",
  "pane.readiness:internal": "rollback", "pane.readiness:transport-failed": "rollback",
  "agent.start:internal": "rollback", "agent.start:transport-failed": "rollback", "agent.start:unsupported-action": "rollback",
  "agent.start:invalid-payload": "rollback", "agent.start:not-authorized": "rollback", "agent.start:invalid-start-report": "rollback",
  "agent.start:claude-signed-out": "external", "agent.start:codex-signed-out": "external",
  "agent.start:claude-cli-missing": "external", "agent.start:codex-cli-missing": "external", "agent.start:gemini-cli-missing": "external",
  "agent.start:muse-cli-missing": "external", "agent.start:codex-path-not-set": "external", "agent.start:agent-cli-resolved-to-script": "external",
  "agent.start:codex-version-mismatch": "external", "agent.start:claude-home-folder": "external",
  "validation:check-model-unavailable": "external",
  "validation:agent-name-taken": "cleanup", "agent.start:agent-name-taken": "cleanup", "agent.start:name-taken": "cleanup",
  "relay:machine-not-connected": "retry", "validation:machine-not-connected": "retry",
  "workspace.create:stale-fence": "retry", "agent.start:stale-fence": "retry",
};

void test("the canary classification table has exactly the approved stage and code pairs", () => {
  assert.deepEqual(runner.CANARY_FAILURES, expectedCanaryFailures);
});
for (const [key, disposition] of Object.entries(expectedCanaryFailures)) {
  void test(`canary classifies ${key}`, () => {
    const [stage, code] = key.split(":") as [string, string];
    assert.equal(runner.classifyCanaryFailure({ stage, code, dispatch: "request=fixture", closed: true }), disposition);
  });
}

void test("an undispatched not-connected refusal leaves the canary uncertain", () => {
  assert.equal(runner.classifyCanaryFailure({ stage: "agent.start", code: "not-connected", dispatch: "not dispatched", closed: true }), "uncertain");
});

const decisionFile = (paths: Paths, digest: string) => join(runner.runDir(paths, digest), "decision.json");
void test("closing an unopened damaged run as stayed leaves settlement to the served build", async (context) => {
  const cases = await Promise.all((["on", "local"] as const).map(async (accessVerification) => {
    const go = trackGo("cairn"), { paths } = harness(context, go), digest = goDigestOf(paths), { io } = fakeIo();
    writeJournal(paths, digest, "preflight");
    const journal = runner.runJournalPath(paths, digest);
    writeFileSync(journal, "{");
    const reading = { served: rollback, health: "ok", accessVerification };
    io.loopbackRead = () => Promise.resolve(reading);
    await runner.closeRunJournal(paths, digest, "stayed", "Old release still serving", pastJournalDeadLimit(), io);
    const file = join(paths.receipts.run, `${digest}.json`), receipt = existsSync(file) ? receiptOf(paths) : null;
    const settled = settleUpdate({ phase: "takeover", mode: "run", nowMs: 0,
      deploy: { release: target, previous: rollback, stage: go.target.stage, previousStage: go.rollback.stage, mode: "installing", goDigest: digest, accessVerification },
      sender: { ok: true, folder: paths.root, beforeBytes: Buffer.alloc(0), before: { expected: rollback, deploy: null } },
      host: { unread: false, reading: { ...reading, taskState: "Ready", journal: JSON.parse(readFileSync(journal, "utf8")) as RunJournal, receipt } } });
    return [receipt, settled.record, existsSync(join(runner.runDir(paths, digest), "sign-in-mismatch.txt"))];
  }).map((check) => check.catch((error: unknown) => String(error))));
  assert.deepEqual(cases, [[null, "restore", false], [null, "restore", false]]);
});

void test("manual went-back publishes a receipt even when none existed", async (context) => {
  const { paths } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
  writeJournal(paths, digest, "install");
  await runner.closeRunJournal(paths, digest, "went-back", "Restored", pastJournalDeadLimit(), fakeIo().io);
  assert.ok(existsSync(join(paths.receipts.run, `${digest}.json`)), "public receipt was not written");
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
});

void test("an opened run settles with a warning when the sidecar is unhealthy or unreachable", async (context) => {
  const outcomes: unknown[] = [];
  for (const replay of [false, true]) {
    for (const health of ["unhealthy", undefined] as const) {
      const go = trackGo("cairn"), { paths, steps, releaseDir } = harness(context, go);
      const digest = goDigestOf(paths), journal = runner.runJournalPath(paths, digest), fake = fakeIo({ code: 0 }, { notStarted: runner.NOTIFY_TASK });
      fake.io.releasePaths = { releases: dirname(releaseDir), recordPath: join(paths.root, "install-record.json") };
      const read = fake.io.loopbackRead;
      fake.io.loopbackRead = (...args) => existsSync(decisionFile(paths, digest))
        ? Promise.resolve({ served: health ? target : undefined, health, accessVerification: health ? "on" : undefined })
        : read(...args).then((reply) => ({ ...reply, held: true }));
      const activation = replay ? () => runner.recoverUpdate(paths, digest, fake.io)
        : () => runGo(paths, steps, undefined, { locked: true, io: fake.io });
      if (replay) {
        writeJournal(paths, digest, "canary");
        writeFileSync(runner.runFactsPath(paths, digest), JSON.stringify({ held: true, go, bin: "bin.js", releaseDir, managedHerdr: "herdr" }));
        writeFileSync(decisionFile(paths, digest), '{"word":"open","outcome":"DONE"}');
      } else wire(steps, releaseDir, fake.io, true);
      const code = await activation().catch((error: unknown) => String(error));
      const closed = JSON.parse(readFileSync(journal, "utf8")) as RunJournal;
      const receipt = closed.end === "completed" ? receiptOf(paths) : undefined;
      outcomes.push([replay, health, code, closed.end, receipt?.outcome, /"notifyActivationWarning":"served stamp or health is wrong/u.test(JSON.stringify(receipt ?? {}))]);
    }
  }
  assert.deepEqual(outcomes, [
    [false, "unhealthy", 0, "completed", "DONE", true], [false, undefined, 0, "completed", "DONE", true],
    [true, "unhealthy", 0, "completed", "DONE", true], [true, undefined, 0, "completed", "DONE", true],
  ]);
});

void test("close-journal can record a rollback after an open decision", async (context) => {
  for (const mismatch of [true, false]) {
    const go = trackGo("cairn"), { paths } = harness(context, go), digest = goDigestOf(paths), { io } = fakeIo();
    const journal = runner.runJournalPath(paths, digest);
    writeJournal(paths, digest, "canary");
    writeFileSync(runner.runFactsPath(paths, digest), JSON.stringify({ held: true, go }));
    writeFileSync(decisionFile(paths, digest), '{"word":"open","outcome":"DONE"}');
    if (mismatch) {
      io.loopbackRead = () => Promise.resolve({ served: target, health: "ok", accessVerification: "local" });
      await assert.rejects(runner.recoverUpdate(paths, digest, io), /sign-in/iu);
      io.loopbackRead = () => Promise.resolve({ served: undefined, health: undefined });
      await assert.rejects(runner.scheduledUpdate(paths, true, io), /sign-in/iu);
    } else {
      io.loopbackRead = () => Promise.resolve({ served: undefined, health: undefined });
      assert.equal(await runner.recoverUpdate(paths, digest, io), 0);
    }
    await runner.closeRunJournal(paths, digest, "went-back", "Restored by hand", pastJournalDeadLimit(), io);
    assert.match(readFileSync(decisionFile(paths, digest), "utf8"), /"word":"go back"/u);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
    assert.equal((JSON.parse(readFileSync(journal, "utf8")) as RunJournal).end, "went-back");
  }
});

void test("opened recovery remembers a mode mismatch when the last poll times out", async (context) => {
  const go = trackGo("cairn"), { paths } = harness(context, go), digest = goDigestOf(paths), { io } = fakeIo();
  writeJournal(paths, digest, "canary");
  writeFileSync(runner.runFactsPath(paths, digest), JSON.stringify({ held: true, go }));
  writeFileSync(decisionFile(paths, digest), '{"word":"open","outcome":"DONE"}');
  let timedOut = false;
  io.loopbackRead = (_configPath, timeout) => {
    if (timeout !== 1) return Promise.resolve({ served: target, health: "ok", accessVerification: "local" });
    timedOut = true;
    return Promise.resolve({ served: undefined, health: undefined });
  };
  await assert.rejects(runner.recoverUpdate(paths, digest, io), /sign-in/iu);
  assert.equal(timedOut, true);
  assert.equal(existsSync(runner.runResultPath(paths, digest)), false);
});

void test("recovery leaves an open decision unsettled while sign-in differs from the saved mode", async (context) => {
  for (const [before, after, attempted, saved, held] of [
    ["on", "local", false, false, true], ["on", "off", true, false, true], ["local", "on", false, true, true],
    ["local", "on", false, true, false],
  ] as const) {
    const go = { ...trackGo("cairn"), accessVerification: before };
    const { paths } = harness(context, go), digest = goDigestOf(paths);
    const fake = fakeIo();
    const journal = runner.runJournalPath(paths, digest), result = runner.runResultPath(paths, digest);
    Object.assign(fake.io, { releasePaths: { releases: paths.root, recordPath: join(paths.root, "install-record.json") },
      loopbackRead: () => Promise.resolve({ served: target, health: "ok", accessVerification: after }) });
    writeJournal(paths, digest, "canary");
    writeFileSync(runner.runFactsPath(paths, digest), JSON.stringify({ held, go, bin: "bin.js", releaseDir: paths.root, managedHerdr: "herdr" }));
    writeFileSync(decisionFile(paths, digest), JSON.stringify({ word: "open", outcome: "DONE",
      ...(attempted ? { receipt: { notifyActivationWarning: "earlier warning" } } : {}) }));
    if (saved) writeFileSync(result, JSON.stringify({ outcome: "DONE", notifyActivated: true }));
    const replay = saved ? runGo(paths, undefined, undefined, { io: fake.io }) : runner.recoverUpdate(paths, digest, fake.io);
    await assert.rejects(replay, /sign-in/iu, `${before} to ${after}`);
    if (held) await assert.rejects(runner.closeRunJournal(paths, digest, "stayed", "Keep the candidate", pastJournalDeadLimit(), fake.io), /sign-in/iu);
    assert.equal((JSON.parse(readFileSync(journal, "utf8")) as RunJournal).end, null);
    assert.equal(existsSync(result), saved);
    assert.equal(existsSync(join(paths.receipts.run, `${digest}.json`)), false);
    assert.equal(existsSync(paths.go), true);
    fake.io.loopbackRead = () => Promise.resolve({ served: rollback, health: "ok", accessVerification: before });
    await assert.rejects(runner.recoverUpdate(paths, digest, fake.io), /sign-in/iu);
    fake.io.loopbackRead = () => Promise.resolve({ served: target, health: "unhealthy", accessVerification: before });
    await assert.rejects(runner.recoverUpdate(paths, digest, fake.io), /sign-in/iu);
    fake.io.loopbackRead = () => Promise.resolve({ served: target, health: "ok", accessVerification: before });
    assert.equal(await runner.recoverUpdate(paths, digest, fake.io), 0);
    assert.equal(receiptOf(paths).outcome, "DONE");
  }
});

void test("recovered open runs activate within a fresh budget and verify configured notify", async (context) => {
  for (const state of ["Running", "Gone", "already attempted", "busy"]) {
    const { paths } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
    const fake = fakeIo({ code: 0 }, state === "Gone" ? { notStarted: runner.NOTIFY_TASK } : {});
    const recordPath = join(paths.root, "install-record.json"), journal = runner.runJournalPath(paths, digest);
    Object.assign(fake.io, { releasePaths: { releases: paths.root, recordPath }, loopbackRead: () => Promise.resolve({ served: target, health: "ok", accessVerification: "on" }) });
    writeJournal(paths, digest, "canary");
    writeFileSync(recordPath, '{"services":{"cairn.notify":{"pending":[{}]}}}');
    writeFileSync(runner.runFactsPath(paths, digest), JSON.stringify({ held: true, go: trackGo("cairn"), bin: "bin.js",
      releaseDir: paths.root, managedHerdr: "herdr", checkStartedAt: new Date(-runner.UPDATE_RUN_MS).toISOString() }));
    writeFileSync(decisionFile(paths, digest), JSON.stringify({ word: "open", outcome: "DONE" }));
    if (state === "already attempted") writeFileSync(runner.runResultPath(paths, digest), '{"outcome":"DONE","notifyActivationWarning":"earlier warning"}');
    if (state === "busy") {
      writeFileSync(join(runner.runDir(paths, digest), "child.json"), '{"name":"Global\\\\cairn-update-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","deadline":100}');
      fake.io.runChild = (file, args, limit) => runner.runUpdateChild({ paths, digest }, { ...fake.io, powershell: () => Promise.resolve({ active: 1 }) }, file, args, limit, {});
      await assert.rejects(runner.scheduledUpdate(paths, true, fake.io), /child is still running/u);
      assert.equal((JSON.parse(readFileSync(journal, "utf8")) as RunJournal).end, null);
      continue;
    }
    const consoleWarn = context.mock.method(console, "warn", () => undefined);
    assert.equal(await runner.recoverUpdate(paths, digest, fake.io), 0);
    const receipt = readFileSync(runner.runResultPath(paths, digest), "utf8");
    if (state === "Gone") assert.ok([receipt, JSON.stringify(receiptOf(paths)), readFileSync(journal, "utf8"), consoleWarn.mock.calls[0]?.arguments[0]].every((evidence) => String(evidence).includes("run cairn install --role host --overwrite")));
    consoleWarn.mock.restore();
    assert.match(receipt, state === "Running" ? /"notifyActivated":\s*true/u : /earlier warning|run cairn install --role host --overwrite/u);
    assert.equal(fake.children.length, Number(state !== "already attempted"));
  }
});
void test("ROLLBACK-UNSAFE leaves the journal open and the hold pointer in place until manual close", async (context) => {
  for (const scenario of ["empty stop", "healthy restart", "failed restart"]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
    const fake = fakeIo({ code: 0 }, { notStarted: runner.NOTIFY_TASK, child: refuseCandidateRestore });
    fake.io.releasePaths = { releases: dirname(releaseDir), recordPath: join(paths.root, "install-record.json") };
    symlinkSync(releaseDir, join(dirname(releaseDir), "current"), process.platform === "win32" ? "junction" : "dir");
    wire(steps, releaseDir, fake.io, true);
    const rollbackStep = steps.rollBack;
    if (scenario === "empty stop") steps.rollBack = (run, ...args) => rollbackStep({ ...run, go: { ...run.go, expectedTasks: ["cairn.herdr"] } }, ...args);
    fake.io.loopbackRead = () => Promise.resolve({ served: target, held: true, accessVerification: "on",
      health: scenario === "failed restart" && fake.children.some((args) => args[2] === "restore") ? "unhealthy" : "ok" });
    steps.canary = () => Promise.reject(new Error("canary failed"));
    assert.equal(await runGo(paths, steps, undefined, { locked: true, io: fake.io }), 1);
    assert.ok(receiptOf(paths).outcome === "ROLLBACK-UNSAFE" && receiptOf(paths).manualRecovery?.endsWith(`close-journal ${digest} ${scenario === "healthy restart" ? "stayed" : "went-back"}`));
    assert.equal(fake.children.find((args) => args[2] === "restore")?.includes("--from-update-hold"), scenario === "empty stop" ? undefined : true);
    const journal = runner.runJournalPath(paths, digest);
    assert.ok(existsSync(paths.go) && existsSync(runner.holdPath(paths, fake.io)) && (JSON.parse(readFileSync(journal, "utf8")) as RunJournal).end === null);
    await assert.rejects(runner.endUpdate(paths, digest, undefined, "", fake.io), /explicit/u);
    if (scenario === "failed restart") writeFileSync(decisionFile(paths, digest), "{");
    const closed = await (scenario === "failed restart" ? runner.endUpdate(paths, digest, "stayed", "manual release", fake.io)
      : runner.closeRunJournal(paths, digest, "stayed", "manual release", pastJournalDeadLimit(), fake.io));
    assert.deepEqual((JSON.parse(readFileSync(decisionFile(paths, digest), "utf8")) as { word: string }).word, "open");
    for (const warning of [closed, ...[journal, runner.runResultPath(paths, digest), join(paths.receipts.run, `${digest}.json`)].map((file) => readFileSync(file, "utf8"))]) assert.match(warning, /cairn install --role host --overwrite/u);
  }
});

type CanaryCase = { stage: string; code?: string; outcome: string; dispatch?: string; closed?: boolean; timedOut?: boolean;
  leaked?: boolean; cleanupUnreadable?: boolean; retry?: boolean; exhaust?: boolean; readHerdr?: (reads: number) => HerdrSnapshot; resumeWarnings?: string[]; herdrUnreadable?: boolean; deploy?: Steps["deploy"]; rollback?: "failed" | "unavailable" | "succeeded" };

void test("the runner canary orders the checks, and every failure but an outside fault goes back", async (context) => {
  const cases: CanaryCase[] = [
    { stage: "agent.start", code: "claude-signed-out", outcome: "EXTERNAL-OUTAGE" },
    { stage: "agent.start", code: "claude-signed-out", outcome: "EXTERNAL-OUTAGE", resumeWarnings: ["Resume unconfirmed", "Installer reported exit 5"], deploy: (run, checked, bin, releaseDir) => deploy(run, checked, bin, releaseDir, fakeIo({ code: 5 }).io), readHerdr: (reads) => reads === 1 ? resumeSnapshot(false) : { ...resumeSnapshot(true), agents: [] } },
    { stage: "agent.start", code: "claude-signed-out", outcome: "ROLLED-BACK", herdrUnreadable: true },
    { stage: "agent.start", code: "claude-signed-out", outcome: "ROLLED-BACK", readHerdr: (reads) => herdrSnapshot(reads > 1 ? { pid: 9999 } : {}) },
    { stage: "relay", code: "relay-unconfirmed", outcome: "ROLLED-BACK" },
    { stage: "agent.start", code: "unlisted", outcome: "ROLLED-BACK" },
    { stage: "agent.start", code: "agent-name-taken", outcome: "ROLLED-BACK" },
    { stage: "agent.start", code: "internal", outcome: "ROLLED-BACK", dispatch: "dispatch unconfirmed" },
    { stage: "agent.start", code: "internal", outcome: "ROLLED-BACK", closed: false },
    { stage: "relay", outcome: "ROLLED-BACK", timedOut: true },
    { stage: "complete", outcome: "ROLLED-BACK", leaked: true },
    { stage: "complete", outcome: "ROLLED-BACK", cleanupUnreadable: true },
    { stage: "complete", outcome: "DONE", retry: true },
    { stage: "relay", code: "machine-not-connected", outcome: "ROLLED-BACK", exhaust: true },
  ];
  const rollbackCases = [
    { stage: "agent.start", code: "internal", rollback: "failed", outcome: "FAILED", watchdog: "keep", calls: 1 },
    { stage: "agent.start", code: "internal", rollback: "succeeded", outcome: "ROLLED-BACK", watchdog: "restore", calls: 1 },
  ] as const;
  const rollbackResults = [];
  for (const fixture of cases.concat(rollbackCases)) {
    const { paths, steps, releaseDir } = harness(context, canaryGo(fixture), { deploy: fixture.deploy ?? (() => Promise.resolve()) });
    const configPath = join(paths.root, "config.json");
    const workingDirectory = win32.join(paths.root, ".cairn-lane-canary");
    writeFileSync(configPath, JSON.stringify({ connector: { paths: { spawnRoot: paths.root } } }));
    let cleanups = 0, plainReads = 0;
    let rollbacks = 0;
    let elapsed = 100;
    const requests = new Set<string>();
    const deadlines = new Set<number>();
    const preflight = steps.preflight;
    steps.preflight = async run => ({ ...await preflight(run), configPath,
      readReviewHistory: () => Promise.resolve({ code: 0, stdout: '{"content":[{"type":"text","text":"[]"}]}', timedOut: false }),
      readHerdr: (_budget, includePanes) => {
        if (includePanes !== true) return readCanaryHerdr(fixture, ++plainReads);
        cleanups += 1;
        if (fixture.cleanupUnreadable) return Promise.reject(new Error("Herdr is unreadable"));
        const panes = fixture.leaked ? [{ pane: "w01:p2", terminalId: "canary" }] : [];
        return Promise.resolve(herdrSnapshot({ panes }));
      },
    });
    steps.canary = (run, checked, bin) => runner.runDeployCanary({
      ...run, left: ceiling => Math.min(ceiling, runner.CANARY_ROLLBACK_RESERVE_MS + 10_100 - elapsed),
    }, checked, bin, releaseDir, { now: () => elapsed, pause: (milliseconds) => { elapsed += milliseconds; return Promise.resolve(); }, child: (_file, argv, timeout) => {
      assert.deepEqual(argv.slice(0, 6), [bin, "lane", "canary", "--kind", "claude", "--json"]);
      assert.ok(timeout <= Math.min(10_000, runner.CANARY_CEILING_MS));
      const deadline = Number(argv[argv.indexOf("--deadline-at") + 1]);
      assert.equal(deadline - elapsed, timeout);
      deadlines.add(deadline);
      const requestId = argv[argv.indexOf("--request-id") + 1]!;
      assert.match(readFileSync(join(paths.receipts.run, `${run.digest}.steps.jsonl`), "utf8"), new RegExp(requestId, "u"));
      const retries = [{ stage: "relay", code: "machine-not-connected" }, { stage: "agent.start", code: "stale-fence" }];
      const { stage, code } = (fixture.retry ? retries[requests.size] : undefined) ?? fixture;
      requests.add(requestId);
      if (fixture.exhaust) elapsed = deadline - 1;
      return Promise.resolve({ code: code === undefined ? 0 : 1, timedOut: fixture.timedOut ?? false, stdout: JSON.stringify({
        relay: 1, outcome: "start-only", ok: code === undefined, stage, code, closed: fixture.closed ?? true,
        dispatch: fixture.dispatch ?? "request=fixture", paneId: "w01:p2", occurrenceId: "observed",
        nodeId: run.go.nodeId, name: "cairn-lane-canary", kind: "claude", requestId, workingDirectory,
      }) });
    } });
    const { rollback } = fixture;
    steps.rollBack = (run) => {
      rollbacks += 1;
      if (rollback !== "failed") return Promise.resolve();
      run.step("rollback-start");
      return Promise.reject(new Error("tasks not Running"));
    };
    const exit = await runGo(paths, steps);
    const receipt = receiptOf(paths);
    if (rollback === undefined) {
      assert.equal(exit, fixture.outcome === "DONE" ? 0 : 1, fixture.outcome);
      assert.equal(receipt.outcome, fixture.outcome);
      assert.equal(rollbacks, fixture.outcome === "ROLLED-BACK" ? 1 : 0);
    } else {
      rollbackResults.push({ rollback, outcome: receipt.outcome, watchdog: outcomeRecord("run", receipt.outcome)?.watchdog ?? "keep",
        exit, calls: rollbacks });
      if (rollback === "failed") assert.partialDeepStrictEqual(receipt, { rollbackFailure: { step: "rollback-start" } });
    }
    assert.equal(cleanups, 1);
    assert.deepEqual(receipt.reason?.match(/Resume unconfirmed|Installer reported exit 5/gu) ?? [], fixture.resumeWarnings ?? [], receipt.reason);
    assert.equal(requests.size, fixture.retry ? 3 : 1);
    assert.equal(deadlines.size, 1);
    const written = stepsIn(paths.receipts.run);
    assert.ok(written.indexOf("review-history-read") < written.indexOf("canary"));
    if (fixture.outcome === "DONE") assert.ok(written.indexOf("canary") < written.indexOf("herdr-check"));
  }
  assert.deepEqual(rollbackResults, rollbackCases.map(({ rollback, outcome, watchdog, calls }) => ({ rollback, outcome, watchdog, exit: 1, calls })));
});

function readCanaryHerdr(fixture: CanaryCase, reads: number): Promise<HerdrSnapshot> {
  if (fixture.herdrUnreadable) return reads === 1 ? Promise.resolve(resumeSnapshot(false)) : Promise.reject(new Error("Herdr unreadable"));
  return Promise.resolve(fixture.readHerdr?.(reads) ?? herdrSnapshot());
}

function canaryGo(fixture: CanaryCase) {
  return trackGo(fixture.resumeWarnings || fixture.herdrUnreadable ? "herdr" : "cairn");
}

void test("the target help requires the canary and both host state commands", () => {
  const lines = ["  cairn host-state save <folder>", "  cairn host-state restore <folder>", canaryHelp];
  for (const missing of lines) assert.ok(runner.storeCommandProblem({ code: 0, stdout: lines.filter((line) => line !== missing).join("\n") }), missing);
  assert.equal(runner.storeCommandProblem({ code: 0, stdout: lines.join("\n") }), undefined);
});

void test("a dry run removes the release it unpacked and nothing else, so the same staging can run next", async (context) => {
  const { paths, steps, releaseDir, neighbour } = harness(context, goAt("dry"));
  assert.equal(await runGo(paths, steps), 0);
  assert.equal(receiptsIn(paths.receipts.dry)[0]?.outcome, "DRY");
  assert.equal(existsSync(releaseDir), false);
  assert.equal(existsSync(neighbour), true);
  assert.equal(freshReleaseFolder(releaseDir), releaseDir);
});

void test("a run that has too little time left refuses before it stops anything, and one with just enough goes on", async (context) => {
  const needed = runner.SWITCH_MS + runner.CANARY_ROLLBACK_RESERVE_MS, started = Date.now();
  for (const [left, code, outcome, reason, kept] of [[needed, 0, "DONE", undefined, true], [needed - 1000, 2, "REFUSED", "not enough time left to switch: 479 s of 480 s", false]] as const) {
    await context.test(outcome, async (inner) => {
      let now = started, saved = 0;
      inner.mock.method(Date, "now", () => now);
      const { paths, steps, releaseDir } = harness(inner, goAt("run"));
      const { unpack: unpacking, saveStores } = steps;
      steps.unpack = (...given) => { now = started + 14 * 60_000 - left; return unpacking(...given); };
      steps.saveStores = (...given) => { saved += 1; return saveStores(...given); };
      assert.equal(await runGo(paths, steps), code);
      const receipt = receiptsIn(paths.receipts.run)[0] as { outcome: string; reason?: string; secondsLeftToSwitch?: number } | undefined;
      assert.deepEqual([receipt?.outcome, receipt?.reason, receipt?.secondsLeftToSwitch, saved, existsSync(releaseDir)], [outcome, reason, left / 1000, kept ? 1 : 0, kept]);
    });
  }
});

void test("a run whose time runs out while it reads the host refuses with every task still running", async (context) => {
  const started = Date.now();
  let now = started;
  context.mock.method(Date, "now", () => now);
  const { paths, steps, releaseDir, neighbour } = harness(context, goAt("run"));
  const [configPath, recordPath, releases] = ["config.json", "install.json", "releases"].map((name) => join(paths.root, name)) as [string, string, string];
  for (const path of [configPath, recordPath]) writeFileSync(path, "{}");
  mkdirSync(releases);
  symlinkSync(neighbour, join(releases, "current"), process.platform === "win32" ? "junction" : "dir");
  const { preflight } = steps, fake = fakeIo();
  steps.preflight = async (run) => ({ ...await preflight(run), configPath });
  wire(steps, releaseDir, { ...fake.io, releasePaths: { releases, recordPath }, powershell: (script, env, timeout) => {
    if (env.CAIRN_RUNNER_EXPORT === undefined) return fake.io.powershell(script, env, timeout);
    now = started + 14 * 60_000 - runner.SWITCH_MS - runner.CANARY_ROLLBACK_RESERVE_MS + 1000;
    return Promise.resolve({ definitions: Object.fromEntries(env.CAIRN_RUNNER_EXPORT.split(",").map((task) => [task, Buffer.from("<Task />").toString("base64")])) });
  } });
  assert.equal(await runGo(paths, steps), 2);
  const receipt = receiptOf(paths);
  assert.deepEqual([receipt.outcome, receipt.reason, fake.events, existsSync(releaseDir)], ["REFUSED", "not enough time left to switch: 479 s of 480 s", [], false]);
  assert.equal(stepsIn(paths.receipts.run).includes("stop-tasks"), false);
});

void test("the unpacked release is removed on a refusal before the crossing and kept after it", async (context) => {
  const busy = { managedHerdr: "herdr", configPath: "", archiveBytes: Buffer.alloc(0), readAgents: () => Promise.resolve(["agent darkroom on w01:p1 is working"]) };
  const cases: [string, Partial<Steps>, number, boolean][] = [
    ["an agent starts working after the unpack", { preflight: () => Promise.resolve(busy) }, 2, false],
    ["the store backup fails and the tasks come back", { saveStores: () => Promise.reject(new Refused("host-state save exited 1")) }, 2, false],
    ["the install fails after the crossing", { deploy: () => Promise.reject(new Error("install exited 1")) }, 1, true],
    ["the deploy finishes", {}, 0, true],
  ];
  for (const [name, overrides, code, kept] of cases) {
    await context.test(name, async (inner) => {
      const { paths, steps, releaseDir } = harness(inner, goAt("run"), overrides);
      assert.equal(await runGo(paths, steps), code);
      assert.equal(existsSync(releaseDir), kept);
    });
  }
});

void test("a go file refused by the parser leaves its receipt in the folder its mode is polled in", async (context) => {
  const expired = -6 * 60_000;
  const cases: [string, unknown, string[], string[]][] = [
    ["a run file past its notAfter", goAt("run", expired), ["run"], ["dry"]],
    ["a dry file past its notAfter", goAt("dry", expired), ["dry"], ["run"]],
    ["a run file with an unknown key", { ...goAt("run"), extra: true }, ["run"], ["dry"]],
    ["a file whose mode cannot be read", "not json", ["run", "dry"], []],
  ];
  for (const [name, go, written, empty] of cases) {
    await context.test(name, async (inner) => {
      const { paths, steps } = harness(inner, go);
      assert.equal(await runGo(paths, steps), 2);
      for (const mode of written) assert.equal(receiptsIn(paths.receipts[mode as "run" | "dry"])[0]?.outcome, "REFUSED", mode);
      for (const mode of empty) assert.deepEqual(receiptsIn(paths.receipts[mode as "run" | "dry"]), [], mode);
      assert.ok(!existsSync(decisionFile(paths, goDigestOf(paths))));
    });
  }
});

void test("host facts refuse each unsafe start, and a clean start has no problems", () => {
  const go = parseGo(encode(goFields()), issued);
  const clean: HostFacts = {
    session: 1, elevated: false, userSid: "S-1-5-21-1", taskUserSid: "S-1-5-21-1", ancestors: ["conhost.exe", "svchost.exe", "services.exe"],
    tasks: Object.fromEntries(go.expectedTasks.map((name) => [name, "Running"])), installers: 0, privateAcl: { protected: true, sids: ["S-1-5-21-1", "S-1-5-18"] },
  };
  assert.deepEqual(hostProblems(go, clean), []);
  const unsafe: [string, Partial<HostFacts>][] = [
    ["session 0", { session: 0 }], ["elevated", { elevated: true }], ["another user", { taskUserSid: "S-1-5-21-2" }],
    ["not Task Scheduler", { ancestors: ["sshd.exe"] }],
    ["a Herdr pane agent whose chain reaches the task host's svchost", { ancestors: ["claude.exe", "powershell.exe", "herdr.exe", "node.exe", "powershell.exe", "cairn-task-host.exe", "svchost.exe"] }],
    ["a shell from Windows Terminal", { ancestors: ["claude.exe", "powershell.exe", "WindowsTerminal.exe", "svchost.exe"] }],
    ["conhost under something other than svchost", { ancestors: ["conhost.exe", "powershell.exe", "svchost.exe"] }], ["an install running", { installers: 1 }],
    ["Herdr stopped", { tasks: { ...clean.tasks, "cairn.herdr": "Ready" } }],
    ["a missing task", { tasks: { "cairn.herdr": "Running" } }],
    ["a shared private folder", { privateAcl: { protected: true, sids: ["S-1-5-21-1", "S-1-1-0"] } }],
  ];
  for (const [name, change] of unsafe) assert.notDeepEqual(hostProblems(go, { ...clean, ...change }), [], name);
});

void test("agents must be allowed by name, pane and session, and idle or done", () => {
  const allow = [{ name: "darkroom", pane: "w01:p1", session_id: "s-1" }];
  const listing = { result: { agents: [{ name: "darkroom", pane_id: "w01:p1", agent_status: "done", agent_session: { kind: "id", value: "s-1" } }] } };
  assert.deepEqual(agentProblems(allow, parseAgents(JSON.stringify(listing))), []);
  assert.throws(() => parseAgents(JSON.stringify({ error: "no server" })), /unreadable/u);
  assert.deepEqual(agentProblems(allow, [{ name: "darkroom", pane: "w01:p1", sessionId: "s-1", status: "idle", terminalId: undefined }]), []);
  assert.equal(agentProblems(allow, [{ name: "darkroom", pane: "w01:p1", sessionId: "s-2", status: "idle", terminalId: undefined }]).length, 1);
  assert.equal(agentProblems(allow, [{ name: "darkroom", pane: "w01:p1", sessionId: "s-1", status: "working", terminalId: undefined }]).length, 1);
  const unnamed = { name: null, pane: "w01:p1", sessionId: "s-1", status: "idle", terminalId: undefined };
  const byPane = parseGo(encode({ ...goFields(), allow: [{ name: null, pane: "w01:p1", session_id: "s-1" }] }), issued).allow;
  assert.deepEqual(agentProblems(byPane, [unnamed]), []);
  for (const agent of [{ ...unnamed, pane: "w01:p2" }, { ...unnamed, sessionId: "s-2" }, { ...unnamed, sessionId: undefined }]) {
    assert.deepEqual(agentProblems(byPane, [agent]), [`agent unnamed on ${agent.pane} is not allowed`]);
  }
  assert.deepEqual(agentProblems(allow, [unnamed]), ["agent unnamed on w01:p1 is not allowed"], "a named entry does not admit an unnamed pane");
  assert.deepEqual(agentProblems(byPane, [{ ...unnamed, name: "darkroom" }]), ["agent darkroom on w01:p1 is not allowed"], "a null name is not a wildcard");
  assert.deepEqual(agentProblems(byPane, [{ ...unnamed, status: "working" }]), ["agent unnamed on w01:p1 is working"]);
  for (const entry of [{ pane: "w01:p1", session_id: "s-1" }, { name: "", pane: "w01:p1", session_id: "s-1" }]) {
    assert.throws(() => parseGo(encode({ ...goFields(), allow: [entry] }), issued), Refused);
  }
});

void test("Cairn's Herdr and socket come from the direct launcher", () => {
  const guard = String.raw`$program = 'C:\node\node.exe'` + "\r\n" + String.raw`$programArguments = @('C:\work\x\headless-herdr-start.js', '--repository-root', 'C:\work\x\', '--herdr', 'D:\tools/.local/bin/herdr.exe', '--socket-path', 'D:\tools\.config\herdr\herdr.sock')`;
  const direct = [String.raw`$env:HERDR_SOCKET_PATH = 'D:\fixture''s user\.config\herdr\herdr.sock'`, String.raw`$program = 'D:\Profiles\fixture''s user\AppData\Local\Cairn\tools\herdr-0.9.5\herdr.exe'`, "$programArguments = @('server')"].join("\r\n");
  assert.deepEqual(herdrFromLauncher(direct), { herdr: String.raw`D:\Profiles\fixture's user\AppData\Local\Cairn\tools\herdr-0.9.5\herdr.exe`, socket: String.raw`D:\fixture's user\.config\herdr\herdr.sock`, programArguments: ["server"] });
  for (const launcher of ["$programArguments = @()", `${guard}\r\n$env:HERDR_SOCKET_PATH = 'D:\\other.sock'`, `${direct}\r\n$program = 'C:\\other\\herdr.exe'`,
    direct.replace(/^\$env:HERDR_SOCKET_PATH.*\r\n/u, "$env:HERDR_SOCKET_PATH = $null\r\n"), direct.replace("herdr-0.9.5\\herdr.exe", "node.exe")]) {
    assert.throws(() => herdrFromLauncher(launcher), Refused, launcher);
  }
});

void test("only the herdr track passes restart consent and gates on the agents", async () => {
  assert.deepEqual(trackPlan({ track: "cairn" }), { installFlags: [], agentGate: false, driftCheck: true });
  assert.deepEqual(trackPlan({ track: "herdr" }), { installFlags: ["--restart-herdr"], agentGate: true, driftCheck: false });
  assert.equal(parseGo(encode({ ...goFields(), track: "cairn" }), issued).track, "cairn");
  assert.throws(() => parseGo(encode({ ...goFields(), track: "stop" }), issued), /go\.track must be cairn or herdr/u);
  assert.throws(() => parseGo(encode({ ...goFields(), herdr: "keep" }), issued), /"track": "cairn" or "herdr"/u);
  assert.equal(MANAGED_HERDR_DIRECTORY, (await import("../packages/host-service/src/windows-path.ts")).MANAGED_HERDR_DIRECTORY);
});

/** Stands in for the Windows reads and children of a run, and records what it was asked to run in order. */
type FakeOptions = {
  accessVerification?: (served: string) => string;
  releaseUsers?: number | Error; served?: string; unhealthy?: string; notStopped?: string; notStarted?: string; endsWhileAwaited?: string; startedMeanwhile?: string; startedByInstall?: string; startFails?: Error;
  child?: (args: string[]) => ChildResult | undefined; restoreAdmission?: ChildResult; herdrWentBack?: true; left?: () => number;
  updateState?: string; tasks?: Record<string, string>;
};
function stopAnswer(script: string, env: Record<string, string>, options: FakeOptions, disabled: Set<string>, clock: number) {
  const names = env.CAIRN_RUNNER_STOP!.split(",").filter(Boolean);
  const added = options.startedByInstall;
  if (env.CAIRN_RUNNER_STOP_RUNNING !== undefined && added !== undefined && (!added.startsWith("cairn.backup-") || !script.includes("-notlike 'cairn.backup-*'"))) names.push(added);
  if (env.CAIRN_RUNNER_DISABLE === "1") {
    const toDisable = script.includes("CAIRN_RUNNER_DISABLE){ foreach($name in $names)") ? names : env.CAIRN_RUNNER_STOP!.split(",");
    for (const name of toDisable) disabled.add(name);
  }
  const state = (name: string): string => name === options.notStopped ? "Running" : disabled.has(name) || options.tasks?.[name] === "Disabled" ? "Disabled" : "Ready";
  return { stoppingAt: new Date(clock).toISOString(), tasks: Object.fromEntries(names.map((name) => [name, state(name)])) };
}
function statesAnswer(names: string, options: FakeOptions, reading: number) {
  const stopped = [options.notStarted, reading > 1 ? options.endsWhileAwaited : undefined];
  return { tasks: Object.fromEntries(names.split(",").map((name) => [name, stopped.includes(name) ? "Ready" : "Running"])) };
}
function fakeBackup(args: string[]): void {
  mkdirSync(args[3]!, { recursive: !args.includes("--for-update") });
  if (args.includes("--for-update")) writeFileSync(join(args[3]!, "set.json"), "{}");
}
function fakeIo(install: { code: number; stderr?: string } = { code: 0 }, options: FakeOptions = {}) {
  const scripts: { script: string; env: Record<string, string> }[] = [];
  const children: string[][] = [];
  const events: string[] = [];
  const disabled = new Set<string>();
  const refusedByInstall: string[] = [];
  let installed = rollback, clock = 0, taskReads = 0;
  const io: DeployIo = {
    powershell: (script, env) => {
      scripts.push({ script, env });
      if (env.CAIRN_RECOVERY_ENABLE !== undefined) return Promise.resolve({ enabled: env.CAIRN_RECOVERY_ENABLE === "1" });
      if (env.CAIRN_DEPLOY_OWNER !== undefined) return Promise.resolve({ handle: 1 });
      if (env.CAIRN_DEPLOY_JOB !== undefined) return Promise.resolve({ active: 0 });
      if (env.CAIRN_RUNNER_STOP !== undefined) {
        events.push(`stop ${env.CAIRN_RUNNER_STOP}`);
        return Promise.resolve(stopAnswer(script, env, options, disabled, clock));
      }
      if (script.includes("CAIRN_RUNNER_RELEASE")) return options.releaseUsers instanceof Error ? Promise.reject(options.releaseUsers) : Promise.resolve({ count: options.releaseUsers ?? 0 });
      if (script.includes("running=")) return Promise.resolve({ running: ["cairn.sidecar", ...options.startedMeanwhile === undefined ? [] : [options.startedMeanwhile]] });
      if (script.includes("update=")) return Promise.resolve({ update: options.updateState ?? "Ready", tasks: options.tasks ?? {} });
      if (script.includes("CAIRN_RUNNER_START")) {
        events.push(`start ${env.CAIRN_RUNNER_START!}`);
        for (const name of env.CAIRN_RUNNER_START!.split(",")) disabled.delete(name);
        if (options.startFails !== undefined) return Promise.reject(options.startFails);
        return Promise.resolve({ skipped: [] });
      }
      if (env.CAIRN_RUNNER_TASKS !== undefined) {
        taskReads += 1;
        return Promise.resolve(statesAnswer(env.CAIRN_RUNNER_TASKS, options, taskReads));
      }
      return Promise.reject(new Error(`unexpected script ${script.slice(0, 40)}`));
    },
    runChild: (_file, given) => {
      const quiet = given[0] === "--disable-warning=ExperimentalWarning", args = quiet ? given.slice(1) : given;
      children.push(args);
      if (args.includes("--check")) return Promise.resolve({ code: 0, stdout: "Host install check passed\n", timedOut: false });
      events.push(args.slice(1, 3).join(" "));
      const scripted = options.child?.(args);
      if (scripted !== undefined) return Promise.resolve(quiet || scripted.stderr === undefined ? scripted : { ...scripted, stderr: `(node:1) ExperimentalWarning: SQLite\n${scripted.stderr}` });
      if (args[1] === "host-state") {
        if (args[2] === "restore") {
          if (options.startedByInstall !== undefined && scripts.findLast(({ env }) => env.CAIRN_RUNNER_STOP !== undefined)?.env.CAIRN_RUNNER_STOP_RUNNING === undefined) {
            return Promise.resolve({ code: 1, stdout: "", timedOut: false, stderr: `Still running: ${options.startedByInstall}. Stop it first. Nothing was changed.\n` });
          }
          installed = rollback;
        } else fakeBackup(args);
        return Promise.resolve({ code: 0, stdout: options.herdrWentBack === true ? `Put back: config.\n${runner.HERDR_WENT_BACK}\n` : "Saved 41 files, 58.2 MB.\n", timedOut: false, stderr: "" });
      }
      const foreign = goFields().expectedTasks.filter((name) => !installOwns(name, !disabled.has(name)));
      if (args[1] === "install" && foreign.length > 0) {
        refusedByInstall.push(...foreign);
        return Promise.resolve({ code: 1, stdout: "", timedOut: false, stderr: `service-modified ${foreign[0]!}; Windows tasks with a foreign or changed definition require manual removal\n` });
      }
      if ([0, 3, 4, 5].includes(install.code)) installed = args[0]!.includes(`cairn-${target}`) || args[0] === "bin.js" ? target : rollback;
      return Promise.resolve({ code: install.code, stdout: "", timedOut: false, stderr: install.stderr ?? "" });
    },
    restoreAdmission: (_paths, bin, _release, backup) => {
      children.push([bin, "host-state", "check-restore", backup]);
      return Promise.resolve(options.restoreAdmission ?? { code: 0, stdout: `${HOST_STATE_RESTORE_READY}\n`, timedOut: false });
    },
    loopbackRead: () => Promise.resolve({ served: options.served ?? installed, health: installed === options.unhealthy ? "unhealthy" : "ok",
      accessVerification: options.accessVerification?.(installed) ?? "on" }),
    pause: (ms) => { clock += ms; return Promise.resolve(); },
    now: () => clock,
  };
  return { io, scripts, children, events, disabled, refusedByInstall, started: () => scripts.find((entry) => entry.script.includes("CAIRN_RUNNER_START")),
    required: () => scripts.findLast((entry) => entry.env.CAIRN_RUNNER_TASKS !== undefined)?.env.CAIRN_RUNNER_TASKS?.split(",") };
}
/** A task as Task Scheduler's export shows it; the Enabled line is the only part a stop can change. */
const taskDefinitions = (name: string, enabled: boolean) => {
  const launcher = `C:\\cairn\\${name}.ps1`;
  const fields = {
    "Task/Actions/Exec/Command": `C:\\cairn\\cairn-task-host-${"a".repeat(64)}.exe`, "Task/Actions/Exec/Arguments": `"${launcher}"`,
    "Task/Principals/Principal/UserId": "S-1-5-21-1-2-3-1001", "Task/Principals/Principal/LogonType": "InteractiveToken",
    "Task/Principals/Principal/RunLevel": "LeastPrivilege", "Task/Settings/Enabled": String(enabled),
    "Task/Settings/MultipleInstancesPolicy": "IgnoreNew", "Task/Settings/ExecutionTimeLimit": "PT0S",
    "Task/Triggers/LogonTrigger/Enabled": "true", "Task/Triggers/LogonTrigger/UserId": "S-1-5-21-1-2-3-1001",
  };
  return [{ path: `windows-task:\\${name}`, text: Object.entries(fields).map(([key, value]) => `${key}=${Buffer.from(value).toString("base64")}`).join("\n") },
    { path: launcher, text: "$program = 'C:\\cairn\\node.exe'\r\n$programArguments = @('bin.js')" }];
};
/** Install's own ownership rule, applied to a task it recorded as enabled. */
function installOwns(name: string, enabled: boolean): boolean {
  const saved: RecordedService = { target: { kind: "windows-task", taskName: name }, recorded: taskDefinitions(name, true), pending: null, adopted: false, appliedDigest: null };
  return upgradeOwnsDefinitions(name, saved, taskDefinitions(name, enabled));
}

/** Runs every Windows step after the unpack for real against `io`. */
function wire(steps: Steps, releaseDir: string, io: DeployIo, recoverable = false): void {
  if (recoverable) steps.unpack = (run) => {
    const bin = join(releaseDir, "packages", "cli", "dist", "bin.js");
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, "");
    writeFileSync(join(releaseDir, "SOURCE_SHA.txt"), target);
    run.updateFacts?.({ releaseDir, bin });
    return Promise.resolve({ releaseDir, bin });
  };
  steps.saveStores = (run, checked, bin) => saveStores(run, checked, bin, releaseDir, io);
  steps.deploy = (run, checked, bin) => deploy(run, checked, bin, releaseDir, io);
  steps.rollBack = (run, checked, bin, _releaseDir, backup) => rollBack(run, checked, bin, releaseDir, backup, io);
}
const trackGo = (track: "cairn" | "herdr") => ({ ...goAt("run"), track, allow: track === "cairn" ? [] : goFields().allow });

function interruptedForward(context: Parameters<typeof scratch>[0], phase: string, options: { used?: number; attempts?: number; guardedRefusal?: boolean; published?: boolean; rebooted?: boolean; firstServe?: boolean; busyHerdr?: boolean; herdrTrack?: boolean } = {}) {
  const { paths, steps } = harness(context, trackGo(options.busyHerdr || options.herdrTrack ? "herdr" : "cairn")), digest = goDigestOf(paths);
  const releases = join(paths.root, "releases"), releaseDir = join(releases, `cairn-${target}`), bin = join(releaseDir, "packages", "cli", "dist", "bin.js");
  const recordPath = join(paths.root, "state", "install-record.json"), backup = join(paths.owned, `${digest}.stores`);
  const snapshot = join(paths.owned, `${digest}.host-state.json`), launcher = join(paths.root, "herdr.ps1"), factsPath = runner.runFactsPath(paths, digest);
  const before = herdrSnapshot({ agents: [] }), go = parseGo(goBytesOf(paths), Date.now()), installed = phase === "start-tasks";
  const switching = installed || phase === "install";
  mkdirSync(dirname(bin), { recursive: true });
  mkdirSync(paths.claims);
  writeFileSync(join(paths.claims, digest), go.issuedAt);
  writeFileSync(bin, "");
  writeFileSync(join(releaseDir, "SOURCE_SHA.txt"), target);
  writeFileSync(snapshot, "original state");
  const herdr = String.raw`C:\tools\herdr.exe`;
  writeFileSync(launcher, [`$program = '${herdr}'`, "$programArguments = @('server')", "$env:HERDR_SOCKET_PATH = 'C:\\socket'"].join("\n"));
  writeFileSync(join(paths.owned, `${digest}.stopped.json`), encode({ digest, target, rollback, tasks: go.expectedTasks.filter((name) => name !== "cairn.herdr") }));
  writeJournal(paths, digest, phase);
  const journalPath = runner.runJournalPath(paths, digest), savedJournal = JSON.parse(readFileSync(journalPath, "utf8")) as RunJournal;
  const stepIndex = savedJournal.steps.findIndex((step) => step.name === phase);
  for (const step of savedJournal.steps.slice(0, stepIndex)) { step.state = "finished"; step.at = savedJournal.startedAt; }
  writeFileSync(journalPath, encode(savedJournal));
  if (switching) writeFileSync(join(runner.runDir(paths, digest), "switch-intent.json"), encode({ digest }));
  const pending = join(paths.owned, `save-${digest}`);
  if (switching || options.published) {
    const saved = switching ? backup : pending;
    mkdirSync(saved);
    writeFileSync(join(saved, "set.json"), '{"originalTasks":true}');
    writeFileSync(join(saved, "update-save"), digest);
  }
  writeFileSync(factsPath, encode({ digest, go, warnings: [], releaseDir, bin, configPath: paths.root, managedHerdr: herdr, herdrLauncher: launcher,
    herdrBefore: before, bootId: "same boot", keepRunning: [], reviewDataHost: false, hostStateHash: sha256(readFileSync(snapshot)), backupFolder: switching ? backup : null,
    phaseUsedMs: { preparation: 0, forward: options.used ?? 0, check: 0, judge: 0 }, forwardAttempts: options.attempts ?? 0,
    ...(installed ? { installed: { warning: null } } : {}), ...(options.firstServe ? { checkStartedAt: go.issuedAt } : {}) }));
  let served = installed ? target : rollback;
  let rollbackStarted = false;
  let restoreClock: unknown, restoreAdmissionBudget: number | undefined;
  const savedTo: string[] = [];
  const { io, events, children } = fakeIo({ code: 0 }, { notStarted: runner.NOTIFY_TASK, child: (args) => {
    if (args[2] === "save") savedTo.push(args[3]!);
    if (args[2] === "restore") { served = rollback; rollbackStarted = true; }
    if (args.includes("--update-hold")) {
      assert.equal(args[args.indexOf("--expect-host-state") + 1], snapshot);
      assert.equal(readFileSync(snapshot, "utf8"), "original state");
      if (options.guardedRefusal) return { code: HOST_STATE_CHANGED_EXIT_CODE, stdout: "", timedOut: false };
      served = target;
    }
    return undefined;
  } });
  const baseShell = io.powershell, baseChild = io.runChild;
  const admit = io.restoreAdmission;
  assert.ok(admit);
  io.restoreAdmission = (paths, bin, release, backup, budget) => {
    restoreAdmissionBudget = budget;
    return admit(paths, bin, release, backup, budget);
  };
  io.releasePaths = { releases, recordPath };
  let now = Date.parse(go.notAfter) + 3_600_000;
  io.now = () => now;
  io.elapsed = () => 0;
  io.pause = (milliseconds) => { now += milliseconds; return Promise.resolve(); };
  io.powershell = (script, env, timeout) => {
    if (script.includes("$bootIdentity")) return Promise.resolve({ bootIdentity: options.rebooted ? "new boot" : "same boot",
      tasks: Object.fromEntries([...go.expectedTasks, runner.NOTIFY_TASK].map((name) => [name, name === runner.NOTIFY_TASK ? "Disabled" : "Running"])) });
    if (script.includes("CairnRunnerJobList")) return Promise.resolve({ job: "present", first: [before.pid], second: [before.pid],
      processes: [{ pid: before.pid, executablePath: herdr, commandLine: `${herdr} server`, createdAt: before.createdAt }] });
    if (env.CAIRN_RUNNER_STOP_RUNNING === "1") restoreClock = JSON.parse(readFileSync(join(dirname(factsPath), "rollback-time.json"), "utf8")) as unknown;
    return baseShell(script, env, timeout);
  };
  io.runChild = (file, args, timeout, child) => file === herdr
    ? Promise.resolve({ code: 0, stdout: JSON.stringify({ result: { agents: options.busyHerdr ? [{ name: "busy", pane_id: "busy", agent_status: "working" }] : [], panes: [] } }), timedOut: false }) : baseChild(file, args, timeout, child);
  io.loopbackRead = () => Promise.resolve({ served, health: "ok", accessVerification: "on",
    held: !rollbackStarted && !existsSync(decisionFile(paths, digest)) });
  wire(steps, releaseDir, io);
  return { paths, digest, io, steps, events, children, savedTo, backup, pending, factsPath, snapshot, launcher, bin, before, herdr, rollbackClock: () => restoreClock, rollbackAdmissionBudget: () => restoreAdmissionBudget };
}

void test("an interrupted stop, save, switch or start continues the claimed update", async (context) => {
  for (const phase of ["stop-tasks", "store-backup", "published save", "install", "start-tasks"]) {
    const fixture = interruptedForward(context, phase === "published save" ? "store-backup" : phase, {
      published: phase === "published save", ...(phase === "start-tasks" ? { used: runner.FORWARD_RUN_MS - 180_000 } : {}),
    });
    const { paths, io, steps, events, children, savedTo, backup, pending: incomplete, factsPath } = fixture;
    if (phase === "store-backup") mkdirSync(incomplete);
    const shell = io.powershell;
    io.powershell = (script, env, timeout) => {
      if (env.CAIRN_RUNNER_DISABLE === "1" && !["install", "start-tasks"].includes(phase)) {
        assert.equal(existsSync(backup), false, "save is unpublished until disable is confirmed");
      }
      return shell(script, env, timeout);
    };
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0, `${phase}: ${receiptOf(paths).reason}`);
    assert.equal(receiptOf(paths).outcome, "DONE", phase);
    assert.equal(children.filter((args) => args.includes("--update-hold")).length, phase === "start-tasks" ? 0 : 1, phase);
    assert.equal(savedTo.length, phase === "stop-tasks" || phase === "store-backup" ? 1 : 0, phase);
    if (savedTo.length > 0) {
      assert.notEqual(savedTo[0], backup);
      assert.ok(savedTo[0]!.length <= backup.length);
    }
    if (phase === "published save") assert.equal(readFileSync(join(backup, "set.json"), "utf8"), '{"originalTasks":true}');
    assert.equal(existsSync(incomplete), false);
    assert.equal(events.includes("host-state restore"), false);
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(factsPath, "utf8")) as unknown, { forwardAttempts: 1 });
  }
});

void test("a forward replay with no full window or unsafe evidence goes back", async (context) => {
  for (const options of [{ used: runner.FORWARD_RUN_MS - 179_999 }, { attempts: 2 }, { guardedRefusal: true }, { rebooted: true }, { firstServe: true }]) {
    const { paths, io, steps, children, events, rollbackClock, rollbackAdmissionBudget, factsPath } = interruptedForward(context, options.used !== undefined || options.firstServe ? "start-tasks" : "install", options);
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 1);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
    assert.equal(children.filter((args) => args.includes("--update-hold")).length, options.guardedRefusal ? 1 : 0);
    assert.ok(events.includes("host-state restore"));
    const clock = rollbackClock();
    assert.partialDeepStrictEqual(clock, { attempts: 1 });
    assert.equal(rollbackAdmissionBudget(), 180_000);
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(factsPath, "utf8")) as unknown, { forwardAttempts: options.attempts ?? Number(options.guardedRefusal === true || options.rebooted === true) });
  }
});

function interruptedCheck(context: Parameters<typeof scratch>[0], check: Record<string, unknown>, used = 0, attempts = 0) {
  const fixture = interruptedForward(context, "start-tasks", { firstServe: true, attempts });
  const { paths, digest, io, factsPath, steps } = fixture;
  const facts = () => JSON.parse(readFileSync(factsPath, "utf8")) as { checkStartedAt: string; phaseUsedMs: Record<string, number>; forwardAttempts: number; reviewDataHost: boolean };
  const firstServe = facts().checkStartedAt;
  writeFileSync(factsPath, encode({ ...facts(), check, phaseUsedMs: { ...facts().phaseUsedMs, check: used } }));
  const read = io.loopbackRead;
  io.loopbackRead = async (...args) => {
    const served = await read(...args);
    const file = decisionFile(paths, digest);
    return { ...served, held: served.served === target && !(existsSync(file) && readFileSync(file, "utf8").includes('"word":"open"')) };
  };
  steps.deploy = () => assert.fail("recovery restarted the target");
  return { ...fixture, facts, firstServe };
}

function interruptedHerdrRollback(context: Parameters<typeof scratch>[0], boot: "same boot" | "new boot" | null | Error, savedBoot: string | null = "same boot") {
  const fixture = interruptedForward(context, "start-tasks", { herdrTrack: true });
  const { paths, digest, factsPath, io } = fixture;
  const facts = JSON.parse(readFileSync(factsPath, "utf8")) as Record<string, unknown>;
  writeFileSync(factsPath, encode({ ...facts, bootId: savedBoot, herdrAfter: resumeSnapshot(true) }));
  writeFileSync(decisionFile(paths, digest), encode({ word: "go back", reason: "The update broke off" }));
  const shell = io.powershell;
  let bootReads = 0;
  io.powershell = (script, env, timeout) => {
    if (!script.includes("$bootIdentity")) return shell(script, env, timeout);
    bootReads += 1;
    return boot instanceof Error ? Promise.reject(boot) : Promise.resolve({ bootIdentity: boot });
  };
  return { ...fixture, bootReads: () => bootReads };
}

void test("recovered Herdr rollback uses the current baseline after a reboot", async (context) => {
  const { paths, digest, io, before, events } = interruptedHerdrRollback(context, "new boot");
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "ROLLED-BACK", receipt.reason);
  assert.partialDeepStrictEqual(receipt.served, { served: rollback, health: "ok" });
  const baseline = { ...before, panes: [] };
  assert.deepEqual(receipt.herdrRollbackEntry, baseline);
  assert.deepEqual(receipt.herdrAfterRollback, baseline);
  assert.ok(events.includes("host-state restore"));
});

void test("recovered Herdr rollback refuses changed Herdr in the same boot", async (context) => {
  const { paths, digest, io, events, bootReads } = interruptedHerdrRollback(context, "same boot");
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "FAILED");
  assert.match(receipt.reason ?? "", /Herdr changed again before rollback/u);
  assert.equal(events.includes("host-state restore"), false);
  assert.ok(bootReads() > 0);
});

void test("recovered Herdr rollback explains an unverified Windows boot", async (context) => {
  for (const [boot, savedBoot, reason] of [
    [null, "same boot", /current Windows boot identity is unavailable/u],
    [new Error("boot read failed"), "same boot", /current Windows boot identity is unreadable: boot read failed/u],
    ["new boot", null, /saved Windows boot identity is unavailable/u],
  ] as const) {
    const { paths, digest, io, events } = interruptedHerdrRollback(context, boot, savedBoot);
    assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, "FAILED");
    assert.match(receipt.reason ?? "", reason);
    assert.equal(events.includes("host-state restore"), false);
  }
});

function savedRollbackBaseline(context: Parameters<typeof scratch>[0], boot: "same boot" | "new boot" | null | Error, filesRestored = false) {
  const fixture = interruptedHerdrRollback(context, boot);
  const { backup, io } = fixture;
  const path = join(backup, "rollback-start.json");
  const saved = { baseline: resumeSnapshot(true), baselineBootId: "same boot" };
  writeFileSync(path, encode(saved));
  if (filesRestored) {
    writeFileSync(join(backup, "restore-done.json"), encode({ step: "files", completedLines: ["Files restored"] }));
    io.loopbackRead = () => Promise.resolve({ served: rollback, health: "ok", accessVerification: "on" });
  }
  return { ...fixture, path, saved };
}

void test("the registered task limits include both rollback passes with Herdr startup time", () => {
  assert.equal(runner.ROLLBACK_RUN_MS, 2_080_000);
  assert.equal(runner.RUN_TASK_MINUTES, 136);
  assert.equal(runner.RESUME_TASK_MINUTES, 39);
});

void test("rollback refreshes a saved Herdr baseline after a reboot before restore", async (context) => {
  const { paths, digest, io, events, before, path } = savedRollbackBaseline(context, "new boot");
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "ROLLED-BACK", receipt.reason);
  assert.deepEqual(receipt.herdrRollbackEntry, { ...before, panes: [] });
  assert.ok(events.includes("host-state restore"));
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    baseline: { pid: before.pid, createdAt: before.createdAt, panes: [] }, baselineBootId: "new boot",
  });
});

void test("rollback refreshes a saved Herdr baseline after a reboot and completed restore", async (context) => {
  const { paths, digest, io, events, before } = savedRollbackBaseline(context, "new boot", true);
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "ROLLED-BACK", receipt.reason);
  assert.deepEqual(receipt.herdrRollbackEntry, { ...before, panes: [] });
  assert.deepEqual(receipt.herdrAfterRollback, receipt.herdrRollbackEntry);
  assert.match(receipt.herdrRollbackComparison ?? "", /after file restore.*pane survival was not verified/u);
  assert.equal(events.includes("host-state restore"), false);
});

void test("rollback refuses Herdr drift from a saved baseline in the same boot", async (context) => {
  const { paths, digest, io, events, path, saved } = savedRollbackBaseline(context, "same boot");
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  assert.equal(receiptOf(paths).outcome, "FAILED");
  assert.match(receiptOf(paths).reason ?? "", /Herdr identity or panes changed/u);
  assert.ok(events.includes("host-state restore"));
  assert.partialDeepStrictEqual(receiptOf(paths).served, { served: rollback, health: "ok" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), saved);
});

void test("rollback keeps the saved Herdr baseline when the boot is unreadable", async (context) => {
  for (const boot of [null, new Error("boot read failed")]) {
    const { paths, digest, io, events, path, saved } = savedRollbackBaseline(context, boot);
    assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
    assert.equal(receiptOf(paths).outcome, "FAILED");
    assert.match(receiptOf(paths).herdrRollbackBootProblem ?? "", /current Windows boot identity is (unavailable|unreadable)/u);
    assert.ok(events.includes("host-state restore"));
    assert.partialDeepStrictEqual(receiptOf(paths).served, { served: rollback, health: "ok" });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), saved);
  }
});

async function restoredRollbackWithFault(context: Parameters<typeof scratch>[0], fault: "drift" | "Herdr read" | "boot read" | "startup record") {
  const boot = fault === "boot read" ? new Error("boot read failed") : "same boot";
  const { paths, digest, io, events, path, factsPath, before, saved } = savedRollbackBaseline(context, boot, true);
  const facts = JSON.parse(readFileSync(factsPath, "utf8")) as Record<string, unknown>;
  writeFileSync(factsPath, encode({ ...facts, held: true }));
  if (fault === "startup record") writeFileSync(path, "{} invalid");
  if (fault === "boot read") writeFileSync(path, encode({ ...saved, baseline: { ...before, panes: [] } }));
  const shell = io.powershell;
  io.powershell = (script, env, timeout) => {
    if (fault === "Herdr read" && script.includes("CairnRunnerJobList")) return Promise.reject(new Error("Herdr job read failed"));
    return shell(script, env, timeout);
  };
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.ok(events.some((event) => event.startsWith("start ")));
  assert.partialDeepStrictEqual(receipt.served, { served: rollback, health: "ok" });
  assert.equal(receipt.outcome, "FAILED");
  const reasons = { drift: /Herdr identity or panes changed/u, "Herdr read": /Herdr job read failed/u,
    "boot read": /boot read failed/u, "startup record": /Rollback startup record/u };
  assert.match(receipt.reason ?? "", reasons[fault]);
}

void test("restored rollback starts the old release before reporting Herdr drift", (context) => restoredRollbackWithFault(context, "drift"));
void test("restored rollback starts the old release before reporting an unreadable Herdr", (context) => restoredRollbackWithFault(context, "Herdr read"));
void test("restored rollback starts the old release before reporting an unreadable boot", (context) => restoredRollbackWithFault(context, "boot read"));
void test("restored rollback starts the old release before reporting a damaged baseline record", (context) => restoredRollbackWithFault(context, "startup record"));

void test("restored rollback starts the old release when the restored Herdr task will not stop", async (context) => {
  const { paths, digest, io, events, backup } = savedRollbackBaseline(context, "same boot", true);
  writeFileSync(join(backup, "restore-done.json"), encode({ step: "files", completedLines: [HERDR_WENT_BACK] }));
  const shell = io.powershell;
  io.powershell = (script, env, timeout) => env.CAIRN_RUNNER_STOP === "cairn.herdr"
    ? Promise.reject(new Error("Herdr stop failed")) : shell(script, env, timeout);
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.ok(events.some((event) => event.startsWith("start ")));
  assert.partialDeepStrictEqual(receipt.served, { served: rollback, health: "ok" });
  assert.equal(receipt.outcome, "FAILED");
  assert.match(receipt.reason ?? "", /Herdr stop failed/u);
});

async function savedBaselineDoesNotBlockRestore(context: Parameters<typeof scratch>[0], fault: "pane" | "read" | "reboot") {
  const { paths, digest, io, events, before, path, saved, factsPath, herdr } = savedRollbackBaseline(context, fault === "reboot" ? "new boot" : "same boot");
  const facts = JSON.parse(readFileSync(factsPath, "utf8")) as Record<string, unknown>;
  writeFileSync(factsPath, encode({ ...facts, held: true }));
  writeFileSync(path, encode({ ...saved, baseline: fault === "pane" ? { ...before, panes: saved.baseline.panes } : { ...before, panes: [] } }));
  const shell = io.powershell, child = io.runChild, pause = io.pause;
  let elapsed = 0;
  io.elapsed = () => elapsed;
  io.pause = (milliseconds) => { elapsed += milliseconds; return pause(milliseconds); };
  io.powershell = (script, env, timeout) => script.includes("CairnRunnerJobList") &&
    (fault === "reboot" || (fault === "read" && !events.includes("host-state restore")))
    ? Promise.reject(new Error("Herdr job read failed")) : shell(script, env, timeout);
  io.runChild = (file, args, timeout, options) => {
    if (fault === "pane" && file === herdr && args[0] === "pane" && events.includes("host-state restore")) {
      const panes = saved.baseline.panes.map(({ pane, terminalId }) => ({ pane_id: pane, terminal_id: terminalId }));
      return Promise.resolve({ code: 0, timedOut: false, stdout: JSON.stringify({ result: { panes } }) });
    }
    return child(file, args, timeout, options);
  };
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.ok(events.includes("host-state restore"), receipt.reason);
  assert.ok(events.some((event) => event.startsWith("start ")));
  assert.partialDeepStrictEqual(receipt.served, { served: rollback, health: "ok" });
  assert.equal(receipt.outcome, "FAILED");
  const reason = fault === "pane" ? /Herdr identity or panes changed/u : fault === "read" ? /Herdr job read failed/u
    : /Herdr did not become readable after Windows restarted.*Herdr job read failed/u;
  assert.match(receipt.reason ?? "", reason);
}

void test("a saved baseline lets rollback restore and start despite same-boot pane drift", (context) =>
  savedBaselineDoesNotBlockRestore(context, "pane"));
void test("a saved baseline lets rollback restore and start despite a same-boot read failure", (context) =>
  savedBaselineDoesNotBlockRestore(context, "read"));
void test("a saved baseline lets rollback restore and start when Herdr stays unreadable after reboot", (context) =>
  savedBaselineDoesNotBlockRestore(context, "reboot"));

void test("rollback binds the first saved baseline to the known boot if a fresh read fails", async (context) => {
  const { paths, digest, io, backup, before, factsPath } = interruptedHerdrRollback(context, new Error("boot read failed"));
  const facts = JSON.parse(readFileSync(factsPath, "utf8")) as Record<string, unknown>;
  writeFileSync(factsPath, encode({ ...facts, herdrAfter: before }));
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
  assert.partialDeepStrictEqual(JSON.parse(readFileSync(join(backup, "rollback-start.json"), "utf8")) as unknown, {
    baselineBootId: "same boot", baseline: { pid: before.pid, createdAt: before.createdAt, panes: [] },
  });
});

void test("rollback reports unverified pane survival when the restore plan already says files", async (context) => {
  const { paths, digest, io, backup, events } = savedRollbackBaseline(context, "new boot");
  writeFileSync(join(backup, runner.RESTORE_PLAN_FILE), encode({ step: "files" }));
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "ROLLED-BACK", receipt.reason);
  assert.match(receipt.herdrRollbackComparison ?? "", /after file restore.*pane survival was not verified/u);
  assert.equal(events.filter((event) => event === "host-state restore").length, 1);
});

void test("rollback reports a failed saved Herdr baseline read", async (context) => {
  const { paths, digest, io } = savedRollbackBaseline(context, "same boot");
  const shell = io.powershell;
  io.powershell = (script, env, timeout) => script.includes("CairnRunnerJobList")
    ? Promise.reject(new Error("Herdr job read failed")) : shell(script, env, timeout);
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  assert.match(receiptOf(paths).reason ?? "", /Herdr job read failed/u);
});

function recoveringWhileHerdrStarts(context: Parameters<typeof scratch>[0], boot: "same boot" | "new boot", starts: boolean) {
  const fixture = interruptedHerdrRollback(context, boot);
  const { io } = fixture, shell = io.powershell, pause = io.pause;
  let waited = 0;
  io.elapsed = () => waited;
  io.pause = (milliseconds) => {
    waited += milliseconds;
    return pause(milliseconds);
  };
  io.powershell = (script, env, timeout) => script.includes("CairnRunnerJobList") && (!starts || waited === 0)
    ? Promise.reject(new Error("Herdr job is not ready")) : shell(script, env, timeout);
  return { ...fixture, waited: () => waited };
}

void test("recovered rollback waits for Herdr to start after a verified reboot", async (context) => {
  const { paths, digest, io, waited } = recoveringWhileHerdrStarts(context, "new boot", true);
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "ROLLED-BACK", receipt.reason);
  assert.partialDeepStrictEqual(receipt.served, { served: rollback, health: "ok" });
  assert.ok(waited() > 0);
});

void test("recovered rollback ends with a reason if Herdr never starts after a reboot", async (context) => {
  const { paths, digest, io, events, waited, steps } = recoveringWhileHerdrStarts(context, "new boot", false);
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "FAILED");
  assert.match(receipt.reason ?? "", /Herdr did not become readable after Windows restarted.*Herdr job is not ready/u);
  assert.ok(waited() > 0 && waited() <= 2 * runner.HERDR_RESUME_CHECK_MS);
  assert.equal(await runner.scheduledUpdate(paths, true, io, steps), 0);
  assert.equal(events.includes("host-state restore"), false);
});

void test("recovered rollback refuses unreadable Herdr in the same boot without waiting", async (context) => {
  const { paths, digest, io, events, waited, bootReads } = recoveringWhileHerdrStarts(context, "same boot", true);
  assert.equal(await runner.recoverUpdate(paths, digest, io), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "FAILED");
  assert.match(receipt.reason ?? "", /Herdr rollback baseline: .*Herdr job is not ready/u);
  assert.equal(waited(), 0);
  assert.equal(events.includes("host-state restore"), false);
  assert.ok(bootReads() > 0);
});

void test("a check resumes from the saved first serve and the first unfinished step", async (context) => {
  for (const [kind, used] of [["startup", 1_000], ["review", 1_000], ["canary", runner.CHECK_RUN_MS - runner.CANARY_CEILING_MS - runner.HERDR_DRIFT_CHECK_MS],
    ["herdr", 1_000], ["complete", 1_000]] as const) {
    const { paths, io, steps, facts, firstServe } = interruptedCheck(context, { kind, warning: null }, used);
    let canaries = 0;
    const finish = io.powershell;
    io.powershell = (script, env, timeout) => {
      if (script.includes("$bootIdentity")) assert.equal(facts().checkStartedAt, firstServe);
      return finish(script, env, timeout);
    };
    steps.canary = () => { canaries += 1; return Promise.resolve(); };
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0, kind);
    assert.equal(receiptOf(paths).outcome, "DONE", kind);
    assert.equal(facts().checkStartedAt, firstServe);
    assert.equal(facts().phaseUsedMs.check, used);
    assert.equal(facts().forwardAttempts, 1);
    assert.equal(canaries, ["startup", "review", "canary"].includes(kind) ? 1 : 0);
  }
});

void test("an expired check, changed boot or third repeat keeps the full rollback budget", async (context) => {
  for (const scenario of ["expired", "short", "changed boot", "unreadable boot", "third repeat", "restore already started"]) {
    const used = scenario === "expired" ? runner.CHECK_RUN_MS : scenario === "short"
      ? runner.CHECK_RUN_MS - runner.CANARY_CEILING_MS - runner.HERDR_DRIFT_CHECK_MS + 1 : 0;
    const { paths, digest, io, steps, backup, facts, rollbackAdmissionBudget } = interruptedCheck(context,
      { kind: scenario === "expired" ? "complete" : "canary", warning: null }, used, scenario === "third repeat" ? 2 : 0);
    if (scenario === "restore already started") writeFileSync(join(backup, runner.RESTORE_PLAN_FILE), "{}");
    const shell = io.powershell;
    io.powershell = (script, env, timeout) => {
      if (script.includes("update=")) assert.match(readFileSync(decisionFile(paths, digest), "utf8"), /"word":"go back"/u);
      if (script.includes("$bootIdentity") && scenario.endsWith("boot")) {
        return shell(script, env, timeout).then((result) => ({ ...result, bootIdentity: scenario === "changed boot" ? "different boot" : null }));
      }
      return shell(script, env, timeout);
    };
    let launches = 0;
    steps.canary = () => { launches += 1; return Promise.resolve(); };
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 1, scenario);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK", scenario);
    assert.equal(launches, 0, scenario);
    assert.equal(rollbackAdmissionBudget(), 180_000);
    assert.equal(facts().forwardAttempts, scenario === "third repeat" ? 2 : Number(scenario.endsWith("boot")));
  }
});

void test("a healthy slow Herdr drift read fits the drift budget", async (context) => {
  const { paths, io, steps, herdr } = interruptedCheck(context, { kind: "herdr" });
  const shell = io.powershell, child = io.runChild;
  let elapsed = 0, driftReads = 0;
  io.elapsed = () => elapsed;
  io.powershell = (script, env, timeout) => {
    if (script.includes("CairnRunnerJobList") && driftReads++ === 0) elapsed += 20_000;
    return shell(script, env, timeout);
  };
  io.runChild = (file, args, timeout, options) => {
    if (file === herdr) {
      if (timeout < 15_000) return Promise.resolve({ code: null, stdout: "", timedOut: true });
      elapsed += 15_000;
    }
    return child(file, args, timeout, options);
  };
  assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0);
  assert.equal(receiptOf(paths).outcome, "DONE");
  assert.equal(elapsed, 35_000);
});

async function checkSavedCanaryFailure(context: Parameters<typeof scratch>[0], external: boolean): Promise<void> {
  const reason = "Saved canary failure";
  const { paths, digest, io, steps, facts } = interruptedCheck(context, { kind: "canary failed", external, reason });
  writeFileSync(join(runner.runDir(paths, digest), "child.json"),
    encode({ name: "Global\\cairn-update-" + "b".repeat(32), deadline: io.now(), failure: true, code: 1, timedOut: false }));
  let launches = 0;
  steps.canary = () => { launches += 1; return Promise.resolve(); };
  assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 1);
  const result = receiptOf(paths);
  assert.equal(result.outcome, external ? "EXTERNAL-OUTAGE" : "ROLLED-BACK");
  assert.match(result.reason ?? "", /Saved canary failure/u);
  assert.equal(launches, 0);
  assert.equal(facts().forwardAttempts, 1);
}

void test("a saved external canary failure settles as an outage after checking Herdr", (context) => checkSavedCanaryFailure(context, true));
void test("a saved internal canary failure rolls back after its child is gone", (context) => checkSavedCanaryFailure(context, false));

void test("recovery repeats the review read and goes back if the review reply or Herdr is unreadable", async (context) => {
  for (const failed of ["none", "review", "herdr"]) {
    const { paths, io, steps, bin, facts, factsPath, herdr } = interruptedCheck(context, { kind: "review" });
    writeFileSync(factsPath, encode({ ...facts(), reviewDataHost: true }));
    const marker = join(paths.root, "review-read");
    const reply = JSON.stringify({ content: [{ type: "text", text: failed === "review" ? "unreadable" : "[]" }] });
    writeFileSync(bin, `process.stdin.resume(); process.stdin.on("end", () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "read"); console.log(${JSON.stringify(reply)}); });`);
    const child = io.runChild;
    io.runChild = (file, args, ...rest) => file === herdr && failed === "herdr"
      ? Promise.reject(new Error("Herdr listing unreadable")) : child(file, args, ...rest);
    let launches = 0;
    steps.canary = () => { assert.equal(readFileSync(marker, "utf8"), "read"); launches += 1; return Promise.resolve(); };
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), failed === "none" ? 0 : 1, failed);
    assert.equal(receiptOf(paths).outcome, failed === "none" ? "DONE" : "ROLLED-BACK", failed);
    assert.equal(launches, failed === "review" ? 0 : 1, failed);
    assert.equal(existsSync(marker), true);
  }
});

void test("an interrupted canary dispatch goes back and reports pane evidence", async (context) => {
  for (const evidence of ["reply", "listing", "unidentified", "listing failed"]) {
    const requestId = "saved-request", paneId = "w01:p2";
    const { paths, digest, io, steps, herdr } = interruptedCheck(context, {
      kind: "dispatched", requestId, ...(evidence === "reply" ? { paneId } : {}),
    });
    const child = io.runChild;
    io.runChild = (file, args, ...rest) => {
      if (file !== herdr) return child(file, args, ...rest);
      assert.equal(args[1], "list");
      if (evidence === "reply" || evidence === "listing failed") return Promise.reject(new Error("pane list unavailable"));
      return Promise.resolve({ code: 0, timedOut: false, stdout: JSON.stringify({ result: {
        panes: [{ pane_id: paneId, terminal_id: "terminal" }],
        agents: evidence === "listing" ? [{ name: "cairn-lane-canary", pane_id: paneId }] : [],
      } }) });
    };
    steps.canary = () => assert.fail("a second canary started");
    if (evidence === "reply") {
      recordTimedOutChild(paths, digest, io.now());
      const shell = io.powershell;
      io.powershell = (script, env, timeout) => env.CAIRN_DEPLOY_JOB === undefined ? shell(script, env, timeout)
        : Promise.reject(new Error("canary job unreadable"));
      await assert.rejects(runner.scheduledUpdate(paths, false, io, steps), /canary job unreadable/u);
      assert.equal(existsSync(runner.runResultPath(paths, digest)), false);
      io.powershell = shell;
    }
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 1);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, "ROLLED-BACK");
    assert.partialDeepStrictEqual(receipt, { interruptedCanary: evidence === "reply" || evidence === "listing"
      ? { kind: "pane", requestId, paneId, ownership: "not verified" } : { kind: evidence, requestId } });
  }
});

void test("the canary saves dispatch and reply before reads and saves only confirmed cleanup", async (context) => {
  for (const scenario of ["confirmed", "listing failed", "close unconfirmed"]) {
    const cleanupFails = scenario !== "confirmed";
    const { paths, io, steps, factsPath, bin } = interruptedCheck(context, { kind: "canary" });
    const check = () => (JSON.parse(readFileSync(factsPath, "utf8")) as { check: Record<string, unknown> }).check;
    const configPath = join(paths.root, "canary-config.json");
    writeFileSync(configPath, encode({ connector: { paths: { spawnRoot: paths.root } } }));
    steps.canary = (run, checked) => runner.runDeployCanary(run, { ...checked, configPath, readHerdr: () => {
      assert.partialDeepStrictEqual(check(), { kind: "dispatched", paneId: "w01:p2" });
      return scenario === "listing failed" ? Promise.reject(new Error("pane listing unreadable")) : Promise.resolve(herdrSnapshot({ agents: [], panes: [] }));
    } }, bin, dirname(bin), { now: io.now, pause: io.pause, child: (_file, args) => {
      const requestId = args[args.indexOf("--request-id") + 1];
      assert.deepEqual(check(), { kind: "dispatched", requestId });
      const closed = scenario !== "close unconfirmed";
      return Promise.resolve({ code: closed ? 0 : 1, timedOut: false, stdout: JSON.stringify({
        relay: 1, outcome: "start-only", ok: closed, closed, stage: "complete", code: closed ? undefined : "close unconfirmed",
        dispatch: "request=spawn", paneId: "w01:p2",
        occurrenceId: "canary", nodeId: run.go.nodeId, name: "cairn-lane-canary", kind: "claude", requestId,
        workingDirectory: win32.join(paths.root, ".cairn-lane-canary"),
      }) });
    } }).then(() => { assert.deepEqual(check(), { kind: "herdr" }); });
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), cleanupFails ? 1 : 0);
    assert.equal(receiptOf(paths).outcome, cleanupFails ? "ROLLED-BACK" : "DONE");
    assert.equal(check().kind, cleanupFails ? "dispatched" : "complete");
  }
});

void test("a break after confirmed canary cleanup repeats the Herdr check without another canary", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { paths, digest, io, steps, factsPath, herdr } = interruptedCheck(context, { kind: "canary" });
  const reached = Promise.withResolvers<unknown>();
  let launches = 0;
  steps.canary = () => { launches += 1; return Promise.resolve(); };
  const child = io.runChild;
  io.runChild = (file, args, ...rest) => {
    if (file !== herdr) return child(file, args, ...rest);
    reached.resolve((JSON.parse(readFileSync(factsPath, "utf8")) as { check: unknown }).check);
    return new Promise<never>(() => undefined);
  };
  void runner.recoverUpdate(paths, digest, io, undefined, (replay) =>
    runGo(paths, steps, io, { locked: true, io, replay })).then(
    (exit) => reached.reject(new Error(`The check ended before the Herdr read (${String(exit)})`)), reached.reject);
  assert.deepEqual(await reached.promise, { kind: "herdr" });
  io.runChild = child;
  assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0);
  assert.equal(receiptOf(paths).outcome, "DONE");
  assert.equal(launches, 1);
});

void test("a retryable canary exit can replay after its cleanup was confirmed", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { paths, digest, io, steps, bin } = interruptedCheck(context, { kind: "canary" });
  const configPath = join(paths.root, "canary-config.json"), reached = Promise.withResolvers<void>();
  writeFileSync(configPath, encode({ connector: { paths: { spawnRoot: paths.root } } }));
  steps.canary = (run, checked) => runner.runDeployCanary(run, {
    ...checked, configPath, readHerdr: () => Promise.resolve(herdrSnapshot({ agents: [], panes: [] })),
  }, bin, dirname(bin), {
    now: io.now, pause: () => { reached.resolve(); return new Promise<never>(() => undefined); },
    child: (file, args, timeout, options) => {
      const requestId = args[args.indexOf("--request-id") + 1];
      const launchUpdateChild = () => Promise.resolve({ code: 1, timedOut: false, stdout: JSON.stringify({
        relay: 1, outcome: "start-only", ok: false, closed: true, stage: "relay", code: "machine-not-connected",
        dispatch: "not dispatched", name: "cairn-lane-canary", kind: "claude", requestId,
      }) });
      return runner.runUpdateChild(run, { ...io, launchUpdateChild }, file, args, timeout, options ?? {});
    },
  });
  void runner.recoverUpdate(paths, digest, io, undefined, (replay) =>
    runGo(paths, steps, io, { locked: true, io, replay })).then(
    (exit) => reached.reject(new Error(`The update ended before retry (${String(exit)})`)), reached.reject);
  await reached.promise;
  steps.canary = () => Promise.resolve();
  assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0);
  assert.equal(receiptOf(paths).outcome, "DONE");
});

void test("an interrupted old-task restart never reenters forward recovery", async (context) => {
  const { paths, digest, io, steps, children } = interruptedForward(context, "stop-tasks");
  const shell = io.powershell;
  let cut = true;
  io.powershell = (script, env, timeout) => {
    if (cut && env.CAIRN_RUNNER_START !== undefined) {
      cut = false;
      assert.partialDeepStrictEqual(JSON.parse(readFileSync(decisionFile(paths, digest), "utf8")) as unknown, { word: "go back", restartOld: true });
      return Promise.reject(new Error("restart cut off"));
    }
    return shell(script, env, timeout);
  };
  await runner.recoverUpdate(paths, digest, io);
  rmSync(runner.runResultPath(paths, digest));
  rmSync(join(paths.receipts.run, `${digest}.json`));
  // Stand in for a process lost before it could write the result.
  writeJournal(paths, digest, "stop-tasks");
  assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 2);
  assert.equal(receiptOf(paths).outcome, "REFUSED");
  assert.equal(children.some((args) => args.includes("--update-hold")), false);
});

void test("forward replay rejects changed snapshots, busy Herdr and partial step budgets", async (context) => {
  for (const [scenario, phase, window, busyHerdr] of [
    ["snapshot", "install", runner.FORWARD_RUN_MS, false], ["busy", "install", runner.FORWARD_RUN_MS, true],
    ["stop budget", "stop-tasks", 419_999, false], ["install budget", "install", 669_999, false],
    ["Herdr stop", "stop-tasks", 439_999, true], ["Herdr save", "store-backup", 439_999, true], ["Herdr install", "install", 689_999, true],
  ] as const) {
    const { paths, io, steps, children, snapshot, factsPath } = interruptedForward(context, phase, { used: runner.FORWARD_RUN_MS - window, busyHerdr });
    if (scenario === "snapshot") writeFileSync(snapshot, "different original state");
    if (busyHerdr) steps.rollBack = () => Promise.resolve();
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), phase === "install" ? 1 : 2, scenario);
    assert.equal(children.some((args) => args.includes("--update-hold") || args[2] === "save"), false, scenario);
    if (scenario.startsWith("Herdr")) assert.partialDeepStrictEqual(JSON.parse(readFileSync(factsPath, "utf8")) as unknown, { forwardAttempts: 0 });
  }
});

void test("a save interrupted before disable is copied again after sign-in", async (context) => {
  const { paths, io, steps, pending, backup, savedTo } = interruptedForward(context, "store-backup");
  mkdirSync(pending);
  writeFileSync(join(pending, "set.json"), '{"stale":true}');
  const child = io.runChild, shell = io.powershell;
  io.runChild = async (...args) => {
    const previous = savedTo.length;
    const result = await child(...args);
    if (savedTo.length > previous) writeFileSync(join(savedTo.at(-1)!, "set.json"), '{"afterSignIn":true}');
    return result;
  };
  io.powershell = (script, env, timeout) => {
    if (env.CAIRN_RUNNER_DISABLE === "1") assert.equal(existsSync(join(pending, "update-save")), false);
    return shell(script, env, timeout);
  };
  assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0);
  assert.equal(savedTo.length, 1);
  assert.equal(readFileSync(join(backup, "set.json"), "utf8"), '{"afterSignIn":true}');
});

void test("a failed replay saves go back before deferring to its child", async (context) => {
  for (const scenario of ["live", "unverified", "lost journal", "first stop"]) {
    const { paths, io, steps, digest, children, bin } = interruptedForward(context, "stop-tasks");
    const shell = io.powershell;
    const journal = runner.runJournalPath(paths, digest), savedJournal = readFileSync(journal);
    let failed = false, live = true;
    io.powershell = (script, env, timeout) => {
      if (!failed && env.CAIRN_RUNNER_STOP !== undefined) {
        failed = true;
        if (scenario === "lost journal") rmSync(journal);
        writeFileSync(join(runner.runDir(paths, digest), "child.json"), encode({ name: "Global\\cairn-update-" + "a".repeat(32), deadline: io.now() + 60_000 }));
        return Promise.reject(new Error("stop failed"));
      }
      if (env.CAIRN_DEPLOY_JOB !== undefined) {
        assert.equal(existsSync(decisionFile(paths, digest)), true);
        if (scenario === "unverified" && live) return Promise.reject(new Error("job unavailable"));
        return Promise.resolve({ active: Number(live) });
      }
      return shell(script, env, timeout);
    };
    if (scenario === "first stop") {
      const run = { go: parseGo(goBytesOf(paths), Date.now()), paths, digest, receipt: {}, step: () => undefined, left: (ceiling: number) => ceiling, recoverable: true };
      await assert.rejects(steps.saveStores(run, await steps.preflight(run), bin, dirname(bin)), /stop failed/u);
    } else {
      const replay = runner.scheduledUpdate(paths, false, io, steps);
      if (scenario === "lost journal") { await assert.rejects(replay, /journal cannot be verified/u); writeFileSync(journal, savedJournal); }
      else if (scenario === "unverified") await assert.rejects(replay, /job unavailable/u);
      else assert.equal(await replay, 0);
    }
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(decisionFile(paths, digest), "utf8")) as unknown, { word: "go back", restartOld: true });
    live = false;
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 2);
    assert.equal(children.some((args) => args[2] === "save" || args.includes("--update-hold")), false);
  }
});

void test("a Herdr replay from stop or save checks agents before installing", async (context) => {
  for (const phase of ["stop-tasks", "store-backup"]) {
    const { paths, io, steps, children } = interruptedForward(context, phase, { busyHerdr: true });
    steps.rollBack = () => Promise.resolve();
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 1);
    assert.match(receiptOf(paths).reason ?? "", /agent busy on busy is not allowed/u);
    assert.equal(children.some((args) => args.includes("--update-hold")), false);
  }
});

void test("a completed update or way back removes current and older pending saves", async (context) => {
  for (const guardedRefusal of [false, true]) {
    const { paths, io, steps, pending } = interruptedForward(context, "install", { guardedRefusal });
    const older = join(paths.owned, `save-${"a".repeat(64)}`), unrelated = join(paths.owned, "save-local");
    for (const folder of [pending, older, unrelated]) mkdirSync(folder);
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), guardedRefusal ? 1 : 0);
    assert.deepEqual([pending, older, unrelated].map(existsSync), [false, false, true]);
  }
});

void test("a failed startup replay reads Herdr when install saved no after snapshot", async (context) => {
  const { paths, io, steps, digest, before } = interruptedForward(context, "start-tasks");
  const shell = io.powershell;
  io.powershell = (script, env, timeout) => {
    if (env.CAIRN_RUNNER_START !== undefined && !existsSync(decisionFile(paths, digest))) return Promise.reject(new Error("start failed"));
    return shell(script, env, timeout);
  };
  assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 1);
  assert.partialDeepStrictEqual(receiptOf(paths), { outcome: "ROLLED-BACK", herdrAfter: before });
});

const recordTimedOutChild = (paths: Paths, digest: string, now: number) =>
  writeFileSync(join(runner.runDir(paths, digest), "child.json"), encode({ name: "Global\\cairn-update-" + "a".repeat(32), deadline: now }));

void test("a failed startup cannot replay after a break at the child wait or Herdr read", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  for (const boundary of ["child wait", "Herdr read"]) {
    const { paths, digest, io, steps } = interruptedForward(context, "start-tasks");
    const reached = Promise.withResolvers<unknown>(), shell = io.powershell;
    let failed = false;
    io.powershell = (script, env, timeout) => {
      if (!failed && env.CAIRN_RUNNER_START !== undefined) {
        failed = true;
        if (boundary === "child wait") recordTimedOutChild(paths, digest, io.now());
        return Promise.reject(new Error("target startup failed"));
      }
      if (failed && (env.CAIRN_DEPLOY_JOB !== undefined || script.includes("CairnRunnerJobList"))) {
        const file = decisionFile(paths, digest);
        reached.resolve(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
        return new Promise<never>(() => undefined);
      }
      return shell(script, env, timeout);
    };
    void runner.recoverUpdate(paths, digest, io, undefined, (replay) =>
      runGo(paths, steps, io, { locked: true, io, replay })).catch(reached.reject);
    assert.partialDeepStrictEqual(await reached.promise, { word: "go back", reason: "target startup failed" });
    io.powershell = shell;
    const finish = await runner.recoverUpdate(paths, digest, io, undefined, () => assert.fail("startup replayed"));
    assert.equal(finish, 1);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
  }
});

void test("a pending installer refusal or external outage keeps its result after a break", async (context) => {
  for (const scenario of ["installer refusal", "external outage", "freed installer"]) {
    const refusal = scenario !== "external outage", failure = refusal ? "installer refusal" : scenario;
    const { paths, digest, io, steps, factsPath, bin } = interruptedForward(context, refusal ? "install" : "start-tasks", { guardedRefusal: refusal });
    const record = io.releasePaths!.recordPath, releaseDir = dirname(dirname(dirname(dirname(bin))));
    mkdirSync(dirname(record), { recursive: true });
    const config = encode({ connector: { paths: { spawnRoot: paths.root } } });
    writeFileSync(record, config);
    symlinkSync(paths.root, join(io.releasePaths!.releases, "current"), process.platform === "win32" ? "junction" : "dir");
    const facts = JSON.parse(readFileSync(factsPath, "utf8")) as { tasks?: string[]; go: { expectedTasks: string[] } };
    const fingerprintTasks = facts.go.expectedTasks, taskXml = "<Task></Task>";
    writeFileSync(factsPath, encode({ ...facts, configPath: record,
      hostBeforeInstall: { config: sha256(Buffer.from(config)), record: sha256(Buffer.from(config)), intended: null,
        current: sha256(Buffer.from(realpathSync.native(paths.root))), tasks: Object.fromEntries(fingerprintTasks.map((task) => [task, sha256(Buffer.from(taskXml))])) } }));
    const shell = io.powershell, child = io.runChild, loopback = io.loopbackRead;
    let interrupted = false;
    io.loopbackRead = async (...args) => refusal ? { served: rollback, health: "ok", accessVerification: "on" } : {
      ...await loopback(...args), held: !existsSync(decisionFile(paths, digest)) || !readFileSync(decisionFile(paths, digest), "utf8").includes('"word":"open"'),
    };
    const cut = () => { interrupted = true; recordTimedOutChild(paths, digest, io.now()); };
    io.runChild = (...args) => { if (refusal && args[1].includes("--update-hold")) cut(); return child(...args); };
    io.powershell = (script, env, timeout) => {
      if (env.CAIRN_DEPLOY_JOB !== undefined) return Promise.resolve({ active: Number(interrupted) });
      if (env.CAIRN_RUNNER_EXPORT !== undefined) return Promise.resolve({
        definitions: Object.fromEntries(fingerprintTasks.map((task) => [task, Buffer.from(taskXml).toString("base64")])),
      });
      return shell(script, env, timeout);
    };
    steps.canary = (run, checked) => runner.runDeployCanary(run, checked, bin, releaseDir, { now: io.now, pause: io.pause, child: (_file, args) => {
      cut();
      return Promise.resolve({ code: 1, timedOut: false, stdout: JSON.stringify({ relay: 1, outcome: "start-only", ok: false, closed: true,
        stage: "agent.start", code: "claude-signed-out", dispatch: "request=test", nodeId: run.go.nodeId,
        name: "cairn-lane-canary", kind: "claude", requestId: args[args.indexOf("--request-id") + 1] }) });
    } });
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0);
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(decisionFile(paths, digest), "utf8")) as unknown, { word: "pending failure", failure });
    interrupted = false;
    if (scenario === "freed installer") rmSync(releaseDir, { recursive: true });
    assert.equal(await runner.recoverUpdate(paths, digest, io, undefined, () => assert.fail("failed step replayed")), refusal ? 2 : 1);
    assert.equal(receiptOf(paths).outcome, refusal ? "REFUSED" : "EXTERNAL-OUTAGE");
    if (refusal) assert.match(receiptOf(paths).reason ?? "", /host state changed before install/u);
  }
});

void test("a guarded child saves its failed result before reading or killing its job", async (context) => {
  for (const timedOut of [false, true]) {
    const { paths, digest, io } = interruptedForward(context, "install");
    const file = join(runner.runDir(paths, digest), "child.json"), observed: unknown[] = [];
    io.launchUpdateChild = (_script, _env, _timeout, options) => timedOut
      ? options!.onTimeout!().then(() => assert.fail("job unexpectedly ended"))
      : Promise.resolve({ code: 1, timedOut: false, stdout: "" });
    const shell = io.powershell;
    io.powershell = (script, env, timeout) => {
      if (env.CAIRN_DEPLOY_JOB !== undefined && env.CAIRN_DEPLOY_OWNER === undefined) {
        observed.push(JSON.parse(readFileSync(file, "utf8")));
        if (timedOut) return Promise.reject(new Error("job unreadable"));
        return Promise.resolve({ active: 0 });
      }
      return shell(script, env, timeout);
    };
    const child = runner.runUpdateChild({ paths, digest }, io, "target", [], 1_000, {});
    if (timedOut) await assert.rejects(child, /job unreadable/u);
    else assert.equal((await child).code, 1);
    assert.ok(observed.length > 0);
    assert.partialDeepStrictEqual(observed[0], { failure: true, code: timedOut ? null : 1, timedOut });
    io.powershell = shell;
    delete io.launchUpdateChild;
    assert.equal(await runner.recoverUpdate(paths, digest, io, undefined, () => assert.fail("failed child replayed")), 1);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
  }
});

void test("a failed installer saves its refusal before reading Herdr", async (context) => {
  for (const guarded of [false, true]) {
    const { paths, digest, io, bin, snapshot, before } = interruptedForward(context, "install", { herdrTrack: true, guardedRefusal: true });
    const releaseDir = dirname(dirname(dirname(dirname(bin)))), go = parseGo(goBytesOf(paths), Date.now());
    const decisions: unknown[] = [], file = decisionFile(paths, digest);
    const seeDecision = () => decisions.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
    if (guarded) {
      io.launchUpdateChild = () => Promise.resolve({ code: HOST_STATE_CHANGED_EXIT_CODE, timedOut: false, stdout: "" });
      const shell = io.powershell;
      io.powershell = (script, env, timeout) => {
        if (env.CAIRN_DEPLOY_JOB !== undefined && env.CAIRN_DEPLOY_OWNER === undefined) seeDecision();
        return shell(script, env, timeout);
      };
    }
    const run = { go, paths, digest, receipt: {}, step: () => undefined, left: (ceiling: number) => ceiling, recoverable: true, hostStateFile: snapshot };
    await assert.rejects(deploy(run, { configPath: paths.root, managedHerdr: "herdr", archiveBytes: Buffer.alloc(0),
      readAgents: () => Promise.resolve([]), readHerdr: () => { seeDecision(); return Promise.resolve(before); },
    }, bin, releaseDir, io), /host state changed/u);
    assert.equal(decisions.length, guarded ? 2 : 1);
    for (const decision of decisions) assert.partialDeepStrictEqual(decision, { word: "pending failure", failure: "installer refusal", bothTracks: true });
  }
});

void test("a successful installer leaves no failure decision while its job is busy", async (context) => {
  for (const [code, unreadable] of [[0, false], [5, true]] as const) {
    const { paths, digest, io, steps } = interruptedForward(context, "install");
    let started = false;
    io.launchUpdateChild = () => {
      started = true;
      return Promise.resolve({ code, timedOut: false, stdout: "" });
    };
    const shell = io.powershell;
    io.powershell = (script, env, timeout) => started && env.CAIRN_DEPLOY_JOB !== undefined
      ? unreadable ? Promise.reject(new Error("job read failed")) : Promise.resolve({ active: 1 })
      : shell(script, env, timeout);
    const update = runner.scheduledUpdate(paths, false, io, steps);
    if (unreadable) await assert.rejects(update, /job read failed/u);
    else assert.equal(await update, 0);
    assert.equal(started, true);
    assert.equal(existsSync(decisionFile(paths, digest)), false);
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(join(runner.runDir(paths, digest), "child.json"), "utf8")) as unknown, { failure: false, code });
  }
});

void test("a busy child does not record a save or canary failure", async (context) => {
  for (const phase of ["save", "canary"]) {
    const { paths, digest, io, steps, bin } = interruptedForward(context, phase === "save" ? "stop-tasks" : "start-tasks");
    const configPath = join(paths.root, "config.json"), shell = io.powershell;
    writeFileSync(configPath, encode({ connector: { paths: { spawnRoot: paths.root } } }));
    let busy = false;
    const child = () => {
      busy = true;
      recordTimedOutChild(paths, digest, io.now());
      return runner.runUpdateChild({ paths, digest }, io, "never started", [], 1_000, {});
    };
    io.powershell = (script, env, timeout) => {
      if (busy && env.CAIRN_DEPLOY_JOB !== undefined) return Promise.resolve({ active: 1 });
      if (phase === "save" && env.CAIRN_RUNNER_STOP !== undefined) return child().then(() => assert.fail("started another child"));
      return shell(script, env, timeout);
    };
    steps.canary = (run, checked) => runner.runDeployCanary(run, { ...checked, configPath }, bin, dirname(bin),
      { child, now: io.now, pause: io.pause });
    assert.equal(await runner.scheduledUpdate(paths, false, io, steps), 0);
    assert.equal(busy, true);
    assert.equal(existsSync(decisionFile(paths, digest)), false);
  }
});

void test("the guarded child keeps its failure result when the classifier throws", async (context) => {
  const { paths, digest, io } = interruptedForward(context, "install");
  io.launchUpdateChild = () => Promise.resolve({ code: 1, timedOut: false, stdout: "" });
  const fail = () => { throw new Error("decision write failed"); };
  await assert.rejects(runner.runUpdateChild({ paths, digest }, io, "target", [], 1_000, { onUpdateResult: fail }), /decision write failed/u);
  assert.partialDeepStrictEqual(JSON.parse(readFileSync(join(runner.runDir(paths, digest), "child.json"), "utf8")) as unknown,
    { failure: true, code: 1, timedOut: false });
});

void test("a pending outage requires a verified held host and readable Herdr", async (context) => {
  for (const [fault, problem] of [
    ["boot", /another or unverified boot/u], ["version", /held target is unverified/u],
    ["hold", /held target is unverified/u], ["task", /target tasks are unverified/u], ["Herdr", /Herdr check is unreadable/u],
    ["changed boot", /another or unverified boot/u], ["notify", /target tasks are unverified/u], ["transient Herdr", undefined],
  ] as const) {
    const { paths, digest, io, factsPath } = interruptedForward(context, "start-tasks", { herdrTrack: fault.endsWith("Herdr") });
    const go = parseGo(goBytesOf(paths), Date.now()), shell = io.powershell, read = io.loopbackRead;
    writeFileSync(decisionFile(paths, digest), encode({ word: "pending failure", failure: "external outage", reason: "provider down" }));
    const facts = JSON.parse(readFileSync(factsPath, "utf8")) as Record<string, unknown>;
    writeFileSync(factsPath, encode({ ...facts, tasks: go.expectedTasks }));
    let checked = false, herdrReads = 0;
    io.powershell = async (script, env, timeout) => {
      const result = await shell(script, env, timeout);
      if (script.includes("$bootIdentity")) {
        if (fault === "boot") return { ...result, bootIdentity: null };
        if (fault === "changed boot") return { ...result, bootIdentity: "another boot" };
        if (fault === "task") return { ...result, tasks: {} };
        if (fault === "notify") return { ...result, tasks: { ...(result.tasks as Record<string, string>), [runner.NOTIFY_TASK]: "Running" } };
      }
      return result;
    };
    io.loopbackRead = async (...args) => {
      const served = await read(...args);
      if (checked) return served;
      checked = true;
      return { ...served, served: fault === "version" ? rollback : target, held: fault !== "hold" };
    };
    const child = io.runChild;
    io.runChild = (...args) => {
      if (fault.endsWith("Herdr") && checked && args[1][0] === "agent" && readFileSync(decisionFile(paths, digest), "utf8").includes('"word":"pending failure"')) {
        herdrReads += 1;
        if (fault === "Herdr" || herdrReads < 6) return Promise.reject(new Error("agent read failed"));
      }
      return child(...args);
    };
    assert.equal(await runner.recoverUpdate(paths, digest, io), 1, fault);
    const result = JSON.parse(readFileSync(runner.runResultPath(paths, digest), "utf8")) as { outageCheckProblem?: string; outcome: string };
    if (problem !== undefined) assert.match(result.outageCheckProblem ?? "", problem, fault);
    assert.equal(result.outcome, problem === undefined ? "EXTERNAL-OUTAGE" : "ROLLED-BACK", fault);
    if (fault.endsWith("Herdr")) assert.equal(herdrReads, 6);
  }
});

void test("a timed-out old task restart stays open until its child job is confirmed empty", async (context) => {
  for (const [phase, state] of [["stop-tasks", "live"], ["stop-tasks", "unreadable"], ["install", "unreadable"], ["install", "refused restore"]] as const) {
    const { paths, digest, io, bin } = interruptedForward(context, phase);
    const shell = io.powershell, journal = runner.runJournalPath(paths, digest);
    if (state === "refused restore") {
      const child = io.runChild;
      io.runChild = (...args) => Promise.resolve(refuseCandidateRestore(args[1][0] === "--disable-warning=ExperimentalWarning" ? args[1].slice(1) : args[1]))
        .then((refused) => refused ?? child(...args));
      symlinkSync(dirname(dirname(dirname(dirname(bin)))), join(io.releasePaths!.releases, "current"), process.platform === "win32" ? "junction" : "dir");
    }
    let starts = 0, cleared = false;
    io.powershell = (script, env, timeout) => {
      if (env.CAIRN_RUNNER_START !== undefined && ++starts === 1) {
        recordTimedOutChild(paths, digest, io.now());
        return Promise.reject(new Error("Could not stop the timed-out child"));
      }
      if (env.CAIRN_DEPLOY_JOB !== undefined) {
        if (!cleared && state === "unreadable") return Promise.reject(new Error("job unreadable"));
        return Promise.resolve({ active: cleared ? 0 : 1 });
      }
      return shell(script, env, timeout);
    };
    await assert.rejects(runner.recoverUpdate(paths, digest, io), /old task restart is still running|job unreadable/u);
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(journal, "utf8")) as unknown, { end: null });
    assert.equal(existsSync(runner.runResultPath(paths, digest)), false);
    cleared = true;
    assert.equal(await runner.recoverUpdate(paths, digest, io), phase === "install" ? 1 : 2);
    assert.equal(starts, 2);
    assert.equal(receiptOf(paths).outcome, state === "refused restore" ? "FAILED" : phase === "install" ? "ROLLED-BACK" : "REFUSED");
  }
});

void test("a first run writes the replay facts before the first task start", async (context) => {
  const { paths, digest, io, steps, snapshot, factsPath, launcher, bin, before, herdr } = interruptedForward(context, "stop-tasks");
  rmSync(runner.runDir(paths, digest), { recursive: true });
  rmSync(join(paths.claims, digest));
  const go = parseGo(goBytesOf(paths), Date.now());
  io.now = () => Date.parse(go.issuedAt);
  const keepRunning = ["cairn.connector"];
  steps.preflight = (run) => {
    run.updateFacts?.({ bootId: "same boot", managedHerdr: herdr, configPath: paths.root, herdrLauncher: launcher });
    return Promise.resolve({ managedHerdr: herdr, configPath: paths.root, archiveBytes: Buffer.alloc(0),
      readAgents: () => Promise.resolve([]), readHerdr: () => Promise.resolve(before),
      readReviewHistory: () => Promise.reject(new Error("test ends before check")) });
  };
  steps.unpack = (run) => {
    const releaseDir = dirname(dirname(dirname(dirname(bin))));
    run.updateFacts?.({ bin, releaseDir });
    return Promise.resolve({ bin, releaseDir, hostStateFile: snapshot, keepRunning });
  };
  const shell = io.powershell;
  let firstStart = false;
  io.powershell = (script, env, timeout) => {
    if (!firstStart && env.CAIRN_RUNNER_START !== undefined) {
      firstStart = true;
      const facts = JSON.parse(readFileSync(factsPath, "utf8")) as Record<string, unknown>;
      assert.partialDeepStrictEqual(facts, { keepRunning, hostStateHash: sha256(readFileSync(snapshot)), reviewDataHost: true, installed: { warning: null } });
      assert.ok(Object.hasOwn(facts, "hostBeforeInstall"));
      return Promise.reject(new Error("test ends at first start"));
    }
    return shell(script, env, timeout);
  };
  await runner.scheduledUpdate(paths, false, io, steps);
  assert.equal(firstStart, true);
  assert.match(receiptOf(paths).reason ?? "", /test ends at first start/u);
});

void test("host update checks that the new release keeps the original sign-in mode", async (context) => {
  for (const [before, after, expected] of [
    ["on", "on", "DONE"], ["local", "local", "DONE"], ["on", "local", "ROLLED-BACK"],
    ["local", "on", "ROLLED-BACK"], ["on", "off", "ROLLED-BACK"], ["local", "off", "ROLLED-BACK"], ["off", "off", "REFUSED"],
  ] as const) {
    const { paths, steps, releaseDir } = harness(context, { ...trackGo("cairn"), accessVerification: before });
    const digest = goDigestOf(paths);
    const fake = fakeIo({ code: 0 }, { accessVerification: (served) => served === target ? after : before });
    wire(steps, releaseDir, fake.io);
    await runGo(paths, steps);
    assert.equal(receiptOf(paths).outcome, expected, `${before} to ${after}`);
    if (before !== "off") {
      assert.partialDeepStrictEqual(JSON.parse(readFileSync(runner.runFactsPath(paths, digest), "utf8")) as unknown, { go: { accessVerification: before } });
    }
  }
});

void test("interrupted update checks the old release against the saved sign-in mode", async (context) => {
  for (const [observed, expected] of [["local", "REFUSED"], ["on", "FAILED"]] as const) {
    const go = { ...trackGo("cairn"), accessVerification: "local" };
    const { paths } = harness(context, go), digest = goDigestOf(paths);
    writeJournal(paths, digest, "store-backup");
    writeFileSync(runner.runFactsPath(paths, digest), JSON.stringify({ digest, go }));
    writeFileSync(join(paths.owned, `${digest}.stopped.json`), JSON.stringify({ digest, target, rollback, tasks: ["cairn.sidecar"] }));
    rmSync(paths.go);
    const { io } = fakeIo({ code: 0 }, { accessVerification: () => observed });
    await runner.recoverUpdate(paths, digest, io);
    assert.equal(receiptOf(paths).outcome, expected, observed);
  }
});

const stepsIn = (folder: string): string[] => readdirSync(folder).filter((name) => name.endsWith(".steps.jsonl"))
  .flatMap((name) => readFileSync(join(folder, name), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { step: string }).step));
type Receipt = { hostBeforeInstall?: unknown; hostAfterRefusal?: unknown; outcome: string; reason?: string; track?: string; storeBackup?: { path: string };
  installRefusal?: unknown; refusedRelease?: { removed: boolean; reason?: string };
  herdrBefore?: unknown; herdrAfter?: unknown; herdrChanges?: string[]; herdrResumeIssues?: unknown; herdrResumeProblems?: unknown;
  herdrRollbackEntry?: unknown; herdrAfterRollback?: unknown; herdrRollbackComparison?: string; herdrRollbackBootProblem?: string; restored?: string[]; tasks?: Record<string, string>; served?: unknown; olderSetsLeft?: string[]; earlier?: { outcome: string }; watchdogHerdr?: string; rollbackRestart?: { healthy: boolean; problem?: string }; geminiPageOff?: unknown; reviewCutOff?: string; manualRecovery?: string };
const receiptOf = (paths: Paths): Receipt => receiptsIn(paths.receipts.run)[0] as Receipt;
const coded = "herdr-change-needs-herdr-track (definition-changed): cairn: Herdr would restart (definition changed), which ends its panes. Rerun the same command with --restart-herdr.";

function resumeSnapshot(restarted: boolean) {
  const fixture = goFields().allow[0]!;
  const terminalId = restarted ? "terminal-new" : "terminal-before";
  return {
    pid: restarted ? 5678 : 1234, createdAt: restarted ? "2026-12-12T09:05:00Z" : "2026-12-12T09:00:00Z",
    agents: [{ name: fixture.name, pane: fixture.pane, sessionId: fixture.session_id, status: restarted ? "working" : "idle", terminalId }],
    panes: [{ pane: fixture.pane, terminalId }, { pane: "w01:p2", terminalId: restarted ? "shell-new" : "shell-before" }],
  };
}

function queueHerdrReads(steps: Steps, ...snapshots: (HerdrSnapshot | Error)[]): void {
  const preflight = steps.preflight;
  steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => {
    const next = snapshots.shift();
    assert.ok(next, "Unexpected Herdr snapshot read");
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  } });
}

void test("exit 5 records coded resume issues and checks the healthy target without calling rollback", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
  const issue = { status: "defaulted", paneId: "w01:p1", name: "darkroom", reason: "permission-defaulted" } as const;
  const result = installCommandResult({ status: "written", role: "host", configPath: join(paths.root, "config.json"), nodeId: "host-a", herdrResume: [issue] });
  const fake = fakeIo({ code: result.exitCode, stderr: result.stderr });
  wire(steps, releaseDir, fake.io);
  const preflight = steps.preflight;
  steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => Promise.resolve(resumeSnapshot(fake.events.includes("install --role"))) });
  steps.rollBack = () => assert.fail("exit 5 called rollback");
  assert.equal(await runGo(paths, steps), 5);
  assert.equal(receiptOf(paths).outcome, "RESUME-UNCONFIRMED");
  assert.deepEqual(receiptOf(paths).herdrResumeIssues, [issue]);
  assert.equal(fake.required()?.includes("cairn.herdr"), true);
  assert.ok(stepsIn(paths.receipts.run).includes("herdr-resume-check"));
});

void test("a confirmed replace gives restored panes new terminal IDs", async (context) => {
  for (const restarted of [true, false]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
    const fake = fakeIo();
    wire(steps, releaseDir, fake.io);
    const preflight = steps.preflight;
    steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => Promise.resolve(resumeSnapshot(restarted && fake.events.includes("install --role"))) });
    assert.equal(await runGo(paths, steps), 0);
    const receipt = receiptOf(paths);
    assert.deepEqual(receipt.herdrBefore, resumeSnapshot(false));
    assert.deepEqual(receipt.herdrAfter, resumeSnapshot(restarted));
    assert.deepEqual(receipt.herdrResumeProblems, []);
  }
});

void test("resume readback retries missing sessions and rejects stale terminals or mismatched tuples", async (context) => {
  const before = resumeSnapshot(false);
  const restored = resumeSnapshot(true);
  const agent = restored.agents[0]!;
  const cases = [
    { name: "name", polled: { ...restored, agents: [{ ...agent, name: "another-agent" }] } },
    { name: "pane", polled: { ...restored, agents: [{ ...agent, pane: "w02:p1" }] } },
    { name: "session", polled: { ...restored, agents: [{ ...agent, sessionId: "another-session" }] } },
    { name: "terminal", polled: { ...restored, agents: [{ ...agent, terminalId: before.agents[0]!.terminalId }] } },
    { name: "replace-stale", polled: { ...restored, agents: before.agents, panes: before.panes } },
    { name: "skip-rotated", polled: { ...before, agents: restored.agents, panes: restored.panes }, installed: before },
    { name: "late", polled: { ...restored, agents: [] } },
  ];
  for (const { name, polled, installed = restored } of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
    const fake = fakeIo();
    wire(steps, releaseDir, fake.io);
    const preflight = steps.preflight;
    let polls = 0, checkingResumes = false;
    const retries = name === "late";
    steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => {
      if (!checkingResumes) return Promise.resolve(fake.events.includes("install --role") ? installed : before);
      polls += 1;
      return Promise.resolve(retries && polls > 1 ? restored : polled);
    } });
    steps.canary = () => { checkingResumes = true; return Promise.resolve(); };
    steps.rollBack = () => assert.fail("resume readback called rollback");
    assert.equal(await runGo(paths, steps), retries ? 0 : 5, name);
    assert.equal(polls, retries ? 2 : 6, name);
  }
});

void test("an unnamed agent resumes by pane and session, and a lost one reads unnamed", async (context) => {
  for (const lost of [false, true]) {
    const go = trackGo("herdr");
    const { paths, steps, releaseDir } = harness(context, { ...go, allow: [{ ...go.allow[0]!, name: null }] });
    const fake = fakeIo();
    wire(steps, releaseDir, fake.io);
    const preflight = steps.preflight;
    steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => {
      const restarted = fake.events.includes("install --role");
      const snapshot = resumeSnapshot(restarted);
      return Promise.resolve({ ...snapshot, agents: lost && restarted ? [] : snapshot.agents.map((agent) => ({ ...agent, name: null })) });
    } });
    assert.equal(await runGo(paths, steps), lost ? 5 : 0);
    assert.deepEqual((receiptOf(paths) as Receipt & { herdrResumeProblems?: string[] }).herdrResumeProblems,
      lost ? ["Resume unconfirmed for unnamed on w01:p1"] : []);
  }
});

void test("a herdr-track rollback keeps every rollback-entry pane, also after exit 5", async (context) => {
  for (const code of [0, 5]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
    const fake = fakeIo({ code, stderr: code === 5 ? "herdr-resume-unconfirmed (w01:p1): darkroom: Session resume is unconfirmed\n" : "" }, { unhealthy: target });
    wire(steps, releaseDir, fake.io);
    const preflight = steps.preflight;
    steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => Promise.resolve(resumeSnapshot(fake.events.includes("install --role"))) });
    assert.equal(await runGo(paths, steps), 1);
    const receipt = receiptOf(paths);
    assert.deepEqual([receipt.outcome, receipt.reason], ["ROLLED-BACK", "served stamp or health is wrong"]);
    assert.deepEqual([receipt.herdrBefore, receipt.herdrAfter, receipt.herdrRollbackEntry, receipt.herdrAfterRollback],
      [resumeSnapshot(false), resumeSnapshot(true), resumeSnapshot(true), resumeSnapshot(true)]);
    assert.equal(fake.children.filter((args) => args[1] === "install").length, 1, "nothing is installed to go back");
  }
});

void test("Herdr restarts during a rollback only when its own task went back", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
  const fake = fakeIo({ code: 0 }, { unhealthy: target, herdrWentBack: true });
  wire(steps, releaseDir, fake.io);
  queueHerdrReads(steps, resumeSnapshot(false), resumeSnapshot(true), resumeSnapshot(true));
  assert.equal(await runGo(paths, steps), 1);
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK", receiptOf(paths).reason);
  assert.deepEqual(fake.events.slice(-3), ["host-state restore", "stop cairn.herdr", `start ${goFields().expectedTasks.join(",")}`]);
  assert.deepEqual(receiptOf(paths).restored, ["Put back: config.", runner.HERDR_WENT_BACK, "Cairn was started again."], "the receipt says what went back");
  assert.equal(runner.HERDR_WENT_BACK, HERDR_WENT_BACK, "the line that the restore prints");
});

void test("rollback fails if Herdr or any pane changes after the rollback-entry read", async (context) => {
  const restored = resumeSnapshot(true);
  const cases = [
    { label: "pid", after: { ...restored, pid: restored.pid + 1 } },
    { label: "creation time", after: { ...restored, createdAt: "2026-12-12T09:06:00Z" } },
    { label: "shell terminal", after: { ...restored, panes: [restored.panes[0]!, { pane: "w01:p2", terminalId: "another-shell" }] } },
    { label: "dropped pane", after: { ...restored, panes: restored.panes.slice(0, 1) } },
  ];
  for (const { label, after } of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
    const fake = fakeIo({ code: 0 }, { unhealthy: target });
    wire(steps, releaseDir, fake.io);
    queueHerdrReads(steps, resumeSnapshot(false), resumeSnapshot(true), resumeSnapshot(true), after);
    assert.equal(await runGo(paths, steps), 1, label);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, "FAILED", label);
    assert.equal(receipt.reason, "served stamp or health is wrong; rollback failed at rollback-herdr-check: Herdr identity or panes changed during rollback", label);
    assert.deepEqual(receipt.herdrRollbackEntry, restored, label);
    assert.deepEqual(receipt.herdrAfterRollback, after, label);
  }
});

void test("rollback stops nothing when Herdr identity changed again or is unreadable at entry", async (context) => {
  const restored = resumeSnapshot(true);
  const cases = [
    { label: "changed identity", entry: { ...restored, pid: restored.pid + 1 }, reason: "Herdr changed again before rollback" },
    { label: "unreadable identity", entry: new Error("Fixture identity read unavailable"), reason: "Herdr rollback baseline: Fixture identity read unavailable" },
  ];
  for (const { label, entry, reason } of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
    const fake = fakeIo({ code: 0 }, { unhealthy: target });
    wire(steps, releaseDir, fake.io);
    queueHerdrReads(steps, resumeSnapshot(false), resumeSnapshot(true), entry);
    assert.equal(await runGo(paths, steps), 1, label);
    const receipt = receiptOf(paths);
    assert.equal(fake.scripts.filter(call => call.env.CAIRN_RUNNER_STOP !== undefined).length, 1, label);
    assert.equal(stepsIn(paths.receipts.run).includes("rollback-stop"), false, label);
    assert.equal(receipt.outcome, "FAILED", label);
    assert.equal(receipt.reason, `served stamp or health is wrong; rollback failed at rollback-check: ${reason}`, label);
  }
});

void test("a second Herdr restart during resume readback fails the run", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("herdr"));
  const fake = fakeIo();
  wire(steps, releaseDir, fake.io);
  const installed = resumeSnapshot(true);
  const restarted = { ...resumeSnapshot(true), pid: installed.pid + 1 };
  queueHerdrReads(steps, resumeSnapshot(false), installed, restarted, restarted);
  const code = await runGo(paths, steps);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "FAILED");
  assert.equal(receipt.reason, "Herdr changed again after install; rollback failed at rollback-check: Herdr changed again before rollback");
  assert.equal(code, 1);
  assert.equal(stepsIn(paths.receipts.run).includes("rollback-stop"), false);
});

void test("the runner never stops or starts Herdr during deploy", async (context) => {
  const cairnTasks = goFields().expectedTasks.filter((name) => name !== "cairn.herdr").join(",");
  for (const track of ["cairn", "herdr"] as const) {
    const { paths, steps, releaseDir } = harness(context, trackGo(track));
    const fake = fakeIo();
    wire(steps, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), 0, track);
    const backup = join(paths.owned, `${goDigestOf(paths)}.stores`);
    assert.deepEqual(fake.events, [`stop ${cairnTasks}`, "host-state save", "install --role", `start ${cairnTasks}`], track);
    assert.deepEqual(fake.children[0], ["bin.js", "host-state", "save", backup], track);
    assert.deepEqual(fake.children[1], ["bin.js", "install", "--role", "host", "--herdr", "herdr", "--overwrite", ...(track === "herdr" ? ["--restart-herdr"] : [])], track);
    assert.equal(fake.required()?.includes("cairn.herdr"), true, "cairn.herdr stays required Running on both tracks");
    const written = stepsIn(paths.receipts.run);
    assert.deepEqual(written.slice(written.indexOf("crossing"), written.indexOf("crossing") + 3), ["crossing", "stop-tasks", "store-backup"], track);
    assert.equal(written.includes("herdr-stop"), false, track);
    const receipt = receiptOf(paths);
    assert.equal(receipt.track, track);
    assert.equal(receipt.storeBackup?.path, backup, track);
  }
});

void test("after a partial stop a task skipped as Running starts when it becomes Ready", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  const name = "cairn.sidecar";
  const fake = fakeIo({ code: 0 }, { notStopped: name });
  const powershell = fake.io.powershell;
  const starts: string[] = [];
  let reads = 0;
  fake.io.powershell = async (script, env, timeoutMs) => {
    if (env.CAIRN_RUNNER_START !== undefined) {
      starts.push(env.CAIRN_RUNNER_START);
      return { skipped: starts.length === 1 ? [name] : [] };
    }
    const result = await powershell(script, env, timeoutMs);
    if (env.CAIRN_RUNNER_TASKS !== undefined && ++reads > 1 && starts.length === 1) {
      (result.tasks as Record<string, string>)[name] = "Ready";
    }
    return result;
  };
  wire(steps, releaseDir, fake.io);
  assert.equal(await runGo(paths, steps), 2);
  assert.deepEqual(starts, [cairnOnly, name]);
  assert.equal(receiptOf(paths).outcome, "REFUSED");
});

void test("a failed stop or backup starts the tasks again, and only a host back on the rollback release refuses", async (context) => {
  const failedBackup = { child: (args: string[]) => (args[1] === "host-state" ? { code: 1, stdout: "", timedOut: false, stderr: "A sidecar holds the stores. Stop it first.\n" } : undefined) };
  const cases: [string, FakeOptions, number, RegExp][] = [
    ["the backup fails and the tasks come back", failedBackup, 2, /^host-state save exited 1: A sidecar holds the stores\. Stop it first\.$/u],
    ["a task does not stop and the tasks come back", { notStopped: "cairn.sidecar" }, 2, /^tasks did not stop: cairn\.sidecar$/u],
    ["the backup fails and a task stays stopped", { ...failedBackup, notStarted: "cairn.connector" }, 1, /save exited 1: .*; tasks not Running: cairn\.connector$/u],
    ["the backup fails and the restart itself fails", { ...failedBackup, startFails: new Error("PowerShell read exited 1") }, 1, /^host-state save exited 1: .*; PowerShell read exited 1$/u],
    ["the backup fails and the rollback is not served healthy", { ...failedBackup, unhealthy: rollback }, 1, /; served stamp or health is wrong$/u],
  ];
  for (const [name, options, code, reason] of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo({ code: 0 }, options);
    wire(steps, releaseDir, fake.io);
    let rolledBack = false;
    steps.rollBack = () => { rolledBack = true; return Promise.resolve(); };
    assert.equal(await runGo(paths, steps), code, name);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, code === 2 ? "REFUSED" : "FAILED", name);
    assert.match(receipt.reason ?? "", reason, name);
    assert.equal(fake.children.some((args) => args[1] === "install"), false, `${name}: nothing installs`);
    assert.equal(fake.started()?.env.CAIRN_RUNNER_START, goFields().expectedTasks.filter((task) => task !== "cairn.herdr").join(","), `${name}: the stopped tasks start again`);
    assert.equal(rolledBack, false, `${name}: no backup, so no rollback`);
    assert.equal(existsSync(releaseDir), code === 1, `${name}: a refused target is removed`);
  }
});

void test("the runner never stops or starts Herdr during rollback", async (context) => {
  for (const track of ["cairn", "herdr"] as const) {
    const { paths, steps, releaseDir } = harness(context, trackGo(track));
    // Without Gemini, turning the page off fails, and the rollback continues.
    const fake = fakeIo({ code: 0 }, { unhealthy: target, child: (args) => args[2] === "close" ? { code: 1, stdout: "Gemini gateway is not installed.\n", timedOut: false } : undefined });
    wire(steps, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), 1, track);
    const receipt = receiptOf(paths);
    assert.deepEqual([receipt.outcome, receipt.reason], ["ROLLED-BACK", "served stamp or health is wrong"], track);
    assert.deepEqual(receipt.geminiPageOff, { code: 1, timedOut: false, line: "Gemini gateway is not installed." });
    assert.deepEqual(fake.children.find((args) => args[2] === "close"), ["bin.js", "model-gateway", "close", "gemini"], `${track}: the older release has no such command`);
    const backup = join(paths.owned, `${goDigestOf(paths)}.stores`);
    const afterInstall = fake.events.slice(fake.events.indexOf("install --role") + 2);
    const cairnTasks = goFields().expectedTasks.filter((name) => name !== "cairn.herdr").join(",");
    assert.deepEqual(afterInstall, ["model-gateway close", `stop ${cairnTasks}`, "host-state restore", `start ${cairnTasks}`], track);
    assert.deepEqual(fake.children.find((args) => args[2] === "restore"), ["bin.js", "host-state", "restore", backup], `${track}: the target's bin restores`);
    assert.equal(existsSync(releaseDir), true, `${track}: the target release stays for the record`);
  }
});

void test("the first read of the host is tried once more, and its first failure stays in the receipt", async () => {
  for (const failures of [1, 2]) {
    const receipt: Record<string, unknown> = {};
    let reads = 0;
    const read = () => { reads += 1; return reads <= failures ? Promise.reject(new Error(`failure ${String(reads)}`)) : Promise.resolve("facts"); };
    if (failures === 1) assert.equal(await runner.readTwice(receipt, read), "facts");
    else await assert.rejects(runner.readTwice(receipt, read), /^Error: failure 2$/u);
    assert.deepEqual([reads, receipt], [2, { firstReadFailed: "failure 1" }]);
  }
});

void test("a file that another program holds for a moment is tried again, and any other failure is not", () => {
  const failing = (code: string, times: number) => { let calls = 0; return { calls: () => calls, change: () => { calls += 1; if (calls <= times) throw Object.assign(new Error(code), { code }); return "changed"; } }; };
  for (const code of ["EPERM", "EBUSY"]) assert.equal(runner.whileHeld(failing(code, 3).change), "changed", code);
  for (const [code, calls] of [["EBUSY", 6], ["EEXIST", 1]] as const) {
    const held = failing(code, 100);
    assert.throws(() => runner.whileHeld(held.change), { code });
    assert.equal(held.calls(), calls, code);
  }
});

void test("a release that answers late after its start counts as served, one that never does is given up", async (context) => {
  for (const [lateReads, outcome] of [[20, "ROLLED-BACK"], [100, "ROLLED-BACK"], [1_000, "FAILED"]] as const) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo({ code: 0 }, { unhealthy: target });
    const read = fake.io.loopbackRead;
    let reads = 0;
    fake.io.loopbackRead = async (configPath) => {
      const served = await read(configPath);
      if (!fake.events.includes("host-state restore")) return served;
      reads += 1;
      return reads > lateReads ? served : { served: undefined, health: undefined };
    };
    wire(steps, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), 1);
    assert.equal(receiptOf(paths).outcome, outcome);
    assert.ok(reads < 130, "it gives up at its two minutes");
  }
});

void test("a task that ends while the new build is awaited fails the update", async (context) => {
  for (const [endsWhileAwaited, outcome, reason] of [["cairn.connector", "ROLLED-BACK", "tasks not Running: cairn.connector"], [undefined, "DONE", undefined]] as const) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo({ code: 0 }, endsWhileAwaited === undefined ? {} : { endsWhileAwaited });
    const read = fake.io.loopbackRead;
    let reads = 0;
    fake.io.loopbackRead = async (configPath) => {
      reads += 1;
      return reads > 3 ? read(configPath) : { served: undefined, health: undefined };
    };
    wire(steps, releaseDir, fake.io);
    steps.rollBack = () => Promise.resolve();
    await runGo(paths, steps);
    assert.deepEqual([receiptOf(paths).outcome, receiptOf(paths).reason], [outcome, reason]);
  }
});

void test("a service that Windows started since the go is stopped too, and starts again on every way on", async (context) => {
  for (const unhealthy of [undefined, target]) {
    const go = trackGo("cairn"), { paths, steps, releaseDir } = harness(context, { ...go, expectedTasks: go.expectedTasks.filter((name) => name !== "cairn.connector") });
    const fake = fakeIo({ code: 0 }, { startedMeanwhile: "cairn.connector", ...(unhealthy === undefined ? {} : { unhealthy }) });
    wire(steps, releaseDir, fake.io);
    await runGo(paths, steps);
    assert.equal(receiptOf(paths).outcome, unhealthy === undefined ? "DONE" : "ROLLED-BACK");
    const all = "cairn.relay,cairn.sidecar,cairn.tunnel,cairn.connector";
    assert.deepEqual(fake.events.filter((event) => event.startsWith("start ")), unhealthy === undefined ? [`start ${all}`] : [`start ${all}`, `start ${all}`]);
    if (unhealthy !== undefined) assert.equal(fake.events.filter((event) => event.startsWith("stop ")).at(-1), `stop ${all}`);
  }
});

void test("what an update stops is on disk before the first stop, and a stop that fails halfway starts all of it again", async (context) => {
  const go = trackGo("cairn"), { paths, steps, releaseDir } = harness(context, { ...go, expectedTasks: go.expectedTasks.filter((name) => name !== "cairn.connector") });
  const fake = fakeIo({ code: 0 }, { startedMeanwhile: "cairn.connector", notStopped: "cairn.tunnel" }), powershell = fake.io.powershell;
  const file = join(paths.owned, `${sha256(readFileSync(paths.go))}.stopped.json`), atStop: unknown[] = [];
  fake.io.powershell = (script, env, timeout) => {
    if (env.CAIRN_RUNNER_STOP !== undefined) atStop.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : "no list");
    return powershell(script, env, timeout);
  };
  wire(steps, releaseDir, fake.io);
  assert.equal(await runGo(paths, steps), EXIT_CODES.REFUSED);
  const tasks = ["cairn.relay", "cairn.sidecar", "cairn.tunnel", "cairn.connector"];
  // Test contract corrected because: announceUpdate pauses 2s before the final judge look and writeStopped.
  assert.deepEqual(atStop, [{ digest: goDigestOf(paths), at: new Date(2_000).toISOString(), target, rollback, tasks }]);
  assert.deepEqual(fake.events, [`stop ${tasks.join()}`, `start ${tasks.join()}`]);
});

void test("nothing is stopped when the running tasks cannot be read or their list cannot be written", async (context) => {
  for (const unwritable of [false, true]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo(), powershell = fake.io.powershell;
    if (unwritable) mkdirSync(join(paths.owned, `${sha256(readFileSync(paths.go))}.stopped.json`));
    else fake.io.powershell = (script, env, timeout) => script.includes("running=") ? Promise.reject(new Error("no answer")) : powershell(script, env, timeout);
    wire(steps, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), EXIT_CODES.REFUSED);
    assert.match(receiptOf(paths).reason ?? "", unwritable ? /^the list of what to stop cannot be written: / : /^running tasks are unreadable: no answer$/u);
    assert.deepEqual(fake.events, []);
  }
});

void test("the way back also stops a service that only the update started, and what was stopped before the update stays stopped", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"), { canary: () => Promise.reject(new Error("the canary failed")) });
  const fake = fakeIo({ code: 0 }, { startedByInstall: "cairn.notification" });
  wire(steps, releaseDir, fake.io);
  await runGo(paths, steps);
  assert.deepEqual([receiptOf(paths).outcome, receiptOf(paths).reason], ["ROLLED-BACK", "the canary failed"]);
  assert.deepEqual([receiptOf(paths).served, fake.events.at(-1)], [{ served: rollback, health: "ok", accessVerification: "on" }, `start ${cairnOnly}`]);
});

void test("a way back that is refused starts everything again that it stopped, also a service that only the update started", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"), { canary: () => Promise.reject(new Error("the canary failed")) });
  const fake = fakeIo({ code: 0 }, { startedByInstall: "cairn.notification", child: (args) => args[2] === "restore" ? { code: 2, stdout: "", timedOut: false, stderr: "Restore blocked by changes in operator-asks.\n" } : undefined });
  fake.io.releasePaths = { releases: currentNames(paths, releaseDir), recordPath: join(paths.root, "install-record.json") };
  wire(steps, releaseDir, fake.io);
  await runGo(paths, steps);
  assert.deepEqual([receiptOf(paths).outcome, fake.events.at(-1), receiptOf(paths).manualRecovery?.split(" ").slice(-2).join(" ")], ["ROLLBACK-UNSAFE", `start ${cairnOnly},cairn.notification`, `end ${goDigestOf(paths)}`]);
  assert.equal((JSON.parse(readFileSync(runner.runJournalPath(paths, goDigestOf(paths)), "utf8")) as RunJournal).end, "stayed");
});

void test("a backup's task in a go file is never expected to run, because it ends by itself", async (context) => {
  const go = trackGo("cairn"), { paths, steps, releaseDir } = harness(context, { ...go, expectedTasks: [...go.expectedTasks, "cairn.backup-canonical"] });
  const fake = fakeIo({ code: 0 }, { notStarted: "cairn.backup-canonical" });
  wire(steps, releaseDir, fake.io);
  assert.equal(await runGo(paths, steps), 0, receiptOf(paths).reason);
  assert.equal(fake.events[0], `stop ${cairnOnly}`);
});

void test("install accepts a disabled Cairn task whose recorded definition matches", async (context) => {
  assert.notDeepEqual(taskDefinitions("cairn.connector", true), taskDefinitions("cairn.connector", false), "the Enabled line still reads the way install writes it");
  assert.deepEqual([installOwns("cairn.connector", true), installOwns("cairn.connector", false)], [true, true]);
  for (const [name, track, options, outcome] of [["a deploy", "cairn", {}, "DONE"], ["a herdr-track deploy", "herdr", {}, "DONE"],
    ["a rollback", "cairn", { unhealthy: target }, "ROLLED-BACK"], ["a herdr-track rollback", "herdr", { unhealthy: target }, "ROLLED-BACK"]] as const) {
    const { paths, steps, releaseDir } = harness(context, trackGo(track));
    const fake = fakeIo({ code: 0 }, options);
    wire(steps, releaseDir, fake.io);
    await runGo(paths, steps);
    assert.deepEqual(fake.refusedByInstall, [], name);
    assert.equal(receiptOf(paths).outcome, outcome, name);
  }
});

void test("after a passed update only its own saved set stays, and after a failed one every set does", async (context) => {
  for (const passed of [true, false]) {
    const { paths, steps } = harness(context, trackGo("cairn"), passed ? {} : { deploy: () => Promise.reject(new Error("fixture")) });
    const digest = sha256(readFileSync(paths.go));
    const [own, older] = [`${digest}.stores`, `${"0".repeat(64)}.stores`];
    for (const name of [own, older, "another-folder"]) mkdirSync(join(paths.owned, name), { recursive: true });
    const ownList = own.replace(/\.stores$/u, ".stopped.json"), olderList = older.replace(/\.stores$/u, ".stopped.json");
    for (const name of [ownList, olderList]) writeFileSync(join(paths.owned, name), "{}");
    const olderRun = runner.runJournalPath(paths, "0".repeat(64));
    mkdirSync(join(paths.owned, "runs", "0".repeat(64)), { recursive: true });
    writeFileSync(olderRun, JSON.stringify({ version: 1, run: "host-update", id: "0".repeat(64), startedAt: "2026-12-09T04:00:00.000Z", direction: "forward", reason: null, end: "completed", steps: [{ name: "preflight", state: "finished", at: "2026-12-09T04:00:01.000Z", reason: null }] }));
    await runGo(paths, steps);
    assert.deepEqual(readdirSync(paths.owned).sort(), (passed ? [own, ownList, "another-folder", "run.lock", "runs"] : [own, ownList, older, olderList, "another-folder", "run.lock", "runs"]).sort());
    assert.equal(existsSync(join(paths.owned, "runs", "0".repeat(64))), !passed, "older ended run folder is removed only on pass");
  }
  const { paths, steps } = harness(context, trackGo("cairn"), { canary: () => {
    writeFileSync(join(paths.receipts.run, `${sha256(readFileSync(paths.go))}.json.${String(process.pid)}.tmp`), "in the way");
    return Promise.resolve();
  } });
  const older = join(paths.owned, `${"0".repeat(64)}.stores`);
  mkdirSync(older, { recursive: true });
  await assert.rejects(runGo(paths, steps), /EEXIST/u);
  assert.equal(existsSync(older), true, "no set goes before DONE is written");
  // An unreadable run folder discovered after DONE stays and is recorded in olderSetsLeft.
  const unread = harness(context, trackGo("cairn"), { canary: () => {
    mkdirSync(join(unread.paths.owned, "runs", "0".repeat(64)), { recursive: true });
    writeFileSync(runner.runJournalPath(unread.paths, "0".repeat(64)), "{");
    return Promise.resolve();
  } });
  assert.equal(await runGo(unread.paths, unread.steps), 0);
  const { outcome, olderSetsLeft } = receiptOf(unread.paths);
  assert.deepEqual([outcome, olderSetsLeft?.length], ["DONE", 1]);
});

const planOf = (paths: Paths): string => join(paths.owned, `${goDigestOf(paths)}.stores`, runner.RESTORE_PLAN_FILE);
/** The folder whose `current` names `folder`, as the link to the running release does. */
function currentNames(paths: Paths, folder: string): string {
  const releases = join(paths.root, "releases");
  mkdirSync(releases, { recursive: true });
  if (!existsSync(join(releases, "current"))) symlinkSync(folder, join(releases, "current"), process.platform === "win32" ? "junction" : "dir");
  return releases;
}
/** An update whose way back is cut off inside the restore, as a restart of Windows does it. */
async function cutOff(context: Parameters<typeof scratch>[0], step: "begun" | "files" | undefined, receiptStays = false) {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  const fake = fakeIo({ code: 0 }, { unhealthy: target, child: (args) => {
    if (args[2] !== "restore") return undefined;
    writeFileSync(planOf(paths), JSON.stringify(step === undefined ? {} : { step }));
    return { code: null, stdout: "", timedOut: false, stderr: "" };
  } });
  wire(steps, releaseDir, fake.io);
  await runGo(paths, steps);
  // The restart takes the receipt's writer with it.
  for (const name of readdirSync(paths.receipts.run)) if (!receiptStays) rmSync(join(paths.receipts.run, name));
  const recordPath = join(paths.root, "state", "install-record.json");
  return { paths, steps, recordPath, resume: async (options: FakeOptions = {}) => {
    const after = fakeIo({ code: 0 }, options);
    after.io.releasePaths = { releases: currentNames(paths, releaseDir), recordPath };
    return { code: await runner.resumeRestore(paths, after.io), ...after };
  } };
}
const allTasks = goFields().expectedTasks.join(",");
const cairnOnly = goFields().expectedTasks.filter((name) => name !== "cairn.herdr").join(",");
const reasonsIn = (paths: Paths): string[] => readdirSync(paths.receipts.run).filter((name) => name.endsWith(".steps.jsonl"))
  .flatMap((name) => readFileSync(join(paths.receipts.run, name), "utf8").trim().split("\n").flatMap((line) => (JSON.parse(line) as { reason?: string }).reason ?? []));

void test("at sign-in a missing stop list falls back to the matching archived go file", async (context) => {
  const { paths, resume } = await cutOff(context, "files", true);
  const plan = planOf(paths), bytes = goBytesOf(paths), digest = sha256(bytes);
  const archived = join(paths.root, `go-${digest}.json`);
  rmSync(join(paths.owned, `${digest}.stopped.json`));
  writeFileSync(paths.go, "{}");
  writeFileSync(archived, "{}");
  const mismatched = await resume();
  assert.deepEqual([mismatched.code, mismatched.events, existsSync(plan)], [1, [], true]);
  assert.match(reasonsIn(paths).join(), /go file belongs to another update/u);
  writeFileSync(archived, bytes);
  const after = await resume({ child: (args) => { if (args[2] === "restore") rmSync(plan); return undefined; } });
  assert.deepEqual([after.code, after.events], [0, [`stop ${cairnOnly}`, "host-state restore", `start ${allTasks}`]]);
});

void test("a move refusal at sign-in leaves the restore pending and stops no tasks", async (context) => {
  const { paths } = await cutOff(context, "files", true);
  const after = fakeIo({ code: 0 }, { restoreAdmission: {
    code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Gateways are moving to next.\n",
  } });
  assert.equal(await runner.scheduledUpdate(paths, false, after.io), 1);
  assert.ok(existsSync(planOf(paths)));
  assert.ok(!after.events.some(event => event.startsWith("stop ") || event.startsWith("start ") || event === "host-state restore"));
  assert.match(reasonsIn(paths).join("\n"), /Gateways are moving to next/u);
});

void test("an older saved CLI without check-restore can finish a pending restore", async (context) => {
  const { paths, resume } = await cutOff(context, "begun");
  const after = await resume({
    restoreAdmission: { code: 64, stdout: "", timedOut: false, stderr: "  cairn host-state restore <saved folder> [--replace-changed]" },
    child: args => { if (args[2] === "restore") rmSync(planOf(paths)); return undefined; },
  });
  assert.equal(after.code, 0);
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
});

void test("sign-in keeps the minute task armed when restore admission waits before or after stopping", async (context) => {
  for (const late of [false, true]) {
    const { paths, recordPath } = await cutOff(context, "begun", true);
    rmSync(paths.go, { force: true });
    let blocked = true;
    const refusal = { code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Gateways are moving to next." };
    const fake = fakeIo({ code: 0 }, { child: args => {
      if (args[2] !== "restore") return undefined;
      if (late && blocked) return refusal;
      rmSync(planOf(paths));
      return undefined;
    } });
    const check = fake.io.restoreAdmission!;
    if (!late) fake.io.restoreAdmission = (...args) => blocked ? Promise.resolve(refusal) : check(...args);
    fake.io.releasePaths = { releases: join(paths.root, "releases"), recordPath };
    assert.equal(await runner.scheduledUpdate(paths, false, fake.io), 1);
    assert.equal(fake.events.some(event => event.startsWith("start ")), false);
    assert.deepEqual(fake.scripts.flatMap(({ env }) => env.CAIRN_RECOVERY_ENABLE ?? []), ["1"]);
    assert.ok(existsSync(planOf(paths)));
    blocked = false;
    assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 0);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
    assert.equal(fake.scripts.findLast(({ env }) => env.CAIRN_RECOVERY_ENABLE !== undefined)?.env.CAIRN_RECOVERY_ENABLE, "0");
  }
});

void test("a new go refused during a waiting sign-in restore leaves the minute retry armed", async (context) => {
  const { paths, steps, recordPath } = await cutOff(context, "begun", true);
  const digest = goDigestOf(paths), plan = planOf(paths);
  rmSync(paths.go, { force: true });
  const refusal = { code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Gateways are moving to next." };
  const fake = fakeIo({ code: 0 }, { restoreAdmission: refusal, child: args => {
    if (args[2] === "restore") rmSync(plan);
    return undefined;
  } });
  fake.io.releasePaths = { releases: join(paths.root, "releases"), recordPath };
  fake.io.now = Date.now;
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io), 1);
  writeFileSync(paths.go, encode({ ...trackGo("cairn"), allow: [] }));
  const later = sha256(readFileSync(paths.go));
  assert.notEqual(later, digest);
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io, steps), 2);
  assert.ok(existsSync(plan));
  assert.ok(!fake.scripts.some(({ env }) => env.CAIRN_RECOVERY_ENABLE === "0"));
  fake.io.restoreAdmission = () => Promise.resolve({ code: 0, stdout: HOST_STATE_RESTORE_READY, timedOut: false });
  assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 0);
  assert.equal(existsSync(plan), false);
  const receipt = JSON.parse(readFileSync(join(paths.receipts.run, `${digest}.json`), "utf8")) as { outcome: string };
  assert.equal(receipt.outcome, "ROLLED-BACK");
});

void test("a journal-less sign-in restore still retries after an interrupted minute wake", async (context) => {
  const { paths, recordPath } = await cutOff(context, "begun", true);
  const digest = goDigestOf(paths), plan = planOf(paths);
  rmSync(paths.go, { force: true });
  rmSync(runner.runJournalPath(paths, digest));
  const fake = fakeIo({ code: 0 }, {
    restoreAdmission: { code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Gateways are moving to next." },
    child: args => { if (args[2] === "restore") rmSync(plan); return undefined; },
  });
  fake.io.releasePaths = { releases: join(paths.root, "releases"), recordPath };
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io), 1);
  appendFileSync(join(paths.receipts.run, `${digest}.steps.jsonl`), JSON.stringify({ step: "rollback-stop", at: new Date().toISOString() }) + "\n");
  fake.io.restoreAdmission = () => Promise.resolve({ code: 0, stdout: HOST_STATE_RESTORE_READY, timedOut: false });
  assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 0);
  assert.equal(existsSync(plan), false);
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
});

void test("a partial step line does not swallow a restore wait or block the next wake", async (context) => {
  const { paths, recordPath } = await cutOff(context, "begun", true);
  const digest = goDigestOf(paths), plan = planOf(paths);
  const log = join(paths.receipts.run, `${digest}.steps.jsonl`);
  rmSync(paths.go, { force: true });
  const refusal = { code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Restore is busy." };
  const fake = fakeIo({ code: 0 }, { restoreAdmission: refusal, child: args => {
    if (args[2] === "restore") rmSync(plan);
    return undefined;
  } });
  fake.io.releasePaths = { releases: join(paths.root, "releases"), recordPath };
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io), 1);
  const partial = '{"step":"rollback-';
  appendFileSync(log, partial);
  assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 1);
  const lines = readFileSync(log, "utf8").trimEnd().split("\n");
  assert.equal(lines.at(-2), partial);
  assert.equal((JSON.parse(lines.at(-1)!) as { step: string }).step, "resume-waiting");
  appendFileSync(log, partial + "\n" + JSON.stringify({ step: "rollback-stop" }) + "\n");
  fake.io.restoreAdmission = () => Promise.resolve({ code: 0, stdout: HOST_STATE_RESTORE_READY, timedOut: false });
  assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 0);
  assert.equal(existsSync(plan), false);
});

void test("a transient task read failure keeps a waiting sign-in restore armed", async (context) => {
  const { paths, recordPath } = await cutOff(context, "begun", true);
  const plan = planOf(paths);
  rmSync(paths.go, { force: true });
  const fake = fakeIo({ code: 0 }, {
    restoreAdmission: { code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Restore is busy." },
    child: args => { if (args[2] === "restore") rmSync(plan); return undefined; },
  });
  fake.io.releasePaths = { releases: join(paths.root, "releases"), recordPath };
  const read = fake.io.powershell;
  let unavailable = false;
  fake.io.powershell = (script, env, timeout) => unavailable && script.includes("update=")
    ? Promise.reject(new Error("Task Scheduler did not answer.")) : read(script, env, timeout);
  const recovery = () => fake.scripts.findLast(({ env }) => env.CAIRN_RECOVERY_ENABLE !== undefined)?.env.CAIRN_RECOVERY_ENABLE;
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io), 1);
  unavailable = true;
  assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 1);
  assert.match(reasonsIn(paths).join("\n"), /Task Scheduler did not answer/u);
  assert.equal(recovery(), "1");
  unavailable = false;
  fake.io.restoreAdmission = () => Promise.resolve({ code: 0, stdout: HOST_STATE_RESTORE_READY, timedOut: false });
  assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 0);
  assert.equal(existsSync(plan), false);
  assert.equal(recovery(), "0");
});

void test("journal-less restore check failure keeps the earlier receipt and names the saved restore command", async (context) => {
  const { paths, resume } = await cutOff(context, "begun", true);
  const digest = goDigestOf(paths), file = join(paths.receipts.run, `${digest}.json`);
  const earlier: unknown = JSON.parse(readFileSync(file, "utf8"));
  rmSync(runner.runJournalPath(paths, digest));
  const after = await resume({ restoreAdmission: { code: 1, stdout: "", timedOut: false, stderr: "Restore check failed." } });
  assert.equal(after.code, 1);
  const receipt = JSON.parse(readFileSync(file, "utf8")) as { outcome: string; earlier?: unknown; manualRecovery: string };
  assert.equal(receipt.outcome, "FAILED");
  assert.deepEqual(receipt.earlier, earlier);
  assert.match(receipt.manualRecovery, /bin\.js' host-state restore '/u);
  assert.ok(receipt.manualRecovery.includes(join(paths.owned, `${digest}.stores`)));
});

void test("an unexpected sign-in restore check failure writes a failure receipt with manual recovery", async (context) => {
  for (const [code, timedOut] of [[1, false], [null, true], [64, false]] as const) {
    const { paths, resume } = await cutOff(context, "begun");
    const error = code === 64 ? [
      "  cairn host-state restore <saved folder> [--replace-changed]",
      "  cairn host-state check-restore <saved folder>",
    ].join("\n") : "Restore check failed";
    const after = await resume({ restoreAdmission: { code, timedOut, stdout: "", stderr: error } });
    assert.equal(after.code, 1);
    assert.deepEqual(after.events, []);
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(join(paths.receipts.run, `${goDigestOf(paths)}.json`), "utf8")) as unknown,
      { outcome: "FAILED", step: "resume-failed", recoveryError: error.trim() });
    assert.match(readFileSync(join(paths.receipts.run, `${goDigestOf(paths)}.json`), "utf8"), /"manualRecovery":/u);
  }
});

void test("a restore that a restart of Windows cut off goes on at sign-in, with the new release's own command, and the old release starts", async (context) => {
  assert.equal(runner.RESTORE_PLAN_FILE, /PLAN_FILE = "([^"]+)"/u.exec(readFileSync(new URL("../packages/cli/src/host-state.ts", import.meta.url), "utf8"))?.[1]);
  // While the restore switches the tasks off, some still run and some are off already.
  const halfOff = { "cairn.sidecar": "Running", "cairn.connector": "Disabled", "cairn.herdr": "Running" };
  for (const [step, receiptStays] of [[undefined, false], ["begun", true], ["files", false]] as const) {
    const { paths, resume, recordPath } = await cutOff(context, step, receiptStays);
    const held = step === "begun", digest = goDigestOf(paths), pointer = { releasePaths: { releases: paths.root, recordPath } };
    runner.publishHold(paths, held ? digest : "f".repeat(64), parseGo(goBytesOf(paths), Date.now()), pointer);
    if (held) writeFileSync(decisionFile(paths, digest), '{"word":"go back","reason":"retry the restore"}');
    const after = await resume({ ...step === undefined ? { tasks: halfOff } : {}, child: (args) => { if (args[2] === "restore") rmSync(planOf(paths)); return undefined; } });
    assert.equal(after.code, 0, step);
    assert.equal(existsSync(runner.holdPath(paths, pointer)), !held, "resume clears only the restored run's hold");
    assert.deepEqual(after.children, [
      ["bin.js", "host-state", "check-restore", join(planOf(paths), "..")],
      ["bin.js", "host-state", "restore", join(planOf(paths), ".."), ...held ? ["--from-update-hold"] : []],
    ], "checks the move before stopping, then restores without --replace-changed");
    assert.deepEqual(after.events, [`stop ${cairnOnly}`, "host-state restore", `start ${allTasks}`], step);
    const receipt = receiptOf(paths);
    assert.deepEqual([receipt.outcome, receipt.restored?.at(-1)], ["ROLLED-BACK", "Cairn was started again."], step);
    assert.deepEqual([Object.values(receipt.tasks ?? {}).join(), receipt.served], [goFields().expectedTasks.map(() => "Running").join(), { served: rollback, health: "ok", accessVerification: "on" }], "as they are after the way back");
    assert.equal(receipt.earlier?.outcome, receiptStays ? "FAILED" : undefined, "the first run's result stays readable");
    assert.deepEqual([(await resume()).events, (await resume()).scripts], [[], []], "nothing is left to do at the next sign-in");
  }
});

void test("at sign-in the resume changes nothing without an unfinished restore, beside an update, or after a repair by hand", async (context) => {
  const { paths, steps } = harness(context, trackGo("cairn"));
  await runGo(paths, steps);
  const idle = fakeIo();
  assert.deepEqual([await runner.resumeRestore(paths, idle.io), idle.scripts, idle.children], [0, [], []]);
  const cases: [string, "begun" | "files" | undefined, FakeOptions, number, RegExp | undefined, boolean?][] = [
    ["an update is running", "begun", { updateState: "Running" }, 0, undefined],
    ["Cairn was started", "begun", { tasks: { "cairn.sidecar": "Running", "cairn.herdr": "Running" } }, 1, /started after the restore stopped: cairn\.sidecar\. Nothing was changed\./u],
    ["Cairn was installed", undefined, {}, 1, /installed after the restore stopped\. Nothing was changed\./u, true],
  ];
  for (const [name, step, options, code, reason, installed] of cases) {
    const { paths: cut, recordPath, resume } = await cutOff(context, step);
    if (installed === true) {
      mkdirSync(join(recordPath, ".."), { recursive: true });
      writeFileSync(recordPath, "{}");
      const old = new Date("2026-12-09T03:00:00.000Z");
      utimesSync(planOf(cut), old, old);
    }
    const after = await resume(options);
    assert.deepEqual([after.code, after.events, existsSync(planOf(cut))], [code, [], true], name);
    if (reason === undefined) assert.deepEqual(reasonsIn(cut), [], name);
    else assert.match(reasonsIn(cut).join(), reason, name);
  }
});

void test("a resumed restore that fails starts nothing, writes no receipt, and is tried again at the next sign-in", async (context) => {
  const { paths, resume } = await cutOff(context, "begun");
  for (let signIn = 0; signIn < 2; signIn += 1) {
    const after = await resume({ child: () => ({ code: 1, stdout: "", timedOut: false, stderr: "Changed since this restore stopped: config.\n" }) });
    assert.deepEqual([after.code, after.events], [1, [`stop ${cairnOnly}`, "host-state restore"]]);
  }
  assert.deepEqual(receiptsIn(paths.receipts.run), []);
  assert.equal(reasonsIn(paths).filter((reason) => reason.includes("Changed since this restore stopped: config.")).length, 2);
});
void test("a resumed restore that is refused before its first store keeps the new release, and is not tried again once that serves", async (context) => {
  for (const serves of [true, false]) {
    const blocked = { child: () => ({ code: 2, stdout: "", timedOut: false as const, stderr: `${serves ? "" : "cairn: "}Restore blocked by changes in operator-asks.\n` }) };
    const { paths, resume } = await cutOff(context, undefined);
    const after = await resume({ ...blocked, served: target, ...serves ? {} : { notStarted: "cairn.sidecar" } });
    assert.deepEqual([after.code, after.events], [1, [`stop ${cairnOnly}`, "host-state restore", `start ${cairnOnly}`]]);
    assert.equal(existsSync(planOf(paths)), !serves);
    assert.match(reasonsIn(paths).at(-1) ?? "", /Restore blocked by changes in operator-asks/u);
  }
});

void test("an update refuses while an earlier restore is unfinished, and saves nothing over it", async (context) => {
  const { paths, steps } = await cutOff(context, "begun");
  const earlier = planOf(paths);
  writeFileSync(paths.go, JSON.stringify({ ...trackGo("cairn"), nodeId: "host-b" }));
  const asked: string[] = [];
  steps.preflight = () => { asked.push("preflight"); return Promise.reject(new Error("not reached")); };
  assert.equal(await runGo(paths, steps), EXIT_CODES.REFUSED);
  assert.deepEqual([asked, existsSync(earlier)], [[], true]);
  assert.match(receiptOf(paths).reason ?? "", /^an earlier restore is unfinished: .*\.stores.restore-plan\.json$/u);
});

void test("the way back waits for a running review, and one that outlasts the wait keeps no broken host", async (context) => {
  for (const outlasts of [false, true]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo({ code: 0 }, { unhealthy: target }), preflight = steps.preflight;
    let looks = 0;
    steps.preflight = async (run) => ({ ...await preflight(run), readJudges: () => {
      if (!fake.events.includes("model-gateway close")) return undefined;
      looks += 1;
      return outlasts || looks < 10 ? { rounds: ["r1"], endsAt: 60 * 60_000 } : undefined;
    } });
    wire(steps, releaseDir, fake.io);
    await runGo(paths, steps);
    assert.equal(looks, outlasts ? 31 : 10);
    assert.deepEqual(fake.events.slice(fake.events.indexOf("model-gateway close")), ["model-gateway close", `stop ${cairnOnly}`, "host-state restore", `start ${cairnOnly}`]);
    const receipt = receiptOf(paths);
    assert.deepEqual([receipt.outcome, receipt.reviewCutOff], ["ROLLED-BACK", outlasts ? "judge round still in flight: r1" : undefined]);
  }
});

void test("every runner receipt has a fixed exit code", () => {
  assert.deepEqual(EXIT_CODES, {
    DONE: 0, DRY: 0, REFUSED: 2, FAILED: 1, "ROLLED-BACK": 1, "RESUME-UNCONFIRMED": 5, "EXTERNAL-OUTAGE": 1, "ROLLBACK-UNSAFE": 1,
  });
});

void test("a refused restore leaves the candidate installed and restarts only the stopped Cairn tasks", async (context) => {
  const cases = [
    { track: "herdr", failure: "review history", restartFails: false },
    { track: "cairn", failure: "Herdr check", restartFails: true },
  ] as const;
  for (const { track, failure, restartFails } of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo(track));
    const preflight = steps.preflight;
    if (failure === "review history") steps.preflight = async (run) => ({ ...await preflight(run),
      readReviewHistory: () => Promise.resolve({ code: 1, stdout: "", timedOut: false, stderr: "fixture read failed" }) });
    else queueHerdrReads(steps, resumeSnapshot(false), resumeSnapshot(true));
    const fake = fakeIo({ code: 0 }, {
      child: (args) => args[2] === "restore"
        ? { code: 2, stdout: "", timedOut: false, stderr: ["cairn: putting the host's state back", "Restore blocked by changes in director-inbox.entries.", "Nothing was changed.", "cairn: putting the host's state back: done", ""].join("\n") } : undefined,
    });
    const read = fake.io.loopbackRead;
    fake.io.loopbackRead = async (configPath) => {
      const served = await read(configPath);
      return restartFails && fake.events.includes("host-state restore") ? { ...served, health: "unhealthy" } : served;
    };
    fake.io.releasePaths = { releases: currentNames(paths, releaseDir), recordPath: join(paths.root, "install-record.json") };
    wire(steps, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), 1, failure);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, restartFails ? "FAILED" : "ROLLBACK-UNSAFE", failure);
    assert.match(receipt.reason ?? "", failure === "review history" ? /review history/u : /Herdr PID changed/u);
    assert.match(receipt.reason ?? "", /host-state restore exited 2: Restore blocked by changes in director-inbox\.entries\. Nothing was changed\.$/u);
    const tasks = goFields().expectedTasks.filter((name) => name !== "cairn.herdr").join(",");
    assert.deepEqual(fake.events.slice(fake.events.indexOf("host-state restore") - 1), [`stop ${tasks}`, "host-state restore", `start ${tasks}`]);
    assert.equal(receipt.rollbackRestart?.healthy, !restartFails);
    assert.equal(receipt.rollbackRestart?.problem, restartFails ? "served stamp or health is wrong" : undefined);
  }
});

void test("the way back goes on over a task that the failed install left off or took away", async (context) => {
  for (const state of ["Disabled", "Gone"]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo({ code: 1 }, { child: (args) => {
      if (args[1] === "install") Object.assign(tasks, { "cairn.connector": state });
      return undefined;
    } }), tasks: Record<string, string> = {}, powershell = fake.io.powershell;
    fake.io.powershell = async (script, env, timeout) => {
      const answer = await powershell(script, env, timeout) as { tasks: Record<string, string> };
      return env.CAIRN_RUNNER_STOP === undefined ? answer : { tasks: { ...answer.tasks, ...tasks } };
    };
    wire(steps, releaseDir, fake.io);
    await runGo(paths, steps);
    assert.deepEqual([receiptOf(paths).outcome, fake.events.slice(-2)], ["ROLLED-BACK", ["host-state restore", `start ${cairnOnly}`]], state);
  }
});

void test("after a failed restore the new release starts again only when nothing was changed", async (context) => {
  const cases: [string, { code: number | null; timedOut?: true; plan?: true; link: "new" | "old" | "none" }, boolean][] = [
    ["somebody wrote since", { code: 2, link: "new" }, true],
    ["somebody wrote since, but the install went back to the old release", { code: 2, link: "old" }, false],
    ["somebody wrote since, over an earlier run", { code: 2, plan: true, link: "old" }, false],
    ["a store that cannot be compared", { code: 1, link: "new" }, true],
    ["out of time before the first change", { code: null, timedOut: true, link: "new" }, true],
    ["the first change was made", { code: 1, plan: true, link: "new" }, false],
    ["everything is back, and only the end failed", { code: 1, link: "old" }, false],
    ["the link cannot be read", { code: 1, link: "none" }, false],
  ];
  for (const [name, { code, timedOut = false, plan = false, link }, starts] of cases) {
    const { paths, steps, releaseDir, neighbour } = harness(context, trackGo("cairn"));
    const releases = join(paths.root, "releases");
    mkdirSync(releases, { recursive: true });
    const fake = fakeIo({ code: 0 }, { unhealthy: target, child: (args) => {
      if (args[2] !== "restore") return undefined;
      if (plan) writeFileSync(planOf(paths), "{}");
      if (link !== "none") currentNames(paths, link === "new" ? releaseDir : neighbour);
      return { code, stdout: "", timedOut, stderr: "Cannot compare the tracked-work store.\n" };
    } });
    fake.io.releasePaths = { releases, recordPath: join(paths.root, "state", "install-record.json") };
    wire(steps, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), 1, name);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, "FAILED", name);
    assert.match(receipt.reason ?? "", /Cannot compare the tracked-work store/u, name);
    assert.equal(receipt.rollbackRestart !== undefined, starts, name);
    assert.equal(fake.events.at(-1), starts ? `start ${cairnOnly}` : "host-state restore", name);
  }
});

void test("a rollback that fails or runs out of time ends FAILED with its step named and the backup in the receipt, never ROLLED-BACK", async (context) => {
  const cases: [string, FakeOptions, RegExp][] = [
    ["the rollback is not served healthy", { unhealthy: target, notStarted: "cairn.tunnel" }, /; rollback failed at rollback-start: tasks not Running: cairn\.tunnel$/u],
    ["no time is left when the rollback starts", { unhealthy: target, left: () => 0 }, /; rollback failed at rollback-check: no time left$/u],
  ];
  for (const [name, options, reason] of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo({ code: 0 }, options);
    wire(steps, releaseDir, fake.io);
    const real = steps.rollBack;
    if (options.left !== undefined) steps.rollBack = (run, ...rest) => real({ ...run, left: options.left! }, ...rest);
    assert.equal(await runGo(paths, steps), 1, name);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, "FAILED", name);
    assert.match(receipt.reason ?? "", reason, name);
    assert.equal(receipt.storeBackup?.path, join(paths.owned, `${goDigestOf(paths)}.stores`), name);
  }
});

void test("a working agent passes the cairn track, and its Herdr snapshots before and after go in the receipt", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  const preflight = steps.preflight;
  let gated = false;
  steps.preflight = async (run) => ({ ...await preflight(run), readAgents: () => { gated = true; return Promise.resolve(["agent darkroom on w01:p1 is working"]); } });
  steps.deploy = (run, checked, bin) => deploy(run, checked, bin, releaseDir, fakeIo().io);
  assert.equal(await runGo(paths, steps), 0);
  assert.equal(gated, false, "the idle-agent gate never runs on the cairn track");
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "DONE");
  assert.deepEqual(receipt.herdrBefore, JSON.parse(JSON.stringify(herdrSnapshot())));
  assert.deepEqual(receipt.herdrAfter, JSON.parse(JSON.stringify(herdrSnapshot())));
  assert.deepEqual(receipt.herdrChanges, []);
});

void test("on the cairn track a changed Herdr rolls the run back by name, and an unreadable after-read is a failure too", async (context) => {
  const cases: [string, () => Promise<HerdrSnapshot>, RegExp][] = [
    ["a new PID", () => Promise.resolve(herdrSnapshot({ pid: 5678 })), /^Herdr PID changed 1234 -> 5678$/u],
    ["a new CreationDate under the same PID", () => Promise.resolve(herdrSnapshot({ createdAt: "2026-12-12T09:05:00.0000000Z" })), /^Herdr CreationDate changed/u],
    ["a pane gone", () => Promise.resolve(herdrSnapshot({ agents: [] })), /^pane w01:p1 \(darkroom\) is gone after the switch$/u],
    ["no Herdr in the job", () => Promise.reject(new Refused("Herdr identity: 0 job members run the launcher's Herdr (2 members)")), /^Herdr after the switch is unreadable: Herdr identity: 0 job members/u],
    ["two Herdr processes in the job", () => Promise.reject(new Refused("Herdr identity: 2 job members run the launcher's Herdr (3 members)")), /unreadable: Herdr identity: 2 job members/u],
    ["the agent list unreadable", () => Promise.reject(new Refused("Herdr agent list is unreadable")), /unreadable: Herdr agent list is unreadable$/u],
  ];
  for (const [name, after, reason] of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const preflight = steps.preflight;
    let reads = 0;
    steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => (++reads === 1 ? Promise.resolve(herdrSnapshot()) : after()) });
    steps.deploy = (run, checked, bin) => deploy(run, checked, bin, releaseDir, fakeIo().io);
    assert.equal(await runGo(paths, steps), 1, name);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK", name);
    assert.match(receiptOf(paths).reason ?? "", reason, name);
  }
});

void test("a cairn-track snapshot that cannot be read before the line refuses with nothing changed", async (context) => {
  for (const [name, readHerdr] of [["an unreadable snapshot", () => Promise.reject(new Refused("Herdr identity: 0 job members run the launcher's Herdr (0 members)"))],
    ["no snapshot reader", undefined]] as const) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const preflight = steps.preflight;
    steps.preflight = async (run) => {
      const checked = { ...await preflight(run) };
      delete checked.readHerdr;
      return readHerdr === undefined ? checked : { ...checked, readHerdr };
    };
    let deployed = false;
    steps.deploy = () => { deployed = true; return Promise.resolve(); };
    assert.equal(await runGo(paths, steps), 2, name);
    assert.equal(deployed, false, name);
    assert.equal(existsSync(releaseDir), false, name);
    assert.equal(stepsIn(paths.receipts.run).includes("crossing"), false, name);
  }
});

void test("after a failure past the line, the cairn track appends Herdr's drift to the first failure and never replaces it", async (context) => {
  const { paths, steps } = harness(context, trackGo("cairn"));
  const preflight = steps.preflight;
  let reads = 0;
  steps.preflight = async (run) => ({ ...await preflight(run), readHerdr: () => Promise.resolve(herdrSnapshot(++reads === 1 ? {} : { pid: 5678 })) });
  steps.deploy = () => Promise.reject(new Error("tasks not Running: cairn.sidecar"));
  assert.equal(await runGo(paths, steps), 1);
  assert.equal(receiptOf(paths).reason, "tasks not Running: cairn.sidecar; Herdr PID changed 1234 -> 5678");
  const { paths: quiet, steps: quietSteps } = harness(context, trackGo("cairn"));
  const quietPreflight = quietSteps.preflight;
  let quietReads = 0;
  quietSteps.preflight = async (run) => ({ ...await quietPreflight(run), readHerdr: () => (++quietReads === 1 ? Promise.resolve(herdrSnapshot()) : Promise.reject(new Error("PowerShell read exited null after its timeout"))) });
  quietSteps.deploy = () => Promise.reject(new Error("install exited 1"));
  assert.equal(await runGo(quiet, quietSteps), 1);
  assert.equal(receiptOf(quiet).reason, "install exited 1; Herdr after the switch is unreadable: PowerShell read exited null after its timeout");
});

void test("a coded refusal restarts directly only when all host fingerprints match", async (context) => {
  for (const [name, change, health, users, code, outcome, retained] of [
    ["held matching", "", "", 0, 2, "REFUSED", false],
    ["matching with a process user", "", "", 1, 2, "REFUSED", true],
    ["wrong served release", "", target, 0, 1, "FAILED", true],
    ["held wrong served release", "", target, 0, 1, "ROLLBACK-UNSAFE", true],
    ["restart throws", "", "throw", 0, 1, "FAILED", true],
    ["existing intended release", "pending", "", 0, 1, "ROLLED-BACK", false],
    ["herdr track", "herdr", "", 0, 1, "ROLLED-BACK", false],
    ["changed config", "config", "", 0, 1, "ROLLED-BACK", false],
    ["changed record", "record", "", 0, 1, "ROLLED-BACK", false],
    ["changed current", "current", "", 0, 1, "ROLLED-BACK", false],
    ["changed task", "task", "", 0, 1, "ROLLED-BACK", false],
    ["the install record still references the candidate", "reference", "", 0, 1, "ROLLED-BACK", true],
    ["unreadable fingerprint", "missing", "", 0, 1, "ROLLED-BACK", false],
    ["the restore fails after a coded refusal", "rollback", "", 0, 1, "FAILED", true],
    ["the restore fails after an uncoded failure", "uncoded", "", 0, 1, "FAILED", true],
  ] as const) {
    const { paths, steps, releaseDir, neighbour } = harness(context, trackGo(change === "herdr" ? "herdr" : "cairn"));
    const configPath = join(paths.root, "config.json");
    const recordPath = join(paths.root, "install-record.json");
    const releases = join(paths.root, "stage");
    const current = join(releases, "current");
    const junction = process.platform === "win32" ? "junction" : "dir";
    writeFileSync(configPath, "{}");
    writeFileSync(recordPath, JSON.stringify({ releaseLink: { intended: change === "pending" ? "pending" : null } }));
    symlinkSync(neighbour, current, junction);
    const preflight = steps.preflight;
    steps.preflight = async (run) => ({ ...await preflight(run), configPath });
    let taskXml = "<Task></Task>";
    const fake = fakeIo({ code: 0 }, {
      releaseUsers: users, ...(health === target ? { served: health } : {}),
      ...(health === "throw" ? { startFails: new Error("task start failed") } : {}),
      child: (args) => {
        if (args[2] === "restore" && ["rollback", "uncoded"].includes(change)) return { code: 1, stdout: "", timedOut: false };
        if (args[1] !== "install") return undefined;
        if (change === "config" || change === "rollback") writeFileSync(configPath, '{"changed":true}');
        if (change === "record") writeFileSync(recordPath, '{"releaseLink":{"intended":"pending"}}');
        if (change === "reference") writeFileSync(recordPath, JSON.stringify({ releaseLink: { intended: releaseDir } }));
        if (change === "current") {
          rmSync(current);
          mkdirSync(paths.owned, { recursive: true });
          symlinkSync(paths.owned, current, junction);
        }
        if (change === "task") taskXml = "<Task><Description>café</Description></Task>";
        if (change === "missing") rmSync(configPath);
        return { code: 1, stdout: "", timedOut: false, stderr: change === "uncoded" ? "" : coded };
      },
    });
    const shell = fake.io.powershell;
    const io = {
      ...fake.io, releasePaths: { releases, recordPath },
      powershell: (script: string, env: Record<string, string>, timeout: number) => {
        if (env.CAIRN_RUNNER_EXPORT === undefined) return shell(script, env, timeout);
        fake.events.push("export tasks");
        return Promise.resolve({ definitions: Object.fromEntries(env.CAIRN_RUNNER_EXPORT.split(",").map((task) => [task, Buffer.from(taskXml.replace("</Task>", `<Settings><Enabled>${!fake.events.some((event) => event.startsWith("stop ")) || task === "cairn.herdr"}</Enabled></Settings></Task>`)).toString("base64")])) });
      },
    };
    const held = name.startsWith("held ");
    wire(steps, releaseDir, io, held);
    assert.equal(await runGo(paths, steps, undefined, { locked: held, io }), code, name);
    const receipt = receiptOf(paths);
    assert.equal(existsSync(runner.holdPath(paths, io)), outcome === "ROLLBACK-UNSAFE");
    assert.equal(receipt.outcome, outcome, name);
    assert.equal(existsSync(releaseDir), retained, name);
    const ran = stepsIn(paths.receipts.run);
    assert.equal(ran.includes("refused-restart"), change === "", name);
    assert.equal(ran.includes("rollback-restore"), change !== "", name);
    assert.equal(fake.started() !== undefined, change === "" || outcome === "ROLLED-BACK", name);
    assert.notEqual(receipt.hostBeforeInstall, undefined, name);
    if (change === "") {
      assert.deepEqual(receipt.hostAfterRefusal, receipt.hostBeforeInstall, name);
      assert.equal(fake.events[0], "export tasks", name);
      assert.equal(fake.started()?.env.CAIRN_RUNNER_START, "cairn.relay,cairn.sidecar,cairn.connector,cairn.tunnel", name);
    }
    if (change === "reference") assert.equal(receipt.refusedRelease?.reason, "the host install record names it");
    const skipReasons = new Map([
      ["pending", "install record already had an intended release"],
      ["herdr", "direct refusal restart only applies to cairn track"],
    ]);
    if (change !== "" && change !== "uncoded") {
      assert.ok(receipt.reason?.includes(`refused restart skipped: ${skipReasons.get(change) ?? "host fingerprint"}`), name);
    }
    if (outcome === "FAILED") {
      assert.equal(receipt.refusedRelease, undefined, name);
      assert.match(receipt.reason ?? "", /refused-restart: (served stamp or health is wrong|task start failed)|host-state restore exited 1/u, name);
    }
  }
});

void test("a refused installer defers settlement while its restart job is busy", async (context) => {
  for (const unreadable of [false, true]) {
    const { paths, steps, releaseDir, neighbour } = harness(context, trackGo("cairn"));
    const { io } = fakeIo({ code: 1, stderr: coded }), digest = goDigestOf(paths), configPath = join(paths.root, "config.json");
    io.releasePaths = { releases: dirname(releaseDir), recordPath: configPath };
    writeFileSync(configPath, "{}");
    symlinkSync(neighbour, join(dirname(releaseDir), "current"), process.platform === "win32" ? "junction" : "dir");
    const shell = io.powershell, preflight = steps.preflight;
    steps.preflight = async (run) => ({ ...await preflight(run), configPath });
    let reads = 0;
    io.powershell = (script, env, timeout) => {
      if (env.CAIRN_RUNNER_EXPORT !== undefined) return Promise.resolve({
        definitions: Object.fromEntries(env.CAIRN_RUNNER_EXPORT.split(",").map((task) => [task, Buffer.from("<Task></Task>").toString("base64")])),
      });
      if (env.CAIRN_RUNNER_START !== undefined) {
        recordTimedOutChild(paths, digest, io.now());
        return runner.runUpdateChild({ paths, digest }, io, "never started", [], 1_000, {});
      }
      if (env.CAIRN_DEPLOY_JOB !== undefined) {
        reads += 1;
        if (unreadable && reads > 1) return Promise.reject(new Error("refused restart job unreadable"));
        return Promise.resolve({ active: reads === 1 ? 1 : 0 });
      }
      return shell(script, env, timeout);
    };
    wire(steps, releaseDir, io, true);
    const finish = runGo(paths, steps, { ...io, now: Date.now }, { locked: true, io });
    if (unreadable) await assert.rejects(finish, /refused restart job unreadable/u);
    else assert.equal(await finish, 0);
    assert.ok(reads > 1);
    assert.equal(existsSync(runner.runResultPath(paths, digest)), false);
    assert.partialDeepStrictEqual(JSON.parse(readFileSync(runner.runJournalPath(paths, digest), "utf8")) as unknown, { end: null });
  }
});

void test("install's coded Herdr refusal rolls back with the coded line first, restores before it frees the target, and a herdr-track rerun can unpack it", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  const fake = fakeIo({ code: 0 }, { child: (args) => (args[0] === "bin.js" && args[1] === "install" ? { code: 1, stdout: "", timedOut: false, stderr: `${coded}\n` } : undefined) });
  steps.unpack = () => { mkdirSync(freshReleaseFolder(releaseDir), { recursive: true }); return Promise.resolve({ releaseDir, bin: "bin.js" }); };
  wire(steps, releaseDir, fake.io);
  let restoredWithTarget = false;
  const restoring = fake.io.runChild;
  fake.io.runChild = (file, args, ...rest) => { if (args.includes("restore")) restoredWithTarget = existsSync(releaseDir); return restoring(file, args, ...rest); };
  assert.equal(await runGo(paths, steps), 1);
  const receipt = receiptOf(paths);
  assert.equal(receipt.outcome, "ROLLED-BACK");
  assert.equal(receipt.reason?.startsWith(`${coded}; install exited 1; a release that changes Herdr needs --track herdr`), true, receipt.reason);
  assert.deepEqual(receipt.installRefusal, { code: "herdr-change-needs-herdr-track", cause: "definition-changed" });
  assert.equal(restoredWithTarget, true, "the restore runs while the target release is still there");
  assert.deepEqual(fake.events.slice(fake.events.indexOf("install --role") + 1), ["model-gateway close", "stop cairn.relay,cairn.sidecar,cairn.connector,cairn.tunnel", "host-state restore",
    "start cairn.relay,cairn.sidecar,cairn.connector,cairn.tunnel"], "the only start after the refused install is the rollback's");
  assert.deepEqual(receipt.refusedRelease, { path: releaseDir, removed: true });
  assert.equal(existsSync(releaseDir), false);
  writeFileSync(paths.go, JSON.stringify(trackGo("herdr")));
  const rerun = fakeIo();
  wire(steps, releaseDir, rerun.io);
  assert.equal(await runGo(paths, steps), 0, "the herdr-track rerun of the same target unpacks and finishes");
  assert.equal(rerun.children.find((args) => args[1] === "install")?.includes("--restart-herdr"), true);
});

void test("a refused target is kept when a process still names it or the process read fails, and an uncoded exit stays plain", async (context) => {
  const cases: [string, ReturnType<typeof fakeIo>, string | undefined][] = [
    ["a process names it", fakeIo({ code: 1, stderr: coded }, { releaseUsers: 1 }), "1 processes name it"],
    ["the process read fails", fakeIo({ code: 1, stderr: coded }, { releaseUsers: new Error("PowerShell read exited 1") }), "process read failed: PowerShell read exited 1"],
    ["an exit without the coded line", fakeIo({ code: 1, stderr: "cairn: something else\n" }), undefined],
    ["the code later in a line", fakeIo({ code: 1, stderr: `cairn: ${coded}\n` }), undefined],
  ];
  for (const [name, fake, kept] of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    wire(steps, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), 1, name);
    const receipt = receiptOf(paths);
    assert.equal(existsSync(releaseDir), true, name);
    if (kept === undefined) {
      assert.match(receipt.reason ?? "", /^install exited 1/u, name);
      assert.equal(receipt.installRefusal, undefined, name);
    } else assert.deepEqual(receipt.refusedRelease, { path: releaseDir, removed: false, reason: kept }, name);
  }
});

void test("install exits 3 and 4 wrote the host, so the run rolls back with the exit's meaning and the target starts nothing", async (context) => {
  const cases: [number, string][] = [
    [3, "install exited 3 (installed, but notifications are unconfirmed)"],
    [4, "install exited 4 (installed, but corpus registration failed)"],
  ];
  for (const [code, reason] of cases) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
    const fake = fakeIo({ code, stderr: "Install written; Claude registration failed.\n" });
    steps.deploy = (run, checked, bin) => deploy(run, checked, bin, releaseDir, fake.io);
    assert.equal(await runGo(paths, steps), 1, `exit ${String(code)}`);
    const receipt = receiptOf(paths);
    assert.equal(receipt.outcome, "ROLLED-BACK", `exit ${String(code)}`);
    assert.equal(receipt.reason?.startsWith(reason), true, receipt.reason);
    assert.equal(fake.started(), undefined, `exit ${String(code)} starts nothing`);
  }
});

void test("the refusal literal and line shape are the product's HERDR_CONSENT_CODE and codedReason", async () => {
  const { HERDR_CONSENT_CODE } = await import("../packages/cli/src/install-shared-types.ts");
  const { codedReason } = await import("../packages/cli/src/herdr-consent-text.ts");
  for (const cause of ["definition-changed", "not-running", "legacy-removal"] as const) {
    const line = codedReason({ code: HERDR_CONSENT_CODE, cause }, "cairn: Herdr would restart.");
    assert.deepEqual(installRefusal(`${line}\r\nmore\n`), { code: HERDR_CONSENT_CODE, cause, line });
  }
  assert.equal(installRefusal("cairn: plain refusal\n"), undefined);
});

void test("a target whose installer does not take --restart-herdr refuses before the line", () => {
  assert.equal(consentProblem({ code: 0, stdout: "usage:\n  cairn install --role host [--overwrite] [--restart-herdr]\n" }), undefined);
  assert.match(consentProblem({ code: 0, stdout: "usage:\n  cairn install --role host [--overwrite]\n" }) ?? "", /does not take --restart-herdr/u);
  assert.match(consentProblem({ code: 1, stdout: "--restart-herdr" }) ?? "", /does not take/u);
  assert.match(consentProblem({ code: 0, stdout: "" }) ?? "", /does not take/u);
  const usage = readFileSync(new URL("../packages/cli/src/cli-main.ts", import.meta.url), "utf8");
  assert.match(usage, /" {2}cairn install --role host [^\n"]*\[--restart-herdr\][^\n"]*",/u, "the current CLI's --help names the flag");
});

void test("agent rows are validated: a pane id each and no repeated pane, a name is optional, and an empty list is a reading", () => {
  const listing = (agents: unknown) => JSON.stringify({ result: { agents } });
  assert.deepEqual(parseAgents(listing([])), []);
  assert.deepEqual(parseAgents(listing([{ name: "a", pane_id: "p1", agent_status: "idle", terminal_id: "t1", agent_session: null }])),
    [{ name: "a", pane: "p1", status: "idle", sessionId: undefined, terminalId: "t1" }]);
  assert.deepEqual(parseAgents(listing([{ pane_id: "p1" }, { name: null, pane_id: "p2" }])).map((agent) => [agent.name, agent.pane]), [[null, "p1"], [null, "p2"]]);
  for (const [name, output] of [["no pane id", listing([{ name: "a" }])], ["a numeric name", listing([{ name: 1, pane_id: "p1" }])], ["a numeric pane", listing([{ name: "a", pane_id: 1 }])], ["a null row", listing([null])],
    ["a repeated pane", listing([{ name: "a", pane_id: "p1" }, { name: "b", pane_id: "p1" }])], ["not JSON", "herdr: no server"], ["null", "null"], ["no agents", listing(undefined)]]) {
    assert.throws(() => parseAgents(output!), Refused, name);
  }
});

void test("Herdr drift fails on a changed process or a lost pane and records status, name, session and new panes", () => {
  const before = herdrSnapshot({ agents: [{ name: "darkroom", pane: "w01:p1", sessionId: "s-1", status: "working", terminalId: "t-1" }, { name: "ledger", pane: "w01:p2", sessionId: undefined, status: "idle", terminalId: undefined }] });
  assert.deepEqual(herdrDrift(before, before), { failures: [], changes: [] });
  assert.deepEqual(herdrDrift(before, { ...before, agents: [
    { name: "darkroom-2", pane: "w01:p1", sessionId: "s-2", status: "done", terminalId: "t-1" }, { name: "ledger", pane: "w01:p2", sessionId: undefined, status: "idle", terminalId: undefined },
    { name: "scout", pane: "w02:p1", sessionId: undefined, status: "working", terminalId: undefined }] }), {
    failures: [], changes: ["pane w01:p1 status working -> done", "pane w01:p1 name darkroom -> darkroom-2", "pane w01:p1 session s-1 -> s-2", "new pane w02:p1 (scout)"],
  });
  const unnamed = { ...before, agents: before.agents.map((agent) => ({ ...agent, name: null })) };
  assert.deepEqual(herdrDrift(before, unnamed), { failures: [], changes: ["pane w01:p1 name darkroom -> unnamed", "pane w01:p2 name ledger -> unnamed"] });
  assert.deepEqual(herdrDrift(unnamed, unnamed), { failures: [], changes: [] });
  assert.deepEqual(herdrDrift(unnamed, { ...unnamed, agents: [{ ...unnamed.agents[0]!, status: "done" }, { ...unnamed.agents[1]!, pane: "w02:p1" }] }), {
    failures: ["pane w01:p2 (unnamed) is gone after the switch"], changes: ["pane w01:p1 status working -> done", "new pane w02:p1 (unnamed)"],
  });
  assert.deepEqual(herdrDrift(before, { ...before, pid: 5678 }).failures, ["Herdr PID changed 1234 -> 5678"]);
  assert.deepEqual(herdrDrift(before, { ...before, createdAt: "later" }).failures, ["Herdr CreationDate changed 2026-12-12T09:00:00.0000000Z -> later"]);
  assert.deepEqual(herdrDrift(before, { ...before, agents: before.agents.slice(1) }).failures, ["pane w01:p1 (darkroom) is gone after the switch"]);
  assert.deepEqual(herdrDrift(before, { ...before, agents: [{ ...before.agents[0]!, terminalId: "t-9" }, before.agents[1]!] }).failures, ["pane w01:p1 (darkroom) is gone after the switch"], "a pane id reused by another terminal is not the same pane");
  assert.deepEqual(herdrDrift(before, { error: "Herdr agent list timed out" }).failures, ["Herdr after the switch is unreadable: Herdr agent list timed out"]);
});

const herdrExe = String.raw`D:\Profiles\op\AppData\Local\Cairn\tools\herdr-0.9.5\herdr.exe`;
const member = (pid: number, change: Record<string, unknown> = {}) => ({ pid, parentPid: 1, executablePath: herdrExe, commandLine: `"${herdrExe}" server`, createdAt: `2026-12-12T09:00:0${String(pid % 10)}.0000000Z`, ...change });
const launcherShell = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;

void test("Cairn's Herdr is the one job member running the launcher's program and arguments, listed in both job reads", () => {
  const expected = { program: herdrExe, arguments: ["server"] };
  const shell = member(10, { executablePath: launcherShell, commandLine: `"${launcherShell}" -NoProfile -File C:\\launcher.ps1` });
  const reading = (processes: unknown[], first = processes.map((entry) => (entry as { pid: number }).pid), second = first) => ({ job: "present", first, second, processes });
  assert.deepEqual(herdrIdentity(reading([shell, member(21)]), expected), { pid: 21, createdAt: "2026-12-12T09:00:01.0000000Z" });
  assert.equal(herdrIdentity(reading([member(21, { executablePath: herdrExe.toUpperCase().replaceAll("\\", "/") })]), expected).pid, 21, "case and separators do not matter");
  assert.equal(herdrIdentity(reading([member(21), member(22)], [21, 22], [21]), expected).pid, 21, "a pid in only one listing joined or left mid-read");
  const conhost = String.raw`C:\Windows\System32\conhost.exe`;
  assert.equal(herdrIdentity(reading([member(21), member(23, { executablePath: "", commandLine: `${conhost} 0x4` }), member(24, { executablePath: conhost, commandLine: "" })]), expected).pid, 21,
    "an unreadable member whose readable half names another program cannot be Herdr");
  const refused: [string, unknown, RegExp][] = [
    ["no job", { job: "absent" }, /job does not exist \(0 members\)/u],
    ["no member runs Herdr", reading([shell]), /^Herdr identity: 0 job members run the launcher's Herdr with its arguments, not 1 \(0 herdr\.exe seen, 1 in the job, 0 with an unreadable path or command line\)$/u],
    ["two members run Herdr", reading([member(21), member(22)]), /2 job members .* \(2 herdr\.exe seen, 2 in the job, 0 with/u],
    ["a member with no path or command line", reading([member(21), member(22, { executablePath: "", commandLine: "" })]), /^Herdr identity: a job member that could be the Herdr server is unreadable \(1 herdr\.exe seen, 2 in the job, 1 with an unreadable path or command line\)$/u],
    ["a member with no path whose command line names Herdr", reading([member(21), member(22, { executablePath: "", commandLine: "herdr server" })]), /could be the Herdr server is unreadable/u],
    ["the launcher's program with no command line", reading([member(21), member(22, { commandLine: "" })]), /could be the Herdr server is unreadable \(2 herdr\.exe seen, 2 in the job, 1 with/u],
    ["only unreadable members", reading([member(22, { executablePath: "", commandLine: "" })]), /could be the Herdr server is unreadable \(0 herdr\.exe seen, 1 in the job, 1 with/u],
    ["other arguments", reading([member(21, { commandLine: `"${herdrExe}" server --debug` })]), /0 job members/u],
    ["another program", reading([member(21, { executablePath: String.raw`D:\other\herdr.exe` })]), /0 job members/u],
    ["an undescribed member", reading([member(21)], [21, 22]), /left 1 of its 2 members undescribed/u],
    ["a member without a CreationDate field", reading([member(21, { createdAt: undefined })]), /description did not parse/u],
    ["an empty CreationDate", reading([member(21, { createdAt: "" })]), /no CreationDate/u],
    ["a malformed reading", { job: "present", first: "21" }, /did not parse/u],
    ["nothing", null, /did not parse/u],
  ];
  for (const [name, value, reason] of refused) assert.throws(() => herdrIdentity(value, expected), (error: unknown) => error instanceof Refused && reason.test(error.message), name);
});

void test("a snapshot reads Herdr's identity around the agent list and refuses when Herdr changes between them", async () => {
  const expected = { program: herdrExe, arguments: ["server"] };
  const agents = parseAgents(JSON.stringify({ result: { agents: [{ name: "darkroom", pane_id: "w01:p1", agent_status: "working" }] } }));
  const readings = (...pids: number[]) => {
    const calls: number[] = [];
    const shell: PowerShell = (_script, _env, timeoutMs) => { calls.push(timeoutMs); const pid = pids.shift()!; return Promise.resolve({ job: "present", first: [pid], second: [pid], processes: [member(pid)] }); };
    return { shell, calls };
  };
  const steady = readings(21, 21);
  const shell = { pane_id: "w01:p2", terminal_id: "shell-terminal" };
  const list = () => Promise.resolve(JSON.stringify({ result: { panes: [shell] } }));
  assert.deepEqual(await herdrReader(steady.shell, () => Promise.resolve(agents), expected, (ceiling) => ceiling, list)(), {
    pid: 21, createdAt: "2026-12-12T09:00:01.0000000Z", agents, panes: [{ pane: shell.pane_id, terminalId: shell.terminal_id }],
  });
  const duplicates = () => Promise.resolve(JSON.stringify({ result: { panes: [shell, shell] } }));
  await assert.rejects(herdrReader(readings(21, 21).shell, () => Promise.resolve(agents), expected, (ceiling) => ceiling, duplicates)(), /invalid terminal identity/u);
  assert.deepEqual(steady.calls, [30_000, 30_000], "each job read runs under its own ceiling");
  await assert.rejects(herdrReader(readings(21, 22).shell, () => Promise.resolve(agents), expected, (ceiling) => ceiling)(), /Herdr changed during the agent read: PID 21 -> 22/u);
  await assert.rejects(herdrReader(() => Promise.reject(new Error("PowerShell read exited 1")), () => Promise.resolve(agents), expected, (ceiling) => ceiling)(),
    (error: unknown) => error instanceof Refused && /job read failed: PowerShell read exited 1/u.test(error.message));
  const listed = (result: ChildResult) => agentLister(() => Promise.resolve(result), "herdr.exe", "sock", (ceiling) => ceiling)();
  await assert.rejects(listed({ code: null, stdout: "", timedOut: true }), /timed out/u);
  await assert.rejects(listed({ code: 1, stdout: "", timedOut: false }), /unreadable/u);
  assert.deepEqual(await listed({ code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false }), []);
});

void test("the runner's command line split matches the product's CommandLineToArgvW copy", async () => {
  const { windowsCommandLineArguments } = await import("../packages/host-service/src/windows-job.ts");
  const samples = ["", "herdr.exe", `"${herdrExe}" server`, String.raw`"C:\a b\x.exe" "one two" three`, String.raw`x.exe a\\"b c" d\"e`, String.raw`x.exe a\\\"b "c\\" d`,
    "x.exe\t a  \t b", String.raw`x.exe "unterminated arg`, String.raw`"x.exe`, String.raw`x.exe a\b\c \\server\share`, String.raw`x.exe "" ""`, String.raw`x.exe "a""b"`];
  for (let seed = 0; seed < 200; seed += 1) samples.push(Array.from({ length: 12 }, (_, index) => ` "\\ab\t`[(seed * 7 + index * 13 + seed * index) % 7]).join(""));
  for (const sample of samples) assert.deepEqual(windowsArguments(sample), windowsCommandLineArguments(sample), JSON.stringify(sample));
});

void test("the runner's job read is the product's List and list-describe-list read, CreationDate included", () => {
  const product = readFileSync(new URL("../packages/host-service/src/windows-job.ts", import.meta.url), "utf8");
  const runner = readFileSync(new URL("./host-deploy-runner.mts", import.meta.url), "utf8");
  const listMethod = (source: string): string => {
    const start = source.indexOf("  const int ProcessIdListClass = 3");
    assert.notEqual(start, -1, "the List method is present");
    return source.slice(start, source.indexOf("\n  }\n", start));
  };
  assert.equal(listMethod(runner), listMethod(product), "the runner's List method is the product's");
  const describe = (source: string): string => source.split("\n").find((line) => line.trimStart().startsWith("$described = @(Get-CimInstance"))!.trim();
  assert.equal(describe(runner), describe(product));
  const order = (source: string): number[] => ["$first = @(", "$described = @()", "$second = @("].map((marker) => {
    const at = source.indexOf(marker, source.indexOf("$job"));
    assert.notEqual(at, -1, `${marker} is present`);
    return at;
  });
  for (const source of [product, runner]) assert.deepEqual([...order(source)].sort((left, right) => left - right), order(source), "list, describe, list");
});

void test("the launcher's arguments are read only from one line exactly as the product's quote() writes it", async () => {
  // recorded-arguments.ts writes this line as `$programArguments = @(${argumentList.map(quote).join(", ")})`.
  const { quote } = await import("../packages/host-service/src/windows-powershell.ts");
  const launcherArgumentsLine = (argumentList: string[]): string => `$programArguments = @(${argumentList.map(quote).join(", ")})`;
  assert.match(readFileSync(new URL("../packages/host-service/src/recorded-arguments.ts", import.meta.url), "utf8"), /return `\$programArguments = @\(\$\{argumentList\.map\(quote\)\.join\(", "\)\}\)`;/u);
  const base = String.raw`$program = 'C:\h\herdr.exe'` + "\r\n" + String.raw`$env:HERDR_SOCKET_PATH = 'C:\h\herdr.sock'` + "\r\n";
  for (const argumentList of [["server"], [], ["server", "--name", "O'Neil"], ["a, b", "c"]]) {
    assert.deepEqual(herdrFromLauncher(`${base}${launcherArgumentsLine(argumentList)}`).programArguments, argumentList);
  }
  for (const line of ["$programArguments = @('server'", "$programArguments = @('server','x')", "$programArguments = @(server)", ""]) {
    assert.throws(() => herdrFromLauncher(`${base}${line}`), /no readable \$programArguments/u, line);
  }
  assert.throws(() => herdrFromLauncher(`${base}$programArguments = @('a')\r\n$programArguments = @('b')`), /no readable \$programArguments/u, "a repeated line");
});

void test("the update program waits for a first answer as long as the installer does", () => {
  assert.equal(runner.FIRST_ANSWER_CEILING_MS, FIRST_ANSWER_CEILING_MS);
});

void test("a first answer may be slow, and one that is no use is refused with what happened and its times", async (context) => {
  const version = { code: 0, stdout: `cairn ${target}\n`, seconds: 40 };
  const help = { code: 0, stdout: `usage:\n  cairn install --role host [--restart-herdr] [--check] [--write-host-state <absolute path>] [--expect-host-state <absolute path>]\n  cairn host-state save <new absolute folder>\n  cairn host-state restore <saved folder>\n${canaryHelp}`, seconds: 100 };
  const crash = { code: 1, stdout: "", stderr: "file.js:1\n\nError: Cannot find module 'x'\n", seconds: 40 };
  const all = ["target --version", "target --help"], late = "no answer within the 300 s for all first answers", crashed = "exited 1: Error: Cannot find module 'x'";
  const cases: [string, Partial<Record<string, typeof crash | typeof version>>, string | undefined, string[]][] = [
    ["slow and good", {}, undefined, all],
    ["no version in time", { "target --version": { ...version, seconds: 301 } }, `target --version: ${late}`, all.slice(0, 1)],
    ["a crash", { "target --version": crash }, `target --version: ${crashed}`, all.slice(0, 1)],
    ["another commit", { "target --version": { ...version, stdout: `cairn ${rollback}\n` } }, `target --version: reports cairn ${rollback}, not the target sha`, all.slice(0, 1)],
    ["no text", { "target --version": { ...version, stdout: "" } }, "target --version: reports nothing, not the target sha", all.slice(0, 1)],
    ["no help in what is left of the window", { "target --help": { ...help, seconds: 261 } }, `target --help: ${late}`, all],
  ];
  for (const [name, changed, refused, asked] of cases) {
    const root = scratch(context), owned = join(root, "private"), releases = join(root, "releases");
    mkdirSync(owned);
    let clock = 0;
    context.mock.method(performance, "now", () => clock);
    const answer = (args: readonly string[], ceiling: number) => {
      if (args[0] === "-tf") return { code: 0, stdout: `cairn-${target}/\ncairn-${target}/SOURCE_SHA.txt\n`, timedOut: false };
      if (args[0] === "-tvf") return { code: 0, stdout: "drwxr-xr-x  0 0 0 0 Dec  9 04:00 x\n-rw-r--r--  0 0 0 9 Dec  9 04:00 x\n", timedOut: false };
      if (args[0] === "-xf") {
        const release = join(args[3]!, `cairn-${target}`);
        mkdirSync(release);
        writeFileSync(join(release, "SOURCE_SHA.txt"), target);
        writeFileSync(join(release, ".nvmrc"), process.version.slice(1));
        return { code: 0, stdout: "", timedOut: false };
      }
      if (args.includes("--check")) return { code: 0, stdout: "Host install check passed\n", timedOut: false };
      const asking = `target ${args[1]!}`;
      const { seconds, ...reply } = changed[asking] ?? (args[1] === "--version" ? version : help);
      clock += Math.min(seconds * 1000, ceiling);
      // taskkill ends a child that is too late with code 1.
      return seconds * 1000 > ceiling ? { code: 1, stdout: "", timedOut: true } : { ...reply, timedOut: false };
    };
    const runChild: RunChild = (_file, args, ceiling) => Promise.resolve(answer(args, ceiling));
    const go = parseGo(encode({ ...goFields(), mode: "run" }), issued), receipt: Record<string, unknown> = {};
    const run = { go, paths: { ...harness(context, go).paths, owned }, digest: "e".repeat(64), receipt, left: (ceiling: number) => ceiling, step: () => {} };
    const unpacking = unpack(run, { archiveBytes: Buffer.from("archive"), managedHerdr: "herdr" }, { runChild }, releases);
    if (refused === undefined) assert.equal((await unpacking).releaseDir, join(releases, `cairn-${target}`), name);
    else await assert.rejects(unpacking, (error: unknown) => error instanceof Refused && error.message === refused, name);
    const answers = receipt.firstAnswers as { asked: string; seconds: number }[];
    assert.deepEqual(answers.map((answer) => answer.asked).sort(), [...asked].sort(), name);
    const slowest = changed["target --version"]?.seconds ?? version.seconds;
    assert.equal(answers[0]?.seconds, Math.min(slowest, 300), name);
  }
});

void test("unpack refuses a target without the consent flag or the store backup commands and removes what it unpacked", async (context) => {
  const stores = "  cairn host-state save <new absolute folder>\n  cairn host-state restore <saved folder>\n" + canaryHelp;
  const checkWithState = "[--check] [--write-host-state <absolute path>]";
  for (const [name, mode, help, refused] of [
    ["the flags in --help (run)", "run", `usage:\n  cairn install --role host [--restart-herdr] ${checkWithState}\n${stores}`, undefined],
    ["no --write-host-state in --help (run)", "run", `usage:\n  cairn install --role host [--restart-herdr] [--check]\n${stores}`, "target installer does not take --write-host-state"],
    ["no --write-host-state in --help (dry)", "dry", `usage:\n  cairn install --role host [--restart-herdr] [--check]\n${stores}`, undefined],
    ["no flag in --help", "run", `usage:\n  cairn install --role host\n${stores}`, "target installer does not take --restart-herdr"],
    ["only consent in --help", "run", `usage:\n  cairn install --role host [--restart-herdr]\n${stores}`, "target installer does not take --check"],
    ["canary help without a deadline", "run", `usage:\n  cairn install --role host [--restart-herdr] ${checkWithState}\n${stores.replace(" [--deadline-at <unix-ms>]", "")}`, "target lacks canary deadline"],
    ["no store backup in --help", "run", `usage:\n  cairn install --role host [--restart-herdr] ${checkWithState}\n  cairn host-state restore <saved folder>\n`, "target cannot save and restore the host's state"],
  ] as const) {
    const root = scratch(context), releases = join(root, "releases"), owned = join(root, "private");
    mkdirSync(owned);
    const calls: string[][] = [];
    const runChild: RunChild = (_file, args) => {
      calls.push(args);
      if (args[0] === "-tf") return Promise.resolve({ code: 0, stdout: `cairn-${target}/\ncairn-${target}/SOURCE_SHA.txt\n`, timedOut: false });
      if (args[0] === "-tvf") return Promise.resolve({ code: 0, stdout: "drwxr-xr-x  0 0 0 0 Dec  9 04:00 x\n-rw-r--r--  0 0 0 9 Dec  9 04:00 x\n", timedOut: false });
      if (args[0] === "-xf") {
        const release = join(args[3]!, `cairn-${target}`);
        mkdirSync(release);
        writeFileSync(join(release, "SOURCE_SHA.txt"), target);
        writeFileSync(join(release, ".nvmrc"), process.version.slice(1));
        return Promise.resolve({ code: 0, stdout: "", timedOut: false });
      }
      if (args[1] === "--version") return Promise.resolve({ code: 0, stdout: `cairn ${target}\n`, timedOut: false });
      if (args[1] === "--help") return Promise.resolve({ code: 0, stdout: help, timedOut: false });
      if (args.includes("--check")) return Promise.resolve({ code: 0, stdout: "Host install check passed\n", timedOut: false });
      return Promise.reject(new Error(`unexpected child ${args.join(" ")}`));
    };
    const go = parseGo(encode({ ...goFields(), mode }), issued);
    const run = { go, paths: { ...harness(context, go).paths, owned }, digest: "e".repeat(64), receipt: {} as Record<string, unknown>, left: (ceiling: number) => ceiling, step: () => {} };
    const unpacking = unpack(run, { archiveBytes: Buffer.from("archive"), managedHerdr: "herdr" }, { runChild }, releases);
    if (refused !== undefined) await assert.rejects(unpacking, (error: unknown) => error instanceof Refused && error.message === refused, name);
    else {
      assert.equal((await unpacking).releaseDir, join(releases, `cairn-${target}`), name);
      const { firstAnswers, ...recorded } = run.receipt;
      assert.deepEqual((firstAnswers as { asked: string }[]).map((answer) => answer.asked), ["target --version", "target --help"]);
      assert.deepEqual(recorded, { installChecks: { target: "passed" } });
    }
    assert.equal(calls.some((args) => args[1] === "--help"), true, name);
    assert.equal(existsSync(join(releases, `cairn-${target}`)), refused === undefined, name);
  }
});

void test("stderr keeps its last bytes, so a refusal after long progress output is still read", () => {
  let kept: Buffer = Buffer.alloc(0);
  for (let line = 0; line < 2_000; line += 1) kept = keepTail(kept, Buffer.from(`progress line ${String(line)}\n`), 1_024);
  kept = keepTail(kept, Buffer.from(`${coded}\n`), 1_024);
  assert.equal(kept.length, 1_024);
  assert.equal(installRefusal(kept.toString("utf8"))?.cause, "definition-changed");
  assert.deepEqual(keepTail(Buffer.from("ab"), Buffer.from("cd"), 10), Buffer.from("abcd"));
  assert.deepEqual(keepTail(Buffer.alloc(0), Buffer.from("abcdef"), 4), Buffer.from("cdef"));
});

void test("every home and state variable of this test process points into its scratch home", () => {
  for (const name of isolatedHome.variables) assert.ok(isolatedHome.inside(process.env[name] ?? ""), `${name} is ${String(process.env[name])}`);
});

void test("a failed PowerShell read says PowerShell's own reason", () => {
  // As Windows PowerShell 5.1 writes it for an encoded command.
  const stderr = '#< CLIXML\r\n<Objs><S S="Error">Get-ScheduledTask : No matching objects found for _x000D__x000A_</S><S S="Error">&apos;not-there&apos;._x000D__x000A_</S><S S="Error">At line:2 char:1_x000D__x000A_</S></Objs>';
  assert.equal(runner.childReason(stderr), "Get-ScheduledTask : No matching objects found for 'not-there'.");
  assert.equal(runner.childReason(stderr.replace("At line:2 char:1", "In Zeile:2 Zeichen:1").replace("not-there", "caf_x00E9_")), "Get-ScheduledTask : No matching objects found for 'caf\u00e9'.");
  assert.equal(runner.childReason('#< CLIXML\r\n<Objs><Obj S="progress"></Obj></Objs>'), "");
  assert.equal(runner.childReason("plain\r\n"), "plain");
  assert.equal(runner.childReason("Error: bad token in config.json:12:40\n"), "Error: bad token in config.json:12:40");
  assert.equal(runner.childReason("node:internal/modules/run_main:107\n    throw err;\n    ^\n\nError: Cannot find module 'x'\n    at a (b:1:2)\n"), "Error: Cannot find module 'x'");
});

void test("on Windows, a folder is made private again and again, for its owner and SYSTEM alone", { skip: process.platform === "win32" ? false : "the rights are Windows rights" }, async (context) => {
  const folder = scratch(context);
  const { rights } = await runner.makePrivate(folder) as { rights: string[] };
  assert.equal(rights.length, 3);
  assert.equal(rights[0], "protected=True");
  assert.ok(rights.includes("S-1-5-18 Allow FullControl ContainerInherit, ObjectInherit None"));
  assert.ok(rights.slice(1).every((rule) => /^S-1-(?:5-18|5-21-[\d-]+|12-1-[\d-]+) Allow FullControl ContainerInherit, ObjectInherit None$/u.test(rule)), rights.join("; "));
  assert.deepEqual((await runner.makePrivate(folder)).rights, rights);
  await assert.rejects(runner.makePrivate(join(folder, "missing")), /PowerShell read exited 1: Exception calling "SetAccessControl"/u);
});

void test("on Windows, the runner's own record path and releases folder resolve into the scratch home", { skip: process.platform === "win32" ? false : "the runner computes Windows paths" }, () => {
  assert.ok(isolatedHome.inside(installRecordFile(process.env.USERPROFILE ?? "", process.env.XDG_STATE_HOME)), "the runner's own record path stays in scratch");
  assert.ok(isolatedHome.inside(releasesFolder(process.env.LOCALAPPDATA)), "the runner's own releases folder stays in scratch");
});

void test("the runner's record path takes an absolute XDG_STATE_HOME, else the profile's .local\\state", () => {
  const profile = "D:\\host\\ada", fallback = "D:\\host\\ada\\.local\\state\\cairn\\install-record.json";
  assert.equal(installRecordFile(profile, "E:\\state"), "E:\\state\\cairn\\install-record.json");
  assert.equal(installRecordFile(profile, undefined), fallback);
  assert.equal(installRecordFile(profile, "relative"), fallback);
  assert.equal(releasesFolder("D:\\host\\local"), "D:\\host\\local\\Cairn\\tools\\releases");
});

void test("an update tells open pages before it stops the tasks, with the usual time of past runs, and takes the words back at its end", async (context) => {
  for (const [name, options, code] of [["it goes through", {}, 0], ["a task will not stop", { notStopped: "cairn.sidecar" }, 1]] as const) {
    await context.test(name, async (inner) => {
      const { paths, steps, releaseDir } = harness(inner, trackGo("cairn"));
      mkdirSync(paths.receipts.run, { recursive: true });
      writeFileSync(join(paths.receipts.run, "past.json"), JSON.stringify({ outcome: "DONE", track: "cairn", servedAt: "2026-01-01T00:01:30.000Z" }));
      writeFileSync(join(paths.receipts.run, "past.steps.jsonl"), `${JSON.stringify({ step: "stop-tasks", at: "2026-01-01T00:00:00.000Z" })}\n`);
      const state = join(paths.root, "state");
      mkdirSync(state, { recursive: true });
      const notice = join(state, runner.UPDATE_NOTICE_FILE);
      const fake = fakeIo({ code: 0 }, options);
      fake.io.releasePaths = { releases: currentNames(paths, releaseDir), recordPath: join(state, "install-record.json") };
      const said: unknown[] = [];
      const { pause } = fake.io;
      fake.io.pause = (milliseconds) => {
        if (existsSync(notice) && said.length === 0) said.push((JSON.parse(readFileSync(notice, "utf8")) as { usualSeconds?: number }).usualSeconds, fake.events.length, milliseconds);
        return pause(milliseconds);
      };
      wire(steps, releaseDir, fake.io);
      assert.equal(await runGo(paths, steps) === 0 ? 0 : 1, code);
      assert.deepEqual(said, [90, 0, 2000], "the usual time, before anything stops, for at most 2 seconds");
      assert.equal(existsSync(notice), false);
      const receipt = receiptsIn(paths.receipts.run).find((each) => "digest" in (each as object)) as { servedAt?: string };
      assert.equal(receipt.servedAt === undefined, code !== 0);
    });
  }
});

void test("the usual time is the median of the last five finished updates of the track, and unknown without one", (context) => {
  assert.equal(runner.UPDATE_NOTICE_FILE, UPDATE_NOTICE_FILE_NAME);
  const { paths } = harness(context, goAt("run"));
  const folder = paths.receipts.run;
  mkdirSync(folder, { recursive: true });
  assert.equal(runner.usualUpdateSeconds(folder, "cairn"), undefined);
  const write = (id: string, seconds: number, fields: Record<string, unknown> = {}) => {
    const servedAt = new Date(Date.parse(`2026-01-${id}T00:00:00.000Z`) + seconds * 1000).toISOString();
    writeFileSync(join(folder, `${id}.json`), JSON.stringify({ outcome: "DONE", track: "cairn", servedAt, ...fields }));
    writeFileSync(join(folder, `${id}.steps.jsonl`), `${JSON.stringify({ step: "stop-tasks", at: `2026-01-${id}T00:00:00.000Z` })}\n`);
  };
  write("01", 9000);
  for (const [id, seconds] of [["02", 50], ["03", 70], ["04", 60], ["05", 400], ["06", 80]] as const) write(id, seconds);
  write("07", 1000, { outcome: "ROLLED-BACK" });
  write("08", 1000, { track: "herdr" });
  write("09", 1000, { servedAt: undefined });
  writeFileSync(join(folder, "10.json"), "{");
  assert.equal(runner.usualUpdateSeconds(folder, "cairn"), 70);
});

void test("a notice that can't be removed leaves the update's outcome and receipt as they are", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  const state = join(paths.root, "state");
  mkdirSync(state, { recursive: true });
  const notice = join(state, runner.UPDATE_NOTICE_FILE);
  const fake = fakeIo();
  fake.io.releasePaths = { releases: currentNames(paths, releaseDir), recordPath: join(state, "install-record.json") };
  const { pause } = fake.io;
  fake.io.pause = (milliseconds) => {
    if (existsSync(notice) && lstatSync(notice).isFile()) {
      rmSync(notice);
      mkdirSync(notice);
      writeFileSync(join(notice, "held"), "");
    }
    return pause(milliseconds);
  };
  wire(steps, releaseDir, fake.io);
  assert.equal(await runGo(paths, steps), 0);
  const receipt = receiptsIn(paths.receipts.run)[0] as { outcome: string; updateNoticeProblem?: string };
  assert.deepEqual([receipt.outcome, typeof receipt.updateNoticeProblem], ["DONE", "string"]);
});

void test("the update notice goes out before the last judge look and is removed when a judge starts or writing stops fails", async (context) => {
  // Normal run: announce happens before lookedAt, so pause does not sit between lookedAt and stopTasks.
  const { paths: cleanPaths, steps: cleanSteps, releaseDir: cleanRelease } = harness(context, trackGo("cairn"));
  const cleanState = join(cleanPaths.root, "state");
  mkdirSync(cleanState, { recursive: true });
  const cleanNotice = join(cleanState, runner.UPDATE_NOTICE_FILE);
  const cleanFake = fakeIo();
  cleanFake.io.releasePaths = { releases: currentNames(cleanPaths, cleanRelease), recordPath: join(cleanState, "install-record.json") };
  let sawNoticeAtLook = false;
  const basePreflight = cleanSteps.preflight;
  cleanSteps.preflight = async (run, archive) => ({
    ...await basePreflight(run, archive),
    readJudges: () => { sawNoticeAtLook = sawNoticeAtLook || existsSync(cleanNotice); return undefined; },
  });
  wire(cleanSteps, cleanRelease, cleanFake.io);
  assert.equal(await runGo(cleanPaths, cleanSteps), 0);
  assert.equal(sawNoticeAtLook, true, "notice is already written when the last judge look runs");
  const cleanReceipt = receiptOf(cleanPaths) as { judgeLook?: { gapMs?: number } };
  assert.equal(cleanReceipt.judgeLook?.gapMs, 0, "the 2-second notice pause does not sit between lookedAt and stopTasks");

  // Judge starts between preflight and the last look: notice is removed while waiting for the judge.
  const { paths: waitPaths, steps: waitSteps, releaseDir: waitRelease } = harness(context, trackGo("cairn"));
  const waitState = join(waitPaths.root, "state");
  mkdirSync(waitState, { recursive: true });
  const waitNotice = join(waitState, runner.UPDATE_NOTICE_FILE);
  const waitStart = Date.now();
  let waitNow = waitStart;
  let looks = 0;
  let noticeDuringJudgeWait: boolean | undefined;
  const waitFake = fakeIo();
  waitFake.io.releasePaths = { releases: currentNames(waitPaths, waitRelease), recordPath: join(waitState, "install-record.json") };
  waitFake.io.now = () => waitNow;
  waitFake.io.pause = (milliseconds) => { waitNow += milliseconds; return Promise.resolve(); };
  const baseWaitPreflight = waitSteps.preflight;
  waitSteps.preflight = async (run, archive) => ({
    ...await baseWaitPreflight(run, archive),
    readJudges: () => {
      looks += 1;
      return looks >= 2 && waitNow < waitStart + 60_000 ? { rounds: ["r1"], endsAt: waitStart + 60_000 } : undefined;
    },
  });
  wire(waitSteps, waitRelease, waitFake.io);
  const waitClock = {
    now: () => waitNow,
    pause: (milliseconds: number) => {
      noticeDuringJudgeWait ??= existsSync(waitNotice);
      waitNow += milliseconds;
      return Promise.resolve();
    },
  };
  assert.equal(await runGo(waitPaths, waitSteps, waitClock), 0);
  assert.equal(noticeDuringJudgeWait, false, "notice is removed while waiting for a judge that started");
  assert.equal(existsSync(waitNotice), false);

  // Writing the stopped-tasks list fails: notice is removed and update refuses.
  const { paths: failPaths, steps: failSteps, releaseDir: failRelease } = harness(context, trackGo("cairn"));
  const failState = join(failPaths.root, "state");
  mkdirSync(failState, { recursive: true });
  const failNotice = join(failState, runner.UPDATE_NOTICE_FILE);
  const failFake = fakeIo();
  failFake.io.releasePaths = { releases: currentNames(failPaths, failRelease), recordPath: join(failState, "install-record.json") };
  mkdirSync(join(failPaths.owned, `${sha256(readFileSync(failPaths.go))}.stopped.json`), { recursive: true });
  wire(failSteps, failRelease, failFake.io);
  assert.equal(await runGo(failPaths, failSteps), EXIT_CODES.REFUSED);
  assert.equal(existsSync(failNotice), false, "notice is removed when writing the stopped list fails");
});

void test("OUTCOME_JOURNAL_ENDS maps every receipt outcome to one of the five journal ends", () => {
  assert.deepEqual(runner.OUTCOME_JOURNAL_ENDS, {
    DONE: "completed",
    DRY: "completed",
    REFUSED: "refused",
    FAILED: "failed",
    "ROLLED-BACK": "went-back",
    "RESUME-UNCONFIRMED": "completed",
    "EXTERNAL-OUTAGE": "stayed",
    "ROLLBACK-UNSAFE": "stayed",
  });
  assert.deepEqual(Object.keys(runner.OUTCOME_JOURNAL_ENDS).sort(), Object.keys(EXIT_CODES).sort());
});

void test("a dry run writes no journal and no facts", async (context) => {
  const { paths, steps } = harness(context, { ...trackGo("cairn"), mode: "dry" });
  const digest = sha256(readFileSync(paths.go));
  assert.equal(await runGo(paths, steps), 0);
  assert.equal(existsSync(runner.runJournalPath(paths, digest)), false);
  assert.equal(existsSync(runner.runFactsPath(paths, digest)), false);
});

void test("a real run writes its journal and facts, and a kill before stop lets the next update close it and proceed", async (context) => {
  const { paths, steps } = harness(context, trackGo("cairn"));
  const priorDigest = "1".repeat(64);
  mkdirSync(runner.runDir(paths, priorDigest), { recursive: true });
  writeFileSync(runner.runJournalPath(paths, priorDigest), JSON.stringify({
    version: 1, run: "host-update", id: priorDigest, startedAt: "2026-12-09T03:00:00.000Z", direction: "forward", reason: null, end: null,
    steps: runner.UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: name === "preflight" ? "begun" : "waiting", at: name === "preflight" ? "2026-12-09T03:00:01.000Z" : null, reason: null })),
  }));
  const digest = sha256(readFileSync(paths.go));
  assert.equal(await runGo(paths, steps), 0);
  const journal = JSON.parse(readFileSync(runner.runJournalPath(paths, digest), "utf8")) as { end: string; id: string };
  assert.equal(journal.end, "completed");
  assert.equal(journal.id, digest);
  const facts = JSON.parse(readFileSync(runner.runFactsPath(paths, digest), "utf8")) as { digest: string; go: { target: { sha: string } } };
  assert.equal(facts.digest, digest);
  assert.equal(facts.go.target.sha, target);
  assert.equal(existsSync(paths.go), false, "go file is retired after receipt");
  assert.equal(existsSync(join(paths.root, `go-${digest}.json`)), true);
});

void test("a kill after the first stop or a damaged journal refuses the next update until closeRunJournal ends it", async (context) => {
  const { paths, steps } = harness(context, trackGo("cairn"));
  const postStop = "2".repeat(64);
  mkdirSync(runner.runDir(paths, postStop), { recursive: true });
  writeFileSync(runner.runJournalPath(paths, postStop), JSON.stringify({
    version: 1, run: "host-update", id: postStop, startedAt: "2026-12-09T03:00:00.000Z", direction: "forward", reason: null, end: null,
    steps: runner.UPDATE_JOURNAL_STEPS.map((name, index) => {
      const installIndex = runner.UPDATE_JOURNAL_STEPS.indexOf("install");
      return { name, state: index < installIndex ? "finished" : index === installIndex ? "begun" : "waiting", at: index <= installIndex ? "2026-12-09T03:01:00.000Z" : null, reason: null };
    }),
  }));
  assert.equal(await runGo(paths, steps), EXIT_CODES.REFUSED);
  assert.match(receiptOf(paths).reason ?? "", /stopped at install; follow docs\/wiki\/install\/go-back\.md/u);
  await runner.closeRunJournal(paths, postStop, "went-back", "Restored by hand", pastJournalDeadLimit());

  // Damaged journal also refuses, and closeRunJournal keeps the damaged copy beside it.
  const damaged = "3".repeat(64);
  mkdirSync(runner.runDir(paths, damaged), { recursive: true });
  writeFileSync(runner.runJournalPath(paths, damaged), "{broken");
  const secondIssued = new Date(Date.now() - 2_000).toISOString();
  const secondNotAfter = new Date(Date.now() + 300_000).toISOString();
  writeFileSync(paths.go, JSON.stringify({ ...trackGo("cairn"), issuedAt: secondIssued, notAfter: secondNotAfter }));
  assert.equal(await runGo(paths, steps), EXIT_CODES.REFUSED);
  const receipts = receiptsIn(paths.receipts.run);
  assert.ok(receipts.some((entry) => /unreadable.*go-back\.md/u.test(entry.reason ?? "")));
  await runner.closeRunJournal(paths, damaged, "went-back", "Restored after damage");
  assert.ok(readdirSync(runner.runDir(paths, damaged)).some((name) => name.startsWith("journal.damaged.")));

  // Next update is now free and succeeds.
  writeFileSync(paths.go, JSON.stringify({ ...trackGo("cairn"), issuedAt: new Date(Date.now() - 1_000).toISOString(), notAfter: secondNotAfter }));
  assert.equal(await runGo(paths, steps), 0);
});

void test("a kill between result persistence and receipt write remakes the receipt and retires the go file on rerun", async (context) => {
  const { paths, steps } = harness(context, trackGo("cairn"));
  const digest = sha256(readFileSync(paths.go));
  mkdirSync(paths.claims, { recursive: true });
  writeFileSync(join(paths.claims, digest), "2026-12-09T04:00:00.000Z\n");
  mkdirSync(runner.runDir(paths, digest), { recursive: true });
  writeFileSync(runner.runResultPath(paths, digest), JSON.stringify({ digest, mode: "run", outcome: "DONE", finishedAt: "2026-12-09T04:05:00.000Z" }));
  writeFileSync(runner.runJournalPath(paths, digest), JSON.stringify({
    version: 1, run: "host-update", id: digest, startedAt: "2026-12-09T04:00:00.000Z", direction: "forward", reason: null, end: null,
    steps: runner.UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: "finished", at: "2026-12-09T04:04:00.000Z", reason: null })),
  }));
  assert.equal(await runGo(paths, steps), 0);
  assert.equal(existsSync(join(paths.receipts.run, `${digest}.json`)), true);
  assert.equal(existsSync(paths.go), false, "go file is retired only after receipt is remade");
  assert.equal(existsSync(join(paths.root, `go-${digest}.json`)), true);
  const journal = JSON.parse(readFileSync(runner.runJournalPath(paths, digest), "utf8")) as { end: string };
  assert.equal(journal.end, "completed");
});

void test("failed journal, facts and result writes refuse in preparation, never steer a run after stop-tasks, and never fail a succeeded resumeRestore", async (context) => {
  const blockRunDir = (paths: Paths, digest: string) => {
    const dir = runner.runDir(paths, digest);
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "not a directory");
  };

  // 1. Fails in preparation -> REFUSED with nothing stopped.
  {
    const { paths, steps } = harness(context, trackGo("cairn"));
    const digest = sha256(readFileSync(paths.go));
    let stopped = false;
    const origPreflight = steps.preflight;
    steps.preflight = async (run, archive) => {
      blockRunDir(paths, digest);
      return origPreflight(run, archive);
    };
    steps.saveStores = () => { stopped = true; return Promise.resolve({ folder: paths.owned }); };
    assert.equal(await runGo(paths, steps), EXIT_CODES.REFUSED);
    assert.equal(stopped, false, "nothing stopped when preparation journal write fails");
    assert.equal(receiptOf(paths).outcome, "REFUSED");
  }

  // 2. Fails from stop-tasks on -> ends DONE with a receipt naming the failed files.
  {
    const { paths, steps } = harness(context, trackGo("cairn"));
    const digest = sha256(readFileSync(paths.go));
    const origDeploy = steps.deploy;
    steps.deploy = async (run, checked, bin, releaseDir) => {
      run.markPastStop?.();
      blockRunDir(paths, digest);
      run.updateFacts?.({ backupFolder: "x" });
      return origDeploy(run, checked, bin, releaseDir);
    };
    assert.equal(await runGo(paths, steps), 0);
    const receipt = receiptOf(paths) as { outcome?: string; journalWriteProblems?: { file: string; error: string }[] };
    assert.equal(receipt.outcome, "DONE");
    assert.ok((receipt.journalWriteProblems?.length ?? 0) >= 3, "facts, result and journal write failures are recorded");
    assert.ok(receipt.journalWriteProblems?.some((entry) => entry.file.endsWith("journal.json")));
    assert.ok(receipt.journalWriteProblems?.some((entry) => entry.file.endsWith("facts.json")));
    assert.ok(receipt.journalWriteProblems?.some((entry) => entry.file.endsWith("result.json")));
  }

  // 3. Fails during way-back -> ends ROLLED-BACK with a receipt naming the failed file.
  {
    const { paths, steps } = harness(context, trackGo("cairn"), {
      deploy: (run) => { run.markPastStop?.(); return Promise.reject(new Error("install failed")); },
      rollBack: (run) => {
        blockRunDir(paths, run.digest);
        run.step("rollback-restore");
        return Promise.resolve();
      },
    });
    assert.equal(await runGo(paths, steps), 1);
    const receipt = receiptOf(paths) as { outcome?: string; journalWriteProblems?: { file: string; error: string }[] };
    assert.equal(receipt.outcome, "ROLLED-BACK");
    assert.ok(receipt.journalWriteProblems?.some((entry) => entry.file.endsWith("journal.json")));
  }

  // 4. resumeRestore succeeds even if closing the journal fails, noting the file and how to end it.
  {
    const { paths, resume } = await cutOff(context, "files", false);
    const digest = goDigestOf(paths);
    blockRunDir(paths, digest);
    const after = await resume({ child: (args) => { if (args[2] === "restore") rmSync(planOf(paths)); return undefined; } });
    assert.equal(after.code, 0);
    const receipt = receiptOf(paths) as { outcome?: string; journalCloseProblem?: { file: string; error: string; howToEnd: string } };
    assert.equal(receipt.outcome, "ROLLED-BACK");
    assert.ok(receipt.journalCloseProblem?.file.endsWith("journal.json"));
    assert.match(receipt.journalCloseProblem?.howToEnd ?? "", /close-journal/u);
  }
});

void test("two scheduled starts claim and run the request once", async (context) => {
  const { paths, steps } = harness(context, { ...goAt("dry"), track: "cairn" });
  const fake = fakeIo();
  fake.io.now = () => Date.parse(goAt("dry").issuedAt);
  let announce: () => void = () => {};
  let release: () => void = () => {};
  context.after(() => release());
  const started = new Promise<void>((resolve) => { announce = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const preflight = steps.preflight;
  let preflights = 0;
  steps.preflight = async (run) => {
    preflights += 1;
    if (preflights === 1) { announce(); await proceed; }
    return preflight(run);
  };
  const first = runner.scheduledUpdate(paths, false, fake.io, steps);
  try {
    await Promise.race([started, first.then(() => { throw new Error("First start ended before preflight"); })]);
    writeFileSync(paths.go, JSON.stringify({ ...goAt("dry"), track: "cairn", nodeId: "second" }));
    const claims = readdirSync(paths.claims);
    const receipts = readdirSync(paths.receipts.dry);
    const scripts = fake.scripts.length;
    const request = readFileSync(paths.go);
    await runner.scheduledUpdate(paths, false, fake.io, steps);
    assert.deepEqual(readdirSync(paths.claims), claims);
    assert.deepEqual(readFileSync(paths.go), request);
    assert.deepEqual(readdirSync(paths.receipts.dry), receipts);
    assert.equal(fake.scripts.length, scripts);
  } finally { release(); await first; }
  assert.equal(readdirSync(paths.claims).length, 1);
  assert.equal(readdirSync(paths.receipts.dry).filter((name) => name.endsWith(".json")).length, 1);
});

void test("a runner displaced before it takes the lock does no work", async (context) => {
  const { paths } = harness(context, trackGo("cairn"));
  const bundleHash = runner.runnerBundleHash();
  const version = join(paths.root, "versions", bundleHash);
  mkdirSync(version, { recursive: true });
  for (const { name, source } of runner.runnerFiles()) {
    if ([runner.RUNNER_FILENAME, runner.RUN_JOURNAL_FILENAME, runner.RUN_JOB_FILENAME].includes(name)) {
      writeFileSync(join(version, name), readFileSync(source));
    }
  }
  writeFileSync(join(paths.root, "host-deploy-pointer.mts"), readFileSync(new URL("./host-deploy-pointer.mts", import.meta.url)));
  writeFileSync(join(paths.root, "pointer.json"), JSON.stringify({ current: { bundleHash, nodePath: process.execPath }, previous: null }));
  let worked = false;
  process.env.CAIRN_DEPLOY_START_ROOT = paths.root;
  try {
    await assert.rejects(runner.withRunLock(paths, () => { worked = true; return Promise.resolve(); }), /runner changed/u);
    assert.equal(worked, false);
  } finally { delete process.env.CAIRN_DEPLOY_START_ROOT; }
});

void test("the selected runner takes the lock and performs work", async (context) => {
  const { paths } = harness(context, trackGo("cairn"));
  const bundleHash = runner.runnerBundleHash();
  const version = join(paths.root, "versions", bundleHash);
  mkdirSync(version, { recursive: true });
  for (const { name, source } of runner.runnerFiles()) {
    if ([runner.RUNNER_FILENAME, runner.RUN_JOURNAL_FILENAME, runner.RUN_JOB_FILENAME].includes(name)) writeFileSync(join(version, name), readFileSync(source));
  }
  writeFileSync(join(paths.root, "host-deploy-pointer.mts"), readFileSync(new URL("./host-deploy-pointer.mts", import.meta.url)));
  writeFileSync(join(paths.root, "pointer.json"), JSON.stringify({ current: { bundleHash, nodePath: process.execPath }, previous: null }));
  process.env.CAIRN_DEPLOY_START_ROOT = paths.root;
  try {
    const selected = await import(pathToFileURL(join(version, runner.RUNNER_FILENAME)).href) as typeof runner;
    assert.equal(await selected.withRunLock(paths, () => Promise.resolve("worked")), "worked");
  } finally { delete process.env.CAIRN_DEPLOY_START_ROOT; }
});

void test("the SQLite run lock reports busy in one line and is released when the holding process is killed", async (context) => {
  const { paths } = harness(context, trackGo("cairn"));
  mkdirSync(paths.owned, { recursive: true });
  const lockPath = join(paths.owned, "run.lock");
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const { DatabaseSync } = require("node:sqlite");
     const db = new DatabaseSync(workerData);
     db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
     parentPort.postMessage("held");
     setInterval(() => {}, 10_000);`,
    { eval: true, workerData: lockPath },
  );
  context.after(() => worker.terminate());
  await new Promise((resolve) => worker.once("message", resolve));
  const logged = context.mock.method(console, "error", () => {});
  const busyResult = await runner.withRunLock(paths, () => Promise.resolve("acquired"));
  assert.equal(busyResult, undefined);
  assert.equal(logged.mock.calls.length, 1);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /^Another host update holds /u);

  await worker.terminate();
  const afterKill = await runner.withRunLock(paths, () => Promise.resolve("acquired"));
  assert.equal(afterKill, "acquired");
});

void test("an open journal whose receipt ended DONE lets the next update close it and run, while FAILED and ROLLBACK-UNSAFE still refuse", async (context) => {
  const { paths, steps } = harness(context, trackGo("cairn"));
  const firstDigest = "1".repeat(64);
  mkdirSync(runner.runDir(paths, firstDigest), { recursive: true });
  mkdirSync(paths.receipts.run, { recursive: true });
  writeFileSync(runner.runJournalPath(paths, firstDigest), JSON.stringify({
    version: 1, run: "host-update", id: firstDigest, startedAt: "2026-12-09T03:00:00.000Z", direction: "forward", reason: null, end: null,
    steps: runner.UPDATE_JOURNAL_STEPS.map((name, index) => {
      const stopIndex = runner.UPDATE_JOURNAL_STEPS.indexOf("stop-tasks");
      return { name, state: index <= stopIndex ? "finished" : "waiting", at: index <= stopIndex ? "2026-12-09T03:01:00.000Z" : null, reason: null };
    }),
  }));
  writeFileSync(join(paths.receipts.run, `${firstDigest}.json`), JSON.stringify({ digest: firstDigest, outcome: "DONE" }));

  // Next update sees the DONE receipt, closes the open journal as completed, succeeds, and prunes the ended prior run folder.
  const now = Date.now();
  const secondGo = JSON.stringify({ ...trackGo("cairn"), issuedAt: new Date(now - 1_000).toISOString(), notAfter: new Date(now + 300_000).toISOString() });
  writeFileSync(paths.go, secondGo);
  const secondDigest = sha256(Buffer.from(secondGo));
  assert.equal(await runGo(paths, steps), 0);
  const secondReceipt = JSON.parse(readFileSync(join(paths.receipts.run, `${secondDigest}.json`), "utf8")) as { closedPriorRuns?: string[] };
  assert.ok(secondReceipt.closedPriorRuns?.some((line) => line.includes(`${firstDigest} ended DONE by its receipt`)));
  assert.equal(existsSync(runner.runDir(paths, firstDigest)), false, "closed prior run folder is pruned after DONE");

  // Open journals with FAILED or ROLLBACK-UNSAFE receipts still refuse the next update.
  for (const outcome of ["FAILED", "ROLLBACK-UNSAFE"] as const) {
    const blocked = (outcome === "FAILED" ? "4" : "5").repeat(64);
    mkdirSync(runner.runDir(paths, blocked), { recursive: true });
    writeFileSync(runner.runJournalPath(paths, blocked), JSON.stringify({
      version: 1, run: "host-update", id: blocked, startedAt: "2026-12-09T03:00:00.000Z", direction: "forward", reason: null, end: null,
      steps: runner.UPDATE_JOURNAL_STEPS.map((name, index) => {
        const stopIndex = runner.UPDATE_JOURNAL_STEPS.indexOf("stop-tasks");
        return { name, state: index <= stopIndex ? "finished" : "waiting", at: index <= stopIndex ? "2026-12-09T03:01:00.000Z" : null, reason: null };
      }),
    }));
    writeFileSync(join(paths.receipts.run, `${blocked}.json`), JSON.stringify({ digest: blocked, outcome }));
    writeFileSync(paths.go, JSON.stringify({ ...trackGo("cairn"), issuedAt: new Date(Date.now() - (outcome === "FAILED" ? 2_000 : 3_000)).toISOString(), notAfter: new Date(Date.now() + 300_000).toISOString() }));
    assert.equal(await runGo(paths, steps), EXIT_CODES.REFUSED, outcome);
    await runner.closeRunJournal(paths, blocked, "went-back", "cleanup", pastJournalDeadLimit());
  }
});

void test("whileHeld retries with the five escalating pauses, runGo holds the lock and heartbeats, way-back names its own step, and closeRunJournal preserves damaged copies", async (context) => {
  // whileHeld pauses [20, 40, 80, 140, 220].
  const pauses: number[] = [];
  assert.throws(() => runner.whileHeld(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); }, (ms) => { pauses.push(ms); }), /busy/u);
  assert.deepEqual(pauses, [20, 40, 80, 140, 220]);

  // runGo takes the SQLite lock (exits 3 while held) and heartbeats journal.json during a step.
  const { paths, steps } = harness(context, trackGo("cairn"));
  mkdirSync(paths.owned, { recursive: true });
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const { DatabaseSync } = require("node:sqlite");
     const db = new DatabaseSync(workerData);
     db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
     parentPort.postMessage("held");
     setInterval(() => {}, 10_000);`,
    { eval: true, workerData: join(paths.owned, "run.lock") },
  );
  context.after(() => worker.terminate());
  await new Promise((resolve) => worker.once("message", resolve));
  context.mock.method(console, "error", () => {});
  assert.equal(await runGo(paths, steps), 3, "runGo returns 3 while another process holds run.lock");
  await worker.terminate();

  const hangCeilingMs = readTestTimeout(undefined, "hangCeilingMs");
  const waitForHeartbeat = (jPath: string, beforeMs: number): Promise<number> => new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(hangCeilingMs);
    const check = (): void => {
      const info = lstatSync(jPath, { throwIfNoEntry: false });
      if (info !== undefined && info.mtimeMs > beforeMs) { watcher.close(); resolve(info.mtimeMs); }
    };
    const watcher = watch(dirname(jPath), { signal }, check);
    signal.addEventListener("abort", () => { watcher.close(); reject(new Error(`heartbeat did not update ${jPath} within ${String(hangCeilingMs)} ms`)); }, { once: true });
    check();
  });

  const digest = sha256(readFileSync(paths.go));
  let mtimeBefore = 0, mtimeAfter = 0;
  const origUnpack = steps.unpack;
  steps.unpack = async (run, checked) => {
    const jPath = runner.runJournalPath(paths, digest);
    mtimeBefore = lstatSync(jPath).mtimeMs;
    mtimeAfter = await waitForHeartbeat(jPath, mtimeBefore);
    return origUnpack(run, checked);
  };
  assert.equal(await runGo(paths, steps, undefined, { heartbeatMs: 15 }), 0);
  assert.ok(mtimeAfter > mtimeBefore, "heartbeat advances journal mtime during a long step");

  // Heartbeat stays alive during rollBack inside finishFailure.
  const { paths: rbPaths, steps: rbSteps } = harness(context, trackGo("cairn"), {
    deploy: () => Promise.reject(new Error("deploy failed")),
    rollBack: async (run) => {
      const jPath = runner.runJournalPath(rbPaths, run.digest);
      const beforeRb = lstatSync(jPath).mtimeMs;
      const afterRb = await waitForHeartbeat(jPath, beforeRb);
      assert.ok(afterRb > beforeRb, "heartbeat advances journal mtime during rollBack");
    },
  });
  assert.equal(await runGo(rbPaths, rbSteps, undefined, { heartbeatMs: 15 }), 1);
  assert.equal(receiptOf(rbPaths).outcome, "ROLLED-BACK");

  // Way-back step is named by its own step name (rollback-restore), and resumeRestore replaces an earlier `stayed`.
  const { paths: rPaths, resume } = await cutOff(context, "files", false);
  const rDigest = goDigestOf(rPaths);
  const rJournalPath = runner.runJournalPath(rPaths, rDigest);
  const prior = JSON.parse(readFileSync(rJournalPath, "utf8")) as { steps: unknown[] };
  writeFileSync(rJournalPath, JSON.stringify({ ...prior, end: "stayed", reason: "ROLLBACK-UNSAFE" }));
  let stepDuringResume: string | null = null;
  const after = await resume({ child: (args) => {
    if (args[2] === "restore") {
      stepDuringResume = programRunProgress(JSON.parse(readFileSync(rJournalPath, "utf8")) as RunJournal).step;
      rmSync(planOf(rPaths));
    }
    return undefined;
  } });
  assert.equal(after.code, 0);
  assert.equal(stepDuringResume, "rollback-restore");
  assert.equal((JSON.parse(readFileSync(rJournalPath, "utf8")) as { end: string }).end, "went-back");

  // closeRunJournal fails when no open journal exists, copies damaged journal aside, and next DONE keeps the damaged copy.
  await assert.rejects(runner.closeRunJournal(paths, "f".repeat(64), "went-back", "none"), /No journal found/u);
  const damaged = "e".repeat(64);
  mkdirSync(runner.runDir(paths, damaged), { recursive: true });
  writeFileSync(runner.runJournalPath(paths, damaged), "{broken");
  const summary = await runner.closeRunJournal(paths, damaged, "went-back", "manual");
  assert.match(summary, /Closed journal .* as went-back \(damaged copy kept at /u);
  const now = Date.now();
  writeFileSync(paths.go, JSON.stringify({ ...trackGo("cairn"), issuedAt: new Date(now - 1_000).toISOString(), notAfter: new Date(now + 300_000).toISOString() }));
  steps.unpack = origUnpack;
  assert.equal(await runGo(paths, steps), 0);
  assert.ok(readdirSync(runner.runDir(paths, damaged)).some((name) => name.startsWith("journal.damaged.")), "damaged journal copy survives next DONE");

  // Manual close refuses an open journal active < 2 min, accepts only went-back/stayed, and allows closing ended `failed`.
  const freshOpen = "d".repeat(64);
  mkdirSync(runner.runDir(paths, freshOpen), { recursive: true });
  writeFileSync(runner.runJournalPath(paths, freshOpen), JSON.stringify({
    version: 1, run: "host-update", id: freshOpen, startedAt: new Date().toISOString(), direction: "forward", reason: null, end: null,
    steps: runner.UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: "waiting", at: null, reason: null })),
  }));
  await assert.rejects(runner.closeRunJournal(paths, freshOpen, "went-back", "too soon", Date.now()), /was active \d+ s ago; wait \d+ s/u);
  await assert.rejects(runner.closeRunJournal(paths, freshOpen, "failed" as "went-back", "bad end", pastJournalDeadLimit()), /accepts only went-back or stayed/u);
  assert.match(await runner.closeRunJournal(paths, freshOpen, "went-back", "after 2 min", pastJournalDeadLimit()), /Closed journal .* as went-back/u);
  const failedEnd = "c".repeat(64);
  mkdirSync(runner.runDir(paths, failedEnd), { recursive: true });
  writeFileSync(runner.runJournalPath(paths, failedEnd), JSON.stringify({
    version: 1, run: "host-update", id: failedEnd, startedAt: new Date().toISOString(), direction: "forward", reason: "boom", end: "failed",
    steps: runner.UPDATE_JOURNAL_STEPS.map((name) => ({ name, state: "waiting", at: null, reason: null })),
  }));
  assert.match(await runner.closeRunJournal(paths, failedEnd, "stayed", "host healthy"), /Closed journal .* as stayed/u);

  // A pre-stop journal or step-log failure inside saveStores throws Refused, clears the update notice, and never calls stopTasks/restart-tasks.
  const { paths: prePaths } = harness(context, trackGo("cairn"));
  mkdirSync(prePaths.owned, { recursive: true });
  const noticeDir = join(prePaths.root, "config");
  mkdirSync(noticeDir, { recursive: true });
  const preIo = fakeIo(undefined, { tasks: { "cairn.sidecar": "Running", "cairn.herdr": "Running" } });
  const preReceipt: Record<string, unknown> = {};
  const preRun = {
    go: trackGo("cairn"), paths: prePaths, digest: "a".repeat(64), receipt: preReceipt,
    left: () => runner.RUN_DEADLINE_MS, step: () => {},
    flushJournal: () => Promise.reject(new Error("journal write failed")),
    markPastStop: () => { throw new Error("markPastStop must not run when flushJournal fails"); },
  };
  const preChecked = {
    managedHerdr: "C:\\herdr.exe", configPath: join(noticeDir, "config.json"),
    archiveBytes: Buffer.alloc(0), readAgents: () => Promise.resolve([]),
  };
  await assert.rejects(
    saveStores(preRun, preChecked, "bin.js", prePaths.root, preIo.io),
    (error: unknown) => error instanceof Refused && /run journal or step log cannot be written/u.test(error.message),
  );
  assert.equal(existsSync(join(noticeDir, UPDATE_NOTICE_FILE_NAME)), false, "update notice is cleared on pre-stop journal failure");
  assert.equal(preIo.events.some((event) => event.startsWith("stop ") || event.startsWith("start ")), false, "pre-stop journal failure must not stop or restart tasks");

  // A failed steps-log write on step("stop-tasks") also throws Refused, clears the update notice, and stops nothing.
  const stepFailIo = fakeIo(undefined, { tasks: { "cairn.sidecar": "Running", "cairn.herdr": "Running" } });
  const stepFailRun = {
    go: trackGo("cairn"), paths: prePaths, digest: "b".repeat(64), receipt: {} as Record<string, unknown>,
    left: () => runner.RUN_DEADLINE_MS,
    step: (name: string) => { if (name === "stop-tasks") throw new Error("steps log write failed"); },
    flushJournal: () => Promise.resolve(),
    markPastStop: () => { throw new Error("markPastStop must not run when step('stop-tasks') fails"); },
  };
  await assert.rejects(
    saveStores(stepFailRun, preChecked, "bin.js", prePaths.root, stepFailIo.io),
    (error: unknown) => error instanceof Refused && /steps log write failed/u.test(error.message),
  );
  assert.equal(existsSync(join(noticeDir, UPDATE_NOTICE_FILE_NAME)), false, "update notice is cleared on stop-tasks step write failure");
  assert.equal(stepFailIo.events.some((event) => event.startsWith("stop ") || event.startsWith("start ")), false, "stop-tasks step write failure stops nothing");

  assert.equal(runner.RUN_TASK_MINUTES, Math.ceil((runner.UPDATE_RUN_MS + runner.JUDGE_WAIT_MS + runner.JOURNAL_DEAD_AFTER_MS * 2) / 60_000));
  assert.equal(runner.RESUME_TASK_MINUTES, Math.ceil((runner.ROLLBACK_RUN_MS + runner.JOURNAL_DEAD_AFTER_MS * 2) / 60_000));

  // resumeRestore writes its own heartbeat sign of life during restore and stops/ends cleanly.
  const { paths: hbPaths } = await cutOff(context, "files", false);
  const hbDigest = goDigestOf(hbPaths);
  const hbJournalPath = runner.runJournalPath(hbPaths, hbDigest);
  const baseIo = fakeIo(undefined, { child: (args: string[]) => { if (args[2] === "restore") rmSync(planOf(hbPaths)); return undefined; } });
  let resumeBeatBefore = 0, resumeBeatAfter = 0;
  const hbIo: DeployIo = {
    ...baseIo.io,
    runChild: async (file, args, timeout) => {
      if (args.includes("restore")) {
        resumeBeatBefore = lstatSync(hbJournalPath).mtimeMs;
        resumeBeatAfter = await waitForHeartbeat(hbJournalPath, resumeBeatBefore);
      }
      return baseIo.io.runChild(file, args, timeout);
    },
  };
  assert.equal(await runner.resumeRestore(hbPaths, hbIo, { heartbeatMs: 15 }), 0);
  assert.ok(resumeBeatAfter > resumeBeatBefore, "resumeRestore heartbeat advances journal mtime during restore");
  assert.equal((JSON.parse(readFileSync(hbJournalPath, "utf8")) as { end: string }).end, "went-back");
});

const [, relayTask, sidecarTask, , tunnelTask] = goFields().expectedTasks as [string, string, string, string, string];
const keptPair = [relayTask, tunnelTask];

void test("runner check-plan parser accepts only tunnel and relay from one readable line and matches CLI constants", async (context) => {
  assert.equal(runner.HOST_STATE_CHANGED_EXIT_CODE, HOST_STATE_CHANGED_EXIT_CODE);
  assert.equal(runner.HOST_STATE_RESTORE_WAIT_EXIT_CODE, HOST_STATE_RESTORE_WAIT_EXIT_CODE);
  assert.equal(runner.HOST_STATE_RESTORE_READY, HOST_STATE_RESTORE_READY);
  assert.equal(runner.HOST_CHECK_PLAN_PREFIX, HOST_CHECK_PLAN_PREFIX);
  assert.deepEqual([...runner.KEEP_RUNNING_ALLOWED], [...hostKeepRunningAllowed({ platform: "win32", servicePrefix: HOST_INSTALL_SERVICE_PREFIX })]);
  assert.equal(runner.hostStateChangedRefusal(`${HOST_STATE_CHANGED_CODE} (config,keys): cairn: changed`)?.inputs.join(","), "config,keys");
  assert.equal(runner.hostStateUnverifiedRefusal(`${HOST_STATE_UNVERIFIED_CODE}: cairn: unreadable`)?.code, HOST_STATE_UNVERIFIED_CODE);
  const valid = `${HOST_CHECK_PLAN_PREFIX}${JSON.stringify({ keepRunning: keptPair })}\nHost install check passed\n`;
  assert.deepEqual(runner.parseHostCheckPlan(valid), keptPair);
  assert.deepEqual(runner.parseHostCheckPlan("Host install check passed\n"), [], "missing plan stops everything");
  const oneTunnel = JSON.stringify({ keepRunning: [tunnelTask] });
  assert.deepEqual(runner.parseHostCheckPlan(`${valid}${HOST_CHECK_PLAN_PREFIX}${oneTunnel}\n`), [], "doubled plan stops everything");
  assert.deepEqual(runner.parseHostCheckPlan(`${HOST_CHECK_PLAN_PREFIX}{not json}\n`), [], "unreadable JSON stops everything");
  assert.deepEqual(runner.parseHostCheckPlan(`${HOST_CHECK_PLAN_PREFIX}${JSON.stringify({ keepRunning: [tunnelTask], extra: 1 })}\n`), [], "extra keys stop everything");
  assert.deepEqual(runner.parseHostCheckPlan(`${HOST_CHECK_PLAN_PREFIX}${JSON.stringify({ keepRunning: [tunnelTask, sidecarTask] })}\n`), [], "unexpected service stops everything");
  assert.deepEqual(runner.parseHostCheckPlan(`${HOST_CHECK_PLAN_PREFIX}${JSON.stringify({ keepRunning: [tunnelTask, tunnelTask] })}\n`), [], "duplicate entry stops everything");
  const doubled = stagedRun(context, "dry", {
    checkOutput: { result: { code: 0, stdout: `${valid}${HOST_CHECK_PLAN_PREFIX}${oneTunnel}\n` } },
  });
  assert.equal(await runGo(doubled.paths, doubled.steps), 0);
  const checks = (receiptsIn(doubled.paths.receipts.dry)[0] as { installChecks?: { target: string; planWarning?: string } }).installChecks;
  assert.deepEqual(checks, { target: "passed", planWarning: "multiple host check plan lines" });
});

void test("when --check names tunnel and relay unchanged, the runner leaves them running and keeps full tasks for rollback", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  const digest = sha256(readFileSync(paths.go));
  const snapshotFile = join(paths.owned, `${digest}.host-state.json`);
  const orphanSnapshot = join(paths.owned, `${"c".repeat(64)}.host-state.json`);
  writeFileSync(snapshotFile, JSON.stringify({ version: 1, inputs: { config: "f".repeat(64) } }));
  writeFileSync(orphanSnapshot, JSON.stringify({ version: 1, inputs: { config: "0".repeat(64) } }));
  steps.unpack = () => {
    mkdirSync(releaseDir, { recursive: true });
    return Promise.resolve({ releaseDir, bin: "bin.js", keepRunning: [...keptPair], hostStateFile: snapshotFile });
  };
  const fake = fakeIo();
  wire(steps, releaseDir, fake.io);
  assert.equal(await runGo(paths, steps), 0);
  assert.deepEqual(fake.events, ["stop cairn.sidecar,cairn.connector", "host-state save", "install --role", `start ${cairnOnly}`]);
  assert.deepEqual(fake.children[1], ["bin.js", "install", "--role", "host", "--herdr", "herdr", "--overwrite", "--expect-host-state", snapshotFile]);
  assert.deepEqual(fake.required(), goFields().expectedTasks, "every expected task including tunnel and relay must still be Running");
  const stoppedRecord = JSON.parse(readFileSync(join(paths.owned, `${digest}.stopped.json`), "utf8")) as { tasks: string[] };
  assert.deepEqual(stoppedRecord.tasks, ["cairn.relay", "cairn.sidecar", "cairn.connector", "cairn.tunnel"], "stopped list keeps tunnel and relay for resumeRestore");
  assert.equal(existsSync(snapshotFile), false, "private snapshot file is removed after finish");
  assert.equal(existsSync(orphanSnapshot), false, "orphaned snapshot from an earlier killed run is removed by name");
  assert.equal(JSON.stringify(receiptOf(paths)).includes("f".repeat(64)), false, "snapshot hashes never enter the receipt");
});

void test("way back stops and restarts tunnel and relay too when they were kept running (rollBack and resumeRestore)", async (context) => {
  // (a) rollBack with tunnel and relay kept running.
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"), { canary: () => Promise.reject(new Error("canary failed")) });
  steps.unpack = () => {
    mkdirSync(releaseDir, { recursive: true });
    return Promise.resolve({ releaseDir, bin: "bin.js", keepRunning: ["cairn.relay", "cairn.tunnel"] });
  };
  const fake = fakeIo();
  wire(steps, releaseDir, fake.io);
  assert.equal(await runGo(paths, steps), 1);
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
  assert.deepEqual(fake.events, [
    "stop cairn.sidecar,cairn.connector", "host-state save", "install --role", `start ${cairnOnly}`,
    "model-gateway close", `stop ${cairnOnly}`, "host-state restore", `start ${cairnOnly}`,
  ]);

  // (b) resumeRestore after a restart when tunnel and relay were kept running before install.
  const { paths: cutPaths, steps: cutSteps, releaseDir: cutRelease } = harness(context, trackGo("cairn"));
  cutSteps.unpack = () => {
    mkdirSync(cutRelease, { recursive: true });
    return Promise.resolve({ releaseDir: cutRelease, bin: "bin.js", keepRunning: ["cairn.relay", "cairn.tunnel"] });
  };
  const cutFake = fakeIo({ code: 0 }, {
    unhealthy: target,
    child: (args) => {
      if (args[2] !== "restore") return undefined;
      writeFileSync(planOf(cutPaths), JSON.stringify({ step: "begun" }));
      return { code: null, stdout: "", timedOut: false, stderr: "" };
    },
  });
  wire(cutSteps, cutRelease, cutFake.io);
  await runGo(cutPaths, cutSteps);
  const after = fakeIo({ code: 0 }, { child: (args) => { if (args[2] === "restore") rmSync(planOf(cutPaths)); return undefined; } });
  after.io.releasePaths = { releases: currentNames(cutPaths, cutRelease), recordPath: join(cutPaths.root, "state", "install-record.json") };
  assert.equal(await runner.resumeRestore(cutPaths, after.io), 0);
  assert.deepEqual(after.events, [`stop ${cairnOnly}`, "host-state restore", `start ${allTasks}`]);
});

void test("exit 6 host-state drift restarts all Cairn tasks on both tracks when unchanged, and any fallback rolls back stopping tunnel and relay too", async (context) => {
  const driftLine = `${HOST_STATE_CHANGED_CODE} (config,keys): cairn: Host state changed since --check (config, keys); Cairn's files and tasks are unchanged.\n`;
  const unverifiedLine = `${HOST_STATE_UNVERIFIED_CODE}: cairn: Cannot verify expected host state: snapshot unreadable; Cairn's files and tasks are unchanged.\n`;
  for (const [label, track, mode] of [
    ["cairn track exit 6 zero-write", "cairn", "exit6-clean"],
    ["herdr track exit 6 zero-write", "herdr", "exit6-clean"],
    ["herdr track exit 6 unverified zero-write", "herdr", "exit6-unverified"],
    ["herdr track exit 6 with runner fingerprint drift rolls back", "herdr", "exit6-mutated"],
    ["herdr track non-exit-6 InstallRefused still rolls back", "herdr", "herdr-refusal"],
  ] as const) {
    const { paths, steps, releaseDir, neighbour } = harness(context, trackGo(track));
    const configPath = join(paths.root, "config.json");
    const recordPath = join(paths.root, "install-record.json");
    const releases = join(paths.root, "stage");
    const current = join(releases, "current");
    const junction = process.platform === "win32" ? "junction" : "dir";
    writeFileSync(configPath, "{}");
    writeFileSync(recordPath, JSON.stringify({ releaseLink: { intended: null } }));
    symlinkSync(neighbour, current, junction);
    const snapshotFile = join(paths.owned, `${sha256(readFileSync(paths.go))}.host-state.json`);
    writeFileSync(snapshotFile, JSON.stringify({ version: 1, inputs: { config: "e".repeat(64) } }));
    const basePreflight = steps.preflight;
    steps.preflight = async (run) => ({ ...await basePreflight(run), configPath });
    steps.unpack = () => {
      mkdirSync(releaseDir, { recursive: true });
      return Promise.resolve({ releaseDir, bin: "bin.js", keepRunning: [...keptPair], hostStateFile: snapshotFile });
    };
    const fake = fakeIo({ code: 0 }, {
      child: (args) => {
        if (args[1] !== "install") return undefined;
        if (mode === "exit6-mutated") writeFileSync(configPath, '{"mutated":true}');
        if (mode === "herdr-refusal") return { code: 1, stdout: "", timedOut: false, stderr: `${coded}\n` };
        if (mode === "exit6-unverified") return { code: HOST_STATE_CHANGED_EXIT_CODE, stdout: "", timedOut: false, stderr: unverifiedLine };
        return { code: HOST_STATE_CHANGED_EXIT_CODE, stdout: "", timedOut: false, stderr: driftLine };
      },
    });
    const baseShell = fake.io.powershell;
    const io = {
      ...fake.io,
      releasePaths: { releases, recordPath },
      powershell: (script: string, env: Record<string, string>, timeout: number) => {
        if (env.CAIRN_RUNNER_EXPORT === undefined) return baseShell(script, env, timeout);
        return Promise.resolve({ definitions: Object.fromEntries(env.CAIRN_RUNNER_EXPORT.split(",").map((name) => [name, Buffer.from("<Task/>").toString("base64")])) });
      },
    };
    wire(steps, releaseDir, io);
    const exit = await runGo(paths, steps);
    const receipt = receiptOf(paths) as Receipt & { hostStateChanged?: string[]; hostStateUnverified?: string };
    if (mode === "exit6-clean" || mode === "exit6-unverified") {
      assert.equal(exit, EXIT_CODES.REFUSED, label);
      assert.equal(receipt.outcome, "REFUSED", label);
      if (mode === "exit6-clean") assert.deepEqual(receipt.hostStateChanged, ["config", "keys"], label);
      else assert.match(receipt.hostStateUnverified ?? "", new RegExp(`^${HOST_STATE_UNVERIFIED_CODE}: `, "u"), label);
      assert.deepEqual(fake.events, ["stop cairn.sidecar,cairn.connector", "host-state save", "install --role", `start ${cairnOnly}`], label);
      assert.equal(existsSync(releaseDir), false, label);
      assert.equal(JSON.stringify(receipt).includes("e".repeat(64)), false, label);
    } else {
      assert.equal(exit, 1, label);
      assert.equal(receipt.outcome, "ROLLED-BACK", label);
      assert.deepEqual(fake.events, [
        "stop cairn.sidecar,cairn.connector", "host-state save", "install --role",
        "model-gateway close", `stop ${cairnOnly}`, "host-state restore", `start ${cairnOnly}`,
      ], `${label}: way back stops and restarts tunnel and relay too`);
    }
  }
});

void test("recheck after a judge wait refreshes keepRunning, and a failed store save with kept tasks restarts a dead kept task without waiting on still-running ones", async (context) => {
  // 1. After a judge wait causes saveStores to return undefined, steps.recheck refreshes keepRunning and snapshot path.
  const { paths: waitPaths, steps: waitSteps, releaseDir: waitRelease } = harness(context, trackGo("cairn"));
  const firstSnapshot = join(waitPaths.owned, "first-snapshot.json");
  const refreshedSnapshot = join(waitPaths.owned, "refreshed-snapshot.json");
  waitSteps.unpack = () => {
    mkdirSync(waitRelease, { recursive: true });
    return Promise.resolve({ releaseDir: waitRelease, bin: "bin.js", keepRunning: [...keptPair], hostStateFile: firstSnapshot });
  };
  let recheckCalls = 0;
  waitSteps.recheck = () => {
    recheckCalls += 1;
    return Promise.resolve({ keepRunning: [], hostStateFile: refreshedSnapshot });
  };
  let saveCalls = 0;
  const fakeWait = fakeIo();
  waitSteps.saveStores = (run, checked, bin, releaseDir) => {
    saveCalls += 1;
    if (saveCalls === 1) return Promise.resolve(undefined);
    return saveStores(run, checked, bin, releaseDir, fakeWait.io);
  };
  waitSteps.deploy = (run, checked, bin, releaseDir) => deploy(run, checked, bin, releaseDir, fakeWait.io);
  assert.equal(await runGo(waitPaths, waitSteps), 0);
  assert.equal(recheckCalls, 1, "recheck runs once after a judge wait");
  assert.deepEqual(fakeWait.events, [`stop ${cairnOnly}`, "host-state save", "install --role", `start ${cairnOnly}`]);
  assert.deepEqual(fakeWait.children[1], ["bin.js", "install", "--role", "host", "--herdr", "herdr", "--overwrite", "--expect-host-state", refreshedSnapshot]);

  // 2a. Failed store save with kept tasks where a kept task died on its own during the stop: restart passes all cairnTasks so it is restarted.
  const { paths: savePaths, steps: saveSteps, releaseDir: saveRelease } = harness(context, trackGo("cairn"));
  saveSteps.unpack = () => {
    mkdirSync(saveRelease, { recursive: true });
    return Promise.resolve({ releaseDir: saveRelease, bin: "bin.js", keepRunning: [...keptPair] });
  };
  let tunnelAlive = false;
  const startedNames: string[] = [];
  const fakeSave = fakeIo({ code: 0 }, {
    child: (args) => args[2] === "save" ? { code: 1, stdout: "", timedOut: false, stderr: "save failed\n" } : undefined,
  });
  const baseSaveShell = fakeSave.io.powershell;
  const saveIo: DeployIo = {
    ...fakeSave.io,
    powershell: (script, env, timeout) => {
      if (env.CAIRN_RUNNER_START !== undefined) {
        const names = env.CAIRN_RUNNER_START.split(",");
        startedNames.push(...names);
        if (names.includes(tunnelTask)) tunnelAlive = true;
        return Promise.resolve({ skipped: names.filter((name) => name === relayTask) });
      }
      if (env.CAIRN_RUNNER_TASKS !== undefined) {
        return Promise.resolve({
          tasks: Object.fromEntries(env.CAIRN_RUNNER_TASKS.split(",").map((name) => [name, name === tunnelTask && !tunnelAlive ? "Ready" : "Running"])),
        });
      }
      return baseSaveShell(script, env, timeout);
    },
  };
  wire(saveSteps, saveRelease, saveIo);
  assert.equal(await runGo(savePaths, saveSteps), EXIT_CODES.REFUSED);
  assert.equal(receiptOf(savePaths).outcome, "REFUSED");
  assert.ok(startedNames.includes(tunnelTask), `restart must include dead kept task ${tunnelTask}, got ${startedNames.join(",")}`);
  assert.equal(tunnelAlive, true, "dead kept task is started again");

  // 2b. Failed stopTasks (partialStop=true) with kept tasks staying Running: skipped kept tasks must not delay restart.
  const { paths: stopPaths, steps: stopSteps, releaseDir: stopRelease } = harness(context, trackGo("cairn"));
  const stopState = join(stopPaths.root, "state");
  mkdirSync(stopState, { recursive: true });
  stopSteps.unpack = () => {
    mkdirSync(stopRelease, { recursive: true });
    return Promise.resolve({ releaseDir: stopRelease, bin: "bin.js", keepRunning: [...keptPair] });
  };
  let restarting = false;
  let restartPauses = 0;
  let now = issued;
  const fakeStop = fakeIo();
  const baseStopShell = fakeStop.io.powershell;
  const stopIo: DeployIo = {
    ...fakeStop.io,
    releasePaths: { releases: currentNames(stopPaths, stopRelease), recordPath: join(stopState, "install-record.json") },
    now: () => now,
    pause: (milliseconds) => { if (restarting) restartPauses += 1; now += milliseconds; return Promise.resolve(); },
    powershell: (script, env, timeout) => {
      if (env.CAIRN_RUNNER_STOP !== undefined) return Promise.reject(new Error("stop timed out"));
      if (env.CAIRN_RUNNER_START !== undefined) {
        restarting = true;
        const names = env.CAIRN_RUNNER_START.split(",");
        return Promise.resolve({ skipped: names.filter((name) => keptPair.includes(name)) });
      }
      return baseStopShell(script, env, timeout);
    },
  };
  wire(stopSteps, stopRelease, stopIo);
  assert.equal(await runGo(stopPaths, stopSteps), EXIT_CODES.REFUSED);
  assert.equal(receiptOf(stopPaths).outcome, "REFUSED");
  assert.equal(restartPauses, 0, "kept tasks skipped by START_TASKS_SCRIPT do not trigger the 60s partialStop wait");
});

void test("a kept task that died during install is started by deploy and the update ends DONE", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn"));
  steps.unpack = () => {
    mkdirSync(releaseDir, { recursive: true });
    return Promise.resolve({ releaseDir, bin: "bin.js", keepRunning: [...keptPair] });
  };
  let tunnelAlive = true;
  let now = issued;
  const startedNames: string[] = [];
  const fake = fakeIo({ code: 0 }, {
    child: (args) => {
      if (args[1] === "install") tunnelAlive = false;
      return undefined;
    },
  });
  const baseShell = fake.io.powershell;
  const io: DeployIo = {
    ...fake.io,
    now: () => now,
    pause: (milliseconds) => { now += milliseconds; return Promise.resolve(); },
    powershell: (script, env, timeout) => {
      if (env.CAIRN_RUNNER_START !== undefined) {
        const names = env.CAIRN_RUNNER_START.split(",");
        startedNames.push(...names);
        if (names.includes(tunnelTask)) tunnelAlive = true;
        return Promise.resolve({ skipped: names.filter((name) => name === relayTask) });
      }
      if (env.CAIRN_RUNNER_TASKS !== undefined) {
        return Promise.resolve({
          tasks: Object.fromEntries(env.CAIRN_RUNNER_TASKS.split(",").map((name) => [name, name === tunnelTask && !tunnelAlive ? "Ready" : "Running"])),
        });
      }
      return baseShell(script, env, timeout);
    },
  };
  wire(steps, releaseDir, io);
  assert.equal(await runGo(paths, steps), 0);
  assert.equal(receiptOf(paths).outcome, "DONE");
  assert.ok(startedNames.includes(tunnelTask), `deploy must include dead kept task ${tunnelTask}, got ${startedNames.join(",")}`);
  assert.equal(tunnelAlive, true, "dead kept task is started after install");
});

void test("run mode through real unpack parses keepRunning, stops only non-kept tasks, and passes --expect-host-state to install", async (context) => {
  const planLine = `${HOST_CHECK_PLAN_PREFIX}${JSON.stringify({ keepRunning: keptPair })}\nHost install check passed\n`;
  const { paths, steps, releases } = stagedRun(context, "run", {
    checkOutput: { result: { code: 0, stdout: planLine } },
  });
  const digest = sha256(readFileSync(paths.go));
  const snapshotFile = join(paths.owned, `${digest}.host-state.json`);
  const releaseDir = join(releases, `cairn-${target}`);
  const fake = fakeIo();
  wire(steps, releaseDir, fake.io);
  assert.equal(await runGo(paths, steps), 0);
  assert.deepEqual(fake.events, ["stop cairn.sidecar,cairn.connector", "host-state save", "install --role", `start ${cairnOnly}`]);
  const installCall = fake.children.find((args) => args[1] === "install");
  assert.ok(installCall !== undefined, "install was called");
  assert.deepEqual(installCall.slice(1), ["install", "--role", "host", "--herdr", "herdr", "--overwrite", "--expect-host-state", snapshotFile]);

  // Joined with journal: exit 6 refusal with keepRunning ends journal "refused"; rollback with keepRunning stops tunnel & relay too and ends journal "went-back".
  const exit6 = stagedRun(context, "run", { checkOutput: { result: { code: 0, stdout: planLine } } });
  const exit6Digest = sha256(readFileSync(exit6.paths.go));
  const exit6Release = join(exit6.releases, `cairn-${target}`);
  const exit6Fake = fakeIo({ code: HOST_STATE_CHANGED_EXIT_CODE, stderr: `${HOST_STATE_CHANGED_CODE} (config): changed\n` });
  exit6Fake.io.releasePaths = { releases: currentNames(exit6.paths, exit6Release), recordPath: join(exit6.paths.root, "state", "install-record.json") };
  mkdirSync(join(exit6.paths.root, "state"), { recursive: true });
  writeFileSync(join(exit6.paths.root, "state", "install-record.json"), JSON.stringify({ intended: null }));
  wire(exit6.steps, exit6Release, exit6Fake.io);
  assert.equal(await runGo(exit6.paths, exit6.steps), EXIT_CODES.REFUSED);
  assert.equal((JSON.parse(readFileSync(runner.runJournalPath(exit6.paths, exit6Digest), "utf8")) as { end: string }).end, "refused");

  const rbKept = stagedRun(context, "run", { checkOutput: { result: { code: 0, stdout: planLine } } });
  const rbDigest = sha256(readFileSync(rbKept.paths.go));
  const rbRelease = join(rbKept.releases, `cairn-${target}`);
  const rbFake = fakeIo({ code: 1, stderr: "install failed\n" });
  wire(rbKept.steps, rbRelease, rbFake.io);
  assert.equal(await runGo(rbKept.paths, rbKept.steps), 1);
  assert.equal(receiptOf(rbKept.paths).outcome, "ROLLED-BACK");
  const rbJournal = JSON.parse(readFileSync(runner.runJournalPath(rbKept.paths, rbDigest), "utf8")) as RunJournal;
  assert.equal(rbJournal.end, "went-back");
  assert.equal(rbJournal.direction, "back");
  assert.ok(rbJournal.steps.some((entry) => entry.name === "rollback-stop"), "way-back journal records rollback-stop");
  const stopEvents = rbFake.events.filter((event) => event.startsWith("stop "));
  assert.equal(stopEvents.length, 2, "forward stop + way-back stop");
  assert.ok(!stopEvents[0]!.includes(tunnelTask) && !stopEvents[0]!.includes(relayTask), "forward stop keeps tunnel and relay up");
  assert.ok(stopEvents[1]!.includes(tunnelTask) && stopEvents[1]!.includes(relayTask), "way-back stop stops tunnel and relay too");
});

void test("a review read after installation uses the current phase budget", async (context) => {
  let readBudget: number | undefined;
  const { paths, steps } = harness(context, trackGo("cairn"));
  const preflight = steps.preflight;
  steps.preflight = async (run) => ({ ...await preflight(run),
    readReviewHistory: (_bin: string, _dir: string, left?: (ceiling: number) => number) => {
      readBudget = left?.(100);
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ content: [{ type: "text", text: "[]" }] }), timedOut: false, stderr: "" });
    },
  });
  assert.equal(await runGo(paths, steps), 0);
  assert.equal(readBudget, 100);
});

void test("rollback Herdr reads use the rollback budget at entry and after startup", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("herdr")), digest = goDigestOf(paths);
  const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt: {}, step: () => undefined, left: () => 0 };
  const checked = await steps.preflight(run);
  const budgets: (number | undefined)[] = [];
  checked.readHerdr = (left) => {
    budgets.push(left?.(100));
    return Promise.resolve(resumeSnapshot(false));
  };
  mkdirSync(runner.runDir(paths, digest), { recursive: true });
  await runner.updateRollback(run, checked, "bin.js", releaseDir, paths.owned, (wayBack) => rollBack(wayBack, checked, "bin.js", releaseDir, paths.owned, fakeIo().io));
  assert.deepEqual(budgets, [100, 100]);
});

void test("hidden update children relay stdout and stderr independently before returning their exit code", () => {
  const source = readFileSync(new URL("./host-deploy-runner.mts", import.meta.url), "utf8");
  const launcher = source.slice(source.indexOf("$start=[Diagnostics.ProcessStartInfo]"), source.indexOf("const result = await launchPowerShell(launch"));
  for (const [stream, destination] of [["Output", "$outStream"], ["Error", "$errStream"]]) {
    assert.ok(launcher.includes(`$start.RedirectStandard${stream}=$true`), stream);
    assert.ok(launcher.includes(`${destination}=[Console]::OpenStandard${stream}()`), stream);
    assert.ok(launcher.includes(`$process.Standard${stream}.BaseStream.CopyToAsync(${destination})`), stream);
  }
  assert.match(launcher, /\[void\]\$stdout\.GetAwaiter\(\)\.GetResult\(\)[\s\S]*\[void\]\$stderr\.GetAwaiter\(\)\.GetResult\(\)[\s\S]*\$outStream\.Flush\(\)[\s\S]*\$errStream\.Flush\(\)[\s\S]*exit \$process\.ExitCode/u);
});

void test("Windows update child relay preserves JSON stdout, stderr and a nonzero exit", { skip: process.platform !== "win32" }, assertWindowsUpdateChildRelay);

void test("a checkpoint write error after rollback preserves the successful result", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
  const folder = runner.runDir(paths, digest), clockFile = join(folder, "rollback-time.json");
  mkdirSync(folder, { recursive: true });
  const receipt: Record<string, unknown> = {};
  const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt, step: () => undefined, left: () => 0 };
  await runner.updateRollback(run, await steps.preflight(run), "bin.js", releaseDir, paths.owned, () => {
    rmSync(clockFile);
    mkdirSync(clockFile);
    return Promise.resolve();
  });
  assert.match(String(receipt.rollbackClockError), /EISDIR|ENOTDIR|EPERM/u);
});

void test("refused or timed-out restores can restart an untouched candidate with recovery armed", async (context) => {
  for (const code of [1, 2, 3, 4, null]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
    mkdirSync(runner.runDir(paths, digest), { recursive: true });
    mkdirSync(releaseDir, { recursive: true });
    const receipt: Record<string, unknown> = {};
    const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt, step: () => undefined,
      left: (ceiling: number) => ceiling, recoverable: true };
    const fake = fakeIo({ code: 0 }, { served: target, child: (args) => args[2] === "restore"
      ? { code, timedOut: code === null, stdout: "", stderr: "Restore refused.\nRun restore --replace-changed\n" } : undefined });
    fake.io.releasePaths = { releases: currentNames(paths, releaseDir), recordPath: join(paths.root, "install-record.json") };
    await assert.rejects(rollBack(run, await steps.preflight(run), "bin.js", releaseDir, paths.owned, fake.io), /Restore refused/u);
    assert.equal((receipt.rollbackRestart as { healthy?: boolean } | undefined)?.healthy, true, String(code));
    assert.deepEqual([...fake.disabled], [], String(code));
    if (code !== null && code >= 2) assert.equal(receipt.restoreCommand, "Run restore --replace-changed");
  }
});

void test("rollback checks restore admission before stopping candidate tasks", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
  const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt: {}, step: () => undefined,
    left: (ceiling: number) => ceiling, recoverable: true };
  const fake = fakeIo({ code: 0 }, { restoreAdmission: {
    code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Windows host-state restore is busy.",
  } });
  await assert.rejects(rollBack(run, await steps.preflight(run), "bin.js", releaseDir, paths.owned, fake.io), /restore is busy/u);
  assert.ok(!fake.events.some(event => event.startsWith("stop ")));
  assert.equal(fake.disabled.size, 0);
});

void test("interrupted rollback retries a transient admission check and skips it after restore completed", async (context) => {
  for (const restored of [false, true]) {
    const { paths } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
    writeJournal(paths, digest, "install");
    writeFileSync(join(paths.owned, `${digest}.stopped.json`), JSON.stringify({ digest, target, rollback, tasks: cairnOnly.split(",") }));
    const releases = join(paths.root, "releases");
    writeInterruptedBackup(paths, digest, releases, restored ? "finished" : "healthy candidate");
    let checks = 0;
    const fake = fakeIo();
    fake.io.releasePaths = { releases, recordPath: join(paths.root, "install-record.json") };
    fake.io.restoreAdmission = () => Promise.resolve(++checks === 1
      ? { code: 1, stdout: "", timedOut: false, stderr: "Check unavailable." }
      : { code: 0, stdout: HOST_STATE_RESTORE_READY, timedOut: false });
    await runner.recoverUpdate(paths, digest, fake.io);
    assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
    assert.equal(checks, restored ? 0 : 2);
    assert.equal(fake.events.includes("host-state restore"), !restored);
  }
});

void test("normal rollback leaves the candidate stopped when restore admission refuses", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
  mkdirSync(runner.runDir(paths, digest), { recursive: true });
  mkdirSync(releaseDir, { recursive: true });
  const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt: {}, step: () => undefined,
    left: (ceiling: number) => ceiling, recoverable: true };
  const fake = fakeIo({ code: 0 }, { served: target, child: args => args[2] === "restore"
    ? { code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Windows host-state restore is busy." } : undefined });
  fake.io.releasePaths = { releases: currentNames(paths, releaseDir), recordPath: join(paths.root, "install-record.json") };
  await assert.rejects(rollBack(run, await steps.preflight(run), "bin.js", releaseDir, paths.owned, fake.io), /restore is busy/u);
  assert.ok(!fake.events.some(event => event.startsWith("start ")));
  assert.ok(!("rollbackRestart" in run.receipt));
});

void test("interrupted update keeps its journal open when the restore itself refuses admission", async (context) => {
  const { paths } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
  writeJournal(paths, digest, "install");
  writeFileSync(join(paths.owned, `${digest}.stopped.json`), JSON.stringify({ digest, target, rollback, tasks: cairnOnly.split(",") }));
  const releases = join(paths.root, "releases");
  writeInterruptedBackup(paths, digest, releases, "healthy candidate");
  const refusal = { code: HOST_STATE_RESTORE_WAIT_EXIT_CODE, stdout: "", timedOut: false, stderr: "Gateways are moving to next." };
  let blocked = true;
  const fake = fakeIo({ code: 0 }, { child: args => args[2] === "restore" && blocked ? refusal : undefined });
  fake.io.releasePaths = { releases, recordPath: join(paths.root, "install-record.json") };
  for (let wake = 0; wake < 3; wake += 1) {
    assert.equal(await runner.recoverUpdate(paths, digest, fake.io), 1);
    assert.equal(existsSync(runner.runResultPath(paths, digest)), false);
    assert.equal((JSON.parse(readFileSync(runner.runJournalPath(paths, digest), "utf8")) as RunJournal).end, null);
    assert.ok(!fake.events.some(event => event.startsWith("start ")));
  }
  blocked = false;
  await runner.recoverUpdate(paths, digest, fake.io);
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
});

void test("rollback leaves unsaved scheduled tasks enabled", async (context) => {
  for (const task of ["cairn.backup-fixture", "cairn.post-install-fixture"]) {
    const { paths, steps, releaseDir } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
    mkdirSync(runner.runDir(paths, digest), { recursive: true });
    const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt: {}, step: () => undefined,
      left: (ceiling: number) => ceiling, recoverable: true };
    const fake = fakeIo({ code: 0 }, { startedByInstall: task });
    await rollBack(run, await steps.preflight(run), "bin.js", releaseDir, paths.owned, fake.io);
    assert.equal(fake.disabled.has(task), false, task);
  }
});

void test("sign-in retries an unfinished restore with a journal while Herdr stays running", async (context) => {
  const { paths, recordPath } = await cutOff(context, "begun", true);
  const plan = planOf(paths);
  const fake = fakeIo({ code: 0 }, { updateState: "Running", tasks: { "cairn.herdr": "Running" },
    child: (args) => { if (args[2] === "restore") rmSync(plan); return undefined; } });
  fake.io.releasePaths = { releases: join(paths.root, "releases"), recordPath };
  assert.equal(await runner.scheduledUpdate(paths, true, fake.io), 0);
  assert.equal(existsSync(plan), true, "minute wakes leave ended restores for sign-in");
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io), 0);
  assert.equal(existsSync(plan), false);
  assert.equal(receiptOf(paths).outcome, "ROLLED-BACK");
});

void test("sign-in leaves an exhausted recoverable restore to manual recovery", async (context) => {
  const { paths, resume } = await cutOff(context, "begun", true), digest = goDigestOf(paths);
  const folder = runner.runDir(paths, digest);
  writeFileSync(join(folder, "switch-intent.json"), JSON.stringify({ digest }));
  writeFileSync(join(folder, "rollback-time.json"), JSON.stringify({ attempts: 2, used: runner.ROLLBACK_RUN_MS }));
  const plan = readFileSync(planOf(paths));
  const after = await resume();
  assert.deepEqual(after.events, []);
  assert.deepEqual(readFileSync(planOf(paths)), plan);
});

void test("retry after file restoration preserves the original Herdr pane check", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("herdr")), digest = goDigestOf(paths);
  const backup = join(paths.owned, `${digest}.stores`);
  mkdirSync(backup);
  const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt: {}, step: () => undefined,
    left: (ceiling: number) => ceiling, recoverable: true };
  const original = resumeSnapshot(false);
  const drifted = { ...original, panes: [] };
  const checked = await steps.preflight(run);
  let reads = 0;
  checked.readHerdr = () => Promise.resolve(++reads === 1 ? original : drifted);
  const fake = fakeIo({ code: 0 }, { child: (args) => {
    if (args[2] === "restore") writeFileSync(join(backup, "restore-done.json"), JSON.stringify({ step: "files", completedLines: ["Files restored"] }));
    return undefined;
  } });
  const shell = fake.io.powershell;
  fake.io.powershell = (script, env, timeout) => script.includes("$bootIdentity")
    ? Promise.resolve({ bootIdentity: "same boot" }) : shell(script, env, timeout);
  await assert.rejects(rollBack(run, checked, "bin.js", releaseDir, backup, fake.io), /Herdr identity or panes changed/u);
  await assert.rejects(rollBack({ ...run, receipt: {} }, checked, "bin.js", releaseDir, backup, fake.io), /Herdr identity or panes changed/u);
  assert.equal(fake.events.filter((event) => event === "host-state restore").length, 1);
});

void test("retry after a sidecar health failure does not stop Herdr a second time", async (context) => {
  const { paths, steps, releaseDir } = harness(context, trackGo("herdr")), digest = goDigestOf(paths);
  const backup = join(paths.owned, `${digest}.stores`);
  mkdirSync(backup);
  const run = { paths, digest, go: parseGo(goBytesOf(paths), Date.now()), receipt: {}, step: () => undefined,
    left: (ceiling: number) => ceiling, recoverable: true };
  const checked = await steps.preflight(run);
  writeFileSync(join(backup, "restore-done.json"), JSON.stringify({ step: "files", completedLines: [HERDR_WENT_BACK] }));
  const fake = fakeIo({ code: 0 }, { unhealthy: rollback });
  await assert.rejects(rollBack(run, checked, "bin.js", releaseDir, backup, fake.io), /served stamp or health is wrong/u);
  fake.io.loopbackRead = () => Promise.resolve({ served: rollback, health: "ok", accessVerification: "on" });
  await rollBack({ ...run, receipt: {} }, checked, "bin.js", releaseDir, backup, fake.io);
  assert.equal(fake.events.filter((event) => event === "stop cairn.herdr").length, 1);
});

void test("the scheduler reconciles an earlier open journal before claiming a new go", async (context) => {
  const { paths, steps } = harness(context, { ...goAt("dry"), track: "cairn" });
  const older = "a".repeat(64);
  writeJournal(paths, older, "preflight");
  const fake = fakeIo();
  fake.io.now = () => Date.parse(goAt("dry").issuedAt);
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io, steps), 0);
  const closed = JSON.parse(readFileSync(runner.runJournalPath(paths, older), "utf8")) as RunJournal;
  assert.equal(closed.end, "refused");
  const receipt = JSON.parse(readFileSync(join(paths.receipts.dry, `${goDigestOf(paths)}.json`), "utf8")) as { outcome: string };
  assert.equal(receipt.outcome, "DRY");
});

void test("manual recovery can end one of multiple interrupted journals and repeat end safely", async (context) => {
  const { paths } = harness(context, trackGo("cairn")), digest = goDigestOf(paths), unreadable = "b".repeat(64);
  writeJournal(paths, digest, "install");
  writeJournal(paths, unreadable, "install");
  writeFileSync(runner.runJournalPath(paths, unreadable), "{");
  const fake = fakeIo();
  assert.match(await runner.endUpdate(paths, digest, undefined, "", fake.io), /as failed/u);
  assert.equal(fake.scripts.some(({ env }) => env.CAIRN_RECOVERY_ENABLE === "0"), false);
  assert.match(await runner.endUpdate(paths, digest, "went-back", "Restored by hand", fake.io), /as went-back/u);
  assert.match(await runner.endUpdate(paths, digest, undefined, "", fake.io), /already ended \(went-back\)/u);
  assert.match(await runner.endUpdate(paths, unreadable, "stayed", "Verified", fake.io), /as stayed .*damaged copy kept/u);
  assert.equal(fake.scripts.some(({ env }) => env.CAIRN_RECOVERY_ENABLE === "0"), true);

  const fresh = harness(context, trackGo("cairn")), held = goDigestOf(fresh.paths), plan = planOf(fresh.paths);
  writeJournal(fresh.paths, held, "install");
  writeFileSync(join(mkdirSync(dirname(plan), { recursive: true })!, runner.RESTORE_PLAN_FILE), "{}");
  runner.publishHold(fresh.paths, held, parseGo(goBytesOf(fresh.paths), Date.now()), fake.io);
  writeFileSync(decisionFile(fresh.paths, held), '{"word":"open","outcome":"DONE"}');
  await runner.closeRunJournal(fresh.paths, held, "stayed", "Verified", pastJournalDeadLimit(), fake.io);
  assert.deepEqual([await runGo(fresh.paths, fresh.steps), (JSON.parse(readFileSync(runner.runJournalPath(fresh.paths, held), "utf8")) as RunJournal).end], [0, "stayed"]);
  writeFileSync(fresh.paths.go, encode({ ...trackGo("cairn"), issuedAt: new Date(Date.now() - 1000).toISOString() }));
  assert.equal(await runGo(fresh.paths, fresh.steps), 0);
});

void test("the scheduled update keeps the switch preparation error when recovery restarts the old release", async (context) => {
  const { paths, steps } = harness(context, trackGo("cairn")), digest = goDigestOf(paths);
  const fake = fakeIo();
  fake.io.now = Date.now;
  steps.saveStores = (run) => {
    writeFileSync(join(paths.owned, `${digest}.stopped.json`), JSON.stringify({ digest, target, rollback, tasks: run.go.expectedTasks.filter((name) => name !== "cairn.herdr") }));
    return Promise.reject(new Error("saved release could not be read"));
  };
  assert.equal(await runner.scheduledUpdate(paths, false, fake.io, steps), 2);
  const receipt = readFileSync(join(paths.receipts.run, `${digest}.json`), "utf8");
  assert.equal((JSON.parse(receipt) as { interruptedBy: string }).interruptedBy, "saved release could not be read");
  assert.equal(fake.events.at(-1), `start ${cairnOnly}`);
});

void test("the runner records a wanted switch only when the new build stays serving, never after a way back", async (context) => {
  const { pendingSwitchPath } = await import("./host-deploy-pointer.mts");
  const stageRunner = (releaseDir: string) => {
    const targetDir = join(releaseDir, "scripts", "host-deploy");
    mkdirSync(targetDir, { recursive: true });
    for (const { name, source } of runner.runnerFiles()) writeFileSync(join(targetDir, name), readFileSync(source));
  };
  for (const outcome of ["DONE", "RESUME-UNCONFIRMED", "EXTERNAL-OUTAGE", "ROLLED-BACK", "REFUSED"] as const) {
    const { paths, steps, releaseDir } = harness(context, trackGo(outcome === "RESUME-UNCONFIRMED" ? "herdr" : "cairn"));
    stageRunner(releaseDir);
    const configPath = join(paths.root, "config.json");
    writeFileSync(configPath, JSON.stringify({ connector: { paths: { spawnRoot: paths.root } } }));
    let reads = 0;
    const preflight = steps.preflight;
    steps.preflight = async (run) => outcome === "REFUSED" ? Promise.reject(new Refused("refused")) : ({
      ...await preflight(run), configPath,
      readHerdr: (_budget, includePanes) => Promise.resolve(includePanes ? herdrSnapshot({ panes: [] }) : outcome === "RESUME-UNCONFIRMED" && ++reads > 1 ? { ...resumeSnapshot(true), agents: [] } : outcome === "RESUME-UNCONFIRMED" ? resumeSnapshot(false) : herdrSnapshot()),
    });
    if (outcome === "ROLLED-BACK") steps.deploy = () => Promise.reject(new Error("install failed"));
    if (outcome === "EXTERNAL-OUTAGE") steps.canary = (run, checked, bin) => runner.runDeployCanary(run, checked, bin, releaseDir, {
      now: () => 100, pause: () => Promise.resolve(),
      child: (_file, argv) => {
        const [stage, code] = Object.entries(runner.CANARY_FAILURES).find(([, kind]) => kind === "external")![0].split(":");
        return Promise.resolve({ code: 1, timedOut: false, stdout: JSON.stringify({ relay: 1, outcome: "start-only", ok: false, stage, code, closed: true, dispatch: "request=fixture", paneId: "w01:p2", occurrenceId: "observed", nodeId: run.go.nodeId, name: "cairn-lane-canary", kind: "claude", requestId: argv[argv.indexOf("--request-id") + 1], workingDirectory: win32.join(paths.root, ".cairn-lane-canary") }) });
      },
    });
    await runGo(paths, steps);
    assert.equal(receiptOf(paths).outcome, outcome);
    const wantSwitch = outcome === "DONE" || outcome === "RESUME-UNCONFIRMED" || outcome === "EXTERNAL-OUTAGE";
    const switchFile = pendingSwitchPath(paths.owned);
    assert.equal(existsSync(switchFile), wantSwitch, outcome);
    if (wantSwitch) {
      assert.equal((JSON.parse(readFileSync(switchFile, "utf8")) as { bundleHash: string }).bundleHash, runner.runnerBundleHash(), outcome);
      assert.equal((JSON.parse(readFileSync(runner.runFactsPath(paths, goDigestOf(paths)), "utf8")) as { programs: { version: string } }).programs.version, runner.runnerBundleHash(), outcome);
    }
  }
  const manual = harness(context, trackGo("cairn")), digest = goDigestOf(manual.paths);
  stageRunner(manual.releaseDir);
  writeJournal(manual.paths, digest, "install");
  writeFileSync(runner.runFactsPath(manual.paths, digest), JSON.stringify({ digest, releaseDir: manual.releaseDir, go: parseGo(goBytesOf(manual.paths), Date.now()) }));
  const switchFile = pendingSwitchPath(manual.paths.owned);
  await runner.closeRunJournal(manual.paths, digest, "stayed", "Old build still serves", pastJournalDeadLimit(), { loopbackRead: () => Promise.resolve({ served: rollback, health: "ok", accessVerification: "on" }) });
  assert.equal(existsSync(switchFile), false);
  writeJournal(manual.paths, digest, "install");
  await runner.closeRunJournal(manual.paths, digest, "stayed", "New build serves", pastJournalDeadLimit(), { loopbackRead: () => Promise.resolve({ served: target, health: "ok", accessVerification: "on" }) });
  assert.equal(existsSync(switchFile), true);
  await runner.closeRunJournal(manual.paths, digest, "went-back", "Restored old build", pastJournalDeadLimit());
  assert.equal(existsSync(switchFile), false);
});
