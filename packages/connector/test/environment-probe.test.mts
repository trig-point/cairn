import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import { Deadline, HerdrDaemonGenerationError, HerdrDaemonResponseError } from "@cairn/herdr-client";
import { providedWindowsHarnessPaths } from "../src/bin.ts";
import { claudeResumeShellArguments } from "../src/claude-resume-pane.ts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { markedProcess, nativeLaunchTarget, prepareManagedLauncher, readyRow } from "../src/managed-pane-launch.ts";

import { envProbeCodexFrame, readEnvProbeFrame } from "../src/env-probe-frame.ts";
import { HarnessProbe } from "../src/harness-versions.ts";
import {
  ENV_PROBE_CLOSE_MILLISECONDS,
  ENV_PROBE_RECONNECT_MIN_MILLISECONDS,
  ENV_PROBE_WORK_MILLISECONDS,
  EnvironmentProbe,
  envProbeCommandLine,
  envProbeLabel,
  quoteForPosixShell,
  recoverWorkspaceJournal,
  type EnvironmentProbeDaemon,
  type EnvironmentProbeOptions,
} from "../src/environment-probe.ts";
import { createWindowsHarnessObserver, type WindowsHarnessPort, type WindowsHarnessReading } from "../src/windows-pane-harness.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const NODE_PATH = "/opt/node/bin/node";
const HELPER_PATH = "/opt/cairn-release/packages/connector/dist/env-probe.js";
const HOME = "/srv/operator";
const SENTINEL = "sentinel-made-up-anthropic-key-cai2048";
const nonceFor = (index: number): string => index.toString(16).padStart(32, "0");

void test("a managed launcher identifies only its exact native invocation", { skip: process.platform === "win32" }, async context => {
  const resolved = await nativeLaunchTarget(process.execPath);
  assert.equal(resolved?.kind, "native");
  const target = resolved.executable;
  const launcher = await prepareManagedLauncher("codex", target, "pane", ["resume", "thread"], () => "exit 0");
  context.after(() => launcher.finish());
  const { marker } = launcher;
  const foreground = (argv: string[]) => ({
    shell_pid: 1, foreground_process_group_id: 42, foreground_processes: [{ pid: 42, argv }],
  });
  assert.equal(markedProcess(foreground([marker.link, "resume", "thread"]), marker), 42);
  for (const path of [target, `${marker.link}-replacement`, ""]) {
    assert.equal(markedProcess(foreground([path, "resume", "thread"]), marker), undefined);
  }
  assert.equal(markedProcess(foreground([marker.link, "resume", "other"]), marker), undefined);
  assert.equal(launcher.command.includes(marker.link), false);
  assert.equal(await nativeLaunchTarget(marker.script), undefined);
  await launcher.finish();
  assert.equal(await launcher.armed(), false);
});

void test("a ready reading needs the attempt's own pane row idle after a fresh state change", () => {
  const expected = { paneId: "pane", terminalId: "terminal", workspaceId: "workspace", kind: "codex", name: "lane",
    allowUnnamed: false, baseline: 4 } as const;
  const row: RawAgentSnapshot = { pane_id: "pane", terminal_id: "terminal", workspace_id: "workspace", agent: "codex", name: "lane",
    agent_status: "idle", state_change_seq: 5 };
  const without = (key: keyof RawAgentSnapshot) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== key)) as RawAgentSnapshot;
  const shell = without("agent");
  const unsequenced = without("state_change_seq");
  assert.equal(readyRow([row], expected), row);
  assert.equal(readyRow([{ ...row, agent_status: "done" }], expected)?.agent_status, "done");
  assert.equal(readyRow([{ ...row, state_change_seq: 0 }], { ...expected, baseline: null })?.state_change_seq, 0);
  assert.equal(readyRow([{ ...row, name: null }], { ...expected, allowUnnamed: true })?.name, null);
  for (const [label, agents] of [
    ["idle shell pane", []], ["shell row", [shell]], ["other kind", [{ ...row, agent: "claude" }]],
    ["working", [{ ...row, agent_status: "working" }]], ["blocked", [{ ...row, agent_status: "blocked" }]],
    ["stale sequence", [{ ...row, state_change_seq: 4 }]], ["no sequence", [unsequenced]],
    ["other name", [{ ...row, name: "other" }]], ["unnamed", [{ ...row, name: null }]], ["other workspace", [{ ...row, workspace_id: "other" }]],
    ["moved terminal", [{ ...row, terminal_id: "other" }]], ["shared terminal", [row, { ...row, pane_id: "sibling" }]],
  ] as const satisfies readonly (readonly [string, readonly RawAgentSnapshot[]])[]) assert.equal(readyRow(agents, expected), undefined, label);
});

void test("a winning launcher claim remains until settlement commits", { skip: process.platform === "win32" }, async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-fence-state-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const launcher = await prepareManagedLauncher("codex", process.execPath, "pane", [], () => "exit 0", root);
  const owner = join(dirname(launcher.marker.link), "pid");
  await launcher.finish(undefined, fenced => {
    assert.equal(fenced, true);
    assert.match(readFileSync(owner, "utf8"), /^fenced:cairn-agent-/u);
    return false;
  });
  assert.equal(existsSync(owner), true);
  await launcher.finish(undefined, fenced => fenced);
  assert.equal(existsSync(dirname(owner)), false);
});

type Call = Readonly<{
  method: string;
  params: Readonly<Record<string, unknown>>;
  deadlineAtMs: number;
  calledAtMs: number;
  expectedGeneration: number;
  recordOnCall: string;
}>;

type Workspace = { workspace_id: string; label: string };

/** A clock and timers that move only when the test says so. */
class ManualTime {
  public nowMs = 0;
  private timers: Array<{ dueMs: number; callback: () => void; cancelled: boolean }> = [];

  public readonly clock = (): number => this.nowMs;

  public readonly timer = {
    setTimeout: (callback: () => void, delayMilliseconds: number): unknown => {
      const entry = { dueMs: this.nowMs + delayMilliseconds, callback, cancelled: false };
      this.timers.push(entry);
      return entry;
    },
    clearTimeout: (handle: unknown): void => {
      if (handle !== undefined) {
        (handle as { cancelled: boolean }).cancelled = true;
      }
    },
  };

  public nextDueMs(): number | undefined {
    const live = this.timers.filter((entry) => !entry.cancelled);
    return live.length === 0 ? undefined : Math.min(...live.map((entry) => entry.dueMs));
  }

  public advanceTo(targetMs: number): void {
    this.nowMs = Math.max(this.nowMs, targetMs);
    const due = this.timers.filter((entry) => !entry.cancelled && entry.dueMs <= this.nowMs);
    this.timers = this.timers.filter((entry) => !due.includes(entry));
    for (const entry of due) {
      entry.callback();
    }
  }
}

async function flush(rounds = 30): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.resolve();
  }
}

/** Runs the promise to completion by firing timers in order, never past the given limit. */
async function settle<T>(time: ManualTime, promise: Promise<T>, limitMs = ENV_PROBE_CLOSE_MILLISECONDS + 1): Promise<T> {
  let done = false;
  let value: T | undefined;
  void promise.then((result) => {
    done = true;
    value = result;
  });
  await flush();
  while (!done) {
    const due = time.nextDueMs();
    if (due === undefined || due > limitMs) {
      throw new Error(`run did not settle by ${limitMs} ms (now ${time.nowMs})`);
    }
    time.advanceTo(due);
    await flush();
  }
  return value as T;
}

class FakeHerdr implements EnvironmentProbeDaemon {
  public readonly calls: Call[] = [];
  public generation = 1;
  public workspaces: Workspace[] = [];
  public keyStatus: "present" | "absent" | "silent" = "present";
  public paneNoise = "";
  public foreground: ReadonlyArray<Record<string, unknown>> = [{ pid: 100, name: "-zsh" }];
  public readonly overrides = new Map<
    string,
    (params: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>> | Record<string, unknown>
  >();
  public typedLines: string[] = [];
  private nextWorkspace = 1;
  private readonly time: ManualTime;
  private readonly statePath: string;

  public constructor(time: ManualTime, statePath: string) {
    this.time = time;
    this.statePath = statePath;
  }

  public async request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options: Readonly<{ deadline: Deadline; expectedGeneration: number }>,
  ): Promise<Readonly<Record<string, unknown>>> {
    this.calls.push({
      method,
      params,
      deadlineAtMs: options.deadline.atMs,
      calledAtMs: this.time.nowMs,
      expectedGeneration: options.expectedGeneration,
      recordOnCall: existsSync(this.statePath) ? readFileSync(this.statePath, "utf8") : "",
    });
    if (options.expectedGeneration !== this.generation) {
      throw new HerdrDaemonGenerationError(method, "node-a", options.expectedGeneration, this.generation);
    }
    const override = this.overrides.get(method);
    if (override !== undefined) {
      return await override(params);
    }
    switch (method) {
      case "workspace.list":
        return { type: "workspace_list", workspaces: this.workspaces.map((workspace) => ({ ...workspace })) };
      case "workspace.create": {
        const workspaceId = `w${this.nextWorkspace}`;
        this.nextWorkspace += 1;
        this.workspaces.push({ workspace_id: workspaceId, label: String(params.label) });
        return {
          type: "workspace_created",
          workspace: { workspace_id: workspaceId, label: params.label },
          root_pane: { pane_id: `${workspaceId}:p1` },
        };
      }
      case "pane.process_info":
        return { type: "pane_process_info", process_info: { shell_pid: 100, foreground_processes: this.foreground } };
      case "pane.send_input":
        this.typedLines.push(String(params.text));
        return { type: "ok" };
      case "pane.read": {
        const typed = this.typedLines.at(-1) ?? "";
        const nonce = /[a-f0-9]{32}/u.exec(typed)?.[0] ?? "";
        const frame = this.keyStatus === "silent" ? "" : `${nonce}:${this.keyStatus}:${nonce}\n`;
        return { type: "pane_read", read: { text: `${this.paneNoise}% ${typed}\n${frame}% `, truncated: false } };
      }
      case "workspace.close":
        this.workspaces = this.workspaces.filter((workspace) => workspace.workspace_id !== params.workspace_id);
        return { type: "ok" };
      default:
        throw new Error(`unexpected ${method}`);
    }
  }

  public methods(): string[] {
    return this.calls.map((call) => call.method);
  }
}

type World = Readonly<{
  time: ManualTime;
  herdr: FakeHerdr;
  probe: EnvironmentProbe;
  diagnostics: string[];
  statePath: string;
  directory: string;
}>;

function world(
  options: Readonly<{
    platform?: NodeJS.Platform; directory?: string; firstNonce?: number; helperPath?: string; probeCodex?: boolean;
    windowsHarness?: EnvironmentProbeOptions["windowsHarness"];
    onAfterProbe?: EnvironmentProbeOptions["onAfterProbe"];
  }> = {},
): World {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), "cai2048-probe-"));
  const statePath = join(directory, "env-probe.json");
  const time = new ManualTime();
  const herdr = new FakeHerdr(time, statePath);
  const diagnostics: string[] = [];
  let nonceIndex = options.firstNonce ?? 1;
  const probe = new EnvironmentProbe({
    daemon: herdr,
    statePath,
    nodePath: NODE_PATH,
    helperPath: options.helperPath ?? HELPER_PATH,
    homeDirectory: HOME,
    ...(options.probeCodex === true ? { codexProbeDirectory: HOME } : {}),
    platform: options.platform ?? "darwin",
    ...(options.windowsHarness === undefined ? {} : { windowsHarness: options.windowsHarness }),
    ...(options.onAfterProbe === undefined ? {} : { onAfterProbe: options.onAfterProbe }),
    onDiagnostic: (message) => diagnostics.push(message),
    clock: time.clock,
    timer: time.timer,
    newNonce: () => {
      const nonce = nonceFor(nonceIndex);
      nonceIndex += 1;
      return nonce;
    },
  });
  probe.generationChanged(herdr.generation);
  return { time, herdr, probe, diagnostics, statePath, directory };
}

function recordedNonces(statePath: string): unknown {
  return existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as { probes: unknown }).probes : [];
}

async function started(target: World, generation = 1): Promise<void> {
  target.probe.start();
  target.herdr.generation = generation;
  target.probe.generationChanged(generation);
  await flush();
}

void test("a probe reports present, then closes its own workspace and forgets its nonce", async () => {
  const target = world();
  await settle(target.time, target.probe.runOnce(1));
  target.time.advanceTo(target.time.nowMs + 2500);
  assert.deepEqual(target.probe.current(), { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: 2500 });
  const create = target.herdr.calls.find((call) => call.method === "workspace.create");
  assert.deepEqual(create?.params, {
    cwd: HOME,
    label: envProbeLabel(nonceFor(1)),
    focus: false,
    env: { HISTORY_IGNORE: "*env-probe.js*", HISTIGNORE: "*env-probe.js*" },
  });
  assert.deepEqual(target.herdr.methods(), [
    "workspace.create", "pane.process_info", "pane.send_input", "pane.read", "workspace.close",
  ]);
  assert.deepEqual(target.herdr.workspaces, []);
  assert.deepEqual(recordedNonces(target.statePath), []);
});

void test("a probe reports absent when the helper frames absent", async () => {
  const target = world();
  target.herdr.keyStatus = "absent";
  await settle(target.time, target.probe.runOnce(1));
  assert.equal(target.probe.current().anthropicApiKey.status, "absent");
});

void test("the nonce is recorded before workspace.create is sent, and the id once it answers", async () => {
  const target = world();
  await settle(target.time, target.probe.runOnce(1));
  const create = target.herdr.calls.find((call) => call.method === "workspace.create");
  assert.deepEqual(JSON.parse(create?.recordOnCall ?? "{}"), { probes: [{ nonce: nonceFor(1), closeFailures: 0 }] });
  const processInfo = target.herdr.calls.find((call) => call.method === "pane.process_info");
  assert.deepEqual(JSON.parse(processInfo?.recordOnCall ?? "{}"), {
    probes: [{ nonce: nonceFor(1), closeFailures: 0, workspaceId: "w1" }],
  });
});

void test("a path holding a single quote is quoted the POSIX way", () => {
  assert.equal(quoteForPosixShell("/srv/o'brien/node"), "'/srv/o'\\''brien/node'");
  assert.equal(
    envProbeCommandLine("/srv/o'brien/node", "/opt/x.js", nonceFor(3)),
    `'/srv/o'\\''brien/node' '/opt/x.js' ${nonceFor(3)}`,
  );
});

void test("Claude resume shell arguments preserve literals and refuse NUL", () => {
  assert.equal(claudeResumeShellArguments(["", "space here", "a'b", "$(touch no); $HOME"]),
    "'' 'space here' 'a'\\''b' '$(touch no); $HOME'");
  assert.throws(() => claudeResumeShellArguments(["bad\0arg"]), /Invalid Claude launch argument/u);
});

void test("the frame reader finds only a whole frame for this nonce, not the typed line or another nonce", () => {
  const nonce = nonceFor(7);
  assert.equal(readEnvProbeFrame(`% '/n' '/h' ${nonce}\nstartup noise\n${nonce}:absent:${nonce}\n`, nonce), "absent");
  assert.equal(readEnvProbeFrame(`% '/n' '/h' ${nonce}\n`, nonce), undefined);
  assert.equal(readEnvProbeFrame(`${nonceFor(8)}:present:${nonceFor(8)}`, nonce), undefined);
  assert.equal(readEnvProbeFrame(`${nonce}:present:${nonce}f`, nonce), undefined);
});

void test("a login shell reported as -zsh qualifies, and a shell still running startup children is waited for", async () => {
  const target = world();
  let reads = 0;
  target.herdr.overrides.set("pane.process_info", () => {
    reads += 1;
    return {
      type: "pane_process_info",
      process_info: {
        shell_pid: 100,
        foreground_processes: reads === 1 ? [{ pid: 200, name: "brew" }] : [{ pid: 100, name: "-zsh" }],
      },
    };
  });
  await settle(target.time, target.probe.runOnce(1));
  assert.equal(reads, 2);
  assert.equal(target.probe.current().anthropicApiKey.status, "present");
});

void test("a foreground shell that is not zsh, bash or sh reads shell-not-qualified and types nothing", async () => {
  const target = world();
  target.herdr.foreground = [{ pid: 100, name: "fish" }];
  await settle(target.time, target.probe.runOnce(1));
  assert.deepEqual(target.probe.current().anthropicApiKey, { status: "could-not-check", reason: "shell-not-qualified" });
  assert.equal(target.herdr.methods().includes("pane.send_input"), false);
  assert.equal(target.herdr.methods().at(-1), "workspace.close");
});

void test("no frame within the work deadline reads no-frame, and the workspace is still closed", async () => {
  const target = world();
  target.herdr.keyStatus = "silent";
  await settle(target.time, target.probe.runOnce(1));
  assert.deepEqual(target.probe.current().anthropicApiKey, { status: "could-not-check", reason: "no-frame" });
  assert.ok(target.time.nowMs <= ENV_PROBE_WORK_MILLISECONDS);
  assert.equal(target.herdr.methods().at(-1), "workspace.close");
  assert.deepEqual(target.herdr.workspaces, []);
});

void test("a probe hanging at each call ends by 15 s, and once a workspace exists it closes with at least 3 s left", async () => {
  for (const hungMethod of ["pane.process_info", "pane.send_input", "pane.read"]) {
    const target = world();
    target.herdr.overrides.set(hungMethod, () => new Promise(() => undefined));
    await settle(target.time, target.probe.runOnce(1));
    assert.ok(target.time.nowMs <= ENV_PROBE_CLOSE_MILLISECONDS, `${hungMethod} ended at ${target.time.nowMs}`);
    assert.deepEqual(target.probe.current().anthropicApiKey, { status: "could-not-check", reason: "probe-timeout" });
    const close = target.herdr.calls.find((call) => call.method === "workspace.close");
    assert.ok(close !== undefined, `${hungMethod}: no close`);
    assert.equal(close.deadlineAtMs, ENV_PROBE_CLOSE_MILLISECONDS);
    assert.ok(close.deadlineAtMs - close.calledAtMs >= 3000, `${hungMethod}: close had ${close.deadlineAtMs - close.calledAtMs} ms`);
    for (const call of target.herdr.calls.filter((entry) => entry.method !== "workspace.close")) {
      assert.equal(call.deadlineAtMs, ENV_PROBE_WORK_MILLISECONDS);
    }
  }
});

void test("a probe hanging at create or at close ends by 15 s and keeps its nonce for recovery", async () => {
  for (const hungMethod of ["workspace.create", "workspace.close"]) {
    const target = world();
    target.herdr.overrides.set(hungMethod, () => new Promise(() => undefined));
    await settle(target.time, target.probe.runOnce(1));
    assert.ok(target.time.nowMs <= ENV_PROBE_CLOSE_MILLISECONDS, `${hungMethod} ended at ${target.time.nowMs}`);
    const records = recordedNonces(target.statePath) as Array<{ nonce: string }>;
    assert.deepEqual(records.map((record) => record.nonce), [nonceFor(1)], hungMethod);
  }
});

void test("with the daemon unavailable the record keeps the workspace for recovery", async () => {
  const target = world();
  target.herdr.overrides.set("workspace.close", () => {
    throw new HerdrDaemonResponseError("unavailable", "daemon gone");
  });
  await settle(target.time, target.probe.runOnce(1));
  assert.deepEqual(recordedNonces(target.statePath), [{ nonce: nonceFor(1), workspaceId: "w1", closeFailures: 1 }]);
});

void test("a sentinel key value in the pane's text reaches no result and no diagnostic", async () => {
  const target = world();
  target.herdr.paneNoise = `export ANTHROPIC_API_KEY=${SENTINEL}\n`;
  target.herdr.keyStatus = "silent";
  await settle(target.time, target.probe.runOnce(1));
  target.herdr.keyStatus = "present";
  await settle(target.time, target.probe.runOnce(1), target.time.nowMs + ENV_PROBE_CLOSE_MILLISECONDS + 1);
  assert.equal(JSON.stringify([target.probe.current(), target.diagnostics]).includes(SENTINEL), false);
  assert.equal(readFileSync(target.statePath, "utf8").includes(SENTINEL), false);
});

void test("a result from a generation the connector has left is dropped, and the earlier result is kept", async () => {
  const target = world();
  await started(target);
  await settle(target.time, target.probe.settled());
  assert.equal(target.probe.current().anthropicApiKey.status, "present");
  target.herdr.keyStatus = "absent";
  target.herdr.overrides.set("pane.read", () => {
    target.probe.generationChanged(2);
    return { type: "pane_read", read: { text: `${nonceFor(2)}:absent:${nonceFor(2)}`, truncated: false } };
  });
  await settle(target.time, target.probe.runOnce(1), target.time.nowMs + ENV_PROBE_CLOSE_MILLISECONDS + 1);
  assert.equal(target.probe.current().anthropicApiKey.status, "present");
});

void test("Codex launch context stays local and expires with its daemon generation", async () => {
  const target = world({ probeCodex: true });
  const observed = { cwd: HOME, executable: "/opt/codex", codexHome: `${HOME}/.codex`, home: HOME, path: "/opt", shell: "/bin/sh" };
  const frame = (index: number) => {
    const encoded = envProbeCodexFrame(nonceFor(index), observed) ?? assert.fail("Missing context frame");
    return `${encoded.slice(0, -12)}\n${encoded.slice(-12)}\n`;
  };
  target.herdr.paneNoise = frame(1);
  await started(target);
  await settle(target.time, target.probe.settled());
  assert.deepEqual(target.probe.codexContext(), observed);
  assert.deepEqual(target.probe.current().anthropicApiKey, { status: "present" });
  target.herdr.paneNoise = frame(2);
  target.herdr.generation = 2;
  target.probe.generationChanged(2);
  assert.equal(target.probe.codexContext(), undefined);
  target.time.advanceTo(ENV_PROBE_RECONNECT_MIN_MILLISECONDS);
  await settle(target.time, target.probe.settled(), target.time.nowMs + ENV_PROBE_CLOSE_MILLISECONDS);
  assert.deepEqual(target.probe.codexContext(), observed);
  target.probe.stop();
});

void test("two reconnects inside 10 minutes start one probe and never clear a result", async () => {
  const target = world();
  await started(target);
  await settle(target.time, target.probe.settled());
  assert.equal(target.probe.runsStarted, 1);
  target.time.advanceTo(target.time.nowMs + 60_000);
  target.herdr.generation = 2;
  target.probe.generationChanged(2);
  target.herdr.generation = 3;
  target.probe.generationChanged(3);
  await flush();
  assert.equal(target.probe.runsStarted, 1);
  assert.equal(target.probe.current().anthropicApiKey.status, "present");
  target.time.advanceTo(ENV_PROBE_RECONNECT_MIN_MILLISECONDS + 1);
  target.herdr.generation = 4;
  target.probe.generationChanged(4);
  await flush();
  assert.equal(target.probe.runsStarted, 2);
});

void test("generation changes during an unfinished probe start no second probe within 10 minutes of its start", async () => {
  const target = world();
  let changes = 0;
  target.herdr.overrides.set("pane.process_info", () => {
    changes += 1;
    if (changes <= 3) {
      target.herdr.generation = 1 + changes;
      target.probe.generationChanged(target.herdr.generation);
    }
    return QUALIFIED_SHELL;
  });
  await started(target);
  await flush(300);
  await settle(target.time, target.probe.settled());
  assert.equal(target.probe.runsStarted, 1);
  target.time.advanceTo(ENV_PROBE_RECONNECT_MIN_MILLISECONDS - 1);
  target.herdr.generation = 10;
  target.probe.generationChanged(10);
  await flush();
  assert.equal(target.probe.runsStarted, 1);
  target.time.advanceTo(ENV_PROBE_RECONNECT_MIN_MILLISECONDS + 1);
  target.herdr.generation = 11;
  target.probe.generationChanged(11);
  await flush();
  assert.equal(target.probe.runsStarted, 2);
});

const QUALIFIED_SHELL = { type: "pane_process_info", process_info: { shell_pid: 100, foreground_processes: [{ pid: 100, name: "zsh" }] } };

void test("on Windows the probe is gated off: not-qualified and no herdr call", async () => {
  const target = world({ platform: "win32" });
  await started(target);
  assert.deepEqual(target.probe.current(), { anthropicApiKey: { status: "could-not-check", reason: "not-qualified" } });
  assert.deepEqual(target.herdr.calls, []);
});

const windowsOnly = { skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const versionOne = { status: "read", value: { version: "1.2.3" } } as const;

function windowsWorld(context: TestContext, overrides: Partial<WindowsHarnessPort> = {}) {
  // PowerShell reports a CLI by its long path, so an 8.3 short TEMP spelling would not match the expected paths.
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn windows harness ")));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const pane = join(directory, "pane");
  const service = join(directory, "service");
  const privateDirectory = join(directory, "pane-harness-" + nonceFor(1));
  const resultPath = join(privateDirectory, "result.json");
  const readings: WindowsHarnessReading[] = [];
  const protectedDirectories: string[] = [];
  mkdirSync(pane);
  mkdirSync(service);
  const port: WindowsHarnessPort = {
    createPrivateDirectory(path) { mkdirSync(path); protectedDirectories.push(path); return Promise.resolve(); },
    readVersion: () => Promise.resolve(versionOne),
    providedPathCopies: cli => Promise.resolve({
      ...(cli === "codex" ? { winner: join(pane, "codex.cmd") } : {}), searchPath: [service],
    }),
    ...overrides,
  };
  const observer = createWindowsHarnessObserver(port, reading => readings.push(reading));
  const target = world({ directory, platform: "win32", windowsHarness: observer });
  target.herdr.foreground = [{ pid: 100, name: "pwsh.exe" }];
  target.herdr.overrides.set("pane.read", () => ({ type: "pane_read", read: { text: "cairn-history-off\n" } }));
  const paneCodex = join(pane, "codex.ps1");
  const serviceCodex = join(pane, "codex.cmd");
  const paneClaude = join(pane, "claude.exe");
  const paneMuse = join(pane, "muse.exe");
  const paneAgy = join(pane, "agy.exe");
  const olderCodex = join(service, "codex.exe");
  for (const path of [paneClaude, paneCodex, serviceCodex, paneMuse, paneAgy, olderCodex]) writeFileSync(path, "");
  target.herdr.overrides.set("pane.send_input", params => {
    const text = String(params.text);
    target.herdr.typedLines.push(text);
    if (!text.includes("Get-Command")) return { type: "ok" };
    const runDirectory = join(directory, "pane-harness-" + /[0-9a-f]{32}/u.exec(text)?.[0]);
    for (const [cli, path] of [["claude", paneClaude], ["codex", paneCodex]] as const) {
      writeFileSync(join(runDirectory, cli), ["file", path, pane, directory, "", pane, "", "", "", ""].join("\0"), "utf8");
    }
    const metadata = join(runDirectory, "pane.tmp");
    writeFileSync(metadata, [pane, pane, ".EXE;.CMD", "C:\\fake\\shell.exe", "Restricted", "Application", paneMuse, "Application", paneAgy].join("\0"), "utf8");
    renameSync(metadata, join(runDirectory, "pane.txt"));
    return { type: "ok" };
  });
  return { ...target, observer, readings, pane, paneCodex, serviceCodex, olderCodex, paneClaude, privateDirectory, resultPath, protectedDirectories };
}

void test("Windows hourly reading uses a private nonce directory and never reads an environment frame", windowsOnly, async context => {
  const target = windowsWorld(context);
  const system = process.env.SystemRoot;
  assert.ok(system);
  const shell = join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"));
  const runner = systemGitRunner({ ...environment, Path: target.pane + ";" + process.env.PATH }, shell);
  target.herdr.overrides.set("pane.send_input", async params => {
    const text = String(params.text);
    const command = Buffer.from(text, "utf16le").toString("base64");
    const reply = await runner(target.pane, ["-NoProfile", "-ExecutionPolicy", "Restricted", "-EncodedCommand", command], context.signal);
    assert.ok(reply.ok, reply.ok ? undefined : reply.detail);
    const paneText = reply.stdout.toString();
    target.herdr.overrides.set("pane.read", () => ({ type: "pane_read", read: { text: paneText } }));
    return { type: "ok" };
  });
  await started(target);
  await target.probe.settled();
  assert.deepEqual(target.protectedDirectories, [target.privateDirectory]);
  assert.deepEqual(Object.keys(target.readings[0]?.clis ?? {}), ["claude", "codex", "muse", "agy"]);
  const codex = target.readings[0]?.clis.codex.primary;
  assert.equal(codex?.kind === "file" ? codex.path : undefined, target.paneCodex);
  assert.equal(target.readings[0]?.clis.muse.primary.kind, "file");
  assert.equal(target.readings[0]?.clis.agy.primary.kind, "file");
  assert.equal(target.probe.codexContext(), undefined);
  assert.deepEqual(target.probe.current().anthropicApiKey, { status: "could-not-check", reason: "not-qualified" });
  assert.equal(existsSync(target.privateDirectory), false);
});

void test("Windows hourly cmd record keeps the muse and agy macros in their own fields", windowsOnly, async context => {
  for (const [museMacro, agyMacro, expected] of [["1", "", ["non-file", "file"]], ["", "1", ["file", "non-file"]]] as const) {
    const target = windowsWorld(context);
    const runDirectory = target.privateDirectory;
    await target.observer.observe({
      root: dirname(runDirectory), nonce: nonceFor(1), work: Deadline.at(target.observer.workMs, target.time.clock),
      signal: new AbortController().signal, clock: target.time.clock, timer: target.time.timer,
      foregroundShell: () => Promise.resolve("cmd.exe"), read: () => Promise.resolve(""), pause: () => Promise.resolve(),
      send: () => {
        const pane = dirname(target.paneClaude);
        for (const [cli, path] of [["claude", target.paneClaude], ["codex", target.paneCodex]] as const) {
          writeFileSync(join(runDirectory, cli), ["file", path, pane, pane, "", pane, "", "", "END", ""].join("\r\n"), "utf16le");
        }
        writeFileSync(join(runDirectory, "pane.txt"),
          [pane, pane, ".EXE;.CMD", "C:\\fake\\cmd.exe", museMacro, "", agyMacro, "END", ""].join("\r\n"), "utf16le");
        return Promise.resolve();
      },
    });
    const clis = target.readings[0]?.clis;
    assert.deepEqual([clis?.muse.primary.kind, clis?.agy.primary.kind], expected);
  }
});

void test("Windows hourly probe removes the nonce directory when protection fails", windowsOnly, async context => {
  const target = windowsWorld(context, {
    createPrivateDirectory(path) {
      mkdirSync(path);
      return Promise.reject(new Error("Directory protection failed"));
    },
  });
  await started(target);
  await target.probe.settled();
  assert.deepEqual(target.herdr.typedLines, []);
  assert.equal(existsSync(target.privateDirectory), false);
});

void test("Windows hourly metadata wait rejects with the abort reason before the next poll", windowsOnly, async context => {
  const target = windowsWorld(context);
  const controller = new AbortController();
  const paused = Promise.withResolvers<void>();
  const reason = new Error("Probe cancelled");
  const work = Deadline.at(target.observer.workMs, target.time.clock);
  const result = target.observer.observe({
    root: target.directory, nonce: nonceFor(1), work, signal: controller.signal,
    clock: target.time.clock, timer: target.time.timer,
    foregroundShell: () => Promise.resolve("pwsh.exe"), read: () => Promise.resolve("cairn-history-off"), send: () => Promise.resolve(),
    pause: () => new Promise((_resolve, reject) => {
      target.time.timer.setTimeout(() => reject(new Error("Metadata poll elapsed")), work.remainingMs());
      paused.resolve();
    }),
  }).then(() => undefined, (error: unknown) => error);
  await paused.promise;
  target.time.advanceTo(1);
  controller.abort(reason);
  const observed = await Promise.race([result, flush().then(() => undefined)]);
  target.time.advanceTo(work.atMs);
  assert.equal(observed, reason);
});

void test("Windows hourly primaries commit before alternates and a hung copy times out alone", windowsOnly, async context => {
  const hungStarted = Promise.withResolvers<void>();
  const target = windowsWorld(context, {
    async readVersion(path, options) {
      assert.ok(options.budgetMs > 0);
      if (path === target.paneCodex) {
        const expired = new Promise<typeof versionOne | { status: "unknown"; reason: "timed-out" }>(resolve => {
          options.signal.addEventListener("abort", () => resolve({ status: "unknown", reason: "timed-out" }), { once: true });
        });
        hungStarted.resolve();
        return await expired;
      }
      if (path === target.serviceCodex) {
        const result = JSON.parse(readFileSync(target.resultPath, "utf8")) as { status: string; nonce: string };
        assert.deepEqual([result.status, result.nonce], ["primary", nonceFor(1)]);
      }
      return versionOne;
    },
  });
  await started(target);
  await Promise.race([hungStarted.promise, target.probe.settled().then(() => {
    throw new Error("The Windows probe never started the hung copy");
  })]);
  const copyDeadline = target.time.nextDueMs();
  assert.ok(copyDeadline);
  target.time.advanceTo(copyDeadline);
  await target.probe.settled();
  const clis = target.readings[0]?.clis;
  assert.deepEqual(clis?.codex.primary.kind === "file" && clis.codex.primary.version, { status: "unknown", reason: "timed-out" });
  assert.deepEqual(clis?.claude.primary.kind === "file" && clis.claude.primary.version, versionOne);
  assert.deepEqual(target.readings[0]?.service?.codex[0]?.version, versionOne);
  const create = target.herdr.calls.find(call => call.method === "workspace.create");
  assert.ok((create?.deadlineAtMs ?? 0) > ENV_PROBE_WORK_MILLISECONDS);
});

void test("Windows hourly policy refusal leaves the selected script unknown", windowsOnly, async context => {
  const target = windowsWorld(context, {
    readVersion(path, options) {
      if (path !== target.paneCodex) return Promise.resolve(versionOne);
      assert.equal(options.executionPolicy, "Restricted");
      return Promise.resolve({ status: "unknown", reason: "command-failed" });
    },
  });
  await started(target);
  await target.probe.settled();
  const primary = target.readings[0]?.clis.codex.primary;
  assert.ok(primary?.kind === "file");
  assert.equal(primary.path, target.paneCodex);
  assert.deepEqual(primary.version, { status: "unknown", reason: "command-failed" });
});

void test("Windows hourly service copies come from the provided resolver search path", windowsOnly, async context => {
  const target = windowsWorld(context, {
    providedPathCopies() {
      return Promise.resolve({ winner: target.serviceCodex, searchPath: [dirname(target.olderCodex)] });
    },
  });
  await started(target);
  await target.probe.settled();
  const reading = target.readings[0];
  assert.ok(reading);
  const harness = new HarnessProbe({
    moduleDirectory: target.directory, releaseBuild: "unknown", claudeHome: join(target.directory, ".claude"),
    codexHome: join(target.directory, ".codex"), agentConfigOutcomeFile: join(target.directory, "outcome.json"), readVersion: () => Promise.resolve(versionOne),
    routeSources: () => ({ claude: { kind: "none" }, codex: { kind: "none" }, muse: { kind: "none" }, gemini: { kind: "none" } }),
    onDiagnostic: () => undefined,
  });
  context.after(() => harness.stop());
  harness.acceptWindowsPaneReading(reading);
  await harness.refresh();
  assert.deepEqual(harness.sample()?.codex, { ...versionOne, path: target.paneCodex, source: "pane", alternates: [
    { path: target.serviceCodex, origin: "service", version: versionOne },
    { path: target.olderCodex, origin: "service", version: versionOne },
  ] });
});

void test("Windows hourly service scan orders the cmd wrapper ahead of its extensionless shim", windowsOnly, async context => {
  const target = windowsWorld(context, {
    providedPathCopies: cli => Promise.resolve(providedPaths({ found: false, command: cli, detail: "resolver unavailable" })),
  });
  const secondPrefix = dirname(target.olderCodex);
  const providedPaths = providedWindowsHarnessPaths({ Path: `${target.directory};${secondPrefix}`, PathExt: ".CMD;.EXE" });
  const wrapper = join(secondPrefix, "codex.cmd");
  writeFileSync(wrapper, "");
  writeFileSync(join(secondPrefix, "codex"), "");
  await started(target);
  await target.probe.settled();
  assert.equal(target.readings[0]?.service?.codex[0]?.path, wrapper);
});

void test("Windows hourly probe excludes the lookup from PSReadLine and closes a restored workspace", windowsOnly, async context => {
  const target = windowsWorld(context);
  await started(target);
  await target.probe.settled();
  const [setup, lookup] = target.herdr.typedLines;
  assert.match(setup ?? "", /-HistorySaveStyle SaveNothing -AddToHistoryHandler \{ \$false \}/u);
  assert.doesNotMatch(setup ?? "", /Get-Command|[a-f0-9]{32}/u);
  assert.match(lookup ?? "", /Get-Command codex/u);
  assert.equal(target.herdr.workspaces.length, 0);
  const label = envProbeLabel(nonceFor(1));
  target.herdr.workspaces.push({ workspace_id: "restored", label }, { workspace_id: "unrelated", label: "operator" });
  target.herdr.generation = 2;
  target.probe.generationChanged(2);
  await target.probe.settled();
  assert.equal(target.probe.runsStarted, 1);
  assert.deepEqual(target.herdr.workspaces, [{ workspace_id: "unrelated", label: "operator" }]);
});

void test("Windows reconnect closes the oldest restored probe after 76 successful closes", windowsOnly, async context => {
  const target = windowsWorld(context);
  await started(target);
  await target.probe.settled();
  for (let closed = 1; closed < 76; closed += 1) await target.probe.runOnce(1);
  assert.equal(target.herdr.methods().filter(method => method === "workspace.close").length, 76);
  target.herdr.workspaces.push({ workspace_id: "restored-oldest", label: envProbeLabel(nonceFor(1)) });
  target.herdr.generation = 2;
  target.probe.generationChanged(2);
  await target.probe.settled();
  assert.deepEqual(target.herdr.workspaces, []);
});

function seedRecord(statePath: string, probes: ReadonlyArray<Record<string, unknown>>): void {
  writeFileSync(statePath, JSON.stringify({ probes }));
}

void test("after a restart a recorded workspace whose id carries its exact label is closed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cai2048-probe-"));
  seedRecord(join(directory, "env-probe.json"), [{ nonce: nonceFor(90), workspaceId: "w9", closeFailures: 0 }]);
  const target = world({ directory, firstNonce: 1 });
  target.herdr.generation = 5;
  target.probe.generationChanged(5);
  target.herdr.workspaces = [{ workspace_id: "w9", label: envProbeLabel(nonceFor(90)) }];
  await settle(target.time, target.probe.runOnce(5));
  assert.deepEqual(target.herdr.workspaces, []);
  assert.deepEqual(recordedNonces(target.statePath), []);
  assert.deepEqual(target.herdr.calls.find((call) => call.method === "workspace.close")?.params, { workspace_id: "w9" });
  rmSync(directory, { recursive: true, force: true });
});

void test("a recorded id now carrying another label is dropped without closing, and a copied label survives", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cai2048-probe-"));
  seedRecord(join(directory, "env-probe.json"), [
    { nonce: nonceFor(90), workspaceId: "w9", closeFailures: 0 },
    { nonce: nonceFor(91), workspaceId: "w10", closeFailures: 0 },
  ]);
  const target = world({ directory });
  target.herdr.workspaces = [
    // A replacement daemon reused the id for an unrelated workspace.
    { workspace_id: "w9", label: "operator work" },
    { workspace_id: "w10", label: envProbeLabel(nonceFor(91)) },
    // Someone renamed another workspace to the same label.
    { workspace_id: "w11", label: envProbeLabel(nonceFor(91)) },
  ];
  await settle(target.time, target.probe.runOnce(1));
  assert.deepEqual(target.herdr.workspaces, [
    { workspace_id: "w9", label: "operator work" },
    { workspace_id: "w11", label: envProbeLabel(nonceFor(91)) },
  ]);
  assert.deepEqual(recordedNonces(target.statePath), []);
  rmSync(directory, { recursive: true, force: true });
});

void test("a lost create reply is found and closed by its one labelled workspace", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cai2048-probe-"));
  seedRecord(join(directory, "env-probe.json"), [{ nonce: nonceFor(90), closeFailures: 0 }]);
  const target = world({ directory });
  target.herdr.workspaces = [{ workspace_id: "w4", label: envProbeLabel(nonceFor(90)) }];
  await settle(target.time, target.probe.runOnce(1));
  assert.deepEqual(target.herdr.workspaces, []);
  assert.deepEqual(recordedNonces(target.statePath), []);
  rmSync(directory, { recursive: true, force: true });
});

void test("a recorded id that is gone while its label exists once under a new id is closed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cai2048-probe-"));
  seedRecord(join(directory, "env-probe.json"), [{ nonce: nonceFor(90), workspaceId: "w1", closeFailures: 0 }]);
  const target = world({ directory });
  target.herdr.workspaces = [{ workspace_id: "w7", label: envProbeLabel(nonceFor(90)) }];
  await settle(target.time, target.probe.runOnce(1));
  assert.equal(target.herdr.calls.find((call) => call.method === "workspace.close")?.params.workspace_id, "w7");
  assert.deepEqual(recordedNonces(target.statePath), []);
  rmSync(directory, { recursive: true, force: true });
});

void test("an unrelated cairn-env-probe workspace and another instance's nonce survive the sweep", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cai2048-probe-"));
  seedRecord(join(directory, "env-probe.json"), [{ nonce: nonceFor(90), closeFailures: 0 }]);
  const target = world({ directory });
  const survivors = [
    { workspace_id: "w2", label: "cairn-env-probe" },
    { workspace_id: "w3", label: envProbeLabel(nonceFor(55)) },
  ];
  target.herdr.workspaces = [...survivors];
  await settle(target.time, target.probe.runOnce(1));
  assert.deepEqual(target.herdr.workspaces, survivors);
  rmSync(directory, { recursive: true, force: true });
});

void test("recoverWorkspaceJournal recognizes a restarted test terminal when one id still fits and refuses foreign panes", async () => {
  const closed: string[] = [];
  const foreign: Array<readonly [string, string]> = [];
  const diagnostics: string[] = [];
  const workspaces = [
    { workspace_id: "w-restarted", label: "cairn-agent-test-r1-a1b2c3", pane_count: 1 },
    { workspace_id: "w-restored", label: "cairn-agent-test-r2-d4e5f6", pane_count: 1 },
    { workspace_id: "w-preopen", label: "cairn-agent-test-r3-7890ab", pane_count: 1 },
    { workspace_id: "w-swapped", label: "cairn-agent-test-r4-cdef12", pane_count: 1 },
    { workspace_id: "w-two-panes", label: "cairn-agent-test-r5-345678", pane_count: 2 },
    { workspace_id: "w-empty", label: "cairn-agent-test-r6-90abcd", pane_count: 0 },
  ];
  const panes = [
    { workspace_id: "w-restarted", pane_id: "w-restarted:p1", terminal_id: "term-new-after-restart" },
    { workspace_id: "w-restored", pane_id: "w-restored:p9", terminal_id: "term-restored-orig" },
    // Test died before saving IDs; a person split the workspace and closed the original pane.
    { workspace_id: "w-preopen", pane_id: "w-preopen:p2", terminal_id: "term-person-only" },
    { workspace_id: "w-swapped", pane_id: "w-swapped:p9", terminal_id: "term-other" },
    { workspace_id: "w-two-panes", pane_id: "w-two-panes:p1", terminal_id: "term-two-orig" },
    { workspace_id: "w-two-panes", pane_id: "w-two-panes:p2", terminal_id: "term-person" },
  ];
  await recoverWorkspaceJournal({
    records: [
      { label: "cairn-agent-test-r1-a1b2c3", workspaceId: "w-restarted", paneId: "w-restarted:p1", terminalId: "term-before-restart", closeFailures: 0 },
      { label: "cairn-agent-test-r2-d4e5f6", workspaceId: "w-restored", paneId: "w-restored:p1", terminalId: "term-restored-orig", closeFailures: 0 },
      { label: "cairn-agent-test-r3-7890ab", closeFailures: 0 },
      { label: "cairn-agent-test-r4-cdef12", workspaceId: "w-swapped", paneId: "w-swapped:p1", terminalId: "term-swapped-orig", closeFailures: 0 },
      { label: "cairn-agent-test-r5-345678", workspaceId: "w-two-panes", paneId: "w-two-panes:p1", terminalId: "term-two-orig", closeFailures: 0 },
      { label: "cairn-agent-test-r6-90abcd", workspaceId: "w-empty", paneId: "w-empty:p1", terminalId: "term-empty-orig", closeFailures: 0 },
    ],
    call: (method, params) => {
      if (method === "workspace.list") {
        return Promise.resolve({ workspaces });
      }
      if (method === "pane.list") {
        return Promise.resolve({ panes });
      }
      if (method === "workspace.close") {
        closed.push(String(params.workspace_id));
        return Promise.resolve({ type: "ok" });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
    checkForeignPanes: true,
    onDiagnostic: (message) => {
      diagnostics.push(message);
    },
    onDropped: () => undefined,
    onClosed: () => undefined,
    onCloseFailed: () => undefined,
    onForeignPane: (record, workspaceId) => {
      foreign.push([record.label, workspaceId]);
    },
    subject: "agent test journal",
  });
  assert.deepEqual(closed, ["w-restarted", "w-restored"]);
  assert.deepEqual(foreign, [
    ["cairn-agent-test-r3-7890ab", "w-preopen"],
    ["cairn-agent-test-r4-cdef12", "w-swapped"],
    ["cairn-agent-test-r5-345678", "w-two-panes"],
    ["cairn-agent-test-r6-90abcd", "w-empty"],
  ]);
  assert.ok(diagnostics.some((line) => line.includes("w-preopen") && line.includes("no recorded pane or terminal id")));
  // @ts-expect-error checkForeignPanes must be chosen explicitly by every caller.
  const missingChoice: Parameters<typeof recoverWorkspaceJournal>[0] = {
    records: [],
    call: () => Promise.resolve({}),
    onDiagnostic: () => undefined,
    onDropped: () => undefined,
    onClosed: () => undefined,
    onCloseFailed: () => undefined,
    subject: "agent test journal",
  };
  void missingChoice;
});

void test("recoverWorkspaceJournal reports a renamed workspace separately without closing or dropping it", async () => {
  const closed: string[] = [];
  const dropped: string[] = [];
  const renamed: Array<readonly [string, string]> = [];
  await recoverWorkspaceJournal({
    records: [
      { label: "cairn-agent-test-rename-1", workspaceId: "w-renamed", paneId: "w-renamed:p1", terminalId: "term-1", closeFailures: 0 },
    ],
    call: (method, params) => {
      if (method === "workspace.list") {
        return Promise.resolve({ workspaces: [{ workspace_id: "w-renamed", label: "person renamed this", pane_count: 1 }] });
      }
      if (method === "workspace.close") {
        closed.push(String(params.workspace_id));
        return Promise.resolve({ type: "ok" });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
    checkForeignPanes: true,
    onDiagnostic: () => undefined,
    onDropped: (record) => {
      dropped.push(record.label);
    },
    onRenamed: (record, workspaceId) => {
      renamed.push([record.label, workspaceId]);
    },
    onClosed: () => undefined,
    onCloseFailed: () => undefined,
    subject: "agent test journal",
  });
  assert.deepEqual(closed, []);
  assert.deepEqual(dropped, []);
  assert.deepEqual(renamed, [["cairn-agent-test-rename-1", "w-renamed"]]);
});

void test("recoverWorkspaceJournal re-reads workspaces and panes directly before each close", async () => {
  const calls: string[] = [];
  const closed: string[] = [];
  const foreign: string[] = [];
  let secondPaneAdded = false;
  await recoverWorkspaceJournal({
    records: [
      { label: "cairn-agent-test-first", workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1", closeFailures: 0 },
      { label: "cairn-agent-test-second", workspaceId: "w2", paneId: "w2:p1", terminalId: "term-2", closeFailures: 0 },
    ],
    call: (method, params) => {
      calls.push(method);
      if (method === "workspace.list") {
        return Promise.resolve({
          workspaces: [
            { workspace_id: "w1", label: "cairn-agent-test-first", pane_count: 1 },
            { workspace_id: "w2", label: "cairn-agent-test-second", pane_count: secondPaneAdded ? 2 : 1 },
          ],
        });
      }
      if (method === "pane.list") {
        return Promise.resolve({
          panes: [
            { workspace_id: "w1", pane_id: "w1:p1", terminal_id: "term-1" },
            { workspace_id: "w2", pane_id: "w2:p1", terminal_id: "term-2" },
            ...(secondPaneAdded ? [{ workspace_id: "w2", pane_id: "w2:p2", terminal_id: "term-person" }] : []),
          ],
        });
      }
      if (method === "workspace.close") {
        const workspaceId = String(params.workspace_id);
        closed.push(workspaceId);
        if (workspaceId === "w1") {
          secondPaneAdded = true;
        }
        return Promise.resolve({ type: "ok" });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
    checkForeignPanes: true,
    onDiagnostic: () => undefined,
    onDropped: () => undefined,
    onClosed: () => undefined,
    onCloseFailed: () => undefined,
    onForeignPane: (_record, workspaceId) => {
      foreign.push(workspaceId);
    },
    subject: "agent test journal",
  });
  assert.deepEqual(closed, ["w1"]);
  assert.deepEqual(foreign, ["w2"]);
  assert.deepEqual(calls, [
    "workspace.list",
    "workspace.list",
    "pane.list",
    "workspace.close",
    "workspace.list",
    "pane.list",
  ]);
});

void test("EnvironmentProbe runs onAfterProbe after the check with its own deadline and stops it on stop", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cai8420-after-probe-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  let probeStatusAtSweepStart: string | undefined;
  let sweepRemainingMs = 0;
  let sweepStopped = false;
  let sweepStartedResolve: (() => void) | undefined;
  const sweepStarted = new Promise<void>((resolve) => {
    sweepStartedResolve = resolve;
  });
  const target = world({
    directory,
    onAfterProbe: async (daemon, generation, deadline) => {
      probeStatusAtSweepStart = target.probe.current().anthropicApiKey.status;
      sweepRemainingMs = deadline.remainingMs();
      sweepStartedResolve?.();
      try {
        await daemon.request("workspace.list", {}, "workspace_list", { deadline, expectedGeneration: generation });
      } catch (error: unknown) {
        sweepStopped = true;
        throw error;
      }
    },
  });
  target.herdr.overrides.set("pane.read", () => {
    target.time.advanceTo(10_000);
    const typed = target.herdr.typedLines.at(-1) ?? "";
    const nonce = /[a-f0-9]{32}/u.exec(typed)?.[0] ?? "";
    return { type: "pane_read", read: { text: `% ${typed}\n${nonce}:present:${nonce}\n% `, truncated: false } };
  });
  target.herdr.overrides.set("workspace.list", () => new Promise(() => undefined));
  await started(target);
  await sweepStarted;
  assert.equal(probeStatusAtSweepStart, "present");
  assert.equal(sweepRemainingMs, ENV_PROBE_WORK_MILLISECONDS);
  target.probe.stop();
  await settle(target.time, target.probe.settled(), 10_001);
  assert.equal(sweepStopped, true);
  assert.deepEqual(target.diagnostics, []);
});
