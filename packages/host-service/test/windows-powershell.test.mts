import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { HARNESS_CLIS, harnessVersionIn } from "@cairn/contract/fleet";
import * as scripts from "../dist/windows-powershell.js";
import { withServiceCommandPolicy } from "../src/command-policy.ts";
import * as powershell from "../src/windows-powershell.ts";
import { isAnyTaskRunning, readWindowsBootIdentity, runScript, runToolProcess, windowsUserData } from "../src/windows-powershell.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

void test("the exact Windows script reads with EOF and is refused under a restricted policy", {
  skip: process.platform !== "win32", timeout: ceiling,
}, async context => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn version runner "));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, "codex.ps1");
  writeFileSync(path, "param($Version)\nif ($Version -ne '--version' -or [Console]::Read() -ne -1) { exit 1 }\n'codex-cli 1.2.3'");
  const options = { cwd, path: process.env.PATH ?? "", signal: context.signal, budgetMs: ceiling };
  assert.equal(typeof scripts.readWindowsCliVersion, "function");
  assert.deepEqual(await scripts.readWindowsCliVersion(path, { ...options, executionPolicy: "RemoteSigned" }, process.env, harnessVersionIn),
    { status: "read", value: { version: "1.2.3" } });
  assert.deepEqual(await scripts.readWindowsCliVersion(path, { ...options, executionPolicy: "Restricted" }, process.env, harnessVersionIn),
    { status: "unknown", reason: "command-failed" });
});

void test("the version reader takes every harness CLI name and no other", async context => {
  const options = { path: "", signal: context.signal, budgetMs: ceiling };
  const reasons = await Promise.all([...HARNESS_CLIS, "grok"].map(async name => {
    const reading = await powershell.readWindowsCliVersion(`C:\\missing\\${name}.exe`, options, process.env, harnessVersionIn);
    return [name, reading.status === "unknown" ? reading.reason : "read"];
  }));
  // An accepted name gets as far as the file lookup; a refused one never does.
  assert.deepEqual(Object.fromEntries(reasons),
    { ...Object.fromEntries(HARNESS_CLIS.map(cli => [cli, "not-installed"])), grok: "command-failed" });
});

void test("an agy copy is run for its version, and a name that is no harness CLI is not run", {
  skip: process.platform !== "win32", timeout: ceiling,
}, async context => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn version names "));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = { cwd, path: process.env.PATH ?? "", signal: context.signal, budgetMs: ceiling };
  // Node stands in for both programs, so either one would report a version if it ran.
  const read = (name: string) => {
    copyFileSync(process.execPath, join(cwd, name));
    return powershell.readWindowsCliVersion(join(cwd, name), options, process.env, text => harnessVersionIn(text.replace(/^v/u, "")));
  };
  assert.deepEqual(await read("agy.exe"), { status: "read", value: { version: process.versions.node } });
  assert.deepEqual(await read("grok.exe"), { status: "unknown", reason: "command-failed" });
});

void test("a script runs from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  const outcome = await runScript(undefined, "empty-path-probe", "Emit @{ status = 'read' }", undefined, [], undefined, true);
  assert.deepEqual("failure" in outcome ? outcome.failure : outcome.answer, { status: "read" });
});

void test("the boot identity is read from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  assert.match(readWindowsBootIdentity(), /^[1-9]\d*\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u);
});

void test("the credential store protects and unprotects through the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  const protectedValue = await windowsUserData("protect", "gateway key");
  assert.notEqual(protectedValue, "gateway key");
  assert.equal(await windowsUserData("unprotect", protectedValue), "gateway key");
});

void test("a service command policy is handed the System32 Windows PowerShell, never the bare name", { skip: process.platform !== "win32" }, async () => {
  const programs: string[] = [];
  const capture = (program: string) => {
    programs.push(program);
    return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
  };
  await withServiceCommandPolicy({ capture, session: () => assert.fail("expected a captured command") }, () => runToolProcess("powershell.exe", ["-NoProfile"]));
  assert.deepEqual(programs, [join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")]);
});

void test("a boot probe that runs out of time is run once more and the answer is kept", async () => {
  // A second copy of the module, so the fake answer never reaches the cases that probe for real.
  const copy = new URL("../src/windows-powershell.ts?boot-retry", import.meta.url).href;
  const { readWindowsBootIdentity: read } = await import(copy) as typeof powershell;
  let probes = 0;
  const probe = () => {
    probes += 1;
    if (probes === 1) throw Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
    return "answer";
  };
  assert.deepEqual([read(probe), read(probe), probes], ["answer", "answer", 2]);
});

void test("a boot probe retries on the next call after both attempts time out", async () => {
  const copy = new URL("../src/windows-powershell.ts?boot-timeout-retry", import.meta.url).href;
  const { readWindowsBootIdentity: read } = await import(copy) as typeof powershell;
  let probes = 0;
  let time = 0;
  const now = () => time;
  const timeout = Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
  const probe = () => {
    probes += 1;
    if (probes <= 2) throw timeout;
    return "1/2026-01-01T00:00:00.0000000Z";
  };
  const bothTimeouts = (error: unknown) => error instanceof Error && error.cause instanceof AggregateError &&
    error.cause.errors[0] === timeout && error.cause.errors[1] === timeout;
  assert.throws(() => read(probe, now), bothTimeouts);
  time += powershell.POWERSHELL_CALL_CEILING_SECONDS * 1000 - 1;
  assert.throws(() => read(probe, now), bothTimeouts);
  assert.equal(probes, 2);
  time += 1;
  assert.equal(read(probe, now), "1/2026-01-01T00:00:00.0000000Z");
  assert.equal(read(probe, now), "1/2026-01-01T00:00:00.0000000Z");
  assert.equal(probes, 3);
});

void test("a boot probe keeps a non-timeout failure", async () => {
  const copy = new URL("../src/windows-powershell.ts?boot-other-error", import.meta.url).href;
  const { readWindowsBootIdentity: read } = await import(copy) as typeof powershell;
  let probes = 0;
  let time = 0;
  const now = () => time;
  const failure = new Error("invalid boot identity");
  const probe = () => { probes += 1; throw failure; };
  const bothFailures = (error: unknown) => error instanceof Error && error.cause instanceof AggregateError &&
    error.cause.errors[0] === failure && error.cause.errors[1] === failure;
  assert.throws(() => read(probe, now), bothFailures);
  time += powershell.POWERSHELL_CALL_CEILING_SECONDS * 1000;
  assert.throws(() => read(probe, now), bothFailures);
  assert.equal(probes, 2);
});

void test("a timeout followed by another failure keeps both errors and retries after cooldown", async () => {
  const copy = new URL("../src/windows-powershell.ts?boot-mixed-errors", import.meta.url).href;
  const { readWindowsBootIdentity: read } = await import(copy) as typeof powershell;
  const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  const failure = new Error("invalid boot identity");
  let time = 0;
  let attempts = 0;
  const probe = () => {
    attempts += 1;
    if (attempts === 1) throw timeout;
    if (attempts === 2) throw failure;
    return "1/2026-01-01T00:00:00.0000000Z";
  };
  const bothFailures = (error: unknown) => error instanceof Error && error.cause instanceof AggregateError &&
    error.cause.errors[0] === timeout && error.cause.errors[1] === failure;
  assert.throws(() => read(probe, () => time), bothFailures);
  time += powershell.POWERSHELL_CALL_CEILING_SECONDS * 1000 - 1;
  assert.throws(() => read(probe, () => time), bothFailures);
  assert.equal(attempts, 2);
  time += 1;
  assert.equal(read(probe, () => time), "1/2026-01-01T00:00:00.0000000Z");
  assert.equal(attempts, 3);
});

void test("a boot probe does not start PowerShell after staging exhausts its budget", async context => {
  const copy = new URL("../src/windows-powershell.ts?boot-staging-budget", import.meta.url).href;
  const { readWindowsBootIdentity: read } = await import(copy) as typeof powershell;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  context.after(() => Object.defineProperty(process, "platform", platform));
  let reads = 0;
  const now = () => ++reads < 3 ? 0 : powershell.POWERSHELL_CALL_CEILING_SECONDS * 1000;
  assert.throws(() => read(undefined, now), error => error instanceof Error &&
    error.cause instanceof Error && "code" in error.cause && error.cause.code === "ETIMEDOUT");
});

void test("boot probe attempts share the PowerShell time budget", async () => {
  const copy = new URL("../src/windows-powershell.ts?boot-budget", import.meta.url).href;
  const { readWindowsBootIdentity: read } = await import(copy) as typeof powershell;
  const budget = powershell.POWERSHELL_CALL_CEILING_SECONDS * 1000;
  const limits: number[] = [];
  let time = 0;
  const probe = (limit: number) => {
    limits.push(limit);
    if (limits.length === 1) {
      time += budget * 0.75;
      throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    }
    return "1/2026-01-01T00:00:00.0000000Z";
  };
  assert.equal(read(probe, () => time), "1/2026-01-01T00:00:00.0000000Z");
  assert.deepEqual(limits, [budget / 2, budget / 4]);
  assert.ok(limits.reduce((total, limit) => total + limit, 0) <= budget);

  const exhaustedCopy = new URL("../src/windows-powershell.ts?boot-budget-exhausted", import.meta.url).href;
  const { readWindowsBootIdentity: readExhausted } = await import(exhaustedCopy) as typeof powershell;
  let attempts = 0;
  const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  const slowProbe = () => { attempts += 1; time += budget; throw timeout; };
  assert.throws(() => readExhausted(slowProbe, () => time), error => error instanceof Error && error.cause === timeout);
  assert.equal(attempts, 1);
});

const windowsOnly = { skip: process.platform !== "win32", timeout: ceiling };

function presenceFileSession(lock: string) {
  return powershell.openScriptSession("test-presence-file", `
$handle = $null
try {
  while ($null -ne ($line = [Console]::ReadLine())) {
    $request = ConvertFrom-Json $line
    $requestId = $request.id
    if ($null -ne $handle) { $handle.Dispose(); $handle = $null }
    $sharing = if ($request.denySharing) { 'None' } else { 'ReadWrite, Delete' }
    $path = if ($request.path) { $request.path } else { ${powershell.quote(lock)} }
    $handle = [IO.File]::Open($path, 'Open', 'ReadWrite', $sharing)
    if ($request.exclusive) { $handle.Lock(0, 1) }
    Emit @{ pid = $PID; started = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o'); nativeBits = [IntPtr]::Size * 8 }
  }
} finally { if ($null -ne $handle) { $handle.Dispose() } }
`);
}

void test("Windows presence returns one row and one lock path for a real byte-zero locker", windowsOnly, async context => {
  const folder = mkdtempSync(join(tmpdir(), "cairn-presence-"));
  const lock = join(folder, "conversation.lock");
  writeFileSync(lock, "");
  const holder = presenceFileSession(lock);
  const opener = presenceFileSession(lock);
  let openerClosed = false;
  try {
    const locked = await holder.request({ exclusive: true }, context.signal);
    assert.ok("answer" in locked && !("failure" in locked), JSON.stringify(locked));
    const { pid, started, nativeBits } = locked.answer;
    assert.ok(typeof pid === "number");
    assert.match(String(started), /^\d{4}-\d{2}-\d{2}T.*Z$/u);
    assert.equal(nativeBits, process.arch === "ia32" ? 32 : 64);
    const read = () => powershell.readWindowsPresence([pid], folder, ".lock", ceiling, context.signal);
    assert.deepEqual(await read(), { answer: { rows: [{ Pid: pid, Started: started, Paths: [lock] }] } });
    const other = await opener.request({ exclusive: false }, context.signal);
    assert.ok("answer" in other && !("failure" in other), JSON.stringify(other));
    assert.notEqual(other.answer.pid, pid);
    assert.deepEqual(await read(), { answer: { rows: [{ Pid: pid, Started: "", Paths: [] }] } });
    await opener.close();
    openerClosed = true;
    assert.deepEqual(await read(), { answer: { rows: [{ Pid: pid, Started: started, Paths: [lock] }] } });
  } finally {
    await Promise.all([holder.close(), openerClosed ? undefined : opener.close()]);
    rmSync(folder, { recursive: true, force: true });
  }
});

void test("Windows presence keeps readable locks when another file refuses sharing", windowsOnly, async context => {
  const folder = mkdtempSync(join(tmpdir(), "cairn-presence-"));
  const lock = join(folder, "conversation.lock");
  const blocked = join(folder, "blocked.lock");
  writeFileSync(lock, "");
  writeFileSync(blocked, "");
  const holder = presenceFileSession(lock);
  const blocker = presenceFileSession(blocked);
  try {
    const locked = await holder.request({ exclusive: true }, context.signal);
    assert.ok("answer" in locked && !("failure" in locked), JSON.stringify(locked));
    const denied = await blocker.request({ denySharing: true }, context.signal);
    assert.ok("answer" in denied && !("failure" in denied), JSON.stringify(denied));
    const { pid, started } = locked.answer;
    assert.ok(typeof pid === "number");
    assert.throws(() => readFileSync(blocked), { code: "EBUSY" });
    assert.deepEqual(await powershell.readWindowsPresence([pid], folder, ".lock", ceiling, context.signal),
      { answer: { rows: [{ Pid: pid, Started: started, Paths: [lock] }] } });
    await context.test("Windows Muse presence reads dated session locks and rejects a partial scan", async nested => {
      const sessionId = "01a2c579-db48-77a1-9025-7e939916e17e";
      const sessionFolder = join(folder, "2026", "12", "30", sessionId);
      const blockedFolder = join(folder, "2026", "12", "29", sessionId);
      const datedLock = join(sessionFolder, ".session.lock");
      const datedBlocked = join(blockedFolder, ".session.lock");
      mkdirSync(sessionFolder, { recursive: true });
      mkdirSync(blockedFolder, { recursive: true });
      writeFileSync(datedLock, "");
      writeFileSync(datedBlocked, "");
      const dated = await holder.request({ exclusive: true, path: datedLock }, nested.signal);
      assert.ok("answer" in dated && !("failure" in dated), JSON.stringify(dated));
      const read = () => powershell.readWindowsPresence([pid], folder, ".session.lock", ceiling, nested.signal, "muse");
      assert.deepEqual(await read(), { answer: { rows: [{ Pid: pid, Started: started, Paths: [datedLock] }] } });
      const junction = join(folder, "2026", "12", "29", "01a2c579-f048-72e1-8435-0ddee99d0553");
      symlinkSync(sessionFolder, junction, "junction");
      try {
        const linked = await read();
        assert.ok(linked !== "skipped" && "failure" in linked, JSON.stringify(linked));
      } finally {
        unlinkSync(junction);
      }

      const linkedRoot = join(folder, "linked-sessions");
      symlinkSync(sessionFolder, linkedRoot, "junction");
      try {
        const result = await powershell.readWindowsPresence([pid], linkedRoot, ".session.lock", ceiling, nested.signal, "muse");
        assert.ok(result !== "skipped" && "failure" in result, JSON.stringify(result));
      } finally {
        unlinkSync(linkedRoot);
      }

      const linkedLock = join(blockedFolder, ".session.lock");
      rmSync(datedBlocked);
      symlinkSync(sessionFolder, linkedLock, "junction");
      try {
        const lockResult = await read();
        assert.ok(lockResult !== "skipped" && "failure" in lockResult, JSON.stringify(lockResult));
      } finally {
        unlinkSync(linkedLock);
      }
      writeFileSync(datedBlocked, "");
      await nested.test("Windows Muse verifies the opened lock path and tolerates a vanished file", async probe => {
        const scanRoot = join(folder, "scan-root");
        mkdirSync(scanRoot);
        const link = join(scanRoot, "redirected");
        const redirected = join(link, ".session.lock");
        const expected = powershell.quote("\\\\?\\" + redirected);
        const missing = powershell.quote(join(sessionFolder, "vanished.lock"));
        symlinkSync(sessionFolder, link, "junction");
        try {
          const outcome = await runScript(undefined, "presence-open-test", `
$type = 'CairnPresenceFiles' -as [type]
$open = $type.GetMethod('ReadFileOwners', [Reflection.BindingFlags]'NonPublic,Static')
$rows = [System.Collections.Generic.Dictionary[int,CairnPresenceFiles+Reading]]::new()
$buffer = [byte[]]::new(65536)
$pathBuffer = [Text.StringBuilder]::new(32768)
$vanished = $false
$redirected = $false
try {
  $open.Invoke($null, [object[]]@(${missing}, [int]$PID, $rows, $buffer, ${expected}, $pathBuffer))
  $vanished = $true
} catch { throw }
try {
  $open.Invoke($null, [object[]]@(${powershell.quote(redirected)}, [int]$PID, $rows, $buffer, ${expected}, $pathBuffer))
} catch {
  if ($_.Exception.GetBaseException().Message -ne 'Muse presence lock resolved to a different path') { throw }
  $redirected = $true
}
Emit @{ vanished = $vanished; redirected = $redirected }`, undefined, [], probe.signal);
          assert.deepEqual(outcome, { answer: { vanished: true, redirected: true } });
        } finally {
          unlinkSync(link);
        }
      });
      const datedDenied = await blocker.request({ denySharing: true, path: datedBlocked }, nested.signal);
      assert.ok("answer" in datedDenied && !("failure" in datedDenied), JSON.stringify(datedDenied));
      const incomplete = await read();
      assert.ok(incomplete !== "skipped" && "failure" in incomplete, JSON.stringify(incomplete));
    });
  } finally {
    await Promise.all([holder.close(), blocker.close()]);
    rmSync(folder, { recursive: true, force: true });
  }
});

void test("a cancelled Windows presence read that never reaches the helper is skipped", windowsOnly, async () => {
  const stop = new AbortController();
  stop.abort();
  await powershell.withSharedPowerShell(async () => {
    const result = await powershell.withWindowsScriptSignal(stop.signal,
      () => powershell.readWindowsPresence([process.pid], tmpdir(), ".lock", ceiling));
    assert.equal(result, "skipped");
  }, { report: result => assert.equal(result.starts, 0) });
});

type Who = Readonly<{ pid: number; file: string; folder: string; probe: string | null }>;
const WHO = "Emit @{ pid = $PID; file = [Environment]::GetCommandLineArgs()[-1]; folder = [Environment]::CurrentDirectory; probe = $env:CAIRN_DEFAULT_PROBE }";

async function who(before = "", standalone = false): Promise<Who> {
  const outcome = await runScript(undefined, "who", before + WHO, undefined, [], undefined, standalone);
  assert.ok("answer" in outcome && !("failure" in outcome), JSON.stringify(outcome));
  return outcome.answer as unknown as Who;
}

void test("unscoped default-runner calls reuse one helper process", windowsOnly, async () => {
  const [first, second] = [await who(), await who()];
  assert.equal(second.pid, first.pid);
  assert.notEqual(first.pid, process.pid);
});

void test("a default helper that dies fails that call and the next one gets a new helper", windowsOnly, async () => {
  const first = await who();
  const died = await runScript(undefined, "die", "[Environment]::Exit(3)");
  assert.ok("failure" in died, JSON.stringify(died));
  assert.notEqual((await who()).pid, first.pid);
});

void test("aborting a signalled call outside a scope leaves the next call working", windowsOnly, async () => {
  const first = await who();
  const abort = new AbortController();
  const hung = runScript(undefined, "hang", "Start-Sleep -Seconds 600", undefined, [], abort.signal);
  await new Promise(settle => setImmediate(settle));
  abort.abort();
  const cancelled = await hung;
  assert.ok("failure" in cancelled, JSON.stringify(cancelled));
  assert.doesNotMatch(cancelled.failure.message, /require the shared PowerShell session/u);
  assert.notEqual((await who()).pid, first.pid);
});

void test("a folder a default call ran from can be deleted, whether the call succeeded or failed", windowsOnly, async () => {
  const start = process.cwd();
  for (const [before, refused] of [["", false], ["throw 'refused'\n", true]] as const) {
    const folder = mkdtempSync(join(tmpdir(), "cairn-held-folder-"));
    process.chdir(folder);
    let outcome;
    try { outcome = await runScript(undefined, "from-folder", before + WHO); }
    finally { process.chdir(start); }
    if (refused) assert.match("failure" in outcome ? outcome.failure.message : "answered", /refused/u);
    else assert.ok("answer" in outcome && !("failure" in outcome), JSON.stringify(outcome));
    rmSync(folder, { recursive: true });
    assert.equal(existsSync(folder), false);
  }
});

void test("the default helper gets the environment and folder of the moment of the call", windowsOnly, async () => {
  const start = process.cwd();
  const folder = mkdtempSync(join(tmpdir(), "cairn-call-folder-"));
  const first = who();
  process.env.CAIRN_DEFAULT_PROBE = "at-call";
  process.chdir(folder);
  const queued = who();
  process.chdir(start);
  process.env.CAIRN_DEFAULT_PROBE = "later";
  try {
    await first;
    const answer = await queued;
    assert.deepEqual([answer.probe, realpathSync.native(answer.folder)], ["at-call", realpathSync.native(folder)]);
  } finally {
    delete process.env.CAIRN_DEFAULT_PROBE;
    rmSync(folder, { recursive: true, force: true });
  }
});

void test("standalone and isolated calls start their own process, and a scope inside isolation still shares", windowsOnly, async () => {
  const shared = await who();
  assert.notEqual((await who("", true)).pid, shared.pid);
  await powershell.withIsolatedPowerShell(async () => {
    const [first, second] = [await who(), await who()];
    assert.equal(new Set([shared.pid, first.pid, second.pid]).size, 3);
    const scoped = await powershell.withSharedPowerShell(async () => [await who(), await who()]);
    assert.equal(scoped[0]!.pid, scoped[1]!.pid);
    assert.notEqual(scoped[0]!.pid, shared.pid);
  });
});

const exits = {
  "returns": "",
  "calls process.exit during a request": "void ask('Start-Sleep -Seconds 600');\nsetImmediate(() => setImmediate(() => process.exit(0)));",
  "throws an uncaught error": "throw new Error('planted uncaught error');",
} as const;

for (const [how, ending] of Object.entries(exits)) {
  void test(`a real Node process that ${how} ends at once and leaves no PowerShell or script folder`, windowsOnly, async context => {
    const root = mkdtempSync(join(tmpdir(), "cairn-exit-proof-"));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const script = join(root, "child.mjs");
    const source = pathToFileURL(join(import.meta.dirname, "../src/windows-powershell.ts")).href;
    writeFileSync(script, `import { runScript } from ${JSON.stringify(source)};
const ask = body => runScript(undefined, "who", body);
const first = await ask(${JSON.stringify(WHO)});
console.log(JSON.stringify(first.answer));
${ending}
`);
    const guard = pathToFileURL(join(import.meta.dirname, "../../../scripts/test-process-guard.mts")).href;
    const run = await runToolProcess(process.execPath, ["--import", guard, script]);
    assert.equal(run.exitCode, how === "throws an uncaught error" ? 1 : 0, run.stderr);
    assert.doesNotMatch(run.stderr, /EBUSY|EPERM|ENOTEMPTY|Cairn test guard/u);
    const helper = JSON.parse(run.stdout.trim()) as Who;
    // Ending a process is asynchronous on Windows; the test timeout bounds this.
    while (isRunning(helper.pid)) await new Promise(settle => setImmediate(settle));
    assert.equal(existsSync(dirname(helper.file)), false, helper.file);
  });
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

void test("a script loads Get-Acl when another PowerShell's security module comes first in PSModulePath", {
  skip: process.platform !== "win32", timeout: ceiling,
}, async context => {
  const modules = mkdtempSync(join(tmpdir(), "cairn newer modules "));
  context.after(() => rmSync(modules, { recursive: true, force: true }));
  const security = join(modules, "Microsoft.PowerShell.Security");
  mkdirSync(security);
  // Like PowerShell 7's copy, a manifest that Windows PowerShell 5.1 finds by name and cannot load.
  writeFileSync(join(security, "Microsoft.PowerShell.Security.psd1"),
    "@{ ModuleVersion = '7.0'; PowerShellVersion = '7.0'; CmdletsToExport = @('Get-Acl') }");
  const inherited = Object.entries(process.env).find(([name]) => name.toUpperCase() === "PSMODULEPATH")?.[1] ?? "";
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
  const run = await powershell.withPowerShellScript("$ErrorActionPreference = 'Stop'; (Get-Acl -LiteralPath $env:SystemRoot).GetType().Name",
    argumentList => runToolProcess("powershell.exe", argumentList, { ...environment, PSModulePath: `${modules};${inherited}` }));
  assert.deepEqual([run.exitCode, run.stdout.trim()], [0, "DirectorySecurity"], run.stderr);
});

void test("any task whose name begins the same counts while it runs or is queued, an absent one doesn't, and an unclear answer throws", async () => {
  const answer = (tasks: unknown) => () => Promise.resolve({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ tasks })}\n`, stderr: "" });
  const states = (runner: unknown, resume: unknown) => answer([{ name: "cairn.sidecar", state: "Running" }, { name: "Cairn-deploy-runner", state: runner }, { name: "Cairn-deploy-resume", state: resume }]);
  for (const [runner, resume, running] of [["Running", "Ready", true], ["Queued", "Ready", true], ["Ready", "Running", true], ["Ready", "Disabled", false]] as const) {
    assert.equal(await isAnyTaskRunning("Cairn-deploy-", states(runner, resume)), running, `${runner} ${resume}`);
  }
  for (const none of [[], [{ name: "cairn.sidecar", state: "Running" }, { name: "other", state: "Unknown" }]]) assert.equal(await isAnyTaskRunning("Cairn-deploy-", answer(none)), false);
  for (const state of ["Unknown", "", null]) await assert.rejects(isAnyTaskRunning("Cairn-deploy-", states("Running", state)), /Can't read the state of the task Cairn-deploy-resume/u);
  await assert.rejects(isAnyTaskRunning("Cairn-deploy-", answer(undefined)), /Can't read the tasks Cairn-deploy-\*/u);
  await assert.rejects(isAnyTaskRunning("Cairn-deploy-", () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "access denied" })), /Can't read the tasks Cairn-deploy-\*: /u);
});

void test("the real task list of this computer can be read, and no task has a made-up name", { skip: process.platform !== "win32", timeout: ceiling }, async () => {
  assert.equal(await isAnyTaskRunning("cairn-test-no-such-task-"), false);
});

void test("withSharedPowerShell sets elevated token default owner once and fails closed", async () => {
  const seenScripts: string[] = [];
  let starts = 0;
  const fakeStart = (answer: Record<string, unknown>, exitCode = 0) => () => {
    starts += 1;
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { child.emit("exit"); return true; };
    let buffered = "";
    child.stdin.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
        const request = JSON.parse(buffered.slice(0, newline)) as { id: number; script: string };
        buffered = buffered.slice(newline + 1);
        seenScripts.push(request.script);
        const frame = { id: request.id, exitCode, stdout: `cairn-task-result:${JSON.stringify(answer)}\n`, stderr: "" };
        child.stdout.write(`cairn-task-result:${JSON.stringify(frame)}\n`);
      }
    });
    return child;
  };

  assert.equal(await powershell.withSharedPowerShell(() => Promise.resolve("ok"), {
    platform: "darwin", ensureUserOwner: true, environment: {}, startProcess: fakeStart({ elevated: true, updated: true }),
  }), "ok");
  assert.equal(await powershell.withSharedPowerShell(() => Promise.resolve("ok"), {
    platform: "win32", ensureUserOwner: true, environment: { [powershell.WINDOWS_TOKEN_OWNER_ENV]: "1" }, startProcess: fakeStart({ elevated: true, updated: true }),
  }), "ok");
  assert.equal(starts, 0);

  const elevatedEnv: NodeJS.ProcessEnv = {};
  assert.equal(await powershell.withSharedPowerShell(() => Promise.resolve("ran"), {
    platform: "win32", ensureUserOwner: true, pid: 4242, environment: elevatedEnv, startProcess: fakeStart({ elevated: true, updated: true }),
  }), "ran");
  assert.equal(elevatedEnv[powershell.WINDOWS_TOKEN_OWNER_ENV], "1");
  assert.equal(seenScripts.length, 1);
  assert.match(seenScripts[0]!, /SetTokenInformation/u);
  assert.match(seenScripts[0]!, /TokenOwner\s*=\s*4/u);
  assert.match(seenScripts[0]!, /TokenUser\s*=\s*1/u);
  assert.match(seenScripts[0]!, /UseCurrentUser\(4242\)/u);
  assert.match(seenScripts[0]!, /UseCurrentUser\(0\)/u);

  const normalEnv: NodeJS.ProcessEnv = {};
  assert.equal(await powershell.withSharedPowerShell(() => Promise.resolve("normal"), {
    platform: "win32", ensureUserOwner: true, pid: 4242, environment: normalEnv, startProcess: fakeStart({ elevated: false, updated: false }),
  }), "normal");
  assert.equal(normalEnv[powershell.WINDOWS_TOKEN_OWNER_ENV], undefined);

  let workRan = false;
  await assert.rejects(
    powershell.withSharedPowerShell(() => { workRan = true; return Promise.resolve("nope"); }, {
      platform: "win32", ensureUserOwner: true, pid: 4242, environment: {}, startProcess: fakeStart({ status: "failed", step: "token-owner", message: "Access is denied" }, 1),
    }),
    /Could not set the Windows process token owner to the current user: Access is denied/u,
  );
  assert.equal(workRan, false);
});
