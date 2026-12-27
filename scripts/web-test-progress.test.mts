import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { endWebTestRunner, tolerateLostReader, type RunnerHost } from "../apps/web/test/support/web-test-exit.mts";
import { SCRIPT_TEST_HANG_CEILING_MILLISECONDS } from "./test-hang-ceiling.mts";

const reporter = pathToFileURL(process.env.WEB_TEST_PROGRESS_REPORTER ?? resolve("apps/web/test/support/web-test-progress.mts")).href;

void test("the live reporter names each unfinished file and preserves test failure exit codes", () => {
  const directory = mkdtempSync(join(tmpdir(), "web-progress-"));
  const fixture = join(directory, "fixture.test.mts");
  const progressFile = join(directory, "web-test-progress.txt");
  try {
    for (const failing of [false, true, false]) {
      writeFileSync(fixture, `import test from 'node:test';\nimport { readFileSync } from 'node:fs';\nimport assert from 'node:assert/strict';\ntest('fixture', () => {\nassert.match(readFileSync(${JSON.stringify(progressFile)}, 'utf8'), /fixture.test.mts/);\n${failing ? "assert.fail('fixture failure');" : ""}\n});\n`);
      const childEnvironment: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: directory };
      delete childEnvironment.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, fixture], {
        env: childEnvironment, encoding: "utf8",
        windowsHide: true,
      });
      assert.equal(result.status, failing ? 1 : 0, result.stderr);
      assert.match(result.stdout, /WEB_TEST_FILE_STARTED.*fixture.test.mts/u);
      assert.match(result.stdout, /WEB_TEST_FILE_FINISHED.*fixture.test.mts.*ms=/u);
      assert.equal(readFileSync(progressFile, "utf8"), failing
        ? `Unfinished or failed web test files:\n${fixture}\n`
        : "No web test files are running.\n");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("an interrupted test leaves its file named in the timeout report", {
  timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "web-progress-interrupted-"));
  const fixture = join(directory, "unfinished.test.mts");
  writeFileSync(fixture, "import test from 'node:test';\nimport { createServer } from 'node:net';\ncreateServer().listen(0, '127.0.0.1');\ntest('unfinished', () => new Promise(() => {}));\n");
  const childEnvironment: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: directory };
  delete childEnvironment.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [
    "--test", `--test-reporter=${reporter}`, fixture,
  ], { env: childEnvironment, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  function terminateFixture(signal: NodeJS.Signals): void {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    if (process.platform === "win32") {
      const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
    } else {
      process.kill(-child.pid, signal);
    }
  }
  context.after(() => {
    terminateFixture("SIGKILL");
  });
  const completed = new Promise<void>((resolveResult, rejectResult) => {
    child.once("error", rejectResult);
    child.once("close", () => resolveResult());
  });
  try {
    await new Promise<void>((resolveStarted, rejectStarted) => {
      child.once("error", rejectStarted);
      child.once("close", () => rejectStarted(new Error("Test process exited before reporting its file")));
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("WEB_TEST_FILE_STARTED")) resolveStarted();
      });
    });
    assert.ok(child.pid);
    terminateFixture("SIGTERM");
    await completed;
    assert.equal(readFileSync(join(directory, "web-test-progress.txt"), "utf8"), `Unfinished or failed web test files:\n${fixture}\n`);
  } finally {
    terminateFixture("SIGKILL");
    await completed;
    rmSync(directory, { recursive: true, force: true });
  }
});
void test("a passing file does not clear an earlier failed file from the progress report", () => {
  const directory = mkdtempSync(join(tmpdir(), "web-progress-multiple-"));
  const failed = join(directory, "first-failed.test.mts");
  const passed = join(directory, "second-passed.test.mts");
  try {
    writeFileSync(failed, "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('failed', () => assert.fail('fixture failure'));\n");
    writeFileSync(passed, "import test from 'node:test';\ntest('passed', () => {});\n");
    const childEnvironment: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: directory };
    delete childEnvironment.NODE_TEST_CONTEXT;
    for (const [index, fixtures] of [[failed, passed], [failed], [passed]].entries()) {
      const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", `--test-reporter=${reporter}`, ...fixtures], {
        encoding: "utf8", env: { ...childEnvironment, CAIRN_WEB_TEST_BATCH: String(index) }, windowsHide: true,
      });
      assert.equal(result.status, fixtures.includes(failed) ? 1 : 0, result.stderr);
      if (fixtures.includes(passed)) assert.match(result.stdout, /WEB_TEST_FILE_FINISHED.*second-passed.test.mts.*ms=/u);
      assert.equal(readFileSync(join(directory, "web-test-progress.txt"), "utf8"), `Unfinished or failed web test files:\n${failed}\n`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("a runner held open is ended with its result only after both outputs are written", () => {
  const written: (() => void)[] = [];
  const printed: string[] = [];
  const exits: number[] = [];
  let graceOver: (() => void) | undefined;
  const pipe = new (class Pipe {})();
  let resources = ["PipeWrap", "PipeWrap", "PipeWrap", "TCPServerWrap", "ProcessWrap", "ProcessWrap"];
  const output = () => Object.assign(new EventEmitter(), { _handle: pipe, write: (text: string, done: () => void) => { printed.push(text); written.push(done); } });
  const [stdout, stderr] = [output(), output()];
  const host: RunnerHost = {
    stdin: { _handle: pipe },
    stdout,
    stderr,
    activeResources: () => resources,
    afterGrace: (run) => { graceOver = run; },
    exit: (code) => { exits.push(code); },
  };
  endWebTestRunner(1, host);
  assert.deepEqual([printed, exits], [[], []], "a runner that ends by itself prints nothing");
  assert.ok(graceOver, "a runner still open after the grace period is ended");
  graceOver();
  assert.equal(printed[0], "WEB_TEST_RUNNER_STILL_OPEN TCPServerWrap=1 ProcessWrap=2\n");
  written[0]!();
  assert.deepEqual(exits, [], "one output is still on its way");
  written[1]!();
  assert.deepEqual(exits, [1]);
  resources = ["PipeWrap", "PipeWrap", "PipeWrap"];
  endWebTestRunner(0, host);
  graceOver();
  assert.equal(printed.at(-2), "WEB_TEST_RUNNER_STILL_OPEN nothing listed, yet the runner had not ended\n", "its own streams are not named");
  const [cleanupOut, cleanupErr] = [output(), output()];
  tolerateLostReader({ ...host, stdout: cleanupOut, stderr: cleanupErr });
  assert.doesNotThrow(() => [cleanupOut, cleanupErr].forEach((lost) => lost.emit("error", new Error("EPIPE"))), "a line lost during cleanup");
  // A reader that is gone raises an error, and may call the write back as well.
  exits.length = 0;
  written.length = 0;
  const [goneOut, goneErr] = [output(), output()];
  endWebTestRunner(0, { ...host, stdout: goneOut, stderr: goneErr });
  graceOver();
  goneOut.emit("error", new Error("EPIPE"));
  written[1]!();
  assert.deepEqual(exits, [], "one output counts once");
  goneErr.emit("error", new Error("EPIPE"));
  assert.deepEqual(exits, [0]);
});
