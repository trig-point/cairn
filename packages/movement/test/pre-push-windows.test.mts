import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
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
    PATH: withoutLedger(process.env.PATH ?? ""),
  });
  assert.ok(existsSync(pidFile), result.stderr);
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Turbo stdout stayed open after exit/u);
});

const alive = (pidFile: string): boolean => {
  try { return process.kill(Number(readFileSync(pidFile, "utf8")), 0); } catch { return false; }
};

async function ends(context: TestContext, pidFile: string): Promise<void> {
  while (alive(pidFile)) {
    context.signal.throwIfAborted();
    await new Promise(setImmediate);
  }
}

// A `task-ledger` that waits in line until `go` exists, and a `pnpm` that is the check.
function ledgerFixture(context: TestContext, check: string) {
  const directory = mkdtempSync(join(tmpdir(), "pre-push line "));
  const at = (name: string): string => join(directory, name);
  context.after(() => {
    try {
      for (const name of ["running", "waiter", "shell"]) {
        if (existsSync(at(name)) && alive(at(name))) process.kill(Number(readFileSync(at(name), "utf8")), "SIGKILL");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  // The installed shim's shape: `node` and the entry point, both quoted.
  writeFileSync(at("task-ledger.cmd"), `@echo off\r\n"${process.execPath}" "${at("ledger.cjs")}" %*\r\n`);
  writeFileSync(at("ledger.cjs"), `
    const fs = require("node:fs"), path = require("node:path");
    const all = process.argv.slice(2);
    fs.writeFileSync(path.join(__dirname, "waiter"), String(process.pid));
    fs.writeFileSync(path.join(__dirname, "asked"), JSON.stringify(all));
    if (process.env.FIXTURE_REFUSE) { console.error("task-ledger: refused; the command did not start"); process.exit(75); }
    const [command, ...rest] = all.slice(all.indexOf("--") + 1);
    const go = setInterval(() => {
      if (!fs.existsSync(path.join(__dirname, "go"))) return;
      clearInterval(go);
      process.exitCode = require("node:child_process").spawnSync(command, rest, { stdio: "inherit", windowsHide: true }).status;
    }, 10);
  `);
  writeFileSync(at("pnpm.cmd"), '@node "%~dp0check.cjs" %*\r\n');
  writeFileSync(at("check.cjs"), check);
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !["path", "npm_execpath"].includes(key.toLowerCase()))),
    HOME: directory,
    PATH: [directory, dirname(process.execPath), withoutLedger(process.env.PATH ?? "")].join(delimiter),
  };
  // Real turns of the event loop, because the timers are the test's to step.
  const appears = async (name: string): Promise<void> => {
    while (!existsSync(at(name))) {
      context.signal.throwIfAborted();
      await new Promise(setImmediate);
    }
  };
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
  assert.deepEqual(JSON.parse(readFileSync(f.at("asked"), "utf8")).slice(0, 6), ["run", "--kind", "gate", "--label", "pre-push", "--"]);
});

void test("a check that hangs after its start ends at the ceiling with all it started", windowsOnly, async (context) => {
  const f = ledgerFixture(context, 'require("node:fs").writeFileSync(require("node:path").join(__dirname, "running"), String(process.pid)); setInterval(() => {}, 1000);');
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const result = runWindowsGate(["turbo"], f.environment, drain, 1_000);
  const refused = assert.rejects(result, /Turbo exceeded the pre-push hang ceiling/u);
  f.go();
  await f.appears("running");
  context.mock.timers.tick(100);
  context.mock.timers.tick(1_000);
  await refused;
  await ends(context, f.at("running"));
});

void test("a killed git ends a push that waits in line, although its sh lives on", windowsOnly, async (context) => {
  const f = ledgerFixture(context, "");
  // Stands for git, with a child that stands for the hook's sh and outlives it.
  const git = spawn(process.execPath, ["-e", `
    const sh = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });
    require("node:fs").writeFileSync(process.argv[1], String(sh.pid));
    setInterval(() => {}, 1000);
  `, f.at("shell")], { stdio: "ignore", windowsHide: true });
  context.after(() => { git.kill(); });
  await f.appears("shell");
  while (readFileSync(f.at("shell"), "utf8") === "") await new Promise(setImmediate);
  const result = runWindowsGate(["turbo"], { ...f.environment, CAIRN_PUSH_CALLER: readFileSync(f.at("shell"), "utf8") }, drain);
  const refused = assert.rejects(result, /the push that asked for this check has ended/u);
  await f.appears("asked");
  git.kill();
  await refused;
  assert.ok(alive(f.at("shell")), "the stand-in sh ended too, so git's end proved nothing");
  await ends(context, f.at("waiter"));
});

void test("a killed hook takes its place in line with it", windowsOnly, async (context) => {
  const f = ledgerFixture(context, "");
  const gate = pathToFileURL(fileURLToPath(new URL("../src/windows-gate.mts", import.meta.url))).href;
  const hook = spawn(process.execPath, ["--input-type=module", "-e",
    `import { runWindowsGate } from ${JSON.stringify(gate)}; await runWindowsGate(["turbo"], process.env, (output) => output.resume());`,
  ], { env: f.environment, stdio: "ignore", windowsHide: true });
  context.after(() => { hook.kill(); });
  await f.appears("asked");
  hook.kill();
  await ends(context, f.at("waiter"));
});

void test("a refused start arrives as 75", windowsOnly, async (context) => {
  const f = ledgerFixture(context, "");
  assert.equal(await runWindowsGate(["turbo"], { ...f.environment, FIXTURE_REFUSE: "1" }, drain, 1_000), 75);
});
