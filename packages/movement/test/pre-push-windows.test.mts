import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { runWindowsGate } from "../src/windows-gate.mts";

// The machine's own `task-ledger` must never be found: a test would wait in the real line.
const withoutLedger = (path: string): string => path.split(delimiter)
  .filter((folder) => !["", ".cmd", ".exe"].some((extension) => existsSync(join(folder, `task-ledger${extension}`))))
  .join(delimiter);

function runHook(command: string, args: string[], env: SpawnSyncOptionsWithStringEncoding["env"]) {
  return spawnSync(command, args, {
    cwd: new URL("../../../", import.meta.url),
    input: "",
    encoding: "utf8",
    env,
    timeout: readTestTimeout(undefined, "hangCeilingMs"),
    windowsHide: true,
  });
}

void test("the native Windows hook runs build and typecheck and forwards success or failure", { skip: process.platform !== "win32" }, () => {
  const directory = mkdtempSync(join(tmpdir(), "pre-push gate "));
  try {
    writeFileSync(join(directory, "pnpm.cmd"), '@node "%~dp0pnpm.cjs" %*\r\n');
    writeFileSync(join(directory, "pnpm.cjs"), `
      if (process.argv.includes("--dry=json")) console.log(JSON.stringify({ packages: ["fixture"], tasks: [{ package: "fixture" }] }));
      else {
        console.log(JSON.stringify(process.argv.slice(2)));
        console.log("  Tasks:    2 successful, 2 total");
        process.exitCode = Number(process.env.FIXTURE_TURBO_STATUS);
      }`);
    const inheritedPath = process.env.PATH;
    assert.ok(inheritedPath, "expected an inherited Windows PATH");
    const inherited = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !["path", "npm_execpath"].includes(key.toLowerCase())));
    for (const status of [0, 23]) {
      const result = runHook("git", ["-c", "core.hooksPath=.githooks", "hook", "run", "pre-push"], {
        ...inherited,
        HOME: directory,
        PATH: [directory, dirname(process.execPath), withoutLedger(inheritedPath)].join(delimiter),
        TURBO_CACHE_DIR: directory,
        FIXTURE_TURBO_STATUS: String(status),
      });
      assert.ifError(result.error);
      assert.equal(result.status, status, result.stderr);
      const output = result.stdout + result.stderr;
      assert.match(output, /\["turbo","run","build","typecheck","--ui=stream","--no-color"\]/u);
      assert.equal(output.includes("pre-push: all checks passed"), status === 0);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("the Windows gate fails when a descendant keeps Turbo stdout open", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "pre-push stdout "));
  const fixture = join(directory, "pnpm.js");
  const pidFile = join(directory, "descendant.pid");
  context.after(() => {
    try {
      if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  writeFileSync(fixture, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    if (process.argv.includes("--dry=json")) console.log(JSON.stringify({ packages: ["fixture"], tasks: [{ package: "fixture" }] }));
    else {
      const descendant = spawn(process.execPath, [
        "-e", 'require("node:fs").watch(process.argv[1], () => {})', ${JSON.stringify(fixture)},
      ], { detached: true, stdio: ["ignore", "inherit", "ignore"], windowsHide: true });
      descendant.unref();
      writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
      console.log("  Tasks:    2 successful, 2 total");
    }`);
  const platform = "data:text/javascript,Object.defineProperty(process,'platform',{value:'win32'})";
  const hook = fileURLToPath(new URL("../../../.githooks/pre-push-gate.mts", import.meta.url));
  const result = runHook(process.execPath, ["--import", platform, hook], {
    ...process.env, npm_execpath: fixture, TURBO_CACHE_DIR: directory, HOME: directory,
    // One folder: on Linux the real PATH is colon-separated, which a pretended Windows reads as one name.
    PATH: dirname(process.execPath),
  });
  assert.ok(existsSync(pidFile), result.stderr);
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Turbo stdout stayed open after exit/u);
});

// The first number in the file is the process; the fixtures write nothing else first.
const pidIn = (file: string): number => Number(readFileSync(file, "utf8").split(" ")[0]);

const alive = (pid: number): boolean => {
  try { return process.kill(pid, 0); } catch { return false; }
};

async function until(context: TestContext, done: () => boolean): Promise<void> {
  // Real turns of the event loop, because the timers may be the test's to step.
  while (!done()) {
    context.signal.throwIfAborted();
    await new Promise(setImmediate);
  }
}

// A `task-ledger` that waits in line until `go` exists and then runs the check inside itself. The installed
// shim names `node` and its entry point; any other shim stays behind cmd.exe.
function ledgerFixture(context: TestContext, check: string, shim: "installed" | "behind cmd.exe" = "installed") {
  const directory = mkdtempSync(join(tmpdir(), "pre-push line "));
  const at = (name: string): string => join(directory, name);
  context.after(() => {
    for (const name of ["running", "waiter"]) {
      if (existsSync(at(name)) && alive(pidIn(at(name)))) process.kill(pidIn(at(name)), "SIGKILL");
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  writeFileSync(at("task-ledger.cmd"), shim === "installed"
    ? `@echo off\r\n"${process.execPath}" "${at("ledger.cjs")}" %*\r\n`
    : '@node "%~dp0ledger.cjs" %*\r\n');
  writeFileSync(at("ledger.cjs"), `
    const fs = require("node:fs"), path = require("node:path");
    const all = process.argv.slice(2);
    fs.writeFileSync(path.join(__dirname, "waiter"), process.pid + " " + process.ppid);
    fs.writeFileSync(path.join(__dirname, "asked"), JSON.stringify(all));
    if (process.env.FIXTURE_REFUSE) { console.error("task-ledger: refused; the command did not start"); process.exit(75); }
    const go = setInterval(() => {
      if (!fs.existsSync(path.join(__dirname, "go"))) return;
      clearInterval(go);
      fs.writeFileSync(all[all.indexOf("--started") + 1], "");
      require("./check.cjs");
    }, 10);
  `);
  writeFileSync(at("check.cjs"), check);
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !["path", "npm_execpath"].includes(key.toLowerCase()))),
    HOME: directory,
    PATH: [directory, dirname(process.execPath), withoutLedger(process.env.PATH ?? "")].join(delimiter),
  };
  const appears = (name: string): Promise<void> => until(context, () => existsSync(at(name)) && readFileSync(at(name), "utf8") !== "");
  return { at, environment, appears, go: () => writeFileSync(at("go"), "") };
}

const windowsOnly = { skip: process.platform !== "win32", timeout: readTestTimeout(undefined, "hangCeilingMs") };
const drain = (output: Readable): void => { output.resume(); };

void test("a wait in line longer than the ceiling does not end the push, and exit code 1 of the check arrives", windowsOnly, async (context) => {
  const f = ledgerFixture(context, "process.exitCode = 1;");
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const result = runWindowsGate(["turbo"], f.environment, drain, 1_000);
  await f.appears("asked");
  context.mock.timers.tick(100_000);
  f.go();
  assert.equal(await result, 1);
  assert.deepEqual((JSON.parse(readFileSync(f.at("asked"), "utf8")) as string[]).slice(0, 6), ["run", "--kind", "gate", "--label", "pre-push", "--"]);
});

void test("a check that hangs after its start ends at the ceiling with all it started", windowsOnly, async (context) => {
  const f = ledgerFixture(context, 'require("node:fs").writeFileSync(require("node:path").join(__dirname, "running"), String(process.pid)); setInterval(() => {}, 1000);', "behind cmd.exe");
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const result = runWindowsGate(["turbo"], f.environment, drain, 1_000);
  const refused = assert.rejects(result, /Turbo exceeded the pre-push hang ceiling/u);
  f.go();
  await f.appears("running");
  context.mock.timers.tick(100);
  context.mock.timers.tick(1_000);
  await refused;
  await until(context, () => !alive(pidIn(f.at("running"))));
});

void test("a killed git ends a push that waits in line, although its sh lives on", windowsOnly, async (context) => {
  // An earlier push's cmd.exe stands for git, and the process under it for the hook's sh.
  const earlier = ledgerFixture(context, "", "behind cmd.exe");
  const left = assert.rejects(runWindowsGate(["turbo"], earlier.environment, drain), /Turbo stdout stayed open after exit/u);
  await earlier.appears("waiter");
  const [sh, git] = readFileSync(earlier.at("waiter"), "utf8").split(" ").map(Number) as [number, number];

  const f = ledgerFixture(context, "");
  // The watch looks at a process with signal 0, so its looks at git can be counted.
  const signals = context.mock.method(process, "kill");
  const looks = (): number => signals.mock.calls.filter((call) => call.arguments[0] === git && call.arguments[1] === 0).length;
  let ended = false;
  const refused = assert.rejects(
    runWindowsGate(["turbo"], { ...f.environment, CAIRN_PUSH_CALLER: String(sh) }, drain).finally(() => { ended = true; }),
    /the push that asked for this check has ended/u,
  );
  await f.appears("waiter");
  await until(context, () => ended || looks() >= 2);
  assert.equal(ended, false, "a living git was taken for a dead one");
  process.kill(git);
  await refused;
  await left;
  assert.ok(alive(sh), "the stand-in sh ended too, so git's end proved nothing");
  await until(context, () => !alive(pidIn(f.at("waiter"))));
});

// Node ends its own children with it, so a `task-ledger` of its own cannot outlive a killed hook.
void test("the installed task-ledger is the hook's own child, with no cmd.exe between", windowsOnly, async (context) => {
  const f = ledgerFixture(context, "");
  const result = runWindowsGate(["turbo"], f.environment, drain);
  await f.appears("waiter");
  f.go();
  assert.equal(await result, 0);
  assert.equal(Number(readFileSync(f.at("waiter"), "utf8").split(" ")[1]), process.pid);
});

void test("a refused start arrives as 75", windowsOnly, async (context) => {
  const f = ledgerFixture(context, "");
  assert.equal(await runWindowsGate(["turbo"], { ...f.environment, FIXTURE_REFUSE: "1" }, drain, 1_000), 75);
});
