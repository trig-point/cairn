import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fatalShellHoldingStdout, writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";

import {
  CODEX_CATALOG_DEADLINE_MS,
  AgentCliPresenceProbe,
  CODEX_CATALOG_KILL_GRACE_MS,
  codexCatalogRunner,
  readAgentSignIn,
  readAgentVersion,
  readExecutableVersion,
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

function fakeProbeChild(pid: number | undefined) {
  return Object.assign(new EventEmitter(), {
    pid, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough(),
  });
}

function windowsProbe(stopWindowsTree: NonNullable<CodexCatalogRunnerOptions["stopWindowsTree"]>) {
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const spawned = Promise.withResolvers<void>();
  const child = fakeProbeChild(FAKE_CODEX_PID);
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

void test("a model launch lookup returns a fatal login-shell exit while a profile worker holds stdout", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const directory = fakeCodexDirectory(undefined);
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const { environment, worker } = await fatalShellHoldingStdout(context, directory, join(directory, "login-shell"));
  // The caller's timer is never fired. The lookup's own limit would answer with a timeout, not this exit.
  const result = await codexCatalogRunner({ timer: new ManualTimer(), now: () => 0, env: environment })();
  assert.deepEqual(result, { kind: "failed", reason: `${environment.SHELL} lookup failed (exit 2)` });
  assert.ok(process.kill(await worker(), 0), "the profile worker is left running");
});

void test("a model launch lookup on a hanging login shell expires at its deadline and on a cancel", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const directory = fakeCodexDirectory(undefined);
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const SHELL = join(directory, "login-shell");
  writeFileSync(SHELL, "#!/bin/sh\nexec /bin/cat\n", { mode: 0o755 });
  for (const stop of ["deadline", "cancel"] as const) {
    const timer = new ManualTimer();
    const cancel = new AbortController();
    const reading = readAgentVersion("codex", { timer, now: () => 0, signal: cancel.signal, env: { HOME: directory, SHELL, PATH: directory } });
    if (stop === "deadline") timer.runDelay(CODEX_CATALOG_DEADLINE_MS);
    else cancel.abort();
    assert.deepEqual(await reading, TIMED_OUT, stop);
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

/** Windows reads that share one environment, so their lookups share a cache. */
function sharedWindowsReads() {
  const environment = { SystemRoot: "C:\\Windows", PATH: "C:\\cairn-shared" };
  const spawned: ReturnType<typeof fakeProbeChild>[] = [];
  const timer = new ManualTimer();
  const options = {
    platform: "win32" as const, env: environment, timer, now: () => 0,
    spawnProbe: (command: string) => {
      const child = fakeProbeChild(undefined);
      if (command.endsWith("powershell.exe")) spawned.push(child);
      // where.exe finds nothing, so a presence refresh can end.
      else { child.stdout.once("end", () => { child.emit("close", 1); }); child.stdout.resume(); child.stdout.end(); }
      return child;
    },
  };
  const read = (deadlineMs: number, signal?: AbortSignal) =>
    readAgentVersion("claude", { ...options, shareLookup: true, deadlineMs, ...(signal === undefined ? {} : { signal }) });
  const answerAbsent = (index: number): void => {
    const child = spawned[index];
    assert.ok(child);
    child.stdout.end(`cairn-task-result:${JSON.stringify({ status: "resolved", path: "C:\\cairn-shared", source: null })}\n`);
    child.stdout.once("end", () => { child.emit("close", 0); });
  };
  const presence = () => new AgentCliPresenceProbe({ ...options, installedAgentKinds: ["claude"] });
  const signIn = () => readAgentSignIn("claude", { ...options, deadlineMs: 100 });
  return { spawned, timer, read, answerAbsent, presence, signIn };
}

const ABSENT = { status: "unknown", reason: "not-installed" };
const TIMED_OUT = { status: "unknown", reason: "timed-out" };
const FAILED = { status: "unknown", reason: "command-failed" };

void test("two Windows lookups at the same time start one process", async () => {
  const shared = sharedWindowsReads();
  const reads = [shared.read(100), shared.read(100)];
  await setImmediate();
  assert.equal(shared.spawned.length, 1);
  shared.answerAbsent(0);
  assert.deepEqual(await awaitWithDeadline(Promise.all(reads), "both answers"), [ABSENT, ABSENT]);
});

void test("a failed shared Windows lookup is shared, then asked again and counted", async () => {
  const shared = sharedWindowsReads();
  const reads = [shared.read(100), shared.read(100)];
  await setImmediate();
  assert.equal(shared.spawned.length, 1);
  shared.spawned[0]?.emit("error", new Error("spawn fixture failed"));
  assert.deepEqual(await awaitWithDeadline(Promise.all(reads), "shared failure"), [FAILED, FAILED]);
  const again = shared.read(100);
  await setImmediate();
  assert.equal(shared.spawned.length, 2);
  shared.answerAbsent(1);
  await awaitWithDeadline(again, "asked again");
});

void test("joiners of a lookup that hit its starter's own limit end with it, and a new question starts one", async () => {
  const shared = sharedWindowsReads();
  const starter = shared.read(10);
  const joiners = [shared.read(100), shared.read(100)];
  await setImmediate();
  shared.timer.runDelay(10);
  await setImmediate();
  assert.equal(shared.spawned.length, 1);
  assert.deepEqual(await awaitWithDeadline(Promise.all([starter, ...joiners]), "shared timeout"), [TIMED_OUT, TIMED_OUT, TIMED_OUT]);
  const again = shared.read(100);
  await setImmediate();
  assert.equal(shared.spawned.length, 2);
  shared.answerAbsent(1);
  assert.deepEqual(await awaitWithDeadline(again, "asked anew"), ABSENT);
});

void test("a version read joining a lookup stops waiting when it is aborted and starts no process", async () => {
  const shared = sharedWindowsReads();
  const starter = shared.read(100);
  const stopping = new AbortController();
  const joiner = shared.read(100, stopping.signal);
  await setImmediate();
  stopping.abort();
  assert.deepEqual(await awaitWithDeadline(joiner, "aborted joiner"), TIMED_OUT);
  assert.equal(shared.spawned.length, 1);
  shared.answerAbsent(0);
  assert.deepEqual(await awaitWithDeadline(starter, "starter answer"), ABSENT);
});

void test("a shutdown while a shared lookup runs starts no further process and both callers end", async () => {
  const shared = sharedWindowsReads();
  const harness = new AbortController();
  const starter = shared.read(100, harness.signal);
  const refreshed = shared.presence().refresh();
  await setImmediate();
  harness.abort();
  await setImmediate();
  assert.equal(shared.spawned.length, 1);
  assert.deepEqual(await awaitWithDeadline(starter, "stopped starter"), TIMED_OUT);
  await awaitWithDeadline(refreshed, "joined presence refresh");
});

void test("a read before a launch starts its own process with its own limit while a shared lookup runs", async (context) => {
  const reads = [
    { name: "presence probe", start: (shared: ReturnType<typeof sharedWindowsReads>) => shared.presence().probe("claude"), expected: "missing" },
    { name: "sign-in read", start: (shared: ReturnType<typeof sharedWindowsReads>) => shared.signIn(), expected: { reading: "unknown", cause: "spawn-error" } },
  ];
  for (const { name, start, expected } of reads) {
    await context.test(name, async () => {
      const shared = sharedWindowsReads();
      const running = shared.read(10);
      const launch = start(shared);
      await setImmediate();
      assert.equal(shared.spawned.length, 2);
      shared.timer.runDelay(10);
      assert.deepEqual(await awaitWithDeadline(running, "shared deadline"), TIMED_OUT);
      shared.answerAbsent(1);
      assert.deepEqual(await awaitWithDeadline<unknown>(launch, `${name} answer`), expected);
    });
  }
});

void test("a muse check never hands Muse the key, so the key is no sign-in", {
  skip: process.platform === "win32",
}, async context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-fake-muse-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const executable = join(directory, "muse");
  writeFileSync(executable, `#!/bin/sh
if [ -n "\${META_API_KEY+x}\${META_AI_KEY+x}" ]; then
  [ "$1" = --version ] && echo 'Muse Code 1.0.0' || echo '{"schemaVersion":1,"allowance":{"tier":"card"}}'
else
  [ "$1" = --version ] && echo 'Muse Code 2.0.0' || echo '{"schemaVersion":1,"allowance":null,"reason":"not logged in"}'
fi
`, { mode: 0o755 });
  const env = { PATH: `${directory}${delimiter}/usr/bin${delimiter}/bin`, META_API_KEY: "made-up", META_AI_KEY: "made-up" };
  assert.deepEqual(await readAgentSignIn("muse", { env }), { reading: "signed-out" });
  assert.deepEqual(await readExecutableVersion(executable, { env }), { status: "read", value: { version: "2.0.0" } });
  assert.deepEqual([env.META_API_KEY, env.META_AI_KEY], ["made-up", "made-up"]);
});
