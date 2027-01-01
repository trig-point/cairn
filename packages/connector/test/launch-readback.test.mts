import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

import { OTHER_ARGUMENTS_ENTRY } from "@cairn/contract";
import { parseRawFeedEvent, type RawAgentSnapshot, type RawFeedEvent } from "@cairn/contract/fleet";

import type { ProcessReading } from "../src/agent-identity-binder.ts";
import { createPaneReaders } from "../src/agent-readings.ts";
import { gatewayRouteDirectories } from "../src/model-gateway/launch-route.ts";
import { claudeProjectDirectoryName, readClaudeSessionLaunch, readClaudeSessionVersion } from "../src/claude-session-launch.ts";
import { findClaudeSessionPath } from "../src/transcript/claude/file-reader.ts";
import { LaunchReadback, harnessArgv, parseLaunchArgv, readLegacyLaunchSettings, relaunchOtherFlags } from "../src/launch-readback.ts";
import { museLaunchFold, museSessionLaunchReader, readMuseSessionVersion } from "../src/muse-session-launch.ts";

// Replies captured from `herdr pane process-info` on 2026-09-24: the Mac lanes and the Windows
// web-spawned panes. The socket fixture records the same call over the daemon socket the connector uses.
function capturedProcessInfo(fixture: string): unknown {
  const reply = JSON.parse(readFileSync(new URL(`fixtures/${fixture}`, import.meta.url), "utf8")) as {
    result: { process_info: unknown };
  };
  return reply.result.process_info;
}

function capturedArgv(fixture: string): readonly string[] {
  const argv = harnessArgv(capturedProcessInfo(fixture));
  assert.ok(argv !== undefined, `${fixture} names no group leader`);
  return argv;
}

void test("the group leader is the harness even when its name is a version number", () => {
  const argv = capturedArgv("process-info-mac-claude-cli.json");
  assert.ok(argv[0]?.endsWith("/claude/versions/2.1.282"), argv[0]);
  assert.equal(argv[1], "--model");
});

void test("a Mac Claude lane reads model and effort out of its --settings JSON", () => {
  assert.deepEqual(parseLaunchArgv("claude", capturedArgv("process-info-mac-claude-cli.json")), {
    model: "claude-opus-5-5",
    effort: "medium",
  });
});

void test("a Windows Claude pane reads the --model and --effort flags", () => {
  assert.deepEqual(parseLaunchArgv("claude", capturedArgv("process-info-windows-claude-cli.json")), {
    model: "claude-opus-5-5",
    effort: "high",
  });
});

void test("a Mac codex lane reads -m and -c model_reasoning_effort through its node wrapper", () => {
  assert.deepEqual(parseLaunchArgv("codex", capturedArgv("process-info-mac-codex-cli.json")), {
    model: "gpt-6-luna",
    effort: "max",
  });
});

void test("a Windows codex pane's mcp_servers overrides do not reach model or effort", () => {
  assert.deepEqual(parseLaunchArgv("codex", capturedArgv("process-info-windows-codex-cli.json")), {
    model: "gpt-6-luna",
    effort: "max",
  });
});

function lane(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: "term_lane",
    agent_status: "working",
    pane_id: "w1WC:p1",
    workspace_id: "w1WC",
    name: "cairn-web-cai-1925",
    agent: "claude",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-first" },
    ...overrides,
  };
}

function agentsOf(event: RawFeedEvent): readonly RawAgentSnapshot[] {
  assert.equal(event.event, "agent.list");
  return event.event === "agent.list" ? event.agents : [];
}

function socketReader(): { reads: string[]; readProcessInfo: (paneId: string) => Promise<unknown> } {
  const reads: string[] = [];
  return {
    reads,
    readProcessInfo: (paneId) => {
      reads.push(paneId);
      return Promise.resolve(capturedProcessInfo("process-info-mac-claude-socket.json"));
    },
  };
}

void test("a pane is read once per session, and a later session in the same pane is read again", async () => {
  const reader = socketReader();
  const readback = new LaunchReadback({ readProcessInfo: reader.readProcessInfo });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane()] };

  assert.equal(agentsOf(readback.apply(list))[0]?.observed_launch, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(agentsOf(readback.apply(list))[0]?.observed_launch, {
    source: "observed",
    model: "claude-opus-5-5",
    effort: "medium",
    otherFlags: ["--settings"],
  });
  readback.apply(list);
  assert.deepEqual(reader.reads, ["w1WC:p1"]);

  const nextOccupant = lane({
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-second" },
  });
  assert.equal(agentsOf(readback.apply({ event: "agent.list", agents: [nextOccupant] }))[0]?.observed_launch, undefined);
  assert.deepEqual(reader.reads, ["w1WC:p1", "w1WC:p1"]);
});

const EDGE_ARGV_TAILS: readonly (readonly string[])[] = [
  ["--model", ""],
  ["--model="],
  ["--model", "--effort", "high"],
  ["--model", "m".repeat(129)],
];

void test("whatever the connector attaches to a list, the sidecar's uplink parser accepts", async () => {
  const captured = [
    "process-info-mac-claude-cli.json",
    "process-info-mac-claude-socket.json",
    "process-info-mac-codex-cli.json",
    "process-info-windows-codex-cli.json",
    "process-info-windows-claude-cli.json",
  ].map((fixture) => capturedProcessInfo(fixture) as Record<string, unknown>);
  const leaderOf = (info: Record<string, unknown>): Record<string, unknown> =>
    (info.foreground_processes as Record<string, unknown>[])
      .find((candidate) => candidate.pid === info.foreground_process_group_id) ?? {};
  const edgeCases = EDGE_ARGV_TAILS.map((tail) => {
    const info = captured[0] ?? {};
    const leader = leaderOf(info);
    const argv = [...(leader.argv as string[]).slice(0, 1), ...tail];
    return { ...info, foreground_processes: [{ ...leader, argv }] };
  });
  for (const [index, info] of [...captured, ...edgeCases].entries()) {
    const agentKind = String(leaderOf(info).argv).includes("codex") ? "codex" : "claude";
    const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(info) });
    const list: RawFeedEvent = { event: "agent.list", agents: [lane({ agent: agentKind })] };
    readback.apply(list);
    await new Promise((resolve) => setImmediate(resolve));
    const attached = readback.apply(list);
    assert.ok(agentsOf(attached)[0]?.observed_launch !== undefined, `case ${index} attached nothing`);
    assert.doesNotThrow(() => parseRawFeedEvent(JSON.parse(JSON.stringify(attached))), `case ${index}`);
  }
});

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (error: Error) => void } {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<unknown>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

void test("a stale read that settles after its occupant left and returned cannot overwrite the newer read", async () => {
  const reads = [deferred(), deferred()];
  let readIndex = 0;
  const readback = new LaunchReadback({ readProcessInfo: () => reads[readIndex++]?.promise ?? Promise.reject(new Error("extra read")) });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane()] };

  readback.apply(list);
  readback.apply({ event: "agent.list", agents: [] });
  readback.apply(list);
  reads[0]?.resolve(capturedProcessInfo("process-info-mac-claude-cli.json"));
  await settle();
  reads[1]?.resolve(capturedProcessInfo("process-info-windows-claude-cli.json"));
  await settle();

  assert.deepEqual(agentsOf(readback.apply(list))[0]?.observed_launch, {
    source: "observed",
    model: "claude-opus-5-5",
    effort: "high",
    otherFlags: [],
  });
});

void test("a stale read that fails after its occupant returned leaves the newer read in flight", async () => {
  const reads = [deferred(), deferred()];
  let readIndex = 0;
  const readback = new LaunchReadback({
    readProcessInfo: () => reads[readIndex++]?.promise ?? Promise.reject(new Error("extra read")),
    onDiagnostic: () => undefined,
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane()] };

  readback.apply(list);
  readback.apply({ event: "agent.list", agents: [] });
  readback.apply(list);
  reads[0]?.reject(new Error("pane_not_found"));
  await settle();
  readback.apply(list);
  assert.equal(readIndex, 2, "the newer read was dropped and a third one started");

  reads[1]?.resolve(capturedProcessInfo("process-info-windows-claude-cli.json"));
  await settle();
  assert.equal(agentsOf(readback.apply(list))[0]?.observed_launch?.effort, "high");
});

// claude-cairn-orch as the daemon served it on 2026-10-05, trimmed to the harness and one sibling:
// resumed with `--resume <id>`, so its argv names no model.
const RESUMED_SESSION = "9ef52fe5-10a3-4b13-8210-98d751d676fa";
// Read from the capture rather than written out, so no home path sits in the test.
const RESUMED_HARNESS_CWD = ((): string => {
  const info = capturedProcessInfo("process-info-mac-claude-resume.json") as {
    foreground_process_group_id: number;
    foreground_processes: { pid: number; cwd: string }[];
  };
  return info.foreground_processes.find((entry) => entry.pid === info.foreground_process_group_id)?.cwd ?? "";
})();

function resumedOrchestrator(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return lane({
    pane_id: "wM4:pC4",
    name: "claude-cairn-orch",
    cwd: "/pane/cwd",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: RESUMED_SESSION },
    ...overrides,
  });
}

type SessionRead = Readonly<{ sessionId: string; cwd: string }>;

void test("a resumed Claude orchestrator with no --model takes its model from its session file", async () => {
  const sessionReads: SessionRead[] = [];
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve(capturedProcessInfo("process-info-mac-claude-resume.json")),
    readSessionLaunch: (target) => {
      sessionReads.push(target);
      return Promise.resolve({ model: "claude-opus-5-5", effort: "high" });
    },
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [resumedOrchestrator()] };

  readback.apply(list);
  await settle();
  await settle();
  const attached = readback.apply(list);
  assert.deepEqual(agentsOf(attached)[0]?.observed_launch, {
    source: "observed",
    model: "claude-opus-5-5",
    effort: "high",
    otherFlags: [],
  });
  assert.doesNotThrow(() => parseRawFeedEvent(JSON.parse(JSON.stringify(attached))));
  // The harness's own cwd from the process info outranks the pane's.
  assert.ok(RESUMED_HARNESS_CWD.length > 0, "the capture names the harness's cwd");
  assert.deepEqual(sessionReads, [{ sessionId: RESUMED_SESSION, cwd: RESUMED_HARNESS_CWD }]);
  readback.apply(list);
  await settle();
  assert.equal(sessionReads.length, 1, "a settled model is not read again");
});

void test("a session with no answer yet is looked at again on the next list until a model appears", async () => {
  const answers = [{}, { effort: "high" as const }, { model: "claude-opus-5-5", effort: "high" as const }];
  let sessionReads = 0;
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve(capturedProcessInfo("process-info-mac-claude-resume.json")),
    readSessionLaunch: () => Promise.resolve(answers[sessionReads++] ?? {}),
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [resumedOrchestrator()] };
  const readNext = async (): Promise<RawAgentSnapshot | undefined> => {
    const shown = agentsOf(readback.apply(list))[0];
    await settle();
    await settle();
    return shown;
  };

  assert.equal((await readNext())?.observed_launch, undefined);
  assert.deepEqual((await readNext())?.observed_launch, { source: "observed", otherFlags: [] });
  assert.deepEqual((await readNext())?.observed_launch, { source: "observed", effort: "high", otherFlags: [] });
  assert.deepEqual((await readNext())?.observed_launch, { source: "observed", model: "claude-opus-5-5", effort: "high", otherFlags: [] });
  await readNext();
  assert.equal(sessionReads, 3);
});

const CLAUDE_BINARY = "/opt/claude/versions/2.1.295";

void test("the flags a relaunch would not rebuild are named, and a launch route's settings file is not", () => {
  assert.deepEqual(relaunchOtherFlags("claude", capturedArgv("process-info-windows-claude-cli.json")), []);
  assert.deepEqual(relaunchOtherFlags("claude", capturedArgv("process-info-mac-claude-cli.json")), ["--settings"]);
  assert.deepEqual(relaunchOtherFlags("claude", capturedArgv("process-info-mac-claude-resume.json")), []);
  assert.deepEqual(relaunchOtherFlags("claude", [CLAUDE_BINARY, "--settings", "/routes/claude.json"], ["/routes"]), []);
  assert.equal(relaunchOtherFlags("codex", capturedArgv("process-info-mac-codex-cli.json")), undefined);
});

void test("session and permission flags are rebuilt in either spelling, and no value or unlisted token is ever named", () => {
  assert.deepEqual(relaunchOtherFlags("claude", [
    CLAUDE_BINARY, "--resume", "c67c2421-4c47-42ef-b73d-a7566dd5cb1b", "--dangerously-skip-permissions",
    "--permission-mode=acceptEdits", "--session-id", "0d4e", "--add-dir", "/work/other", "/work/third",
    "--mcp-config=/secrets/mcp.json", "-n", "lane", "fix the build",
  ]), ["--add-dir", "--mcp-config", "-n", OTHER_ARGUMENTS_ENTRY]);
  assert.deepEqual(relaunchOtherFlags("claude", [CLAUDE_BINARY, "-c", "--model=opus", "--effort", "high"]), []);
  assert.deepEqual(
    relaunchOtherFlags("claude", [CLAUDE_BINARY, "--brand-new-flag", "test-credential-value", "--verbose", "--verbose"]),
    ["--verbose", OTHER_ARGUMENTS_ENTRY],
  );
  assert.deepEqual(relaunchOtherFlags("claude", [CLAUDE_BINARY, "--resume", "--verbose"]), ["--verbose"]);
});

void test("an own settings file is listed and a route file is not, on a POSIX path and on a Windows path", () => {
  const listed = (value: string, platform: NodeJS.Platform, cairnSettings: readonly string[]) =>
    relaunchOtherFlags("claude", [CLAUDE_BINARY, "--settings", value], cairnSettings, platform);
  const posixOwn = ["/state/gateway-routes", "/routes/operator.json"];
  assert.deepEqual(listed("/state/gateway-routes/lane.json", "linux", posixOwn), []);
  assert.deepEqual(listed("/routes/operator.json", "linux", posixOwn), []);
  assert.deepEqual(listed("/work/mine.json", "linux", posixOwn), ["--settings"]);
  assert.deepEqual(listed("/state/gateway-routes-mine/lane.json", "linux", posixOwn), ["--settings"]);
  assert.deepEqual(listed("/State/gateway-routes/lane.json", "linux", posixOwn), ["--settings"]);
  assert.deepEqual(listed("gateway-routes/lane.json", "linux", [process.cwd()]), ["--settings"]);
  const windowsOwn = ["C:\\state\\gateway-routes"];
  assert.deepEqual(listed("c:/State/Gateway-Routes/lane.json", "win32", windowsOwn), []);
  assert.deepEqual(listed("C:\\work\\mine.json", "win32", windowsOwn), ["--settings"]);
});

void test("the pane readers stamp the home folder and leave out only Cairn's settings files", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-pane-readers-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(join(project, ".git"), { recursive: true });
  const operatorFile = join(root, "operator.json");
  const read = async (cwd: string, settingsFile: string, spawnRoot: Readonly<{ path: string | undefined }> = { path: homedir() }) => {
    const { launchReadback } = createPaneReaders({
      transcript: { claudeHome: join(root, "claude") } as Parameters<typeof createPaneReaders>[0]["transcript"],
      stateRoot: join(root, "state"), nodeId: "node", spawnRoot: spawnRoot.path,
      agentRoutes: { claude: { label: "Route", settingsFile: operatorFile } },
      claudeReader: { readLive: () => Promise.resolve({}) }, openMask: undefined, codexServer: undefined, claudeProcesses: undefined,
      readProcessInfo: () => Promise.resolve({ pane_id: "w1WC:p1", shell_pid: 1, foreground_process_group_id: 100,
        foreground_processes: [{ pid: 100, name: "claude", argv0: "claude", argv: ["claude", "--settings", settingsFile], cwd }] }),
      onDiagnostic: () => undefined,
      readMuse: false,
    });
    const list: RawFeedEvent = { event: "agent.list", agents: [lane({ cwd })] };
    launchReadback.apply(list);
    let observed: RawAgentSnapshot["observed_launch"];
    while (observed === undefined) {
      await settle();
      observed = agentsOf(launchReadback.apply(list))[0]?.observed_launch;
    }
    return observed;
  };
  const home = await read(homedir(), join(root, "state", "claude-settings", "a.json"));
  assert.equal(home?.homeFolder, true);
  assert.deepEqual(home.otherFlags, []);
  const elsewhere = await read(project, join(root, "mine.json"));
  assert.equal(elsewhere?.homeFolder, undefined);
  assert.deepEqual(elsewhere?.otherFlags, ["--settings"]);
  assert.deepEqual((await read(project, operatorFile))?.otherFlags, []);
  assert.deepEqual((await read(project, join(root, "state", "gateway-routes", "a.json")))?.otherFlags, []);
  const profileRoutes = gatewayRouteDirectories(join(root, "state")).profile;
  assert.deepEqual((await read(project, join(profileRoutes, "a.json")))?.otherFlags, []);
  const unrooted = await read(homedir(), operatorFile, { path: undefined });
  assert.equal(unrooted?.homeFolder, undefined);
});

const SECRET_SETTINGS_ARGV = ["claude", "--settings", "{\"env\":{\"ANTHROPIC_API_KEY\":\"test-credential-value\"}}"] as const;

void test("an inline --settings object never reaches the uplink frame, only the flag's name", async () => {
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve({
      pane_id: "w1WC:p1",
      shell_pid: 1,
      foreground_process_group_id: 100,
      foreground_processes: [{ pid: 100, name: "claude", argv0: "claude", argv: [...SECRET_SETTINGS_ARGV], cwd: "/work" }],
    }),
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane()] };
  readback.apply(list);
  await new Promise((resolve) => setImmediate(resolve));
  const stamped = readback.apply(list);
  const frame = JSON.stringify(stamped);
  for (const secret of ["test-credential-value", "ANTHROPIC_API_KEY", "\"env\""]) {
    assert.equal(frame.includes(secret), false, `the frame carries ${secret}: ${frame}`);
  }
  assert.deepEqual(agentsOf(parseRawFeedEvent(stamped))[0]?.observed_launch?.otherFlags, ["--settings"]);
});

void test("launch readback identifies a Claude profile without forwarding its paths", async () => {
  const pin = `/fixture/claude-agent-profiles/${"a".repeat(64)}/${"b".repeat(64)}/plugin`;
  const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(
    handStartedProcessInfo(["--plugin-dir", pin, "--settings", "/fixture/claude-settings.json"]),
  ) });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane()] };
  readback.apply(list);
  await new Promise(resolve => setImmediate(resolve));
  const stamped = readback.apply(list);
  assert.equal(JSON.stringify(stamped).includes("/fixture"), false);
  assert.equal(agentsOf(parseRawFeedEvent(stamped))[0]?.observed_launch?.profilePinned, true);
});

void test("a muse argv yields no launch values, never codex's spellings (CAI-2673)", () => {
  assert.deepEqual(parseLaunchArgv("muse", ["muse", "-m", "muse-wonder-full-1.0", "-c", "model_reasoning_effort=high"]), {});
});

// The resumed capture with its harness argv swapped for a hand-started one, such as `claude --model sonnet`.
function handStartedProcessInfo(launchArguments: readonly string[]): unknown {
  const info = capturedProcessInfo("process-info-mac-claude-resume.json") as {
    foreground_process_group_id: number;
    foreground_processes: { pid: number; argv: string[] }[];
  };
  return {
    ...info,
    foreground_processes: info.foreground_processes.map((entry) =>
      entry.pid === info.foreground_process_group_id ? { ...entry, argv: [CLAUDE_BINARY, ...launchArguments] } : entry),
  };
}

type SettingsRead = Readonly<{ cwd: string | undefined; settingsFile: string | undefined; model: string | undefined }>;

type LaunchValues = Readonly<{ model?: string; effort?: "low" | "medium" | "high" | "xhigh" | "max" }>;

type HandStartedOptions = Readonly<{
  launchArguments: readonly string[];
  transcript: readonly LaunchValues[];
  settings?: LaunchValues;
}>;

function handStartedReadback(options: HandStartedOptions): {
  readback: LaunchReadback;
  settingsReads: SettingsRead[];
  transcriptReads: () => number;
} {
  const settingsReads: SettingsRead[] = [];
  let transcriptReads = 0;
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve(handStartedProcessInfo(options.launchArguments)),
    readSessionLaunch: () => {
      const answer = options.transcript[Math.min(transcriptReads, options.transcript.length - 1)] ?? {};
      transcriptReads += 1;
      return Promise.resolve(answer);
    },
    readSettingsLaunch: (target: SettingsRead) => {
      settingsReads.push(target);
      return Promise.resolve(options.settings ?? {});
    },
  });
  return { readback, settingsReads, transcriptReads: () => transcriptReads };
}

async function observedAfterRead(readback: LaunchReadback): Promise<RawAgentSnapshot["observed_launch"]> {
  const list: RawFeedEvent = { event: "agent.list", agents: [resumedOrchestrator()] };
  readback.apply(list);
  for (let round = 0; round < 6; round += 1) {
    await settle();
  }
  return agentsOf(readback.apply(list))[0]?.observed_launch;
}

void test("a Claude agent started as --model sonnet shows the model and effort its transcript answered with", async () => {
  const { readback } = handStartedReadback({
    launchArguments: ["--model", "sonnet"],
    transcript: [{ model: "claude-sonnet-5-5", effort: "high" }],
    settings: { effort: "medium" },
  });
  assert.deepEqual(await observedAfterRead(readback), {
    source: "observed",
    model: "claude-sonnet-5-5",
    effort: "high",
    otherFlags: [],
  });
});

void test("with no model anywhere else, the settings files name the model", async () => {
  const { readback } = handStartedReadback({
    launchArguments: [],
    transcript: [{}],
    settings: { model: "opus", effort: "high" },
  });
  const observed = await observedAfterRead(readback);
  assert.equal(observed?.model, "opus");
  assert.equal(observed?.effort, "high");
});

void test("a settings effort shown before the first answer is replaced once the transcript answers, then the read settles", async () => {
  const { readback, transcriptReads } = handStartedReadback({
    launchArguments: ["--model", "sonnet"],
    transcript: [{}, { model: "claude-sonnet-5-5", effort: "high" }],
    settings: { effort: "medium" },
  });
  const first = await observedAfterRead(readback);
  assert.equal(first?.model, "sonnet");
  assert.equal(first?.effort, "medium");
  const second = await observedAfterRead(readback);
  assert.equal(second?.model, "claude-sonnet-5-5");
  assert.equal(second?.effort, "high");
  await observedAfterRead(readback);
  assert.equal(transcriptReads(), 2, "a transcript answer settles the read");
});

void test("parseLaunchArgv reads gemini model, effort, and inline settings flags", () => {
  assert.deepEqual(
    parseLaunchArgv("gemini", ["agy", "--model", "neon", "--effort", "xhigh", "--dangerously-skip-permissions"]),
    { model: "neon", effort: "xhigh" },
  );
  assert.deepEqual(
    parseLaunchArgv("gemini", ["agy", "--model=gemini-4-neon-high"]),
    { model: "gemini-4-neon", effort: "high" },
  );
  assert.deepEqual(
    parseLaunchArgv("gemini", ["agy", "--settings", JSON.stringify({ model: "Gemini 4 Neon (XHigh)" })]),
    { model: "gemini-4-neon", effort: "xhigh" },
  );
});

void test("gemini LaunchReadback reads settings before the first answer and updates when the transcript version changes", async () => {
  let version = "absent";
  let transcriptAnswer: LaunchValues = {};
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve({
      pane_id: "pane-g",
      shell_pid: 1,
      foreground_process_group_id: 200,
      foreground_processes: [{
        pid: 200,
        name: "agy.exe",
        argv0: "agy.exe",
        argv: ["agy.exe", "--dangerously-skip-permissions", "--conversation", "02c4728f-ed12-48d3-a594-12a7e4beaf48"],
        cwd: "C:\\work\\cairn",
      }],
    }),
    readGeminiSessionVersion: () => Promise.resolve(version),
    readGeminiSessionLaunch: () => Promise.resolve(transcriptAnswer),
    readGeminiSettingsLaunch: () => Promise.resolve({ model: "gemini-4-neon", effort: "xhigh" }),
  });
  const list: RawFeedEvent = {
    event: "agent.list",
    agents: [lane({
      pane_id: "pane-g",
      agent: "agy",
      agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: "02c4728f-ed12-48d3-a594-12a7e4beaf48" },
    })],
  };
  readback.apply(list);
  for (let round = 0; round < 6; round += 1) await settle();
  const fromSettings = agentsOf(readback.apply(list))[0]?.observed_launch;
  assert.deepEqual(fromSettings, { source: "observed", model: "gemini-4-neon", effort: "xhigh" });
  for (let round = 0; round < 6; round += 1) await settle();

  version = "4096:1700000001000";
  transcriptAnswer = { model: "gemini-4-neon", effort: "high" };
  readback.apply(list);
  for (let round = 0; round < 6; round += 1) await settle();
  const fromTranscript = agentsOf(readback.apply(list))[0]?.observed_launch;
  assert.deepEqual(fromTranscript, { source: "observed", model: "gemini-4-neon", effort: "high" });
  assert.deepEqual(agentsOf(readback.apply(list))[0]?.live_launch, { model: "gemini-4-neon", effort: "high" });
});

void test("Gemini reads the process start once per terminal and PID", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  let pid = 200;
  let version = 0;
  let startKnown = false;
  const birthReads: number[] = [];
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve({
      shell_pid: 1, foreground_process_group_id: pid, foreground_processes: [{ pid, argv: ["agy"] }],
    }),
    readGeminiSessionVersion: () => Promise.resolve(String(version)),
    readGeminiSessionLaunch: () => Promise.resolve({ model: "gemini-test-" + version }),
    readProcessStartedAt: (processId) => {
      birthReads.push(processId);
      return Promise.resolve(startKnown ? 1_000 : undefined);
    },
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane({ agent: "agy",
    agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: "conversation" } })] };
  const readNext = async () => {
    version += 1;
    const model = "gemini-test-" + version;
    while (agentsOf(readback.apply(list))[0]?.observed_launch?.model !== model) await settle();
  };
  readback.apply(list);
  await settle();
  assert.equal(agentsOf(readback.apply(list))[0]?.observed_launch?.model, undefined);
  startKnown = true;
  await readNext();
  assert.deepEqual(birthReads, [200, 200]);
  birthReads.length = 0;
  await readNext();
  await readNext();
  assert.deepEqual(birthReads, []);
  pid = 201;
  await readNext();
  assert.deepEqual(birthReads, [201]);
  readback.apply({ event: "agent.list", agents: [] });
  await readNext();
  assert.deepEqual(birthReads, [201, 201]);
});

void test("a gemini legacy readback reads the --conversation that follows a --settings file path", () => {
  const sessionId = "6f0c2c1e-5b1a-4c7d-9e2f-3a4b5c6d7e8f";
  const processInfo = { pane_id: "w1:p1", shell_pid: 4242, foreground_process_group_id: 5150,
    foreground_processes: [{ pid: 5150, argv: ["/opt/agy/bin/agy", "--model", "gemini-4-neon-high", "--dangerously-skip-permissions",
      "--settings", "/state/agy-settings.json", "--conversation", sessionId] }] };
  assert.deepEqual(readLegacyLaunchSettings("gemini", processInfo, { paneId: "w1:p1", sessionId }), { permissionMode: "bypass" });
});

function processInfoIn(cwd: string): unknown {
  return { foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: "claude", argv: ["claude"], cwd }] };
}

void test("a Windows process folder with a separator at its end gives the model and effort of the transcript", async (context) => {
  const claudeHome = await mkdtemp(join(tmpdir(), "cairn-launch-folder-"));
  context.after(() => rm(claudeHome, { recursive: true, force: true }));
  const project = join(claudeHome, "projects", claudeProjectDirectoryName("E:\\Developer\\cairn"));
  await mkdir(project, { recursive: true });
  await writeFile(join(project, `${RESUMED_SESSION}.jsonl`),
    `${JSON.stringify({ type: "assistant", effort: "high", message: { model: "claude-opus-4-1" } })}\n`);
  let answered: Promise<unknown> = Promise.resolve();
  const readback = new LaunchReadback({
    platform: "win32",
    readProcessInfo: () => Promise.resolve(processInfoIn("E:\\Developer\\cairn\\")),
    readSessionLaunch: (target) => {
      const reading = readClaudeSessionLaunch(target, { claudeHome });
      answered = reading;
      return reading;
    },
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [resumedOrchestrator()] };
  readback.apply(list);
  await settle();
  await answered;
  await settle();
  const observed = agentsOf(readback.apply(list))[0]?.observed_launch;
  assert.deepEqual([observed?.model, observed?.effort], ["claude-opus-4-1", "high"]);
});

void test("separators at the end of a process folder are dropped, and a root keeps its own", async () => {
  const folders = [["linux", "/work/cairn/", "/work/cairn"], ["linux", "/work/cairn\\", "/work/cairn\\"],
    ["win32", "E:/Developer/cairn//", "E:/Developer/cairn"], ["win32", "C:\\", "C:\\"], ["linux", "/", "/"]] as const;
  for (const [platform, reported, expected] of folders) {
    const seen: (string | undefined)[] = [];
    const readback = new LaunchReadback({
      platform,
      readProcessInfo: () => Promise.resolve(processInfoIn(reported)),
      readSettingsLaunch: (target) => { seen.push(target.cwd); return Promise.resolve({}); },
    });
    readback.apply({ event: "agent.list", agents: [resumedOrchestrator()] });
    await settle();
    assert.deepEqual(seen, [expected], reported);
  }
});

void test("parseLaunchArgv reads muse model and effort in muse's own spellings", () => {
  assert.deepEqual(
    parseLaunchArgv("muse", ["muse", "resume", "01a2ba9b-b6cf-7682-b4fe-ded777171e6e", "--model", "muse-spark-1.3", "--reasoning-effort", "low"]),
    { model: "muse-spark-1.3", effort: "low" },
  );
  assert.deepEqual(parseLaunchArgv("muse", ["muse", "--model=muse-wonder-full-1.0", "--effort", "ultra"]),
    { model: "muse-wonder-full-1.0", effort: "ultra" });
  assert.deepEqual(parseLaunchArgv("muse", ["muse", "--reasoning-effort", "ludicrous"]), {});
});

const MUSE_SESSION = "01a2ba9b-b6cf-7682-b4fe-ded777171e6e";

// Record shapes measured from a `muse serve --provider echo` session log on 1.5.5, text removed.
function museLogLine(payloadType: string, record: Record<string, unknown>): string {
  return JSON.stringify({ payload_type: payloadType, payload: { kind: "fixture", record } });
}

function newestMuseLaunch(lines: readonly string[]) {
  const fold = museLaunchFold();
  for (const line of [...lines].reverse()) if (fold.take(JSON.parse(line) as Record<string, unknown>)) break;
  return fold.launch();
}

void test("the muse session log's newest metadata and effort records name the launch", () => {
  const lines = [
    museLogLine("runtime.session.metadata", { provider_id: "echo", model_id: "muse-spark-1.3" }),
    museLogLine("runtime.reasoning_effort_reconfigure", { apply_outcome: "completed", effective: "low" }),
    museLogLine("runtime.session.metadata", { provider_id: "echo", model_id: "muse-wonder-full-1.0" }),
    museLogLine("runtime.reasoning_effort_reconfigure", { apply_outcome: "completed", effective: "x_high" }),
    museLogLine("runtime.reasoning_effort_reconfigure", { apply_outcome: "refused", effective: "max" }),
  ];
  assert.deepEqual(newestMuseLaunch(lines), { model: "muse-wonder-full-1.0", effort: "xhigh" });
  assert.deepEqual(newestMuseLaunch([museLogLine("runtime.session.metadata", { provider_id: "echo" })]), {});
  assert.deepEqual(newestMuseLaunch([
    JSON.stringify({ retained_frame: "session_permission_transaction", children: [
      { child_index: 0, record_json: museLogLine("runtime.session.metadata", { model_id: "muse-spark-1.3" }) }] }),
  ]), { model: "muse-spark-1.3" });
});

void test("a muse session file under its start day reads back, and a missing one reads nothing", async (context) => {
  const museHome = await mkdtemp(join(tmpdir(), "cairn-muse-launch-"));
  context.after(() => rm(museHome, { recursive: true, force: true }));
  const folder = join(museHome, "sessions", "2026", "12", "27", MUSE_SESSION);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "session.jsonl"), [
    museLogLine("runtime.session.metadata", { provider_id: "echo", model_id: "muse-spark-1.3" }),
    museLogLine("runtime.reasoning_effort_reconfigure", { apply_outcome: "completed", effective: "x_high" }),
    "",
  ].join("\n"));
  const read = museSessionLaunchReader({ museHome, limit: () => new AbortController().signal });
  assert.deepEqual(await read({ sessionId: MUSE_SESSION }), { model: "muse-spark-1.3", effort: "xhigh" });
  assert.match(await readMuseSessionVersion({ sessionId: MUSE_SESSION }, { museHome }) ?? "", /^\d+:\d/u);
  assert.deepEqual(await read({ sessionId: "00000000-0000-4000-8000-000000000000" }), {});
  assert.equal(await readMuseSessionVersion({ sessionId: "../escape" }, { museHome }), "no-session-file");
});

void test("a muse reading keeps each value however far back the log recorded it, and reads on after a cut", async (context) => {
  const museHome = await mkdtemp(join(tmpdir(), "cairn-muse-far-"));
  context.after(() => rm(museHome, { recursive: true, force: true }));
  const folder = join(museHome, "sessions", "2026", "12", "27", MUSE_SESSION);
  await mkdir(folder, { recursive: true });
  const file = join(folder, "session.jsonl");
  // More than 256 KB, and more records than one page.
  const other = `${museLogLine("runtime.session.task", { text: "x".repeat(1_000) })}\n`.repeat(400);
  const effort = (effective: string) => `${museLogLine("runtime.reasoning_effort_reconfigure", { effective })}\n`;
  const model = (id: string) => `${museLogLine("runtime.session.metadata", { model_id: id })}\n`;
  await writeFile(file, effort("none") + other);
  const read = museSessionLaunchReader({ museHome, limit: () => new AbortController().signal });
  assert.deepEqual(await read({ sessionId: MUSE_SESSION }), { effortUnnamed: true });
  await appendFile(file, other + model("muse-spark-1.3"));
  const both = { model: "muse-spark-1.3", effortUnnamed: true as const };
  assert.deepEqual(await read({ sessionId: MUSE_SESSION }), both, "the model alone is new");
  await appendFile(file, effort("low"));
  assert.deepEqual(await read({ sessionId: MUSE_SESSION }), { model: "muse-spark-1.3", effort: "low" }, "a named effort replaces the unnamed one");
  await appendFile(file, effort("none"));
  assert.deepEqual(await read({ sessionId: MUSE_SESSION }), both);
  const fresh = museSessionLaunchReader({ museHome, limit: () => new AbortController().signal });
  assert.deepEqual(await fresh({ sessionId: MUSE_SESSION }), both, "a fresh connector");

  // A limit already spent lets each reading take one page.
  await writeFile(file, effort("max") + other + model("muse-spark-1.3"));
  const slow = museSessionLaunchReader({ museHome, limit: () => AbortSignal.abort() });
  assert.deepEqual(await slow({ sessionId: MUSE_SESSION }), { model: "muse-spark-1.3", cutOff: true });
  await appendFile(file, model("muse-wonder-full-1.0"));
  let reading = await slow({ sessionId: MUSE_SESSION });
  for (let readings = 0; reading.cutOff === true && readings < 10; readings += 1) reading = await slow({ sessionId: MUSE_SESSION });
  assert.deepEqual(reading, { model: "muse-wonder-full-1.0", effort: "max" });
});

void test("a muse reading that was cut off goes on at the next list, though the log has not changed", async () => {
  const answers = [{ model: "muse-spark-1.3", cutOff: true as const }, { model: "muse-spark-1.3", effort: "max" as const }];
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve({ pane_id: "w1WC:p1", shell_pid: 1, foreground_process_group_id: 300,
      foreground_processes: [{ pid: 300, name: "muse", argv0: "muse", argv: ["muse"], cwd: "/work" }] }),
    readMuseSessionLaunch: () => Promise.resolve(answers.shift() ?? assert.fail("read after it was complete")),
    readMuseSessionVersion: () => Promise.resolve("unchanged"),
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane({
    agent: "muse", agent_session: { source: "herdr:muse", agent: "muse", kind: "id", value: MUSE_SESSION },
  })] };
  for (let lists = 0; lists < 3; lists += 1) {
    readback.apply(list);
    await settle();
    await settle();
  }
  assert.deepEqual(agentsOf(readback.apply(list))[0]?.live_launch, { model: "muse-spark-1.3", effort: "max" });
});

void test("a muse row shows the session log's model and effort over its launch flags", async () => {
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve({
      pane_id: "w1WC:p1",
      shell_pid: 1,
      foreground_process_group_id: 300,
      foreground_processes: [{ pid: 300, name: "muse", argv0: "muse",
        argv: ["muse", "resume", MUSE_SESSION, "--model", "muse-spark-1.3", "--reasoning-effort", "low"], cwd: "/work" }],
    }),
    readMuseSessionLaunch: () => Promise.resolve({ model: "muse-wonder-full-1.0", effort: "xhigh" }),
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane({
    agent: "muse",
    agent_session: { source: "herdr:muse", agent: "muse", kind: "id", value: MUSE_SESSION },
  })] };
  readback.apply(list);
  await settle();
  await settle();
  const row = agentsOf(readback.apply(list))[0];
  assert.deepEqual(row?.observed_launch, { source: "observed", model: "muse-wonder-full-1.0", effort: "xhigh" });
  assert.deepEqual(row?.live_launch, { model: "muse-wonder-full-1.0", effort: "xhigh" });
});

void test("a muse row as Herdr lists it today has no session, shows its flags and reads no log", async () => {
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve({ pane_id: "w1WC:p1", shell_pid: 1, foreground_process_group_id: 300,
      foreground_processes: [{ pid: 300, name: "muse", argv0: "muse", argv: ["muse", "--model", "muse-spark-1.3"], cwd: "/work" }] }),
    readMuseSessionLaunch: () => assert.fail("no session to read"),
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane({ agent: "muse" })] };
  readback.apply(list);
  await settle();
  await settle();
  assert.deepEqual(agentsOf(readback.apply(list))[0]?.observed_launch, { source: "observed", model: "muse-spark-1.3" });
});

void test("a muse effort no launch can carry clears the older one instead of leaving it on the row", async () => {
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve({ pane_id: "w1WC:p1", shell_pid: 1, foreground_process_group_id: 300,
      foreground_processes: [{ pid: 300, name: "muse", argv0: "muse", argv: ["muse", "--reasoning-effort", "low"], cwd: "/work" }] }),
    readMuseSessionLaunch: () => Promise.resolve(newestMuseLaunch([
      museLogLine("runtime.session.metadata", { model_id: "muse-spark-1.3" }),
      museLogLine("runtime.reasoning_effort_reconfigure", { effective: "minimal" }),
    ])),
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [lane({
    agent: "muse", agent_session: { source: "herdr:muse", agent: "muse", kind: "id", value: MUSE_SESSION },
  })] };
  readback.apply(list);
  await settle();
  await settle();
  const row = agentsOf(readback.apply(list))[0];
  assert.deepEqual(row?.observed_launch, { source: "observed", model: "muse-spark-1.3" });
  assert.deepEqual(row?.live_launch, { model: "muse-spark-1.3", effortUnnamed: true });
});

void test("a paid Codex launch reads back without the key's prefix", () => {
  for (const argv of [["-m", "paid-work/gpt-5.5"], ["-c", "model='paid-work/gpt-5.5'"]]) {
    assert.deepEqual(parseLaunchArgv("codex", ["codex", ...argv]), { model: "gpt-5.5" });
  }
});

// Field names and shapes as Claude Code writes them; no conversation text.
const prompted = (at: number): string =>
  JSON.stringify({ type: "user", isSidechain: false, timestamp: new Date(at).toISOString() });
const answered = (id: string, effort: string): string => JSON.stringify({
  type: "assistant", isSidechain: false, requestId: id, effort, message: { id, model: "claude-opus-5-5" },
});

async function answeringSession(context: import("node:test").TestContext, launchArguments: readonly string[],
  search?: (claudeHome: string, sessionId: string) => Promise<string | undefined>) {
  const claudeHome = await mkdtemp(join(tmpdir(), "live-launch-"));
  context.after(() => rm(claudeHome, { recursive: true, force: true }));
  // Under a folder the agent is no longer in, as after it moves into a worktree.
  const directory = join(claudeHome, "projects", claudeProjectDirectoryName("/the/first/folder"));
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${RESUMED_SESSION}.jsonl`);
  let text = "";
  let reads = 0;
  let versions = 0;
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve(handStartedProcessInfo(launchArguments)),
    readSessionVersion: async (target) => {
      const version = await readClaudeSessionVersion(target, { claudeHome, ...(search === undefined ? {} : { search }) });
      versions += 1;
      return version;
    },
    readSessionLaunch: async (target, since) => {
      const launch = await readClaudeSessionLaunch(target, { claudeHome, tailBytes: 1024, ...(since === undefined ? {} : { since }),
        ...(search === undefined ? {} : { search }) });
      reads += 1;
      return launch;
    },
    now: () => 2_000,
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [resumedOrchestrator()] };
  const shown = (): RawAgentSnapshot => agentsOf(readback.apply(list))[0]!;
  return {
    readback,
    write: async (...lines: string[]) => {
      text += lines.map((line) => `${line}\n`).join("");
      await writeFile(path, text);
    },
    /** Lists until the row shows what is asked for; the test's own time limit ends a wait that never does. */
    until: async (wanted: (row: RawAgentSnapshot) => boolean): Promise<RawAgentSnapshot> => {
      for (let row = shown(); ; row = shown()) {
        if (wanted(row)) return row;
        await settle();
      }
    },
    readsReach: async (count: number): Promise<RawAgentSnapshot> => {
      while (reads < count) {
        shown();
        await settle();
      }
      await settle();
      return shown();
    },
    reads: () => reads,
    versionsReach: async (count: number): Promise<void> => {
      while (versions < count) {
        shown();
        await settle();
      }
    },
  };
}

void test("a second Claude answer with a new effort is sent live and the start record stays", async (context) => {
  const session = await answeringSession(context, []);
  await session.write(prompted(1_000), answered("one", "xhigh"));
  await session.until((row) => row.live_launch?.effort === "xhigh");
  await session.write(prompted(1_500), answered("two", "high"));
  const row = await session.until((shown) => shown.live_launch?.effort === "high");
  assert.equal(row.observed_launch?.effort, "xhigh");
  assert.doesNotThrow(() => parseRawFeedEvent(JSON.parse(JSON.stringify({ event: "agent.list", agents: [row] }))));
  assert.deepEqual(parseRawFeedEvent(JSON.parse(JSON.stringify({ event: "agent.list", agents: [row] }))),
    { event: "agent.list", agents: [row] });
});

void test("a Claude --effort flag stays the start value while the answer's effort is sent live", async (context) => {
  const session = await answeringSession(context, ["--effort", "low"]);
  await session.write(prompted(1_000), answered("one", "high"));
  const row = await session.until((shown) => shown.live_launch !== undefined);
  assert.deepEqual(row.live_launch, { model: "claude-opus-5-5", effort: "high" });
  assert.equal(row.observed_launch?.effort, "low");
});

void test("a session tail holding no answer keeps the last one", async (context) => {
  const session = await answeringSession(context, []);
  await session.write(prompted(1_000), answered("one", "high"));
  await session.until((row) => row.live_launch !== undefined);
  const before = session.reads();
  await session.write(JSON.stringify({ type: "user", isSidechain: false, padding: "x".repeat(2_048) }));
  const row = await session.readsReach(before + 1);
  assert.equal(row.live_launch?.effort, "high");
});

void test("an effort key leaves the value unconfirmed until a request started after it answers", async (context) => {
  const session = await answeringSession(context, []);
  await session.write(prompted(1_000), answered("running", "xhigh"));
  await session.until((row) => row.live_launch !== undefined);
  session.readback.effortKeySent("wM4:pC4");
  const before = session.reads();
  // The request under way when the key came finishes a tool call and writes more of the same answer.
  await session.write(prompted(2_500), answered("running", "xhigh"));
  assert.equal((await session.readsReach(before + 1)).live_launch?.unconfirmed, true);
  await session.write(prompted(3_000), answered("next", "high"));
  const row = await session.until((shown) => shown.live_launch?.unconfirmed === undefined);
  assert.equal(row.live_launch?.effort, "high");
});

void test("the first answer after a switch settles the model, whatever model it names", async (context) => {
  const session = await answeringSession(context, []);
  await session.write(prompted(1_000), answered("running", "xhigh"));
  await session.until((row) => row.live_launch !== undefined);
  session.readback.effortKeySent("wM4:pC4");
  // An unchanged session file is not read again, so each step writes before it waits.
  const keyed = session.reads();
  await session.write(prompted(1_200), answered("running", "xhigh"));
  assert.equal((await session.readsReach(keyed + 1)).live_launch?.switching, undefined);
  const sessionId = resumedOrchestrator().agent_session!.value;
  session.readback.modelSwitched("wM4:pC4", sessionId, 2_000);
  const before = session.reads();
  await session.write(prompted(1_500), answered("running", "xhigh"));
  assert.equal((await session.readsReach(before + 2)).live_launch?.switching, true);
  await session.write(prompted(3_000), answered("next", "high").replace("claude-opus-5-5", "claude-haiku-5-5"));
  const row = await session.until((shown) => shown.live_launch?.switching === undefined);
  assert.equal(row.live_launch?.model, "claude-haiku-5-5");
});

void test("a switch settles on a record that has no version to watch", async () => {
  let answered = false;
  const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(handStartedProcessInfo([])),
    readSessionLaunch: (_target, since) => Promise.resolve({ model: "claude-opus-5-5", ...(answered && since !== undefined ? { answeredSince: true as const } : {}) }) });
  const row = (): RawAgentSnapshot => agentsOf(readback.apply({ event: "agent.list", agents: [resumedOrchestrator()] }))[0]!;
  while (row().live_launch?.model === undefined) await settle();
  readback.modelSwitched("wM4:pC4", resumedOrchestrator().agent_session!.value, 2_000);
  assert.equal(row().live_launch?.switching, true);
  answered = true;
  while (row().live_launch?.switching === true) await settle();
});

void test("an answer landing between the two reads of a switch is the one the settled row shows", async () => {
  const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(handStartedProcessInfo([])),
    readSessionLaunch: (_target, since) => Promise.resolve(since === undefined
      ? { model: "claude-opus-5-5" } : { model: "claude-haiku-5-5", answeredSince: true as const }) });
  const row = (): RawAgentSnapshot => agentsOf(readback.apply({ event: "agent.list", agents: [resumedOrchestrator()] }))[0]!;
  while (row().live_launch?.model === undefined) await settle();
  readback.modelSwitched("wM4:pC4", resumedOrchestrator().agent_session!.value, 2_000);
  let shown = row();
  while (shown.live_launch?.switching === true) {
    await settle();
    shown = row();
  }
  assert.equal(shown.live_launch?.model, "claude-haiku-5-5");
});

void test("a switch on a session with no answer yet holds until the new model is stored", async () => {
  let answered = false;
  const held = deferred();
  let homeReads = 0;
  const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(handStartedProcessInfo(["--model", "claude-opus-5-5"])),
    readSessionLaunch: () => Promise.resolve(answered ? { model: "claude-haiku-5-5", answeredSince: true as const } : {}),
    // The last thing a first read waits for, held once the answer is in.
    readHomeFolder: async () => {
      homeReads += 1;
      if (answered) await held.promise;
      return false;
    } });
  const row = (): RawAgentSnapshot => agentsOf(readback.apply({ event: "agent.list", agents: [resumedOrchestrator()] }))[0]!;
  while (row().observed_launch?.model === undefined) await settle();
  readback.modelSwitched("wM4:pC4", resumedOrchestrator().agent_session!.value, 2_000);
  answered = true;
  const before = homeReads;
  while (homeReads === before) {
    row();
    await settle();
  }
  assert.equal(row().live_launch?.switching, true);
  held.resolve(false);
  let shown = row();
  while (shown.live_launch?.switching === true) {
    await settle();
    shown = row();
  }
  assert.equal(shown.live_launch?.model, "claude-haiku-5-5");
});

void test("a Codex switch holds until an answer to a turn asked after it", () => {
  let asked: number | undefined = 1_000;
  const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(handStartedProcessInfo([])),
    readCodexAsked: () => asked, now: () => 2_000 });
  const row = (): RawAgentSnapshot => agentsOf(readback.apply({ event: "agent.list",
    agents: [resumedOrchestrator({ agent: "codex" })] }))[0]!;
  const sessionId = row().agent_session!.value;
  readback.modelSwitched("wM4:pC4", sessionId, 2_000);
  assert.equal(row().live_launch?.switching, true);
  asked = 3_000;
  assert.equal(row().live_launch?.switching, undefined);
  // A new conversation in the pane starts without the mark.
  readback.modelSwitched("wM4:pC4", "an earlier conversation", 4_000);
  assert.equal(row().live_launch?.switching, undefined);
});

void test("a prompt queued while Claude works counts as a request start", async (context) => {
  const session = await answeringSession(context, []);
  await session.write(prompted(1_000), answered("running", "xhigh"));
  await session.until((row) => row.live_launch !== undefined);
  session.readback.effortKeySent("wM4:pC4");
  const queued = JSON.stringify({ type: "attachment", isSidechain: false, timestamp: new Date(3_000).toISOString(),
    attachment: { type: "queued_command" } });
  await session.write(queued, answered("next", "high"));
  const row = await session.until((shown) => shown.live_launch?.effort === "high");
  assert.equal(row.live_launch?.unconfirmed, undefined);
});

void test("a moved pane keeps its effort key until an answer", () => {
  const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(handStartedProcessInfo([])) });
  const rowIn = (paneId: string): RawAgentSnapshot =>
    agentsOf(readback.apply({ event: "agent.list", agents: [resumedOrchestrator({ pane_id: paneId })] }))[0]!;
  rowIn("wM4:pC4");
  readback.effortKeySent("wM4:pC4");
  assert.equal(rowIn("w2:p1").live_launch?.unconfirmed, true);
  // A key for a pane no list has shown yet is found once one does, and follows its terminal from there.
  const fresh = new LaunchReadback({ readProcessInfo: () => Promise.resolve(handStartedProcessInfo([])) });
  const freshRowIn = (paneId: string): RawAgentSnapshot =>
    agentsOf(fresh.apply({ event: "agent.list", agents: [resumedOrchestrator({ pane_id: paneId })] }))[0]!;
  fresh.effortKeySent("w3:p1");
  freshRowIn("w3:p1");
  assert.equal(freshRowIn("w4:p1").live_launch?.unconfirmed, true);
});

for (const [name, answers] of [["a moved agent", true], ["an agent without a prompt", false]] as const) {
  void test(`the project folders are searched once for ${name} over several lists`, async (context) => {
    let searches = 0;
    const session = await answeringSession(context, [], async (claudeHome, sessionId) => {
      searches += 1;
      return await findClaudeSessionPath(claudeHome, sessionId);
    });
    if (answers) await session.write(prompted(1_000), answered("one", "high"));
    await session.versionsReach(4);
    assert.equal(searches, 1);
  });
}

void test("a failed transcript read is tried again without a change of the file", async () => {
  let reads = 0;
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve(handStartedProcessInfo([])),
    readSessionVersion: () => Promise.resolve("1:1"),
    readSessionLaunch: () => {
      reads += 1;
      return reads === 1 ? Promise.reject(new Error("unreadable")) : Promise.resolve({ model: "claude-opus-5-5", effort: "high" });
    },
  });
  const list: RawFeedEvent = { event: "agent.list", agents: [resumedOrchestrator()] };
  for (let count = 0; count < 4; count += 1) {
    readback.apply(list);
    await settle();
  }
  assert.equal(agentsOf(readback.apply(list))[0]?.live_launch?.effort, "high");
});

void test("a gemini answer given before the running process started does not name its model", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const geminiHome = await mkdtemp(join(tmpdir(), "cairn-launch-since-"));
  context.after(() => rm(geminiHome, { recursive: true, force: true }));
  const sessionId = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
  const logs = join(geminiHome, "brain", sessionId, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  await writeFile(join(logs, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-low",
    created_at: "2026-10-01T10:00:00Z" }));
  for (const [startedAt, model, effort] of [["2026-10-01T09:00:00Z", "gemini-4-neon", "low"], ["2026-10-01T11:00:00Z", "gemini-4-neon", "high"]] as const) {
    const { launchReadback } = createPaneReaders({
      transcript: { geminiHome } as Parameters<typeof createPaneReaders>[0]["transcript"],
      readMuse: false,
      stateRoot: geminiHome, nodeId: "node", spawnRoot: undefined, agentRoutes: undefined,
      claudeReader: { readLive: () => Promise.resolve({}) }, openMask: undefined, codexServer: undefined, claudeProcesses: undefined,
      readProcessInfo: () => Promise.resolve({ shell_pid: 1, foreground_process_group_id: 200,
        foreground_processes: [{ pid: 200, argv: ["agy", "--model", "gemini-4-neon-high", "--conversation", sessionId] }] }),
      readProcessStartedAt: () => Promise.resolve(Date.parse(startedAt)),
      onDiagnostic: () => undefined,
    });
    const list: RawFeedEvent = { event: "agent.list", agents: [lane({ pane_id: "pane-g", agent: "agy",
      agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: sessionId } })] };
    let observed: RawAgentSnapshot["observed_launch"];
    while (observed === undefined) {
      observed = agentsOf(launchReadback.apply(list))[0]?.observed_launch;
      if (observed === undefined) await settle();
    }
    assert.deepEqual(observed, { source: "observed", model, effort }, startedAt);
  }
});

const GEMINI_PID = 200;
function geminiProcessInfo(argv: readonly string[]) {
  return { shell_pid: 1, foreground_process_group_id: GEMINI_PID, foreground_processes: [{ pid: GEMINI_PID, argv }] };
}

function geminiRows(options: ConstructorParameters<typeof LaunchReadback>[0], reading?: (agent: RawAgentSnapshot) => ProcessReading) {
  const readback = new LaunchReadback(options);
  const snapshot = lane({ agent: "agy" });
  return (agent = snapshot) => agentsOf(readback.apply({ event: "agent.list", agents: [agent] }, () => reading?.(agent)))[0]!;
}

void test("Gemini skips the birth read when explicit arguments match the answer", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  let births = 0;
  const row = geminiRows({
    readProcessInfo: () => Promise.resolve(geminiProcessInfo(["agy", "--model", "gemini-test-high"])),
    readGeminiSessionLaunch: () => Promise.resolve({ model: "gemini-test", effort: "high", answerAtMs: 10 }),
    readProcessStartedAt: () => { births += 1; return Promise.resolve(20); },
  });
  while (row().observed_launch === undefined) await settle();
  assert.equal(births, 0);
  assert.deepEqual(row().live_launch, { model: "gemini-test", effort: "high" });
});

void test("Gemini shows the old answer while changing and settles on the first new answer", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  let answer = { model: "gemini-test", effort: "low" as const, answerAtMs: 10 };
  const transcript = context.mock.fn(() => Promise.resolve(answer));
  const row = geminiRows({
    readProcessInfo: () => Promise.resolve(geminiProcessInfo(["agy", "--model", "gemini-next"])),
    readGeminiSessionVersion: () => Promise.resolve(String(answer.answerAtMs)),
    readGeminiSessionLaunch: transcript,
    readProcessStartedAt: () => Promise.resolve(20),
  });
  while (row().observed_launch === undefined) await settle();
  assert.deepEqual(row().live_launch, { model: "gemini-test", effort: "low", switching: true });
  const cancelled = { ...lane({ agent: "agy" }), agent_switch: { id: "model", state: "closed",
    reason: "cancelled", permissionMode: "default", launch: { to: { model: "gemini-next", effort: null } } } } as const;
  assert.equal(row(cancelled).live_launch?.switching, true);

  answer = { ...answer, model: "gemini-next", answerAtMs: 30 };
  await settle();
  row();
  await settle();
  assert.deepEqual(row().live_launch, { model: "gemini-next", effort: "low" });
  assert.equal(transcript.mock.callCount(), 2);
});

void test("Gemini drops old answers without a model flag and ignores missing answer times", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  for (const [argv, answerAtMs, expected] of [
    [["agy"], 10, undefined],
    [["agy", "--model", "gemini-next"], undefined, { model: "gemini-test" }],
    [undefined, 10, undefined],
  ] as const) {
    let empty = false;
    const row = geminiRows({
      readProcessInfo: () => Promise.resolve(argv === undefined ? undefined : geminiProcessInfo(argv)),
      readGeminiSessionLaunch: () => Promise.resolve(empty ? {} : { model: "gemini-test", answerAtMs }),
      readProcessStartedAt: () => Promise.resolve(20),
      readGeminiSessionVersion: () => Promise.resolve(String(empty)),
    });
    while (row().observed_launch === undefined) await settle();
    assert.deepEqual(row().live_launch, expected);
    empty = true;
    await settle();
    row();
    await settle();
    assert.deepEqual(row().live_launch, argv === undefined ? undefined : expected);
  }
});

void test("a noted Gemini switch refreshes argv and birth even when Windows reuses the PID", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  let model = "gemini-before";
  let birth = 5;
  let reads = 0;
  const row = geminiRows({
    readProcessInfo: () => Promise.resolve(geminiProcessInfo(["agy.exe", "--model", model])),
    readGeminiSessionVersion: () => Promise.resolve("same"),
    readGeminiSessionLaunch: () => Promise.resolve({ model: "gemini-answer", answerAtMs: 10 }),
    readProcessStartedAt: () => { reads += 1; return Promise.resolve(birth); },
  });
  while (row().observed_launch === undefined) await settle();
  assert.equal(reads, 1);
  birth = 20;
  model = "gemini-after";
  const changed = { ...lane({ agent: "agy" }), agent_switch: { id: "switch", state: "starting", permissionMode: "default",
    launch: { to: { model, effort: null } } } } as const;
  row(changed);
  await settle();
  assert.equal(reads, 2);
  assert.equal(row(changed).observed_launch?.model, model);
});

void test("the first list after Gemini switch confirmation already shows the changing model", async () => {
  let version = 0;
  let fail = false;
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve(info),
    readProcessStartedAt: () => Promise.resolve(version === 0 ? 20 : undefined),
    readGeminiSessionVersion: () => Promise.resolve(String(version)),
    readGeminiSessionLaunch: () => fail ? Promise.reject(new Error("unread")) : Promise.resolve({ model: "gemini-before", answerAtMs: 10 }),
  });
  const running = lane({ agent: "agy" });
  const snapshot = { ...running, agent_switch: { id: "switch", permissionMode: "default", state: "starting",
    launch: { to: { model: "gemini-after", effort: null } } } } as const;
  const info = geminiProcessInfo(["agy", "--model", "gemini-after"]);
  fail = true;
  assert.equal(await readback.prepareGeminiSwitch(snapshot, info, { pid: GEMINI_PID, startedAtMs: 20 }, "switch"), undefined);
  fail = false;
  const stage = await readback.prepareGeminiSwitch(snapshot, info, { pid: GEMINI_PID, startedAtMs: 20 }, "switch");
  stage?.();
  const row = (agent = running) => agentsOf(readback.apply({ event: "agent.list", agents: [agent] }))[0];
  row(snapshot);
  await settle();
  assert.equal(row(snapshot)?.live_launch, undefined);
  assert.deepEqual(row()?.live_launch, { model: "gemini-before", effortUnnamed: true, switching: true });
  version += 1;
  fail = true;
  await settle();
  row();
  await settle();
  assert.equal(row()?.live_launch?.switching, true);
  fail = false;
  await settle();
  assert.equal(row()?.live_launch?.switching, true);
  row(snapshot);
  await settle();
  const pending = await readback.prepareGeminiSwitch(snapshot, info, { pid: GEMINI_PID, startedAtMs: 20 }, "switch");
  pending?.();
  const event: RawFeedEvent = { event: "agent.list", agents: [running] };
  assert.equal(agentsOf(readback.apply(event, () => ({
    process: { pid: GEMINI_PID, startedAtMs: 30 }, listedSession: running.agent_session?.value,
  })))[0]?.live_launch, undefined);
});

void test("a Claude menu switch checks an unchanged file and discards an answer read in the old pane", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const held = Promise.withResolvers<{ model: string; answeredSince: true }>();
  let switchReads = 0;
  const readback = new LaunchReadback({
    readProcessInfo: () => Promise.resolve(handStartedProcessInfo([])),
    readSessionVersion: () => Promise.resolve("same"),
    readSessionLaunch: (_target, since) => {
      if (since === undefined) return Promise.resolve({ model: "claude-opus-5-5" });
      switchReads += 1;
      if (switchReads === 1) return held.promise;
      return Promise.resolve({ model: "claude-opus-5-5" });
    },
  });
  const snapshot = resumedOrchestrator();
  const row = (agent = snapshot) => agentsOf(readback.apply({ event: "agent.list", agents: [agent] }))[0]!;
  while (row().live_launch?.model === undefined) await settle();
  readback.modelSwitched(snapshot.pane_id, snapshot.agent_session!.value, 2_000);
  await settle();
  row();
  await settle();
  assert.equal(switchReads, 1);
  const moved = { ...snapshot, pane_id: "moved" };
  row(moved);
  await settle();
  held.resolve({ model: "claude-haiku-5-5", answeredSince: true });
  await settle();
  assert.equal(row(moved).live_launch?.switching, true);
  assert.equal(row(moved).live_launch?.model, "claude-opus-5-5");
});

void test("a waiting Gemini switch rechecks an unchanged transcript once per process", async (context) => {
  let startedAtMs = 20;
  let model = "gemini-next";
  let answer: { model?: string; answerAtMs?: number } = { model: "gemini-before", answerAtMs: 10 };
  const processInfo = context.mock.fn(() => Promise.resolve(geminiProcessInfo(["agy", "--model", model])));
  const transcript = context.mock.fn(() => Promise.resolve(answer));
  const row = geminiRows({
    readProcessInfo: processInfo,
    readGeminiSessionVersion: () => Promise.resolve(String(answer.answerAtMs)),
    readGeminiSessionLaunch: transcript,
    readProcessStartedAt: () => Promise.resolve(startedAtMs),
  }, agent => ({ process: { pid: GEMINI_PID, startedAtMs }, listedSession: agent.agent_session?.value }));
  const counts = () => [processInfo.mock.callCount(), transcript.mock.callCount()];
  row();
  await settle();
  for (let heartbeat = 0; heartbeat < 30; heartbeat += 1) {
    assert.equal(row().live_launch?.switching, true);
    await settle();
  }
  assert.deepEqual(counts(), [1, 1]);
  const permission = { ...lane({ agent: "agy" }), agent_switch: { id: "permission", state: "waiting", permissionMode: "bypass" } } as const;
  assert.equal(row(permission).live_launch?.switching, true);
  answer = {};
  await settle();
  row();
  await settle();
  assert.deepEqual(row().live_launch, { model: "gemini-before", effortUnnamed: true, switching: true });
  answer = { model: "gemini-before", answerAtMs: 10 };
  startedAtMs = 30;
  model = "gemini-replacement";
  row();
  await settle();
  assert.equal(row().observed_launch?.model, model);
  await settle();
  assert.deepEqual(counts(), [3, 3]);
  answer = { model, answerAtMs: 40 };
  row();
  await settle();
  assert.deepEqual(row().live_launch, { model });
  assert.deepEqual(counts(), [4, 4]);
  answer = { answerAtMs: 50 };
  await settle();
  row();
  await settle();
  assert.deepEqual(row().live_launch, { model });
});

void test("Gemini retries an unread process without publishing an unverified answer", async () => {
  for (const missing of ["birth", "pid", "process-info"] as const) {
    for (const hadAnswer of [false, true]) {
      let readable = hadAnswer;
      let version = 0;
      const row = geminiRows({
        readProcessInfo: () => {
          if (!readable && missing === "process-info") return Promise.reject(new Error("process unread"));
          return Promise.resolve(!readable && missing === "pid" ? undefined : geminiProcessInfo(["agy", "--model", "gemini-next"]));
        },
        readProcessStartedAt: () => Promise.resolve(readable ? 20 : undefined),
        readGeminiSessionVersion: () => Promise.resolve(String(version)),
        readGeminiSessionLaunch: () => Promise.resolve({ model: version === 0 && hadAnswer ? "gemini-next" : "gemini-old", answerAtMs: 10 }),
      });
      row();
      await settle();
      readable = false;
      version += 1;
      row();
      await settle();
      assert.deepEqual(row().live_launch, hadAnswer ? { model: "gemini-next" } : undefined, missing);
      readable = true;
      await settle();
      row();
      await settle();
      assert.deepEqual(row().live_launch, { model: "gemini-old", effortUnnamed: true, switching: true }, missing);
    }
  }
});
