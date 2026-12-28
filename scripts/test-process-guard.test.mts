import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import test, { afterEach, beforeEach, describe } from "node:test";
import { HOME_VARIABLES } from "../test-support/home-variables.mts";
import { createRunDirectory } from "../test-support/test-run-temp.mts";
import { appendStart, caseTracker, countingSpawn, countingSync, describeStart, isolatedLocalAppData, isolatedWindowsVariables, isolateHome, isPowerShell, judgeStarts, readStartAllowances, sharedToolFolders, staleStartAllowances, startsKey } from "./test-process-guard.mts";

const guard = new URL("./test-process-guard.mts", import.meta.url).href;
const shimsSkipped = process.platform === "win32" ? "spawn finds only .exe files on Windows, so the guard installs no shims there" : false;

/** A test file whose one case starts the program once for each argument list. */
function launching(program: string, ...argumentLists: string[][]): string {
  return `import { spawnSync } from "node:child_process";\nimport test from "node:test";\ntest("launches", () => { for (const list of ${JSON.stringify(argumentLists)}) spawnSync(${JSON.stringify(program)}, list, { windowsHide: true }); });\n`;
}

/** Runs one test file under "node --test" with the guard, as a package script does. */
function runTestFile(source: string) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-guard-runner-"));
  try {
    const probe = join(directory, "probe.test.mjs");
    writeFileSync(probe, source);
    const environment: NodeJS.ProcessEnv = { ...process.env };
    delete environment["CAIRN_TEST_PROCESS_GUARD_DIR"];
    delete environment["CAIRN_TEST_PROCESS_GUARD_LOG"];
    delete environment["NODE_TEST_CONTEXT"];
    Object.assign(environment, { TEMP: directory, TMP: directory, TMPDIR: directory });
    const run = spawnSync(process.execPath, ["--import", guard, "--test", "--test-reporter=spec", probe], { cwd: directory, env: environment, encoding: "utf8", windowsHide: true });
    return { status: run.status, output: `${run.stdout}\n${run.stderr}` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

void test("the next run removes only stale guard directories", () => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-guard-sweep-"));
  const fresh = "cairn-test-guard-Fresh1";
  const lookalike = "cairn-test-guard-Wrong12";
  const stale = "cairn-test-guard-Stale1";
  const link = "cairn-test-guard-Link01";
  const file = "cairn-test-guard-File01";
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  try {
    const old = new Date(0);
    const target = join(directory, lookalike);
    const sentinel = join(target, "keep");
    mkdirSync(target);
    writeFileSync(sentinel, "keep");
    mkdirSync(join(directory, fresh));
    mkdirSync(join(directory, stale));
    writeFileSync(join(directory, file), "");
    symlinkSync(target, join(directory, link), "junction");
    symlinkSync(target, join(directory, stale, "nested-link"), "junction");
    for (const path of [target, join(directory, stale), join(directory, file)]) utimesSync(path, old, old);
    Object.assign(process.env, { TEMP: directory, TMP: directory, TMPDIR: directory });
    const runDirectory = createRunDirectory();
    assert.deepEqual(readdirSync(directory).sort(), [fresh, lookalike, link, file, basename(runDirectory)].sort());
    assert.equal(readFileSync(sentinel, "utf8"), "keep");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Runs a probe file under its own guard, as a test file runs under `node --test --import`. */
function runProbe(source: string, inherited: NodeJS.ProcessEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-guard-probe-"));
  try {
    const probe = join(directory, "probe.mjs");
    writeFileSync(probe, `import { spawnSync } from "node:child_process";\n${source}\n`);
    const environment: NodeJS.ProcessEnv = { ...process.env, ...inherited };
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
  const run = runTestFile(launching("docker", ["info"]));
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /probe\.test\.mjs started the real docker info/u);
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

void test("CAI-6384, CAI-7616: a test run's home is a folder under the guard folder and no other variable leads to the person's, whether or not they were set", () => {
  const person = "/tmp/cairn-test-runner", kept = { LOCALAPPDATA: `${person}/AppData/Local`, APPDATA: `${person}/AppData/Roaming` };
  const inheritedSet = { HOME: person, USERPROFILE: person, XDG_STATE_HOME: `${person}/state`, XDG_CONFIG_HOME: `${person}/config`, XDG_DATA_HOME: `${person}/data`,
    XDG_CACHE_HOME: `${person}/cache`, GH_CONFIG_DIR: `${person}/gh`, CLAUDE_CONFIG_DIR: `${person}/claude`, CODEX_HOME: `${person}/codex` };
  const guardDirectory = "/tmp/cairn-test-guard-x", home = join(guardDirectory, "home");
  for (const [platform, folders, expected] of [
    ["win32", [home, join(home, "AppData", "Roaming")], { HOME: home, USERPROFILE: home, ...kept }],
    ["darwin", [home], { HOME: home }], ["linux", [home], { HOME: home }],
  ] as const) for (const inherited of [inheritedSet, {}]) {
    const environment: NodeJS.ProcessEnv = { ...inherited, ...kept };
    assert.deepEqual(isolateHome(platform, guardDirectory, environment), folders, platform);
    assert.deepEqual(environment, expected, `${platform}, inherited ${JSON.stringify(inherited)}`);
  }
  assert.equal(process.env["HOME"], join(process.env["CAIRN_TEST_PROCESS_GUARD_DIR"]!, "home"), "this test run's own home");
});

void test("CAI-7616: a test that deletes under XDG_CONFIG_HOME can't reach the folder the run inherited, and the tools' shared folders stay named", () => {
  const person = mkdtempSync(join(tmpdir(), "cairn-guard-person-"));
  try {
    // Every name leads into this made-up home, so the case is harmless without the guard too.
    const inherited = Object.fromEntries(HOME_VARIABLES.map(name => [name, name === "HOME" || name === "USERPROFILE" ? person : join(person, name.toLowerCase())]));
    const signIns = [join(person, "xdg_config_home", "gh", "hosts.yml"), join(person, ".config", "gh", "hosts.yml")];
    for (const file of signIns) { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, "made up"); }
    const shared = ["PLAYWRIGHT_BROWSERS_PATH", "COREPACK_HOME", "pnpm_config_store_dir"];
    const run = runProbe(`import { rmSync } from "node:fs"; import { homedir } from "node:os"; import { join } from "node:path";
      rmSync(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gh"), { recursive: true, force: true });
      console.log(JSON.stringify({ guarded: homedir().startsWith(process.env.CAIRN_TEST_PROCESS_GUARD_DIR), shared: ${JSON.stringify(shared)}.map(name => process.env[name]) }));`,
      { ...inherited, ...Object.fromEntries([...shared, "PNPM_HOME"].map(name => [name, undefined])) });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(signIns.map(file => existsSync(file)), [true, true], "both inherited sign-in files are still there");
    const seen = JSON.parse(run.stdout) as { guarded: boolean; shared: string[] };
    assert.equal(seen.guarded, true);
    if (process.platform !== "win32") assert.deepEqual(seen.shared, Object.values(sharedToolFolders(process.platform, person, inherited)));
  } finally { rmSync(person, { recursive: true, force: true }); }
});

void test("CAI-7616: the shared folders are the ones each tool uses by default", () => {
  const names = (platform: NodeJS.Platform, environment: NodeJS.ProcessEnv = {}) => Object.values(sharedToolFolders(platform, "/person", environment));
  assert.deepEqual(names("darwin"), ["/person/Library/Caches/ms-playwright", "/person/.cache/node/corepack", "/person/Library/pnpm/store"].map(path => join(path)));
  assert.deepEqual(names("linux"), ["/person/.cache/ms-playwright", "/person/.cache/node/corepack", "/person/.local/share/pnpm/store"].map(path => join(path)));
  assert.deepEqual(names("linux", { XDG_CACHE_HOME: "/cache", XDG_DATA_HOME: "/data" }), ["/cache/ms-playwright", "/cache/node/corepack", "/data/pnpm/store"].map(path => join(path)));
  assert.equal(names("linux", { XDG_DATA_HOME: "/data", PNPM_HOME: "/pnpm" })[2], join("/pnpm/store"));
  assert.deepEqual(sharedToolFolders("win32", "/person", {}), {});
});

void test("a guard failure that cannot be signed exits with a status no caller excuses", () => {
  const run = runProbe(`process.env.CAIRN_TEST_GUARD_FAILURE_DIR = process.env.CAIRN_TEST_PROCESS_GUARD_DIR + "/absent"; (await import(${JSON.stringify(guard)})).failRun(); process.exitCode = 1;`);
  assert.equal(run.status, 98, run.stderr);
});

const file = "packages/x/test/y.test.mts";
const starts = (count: number) => () => "C:\\Windows\\powershell.exe\n".repeat(count);
const allows = (count: number) => () => JSON.stringify({ [file]: { count, reason: "restarts a crashed session" } });
const noAllowances = () => { throw Object.assign(new Error("absent"), { code: "ENOENT" }); };

void test("CAI-6454: a file over its allowance fails with its name, count and limit", () => {
  const over = judgeStarts(file, starts(2), noAllowances, false).failure ?? "";
  assert.match(over, /^packages\/x\/test\/y\.test\.mts started powershell\.exe 2 times; its allowance is 1\. .*withIsolatedPowerShell/u);
  assert.match(judgeStarts(file, starts(4), allows(3), true).failure ?? "", /4 times; its allowance is 3\./u);
  // The failure names who made each start, from the caller's own frames and nothing of Node or the guard.
  const root = join(tmpdir(), "repository");
  const stack = ["Error", `    at record (${join(root, "scripts", "test-process-guard.mts")}:9:1)`, "    at process.processTicksAndRejections (node:internal/process/task_queues:1:1)",
    `    at startScriptHost (${pathToFileURL(join(root, "packages", "host.js")).href}:3:7)`, `    at ${join(root, "packages", "x.test.mts")}:12:5`].join("\n");
  const line = describeStart("powershell.exe", stack, root, 4.25, "suite > a\tcase");
  assert.equal(line, "powershell.exe\t4.3s\tsuite > a case\tstartScriptHost (packages/host.js:3:7) < packages/x.test.mts:12:5");
  const named = judgeStarts(file, () => `${line}\n${describeStart("powershell.exe", "Error", root, 9, "outside a case")}\n`, noAllowances, false).failure ?? "";
  assert.ok(named.endsWith("\n  1. 4.3s [suite > a case] startScriptHost (packages/host.js:3:7) < packages/x.test.mts:12:5\n  2. 9.0s [outside a case] no caller recorded"), named);
  // A frame outside the checkout can hold the account's name, so only its file name is kept.
  const outside = ["Error", "    at helper (/elsewhere/some one/dep.js:1:2)", "    at async C:\\elsewhere\\A B (work)\\x\\y.js:3:4",
    "    at file:///elsewhere/someone/z.mjs:5:6"].join("\n");
  assert.equal(describeStart("powershell.exe", outside, root, 0, "c").split("\t")[3], "helper (dep.js:1:2) < async y.js:3:4 < z.mjs:5:6");
});

void describe("CAI-6920: a recorded start", () => {
  const running = caseTracker(beforeEach, afterEach);
  void test("names the case that asked for it and the caller", context => {
    const directory = mkdtempSync(join(tmpdir(), "cairn-guard-record-"));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
    const log = join(directory, "starts.log");
    appendStart(log, "powershell.exe", process.cwd(), 1, running());
    const [, , testCase, callers] = readFileSync(log, "utf8").trimEnd().split("\t");
    assert.equal(testCase, "CAI-6920: a recorded start > names the case that asked for it and the caller");
    assert.match(callers ?? "", /scripts\/test-process-guard\.test\.mts:\d+/u);
  });
});

void test("CAI-6920: a start outside a case says so, and one after a case names it", () => {
  const before: ((context: { name: string; fullName?: string }) => void)[] = [];
  const after: (() => void)[] = [];
  const running = caseTracker(hook => { before.push(hook); }, hook => { after.push(hook); });
  assert.equal(running(), "outside a case");
  before[0]!({ name: "child", fullName: "parent" });
  before[0]!({ name: "child" });
  assert.equal(running(), "child");
  after[0]!();
  assert.equal(running(), "parent");
  after[0]!();
  assert.equal(running(), "after parent");
});

void test("CAI-6920: a synchronous start is stamped before its program runs", () => {
  let clock = 2;
  const stamps: (number | undefined)[] = [];
  countingSync(() => { clock = 30; return "output"; }, (_program, at) => { stamps.push(at); }, false, () => clock)("powershell.exe");
  assert.deepEqual(stamps, [2]);
});

void test("CAI-6454: a file at its allowance passes", () => {
  assert.deepEqual(judgeStarts(file, starts(0), noAllowances, false), {});
  assert.deepEqual(judgeStarts(file, starts(1), noAllowances, false), {});
  assert.deepEqual(judgeStarts(file, starts(3), allows(3), false), {});
});

void test("CAI-6454: an entry above the real count passes with one line asking to lower it, unless cases were filtered out", () => {
  const below = judgeStarts(file, starts(2), allows(3), false);
  assert.equal(below.failure, undefined);
  assert.match(below.notice ?? "", /2 times; lower its entry of 3 in/u);
  assert.deepEqual(judgeStarts(file, starts(2), allows(3), true), {});
  for (const count of [0, 1]) assert.match(judgeStarts(file, starts(count), allows(3), false).notice ?? "", new RegExp(`${count} times; remove its entry from`, "u"));
});

void test("CAI-6454: in a suite no Windows CI job runs, only a file with an entry is judged", () => {
  const listed = (path: string) => () => JSON.stringify({ [path]: { count: 2, reason: "measured by the one job that runs it" } });
  for (const path of ["scripts/a.test.mts", "apps/web/test/a.test.mts", "packages/journeys/test/a.test.mts"]) {
    assert.deepEqual(judgeStarts(path, starts(9), noAllowances, false), {}, path);
    assert.match(judgeStarts(path, starts(3), listed(path), false).failure ?? "", /3 times; its allowance is 2\./u);
  }
  for (const path of ["packages/journeys-kit/test/a.test.mts", "packages/x/scripts/a.test.mts", "apps/other/a.test.mts"]) {
    assert.match(judgeStarts(path, starts(2), noAllowances, false).failure ?? "", /its allowance is 1\./u, path);
  }
});

void test("CAI-6454: a test file reached through a junction or symlink has the same allowance key", () => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-guard-link-"));
  try {
    const root = join(directory, "repository");
    mkdirSync(join(root, "packages"), { recursive: true });
    writeFileSync(join(root, "packages", "y.test.mjs"), "");
    const link = join(directory, "link");
    symlinkSync(root, link, "junction");
    assert.equal(startsKey(root, join(link, "packages", "y.test.mjs")), "packages/y.test.mjs");
    assert.equal(startsKey(link, join(root, "packages", "y.test.mjs")), "packages/y.test.mjs");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("CAI-6454: an entry for a file that no longer exists fails", () => {
  const entry = { [file]: { count: 2, reason: "restarts a crashed session" } };
  assert.deepEqual(staleStartAllowances(entry, () => false), [`scripts/powershell-start-allowances.json: ${file} no longer exists; remove its entry`]);
  assert.deepEqual(staleStartAllowances(entry, () => true), []);
  const listed = readStartAllowances(() => readFileSync(new URL("./powershell-start-allowances.json", import.meta.url), "utf8"));
  assert.deepEqual(staleStartAllowances(listed, (name) => existsSync(new URL(`../${name}`, import.meta.url))), []);
});

void test("CAI-6454: a count or allowance that cannot be read fails instead of passing as zero", () => {
  const denied = () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); };
  for (const [log, allowances] of [[noAllowances, noAllowances], [denied, noAllowances], [starts(0), denied], [starts(0), () => "{"], [starts(0), allows(1)]] as const) {
    assert.match(judgeStarts(file, log, allowances, false).failure ?? "", /could not be checked/u);
  }
});

void test("CAI-6454: a counted asynchronous launch gets the caller's options and returns and throws as before", () => {
  const recorded: string[] = [];
  const record = (program: string) => { recorded.push(program); };
  const options = { file: "powershell.exe", windowsHide: true };
  const answer = {};
  const spawned = countingSpawn(function (this: { pid?: number }, received: unknown) { assert.equal(received, options); this.pid = 7; return answer; }, record);
  assert.equal(spawned.call({}, options), answer);
  assert.equal(countingSpawn(() => answer, record).call({}, options), answer);
  const refusal = new Error("refused");
  assert.throws(() => countingSpawn(() => { throw refusal; }, record).call({}, options), (error) => error === refusal);
  assert.deepEqual(recorded, ["powershell.exe"]);
});

void test("CAI-6454: a counted synchronous launch gets the caller's arguments and returns and throws as before", () => {
  const recorded: string[] = [];
  const record = (program: string) => { recorded.push(program); };
  const argumentList = ["-NoProfile"];
  const options = { windowsHide: true };
  const answer = { pid: 7 };
  const run = countingSync((...received) => { assert.deepEqual(received, ["powershell.exe", argumentList, options]); assert.equal(received[2], options); return answer; }, record);
  assert.equal(run("powershell.exe", argumentList, options), answer);
  for (const pid of [7, 0]) {
    const failure = Object.assign(new Error("failed"), { pid });
    assert.throws(() => countingSync(() => { throw failure; }, record)(`started-${pid}`), (error) => error === failure);
  }
  countingSync(() => ({ pid: 0 }), record)("never-started");
  countingSync(() => "output", record)("returned-output");
  countingSync(() => answer, record)("echo", [], { shell: "powershell.exe" });
  countingSync(() => "output", record, true)("powershell.exe -v", options);
  assert.deepEqual(recorded, ["powershell.exe", "started-7", "returned-output", "powershell.exe", "cmd.exe"]);
});

// Node's error shapes: execFileSync and execSync throw this, and spawnSync returns it as its error.
const failedStart = (code: string) => Object.assign(new Error(code), { code, pid: 7 });

void test("CAI-6567: a synchronous start that ran out of its time limit is not counted, so only its retry is", () => {
  const recorded: string[] = [];
  const record = (program: string) => { recorded.push(program); };
  const failure = failedStart("ETIMEDOUT");
  assert.throws(() => countingSync(() => { throw failure; }, record)("timed-out"), (error) => error === failure);
  const answer = { pid: 7, error: failure };
  assert.equal(countingSync(() => answer, record)("timed-out"), answer);
  countingSync(() => "output", record)("retry");
  assert.deepEqual(recorded, ["retry"]);
});

void test("CAI-6567: a start that fails for any other reason is still counted, and so is its retry", () => {
  const recorded: string[] = [];
  const record = (program: string) => { recorded.push(program); };
  const failure = failedStart("ENOBUFS");
  assert.throws(() => countingSync(() => { throw failure; }, record)("threw"), (error) => error === failure);
  countingSync(() => ({ pid: 7, error: failure }), record)("answered");
  countingSync(() => "output", record)("retry");
  assert.deepEqual(recorded, ["threw", "answered", "retry"]);
});

void test("CAI-6454: only powershell.exe counts, by its file name", () => {
  for (const program of ["powershell", "PowerShell.exe", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]) assert.equal(isPowerShell(program), true, program);
  for (const program of ["pwsh.exe", "cmd.exe", "powershell.exe.bak", "C:\\powershell\\node.exe"]) assert.equal(isPowerShell(program), false, program);
});

void test("CAI-6454: on Windows, under the real runner, a file that starts two cold powershell.exe processes fails", { skip: process.platform !== "win32" && "starts are counted only on Windows" }, () => {
  const run = runTestFile(launching("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "1"], ["-NoProfile", "-NonInteractive", "-Command", "2"]));
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /probe\.test\.mjs started powershell\.exe 2 times; its allowance is 1\./u);
});

void test("CAI-6454: off Windows no starts are counted", { skip: process.platform === "win32" && "Windows counts starts" }, () => {
  assert.equal(process.env["CAIRN_TEST_PROCESS_GUARD_STARTS"], undefined);
});
