import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";

import {
  CODEX_CATALOG_DEADLINE_MS,
  CODEX_CATALOG_KILL_GRACE_MS,
  codexCatalogRunner,
  readAgentSignIn,
  readAgentVersion,
  type CodexCatalogRunnerOptions,
} from "../src/launch-models.ts";
import {
  awaitWithDeadline,
  CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
} from "./support/await-with-deadline.mts";
import { ManualTimer } from "./support/manual-timer.mts";

const POLL_INTERVAL_MS = 10;
const FAKE_CODEX_PID = 0xffff_ffff;

// Ignores SIGTERM and leaves a grandchild holding stdout, as an npm shim's node does when it
// outlives cmd.exe: the pipe never closes, so a close-driven probe hangs.
const HANGING_CODEX = `#!/bin/sh
trap '' TERM
sh -c 'trap "" TERM; echo $$ > "$MARKER_DIR/grandchild.pid"; while :; do sleep 1; done' &
while [ ! -s "$MARKER_DIR/grandchild.pid" ]; do sleep 0.01; done
echo started > "$MARKER_DIR/started"
wait
`;

function fakeCodexDirectory(script: string | undefined): string {
  const directory = mkdtempSync(join(tmpdir(), "cairn-fake-codex-"));
  if (script !== undefined) {
    const commandName = process.platform === "win32" ? "codex.cmd" : "codex";
    writeFileSync(join(directory, commandName), script);
    if (process.platform !== "win32") chmodSync(join(directory, commandName), 0o755);
  }
  return directory;
}

async function codexEnvironment(directory: string, includeExistingPath: boolean): Promise<NodeJS.ProcessEnv> {
  const pathEntries = [directory];
  if (process.platform === "win32") {
    const windowsRoot = process.env.SystemRoot;
    if (windowsRoot === undefined) throw new Error("SystemRoot is required to test where.exe on Windows");
    pathEntries.push(join(windowsRoot, "System32"));
  }
  if (includeExistingPath && process.env.PATH !== undefined) pathEntries.push(process.env.PATH);
  const SHELL = join(directory, "login-shell");
  if (process.platform !== "win32") await writeFixtureLoginShell(SHELL);
  return { ...process.env, SHELL, PATH: pathEntries.join(delimiter) };
}

function catalogScript(): string {
  return process.platform === "win32"
    ? "@echo off\r\necho {\"models\":[]}\r\n"
    : "#!/bin/sh\nprintf '%s' '{\"models\":[]}'\n";
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function windowsProbe(stopWindowsTree: NonNullable<CodexCatalogRunnerOptions["stopWindowsTree"]>) {
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const spawned = Promise.withResolvers<void>();
  const child = Object.assign(new EventEmitter(), {
    pid: FAKE_CODEX_PID, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const result = readAgentSignIn("codex", {
    platform: "win32", timer, now: () => 0, stopWindowsTree,
    onDiagnostic: message => diagnostics.push(message),
    resolveCli: command => Promise.resolve({ found: true, command, directory: ".", executable: "codex.exe", environment: {} }),
    spawnProbe: () => { spawned.resolve(); return child; },
  });
  return { timer, diagnostics, child, spawned: spawned.promise, result };
}

void test("Windows Codex timeout survives a rejected tree stop", async () => {
  const probe = windowsProbe(() => Promise.reject(new Error("taskkill fixture failed")));
  await awaitWithDeadline(probe.spawned, "fake Codex spawned");
  probe.timer.runDelay(CODEX_CATALOG_DEADLINE_MS);
  probe.child.emit("exit", null, "SIGTERM");
  assert.deepEqual(await awaitWithDeadline(probe.result, "failed stop settling"), { reading: "unknown", cause: "expired" });
  assert.deepEqual(probe.diagnostics, [`could not stop codex process tree ${String(FAKE_CODEX_PID)}: taskkill failed`]);
});

void test("Windows Codex timeout stops waiting for exit when the injected grace elapses", async () => {
  const killStarted = Promise.withResolvers<AbortSignal>();
  const probe = windowsProbe((_pid, signal) => { killStarted.resolve(signal); return Promise.resolve("killed"); });
  await awaitWithDeadline(probe.spawned, "fake Codex spawned");
  probe.timer.runDelay(CODEX_CATALOG_DEADLINE_MS);
  const signal = await awaitWithDeadline(killStarted.promise, "tree stop started");
  assert.equal(signal.aborted, false);
  probe.timer.runDelay(CODEX_CATALOG_KILL_GRACE_MS);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await awaitWithDeadline(probe.result, "missing exit settling"), { reading: "unknown", cause: "expired" });
  assert.deepEqual(probe.diagnostics, [`could not stop codex process tree ${String(FAKE_CODEX_PID)}: child exit not observed`]);
});

void test("a codex that hangs with a grandchild on its pipe settles failed at the deadline and its tree dies", {
  skip: process.platform === "win32" ? "POSIX process groups; Windows is covered by the smoke" : false,
}, async () => {
  const directory = fakeCodexDirectory(HANGING_CODEX);
  const timer = new ManualTimer();
  const run = codexCatalogRunner({
    timer, now: () => 0,
    env: { ...await codexEnvironment(directory, true), MARKER_DIR: directory },
  });
  let grandchildPid: number | undefined;
  try {
    const probe = run();
    await awaitWithDeadline(
      until(() => existsSync(join(directory, "started"))),
      "the fake codex starting",
      CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    );
    grandchildPid = Number(readFileSync(join(directory, "grandchild.pid"), "utf8").trim());
    assert.ok(isRunning(grandchildPid));

    timer.runDelay(CODEX_CATALOG_DEADLINE_MS);
    const result = await awaitWithDeadline(
      probe,
      "the probe settling at its deadline",
      CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    );
    assert.deepEqual(result, { kind: "failed", reason: `no answer within ${String(CODEX_CATALOG_DEADLINE_MS)} ms` });

    assert.ok(isRunning(grandchildPid), "SIGTERM alone must not be what ends a tree that ignores it");
    timer.runDelay(CODEX_CATALOG_KILL_GRACE_MS);
    const pid = grandchildPid;
    await awaitWithDeadline(
      until(() => !isRunning(pid)),
      "the grandchild exiting after SIGKILL",
      CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    );
  } finally {
    if (grandchildPid !== undefined && isRunning(grandchildPid)) {
      process.kill(grandchildPid, "SIGKILL");
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("a codex that prints its catalog and exits returns that output", async () => {
  const directory = fakeCodexDirectory(catalogScript());
  try {
    const run = codexCatalogRunner({ env: await codexEnvironment(directory, true) });
    assert.deepEqual(
      await awaitWithDeadline(
        run(),
        "a quick codex",
        CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
      ),
      {
        kind: "output",
        stdout: process.platform === "win32" ? "{\"models\":[]}\r\n" : "{\"models\":[]}",
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("a signed-out codex's stderr and exit code reach the sign-in parser through its shim", async () => {
  const directory = fakeCodexDirectory(process.platform === "win32"
    ? "@echo off\r\necho Not logged in 1>&2\r\nexit /b 1\r\n" : "#!/bin/sh\necho 'Not logged in' >&2\nexit 1\n");
  try {
    const signIn = readAgentSignIn("codex", { env: await codexEnvironment(directory, true) });
    assert.deepEqual(await awaitWithDeadline(signIn, "a signed-out codex", CONNECTOR_TEST_HANG_CEILING_MILLISECONDS), { reading: "signed-out" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("no codex on PATH is reported missing, not failed", async () => {
  const directory = fakeCodexDirectory(undefined);
  try {
    const run = codexCatalogRunner({ env: await codexEnvironment(directory, false),
      ...(process.platform === "win32" ? { resolveCli: (command: string) => Promise.resolve({ found: false as const, command, absent: true as const, detail: "missing" }) } : {}),
    });
    const result = await awaitWithDeadline(
      run(),
      "a missing codex",
      CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
    );
    assert.equal(result.kind, "missing");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Windows version reads that share one environment, so their lookups share a cache. */
function sharedWindowsReads() {
  const environment = { SystemRoot: "C:\\Windows", PATH: "C:\\cairn-shared" };
  const spawned: Array<EventEmitter & { stdout: PassThrough }> = [];
  const timer = new ManualTimer();
  const read = (deadlineMs: number) => readAgentVersion("claude", {
    platform: "win32", env: environment, timer, deadlineMs, now: () => 0,
    spawnProbe: () => {
      const child = Object.assign(new EventEmitter(), {
        pid: undefined, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
      });
      spawned.push(child);
      return child;
    },
  });
  const answerAbsent = (index: number): void => {
    const child = spawned[index];
    assert.ok(child);
    child.stdout.end(`cairn-task-result:${JSON.stringify({ status: "resolved", path: "C:\\cairn-shared", source: null })}\n`);
    child.stdout.once("end", () => { child.emit("close", 0); });
  };
  return { spawned, timer, read, answerAbsent };
}

void test("a version read joining a lookup reads its own timeout as timed out and starts no process", async () => {
  const shared = sharedWindowsReads();
  const starter = shared.read(100);
  const joiner = shared.read(5);
  await setImmediate();
  shared.timer.runDelay(5);
  assert.deepEqual(await awaitWithDeadline(joiner, "joiner deadline"), { status: "unknown", reason: "timed-out" });
  assert.equal(shared.spawned.length, 1);
  shared.answerAbsent(0);
  assert.deepEqual(await awaitWithDeadline(starter, "starter answer"), { status: "unknown", reason: "not-installed" });
});

void test("a version read with time left does not inherit the timeout of the lookup it joined", async () => {
  const shared = sharedWindowsReads();
  const starter = shared.read(10);
  const joiner = shared.read(100);
  await setImmediate();
  assert.equal(shared.spawned.length, 1);
  shared.timer.runDelay(10);
  assert.deepEqual(await awaitWithDeadline(starter, "starter deadline"), { status: "unknown", reason: "timed-out" });
  await setImmediate();
  assert.equal(shared.spawned.length, 2);
  shared.answerAbsent(1);
  assert.deepEqual(await awaitWithDeadline(joiner, "joiner answer"), { status: "unknown", reason: "not-installed" });
});
