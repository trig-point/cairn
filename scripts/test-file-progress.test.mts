import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import type { TestEvent } from "node:test/reporters";
import { pathToFileURL } from "node:url";
import { SCRIPT_TEST_HANG_CEILING_MILLISECONDS } from "./test-hang-ceiling.mts";
import reportTestFileProgress, { emptyShardPackages, expectedPackagesFromSelection, recordEmptyShard, summarizeTestFileProgress, writeTestFilePlan, TEST_FILE_PLAN_VARIABLE, TEST_FILE_PROGRESS_DIRECTORY, TEST_VERDICT_FILE_VARIABLE, TOUCHED_NIGHTLY_PROGRESS_SCOPE, type TestFileProgress } from "./test-file-progress.mts";

const reporter = resolve("scripts/test-file-progress.mts");
const reporterArguments = [
  "--test-reporter=spec", "--test-reporter-destination=stdout",
  `--test-reporter=${pathToFileURL(reporter).href}`, "--test-reporter-destination=stdout",
];

function childEnvironment(runnerTemp: string | undefined): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, npm_package_name: "@cairn/fixture" };
  delete environment.NODE_TEST_CONTEXT;
  delete environment.RUNNER_TEMP;
  if (runnerTemp !== undefined) environment.RUNNER_TEMP = runnerTemp;
  return environment;
}

function readOnlyProgress(runnerTemp: string): TestFileProgress {
  const progressDirectory = join(runnerTemp, TEST_FILE_PROGRESS_DIRECTORY);
  const entries = readdirSync(progressDirectory);
  assert.equal(entries.length, 1, entries.join(", "));
  const [entry] = entries;
  assert.ok(entry);
  return JSON.parse(readFileSync(join(progressDirectory, entry), "utf8")) as TestFileProgress;
}

void test("each file prints its start and finish, and a failing file keeps the run's failure exit", () => {
  const directory = mkdtempSync(join(tmpdir(), "test-file-progress-"));
  try {
    writeFileSync(join(directory, "passes.test.mts"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => assert.equal(process.env.CAIRN_NIGHTLY_FAILURES_FILE, undefined));\n");
    writeFileSync(join(directory, "fails.test.mts"), "import { after, describe, it } from 'node:test';\ndescribe('suite', () => { it('first', () => { throw Error('fixture failure'); }); it('second', () => { throw Error('second failure'); }); it('todo', {todo:true}, () => { throw Error('todo is not a failure'); }); it('skip', context => { context.skip(); throw Error('skip is not a failure'); }); });\nafter(() => { throw Error('root after error'); });\n");
    writeFileSync(join(directory, "collection.test.mts"), "import './missing-fixture.mjs';\n");
    const evidence = join(directory, "failures.jsonl");
    const guard = pathToFileURL(resolve("scripts/test-process-guard.mts")).href;
    const result = spawnSync(process.execPath, ["--import", guard, "--test", ...reporterArguments, "passes.test.mts", "fails.test.mts", "collection.test.mts"], {
      cwd: directory, encoding: "utf8", env: { ...childEnvironment(directory), CAIRN_NIGHTLY_FAILURES_FILE: evidence },
      windowsHide: true,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^TEST_FILE_STARTED passes\.test\.mts$/mu);
    assert.match(result.stdout, /^TEST_FILE_FINISHED passes\.test\.mts passed ms=\d+$/mu);
    assert.match(result.stdout, /^TEST_FILE_STARTED fails\.test\.mts$/mu);
    assert.match(result.stdout, /^TEST_FILE_FINISHED fails\.test\.mts failed ms=\d+$/mu);
    assert.match(result.stdout, /fixture failure/u, "the spec reporter still prints assertion details");
    const failures = readFileSync(evidence, "utf8").trim().split("\n").map(line => JSON.parse(line) as { file: string; test?: string; error: string });
    assert.deepEqual(failures.map(row => row.test).sort(), ["first", "hook", "second", undefined]);
    assert.equal(failures.find(row => row.test === "hook")?.error, "root after error");
    assert.match(failures.find(row => row.file.endsWith("collection.test.mts"))?.error ?? "", /ERR_MODULE_NOT_FOUND.*missing-fixture/u);
    assert.deepEqual(readOnlyProgress(directory), { package: "@cairn/fixture", complete: true, started: 3, unfinishedOrFailed: ["collection.test.mts", "fails.test.mts"] });
    assert.deepEqual(summarizeTestFileProgress(directory, ["@cairn/fixture"]), {
      exitCode: 0, text: "Package test files that did not finish or failed:\n@cairn/fixture: collection.test.mts\n@cairn/fixture: fails.test.mts\n",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("a run killed while a file hangs leaves that file named in the report", {
  timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  // The plan's paths are compared with the runner's working directory, which macOS reports with symlinks resolved.
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "test-file-progress-hung-")));
  writeFileSync(join(directory, "finishes.test.mts"), "import test from 'node:test';\ntest('finishes', () => {});\n");
  writeFileSync(join(directory, "hangs.test.mts"), "import test from 'node:test';\nsetInterval(() => {}, 60_000);\ntest('hangs', () => new Promise(() => {}));\n");
  writeFileSync(join(directory, "never.test.mts"), "import test from 'node:test';\ntest('never', () => {});\n");
  const plan = writeTestFilePlan(directory, ["finishes.test.mts", "hangs.test.mts", "never.test.mts"].map(file => join(directory, file)));
  assert.ok(plan);
  const child = spawn(process.execPath, [
    "--test", "--test-concurrency=1", ...reporterArguments, "finishes.test.mts", "hangs.test.mts", "never.test.mts",
  ], { cwd: directory, env: { ...childEnvironment(directory), [TEST_FILE_PLAN_VARIABLE]: plan }, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  context.after(() => {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      else process.kill(-child.pid, "SIGKILL");
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const closed = new Promise<void>((resolveClosed, rejectClosed) => {
    child.once("error", rejectClosed);
    child.once("close", () => resolveClosed());
  });
  let stdout = "";
  await new Promise<void>((resolveStarted, rejectStarted) => {
    child.once("close", () => rejectStarted(new Error(`Test process exited before the hung file started:\n${stdout}`)));
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("TEST_FILE_STARTED hangs.test.mts")) resolveStarted();
    });
  });
  assert.ok(child.pid);
  if (process.platform === "win32") {
    const killed = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
    assert.equal(killed.status, 0, killed.stderr);
  } else process.kill(-child.pid, "SIGTERM");
  await closed;
  assert.match(stdout, /^TEST_FILE_FINISHED finishes\.test\.mts passed/mu);
  // Node's SIGTERM handler usually ends the event stream, but under load it can exit first; either way the file is named.
  const progress = readOnlyProgress(directory);
  // The hung file's process can die before the runner handles the signal; the runner then fails it and starts the next.
  const nextStarted = progress.started === 3;
  assert.deepEqual(progress, nextStarted
    ? { package: "@cairn/fixture", complete: false, started: 3, unfinishedOrFailed: ["hangs.test.mts", "never.test.mts"] }
    : { package: "@cairn/fixture", complete: progress.complete, started: 2, unfinishedOrFailed: ["hangs.test.mts"], notStarted: ["never.test.mts"] });
  const unfinished = "Package test files that did not finish or failed:\n@cairn/fixture: hangs.test.mts\n";
  const notStarted = "Cut off before these package test files started:\n@cairn/fixture: never.test.mts\n";
  const [entry] = readdirSync(join(directory, TEST_FILE_PROGRESS_DIRECTORY));
  const reason = progress.complete ? "ended with planned test files unstarted" : "progress record stopped before its run ended";
  assert.deepEqual(summarizeTestFileProgress(directory, ["@cairn/fixture"]), {
    exitCode: 1,
    text: `${unfinished}${nextStarted ? "@cairn/fixture: never.test.mts\n" : notStarted}Test file progress is incomplete:\n@cairn/fixture ${reason} (${String(entry)})\n`,
  });
});




void test("only a shard with none of a package's files is listed as an empty shard", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "test-file-progress-empty-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual([...emptyShardPackages(directory)], []);
  mkdirSync(join(directory, TEST_FILE_PROGRESS_DIRECTORY));
  writeFileSync(join(directory, TEST_FILE_PROGRESS_DIRECTORY, "ran-1.json"), JSON.stringify({ package: "@cairn/fleet-settings", complete: true, started: 1, unfinishedOrFailed: [] }));
  assert.equal(recordEmptyShard(directory, "@cairn/readiness", "2/2"), undefined);
  assert.deepEqual([...emptyShardPackages(directory)], ["@cairn/readiness"]);
});

void test("a record that closed cleanly with planned files unstarted names them and fails", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "test-file-progress-unstarted-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, TEST_FILE_PROGRESS_DIRECTORY));
  writeFileSync(join(directory, TEST_FILE_PROGRESS_DIRECTORY, "cut-1.json"), JSON.stringify({ package: "@cairn/fixture", complete: true, started: 1, unfinishedOrFailed: [], notStarted: ["never.test.mts"] }));
  assert.deepEqual(summarizeTestFileProgress(directory, ["@cairn/fixture"]), {
    exitCode: 1, text: "Cut off before these package test files started:\n@cairn/fixture: never.test.mts\nTest file progress is incomplete:\n@cairn/fixture ended with planned test files unstarted (cut-1.json)\n",
  });
});

void test("a completed record with every file passed still reads as passed with exit 0", () => {
  const directory = mkdtempSync(join(tmpdir(), "test-file-progress-complete-"));
  try {
    writeFileSync(join(directory, "passes.test.mts"), "import test from 'node:test';\ntest('passes', () => {});\n");
    const result = spawnSync(process.execPath, ["--test", ...reporterArguments, "passes.test.mts"], {
      cwd: directory, encoding: "utf8", env: childEnvironment(directory),
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readOnlyProgress(directory), { package: "@cairn/fixture", complete: true, started: 1, unfinishedOrFailed: [] });
    assert.deepEqual(summarizeTestFileProgress(directory, ["@cairn/fixture"]), { exitCode: 0, text: "Every started package test file passed (1 test runs).\n" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});



void test("a shard that held none of a package's files passes the report, unlike a run that started nothing", () => {
  const directory = mkdtempSync(join(tmpdir(), "test-file-progress-empty-shard-"));
  try {
    assert.equal(recordEmptyShard(directory, "@cairn/fixture", "2/6"), undefined);
    assert.deepEqual(readOnlyProgress(directory), { package: "@cairn/fixture", complete: true, started: 0, unfinishedOrFailed: [], emptyShard: "2/6" });
    assert.deepEqual(summarizeTestFileProgress(directory, ["@cairn/fixture"]), { exitCode: 0, text: "Every started package test file passed (1 test runs).\n" });
    const records = join(directory, TEST_FILE_PROGRESS_DIRECTORY);
    const [record] = readdirSync(records);
    writeFileSync(join(records, record!), JSON.stringify({ package: "@cairn/fixture", complete: true, started: 0, unfinishedOrFailed: [] }));
    assert.deepEqual(summarizeTestFileProgress(directory, ["@cairn/fixture"]), {
      exitCode: 1, text: `Test file progress is incomplete:\n@cairn/fixture ran the progress reporter but started no test files (${record!})\n`,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("a selected package fails the report even when no record directory exists", () => {
  const directory = mkdtempSync(join(tmpdir(), "test-file-progress-none-expected-"));
  try {
    assert.deepEqual(summarizeTestFileProgress(directory, ["@cairn/notify"]), {
      exitCode: 1,
      text: "Package test files that did not finish or failed:\n@cairn/notify: no progress record\n"
        + "Test file progress is incomplete:\n@cairn/notify was selected but wrote no progress record\n",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("an ordinary package report cannot cover missing or unfinished nightly-only progress", () => {
  const directory = mkdtempSync(join(tmpdir(), "test-file-progress-split-"));
  try {
    const records = join(directory, TEST_FILE_PROGRESS_DIRECTORY);
    const nightly = join(records, TOUCHED_NIGHTLY_PROGRESS_SCOPE);
    const packageName = "@cairn/cli";
    const passed = { package: packageName, complete: true, started: 1, unfinishedOrFailed: [] };
    mkdirSync(nightly, { recursive: true });
    writeFileSync(join(records, "ordinary.json"), JSON.stringify(passed));
    assert.equal(summarizeTestFileProgress(directory, [packageName]).exitCode, 0);
    const missing = summarizeTestFileProgress(directory, [packageName], true);
    assert.equal(missing.exitCode, 1);
    assert.match(missing.text, /@cairn\/cli: no progress record/u);

    const nightlyRecord = join(nightly, "nightly.json");
    writeFileSync(nightlyRecord, JSON.stringify({ ...passed, complete: false, unfinishedOrFailed: ["test/admit.test.mts"] }));
    const unfinished = summarizeTestFileProgress(directory, [packageName], true);
    assert.equal(unfinished.exitCode, 1);
    assert.match(unfinished.text, /@cairn\/cli: test\/admit.test.mts/u);

    writeFileSync(nightlyRecord, JSON.stringify(passed));
    assert.equal(summarizeTestFileProgress(directory, [packageName], true).exitCode, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("--only limits expected packages to the named ones and refuses an unknown name", context => {
  const directory = mkdtempSync(join(tmpdir(), "progress-only-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const selection = join(directory, "selection.json");
  const command = "node --test-reporter=../../scripts/test-file-progress.mts";
  writeFileSync(selection, JSON.stringify({ tasks: ["@cairn/cli", "@cairn/sidecar"].map(name => ({ task: "test", package: name, command })) }));
  assert.deepEqual(expectedPackagesFromSelection(selection, new Set(), new Set(["@cairn/cli"])), ["@cairn/cli"]);
  assert.throws(() => expectedPackagesFromSelection(selection, new Set(), new Set(["@cairn/absent"])), /--only names no test task/u);
});

void test("the packages that must report are read from the real manifests, through heavy.mts", context => {
  const directory = mkdtempSync(join(tmpdir(), "progress-manifests-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const selection = join(directory, "selection.json");
  const root = new URL("../", import.meta.url);
  const tasks = ["apps", "packages"].flatMap(group => readdirSync(new URL(group, root)).flatMap(name => {
    const manifest = new URL(`${group}/${name}/package.json`, root);
    if (!existsSync(manifest)) return [];
    const { name: packageName, scripts } = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; scripts: Record<string, string> };
    return scripts.test === undefined ? [] : [{ task: "test", package: packageName, directory: `${group}/${name}`, command: scripts.test }];
  }));
  const expected = (names: readonly string[]) => {
    writeFileSync(selection, JSON.stringify({ tasks: tasks.filter(task => names.includes(task.package)) }));
    return expectedPackagesFromSelection(selection, new Set(["@cairn/journeys"]));
  };
  const all = expected(tasks.map(task => task.package));
  assert.ok(["@cairn/cli", "@cairn/sidecar", "@cairn/notify"].every(name => all.includes(name)), all.join(", "));
  assert.deepEqual(expected(["@cairn/core", "@cairn/web", "@cairn/journeys"]), []);
  writeFileSync(selection, JSON.stringify({ tasks: [{ task: "test", package: "@cairn/x", command: "node ../../scripts/some-new-wrapper.mts test" }] }));
  assert.throws(() => expectedPackagesFromSelection(selection), /attaches the progress reporter[^@]*@cairn\/x/u);
});

void test("one package that would drop out of the expected list is an error, beside others that report", context => {
  const directory = mkdtempSync(join(tmpdir(), "progress-one-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const selection = join(directory, "selection.json");
  writeFileSync(selection, JSON.stringify({ tasks: [
    { task: "test", package: "@cairn/cli", command: "node --test-reporter=../../scripts/test-file-progress.mts" },
    { task: "test", package: "@cairn/x", command: "node --test test/*.test.mts" },
  ] }));
  assert.throws(() => expectedPackagesFromSelection(selection), /attaches the progress reporter[^@]*@cairn\/x/u);
});

void test("the verdict is not green without a final summary or with a cancelled count", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "test-verdict-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const verdict = join(directory, "verdict.json");
  context.mock.property(process, "env", { ...process.env, [TEST_VERDICT_FILE_VARIABLE]: verdict, RUNNER_TEMP: undefined, CAIRN_NIGHTLY_FAILURES_FILE: undefined });
  const summary = (file: string | undefined, cancelled: number) => ({ type: "test:summary", data: { file, success: false, counts: { failed: 0, cancelled } } }) as unknown as TestEvent;
  const green = async (events: TestEvent[]) => {
    for await (const line of reportTestFileProgress(Readable.from(events))) assert.fail(line);
    return (JSON.parse(readFileSync(verdict, "utf8")) as { green: boolean }).green;
  };
  assert.equal(await green([summary(undefined, 0)]), true);
  assert.equal(await green([]), false);
  assert.equal(await green([summary(undefined, 1)]), false);
});
