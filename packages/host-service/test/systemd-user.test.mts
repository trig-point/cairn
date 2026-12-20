import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { antigravityCheckCommand } from "../src/systemd-service-evidence.ts";
import { systemdCommandWords } from "../src/recorded-arguments.ts";
import { runToolProcess } from "../src/windows-powershell.ts";
import {
  createSystemdUserServiceManager,
  readSystemdUserLinger,
  type AgentCliLookup,
  type ServiceSpec,
  type SystemdUserServiceOptions,
  type ToolRun,
} from "../src/index.ts";

// Every answer below was captured on the Windows host's WSL Ubuntu (systemd 259) by
// smoke/systemd-user.mts or its companion capture script; each file's capturedFrom names the run.
type Capture = Readonly<{ capturedFrom: string; call: readonly string[]; exitCode: number; stdout: string; stderr: string }>;

function capture(name: string): Capture {
  return JSON.parse(readFileSync(new URL(`./fixtures/systemd-user/${name}.json`, import.meta.url), "utf8")) as Capture;
}

const UNIT = "cairn-lane-smoke-cai-2058";
const USER = "cairn-agent";
const capturedFragment = /^FragmentPath=(.+)$/mu.exec(capture("show-service-running").stdout)?.[1] ?? "";
const CAPTURED_UNIT_DIRECTORY = dirname(capturedFragment);

void test("the service log rotates before appending and drops the oldest archive", { skip: process.platform === "win32" }, async (context) => {
  const { unitDirectory: directory, manager, cleanup } = await harness();
  context.after(cleanup);
  const name = "sidecar.log";
  const path = join(directory, name);
  const capacity = 10 * 1024 * 1024;
  const filenames = [name, `${name}.1`, `${name}.2`, `${name}.3`];
  for (const [index, filename] of filenames.entries()) {
    const file = join(directory, filename);
    await writeFile(file, String(index));
    await truncate(file, capacity);
  }
  const rendered = await manager.render(spec({ program: process.execPath, logPath: path,
    arguments: ["-e", "process.stderr.write('new output'); process.exitCode = 7"] }));
  assert.equal(rendered.status, "rendered", JSON.stringify(rendered));
  const words = systemdCommandWords(rendered.definitions);
  assert.ok(words?.[0]);
  const result = await runToolProcess(words[0], words.slice(1));
  assert.equal(result.exitCode, 7, result.stderr);
  assert.equal((await stat(path)).size, Buffer.byteLength("new output"));
  assert.equal(await readFile(path, "utf8"), "new output");
  assert.deepEqual(readdirSync(directory).sort(), filenames);
  for (const [index, filename] of filenames.slice(1).entries()) {
    const file = join(directory, filename);
    assert.equal((await stat(file)).size, capacity);
    assert.equal((await readFile(file))[0], Buffer.from(String(index))[0]);
  }
  assert.ok((await Promise.all(filenames.map((filename) => stat(join(directory, filename)))))
    .reduce((bytes, file) => bytes + file.size, 0) <= 4 * capacity);
});

void test("a systemd service log runner preserves its child's SIGTERM exit", { skip: process.platform === "win32" }, async (context) => {
  const { unitDirectory: directory, manager, cleanup } = await harness();
  context.after(cleanup);
  const rendered = await manager.render(spec({
    program: process.execPath,
    logPath: join(directory, "sidecar.log"),
    arguments: ["-e", "process.kill(process.pid, 'SIGTERM')"],
  }));
  assert.equal(rendered.status, "rendered", JSON.stringify(rendered));
  const words = systemdCommandWords(rendered.definitions);
  assert.ok(words?.[0]);
  assert.deepEqual(await runExecStart(words), { code: null, signal: "SIGTERM" });
});

type UnitStatus = "running" | "stopped" | "failed";
type Answer = (call: readonly string[]) => Capture | undefined;

type FakeSystemd = {
  calls: string[][];
  loaded: Map<string, UnitStatus>;
  enabled: Map<string, string>;
  linger: Capture;
  verify: Capture;
  answer?: Answer | undefined;
  runTool: (executable: string, argumentList: readonly string[]) => Promise<ToolRun>;
};

// Replays captured answers against an in-memory unit table, with the captured unit directory
// rewritten to the test's own temporary one.
function fakeSystemd(unitDirectory: string): FakeSystemd {
  const enabled = new Map<string, string>();
  // The manager joins unit paths with the host's separator, so the captured "/name" suffix follows it.
  const rewrite = (text: string): string => text.replaceAll(`${CAPTURED_UNIT_DIRECTORY}/`, `${unitDirectory}${sep}`).replaceAll(CAPTURED_UNIT_DIRECTORY, unitDirectory);
  const replay = (answer: Capture): ToolRun => ({
    exitCode: answer.exitCode,
    stdout: rewrite(answer.stdout),
    stderr: rewrite(answer.stderr),
  });
  const isOneshot = (unit: string): boolean => {
    const path = join(unitDirectory, unit);
    return existsSync(path) && readFileSync(path, "utf8").includes("Type=oneshot");
  };
  const showAnswer = (unit: string): Capture => {
    const status = state.loaded.get(unit);
    if (unit.endsWith(".timer")) {
      return capture(status === undefined ? "show-timer-absent" : status === "running" ? "show-timer-running" : "show-timer-stopped");
    }
    if (status === undefined) return capture("show-service-absent");
    if (status === "failed") return capture("show-service-failed");
    if (status === "stopped") return capture("show-service-stopped");
    return capture(isOneshot(unit) ? "show-oneshot-started" : "show-service-running");
  };
  const state: FakeSystemd = {
    calls: [],
    loaded: new Map(),
    enabled,
    linger: capture("linger-yes"),
    verify: capture("verify-accepted"),
    runTool(executable, argumentList) {
      return Promise.resolve(answerCall(executable, argumentList));
    },
  };
  function answerCall(executable: string, argumentList: readonly string[]): ToolRun {
    const call = [executable, ...argumentList];
    state.calls.push(call);
    const override = state.answer?.(call);
    if (override !== undefined) return replay(override);
    if (executable === "loginctl") return replay(state.linger);
    if (executable === "systemd-analyze") return replay(state.verify);
    if (executable === "busctl") {
      assert.equal(argumentList.at(-1), "UnitPath");
      return { exitCode: 0, stdout: JSON.stringify({ type: "as", data: [unitDirectory] }), stderr: "" };
    }
    return answerSystemctl(argumentList);
  }
  function reloadUnits(): void {
    const present = new Set(existsSync(unitDirectory) ? readdirSync(unitDirectory) : []);
    for (const unit of present) if (!state.loaded.has(unit)) state.loaded.set(unit, "stopped");
    for (const unit of [...state.loaded.keys()]) {
      if (!present.has(unit) && state.loaded.get(unit) !== "running") state.loaded.delete(unit);
    }
  }
  function answerSystemctl(argumentList: readonly string[]): ToolRun {
    assert.equal(argumentList[0], "--user", "every systemctl call goes to the user manager");
    const verb = argumentList[1];
    const units = argumentList.includes("--") ? argumentList.slice(argumentList.indexOf("--") + 1) : [];
    switch (verb) {
      case "daemon-reload":
        reloadUnits();
        return replay(capture("daemon-reload"));
      case "enable":
        return enableUnits(units, argumentList);
      case "start":
        for (const unit of units) startUnit(unit);
        return { exitCode: 0, stdout: "", stderr: "" };
      case "disable":
        for (const unit of units) {
          enabled.delete(unit);
          state.loaded.set(unit, "stopped");
        }
        return replay(capture(units.some((unit) => unit.endsWith(".timer")) ? "disable-timer-and-service" : "disable-service"));
      case "reset-failed":
        for (const unit of units) state.loaded.set(unit, "stopped");
        return replay(capture("reset-failed"));
      case "show":
        return replay(readState(units[0] ?? "", argumentList));
      default:
        throw new Error(`unexpected systemctl call ${argumentList.join(" ")}`);
    }
  }
  function enableUnits(units: readonly string[], argumentList: readonly string[]): ToolRun {
    const enablement = argumentList.includes("--runtime") ? "enabled-runtime" : "enabled";
    for (const unit of units) {
      enabled.set(unit, enablement);
      if (argumentList.includes("--now")) startUnit(unit);
    }
    return replay(capture(units.some((unit) => unit.endsWith(".timer")) ? "enable-timer" : "enable-service"));
  }
  function readState(unit: string, argumentList: readonly string[]): Capture {
    const shown = showAnswer(unit);
    const enablement = enabled.get(unit) ?? "disabled";
    const answer = state.loaded.has(unit) ? withProperty(shown, "UnitFileState", enablement) : shown;
    return argumentList.some((argument) => argument.includes("DropInPaths")) ? withSources(answer, unit) : answer;
  }
  function startUnit(unit: string): void {
    state.loaded.set(unit, "running");
    if (unit.endsWith(".timer")) state.loaded.set(unit.replace(/\.timer$/u, ".service"), "running");
  }
  return state;
}

function withSources(answer: Capture, unit: string): Capture {
  return { ...answer, stdout: answer.stdout + `Names=${unit}\nDropInPaths=\nNeedDaemonReload=no\nInvocationID=\nInactiveExitTimestampMonotonic=0\nExecMainStartTimestampMonotonic=0\n` };
}

/** One captured answer with a single property line changed; the tests that use it say so. */
function withProperty(answer: Capture, property: string, value: string): Capture {
  const pattern = new RegExp(`^${property}=.*$`, "mu");
  assert.match(answer.stdout, pattern, `${property} is in the captured answer`);
  return { ...answer, stdout: answer.stdout.replace(pattern, `${property}=${value}`) };
}

const installed: ReadonlyMap<string, string> = new Map([
  ["codex", "/opt/codex-install/bin"],
  ["claude", "/opt/claude-install/bin"],
]);

function resolveInstalled(command: string): Promise<AgentCliLookup> {
  const directory = installed.get(command);
  return Promise.resolve(directory === undefined
    ? { found: false, command, detail: "lookup did not resolve it to a file (got \"\")" }
    : { found: true, command, directory });
}

function spec(overrides: Partial<ServiceSpec> = {}): ServiceSpec {
  return {
    target: { kind: "systemd-user", unitName: UNIT },
    program: "/opt/node-install/bin/node",
    arguments: ["/opt/cairn/packages/connector/dist/bin.js"],
    workingDirectory: "/opt/cairn",
    environment: { XDG_STATE_HOME: "/opt/state" },
    agentCommands: ["codex", "claude"],
    run: { kind: "always" },
    logPath: "/opt/state/connector.log",
    ...overrides,
  };
}

type RecoveryTiming = Pick<SystemdUserServiceOptions, "deadline" | "pauseBetweenChecks">;

async function harness(timing?: RecoveryTiming) {
  const unitDirectory = await mkdtemp(join(await realpath(tmpdir()), "cairn-systemd-test-"));
  const systemd = fakeSystemd(unitDirectory);
  const manager = createSystemdUserServiceManager({
    platform: "linux",
    userName: USER,
    unitDirectory,
    resolveAgentCli: resolveInstalled,
    runTool: systemd.runTool,
    pauseBetweenChecks: () => Promise.resolve(),
    ...timing,
  });
  const servicePath = join(unitDirectory, `${UNIT}.service`);
  const timerPath = join(unitDirectory, `${UNIT}.timer`);
  const cleanup = () => rm(unitDirectory, { recursive: true, force: true });
  return { unitDirectory, systemd, manager, servicePath, timerPath, cleanup };
}

const systemctlCalls = (systemd: FakeSystemd): string[][] => systemd.calls.filter((call) => call[0] === "systemctl");
const hasCall = (systemd: FakeSystemd, ...words: string[]): boolean =>
  systemd.calls.some((call) => words.every((word) => call.includes(word)));

void test("systemd refuses an Antigravity executable changed during readiness readback", { skip: process.platform === "win32" }, async context => {
  const { manager, systemd, unitDirectory, servicePath, cleanup } = await harness();
  context.after(cleanup);
  const paths = { binary: join(unitDirectory, "agy"), launcher: join(unitDirectory, "agy-launcher") };
  const replacement = join(unitDirectory, "replacement");
  for (const path of [...Object.values(paths), replacement]) await writeFile(path, "", { mode: 0o700 });
  await writeFile(servicePath, 'Environment="CAIRN_AGY_PATH=fixture"\n', { mode: 0o600 });
  const check = antigravityCheckCommand(unitDirectory, paths);
  let replaceLauncher = false;
  systemd.answer = call => {
    const bus = (type: string, data: unknown[]) => ({ ...capture("daemon-reload"), stdout: JSON.stringify({ type, data }) });
    if (call.includes("UnitPath")) return bus("as", [unitDirectory]);
    if (call.includes("GetUnit")) return bus("o", ["/org/freedesktop/systemd1/unit/fixture"]);
    if (call.includes("ExecStartPre")) {
      if (replaceLauncher) renameSync(replacement, paths.launcher);
      return bus("a(sasbttttuii)", [[check[0], check, false, 0, 1, 0, 3, 2100, 1, 0]]);
    }
    const unit = call.at(-1);
    const timer = unit?.endsWith(".timer") === true;
    const reply = capture(timer ? "show-timer-absent" : "show-service-running");
    return { ...reply, stdout: reply.stdout + `Names=${unit}\nDropInPaths=\nNeedDaemonReload=no\n`
      + (timer ? "" : `InvocationID=${"1".repeat(32)}\nInactiveExitTimestampMonotonic=2\nExecMainStartTimestampMonotonic=4\n`) };
  };
  const options = { antigravity: { paths, path: unitDirectory } };
  const before = await manager.inspect(spec().target, options);
  assert.ok(before.status === "present" && before.antigravityReady, JSON.stringify(before));
  replaceLauncher = true;
  const after = await manager.inspect(spec().target, options);
  assert.equal(after.status, "unreadable", JSON.stringify(after));
  assert.match(after.message, /Antigravity paths changed/u);
});

void test("systemd binary-only Antigravity check verifies agy and unsets CAIRN_AGY_LAUNCHER_PATH", () => {
  const binary = "/opt/linux-antigravity/bin/agy";
  const check = antigravityCheckCommand("/usr/bin:/opt/linux-antigravity/bin", { binary });
  assert.equal(check.length, 6);
  assert.equal(check[4], "/usr/bin:/opt/linux-antigravity/bin");
  assert.equal(check[5], binary);
  assert.match(check[2]!, /CAIRN_AGY_PATH/u);
  assert.match(check[2]!, /-z "\$\{CAIRN_AGY_LAUNCHER_PATH-\}"/u);
  assert.doesNotMatch(check[2]!, /command -v agy-launcher/u);
});

void test("a registered unit restarts on failure", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);

  const result = await manager.register(spec());

  assert.equal(result.outcome, "registered", JSON.stringify(result));
  const unit = await readFile(servicePath, "utf8");
  assert.match(unit, /^UnsetEnvironment=CAIRN_AGY_PATH CAIRN_AGY_LAUNCHER_PATH$/mu);
  assert.match(unit, /^Restart=always$/mu);
  assert.match(unit, /^RestartSec=10$/mu);
  assert.match(unit, /^\[Install\]\nWantedBy=default\.target$/mu, "enabled units start with the user manager at boot");
  assert.ok(hasCall(systemd, "enable", "--now", `${UNIT}.service`));
  assert.equal(systemd.loaded.get(`${UNIT}.service`), "running");
  const active = await manager.inspect(spec().target, { processIds: true });
  assert.equal(active.status === "present" && active.pid, 3063764);
});

void test("a registration that systemd reads back without Restart=always is a failure and leaves nothing behind", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  // The captured running answer with Restart changed from always to no.
  systemd.answer = (call) => call.includes("--property=LoadState,ActiveState,SubState,FragmentPath,UnitFileState,MainPID,Restart,RestartUSec,StartLimitIntervalUSec")
    ? withProperty(capture("show-service-running"), "Restart", "no")
    : undefined;

  const result = await manager.register(spec());

  assert.equal(result.outcome, "failed");
  assert.ok(result.outcome === "failed" && result.step === "verify" && result.message.includes("Restart=no"), JSON.stringify(result));
  assert.equal(existsSync(servicePath), false);
  assert.ok(hasCall(systemd, "disable", "--now", `${UNIT}.service`));
});

// Reason: systemd's default start limit parks a unit that keeps failing in "failed" for good; the
// smoke's control unit showed it, so the limit must be off and read back as off.
void test("a persistent failure keeps retrying rather than parking in failed", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);

  const registered = await manager.register(spec());
  assert.equal(registered.outcome, "registered");
  assert.match(await readFile(servicePath, "utf8"), /^\[Unit\]\nDescription=.*\nStartLimitIntervalSec=0$/mu);
  await manager.remove(spec().target);

  // The captured running answer with the start limit at systemd's 10s default.
  systemd.answer = (call) => call.some((word) => word.includes("StartLimitIntervalUSec"))
    ? withProperty(capture("show-service-running"), "StartLimitIntervalUSec", "10s")
    : undefined;
  const limited = await manager.register(spec());
  assert.ok(limited.outcome === "failed" && limited.step === "verify" && limited.message.includes("StartLimitIntervalUSec=10s"), JSON.stringify(limited));
});

/** Splits an ExecStart value into the words systemd passes on: quotes removed, `\\` `\"` `%%` `$$` undone. */
function execStartWords(unit: string): string[] {
  const line = /^ExecStart=(.*)$/mu.exec(unit)?.[1];
  assert.ok(line !== undefined, "the unit has an ExecStart line");
  const words: string[] = [];
  const quotedWord = /"((?:[^"\\]|\\.)*)"(?: |$)/guy;
  let match: RegExpExecArray | null;
  while ((match = quotedWord.exec(line)) !== null) {
    words.push((match[1] ?? "").replace(/\\(.)|%%|\$\$/gu, (whole, escaped: string | undefined) => escaped ?? whole.slice(1)));
  }
  assert.equal(quotedWord.lastIndex === 0 ? line.length : quotedWord.lastIndex, line.length, `every ExecStart word is quoted: ${line}`);
  return words;
}

type ThrottleRun = Readonly<{ exitCode: number; sleeps: string[]; received: string[] }>;

function runExecStart(words: readonly string[], env?: NodeJS.ProcessEnv): Promise<{ code: number | string | null; signal: NodeJS.Signals | null }> {
  const [executable = "", ...rest] = words;
  return new Promise((settle) => {
    execFile(executable, rest, { env, windowsHide: true }, (error) => {
      settle({ code: error === null ? 0 : error.code ?? null, signal: error?.signal ?? null });
    });
  });
}

// Runs the unit's ExecStart words with a scripted clock and a sleep that only records its argument.
async function runThrottledExecStart(words: readonly string[], clock: readonly number[], exitCode: number, workDirectory: string): Promise<ThrottleRun> {
  const fakeBin = join(workDirectory, "fake bin");
  await mkdir(fakeBin, { recursive: true });
  const clockFile = join(workDirectory, "clock");
  const sleepLog = join(workDirectory, "sleeps");
  const argumentsOut = join(workDirectory, "arguments");
  await writeFile(clockFile, clock.map(String).join("\n") + "\n");
  await writeFile(sleepLog, "");
  await writeFile(join(fakeBin, "date"), '#!/bin/sh\nhead -n 1 "$CLOCK_FILE"\ntail -n +2 "$CLOCK_FILE" > "$CLOCK_FILE.next"\nmv "$CLOCK_FILE.next" "$CLOCK_FILE"\n');
  await writeFile(join(fakeBin, "sleep"), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$SLEEP_LOG"\n');
  await chmod(join(fakeBin, "date"), 0o755);
  await chmod(join(fakeBin, "sleep"), 0o755);
  const { code } = await runExecStart(words, {
    PATH: `${fakeBin}:/usr/bin:/bin`, CLOCK_FILE: clockFile, SLEEP_LOG: sleepLog, ARGUMENTS_OUT: argumentsOut, EXIT_CODE: String(exitCode),
  });
  const received = existsSync(argumentsOut) ? (await readFile(argumentsOut, "utf8")).split("\0").slice(0, -1) : [];
  const sleeps = (await readFile(sleepLog, "utf8")).split("\n").filter((line) => line !== "");
  return { exitCode: typeof code === "number" ? code : -1, sleeps, received };
}

// A program at a path with a space, "$" and "%" that records its arguments NUL-separated and exits as told.
async function recordingProgram(workDirectory: string): Promise<string> {
  const directory = join(workDirectory, "odd dir $HOME %h");
  await mkdir(directory, { recursive: true });
  const program = join(directory, "program");
  await writeFile(program, '#!/bin/sh\nprintf "%s\\0" "$@" > "$ARGUMENTS_OUT"\nexit "$EXIT_CODE"\n');
  await chmod(program, 0o755);
  return program;
}

void test("with a restart throttle, a short run is held until the throttle has passed and a long run restarts at once", { skip: process.platform === "win32" ? "systemd runs the ExecStart wrapper under /bin/sh on Linux" : false }, async (context) => {
  const { systemd, manager, servicePath, unitDirectory, cleanup } = await harness();
  context.after(cleanup);
  const program = await recordingProgram(unitDirectory);
  // The captured running answer with RestartUSec at the short pause a throttled unit uses.
  systemd.answer = (call) => (call.some((word) => word.includes("RestartUSec"))
    ? withProperty(capture("show-service-running"), "RestartUSec", "1s")
    : undefined);
  const result = await manager.register(spec({ program, arguments: ["--serve"], run: { kind: "always", restartThrottleSeconds: 300 } }));
  assert.equal(result.outcome, "registered", JSON.stringify(result));
  const unit = await readFile(servicePath, "utf8");
  assert.match(unit, /^RestartSec=1$/mu, "systemd's own pause stays short; the wrapper measures the run");
  const words = execStartWords(unit);

  const shortRun = await runThrottledExecStart(words, [1_000, 1_005], 3, unitDirectory);
  assert.deepEqual(shortRun, { exitCode: 3, sleeps: ["295"], received: ["--serve"] }, "a 5 s run waits out the remaining 295 s and keeps its exit status");

  const exactRun = await runThrottledExecStart(words, [1_000, 1_300], 3, unitDirectory);
  assert.deepEqual(exactRun.sleeps, [], "a run of exactly the throttle restarts at once");

  const longRun = await runThrottledExecStart(words, [1_000, 9_000], 0, unitDirectory);
  assert.deepEqual(longRun, { exitCode: 0, sleeps: [], received: ["--serve"] }, "a run past the throttle restarts at once");

  const clockBack = await runThrottledExecStart(words, [1_000, 990], 3, unitDirectory);
  assert.deepEqual(clockBack.sleeps, ["300"], "a clock that stepped back counts the run as zero seconds long");
});

void test("through the throttle wrapper, the program path and awkward arguments reach the program byte for byte", { skip: process.platform === "win32" ? "systemd runs the ExecStart wrapper under /bin/sh on Linux" : false }, async (context) => {
  const { systemd, manager, servicePath, unitDirectory, cleanup } = await harness();
  context.after(cleanup);
  const program = await recordingProgram(unitDirectory);
  // The captured running answer with RestartUSec at the short pause a throttled unit uses.
  systemd.answer = (call) => (call.some((word) => word.includes("RestartUSec"))
    ? withProperty(capture("show-service-running"), "RestartUSec", "1s")
    : undefined);
  const awkward = ["two words", "a \"quoted\" word", "back\\slash", "$HOME and ${USER}", "100% and %h", "", "trailing\\", "-e"];

  const result = await manager.register(spec({ program, arguments: awkward, run: { kind: "always", restartThrottleSeconds: 20 } }));

  assert.equal(result.outcome, "registered", JSON.stringify(result));
  const run = await runThrottledExecStart(execStartWords(await readFile(servicePath, "utf8")), [1_000, 1_001], 7, unitDirectory);
  assert.deepEqual(run, { exitCode: 7, sleeps: ["19"], received: awkward });
});

void test("replace rewrites the unit and starts the new definition", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  assert.equal((await manager.register(spec())).outcome, "registered");
  systemd.calls.length = 0;

  const result = await manager.replace(spec({ environment: { XDG_STATE_HOME: "/opt/state-replaced" } }));

  assert.equal(result.outcome, "replaced", JSON.stringify(result));
  assert.match(await readFile(servicePath, "utf8"), /^Environment="XDG_STATE_HOME=\/opt\/state-replaced"$/mu);
  const verbs = systemctlCalls(systemd).map((call) => call[2]).filter((verb) => verb !== "show");
  assert.deepEqual(verbs, ["disable", "daemon-reload", "enable"]);
  assert.equal(systemd.loaded.get(`${UNIT}.service`), "running");
});

void test("a stop-boundary refusal leaves the running unit and its file untouched", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  assert.equal((await manager.register(spec())).outcome, "registered");
  const previous = await readFile(servicePath, "utf8");
  systemd.calls.length = 0;

  const result = await manager.replace(spec({ environment: { XDG_STATE_HOME: "/opt/state-replaced" } }), () => Promise.resolve("lanes running"));

  assert.deepEqual(result, { outcome: "refused", name: UNIT, reason: "replacement-blocked", message: "lanes running" });
  assert.deepEqual(systemctlCalls(systemd).map((call) => call[2]).filter((verb) => verb !== "show"), []);
  assert.equal(await readFile(servicePath, "utf8"), previous);
  assert.equal(systemd.loaded.get(`${UNIT}.service`), "running");
});

void test("a replace whose start fails restores and starts the previous unit", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  assert.equal((await manager.register(spec())).outcome, "registered");
  const previous = await readFile(servicePath, "utf8");
  let enables = 0;
  // A real systemctl failure (the unreachable user bus) as the answer to the first enable.
  systemd.answer = (call) => {
    if (!call.includes("enable")) return undefined;
    enables += 1;
    return enables === 1 ? capture("bus-unreachable") : undefined;
  };

  const result = await manager.replace(spec({ environment: { XDG_STATE_HOME: "/opt/state-replaced" } }));

  assert.ok(result.outcome === "failed" && result.step === "start" && result.previousJob === "restored", JSON.stringify(result));
  assert.equal(await readFile(servicePath, "utf8"), previous);
  assert.equal(systemd.loaded.get(`${UNIT}.service`), "running");
});

void test("a replace whose stop of the old unit fails leaves it untouched and says it may still be running", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  assert.equal((await manager.register(spec())).outcome, "registered");
  const previous = await readFile(servicePath, "utf8");
  systemd.calls.length = 0;
  // A real systemctl failure (the unreachable user bus) as the answer to every disable.
  systemd.answer = (call) => (call.includes("disable") ? capture("bus-unreachable") : undefined);

  const result = await manager.replace(spec({ environment: { XDG_STATE_HOME: "/opt/state-replaced" } }));

  assert.ok(result.outcome === "failed" && result.step === "stop" && result.previousJob === "untouched", JSON.stringify(result));
  assert.match(result.outcome === "failed" ? result.message : "", /old unit could not be stopped and may still be running/u);
  assert.equal(await readFile(servicePath, "utf8"), previous, "the old definition is left as it was");
  assert.equal(systemctlCalls(systemd).filter((call) => call.includes("disable")).length, 1, "no second stop attempt");
  assert.equal(hasCall(systemd, "daemon-reload"), false);
});

async function replaceAfterStop(context: TestContext,
    afterDisable: (call: readonly string[]) => Capture | undefined, guarded = false, timing?: RecoveryTiming) {
  const setup = await harness(timing);
  context.after(setup.cleanup);
  assert.equal((await setup.manager.register(spec())).outcome, "registered");
  assert.equal(setup.systemd.enabled.get(`${UNIT}.service`), "enabled");
  if (guarded) setup.systemd.enabled.set(`${UNIT}.service`, "enabled-runtime");
  const previous = await readFile(setup.servicePath, "utf8");
  setup.systemd.calls.length = 0;
  let disabled = false;
  setup.systemd.answer = (call) => {
    if (call.includes("disable")) {
      disabled = true;
      return undefined;
    }
    return disabled ? afterDisable(call) : undefined;
  };
  const apply = guarded ? { expectedDefinitions: [{ path: setup.servicePath, text: previous }] } : undefined;
  const result = await setup.manager.replace(spec({ environment: { XDG_STATE_HOME: "/opt/state-replaced" } }), undefined, apply);
  return { ...setup, previous, result };
}

function interruptedStopReadback(guarded: boolean) {
  const unit = `${UNIT}.service`;
  let failed = false;
  let absenceReads = 0;
  let starting = false;
  return (call: readonly string[]): Capture | undefined => {
    if (call.includes("enable")) {
      assert.equal(absenceReads, 2, "restart waited for the old process to clear");
      return undefined;
    }
    if (call.includes("start")) starting = true;
    if (!call.includes("show") || !call.includes(unit)) return undefined;
    if (!failed && (!guarded || call.some((argument) => argument.includes("DropInPaths")))) {
      failed = true;
      return capture("bus-unreachable");
    }
    if (starting) {
      starting = false;
      return withProperty(capture("show-service-running"), "ActiveState", "activating");
    }
    if (!failed || absenceReads === 2) return undefined;
    absenceReads += 1;
    const absent = capture("show-service-absent");
    const reading = absenceReads === 1 ? withProperty(absent, "MainPID", "3063764") : absent;
    return call.some((argument) => argument.includes("DropInPaths")) ? withSources(reading, unit) : reading;
  };
}

void test("an unguarded replace restores the old unit after an interrupted stop read-back", async (context) => {
  const deadline = new AbortController();
  let pauses = 0;
  const { systemd, servicePath, previous, result } = await replaceAfterStop(context, interruptedStopReadback(false), false, {
    deadline: () => deadline.signal,
    pauseBetweenChecks: () => {
      pauses += 1;
      if (pauses === 3) deadline.abort();
      return Promise.resolve();
    },
  });
  assert.ok(result.outcome === "failed" && result.step === "read-state" && result.previousJob === "restored", JSON.stringify(result));
  assert.equal(await readFile(servicePath, "utf8"), previous);
  assert.equal(systemd.loaded.get(`${UNIT}.service`), "running");
  assert.equal(systemd.enabled.get(`${UNIT}.service`), "enabled");
  const calls = systemctlCalls(systemd);
  const start = calls.findIndex((call) => call.includes("start"));
  assert.ok(start >= 0);
  assert.equal(calls.slice(start + 1).filter((call) => call.includes("show") && call.includes(`${UNIT}.service`)).length, 2);
  assert.equal(systemctlCalls(systemd).filter((call) => call.includes("disable")).length, 1);
});

void test("a replace preserves the interrupted stop error when systemd recovery reaches its deadline", async (context) => {
  const deadline = new AbortController();
  const { systemd, result } = await replaceAfterStop(context, interruptedStopReadback(false), false, {
    deadline: (milliseconds) => {
      assert.equal(milliseconds, 15_000);
      return deadline.signal;
    },
    pauseBetweenChecks: () => {
      deadline.abort(new Error("the test clock reached the recovery deadline"));
      return Promise.resolve();
    },
  });

  assert.ok(result.outcome === "failed" && result.step === "read-state" && result.previousJob === "lost", JSON.stringify(result));
  assert.match(result.message, /systemd did not confirm the previous activation before the recovery deadline/u);
  assert.match(result.message, /Failed to connect to user scope bus via local transport/u);
  assert.equal(hasCall(systemd, "start"), false);
});

void test("a guarded replace restores the old unit after an interrupted post-stop ownership check", { skip: process.platform === "win32" }, async (context) => {
  const { systemd, servicePath, previous, result } = await replaceAfterStop(context, interruptedStopReadback(true), true);
  assert.ok(result.outcome === "failed" && result.step === "ownership" && result.previousJob === "restored", JSON.stringify(result));
  assert.equal(await readFile(servicePath, "utf8"), previous);
  assert.equal(systemd.loaded.get(`${UNIT}.service`), "running");
  assert.equal(systemd.enabled.get(`${UNIT}.service`), "enabled-runtime");
  assert.equal(systemctlCalls(systemd).filter((call) => call.includes("disable")).length, 1);
});

void test("a replace whose read-back still shows the old unit running stays untouched", async (context) => {
  // As captured, the running answer (MainPID not 0) given as the read-back after disable --now.
  const { result } = await replaceAfterStop(context, (call) => (call.includes("show") ? capture("show-service-running") : undefined));

  assert.ok(result.outcome === "failed" && result.step === "stop" && result.previousJob === "untouched", JSON.stringify(result));
  assert.match(result.outcome === "failed" ? result.message : "", /may still be running/u);
});

void test("register refuses a unit that exists and replace refuses one that does not", async (context) => {
  const { manager, cleanup } = await harness();
  context.after(cleanup);

  const replaced = await manager.replace(spec());
  assert.ok(replaced.outcome === "refused" && replaced.reason === "not-registered", JSON.stringify(replaced));
  assert.equal((await manager.register(spec())).outcome, "registered");
  const again = await manager.register(spec());
  assert.ok(again.outcome === "refused" && again.reason === "already-registered", JSON.stringify(again));
});

void test("removal leaves no unit file and no running unit", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  assert.equal((await manager.register(spec())).outcome, "registered");

  const result = await manager.remove(spec().target);

  assert.deepEqual(result, { outcome: "removed", name: UNIT, definitionPath: servicePath });
  assert.equal(existsSync(servicePath), false);
  assert.equal(systemd.loaded.has(`${UNIT}.service`), false);
  assert.ok(hasCall(systemd, "disable", "--now", `${UNIT}.service`));
});

void test("removing a unit that does not exist says so by name", async (context) => {
  const { manager, cleanup } = await harness();
  context.after(cleanup);

  const result = await manager.remove(spec().target);

  assert.ok(result.outcome === "refused" && result.reason === "not-registered" && result.message.includes(UNIT), JSON.stringify(result));
});

void test("a removal whose stop leaves the unit running is a failure and keeps its file", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  assert.equal((await manager.register(spec())).outcome, "registered");
  let stopped = false;
  systemd.answer = (call) => {
    if (call.includes("disable")) stopped = true;
    return stopped && call.includes("show") ? capture("show-service-running") : undefined;
  };

  const result = await manager.remove(spec().target);

  assert.ok(result.outcome === "failed" && result.step === "stop" && result.message.includes("active"), JSON.stringify(result));
  assert.equal(existsSync(servicePath), true);
});

void test("a failed CLI lookup refuses registration naming the CLI and touches nothing", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);

  const result = await manager.register(spec({ agentCommands: ["codex", "gemini", "claude"] }));

  assert.ok(result.outcome === "refused" && result.reason === "agent-cli-unresolved", JSON.stringify(result));
  assert.deepEqual(result.outcome === "refused" && result.reason === "agent-cli-unresolved" ? result.commands : [], ["gemini"]);
  assert.match(result.outcome === "refused" ? result.message : "", /gemini/u);
  assert.equal(existsSync(servicePath), false);
  assert.deepEqual(systemd.calls, []);
});

void test("registration without linger is refused naming the user and the command that fixes it", async (context) => {
  for (const answer of ["linger-no", "linger-not-lingering"]) {
    const { systemd, manager, servicePath, cleanup } = await harness();
    context.after(cleanup);
    systemd.linger = capture(answer);

    const result = await manager.register(spec());

    assert.ok(result.outcome === "refused" && result.reason === "linger-disabled", `${answer}: ${JSON.stringify(result)}`);
    assert.ok(result.outcome === "refused" && result.reason === "linger-disabled" && result.user === USER);
    assert.match(result.outcome === "refused" ? result.message : "", /sudo loginctl enable-linger cairn-agent/u);
    assert.equal(existsSync(servicePath), false);
    assert.deepEqual(systemctlCalls(systemd), [], `${answer}: nothing asked of systemd`);
  }
});

void test("a linger value that cannot be read is a failure naming the step, never a refusal or a pass", async (context) => {
  const unreadable: [string, Capture][] = [
    // The captured Linger=yes answer with the value changed.
    ["an unknown value", withProperty(capture("linger-yes"), "Linger", "maybe")],
    // A real non-zero answer other than the linger-off response, given in place of loginctl's.
    ["another failure", capture("bus-unreachable")],
  ];
  for (const [label, answer] of unreadable) {
    const { systemd, manager, servicePath, cleanup } = await harness();
    context.after(cleanup);
    systemd.linger = answer;

    const result = await manager.register(spec());

    assert.ok(result.outcome === "failed" && result.step === "linger", `${label}: ${JSON.stringify(result)}`);
    assert.equal(existsSync(servicePath), false);
  }
});

// An installer reads linger before it writes anything, so this answer must match the one registration acts on.
void test("the linger reader answers yes, no, or an unread failure, and asks loginctl about the named user", async () => {
  const cases: [string, Capture, boolean | "failure"][] = [
    ["Linger=yes", capture("linger-yes"), true],
    ["Linger=no", capture("linger-no"), false],
    ["neither logged in nor lingering", capture("linger-not-lingering"), false],
    ["an unknown value", withProperty(capture("linger-yes"), "Linger", "maybe"), "failure"],
    ["another failure", capture("bus-unreachable"), "failure"],
  ];
  for (const [label, answer, expected] of cases) {
    const calls: string[][] = [];
    const reading = await readSystemdUserLinger({
      userName: USER,
      runTool: (executable, argumentList) => {
        calls.push([executable, ...argumentList]);
        return Promise.resolve({ exitCode: answer.exitCode, stdout: answer.stdout, stderr: answer.stderr });
      },
    });
    if (expected === "failure") assert.ok(typeof reading === "object" && reading.step === "linger", `${label}: ${JSON.stringify(reading)}`);
    else assert.equal(reading, expected, label);
    assert.deepEqual(calls, [["loginctl", "show-user", "--property=Linger", "--", USER]], label);
  }
});

// Reason: a systemctl call that failed or printed something else must never read as success.
void test("an unreadable systemctl answer is a failure, not a pass", async (context) => {
  const unreachable: Answer = (call) => (call[0] === "systemctl" && call.includes("show") ? capture("bus-unreachable") : undefined);

  const registering = await harness();
  context.after(registering.cleanup);
  registering.systemd.answer = unreachable;
  const registered = await registering.manager.register(spec());
  assert.ok(registered.outcome === "failed" && registered.step === "read-state", JSON.stringify(registered));
  assert.match(registered.outcome === "failed" ? registered.message : "", /Failed to connect to user scope bus/u);
  assert.equal(existsSync(registering.servicePath), false);

  const replacing = await harness();
  context.after(replacing.cleanup);
  assert.equal((await replacing.manager.register(spec())).outcome, "registered");
  replacing.systemd.answer = unreachable;
  const replaced = await replacing.manager.replace(spec());
  assert.ok(replaced.outcome === "failed" && replaced.step === "read-state" && replaced.previousJob === "untouched", JSON.stringify(replaced));

  const removing = await harness();
  context.after(removing.cleanup);
  assert.equal((await removing.manager.register(spec())).outcome, "registered");
  removing.systemd.answer = unreachable;
  const removed = await removing.manager.remove(spec().target);
  assert.ok(removed.outcome === "failed" && removed.step === "read-state", JSON.stringify(removed));
  assert.equal(existsSync(removing.servicePath), true);

  // A real answer missing a requested property: systemd printed no MainPID for a timer.
  const partial = await harness();
  context.after(partial.cleanup);
  partial.systemd.answer = (call) => (call.includes(`${UNIT}.service`) && call.includes("show") ? capture("show-without-main-pid") : undefined);
  const partialResult = await partial.manager.remove(spec().target);
  assert.ok(partialResult.outcome === "failed" && partialResult.step === "read-state" && partialResult.message.includes("MainPID"), JSON.stringify(partialResult));
});

void test("a unit systemd-analyze rejects writes nothing", async (context) => {
  const { systemd, manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  systemd.verify = capture("verify-rejected");

  const result = await manager.register(spec());

  assert.ok(result.outcome === "failed" && result.step === "verify-definition" && result.message.includes("bad unit file setting"), JSON.stringify(result));
  assert.equal(existsSync(servicePath), false);
  assert.equal(hasCall(systemd, "daemon-reload"), false);
});

void test("an interval spec becomes a oneshot service started by a timer, and removal takes both", async (context) => {
  const { systemd, manager, servicePath, timerPath, cleanup } = await harness();
  context.after(cleanup);

  const result = await manager.register(spec({ run: { kind: "every", intervalSeconds: 3600 } }));

  assert.equal(result.outcome, "registered", JSON.stringify(result));
  const service = await readFile(servicePath, "utf8");
  assert.match(service, /^Type=oneshot$/mu);
  assert.doesNotMatch(service, /^Restart=/mu);
  const timer = await readFile(timerPath, "utf8");
  assert.match(timer, /^OnUnitActiveSec=3600s$/mu);
  assert.match(timer, /^WantedBy=timers\.target$/mu);
  assert.ok(hasCall(systemd, "enable", "--now", `${UNIT}.timer`));

  // As captured, the interval unit's service reads back failed once after disable --now.
  let disabled = false;
  let failedAnswered = false;
  systemd.answer = (call) => {
    if (call.includes("disable")) disabled = true;
    if (!disabled || failedAnswered || !call.includes("show") || !call.includes(`${UNIT}.service`)) return undefined;
    failedAnswered = true;
    return capture("show-service-failed");
  };
  const removal = await manager.remove(spec().target);
  assert.equal(removal.outcome, "removed", JSON.stringify(removal));
  assert.equal(existsSync(servicePath), false);
  assert.equal(existsSync(timerPath), false);
  assert.ok(hasCall(systemd, "disable", "--now", `${UNIT}.timer`, `${UNIT}.service`));
  assert.ok(failedAnswered && hasCall(systemd, "reset-failed", `${UNIT}.service`), "a failed unit is reset so nothing of it stays listed");
});

void test("a unit name is checked at register, replace and remove, and a bad one is never written under another name", async (context) => {
  const { systemd, manager, unitDirectory, cleanup } = await harness();
  context.after(cleanup);
  const badNames = ["two words", "-leading-dash", `${UNIT}.service`, `${UNIT}.timer`, "template@instance", "escaped\\x2d", "x".repeat(248)];

  for (const unitName of badNames) {
    const target = { kind: "systemd-user", unitName } as const;
    for (const result of [
      await manager.register(spec({ target })),
      await manager.replace(spec({ target })),
      await manager.remove(target),
    ]) {
      assert.ok(result.outcome === "refused" && result.reason === "invalid-spec", `${unitName}: ${JSON.stringify(result)}`);
    }
  }
  assert.deepEqual(systemd.calls, []);
  assert.deepEqual(existsSync(unitDirectory) ? readdirSync(unitDirectory) : [], []);
});

void test("a unit systemd loads from somewhere else is left alone", async (context) => {
  const { systemd, manager, cleanup } = await harness();
  context.after(cleanup);
  // The captured running answer with FragmentPath pointing outside the module's unit directory.
  const foreign = withProperty(capture("show-service-running"), "FragmentPath", `/etc/systemd/user/${UNIT}.service`);
  systemd.answer = (call) => (call.includes("show") && call.includes(`${UNIT}.service`) ? foreign : undefined);

  const registered = await manager.register(spec());
  assert.ok(registered.outcome === "refused" && registered.reason === "already-registered" && registered.message.includes("/etc/systemd/user"), JSON.stringify(registered));
  const replaced = await manager.replace(spec());
  assert.ok(replaced.outcome === "failed" && replaced.step === "ownership" && replaced.previousJob === "untouched", JSON.stringify(replaced));
  const removed = await manager.remove(spec().target);
  assert.ok(removed.outcome === "failed" && removed.step === "ownership", JSON.stringify(removed));
  assert.equal(hasCall(systemd, "disable"), false);
});

// The expected line is the one the smoke's program received verbatim (smoke-4-escaping).
void test("awkward arguments and values are escaped so the program receives them verbatim", async (context) => {
  const { manager, servicePath, cleanup } = await harness();
  context.after(cleanup);
  const awkward = ["two words", "a \"quoted\" word", "back\\slash", "$HOME and ${USER}", "100% and %h", "", "trailing\\"];

  const result = await manager.register(spec({ arguments: awkward, environment: { XDG_STATE_HOME: "/opt/100% \"odd\" \\ $HOME" } }));

  assert.equal(result.outcome, "registered", JSON.stringify(result));
  const unit = await readFile(servicePath, "utf8");
  // A plain string: a template literal would interpolate the ${USER} this line must keep.
  assert.ok(unit.includes('"/opt/node-install/bin/node" "two words" "a \\"quoted\\" word" "back\\\\slash" "$$HOME and $${USER}" "100%% and %%h" "" "trailing\\\\"'), unit);
  assert.ok(unit.includes(String.raw`Environment="XDG_STATE_HOME=/opt/100%% \"odd\" \\ $HOME"`), unit);
});

void test("the spec is refused off Linux, for another target kind, with PATH set, or with a control character", async (context) => {
  const { systemd, manager, cleanup } = await harness();
  context.after(cleanup);
  const offLinux = createSystemdUserServiceManager({ platform: "darwin", runTool: systemd.runTool, resolveAgentCli: resolveInstalled });

  const cases: [string, Promise<unknown>, string][] = [
    ["off Linux", offLinux.register(spec()), "unsupported-target"],
    ["off Linux remove", offLinux.remove(spec().target), "unsupported-target"],
    ["a launchd target", manager.register(spec({ target: { kind: "launchd", label: UNIT } })), "unsupported-target"],
    ["a windows-task target", manager.remove({ kind: "windows-task", taskName: UNIT }), "unsupported-target"],
    ["PATH in the environment", manager.register(spec({ environment: { PATH: "/usr/bin" } })), "invalid-spec"],
    ["a disallowed variable", manager.register(spec({ environment: { ANTHROPIC_API_KEY: "sk" } })), "invalid-spec"],
    ["a newline in an argument", manager.register(spec({ arguments: ["one\nExecStartPost=/bin/sh"] })), "invalid-spec"],
    ["a relative program", manager.register(spec({ program: "node" })), "invalid-spec"],
    ["a zero interval", manager.register(spec({ run: { kind: "every", intervalSeconds: 0 } })), "invalid-spec"],
    ["a zero restart throttle", manager.register(spec({ run: { kind: "always", restartThrottleSeconds: 0 } })), "invalid-spec"],
  ];
  for (const [label, pending, reason] of cases) {
    const result = (await pending) as { outcome: string; reason?: string };
    assert.ok(result.outcome === "refused" && result.reason === reason, `${label}: ${JSON.stringify(result)}`);
  }
  assert.deepEqual(systemd.calls, []);
});

function deadlineClock() {
  const timers = new Set<() => void>();
  return {
    schedule(callback: () => void, milliseconds: number) {
      assert.equal(milliseconds, 15_000);
      timers.add(callback);
      return () => { timers.delete(callback); };
    },
    expire() { const due = [...timers]; timers.clear(); for (const callback of due) callback(); },
    pending() { return timers.size; },
  };
}

void test("the real tool runner kills a never-answering child and its descendant at the stepped deadline", { skip: process.platform === "win32" }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-systemd-deadline-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const readyPath = join(directory, "ready.json");
  const program = [
    `#!${process.execPath}`,
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync, renameSync } = require("node:fs");',
    'const descendant = spawn(process.execPath, ["-e", "process.send(process.pid); setInterval(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });',
    `descendant.once("message", (grandchild) => { writeFileSync(${JSON.stringify(readyPath + ".tmp")}, JSON.stringify({ parent: process.pid, grandchild })); renameSync(${JSON.stringify(readyPath + ".tmp")}, ${JSON.stringify(readyPath)}); });`,
  ].join("\n");
  await writeFile(join(directory, "loginctl"), program, { mode: 0o700 });
  const clock = deadlineClock();
  const previousPath = process.env.PATH;
  process.env.PATH = `${directory}:${previousPath ?? ""}`;
  let reading: ReturnType<typeof readSystemdUserLinger>;
  try { reading = readSystemdUserLinger({ userName: USER, toolClock: clock }); }
  finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; }
  const refused = assert.rejects(reading, { name: "TimeoutError", message: "loginctl show-user timed out" });
  // Expiring the deadline kills the tool's process group, so a hang here leaks neither process.
  context.after(() => clock.expire());
  while (!existsSync(readyPath)) { context.signal.throwIfAborted(); await new Promise<void>((resolve) => setImmediate(resolve)); }
  const processes = JSON.parse(await readFile(readyPath, "utf8")) as { parent: number; grandchild: number };
  const alive = (identity: number): boolean => {
    try { process.kill(identity, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  };
  assert.ok(alive(processes.parent));
  assert.ok(alive(processes.grandchild));
  context.after(() => { for (const identity of [processes.parent, processes.grandchild]) if (alive(identity)) process.kill(identity, "SIGKILL"); });
  clock.expire();
  await refused;
  while (alive(processes.parent) || alive(processes.grandchild)) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(clock.pending(), 0);
  context.diagnostic(JSON.stringify({ tool: "loginctl", ...processes, parentAlive: alive(processes.parent), grandchildAlive: alive(processes.grandchild) }));
});

void test("systemd start runs enable --now for a stopped owned unit, leaves a running one alone and never stops or rewrites", async (context) => {
  const { manager, systemd, servicePath, cleanup } = await harness();
  context.after(cleanup);
  assert.equal((await manager.register(spec())).outcome, "registered");
  const expected = [{ path: servicePath, text: await readFile(servicePath, "utf8") }];
  const target = { kind: "systemd-user", unitName: UNIT } as const;
  const verbs = () => systemctlCalls(systemd).map((call) => call[2]!).filter((verb) => verb !== "show");

  systemd.loaded.set(`${UNIT}.service`, "stopped");
  systemd.calls.length = 0;
  assert.deepEqual(await manager.start(target, expected), { outcome: "started", name: UNIT, definitionPath: servicePath });
  assert.deepEqual(verbs(), ["enable"]);
  assert.ok(hasCall(systemd, "enable", "--now", `${UNIT}.service`));

  systemd.calls.length = 0;
  assert.deepEqual(await manager.start(target, expected), { outcome: "started", name: UNIT, definitionPath: servicePath, alreadyRunning: true });
  assert.deepEqual(verbs(), []);

  systemd.loaded.set(`${UNIT}.service`, "stopped");
  systemd.calls.length = 0;
  const differs = await manager.start(target, [{ path: servicePath, text: "another unit" }]);
  assert.equal(differs.outcome === "failed" ? differs.step : differs.outcome, "ownership");
  assert.deepEqual(verbs(), []);
  assert.equal(await readFile(servicePath, "utf8"), expected[0]!.text);
});
