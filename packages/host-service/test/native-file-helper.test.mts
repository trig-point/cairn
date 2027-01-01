import { readFileSync } from "node:fs";
import filesystem from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { currentWindowsScriptSignal, openScriptSession, quote, runInSharedPowerShell, runScript, runToolProcess, startPowerShellScript, withPowerShellScript, withSharedPowerShell, withWindowsScriptSignal, type SharedPowerShellReport } from "../src/windows-powershell.ts";
import { durableReplaceFile, inspectNativeFile, WINDOWS_NATIVE_FILE_API, withNativeFileHelper } from "../src/native-file.ts";
import { withServiceCommandPolicy } from "../src/command-policy.ts";
import { readAnswer } from "../src/native-file.testing.ts";
import { secureWindowsDirectories } from "../src/windows-private-publication.ts";

const MARKER = "cairn-task-result:";

for (const scenario of ["held", "changed", "create-only"] as const) {
  void test(`real Windows publication handles a ${scenario} target`, { skip: process.platform !== "win32" }, async context => {
    const directory = await mkdtemp(join(tmpdir(), "cairn-publication-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, "stage.tmp");
    const target = join(directory, "config.json");
    await writeFile(source, "next");
    await writeFile(target, "previous");
    const staged = await inspectNativeFile(source, "file");
    assert.equal(staged.kind, "read");
    const reading = await inspectNativeFile(target, "file");
    assert.equal(reading.kind, "read");
    const { volume, fileId } = reading.identity;
    const identity = [volume, fileId.slice(0, 8), fileId.slice(8)].map(hex => parseInt(hex, 16)).join(":");
    const digest = createHash("sha256").update("previous").digest("hex");
    const holder = openScriptSession("hold-scratch-file", `
$handle = $null
try {
  while ($null -ne ($line = [Console]::ReadLine())) {
    $request = ConvertFrom-Json $line
    $requestId = $request.id
    if ($request.release) { $handle.Dispose(); Emit @{ status = 'closed' } }
    else { $handle = [IO.File]::Open(${quote(target)}, 'Open', 'Read', 'Read'); Emit @{ status = 'held' } }
  }
} finally { if ($null -ne $handle) { $handle.Dispose() } }
`);
    try {
      if (scenario !== "create-only") {
        const held = await holder.request({ release: false });
        assert.ok("answer" in held && held.answer.status === "held", JSON.stringify(held));
      }
      let retries = 0;
      let snapshots = 0;
      let verified = false;
      const moving = durableReplaceFile(source, target, {
        stillOwned: () => true,
        after: async () => {
          retries++;
          const release = await holder.request({ release: true });
          assert.ok("answer" in release && release.answer.status === "closed", JSON.stringify(release));
          if (scenario === "changed") await writeFile(target, "modified");
        },
        publication: {
          ...(scenario === "changed" ? { baseline: { identity, digest } } : {}),
          ...(scenario === "held" ? { snapshot: async () => {
            snapshots++;
            assert.equal(await readFile(target, "utf8"), "previous");
            return { identity, digest };
          } } : {}),
          verify: async () => {
            const published = await inspectNativeFile(target, "file");
            assert.equal(published.kind, "read");
            assert.deepEqual(published.identity, staged.identity);
            assert.equal(await readFile(target, "utf8"), "next");
            verified = true;
          },
        },
      });
      if (scenario === "held") await moving;
      else {
        await assert.rejects(moving, (error: Error & { outcome?: string }) => {
          assert.equal(error.outcome, "confirmed-refused");
          assert.ok(error.message.includes(target));
          return true;
        });
        assert.equal(await readFile(source, "utf8"), "next");
      }
      assert.equal(retries, scenario === "create-only" ? 0 : 1);
      assert.equal(snapshots, scenario === "held" ? 1 : 0);
      assert.equal(verified, scenario === "held");
      assert.equal(await readFile(target, "utf8"), scenario === "held" ? "next" : scenario === "changed" ? "modified" : "previous");
    } finally { await holder.close(); }
  });
}

void test("a signalled Windows script runner settles when the executable is missing", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-no-executable-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const run = await withWindowsScriptSignal(new AbortController().signal, () =>
    runToolProcess(join(directory, "missing.exe"), []));
  assert.equal(run.exitCode, 1);
  assert.match(run.stderr, /ENOENT/u);
});

void test("PowerShell script transport keeps Unicode off argv and cleans files after success or spawn failure", async () => {
  for (const failed of [false, true]) {
    let path = "";
    const outcome = await runScript(async (_program, argumentsList) => {
      assert.equal(argumentsList.at(-2), "-File");
      path = argumentsList.at(-1)!;
      const bytes = await readFile(path);
      assert.equal(bytes.subarray(0, 3).toString("hex"), "efbbbf");
      assert.match(bytes.toString("utf8"), /O’Reilly 文/u);
      if (failed) throw new Error("spawn refused");
      return { exitCode: 0, stdout: 'cairn-task-result:{"status":"rendered"}', stderr: "" };
    }, "transport", "# O’Reilly 文".repeat(4000));
    assert.equal("failure" in outcome, failed);
    assert.notEqual(path, "");
    await assert.rejects(access(path), { code: "ENOENT" });
  }
  assert.ok("failure" in await runScript(() => Promise.reject(new Error("must not run")), "malformed", "\0"));
});
void test("cleanup failure preserves work outcomes and child exit listeners", async (context) => {
  const paths: string[] = [], originalError = new Error("work failed");
  const removal = context.mock.method(filesystem, "rmSync", () => { throw new Error("busy"); });
  const warning = context.mock.method(process, "emitWarning", () => undefined); syncBuiltinESMExports();
  const remember = (argumentsList: readonly string[]) => { paths.push(dirname(argumentsList.at(-1)!)); };
  try {
    assert.equal(await withPowerShellScript("", (argumentsList) => { remember(argumentsList); return Promise.resolve(42); }), 42);
    await assert.rejects(withPowerShellScript("", (argumentsList) => { remember(argumentsList); return Promise.reject(originalError); }), (error) => error === originalError);
    const child = startPowerShellScript("", (argumentsList) => { remember(argumentsList); return new EventEmitter(); });
    const settled = Promise.withResolvers<void>(); child.on("exit", settled.resolve);
    assert.doesNotThrow(() => { child.emit("exit"); child.emit("exit"); }); await settled.promise;
    assert.equal(warning.mock.callCount(), 3);
  } finally { removal.mock.restore(); syncBuiltinESMExports(); warning.mock.restore(); for (const path of paths) filesystem.rmSync(path, { recursive: true, force: true }); }
});
type Request = Readonly<{ id: number; path: string; directory: boolean }>;
type Reply<R = Request> = (request: R, helper: FakeHelper<R>) => void;

class FakeHelper<R = Request> extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly requests: R[] = [];
  readonly lines: string[] = [];
  killed = false;
  constructor(reply: Reply<R>) {
    super();
    createInterface({ input: this.stdin }).on("line", (line) => {
      this.lines.push(line);
      const request = JSON.parse(line) as R;
      this.requests.push(request);
      reply(request, this);
    });
  }
  answer(value: unknown): void { this.stdout.write(`${MARKER}${typeof value === "string" ? value : JSON.stringify(value)}\n`); }
  exit(): void { this.emit("exit", 1, null); }
  kill(): boolean {
    if (!this.killed) { this.killed = true; queueMicrotask(() => this.exit()); }
    return true;
  }
}

function harness<R = Request>(reply: Reply<R>) {
  const helpers: FakeHelper<R>[] = [];
  const argumentLists: (readonly string[])[] = [];
  const scripts: string[] = [];
  const startHelper = (_executable: string, argumentList: readonly string[]) => {
    argumentLists.push(argumentList);
    scripts.push(readFileSync(argumentList.at(-1)!, "utf8").replace(/^\uFEFF/u, ""));
    const helper = new FakeHelper<R>(reply);
    helpers.push(helper);
    return helper;
  };
  const expirations: (() => void)[] = [];
  const ceiling = (_milliseconds: number, expire: () => void) => {
    expirations.push(expire);
    return () => { expirations.splice(expirations.indexOf(expire), 1); };
  };
  return { helpers, argumentLists, scripts, expirations, dependencies: { platform: "win32" as const, startHelper, ceiling } };
}

const answers = (request: Request, helper: FakeHelper) => helper.answer({ ...readAnswer({ realPath: `C:\\${request.path}` }), id: request.id });

void test("one helper answers every check in a scope, in order, one request per check", async () => {
  const fake = harness(answers);
  const readings = await withNativeFileHelper(async () => [
    await inspectNativeFile("first", "file"),
    await inspectNativeFile("second", "directory"),
    await inspectNativeFile("third", "file"),
  ], fake.dependencies);
  assert.equal(fake.helpers.length, 1);
  assert.deepEqual(fake.helpers[0]?.requests, [
    { id: 1, path: "first", directory: false }, { id: 2, path: "second", directory: true }, { id: 3, path: "third", directory: false },
  ]);
  assert.deepEqual(readings.map((reading) => reading.kind === "read" ? reading.realPath : reading.reason), ["C:\\first", "C:\\second", "C:\\third"]);
  assert.equal(fake.helpers[0]?.stdin.writableEnded, true, "closing the scope ends the helper's input");
  assert.equal(fake.helpers[0]?.killed, true);
});

void test("concurrent checks are sent one at a time", async () => {
  let inFlight = 0;
  let most = 0;
  const fake = harness((request, helper) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    setImmediate(() => { inFlight -= 1; answers(request, helper); });
  });
  const readings = await withNativeFileHelper(() => Promise.all(["one", "two", "three", "four"].map((path) => inspectNativeFile(path, "file"))), fake.dependencies);
  assert.equal(most, 1);
  assert.deepEqual(readings.map((reading) => reading.kind), ["read", "read", "read", "read"]);
});

void test("a helper that exits mid-request fails that check and every later one, without starting another", async () => {
  const fake = harness((request, helper) => { if (request.id === 2) helper.exit(); else answers(request, helper); });
  const readings = await withNativeFileHelper(async () => [
    await inspectNativeFile("first", "file"), await inspectNativeFile("second", "file"), await inspectNativeFile("third", "file"),
  ], fake.dependencies);
  assert.deepEqual(readings.map((reading) => reading.kind === "read" ? "read" : reading.reason),
    ["read", "WINDOWS_NATIVE_FILE_FAILED:native-file-helper", "WINDOWS_NATIVE_FILE_FAILED:native-file-helper"]);
  assert.equal(fake.helpers.length, 1);
  assert.equal(fake.helpers[0]?.requests.length, 2);
});

void test("an answer without its closing newline is discarded and fails the check", async () => {
  const fake = harness((request, helper) => {
    helper.stdout.once("close", () => { helper.exit(); });
    helper.stdout.end(`${MARKER}${JSON.stringify({ ...readAnswer(), id: request.id })}`);
  });
  const reading = await withNativeFileHelper(() => inspectNativeFile("first", "file"), fake.dependencies);
  assert.deepEqual(reading, { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_FAILED:native-file-helper" });
});

void test("an error on the helper's output streams fails the check instead of escaping", async (context) => {
  for (const stream of ["stdout", "stderr"] as const) {
    await context.test(stream, async () => {
      const fake = harness((_request, helper) => { helper[stream].destroy(new Error(`${stream} pipe broke`)); });
      const reading = await withNativeFileHelper(() => inspectNativeFile("first", "file"), fake.dependencies);
      assert.deepEqual(reading, { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_FAILED:native-file-helper" });
      assert.equal(fake.helpers[0]?.killed, true);
    });
  }
});

void test("a helper that hangs fails the check at the ceiling and is ended", async () => {
  const fake = harness(() => undefined);
  const readings = await withNativeFileHelper(async () => {
    const hanging = inspectNativeFile("first", "file");
    await new Promise((settle) => setImmediate(settle));
    assert.equal(fake.expirations.length, 1, "the request is waiting on its ceiling");
    fake.expirations[0]?.();
    return [await hanging, await inspectNativeFile("second", "file")];
  }, fake.dependencies);
  assert.deepEqual(readings.map((reading) => reading.kind === "read" ? "read" : reading.reason),
    ["WINDOWS_NATIVE_FILE_FAILED:native-file-helper", "WINDOWS_NATIVE_FILE_FAILED:native-file-helper"]);
  assert.equal(fake.helpers[0]?.killed, true);
  assert.equal(fake.helpers[0]?.requests.length, 1);
});

void test("a helper that cannot start fails every check", async () => {
  const readings = await withNativeFileHelper(async () => [await inspectNativeFile("first", "file"), await inspectNativeFile("second", "file")], {
    platform: "win32",
    startHelper: () => { throw new Error("spawn powershell.exe ENOENT"); },
  });
  assert.deepEqual(readings.map((reading) => reading.kind === "read" ? "read" : reading.reason),
    ["WINDOWS_NATIVE_FILE_FAILED:native-file-helper", "WINDOWS_NATIVE_FILE_FAILED:native-file-helper"]);
});

void test("each existing refusal still refuses through the helper, and the helper keeps serving", async () => {
  const replies = new Map<string, Record<string, unknown>>([
    ["reparse", readAnswer({ reparse: true })],
    ["identity-changed", { status: "failed", step: "path-identity-recheck", message: "PATH_IDENTITY_CHANGED" }],
    ["wrong-kind", { status: "failed", step: "open-and-identify", message: "WRONG_KIND" }],
    ["unreadable", { status: "failed", step: "read-security-descriptor", message: "Access is denied" }],
    ["missing-fields", { status: "read", volume: "00000001" }],
    ["relative-real-path", readAnswer({ realPath: "relative\\path" })],
    ["fine", readAnswer()],
  ]);
  const fake = harness((request, helper) => helper.answer({ ...replies.get(request.path), id: request.id }));
  const readings = await withNativeFileHelper(async () => {
    const results: [string, string][] = [];
    for (const path of replies.keys()) {
      const reading = await inspectNativeFile(path, "file");
      results.push([path, reading.kind === "read" ? "read" : reading.reason]);
    }
    return Object.fromEntries(results);
  }, fake.dependencies);
  assert.deepEqual(readings, {
    reparse: "WINDOWS_REPARSE_POINT",
    "identity-changed": "WINDOWS_NATIVE_FILE_FAILED:path-identity-recheck",
    "wrong-kind": "WINDOWS_NATIVE_FILE_FAILED:open-and-identify",
    unreadable: "WINDOWS_NATIVE_FILE_FAILED:read-security-descriptor",
    "missing-fields": "WINDOWS_NATIVE_FILE_MALFORMED",
    "relative-real-path": "WINDOWS_NATIVE_FILE_MALFORMED",
    fine: "read",
  });
  assert.equal(fake.helpers.length, 1);
});

void test("requests are ASCII on the wire and non-ASCII paths arrive intact", async () => {
  const path = "C:\\Notes\\caf\u00e9 \u{1F4D3}\\r\u00e9sum\u00e9.md";
  const fake = harness(answers);
  await withNativeFileHelper(() => inspectNativeFile(path, "file"), fake.dependencies);
  const line = fake.helpers[0]?.lines[0] ?? "";
  await assert.rejects(access(fake.argumentLists[0]!.at(-1)!), { code: "ENOENT" });
  assert.match(line, /^[\x20-\x7e]+$/u);
  assert.equal(fake.helpers[0]?.requests[0]?.path, path);
});

type ScriptRequest = Readonly<{ id: number; script: string; environment: readonly Readonly<{ name: string; value: string }>[]; directory: string }>;
const ran = (request: ScriptRequest, helper: FakeHelper<ScriptRequest>) => helper.answer({
  id: request.id, exitCode: request.script.endsWith("exit 1") ? 1 : 0, stdout: `${MARKER}{"status":"fine"}\n`, stderr: "" });
const summary = (outcome: Awaited<ReturnType<typeof runScript>>) => "failure" in outcome ? `${outcome.failure.step}: ${outcome.failure.message}` : outcome.answer.status;

void test("a shared scope sends each default-runner script as a request and keeps today's exit-code rule", async () => {
  const fake = harness<ScriptRequest>(ran);
  let report: SharedPowerShellReport | undefined, clock = 0;
  const own = () => Promise.resolve({ exitCode: 0, stdout: `${MARKER}{"status":"own"}`, stderr: "" });
  const outcomes = await withSharedPowerShell(() => Promise.all([runScript(undefined, "first", "Emit @{}"),
    runScript(runToolProcess, "exits", "Emit @{}; exit 1"), runScript(own, "own-runner", "Emit @{}")]),
  { platform: "win32", startProcess: fake.dependencies.startHelper, now: () => (clock += 5), report: (value) => { report = value; } });
  assert.deepEqual(outcomes.map(summary), ["fine", "exits: powershell.exe exited 1", "own"]);
  const request = fake.helpers[0]?.requests[1];
  assert.match(request?.script ?? "", /cairn-operation: exits\n[\s\S]*exit 1$/u);
  assert.equal(request?.directory, process.cwd());
  assert.ok(request?.environment.some(({ name, value }) => /^path$/iu.test(name) && value === process.env.PATH));
  assert.deepEqual([report, fake.helpers.map((helper) => helper.killed)], [{ requests: 2, starts: 1, longestWaitMilliseconds: 10 }, [true]]);
});

void test("a shared helper that exits or hangs fails only that request, and the next request starts a new helper", async () => {
  const fake = harness<ScriptRequest>((request, helper) => { if (request.script.endsWith("dies")) helper.exit(); else if (!request.script.endsWith("hangs")) ran(request, helper); });
  const outcomes = await withSharedPowerShell(async () => {
    const results = [await runScript(runToolProcess, "dies", "dies"), await runScript(runToolProcess, "after-exit", "")];
    const hanging = runScript(runToolProcess, "hangs", "hangs");
    await new Promise((settle) => setImmediate(settle));
    fake.expirations[0]?.();
    return [...results, await hanging, await runScript(runToolProcess, "after-hang", "")];
  }, { platform: "win32", startProcess: fake.dependencies.startHelper, ceiling: fake.dependencies.ceiling });
  assert.deepEqual(outcomes.map(summary), ["dies: the script-host helper exited", "fine",
    "hangs: the script-host helper ran past the 120 s ceiling for one request, so what it did is unknown", "fine"]);
  assert.deepEqual(fake.helpers.map((helper) => helper.killed), [true, true, true]);
});

void test("a draining script waits for helper exit after the normal ceiling", async context => {
  const dispatched = Promise.withResolvers<FakeHelper<ScriptRequest>>();
  const killed = Promise.withResolvers<void>();
  const fake = harness<ScriptRequest>((_request, helper) => {
    context.mock.method(helper, "kill", () => { killed.resolve(); return true; });
    dispatched.resolve(helper);
  });
  await withSharedPowerShell(async () => {
    const result = runScript(undefined, "drain-fixture", "Emit @{}", undefined, [], undefined, false, { drain: true });
    const helper = await dispatched.promise;
    try {
      const expire = fake.expirations[0];
      assert.ok(expire);
      expire();
      await killed.promise;
      const event = new Promise(resolve => setImmediate(resolve, "helper still draining"));
      assert.equal(await Promise.race([result.then(() => "settled"), event]), "helper still draining");
    } finally { helper.exit(); }
    assert.match(String(summary(await result)), /helper ran past the .* ceiling/u);
  }, { platform: "win32", startProcess: fake.dependencies.startHelper, ceiling: fake.dependencies.ceiling });
});

void test("a phase abort cancels the in-flight Windows script and ACL read", async () => {
  const taskPhase = new AbortController();
  const task = harness<ScriptRequest>((request, helper) => { taskPhase.abort(); ran(request, helper); });
  await withSharedPowerShell(async () => {
    const result = await withWindowsScriptSignal(taskPhase.signal, () => runScript(undefined, "inspect", "Emit @{}"));
    assert.ok("failure" in result);
    assert.equal(task.helpers[0]?.killed, true);
  }, { platform: "win32", startProcess: task.dependencies.startHelper, ceiling: task.dependencies.ceiling });

  const filePhase = new AbortController();
  const timing: string[] = [];
  const file = harness((request, helper) => { filePhase.abort(); answers(request, helper); });
  await withNativeFileHelper(async () => {
    const result = await withWindowsScriptSignal(filePhase.signal, () => inspectNativeFile("fixture", "file"), (operation, elapsed) => {
      assert.ok(elapsed >= 0);
      timing.push(operation);
    });
    assert.notEqual(result.kind, "read");
    assert.equal(file.helpers[0]?.killed, true);
  }, file.dependencies);
  assert.deepEqual(timing, ["native-file"]);
});

void test("a dispatched shared PowerShell move waits for the helper to exit on expiry", async context => {
  const deadline = new AbortController();
  const dispatched = Promise.withResolvers<FakeHelper<ScriptRequest>>();
  const killed = Promise.withResolvers<void>();
  const fake = harness<ScriptRequest>((_request, helper) => {
    context.mock.method(helper, "kill", () => { killed.resolve(); return true; });
    dispatched.resolve(helper);
  });
  await withSharedPowerShell(async () => {
    const result = withWindowsScriptSignal(deadline.signal, async () =>
      runInSharedPowerShell("native-file-replace", "Move", true));
    const helper = await dispatched.promise;
    try {
      deadline.abort();
      await killed.promise;
      const event = new Promise(resolve => setImmediate(resolve, "helper still draining"));
      assert.equal(await Promise.race([result, event]), "helper still draining");
    } finally { helper.exit(); }
    const failure = await result;
    assert.ok(failure !== undefined && "failure" in failure);
    assert.notEqual(failure.beforeDispatch, true);
  }, { platform: "win32", startProcess: fake.dependencies.startHelper, ceiling: fake.dependencies.ceiling });
});

void test("a standalone Windows script receives both cancellation signals", async () => {
  for (const cancelScope of [false, true]) {
    const caller = new AbortController();
    const scope = new AbortController();
    const result = await withWindowsScriptSignal(scope.signal, () => withServiceCommandPolicy({
      capture: () => {
        if (cancelScope) scope.abort();
        else caller.abort();
        const cancelled = currentWindowsScriptSignal()?.aborted === true;
        return Promise.resolve({ exitCode: cancelled ? 1 : 0, stdout: `${MARKER}{"status":"fine"}`, stderr: cancelled ? "cancelled" : "" });
      },
      session: () => assert.fail("must use standalone process capture"),
    }, () => runScript(undefined, "standalone-fixture", "Emit @{}", undefined, [], caller.signal)));
    assert.equal(summary(result), "standalone-fixture: powershell.exe exited 1 (cancelled)");
  }
});

void test("the real shared host fails a script whose only failure signal is exit 1", { skip: process.platform !== "win32" }, async () => {
  const probe = "Add-Type -TypeDefinition 'public static class CairnSharedProbe { public static int Seven() { return 7; } }'; Emit @{ value = [CairnSharedProbe]::Seven(); leaked = $null -ne $requestId; probe = $env:CAIRN_SHARED_PROBE }";
  const outcomes = await withSharedPowerShell(async () => [await runScript(runToolProcess, "exit-only", "Emit @{ status = 'fine' }; exit 1"),
    await runScript(runToolProcess, "throws", "Emit @{ status = 'fine' }; throw 'escaped'"), await runScript(runToolProcess, "type-once", probe),
    await (process.env.CAIRN_SHARED_PROBE = "set", runScript(runToolProcess, "type-again", probe)), await (delete process.env.CAIRN_SHARED_PROBE, runScript(runToolProcess, "unset", probe))]);
  assert.deepEqual(outcomes.map(summary), ["exit-only: powershell.exe exited 1", "throws: powershell.exe exited 1 (escaped)", undefined, undefined, undefined]);
  assert.deepEqual(outcomes.slice(2).map((outcome) => "answer" in outcome && outcome.answer), [{ value: 7, leaked: false, probe: null }, { value: 7, leaked: false, probe: "set" }, { value: 7, leaked: false, probe: null }]);
});

void test("Windows inspection and publication types load in one PowerShell session", { skip: process.platform !== "win32" }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-shared-publication-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "stage.tmp");
  const target = join(directory, "config.json");
  await writeFile(source, "next");
  await withSharedPowerShell(async () => {
    const loaded = await runScript(undefined, "load-native-api", `Add-CairnType -TypeDefinition @'
${WINDOWS_NATIVE_FILE_API}
'@
Emit @{ status = 'loaded' }`);
    assert.equal(summary(loaded), "loaded");
    await durableReplaceFile(source, target, {
      stillOwned: () => true,
      publication: {
        run: async script => {
          const reply = await runInSharedPowerShell("native-file-replace", script);
          assert.ok(reply !== undefined && !("failure" in reply));
          return reply;
        },
        verify: async () => { assert.equal(await readFile(target, "utf8"), "next"); },
      },
    });
  }, { report: report => assert.equal(report.starts, 1) });
});

void test("on Windows, a platform naming the real host still uses the open helper", { skip: process.platform !== "win32" }, async () => {
  const fake = harness(answers);
  await withNativeFileHelper(() => inspectNativeFile("first", "file", { platform: "win32" }), fake.dependencies);
  assert.deepEqual(fake.helpers[0]?.requests.map(request => request.path), ["first"]);
});

void test("an aborted directory change waits for the shared helper to exit", async context => {
  const deadline = new AbortController();
  const dispatched = Promise.withResolvers<FakeHelper<ScriptRequest>>();
  const killed = Promise.withResolvers<void>();
  const fake = harness<ScriptRequest>((_request, helper) => {
    context.mock.method(helper, "kill", () => { killed.resolve(); return true; });
    dispatched.resolve(helper);
  });
  await withSharedPowerShell(async () => {
    const result = withWindowsScriptSignal(deadline.signal, () => secureWindowsDirectories(["C:\\\\scratch\\\\state"]));
    const failed = assert.rejects(result, /private directory ACL was not secured/u);
    const helper = await dispatched.promise;
    try {
      deadline.abort();
      await killed.promise;
      const event = new Promise(resolve => setImmediate(resolve, "helper still draining"));
      assert.equal(await Promise.race([result.catch(() => "settled"), event]), "helper still draining");
    } finally { helper.exit(); }
    await failed;
  }, { platform: "win32", startProcess: fake.dependencies.startHelper, ceiling: fake.dependencies.ceiling });
});
