import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { isolatedLocalAppData, isolatedWindowsVariables, isolateWindowsHome } from "./test-process-guard.mts";

const guard = new URL("./test-process-guard.mts", import.meta.url).href;
const shimsSkipped = process.platform === "win32" ? "spawn finds only .exe files on Windows, so the guard installs no shims there" : false;

/** Runs a probe file under its own guard, as a test file runs under `node --test --import`. */
function runProbe(source: string) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-guard-probe-"));
  try {
    const probe = join(directory, "probe.mjs");
    writeFileSync(probe, `import { spawnSync } from "node:child_process";\n${source}\n`);
    const environment: NodeJS.ProcessEnv = { ...process.env };
    environment.CAIRN_TEST_GIT_DIRECTORY = directory;
    if (process.platform === "win32") copyFileSync(process.execPath, join(directory, "git.exe"));
    delete environment["CAIRN_TEST_PROCESS_GUARD_DIR"];
    delete environment["CAIRN_TEST_PROCESS_GUARD_LOG"];
    const result = spawnSync(process.execPath, ["--import", guard, probe], { env: environment, encoding: "utf8", windowsHide: true });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, directory };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

void test("CAI-3172: under node --test, as package scripts run it, a passing test file that starts docker fails the run", { skip: shimsSkipped }, () => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-guard-runner-"));
  try {
    const probe = join(directory, "probe.test.mjs");
    writeFileSync(probe, `import { spawnSync } from "node:child_process";\nimport test from "node:test";\ntest("swallows the failure", () => { spawnSync("docker", ["info"]); });\n`);
    const environment: NodeJS.ProcessEnv = { ...process.env };
    delete environment["CAIRN_TEST_PROCESS_GUARD_DIR"];
    delete environment["CAIRN_TEST_PROCESS_GUARD_LOG"];
    delete environment["NODE_TEST_CONTEXT"];
    const run = spawnSync(process.execPath, ["--import", guard, "--test", "--test-reporter=spec", probe], { cwd: directory, env: environment, encoding: "utf8", windowsHide: true });
    const output = `${run.stdout}\n${run.stderr}`;
    assert.equal(run.status, 1, output);
    assert.match(output, /probe\.test\.mjs started the real docker info/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
void test("CAI-3789: on Windows a test run's LOCALAPPDATA is under the guard folder, never the machine's", () => {
  assert.equal(isolatedLocalAppData("win32", "C:\\Temp\\cairn-test-guard-x"), join("C:\\Temp\\cairn-test-guard-x", "AppData", "Local"));
  assert.equal(isolatedLocalAppData("darwin", "/tmp/cairn-test-guard-x"), undefined);
  if (process.platform === "win32") assert.ok(process.env["LOCALAPPDATA"]?.startsWith(process.env["CAIRN_TEST_PROCESS_GUARD_DIR"] ?? "\0"), process.env["LOCALAPPDATA"]);
});

void test("CAI-6365: a Windows test run keeps its own LOCALAPPDATA but PowerShell's module cache stays the machine's", () => {
  const guardDirectory = "C:\\Temp\\cairn-test-guard-x";
  const isolated = join(guardDirectory, "AppData", "Local");
  const original = "D:\\Profiles\\runner\\AppData\\Local";
  const imageCache = "D:\\PSModuleAnalysisCachePath\\ModuleAnalysisCache";
  assert.deepEqual(isolatedWindowsVariables("win32", guardDirectory, { LOCALAPPDATA: original, PSModuleAnalysisCachePath: imageCache }), { LOCALAPPDATA: isolated, PSModuleAnalysisCachePath: imageCache }, "an inherited cache path is kept exactly");
  for (const unset of [undefined, ""]) {
    assert.deepEqual(isolatedWindowsVariables("win32", guardDirectory, { LOCALAPPDATA: original, PSModuleAnalysisCachePath: unset }), {
      LOCALAPPDATA: isolated,
      PSModuleAnalysisCachePath: join(original, "Microsoft", "Windows", "PowerShell", "ModuleAnalysisCache"),
    }, `cache path ${String(unset)} falls back to the per-user default`);
    for (const missing of [undefined, ""]) {
      assert.deepEqual(isolatedWindowsVariables("win32", guardDirectory, { LOCALAPPDATA: missing, PSModuleAnalysisCachePath: unset }), { LOCALAPPDATA: isolated, PSModuleAnalysisCachePath: join(isolated, "ModuleAnalysisCache") }, `no original ${String(missing)} falls back to the guard folder`);
    }
  }
  assert.equal(isolatedWindowsVariables("darwin", "/tmp/cairn-test-guard-x", { LOCALAPPDATA: "/tmp/cairn-test-runner", PSModuleAnalysisCachePath: imageCache }), undefined);
  if (process.platform === "win32") {
    const guardFolder = process.env["CAIRN_TEST_PROCESS_GUARD_DIR"];
    assert.ok(guardFolder !== undefined && guardFolder !== "", "the guard is loaded");
    const cache = process.env["PSModuleAnalysisCachePath"] ?? "";
    assert.ok(cache.endsWith("ModuleAnalysisCache") && !cache.startsWith(guardFolder), cache);
  }
});

void test("CAI-3172: a process that starts no guarded program exits as it would without the guard", () => {
  const run = runProbe(`spawnSync(process.execPath, ["--version"]); console.log(process.env.PATH);`);
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /Cairn test guard/u);
  assert.equal(run.stdout.trim().split(delimiter)[0] === run.directory, process.platform === "win32");
});

void test("CAI-6384: on Windows a test run's HOME and USERPROFILE are one folder under the guard folder and the XDG folders are unset, whether or not HOME was set", () => {
  const guardDirectory = "C:\\Temp\\cairn-test-guard-x";
  const home = join(guardDirectory, "home");
  const kept = { LOCALAPPDATA: "D:\\Profiles\\runner\\AppData\\Local", APPDATA: "D:\\Profiles\\runner\\AppData\\Roaming" };
  const inheritedSet = { HOME: "D:\\Profiles\\runner", USERPROFILE: "D:\\Profiles\\runner", XDG_STATE_HOME: "D:\\Profiles\\runner\\state", XDG_CONFIG_HOME: "D:\\Profiles\\runner\\config", XDG_DATA_HOME: "D:\\Profiles\\runner\\data", XDG_CACHE_HOME: "D:\\Profiles\\runner\\cache" };
  for (const inherited of [inheritedSet, {}]) {
    const environment: NodeJS.ProcessEnv = { ...inherited, ...kept };
    assert.deepEqual(isolateWindowsHome("win32", guardDirectory, environment), [home, join(home, "AppData", "Roaming")]);
    assert.deepEqual(environment, { HOME: home, USERPROFILE: home, ...kept }, `inherited ${JSON.stringify(inherited)}`);
  }
  const posix: NodeJS.ProcessEnv = { HOME: "/tmp/cairn-test-runner", XDG_STATE_HOME: "/tmp/cairn-test-runner/state" };
  assert.deepEqual(isolateWindowsHome("darwin", "/tmp/cairn-test-guard-x", posix), []);
  assert.deepEqual(posix, { HOME: "/tmp/cairn-test-runner", XDG_STATE_HOME: "/tmp/cairn-test-runner/state" });
  if (process.platform === "win32") {
    assert.ok(process.env["HOME"]?.startsWith(process.env["CAIRN_TEST_PROCESS_GUARD_DIR"] ?? "\0"), process.env["HOME"]);
    assert.equal(process.env["USERPROFILE"], process.env["HOME"]);
    assert.equal(process.env["XDG_STATE_HOME"], undefined);
  }
});
