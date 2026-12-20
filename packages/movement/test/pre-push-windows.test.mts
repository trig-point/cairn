import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";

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
        PATH: [directory, dirname(process.execPath), inheritedPath].join(delimiter),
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
    ...process.env, npm_execpath: fixture, TURBO_CACHE_DIR: directory,
  });
  assert.ok(existsSync(pidFile), result.stderr);
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Turbo stdout stayed open after exit/u);
});
