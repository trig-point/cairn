import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { RESTART_UNFINISHED_REASONS } from "@cairn/contract";
import { AGENT_SWITCH_REFUSALS, GEMINI_GATEWAY_ROUTE_LABEL, MUSE_GATEWAY_REFUSALS, MUSE_UNCHECKED_REFUSALS } from "@cairn/contract/fleet";
import { parseConnectorFrame, type RawAgentSnapshot } from "@cairn/contract/fleet";
import type { ListedPane } from "@cairn/herdr-client";

import {
  AgentIdentityCache,
  readAgentIdentities,
  recordAgentIdentity,
  rewriteIdentityHints,
  cancelAgentSwitch,
  completeAgentSwitch,
  saveAgentSwitch,
  updateAgentSwitch,
  updateHarnessEnd,
  type SavedSwitch,
  type AgentIdentityRecord,
  type IdentityDecision,
} from "../src/agent-identities.ts";
import { stampFeedEvent } from "../src/agent-identity-binder.ts";
import { connectorLists } from "./support/connector-lists.mts";
import { IdentityHintWriter } from "../src/agent-identity-runtime.ts";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { ClaudeSessionStatusReader } from "../src/claude-session-status.ts";
import { HerdrRun } from "../src/herdr-run.ts";
import { museTuple } from "../src/muse-session-stamp.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { fakeSource } from "./fake-claude-session-source.mts";
import { FleetGatewayFollower } from "../src/fleet-gateway-follower.ts";
import { LOCAL_RESUME_BUDGET_MS, LocalResumeRefusal, type LocalResume } from "../src/local-resume.ts";
import type { CodexModeRecord } from "../src/launch-readback.ts";
import type { ProcessTableRead } from "../src/process-table.ts";
import { shellPrompt, type PromptState } from "../src/shell-prompt.ts";
import { HerdrRestoreGate } from "../src/model-gateway/herdr-restore-gate.ts";
import { parseWindowsCommandLines, readWindowsCommandLines } from "../src/windows-command-lines.ts";
import { geminiElsewhereOnWindows, geminiIsBack } from "../src/gemini-restart.ts";
import { museRefusalVerdict } from "../src/muse-restart.ts";
import { runAgentSwitch } from "../src/agent-switch-action.ts";
import { canEnterFolder, RestartSweep, type RestartSweepOptions } from "../src/restart-sweep.ts";
import { herdrUpgradeLockPath, takeHerdrUpgradeLock } from "../src/herdr-upgrade-lock.ts";
import { tryTakeRunLock } from "@cairn/host-service";

const FOLDER = "/work/one";
const FIRST_SEEN = "2026-12-23T12:00:00.000Z";
const PROCESS_STARTED = "Thu Dec 24 08:00:00 2026";
const PROCESS_STARTED_AGAIN = "Thu Dec 24 09:00:00 2026";
const idOf = (index: number) => `7b0e3c1a-4d5f-4a6b-8c7d-${String(index).padStart(12, "0")}`;
const sessionOf = (index: number) => `2186538d-088b-422f-986e-${String(index).padStart(12, "0")}`;
const tupleOf = (index: number) => ({ agent: "claude", source: "herdr:claude", kind: "id", value: sessionOf(index) });

function record(index: number, changes: Partial<AgentIdentityRecord> = {}): AgentIdentityRecord {
  return {
    cairnAgentId: idOf(index),
    herdrSession: "default",
    agentKind: "claude",
    tuple: tupleOf(index),
    lastBoundTerminalId: `old-${index}`,
    lastBoundPaneId: `w1:p${index}`,
    lastName: `lane-${index}`,
    launchSettings: { permissionMode: "default", model: "opus", effort: "high" },
    attached: { cwd: FOLDER, working: true },
    ...changes,
  };
}

function pane(index: number, changes: Partial<ListedPane> = {}): ListedPane {
  return { paneId: `w1:p${index}`, terminalId: `new-${index}`, cwd: FOLDER, session: tupleOf(index), ...changes };
}

function agent(index: number, terminal = `new-${index}`, paneId = `w1:p${index}`, session = sessionOf(index)): RawAgentSnapshot {
  return {
    terminal_id: terminal, pane_id: paneId, workspace_id: "w1", agent_status: "idle", agent: "claude", name: `lane-${index}`,
    agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: session },
  };
}

const codexTuple = (index: number) => ({ agent: "codex", source: "herdr:codex", kind: "id", value: sessionOf(index) });
const codex = (changes: Partial<AgentIdentityRecord> = {}) => record(1, { agentKind: "codex", tuple: codexTuple(1), ...changes });
const codexPane = (changes: Partial<ListedPane> = {}) => pane(1, { session: codexTuple(1), ...changes });
const geminiTuple = { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) };
const gemini = () => record(1, { agentKind: "gemini", tuple: geminiTuple });
const geminiPane = () => pane(1, { session: geminiTuple });
/** A new Codex typed into the restored pane, which Herdr lists with the old session until its first turn. */
const newCodex = { terminal_id: "new-1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle", agent: "codex", agent_session: codexTuple(1) } as const;
const newCodexProcess = { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, name: "codex", argv: ["codex", "--no-daemon"] }] };

const SHELL = { shell_pid: 10, foreground_process_group_id: 10, foreground_processes: [{ pid: 10, name: "zsh", argv: ["-zsh"] }] };
const resumed = (session: string) => ({
  shell_pid: 10, foreground_process_group_id: 20,
  foreground_processes: [{ pid: 20, name: "claude", argv: ["claude", "--resume", session] }],
});

/** A Windows process table: the pane's shell, and whatever runs under it. */
const table = (...children: number[]): ProcessTableRead => ({
  kind: "ok", durationMs: 0,
  rows: [10, ...children].map((pid) => ({
    kind: "valid" as const, pid, parentPid: pid === 10 ? 1 : 10, startedAtMs: 1_000, state: "R", basename: "powershell.exe",
  })),
});

type Rig = Awaited<ReturnType<typeof rig>>;

async function rig(context: TestContext, records: readonly AgentIdentityRecord[], changes: Partial<RestartSweepOptions> = {},
  config = "[session]\nresume_agents_on_restore = false\n",
  check: () => Promise<boolean> = () => Promise.resolve(true)) {
  const root = await mkdtemp(join(tmpdir(), "cairn-sweep-"));
  const path = join(root, "agent-identities.json");
  const configPath = join(root, "config.toml");
  await writeFile(configPath, config);
  for (const entry of records) await recordAgentIdentity(path, entry, []);
  const writer = new IdentityHintWriter<IdentityDecision>(
    async (updates) => await rewriteIdentityHints(path, updates), () => undefined);
  const state = {
    now: 0, ready: true, takes: 0, renamed: [] as string[], listed: undefined as Readonly<{ name?: string; sessionId?: string }> | undefined, lines: [] as string[], started: [] as LocalResume[], processes: new Map<string, unknown>(),
    answer: (): Promise<unknown> => Promise.resolve(undefined),
    written: (): void => undefined,
    afterGeminiRead: (): void => undefined,
    beforeComplete: (): Promise<void> => Promise.resolve(),
    birth: 500,
    sessionFiles: {} as Record<string, string>,
    wallClock: FIRST_SEEN,
    /** What `pane.get` answers right before a switch's first key. */
    fresh: (paneId: string): ListedPane | undefined => ({ paneId, terminalId: paneId.replace("w1:p", "new-"), cwd: FOLDER }),
    prompt: (): Promise<PromptState> => Promise.resolve("prompt"),
    mode: undefined as ((startedAt: number) => Promise<string | undefined>) | undefined,
    settings: "none" as "named" | "warns" | "none" | "unread",
    codexMode: { kind: "mode", mode: "default", atMs: 500 } as CodexModeRecord | undefined,
    codexSpeed: undefined as ((sinceMs: number) => import("@cairn/contract").CodexSpeed | undefined) | undefined,
    museMode: undefined as ((sinceMs: number) => Promise<string | undefined>) | undefined,
  };
  const cache = new AgentIdentityCache(path, () => undefined);
  const run = new HerdrRun(() => new Date(state.wallClock));
  const sessions = new ClaudeSessionStatusReader({ source: fakeSource(state.sessionFiles, new Map([[20, Date.parse(`${PROCESS_STARTED_AGAIN} UTC`)]])) });
  const ended = Promise.withResolvers<unknown>();
  const sweep = new RestartSweep({
    gate: new HerdrRestoreGate(() => ({ executable: join(root, "herdr"), configPath, installConfigDirectory: root }), (path) => Promise.resolve({ path }), check),
    takeUpgradeLock: async () => { state.takes += 1; return await takeHerdrUpgradeLock(root); },
    herdrSession: "default",
    read: async () => await readAgentIdentities(path),
    write: (decision) => {
      writer.write([decision]);
      state.written();
    },
    idle: async () => await writer.idle(),
    closeSwitch: async (switchId, assertWanted) => await cancelAgentSwitch(path, switchId, assertWanted, true),
    ready: () => state.ready,
    resume: async (target) => {
      state.started.push(target);
      return await Promise.race([state.answer(), ended.promise]);
    },
    processInfo: (paneId) => Promise.resolve(state.processes.get(paneId) ?? SHELL),
    processTable: () => Promise.resolve(table()),
    claudeSessions: () => sessions.sessionsByProcess(),
    liveClaudeSessions: () => sessions.liveSessions(),
    commandLines: () => Promise.resolve([]),
    listAgents: () => Promise.resolve([]),
    agyProcesses: () => Promise.resolve([]),
    geminiBack: () => Promise.resolve(false),
    geminiHeld: () => Promise.resolve(false),
    checkProfile: () => Promise.resolve(),
    folderExists: () => Promise.resolve(true),
    allowBypass: true,
    platform: "darwin",
    now: () => state.now,
    run,
    log: (message) => state.lines.push(message),
    switches: {
      update: async (switchId, change) => await updateAgentSwitch(path, switchId, change),
      complete: async (switchId, launched) => {
        await state.beforeComplete();
        await completeAgentSwitch(path, switchId, launched);
        if (state.lines.includes("stage Gemini")) state.lines.push("complete Gemini");
      },
      prepareGeminiSwitch: () => {
        state.afterGeminiRead();
        return Promise.resolve(() => { state.lines.push("stage Gemini"); });
      },
      readBirth: (pid) => Promise.resolve({ pid, startedAtMs: state.birth }),
      read: async (switchId) => {
        const store = await readAgentIdentities(path);
        return store.kind === "ok" ? store.records.find((entry) => entry.switch?.id === switchId)?.switch : undefined;
      },
      readPane: (paneId) => Promise.resolve(state.fresh(paneId)),
      rename: (paneId, name) => { state.renamed.push(`${paneId} ${name}`); return Promise.resolve(); },
      listedAgent: () => Promise.resolve(state.listed),
      shellPrompt: () => state.prompt(),
      // As a new Claude: nothing recorded before its first prompt, and no settings file asks for bypass.
      readMode: (_sessionId, startedAt) => state.mode?.(startedAt) ?? Promise.resolve(undefined),
      readCodexMode: () => Promise.resolve(state.codexMode),
      readCodexSpeed: (_sessionId, sinceMs) => Promise.resolve(state.codexSpeed?.(sinceMs)),
      readMuseMode: (_sessionId, sinceMs) => state.museMode?.(sinceMs) ?? Promise.resolve(undefined),
      settingsBypass: () => Promise.resolve(state.settings),
    },
    ...changes,
  });
  // A start still in flight writes the record and holds the lock file; the folder outlives every one of them.
  context.after(async () => {
    sweep.stop();
    ended.resolve(undefined);
    await sweep.settled();
    await writer.idle();
    const free = await takeHerdrUpgradeLock(root);
    assert.ok(free, "the case ends with the upgrade lock held");
    free.release();
    await rm(root, { recursive: true, force: true });
  });
  // As the connector does: the run is shown the stored records before the list reaches the sweep.
  const send = (panes: readonly ListedPane[], agents: readonly RawAgentSnapshot[] = [], generation = 1) => {
    const store = cache.current();
    run.observe(generation, panes, store.kind === "ok" ? store.records : undefined, agents);
    sweep.listed({ generation, panes, agents });
  };
  const list = async (panes: readonly ListedPane[], agents: readonly RawAgentSnapshot[] = [], generation = 1) => {
    send(panes, agents, generation);
    await sweep.settled();
  };
  const tried = async (index: number) => {
    const store = await readAgentIdentities(path);
    assert.equal(store.kind, "ok");
    return store.kind === "ok" ? store.records.find((entry) => entry.cairnAgentId === idOf(index))?.attached?.tried : undefined;
  };
  const reasons = () => sweep.entries().map((entry) => entry.reason);
  /** A write that lands ahead of the sweep's next one, as a list's own update does. */
  const rewrite = (updates: ReturnType<IdentityDecision>) => writer.write([() => updates]);
  return { root, path, run, sweep, state, send, list, tried, reasons, rewrite };
}

const refusal = (code: LocalResumeRefusal["code"], unwritten = true, routeMissing = false) =>
  () => Promise.reject(new LocalResumeRefusal("refused", code, unwritten, routeMissing));

function front(...pids: number[]) {
  return { shell_pid: 10, foreground_processes: pids.map((pid) => ({ pid })) };
}

type Row = Readonly<{
  name: string;
  records?: readonly AgentIdentityRecord[];
  panes?: readonly ListedPane[];
  agents?: readonly RawAgentSnapshot[];
  options?: Partial<RestartSweepOptions>;
  reason: string;
}>;

function without(field: "lastName" | "launchSettings"): AgentIdentityRecord {
  const made = { ...record(1) };
  delete (made as Record<string, unknown>)[field];
  return made;
}

const windows: Partial<RestartSweepOptions> = { platform: "win32", processInfo: () => Promise.resolve(front(10)) };
const two = record(2, { lastBoundTerminalId: "old-2" });
const ROWS: readonly Row[] = [
  { name: "no pane", panes: [], reason: "no pane" },
  { name: "a Windows Gemini whose conversation another agy names", records: [gemini()], panes: [geminiPane()],
    options: { ...windows, agyProcesses: () => Promise.resolve([{ pid: 900, line: `"C:\\agy\\agy.exe" --conversation="${sessionOf(1)}"` }]) }, reason: "running elsewhere" },
  { name: "a Windows Gemini in a busy pane", records: [gemini()], panes: [geminiPane()],
    options: { ...windows, processInfo: () => Promise.resolve(front(10, 11)) }, reason: "waiting" },
  { name: "a Windows Gemini whose folder is gone", records: [gemini()], panes: [geminiPane()],
    options: { ...windows, folderExists: () => Promise.resolve(false) }, reason: "folder gone" },
  { name: "a Windows Gemini whose pane is in another folder", records: [gemini()], panes: [pane(1, { session: geminiTuple, cwd: "/work/two" })],
    options: windows, reason: "another folder" },
  { name: "a Windows Gemini with no saved settings", records: [{ ...without("launchSettings"), agentKind: "gemini", tuple: geminiTuple }],
    panes: [geminiPane()], options: windows, reason: "no name or settings recorded" },
  { name: "a Claude refused for a missing route", records: [record(1)], panes: [pane(1)],
    options: { resume: () => Promise.reject(new LocalResumeRefusal("refused", "gateway-unreachable", true, true, true, false, false, "Gateway route missing.")) }, reason: "no login route" },
  { name: "a paid agent whose key is gone", records: [record(1, { launchSettings: { permissionMode: "default", paidKey: "work" } })], panes: [pane(1)],
    options: { resume: () => Promise.reject(new LocalResumeRefusal("refused", "launch-precondition-failed", true, false, false, false, true)) }, reason: "paid key work" },
  { name: "a Gemini whose conversation is held", records: [gemini()], panes: [geminiPane()], options: { geminiHeld: () => Promise.resolve(true) }, reason: "running elsewhere" },
  { name: "an agent of a kind the sweep does not start", records: [record(1, { agentKind: "muse" })], reason: "not supported yet" },
  { name: "a Windows Muse conversation is outside restart-resume", records: [record(1, { agentKind: "muse", tuple: museTuple(sessionOf(1)) })],
    panes: [pane(1, { session: museTuple(sessionOf(1)) })],
    options: { ...windows, muse: { backProcess: () => Promise.resolve(false), held: () => Promise.resolve(false) } }, reason: "not supported yet" },
  { name: "a pinned Codex", records: [codex({ codexProfileDigest: "a".repeat(64) })], panes: [codexPane()], reason: "pinned profile" },
  {
    name: "a new Codex lists the old session", records: [codex()], panes: [codexPane({ agent: "codex" })], agents: [newCodex],
    options: { processInfo: () => Promise.resolve(newCodexProcess) }, reason: "another session",
  },
  { name: "two marks on the pane", records: [record(1), record(2, { lastBoundPaneId: "w1:p1" })], panes: [pane(1)], reason: "held by two panes" },
  { name: "another pane lists the session", panes: [pane(1), pane(2, { session: tupleOf(1) })], reason: "held by two panes" },
  { name: "another agent lists the session", panes: [pane(1), pane(2)], agents: [agent(2, "new-2", "w1:p2", sessionOf(1))], reason: "held by two panes" },
  { name: "the pane lists an agent", panes: [pane(1, { agent: "claude" })], reason: "another session" },
  { name: "the agent list shows one", agents: [agent(1, "new-1", "w1:p1", sessionOf(9))], reason: "another session" },
  { name: "the pane lists another session", panes: [pane(1, { session: tupleOf(9) })], reason: "another session" },
  { name: "the mark noted another session", records: [record(1, { attached: { cwd: FOLDER, otherSession: true } })], reason: "another session" },
  { name: "another record knows the terminal", records: [record(1), { ...two, launchTerminalId: "new-1" }], panes: [pane(1)], reason: "another session" },
  { name: "the folder is gone", options: { folderExists: () => Promise.resolve(false) }, reason: "folder gone" },
  { name: "the pane is elsewhere", panes: [pane(1, { cwd: "/work/two" })], reason: "another folder" },
  { name: "the pane folder did not read", panes: [{ paneId: "w1:p1", terminalId: "new-1" }], reason: "waiting" },
  { name: "no name", records: [without("lastName")], reason: "no name or settings recorded" },
  { name: "no settings", records: [without("launchSettings")], reason: "no name or settings recorded" },
  {
    name: "bypass off", records: [record(1, { permissionMode: "bypass", launchSettings: { permissionMode: "bypass" } })],
    options: { allowBypass: false }, reason: "bypass not allowed",
  },
  { name: "a pinned profile", options: { checkProfile: () => Promise.reject(new Error("pinned")) }, reason: "pinned profile" },
  {
    name: "a Codex runs in a pane Herdr lists no session for", records: [codex()], panes: [codexPane()],
    options: { commandLines: () => Promise.resolve(["/bin/zsh", `/opt/bin/codex --no-daemon resume ${sessionOf(1)}`]) }, reason: "running elsewhere",
  },
  { name: "a Claude runs outside Herdr", options: { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) }, reason: "running elsewhere" },
  {
    name: "a Codex runs through npm's Windows shim outside its pane", records: [codex()], panes: [codexPane()], reason: "running elsewhere",
    options: {
      platform: "win32", processInfo: () => Promise.resolve(front(10)),
      commandLines: () => Promise.resolve([`"C:\\Program Files\\nodejs\\node.exe" C:\\npm\\codex\\bin\\codex.js resume ${sessionOf(1)}`]),
    },
  },
  {
    name: "a Codex outside its pane names the session in quotes", records: [codex()], panes: [codexPane()], reason: "running elsewhere",
    options: { commandLines: () => Promise.resolve([`codex resume "${sessionOf(1)}"`]) },
  },
  {
    name: "a Codex outside its pane runs as CODEX.EXE", records: [codex()], panes: [codexPane()], reason: "running elsewhere",
    options: { commandLines: () => Promise.resolve([`C:\\Tools\\CODEX.EXE resume ${sessionOf(1)}`]) },
  },
  { name: "the process list is unreadable", records: [codex()], panes: [codexPane()], options: { commandLines: () => Promise.resolve(undefined) }, reason: "waiting" },
  { name: "Claude's sessions are unreadable", options: { liveClaudeSessions: () => Promise.resolve(undefined) }, reason: "waiting" },
  { name: "the shell is busy", options: { processInfo: () => Promise.resolve(resumed(sessionOf(9))) }, reason: "waiting" },
  { name: "the connector may not write", options: { ready: () => false }, reason: "waiting" },
];

for (const row of ROWS) {
  void test(`a restart starts nothing and names the reason: ${row.name}`, async (context) => {
    const made = await rig(context, row.records ?? [record(1)], row.options);
    await made.list(row.panes ?? [pane(1)], row.agents);
    assert.equal(made.sweep.entries().find((entry) => entry.cairnAgentId === idOf(1))?.reason, row.reason);
    assert.deepEqual(made.state.started.filter((target) => target.sessionId === sessionOf(1)), []);
  });
}

const WORKTREE = "/work/one/wt";
type Folders = Readonly<{ name: string; at?: string; shut?: string; started: readonly (readonly [string, string | undefined])[]; codex?: true }>;
const FOLDERS: readonly Folders[] = [
  { name: "the agent's own folder wins over the shell's", started: [[FOLDER, WORKTREE]] },
  { name: "an agent folder that cannot be entered gives way to the shell's", shut: WORKTREE, started: [[FOLDER, undefined]] },
  { name: "a pane in the agent's folder is not the recorded pane", at: WORKTREE, started: [] },
  { name: "a Codex is started in the shell's folder", started: [[FOLDER, undefined]], codex: true },
];
for (const row of FOLDERS) {
  void test(`a restart's folder: ${row.name}`, async (context) => {
    const attached = { cwd: FOLDER, working: true, agentFolder: WORKTREE };
    const made = await rig(context, [row.codex ? codex({ attached }) : record(1, { attached })],
      { folderExists: (folder) => Promise.resolve(folder !== row.shut) });
    const at = { cwd: row.at ?? FOLDER };
    await made.list([row.codex ? codexPane(at) : pane(1, at)]);
    assert.deepEqual(made.state.started.map((target) => [target.cwd, target.startFolder]), row.started);
    assert.equal(made.state.lines.some((line) => line.includes(`${String(row.shut)} cannot be entered; starting in ${FOLDER}`)), row.shut !== undefined);
  });
}

void test("a folder without the search right cannot be entered", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-enter-"));
  const barred = join(root, "barred");
  await mkdir(barred, { mode: 0o600 });
  context.after(async () => { await chmod(barred, 0o700); await rm(root, { recursive: true, force: true }); });
  const report = () => assert.fail("a barred folder is not unread");
  assert.deepEqual([await canEnterFolder(barred, report), await canEnterFolder(root, report)], [false, true]);
});

void test("a lost agent is started once in its pane and is back only when its process names the session", async (context) => {
  const made = await rig(context, [record(1)]);
  await made.list([pane(1)]);
  assert.deepEqual(made.state.started, [{
    type: "session.resume", unasked: true, kind: "claude", name: "lane-1", paneId: "w1:p1", terminalId: "new-1", cwd: FOLDER, sessionId: sessionOf(1),
  }]);
  assert.equal(await made.tried(1), "new-1");
  await made.list([pane(1)], [agent(1)]);
  assert.deepEqual(made.reasons(), ["started but not seen"]);
  made.state.processes.set("w1:p1", resumed(sessionOf(1)));
  await made.list([pane(1)], [agent(1)]);
  assert.deepEqual(made.reasons(), []);
  assert.equal(made.state.started.length, 1);
  assert.deepEqual(made.state.lines,
    ["restart sweep: pane w1:p1: restarting", "restart sweep: pane w1:p1: started but not seen", "restart sweep: pane w1:p1: back"]);
});

void test("a lost Gemini is started in its restored shell and is back only when its agy holds the lock", async (context) => {
  let back = false;
  const made = await rig(context, [gemini()], { geminiBack: () => Promise.resolve(back) });
  // The restored shell still remembers another conversation, which is no other session.
  const shell = [pane(1, { session: { ...geminiTuple, value: sessionOf(9) } })];
  await made.list(shell);
  assert.deepEqual(made.state.started.map((target) => [target.kind, target.sessionId]), [["gemini", sessionOf(1)]]);
  const running = [{ ...agent(1), agent: "agy", agent_session: geminiTuple }];
  await made.list([geminiPane()], running);
  assert.deepEqual(made.reasons(), ["started but not seen"]);
  back = true;
  await made.list([geminiPane()], running);
  assert.deepEqual(made.reasons(), []);
});

void test("an agy in a pane that lists this conversation counts, whatever its arguments name", async () => {
  const look = async (parent: number) => await geminiElsewhereOnWindows({ conversation: sessionOf(1),
    otherSaved: new Set([sessionOf(9)]), processes: [{ pid: 900, line: `agy.exe --conversation ${sessionOf(9)}` }],
    panes: () => Promise.resolve([{ paneId: "w1:p2", conversation: sessionOf(1) }]), processInfo: () => Promise.resolve(front(20)),
    table: () => Promise.resolve({ kind: "ok", durationMs: 1,
      rows: [{ kind: "valid", pid: 900, parentPid: parent, startedAtMs: 1, state: undefined, basename: "agy.exe" }] }),
    onUnread: () => undefined });
  assert.deepEqual([await look(20), await look(5)], ["another", "nobody"]);
});

void test("an agy counts for a Windows conversation unless a pane or its arguments place it elsewhere", async () => {
  const row = (pid: number, parentPid: number) => ({ kind: "valid", pid, parentPid, startedAtMs: 1, state: undefined, basename: "agy.exe" }) as const;
  const look = async (line: string, parent: number, over: Partial<Parameters<typeof geminiElsewhereOnWindows>[0]> = {}) =>
    await geminiElsewhereOnWindows({ conversation: sessionOf(1), otherSaved: new Set([sessionOf(9)]), own: 700,
      processes: [{ pid: 900, line }], panes: () => Promise.resolve([{ paneId: "w1:p2", conversation: sessionOf(2) }]),
      processInfo: () => Promise.resolve(front(20)), onUnread: () => undefined,
      table: () => Promise.resolve({ kind: "ok", rows: [row(900, parent), row(30, 20)], durationMs: 1 }), ...over });
  assert.deepEqual([await look("agy.exe", 30), await look("agy.exe", 700), await look("agy.exe", 5),
    await look(`agy.exe --conversation ${sessionOf(9)}`, 5), await look(`agy.exe --conversation=${sessionOf(1)}`, 30),
    await look("agy.exe", 30, { processInfo: () => Promise.reject(new Error("unread")) }),
    await look("agy.exe", 30, { panes: () => Promise.resolve([{ paneId: "w1:p2", conversation: sessionOf(1) }]) }),
    await look("agy.exe", 30, { processes: undefined })],
  ["nobody", "nobody", "another", "nobody", "this", "another", "another", undefined]);
});

const agys = (lines: readonly string[]) => lines.map((line, index) => ({ pid: 900 + index, line }));

void test("two lost Windows Geminis both come back, the one just started being no stranger to the other", async (context) => {
  const second = record(2, { agentKind: "gemini", tuple: { ...geminiTuple, value: sessionOf(2) } });
  const lines: string[] = [];
  let busy = true;
  const made = await rig(context, [gemini(), second], { ...windows, agyProcesses: () => Promise.resolve(agys(lines)),
    processInfo: (paneId) => Promise.resolve(paneId === "w1:p2" && busy ? front(10, 11) : front(10)) });
  made.state.answer = () => {
    lines.push(`agy.exe --conversation ${made.state.started.at(-1)!.sessionId}`);
    return Promise.resolve(undefined);
  };
  const panes = [geminiPane(), pane(2, { session: second.tuple })];
  await made.list(panes);
  assert.equal(made.state.started.length, 1);
  busy = false;
  made.state.now += 60_000;
  await made.list(panes);
  assert.deepEqual(made.state.started.map((target) => target.sessionId), [sessionOf(1), sessionOf(2)]);
});

void test("a Windows Gemini waits while an agy of unknown conversation runs, and nothing is typed once one appears", async (context) => {
  for (const [lines, reason] of [
    [["agy.exe"], "another Gemini agent runs here"],
    [["agy.exe -c"], "another Gemini agent runs here"],
    [[`agy.exe --conversation ${sessionOf(9)}`], "another Gemini agent runs here"],
    [undefined, "agy processes unreadable"],
  ] as const) {
    let running: readonly string[] | undefined = lines;
    const made = await rig(context, [gemini()], { ...windows, agyProcesses: () => Promise.resolve(running && agys(running)) });
    await made.list([geminiPane()]);
    await made.list([geminiPane()]);
    assert.deepEqual([made.state.started.length, made.reasons()], [0, [reason]], String(lines));
    running = [];
    made.state.now += 60_000;
    await made.list([geminiPane()]);
    const [target] = made.state.started;
    assert.equal(await target!.stillFree!(), true);
    running = ["agy.exe"];
    assert.equal(await target!.stillFree!(), false);
  }
});

void test("on Windows a Gemini is back when the pane's agy holds its conversation", async () => {
  const running = (session: string) => ({ shell_pid: 10, foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, name: "agy.exe", argv: ["C:\\agy\\agy.exe", "--conversation", session] }] });
  const back = async (info: unknown, held: string | undefined) => await geminiIsBack({ attempts: undefined, daemonIdentity: () => undefined,
    windowsReading: () => held === undefined ? "unknown" : { conversation: held, startedAtMs: 30 },
    lock: { platform: "win32" } }, { paneId: "w1:p1", terminalId: "new-1" }, info, sessionOf(1));
  assert.deepEqual([await back(running(sessionOf(9)), sessionOf(1)), await back(running(sessionOf(1)), undefined),
    await back(running(sessionOf(1)), sessionOf(9)), await back(SHELL, sessionOf(1))], [true, false, false, false]);
});

void test("on Windows mixed-case Gemini locks still require gateway proof", async () => {
  const conversation = sessionOf(1);
  const info = { shell_pid: 10, foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, name: "agy.exe", argv: ["C:\\agy\\agy.exe", "--conversation", sessionOf(9)] }] };
  const checked: string[] = [];
  const back = await geminiIsBack({
    attempts: { geminiConversationRoute: (id) => id === conversation ? "gateway" : "own-login", geminiTerminalLane: () => undefined },
    daemonIdentity: () => undefined, lock: { platform: "win32" },
    windowsReading: () => ({ conversation, startedAtMs: 30 }),
    windowsGatewayBack: (_pane, id) => { checked.push(id); return Promise.resolve(true); },
  }, { paneId: "w1:p1", terminalId: "new-1" }, info, conversation.toUpperCase());
  assert.deepEqual([back, checked], [true, [conversation]]);
});

void test("the Windows restart sweep resumes the recorded conversation after a Gemini session change", async context => {
  const latest = { ...geminiTuple, value: sessionOf(2) };
  const restored = pane(1, { session: geminiTuple });
  const running = { ...agent(1), agent: "agy", agent_session: latest };
  const process = { held: undefined as string | undefined, info: front(10) as unknown };
  const made = await rig(context, [record(1, { agentKind: "gemini", tuple: latest })], {
    ...windows, agyProcesses: () => Promise.resolve([]), processInfo: () => Promise.resolve(process.info),
    geminiBack: (candidate, info, session) => geminiIsBack({
      attempts: undefined, daemonIdentity: () => undefined, lock: { platform: "win32" },
      windowsReading: () => process.held === undefined ? "unknown" : { conversation: process.held, startedAtMs: 42 },
    }, candidate, info, session),
  });
  await made.list([restored]);
  assert.deepEqual(made.state.started.map(target => target.sessionId), [latest.value]);
  process.info = {
    shell_pid: 10, foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, name: "agy.exe", argv: ["C:\\agy\\agy.exe", "--conversation", geminiTuple.value] }],
  };
  await made.list([restored], [running]);
  assert.deepEqual(made.reasons(), ["started but not seen"]);
  process.held = latest.value;
  await made.list([restored], [running]);
  assert.deepEqual(made.reasons(), []);
  assert.equal(made.state.started.length, 1);
});

void test("on Windows a gateway Gemini back requires its starter proof for the held lock", async () => {
  const argv = ["C:\\agy\\agy.exe", "--conversation", sessionOf(1)];
  const info = { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, name: "agy.exe", argv }] };
  const attempts = { geminiConversationRoute: () => "gateway" as const, geminiTerminalLane: () => undefined };
  let proved = false;
  const back = () => geminiIsBack({
    attempts, daemonIdentity: () => undefined, lock: { platform: "win32" },
    windowsReading: () => ({ conversation: sessionOf(2), startedAtMs: 30 }),
    windowsGatewayBack: (pane, conversation) => Promise.resolve(proved && pane.startedAtMs === 30 && conversation === sessionOf(2)),
  }, { paneId: "w1:p1", terminalId: "new-1" }, info, sessionOf(2));
  assert.equal(await back(), false);
  proved = true;
  assert.equal(await back(), true);
});

void test("the read right before a Windows Gemini is typed joins no other one", async (context) => {
  let reads = 0;
  const made = await rig(context, [gemini()], { ...windows, agyProcesses: () => { reads += 1; return Promise.resolve([]); } });
  await made.list([geminiPane()]);
  const [target] = made.state.started;
  reads = 0;
  await Promise.all([target!.stillFree!(), target!.stillFree!()]);
  assert.equal(reads, 2);
});

void test("a Windows Gemini whose agent records cannot be read at its start is asked again", async (context) => {
  let stored: string | undefined;
  let path = "";
  const made = await rig(context, [gemini()], { ...windows, agyProcesses: () => {
    if (stored === undefined) { stored = readFileSync(path, "utf8"); writeFileSync(path, "not json"); }
    return Promise.resolve([]);
  } });
  path = made.path;
  await made.list([geminiPane()]);
  assert.equal(made.state.started.length, 0);
  writeFileSync(path, stored!);
  made.state.now += 60_000;
  await made.list([geminiPane()]);
  assert.equal(made.state.started.length, 1);
});

void test("a Gemini refusal that passes is tried again and a final one is named in its own words", async (context) => {
  const refused = (code: LocalResumeRefusal["code"], cause: string | undefined) =>
    () => Promise.reject(new LocalResumeRefusal("refused", code, true, false, false, false, false, cause));
  for (const [code, cause, reason, retried] of [
    ["gateway-unreachable", "Model gateway unreachable.", "gateway unreachable", true],
    ["gateway-unreachable", "Gemini gateway port not ready.", "gateway port not ready", true],
    ["launch-precondition-failed", "Herdr's restore setting could not be checked.", "Herdr config unchecked", true],
    ["gateway-unreachable", "Fleet mode change pending.", "mode change pending", true],
    ["reader-unavailable", undefined, "agy reader unavailable", true],
    ["gateway-unreachable", "Gateway rejected this machine's key.", "Gateway rejected this machine's key.", false],
    ["launch-precondition-failed", "Gateway conversation was not recorded.", "Gateway conversation was not recorded.", false],
  ] as const) {
    const made = await rig(context, [gemini()]);
    made.state.answer = refused(code, cause);
    await made.list([geminiPane()]);
    await made.list([geminiPane()]);
    assert.deepEqual(made.reasons(), [reason], cause ?? code);
    made.state.now += 60_000;
    await made.list([geminiPane()]);
    assert.equal(made.state.started.length, retried ? 2 : 1, cause ?? code);
  }
});

void test("a Claude or Codex refusal is judged as before, whatever its cause says", async (context) => {
  for (const [code, final, cause, reason] of [
    ["reader-unavailable", true, undefined, "start refused"],
    ["gateway-unreachable", false, "Model gateway unreachable.", "waiting"],
    ["gateway-unreachable", true, "Gateway route missing.", "start refused"],
  ] as const) {
    for (const kind of [record(1), codex()]) {
      const made = await rig(context, [kind]);
      made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", code, true, false, final, false, false, cause));
      const panes = [kind.agentKind === "codex" ? codexPane() : pane(1)];
      await made.list(panes);
      await made.list(panes);
      assert.deepEqual(made.reasons(), [reason], `${kind.agentKind} ${cause ?? code}`);
    }
  }
});

void test("a Gemini whose lock cannot be read says so, and one opened meanwhile is not typed", async (context) => {
  let held: boolean | undefined;
  const made = await rig(context, [gemini()], { geminiHeld: () => Promise.resolve(held) });
  await made.list([geminiPane()]);
  await made.list([geminiPane()]);
  assert.deepEqual([made.state.started.length, made.reasons()], [0, ["lock unreadable"]]);
  held = false;
  made.state.now += 60_000;
  await made.list([geminiPane()]);
  const [target] = made.state.started;
  assert.equal(await target!.stillFree!(), true);
  held = true;
  assert.equal(await target!.stillFree!(), false);
});

void test("a Gemini resume is free only when its lock is read as not held", async (context) => {
  for (const [held, free] of [[false, true], [true, false], [undefined, false]] as const) {
    let answer: boolean | undefined = false;
    let stillFree: (() => Promise<boolean>) | undefined;
    const made = await rig(context, [gemini()], { geminiHeld: () => Promise.resolve(answer),
      resume: (request) => { stillFree = (request as unknown as { stillFree?: () => Promise<boolean> }).stillFree; return Promise.resolve(); } });
    await made.list([geminiPane()]);
    answer = held;
    assert.equal(await stillFree?.(), free, String(held));
  }
});

void test("a held upgrade lock starts nothing until it is free", async (context) => {
  const made = await rig(context, [record(1)]);
  const install = await takeHerdrUpgradeLock(made.root);
  await made.list([pane(1)]);
  assert.deepEqual([made.state.started.length, made.reasons(), await made.tried(1)], [0, ["waiting"], undefined]);
  install!.release();
  await made.list([pane(1)]);
  assert.equal(made.state.started.length, 1);
});

/** Starts that stay in flight until each is answered, with what an install finds meanwhile. */
async function startsInFlight(context: TestContext, count: number) {
  const made = await rig(context, Array.from({ length: count }, (_, index) => record(index + 1)));
  const answers: PromiseWithResolvers<unknown>[] = [];
  const reached = Promise.withResolvers<void>();
  made.state.answer = () => {
    const answer = Promise.withResolvers<unknown>();
    if (answers.push(answer) === count) reached.resolve();
    return answer.promise;
  };
  made.send(Array.from({ length: count }, (_, index) => pane(index + 1)), []);
  await reached.promise;
  const installGetsIt = async () => {
    const lock = await takeHerdrUpgradeLock(made.root);
    lock?.release();
    return lock !== undefined;
  };
  return { made, answers, installGetsIt };
}

void test("an install gets the upgrade lock only after every start has settled", async (context) => {
  const { made, answers, installGetsIt } = await startsInFlight(context, 2);
  assert.deepEqual([made.state.takes, await installGetsIt()], [1, false]);
  answers[0]!.resolve(undefined);
  await made.sweep.idle();
  assert.equal(await installGetsIt(), false);
  answers[1]!.resolve(undefined);
  await made.sweep.settled();
  assert.equal(await installGetsIt(), true);
});

void test("a start that throws frees the upgrade lock", async (context) => {
  const { made, answers, installGetsIt } = await startsInFlight(context, 1);
  assert.equal(await installGetsIt(), false);
  answers[0]!.reject(new Error("the pane closed"));
  await made.sweep.settled();
  assert.equal(await installGetsIt(), true);
});

void test("after the host link drops this machine still gets the last list", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  made.sweep.linkLost();
  const local = await made.sweep.lastAnswer();
  assert.deepEqual([local.state, local.state === "listed" && local.entries.map((entry) => [entry.paneId, entry.reason])],
    ["listed", [["w1:p1", "waiting"]]]);
  assert.equal((await made.sweep.answer()).state, "waiting");
  made.sweep.reset();
  assert.equal((await made.sweep.lastAnswer()).state, "waiting");
});

void test("the upgrade lock is held only while its holder has it", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-upgrade-lock-"));
  context.after(async () => await rm(root, { recursive: true, force: true }));
  const holder = await tryTakeRunLock(herdrUpgradeLockPath(root));
  assert.equal(holder.kind, "held");
  assert.equal(await takeHerdrUpgradeLock(root), undefined);
  if (holder.kind === "held") holder.lock.release();
  (await takeHerdrUpgradeLock(root))!.release();
});

void test("a Herdr refusal of the launch's arguments is named and not tried again", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", "daemon-refused", true, false, true));
  await made.list([pane(1)]);
  made.state.now += 600_000;
  await made.list([pane(1)]);
  assert.deepEqual([made.reasons(), made.state.started.length], [["start refused"], 1]);
});

void test("a dismissal keeps a mark that changed after it was judged", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  const newer = { cwd: FOLDER, working: false };
  let judged = false;
  const answer = await made.sweep.answer(idOf(1), () => {
    if (judged) return;
    judged = true;
    made.rewrite([{ cairnAgentId: idOf(1), attached: newer }]);
  });
  assert.equal(answer.refused, "the agent changed");
  assert.equal(await marked(made, 1), true);
});

void test("a dismissal whose budget ends while its write waits takes no mark away", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  let calls = 0;
  await assert.rejects(made.sweep.answer(idOf(1), () => {
    if (++calls > 1) throw new Error("action budget expired");
  }), /budget expired/u);
  assert.equal(await marked(made, 1), true);
});

void test("more than four lost agents start four at a time and all of them start", async (context) => {
  const indexes = [1, 2, 3, 4, 5, 6];
  const made = await rig(context, indexes.map((index) => record(index)));
  const held: (() => void)[] = [];
  const four = Promise.withResolvers<void>();
  const six = Promise.withResolvers<void>();
  made.state.answer = () => new Promise<void>((resolve) => {
    held.push(resolve);
    if (made.state.started.length === 4) four.resolve();
    if (made.state.started.length === 6) six.resolve();
  });
  made.send(indexes.map((index) => pane(index)), []);
  await four.promise;
  await made.sweep.idle();
  assert.equal(made.state.started.length, 4);
  assert.deepEqual(made.reasons().filter((reason) => reason === "waiting").length, 2);
  for (const release of held.splice(0)) release();
  await six.promise;
  assert.equal(made.state.started.length, 6);
  for (const release of held) release();
  await made.sweep.settled();
});

void test("a late host and then a late gateway only delay the start, with a pause that doubles to a minute", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  assert.deepEqual(made.reasons(), ["waiting"]);
  assert.equal(await made.tried(1), undefined);
  made.state.ready = true;
  made.state.answer = refusal("gateway-unreachable");
  const pauses = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
  await made.list([pane(1)]);
  for (const [attempt, pause] of pauses.entries()) {
    assert.equal(made.state.started.length, attempt + 1);
    assert.equal(await made.tried(1), undefined);
    made.state.now += pause - 1;
    await made.list([pane(1)]);
    assert.equal(made.state.started.length, attempt + 1);
    assert.deepEqual(made.reasons(), ["waiting"]);
    made.state.now += 1;
    await made.list([pane(1)]);
  }
});

void test("a final refusal is named and not tried again", async (context) => {
  for (const [answer, reason] of [
    [refusal("gateway-unreachable", true, true), "no login route"],
    [refusal("bypass-not-allowed"), "bypass not allowed"],
    [refusal("profile-unverified"), "pinned profile"],
  ] as const) {
    const made = await rig(context, [record(1)]);
    made.state.answer = answer;
    await made.list([pane(1)]);
    made.state.now += 600_000;
    await made.list([pane(1)]);
    assert.deepEqual(made.reasons(), [reason]);
    assert.equal(made.state.started.length, 1);
  }
});

void test("a start with an uncertain end is looked at and never made again", async (context) => {
  for (const answer of [
    () => Promise.reject(new Error("Session resume is unconfirmed.")),
    refusal("busy", false),
  ]) {
    const made = await rig(context, [record(1)]);
    made.state.answer = answer;
    await made.list([pane(1)]);
    made.state.now += 600_000;
    await made.list([pane(1)]);
    assert.deepEqual(made.reasons(), ["started but not seen"]);
    assert.equal(made.state.started.length, 1);
    assert.equal(await made.tried(1), "new-1");
    made.state.processes.set("w1:p1", resumed(sessionOf(1)));
    await made.list([pane(1)], [agent(1)]);
    assert.deepEqual(made.reasons(), []);
  }
});

void test("a second Herdr restart during a start begins again in the newer terminal", async (context) => {
  const made = await rig(context, [record(1)]);
  const first = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  made.state.answer = async () => {
    reached.resolve();
    await first.promise;
    throw new LocalResumeRefusal("stale", "stale-daemon-generation", false);
  };
  made.send([pane(1)], []);
  await reached.promise;
  const second = Promise.withResolvers<void>();
  made.state.answer = () => {
    second.resolve();
    return Promise.resolve();
  };
  made.send([pane(1, { terminalId: "newer-1" })], [], 2);
  // An attempt kept from the first connection would call the newer terminal's loss a closed pane.
  await made.sweep.idle();
  assert.deepEqual(made.reasons(), ["restarting"]);
  await second.promise;
  first.resolve();
  await made.sweep.settled();
  assert.deepEqual(made.state.started.map((target) => target.terminalId), ["new-1", "newer-1"]);
  assert.equal(await made.tried(1), "newer-1");
  // The old start's late answer must not stand in for the newer attempt, which can still prove itself back.
  made.state.processes.set("w1:p1", resumed(sessionOf(1)));
  await made.list([pane(1, { terminalId: "newer-1" })], [agent(1, "newer-1")], 2);
  assert.deepEqual(made.reasons(), []);
});

void test("a connector restart alone starts nothing", async (context) => {
  const kept = await rig(context, [record(1)]);
  await kept.list([pane(1, { terminalId: "old-1", agent: "claude" })], [agent(1, "old-1")]);
  assert.deepEqual(kept.state.started, []);
  assert.deepEqual(kept.reasons(), []);
  const tried = await rig(context, [record(1, { attached: { cwd: FOLDER, tried: "new-1" } })]);
  await tried.list([pane(1)]);
  assert.deepEqual(tried.state.started, []);
  assert.deepEqual(tried.reasons(), ["started but not seen"]);
});

void test("nothing starts where the attempt cannot be recorded", async (context) => {
  const failed = await rig(context, [record(1)], { write: () => undefined });
  await failed.list([pane(1)]);
  assert.deepEqual(failed.state.started, []);
  assert.deepEqual(failed.reasons(), ["waiting"]);
});

void test("nothing runs while Herdr may still restore agents itself", async (context) => {
  for (const config of ["", "[session]\nresume_agents_on_restore = true\n"]) {
    const made = await rig(context, [record(1)], {}, config);
    await made.list([pane(1)]);
    assert.deepEqual(made.state.started, []);
    assert.deepEqual(made.reasons(), ["waiting"]);
  }
  const upgrading: Rig = await rig(context, [record(1)]);
  await writeFile(join(upgrading.root, "config.toml.cairn-member-restore.json"), "{}");
  await upgrading.list([pane(1)]);
  assert.deepEqual(upgrading.state.started, []);
});

void test("a refusal that will not pass by itself is named once and not tried again", async (context) => {
  for (const [code, reason] of [
    ["session-not-found", "no saved conversation for its folder"],
    ["session-live", "another session"],
    ["name-taken", "start refused"],
  ] as const) {
    const made = await rig(context, [record(1)]);
    made.state.answer = refusal(code);
    await made.list([pane(1)]);
    made.state.now += 600_000;
    await made.list([pane(1)]);
    assert.deepEqual(made.reasons(), [reason]);
    assert.equal(made.state.started.length, 1);
  }
});

void test("a pane whose processes cannot be read holds back no other pane and is logged once", async (context) => {
  const made = await rig(context, [record(1), record(2)], {
    processInfo: (paneId) => paneId === "w1:p1" ? Promise.reject(new Error("pane closed")) : Promise.resolve(SHELL),
  });
  await made.list([pane(1), pane(2)]);
  await made.list([pane(1), pane(2)], [agent(2)]);
  assert.deepEqual(made.state.started.map((target) => target.paneId), ["w1:p2"]);
  assert.equal(made.state.lines.filter((line) => line.endsWith("processes unread")).length, 1);
});

void test("a list with no missing agent asks the gate, the folder and the processes for nothing", async (context) => {
  const asked: string[] = [];
  const made = await rig(context, [record(1)], {
    gate: {
      detail: "",
      generationChanged: () => { asked.push("generation"); },
      verify: () => { asked.push("verify"); return Promise.resolve(undefined); },
    },
    folderExists: () => { asked.push("folder"); return Promise.resolve(true); },
    processInfo: () => { asked.push("processes"); return Promise.resolve(SHELL); },
  });
  for (const generation of [1, 1, 2]) await made.list([pane(1, { terminalId: "old-1", agent: "claude" })], [agent(1, "old-1")], generation);
  assert.deepEqual(asked, []);
});

void test("lists of one connection with a missing agent run the Herdr config check once", async (context) => {
  let checks = 0;
  const made = await rig(context, [record(1)], {}, undefined, () => {
    checks += 1;
    return Promise.resolve(true);
  });
  made.state.ready = false;
  await made.list([pane(1)]);
  await made.list([pane(1)]);
  assert.deepEqual(made.reasons(), ["waiting"]);
  assert.equal(checks, 1);
});

void test("an upgrade that begins between two lists stops every later start", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  await writeFile(join(made.root, "config.toml.cairn-member-restore.json"), "{}");
  made.state.ready = true;
  await made.list([pane(1)]);
  await made.list([pane(1)]);
  assert.deepEqual(made.state.started, []);
});

void test("on Windows a pane is started in only while its shell alone is in front and has no child", async (context) => {
  const unread: ProcessTableRead = { kind: "failed", reason: "timeout", detail: "slow", durationMs: 0 };
  for (const [info, read, starts, reads] of [
    [front(10), table(), 1, 1], [front(10), table(11), 0, 1], [front(10), unread, 0, 1],
    [front(10, 11), table(), 0, 0], [front(11), table(), 0, 0], [undefined, table(), 0, 0],
  ] as const) {
    let asked = 0;
    const made = await rig(context, [record(1)], {
      platform: "win32", processInfo: () => Promise.resolve(info),
      processTable: () => { asked += 1; return Promise.resolve(read); },
    });
    await made.list([pane(1)]);
    assert.deepEqual([made.state.started.length, asked], [starts, reads]);
  }
});

void test("on Windows a Codex is resumed after a restart", async (context) => {
  const made = await rig(context, [codex()], { platform: "win32", processInfo: () => Promise.resolve(front(10)) });
  await made.list([codexPane()]);
  assert.deepEqual(made.state.started.map((target) => [target.kind, target.sessionId, target.unasked]), [["codex", sessionOf(1), true]]);
});

void test("the Windows command lines name a running node program's arguments", {
  skip: process.platform !== "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async (context) => {
  // This test file runs in its own node.exe, whose command line names it.
  const lines = await readWindowsCommandLines(CONNECTOR_TEST_HANG_CEILING_MS, 4 * 1024 * 1024, context.signal);
  assert.equal(lines?.some((line) => line.includes("restart-sweep")), true);
});

void test("a resume whose read ran out of time is tried again after the pause, with no other name", async (context) => {
  const made = await rig(context, [codex()], { platform: "win32", processInfo: () => Promise.resolve(front(10)) });
  made.state.answer = refusal("budget-expired");
  await made.list([codexPane()]);
  await made.list([codexPane()]);
  assert.deepEqual([made.state.started.length, made.reasons()], [1, ["waiting"]]);
  made.state.answer = () => Promise.resolve(undefined);
  made.state.now += 2_000;
  await made.list([codexPane()]);
  assert.equal(made.state.started.length, 2);
});

void test("the Windows command lines are not read where a codex.exe shows none or the answer is no JSON", () => {
  const said: string[] = [];
  const read = (text: string) => parseWindowsCommandLines(text, 4_096, message => { said.push(message); });
  const node = { name: "node.exe", line: "node codex.js" };
  assert.deepEqual(read(JSON.stringify([node, { name: "cmd.exe", line: null }])), ["node codex.js"]);
  assert.equal(read(JSON.stringify([node, { name: "Codex.exe", line: null }])), undefined);
  assert.equal(read("hidden-word not json"), undefined);
  assert.deepEqual([said.length, said.join().includes("hidden")], [1, false]);
});

void test("the Windows command lines are not read where an agy.exe shows none", () => {
  const rows = JSON.stringify([{ name: "agy.exe", line: null }]);
  assert.equal(parseWindowsCommandLines(rows, 4_096, () => undefined, "agy"), undefined);
});

void test("on Windows a busy pane reads the process table once per pause", async (context) => {
  let asked = 0;
  const made = await rig(context, [record(1)], {
    platform: "win32", processInfo: () => Promise.resolve(front(10)),
    processTable: () => { asked += 1; return Promise.resolve(table(11)); },
  });
  for (let count = 0; count < 3; count += 1) await made.list([pane(1)]);
  assert.equal(asked, 1);
  made.state.now += 2_000;
  await made.list([pane(1)]);
  assert.equal(asked, 2);
  assert.deepEqual(made.reasons(), ["waiting"]);
});

void test("a refused agent that a person resumes by hand in its pane is no longer reported", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.answer = refusal("session-not-found");
  await made.list([pane(1)]);
  assert.deepEqual(made.reasons(), ["no saved conversation for its folder"]);
  made.state.processes.set("w1:p1", resumed(sessionOf(1)));
  await made.list([pane(1)], [agent(1)]);
  assert.deepEqual(made.reasons(), []);
});

void test("closing a pane while Herdr runs loses nobody", async (context) => {
  const kept = await rig(context, [record(1)]);
  await kept.list([pane(1, { terminalId: "old-1", agent: "claude" })], [agent(1, "old-1")]);
  await kept.list([]);
  assert.deepEqual([kept.reasons(), kept.state.lines], [[], []]);
  for (const back of [false, true]) {
    const made = await rig(context, [record(1)]);
    await made.list([pane(1)]);
    if (back) {
      made.state.processes.set("w1:p1", resumed(sessionOf(1)));
      await made.list([pane(1)], [agent(1)]);
    }
    await made.list([]);
    assert.deepEqual(made.reasons(), []);
  }
});

void test("a refusing gate is logged once per reason and asked again after ten seconds", async (context) => {
  let asked = 0;
  let answer: "herdr-config-unverified" | "herdr-native-restore-unverified" = "herdr-config-unverified";
  const made = await rig(context, [record(1)], {
    gate: { detail: "", generationChanged: () => undefined, verify: () => { asked += 1; return Promise.resolve(answer); } },
  });
  await made.list([pane(1)]);
  made.state.now += 9_999;
  await made.list([pane(1)]);
  assert.equal(asked, 1);
  made.state.now += 1;
  await made.list([pane(1)]);
  assert.equal(asked, 2);
  answer = "herdr-native-restore-unverified";
  made.state.now += 10_000;
  await made.list([pane(1)]);
  assert.deepEqual(made.state.lines, [
    "restart sweep: nothing restarts: herdr-config-unverified",
    "restart sweep: nothing restarts: herdr-native-restore-unverified",
  ]);
});

void test("lists replaced while a pane is assessed start nothing", async (context) => {
  const held = Promise.withResolvers<boolean>();
  const reached = Promise.withResolvers<void>();
  let asked = 0;
  const made = await rig(context, [record(1)], {
    folderExists: () => {
      asked += 1;
      if (asked > 1) return Promise.resolve(true);
      reached.resolve();
      return held.promise;
    },
  });
  made.send([pane(1)], []);
  await reached.promise;
  made.send([pane(1, { terminalId: "newer-1" })], [], 2);
  held.resolve(true);
  await made.sweep.settled();
  assert.deepEqual(made.state.started.map((target) => target.terminalId), ["newer-1"]);
});

void test("a late refusal leaves the mark of a newer attempt in place", async (context) => {
  const made = await rig(context, [record(1)]);
  const first = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  made.state.answer = async () => {
    reached.resolve();
    await first.promise;
    return await refusal("busy")();
  };
  made.send([pane(1)], []);
  await reached.promise;
  const second = Promise.withResolvers<void>();
  made.state.answer = () => {
    second.resolve();
    return Promise.resolve();
  };
  made.send([pane(1, { terminalId: "newer-1" })], [], 2);
  await second.promise;
  first.resolve();
  await made.sweep.settled();
  assert.equal(await made.tried(1), "newer-1");
});

void test("a pane where a person already started the agent by hand is not started again", async (context) => {
  const made = await rig(context, [record(1, { launchPaneId: "w1:p1", launchTerminalId: "new-1" })]);
  await made.list([pane(1)]);
  assert.deepEqual(made.reasons(), ["started but not seen"]);
  assert.deepEqual(made.state.started, []);
});

void test("an agent is back when its process names the session in any spelling", async (context) => {
  for (const spelled of [["-r", sessionOf(1)], [`--resume=${sessionOf(1)}`]]) {
    const made = await rig(context, [record(1)]);
    await made.list([pane(1)]);
    made.state.processes.set("w1:p1", {
      shell_pid: 10, foreground_process_group_id: 20,
      foreground_processes: [{ pid: 20, name: "claude", argv: ["claude", ...spelled] }],
    });
    await made.list([pane(1)], [agent(1)]);
    assert.deepEqual(made.reasons(), [], spelled.join(" "));
  }
});

const NPM_CODEX = ["C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"];

void test("a Codex on Windows is back when node or codex.exe names the session", async (context) => {
  for (const [name, program] of [["node.exe", NPM_CODEX], ["codex.exe", ["C:\\Tools\\codex.exe"]]] as const) {
    let info: unknown = front(10);
    const made = await rig(context, [codex()], { platform: "win32", processInfo: () => Promise.resolve(info) });
    await made.list([codexPane()]);
    assert.equal(made.state.started.length, 1, name);
    info = { shell_pid: 10, foreground_process_group_id: 20,
      foreground_processes: [{ pid: 20, name, argv: [...program, "resume", sessionOf(1)] }] };
    await made.list([codexPane({ agent: "codex" })], [newCodex]);
    assert.deepEqual(made.reasons(), [], name);
  }
});

void test("a connection that changes while the mark is written leaves no mark behind", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.written = () => {
    made.state.written = () => undefined;
    made.sweep.reset();
  };
  await made.list([pane(1)]);
  assert.equal(made.state.started.length, 0);
  assert.equal(await made.tried(1), undefined);
  await made.list([pane(1)]);
  assert.deepEqual(made.state.started.map((target) => target.terminalId), ["new-1"]);
});

void test("a connection that changes while a pane is read raises no error", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  await rewriteIdentityHints(made.path, [{ cairnAgentId: idOf(1), lastBoundTerminalId: "new-1", lastBoundPaneId: "w1:p1" }]);
  // With no agent listed the read ends at once, so only the list itself can change the connection inside it.
  const agents: RawAgentSnapshot[] = [];
  agents.some = () => {
    made.sweep.reset();
    return false;
  };
  await made.list([pane(1)], agents);
  assert.deepEqual(made.reasons(), ["waiting"]);
  assert.deepEqual(made.state.lines.filter((line) => line.includes("failed")), []);
});

const rebind = async (made: Rig) => await rewriteIdentityHints(made.path,
  [{ cairnAgentId: idOf(1), lastBoundTerminalId: "new-1", lastBoundPaneId: "w1:p1" }]);
const listed = (made: Rig) => made.sweep.entries().map((entry) => [entry.cairnAgentId, entry.reason]);

/** What the binder does to the marks for one list, `at` a time on its clock. */
async function unmarked(made: Rig, panes: readonly ListedPane[], counts: { since: ReadonlyMap<string, number> }, at: number) {
  const view = { panes, run: made.run, counts, nowMs: at };
  const stamped = stampFeedEvent({ event: "agent.list", agents: [] }, await readAgentIdentities(made.path), "default", () => undefined, view);
  counts.since = stamped.goneSince ?? counts.since;
  return stamped.attachments.filter((update) => "attached" in update && update.attached === null).map((update) => update.cairnAgentId);
}

void test("an old session already on the new terminal in a run's first list is listed, and stays listed once that agent exits", async (context) => {
  const made = await rig(context, [record(1)]);
  made.send([pane(1, { agent: "claude" })], [agent(1)]);
  // The connector's own write for this list, which moves the record onto the listed terminal.
  await rebind(made);
  await made.sweep.settled();
  assert.deepEqual(made.reasons(), ["another session"]);
  await made.list([pane(1)]);
  assert.deepEqual([made.sweep.entries().map((entry) => entry.cairnAgentId), made.state.started], [[idOf(1)], []]);
});

void test("a new connection forgets the gate's refusal, one still being checked included", async (context) => {
  const asked = Promise.withResolvers<void>();
  let held = Promise.withResolvers<"herdr-config-unverified">();
  const made = await rig(context, [record(1)], {
    gate: { detail: "", generationChanged: () => undefined, verify: () => { asked.resolve(); return held.promise; } },
  });
  made.send([pane(1)]);
  await asked.promise;
  made.sweep.reset();
  held.resolve("herdr-config-unverified");
  await made.sweep.settled();
  assert.deepEqual(await made.sweep.lastAnswer(), { state: "waiting" });
  held = Promise.withResolvers();
  held.resolve("herdr-config-unverified");
  await made.list([pane(1)]);
  assert.ok("refused" in await made.sweep.lastAnswer());
  made.sweep.reset();
  assert.deepEqual(await made.sweep.lastAnswer(), { state: "waiting" });
});

void test("once the restore check refuses within one connection, an agent that is back leaves and one that is not stays", async (context) => {
  let refuses = false;
  const made = await rig(context, [record(1), record(2)], {
    gate: { detail: "", generationChanged: () => undefined, verify: () => Promise.resolve(refuses ? "herdr-config-unverified" : undefined) },
  });
  made.state.ready = false;
  await made.list([pane(1), pane(2)]);
  refuses = true;
  made.state.processes.set("w1:p1", resumed(sessionOf(1)));
  await made.list([pane(1), pane(2)], [agent(1)]);
  assert.deepEqual(listed(made), [[idOf(2), "waiting"]]);
  assert.deepEqual([await answered(made, idOf(2)), await marked(made, 2)], [[], false]);
});

void test("an agent resumed by hand in another pane leaves the not-back list", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1), pane(2)]);
  made.state.processes.set("w1:p2", resumed(sessionOf(1)));
  await made.list([pane(1), pane(2)], [agent(2, "new-2", "w1:p2", sessionOf(1))]);
  assert.deepEqual(listed(made), []);
});

void test("an agent that is not back stays listed across a connection that still shows one of the run's terminals", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  await rebind(made);
  await made.list([pane(1)], [], 2);
  assert.deepEqual(made.sweep.entries().map((entry) => entry.cairnAgentId), [idOf(1)]);
});

void test("an agent resumed with no session on its command line is back by Claude's session file, and its mark goes after it exits", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.processes.set("w1:p1", {
    shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, name: "claude", argv: ["claude", "--continue"] }],
  });
  made.send([pane(1, { agent: "claude" })], [agent(1)]);
  await rebind(made);
  await made.sweep.settled();
  const file = { pid: 20, sessionId: sessionOf(1), procStart: PROCESS_STARTED, status: "idle", statusUpdatedAt: 1 };
  for (const unreadable of ["{", JSON.stringify({ ...file, procStart: "Thu Dec 24 07:00:00 2026" })]) {
    made.state.sessionFiles["20.json"] = unreadable;
    await made.list([pane(1, { agent: "claude" })], [agent(1)]);
    assert.deepEqual(listed(made), [[idOf(1), "another session"]]);
  }
  made.state.sessionFiles["20.json"] = JSON.stringify({ ...file, procStart: PROCESS_STARTED_AGAIN });
  await made.list([pane(1, { agent: "claude" })], [agent(1)]);
  assert.deepEqual(listed(made), []);
  const counts = { since: new Map<string, number>() };
  assert.deepEqual(await unmarked(made, [pane(1)], counts, 0), []);
  assert.deepEqual(await unmarked(made, [pane(1)], counts, 60_000), [idOf(1)]);
});

type Home = Readonly<{
  name: string;
  /** The run's first list, then the ones after it. */
  first?: readonly ListedPane[];
  others?: readonly AgentIdentityRecord[];
  then: readonly (readonly ListedPane[])[];
  listed: boolean;
  marked: boolean;
  startsIn?: string;
}>;

const moved = pane(1, { paneId: "w2:p1" });
const stranger = { paneId: "w1:p1", terminalId: "fresh-1", cwd: "/work/two" };
const HOMES: readonly Home[] = [
  { name: "restored", then: [[pane(1)]], listed: true, marked: true, startsIn: "w1:p1" },
  { name: "moved to another workspace", then: [[moved]], listed: true, marked: true, startsIn: "w2:p1" },
  { name: "moved, and its old ID given to a new pane", then: [[moved, stranger]], listed: true, marked: true, startsIn: "w2:p1" },
  { name: "moved onto the ID another lost agent had", others: [record(2, { lastBoundPaneId: "w2:p1" })], then: [[moved]], listed: true, marked: true, startsIn: "w2:p1" },
  { name: "closed", then: [[pane(2)]], listed: false, marked: false },
  { name: "moved and then closed, its first ID given to a new pane", then: [[moved], [stranger]], listed: false, marked: false, startsIn: "w2:p1" },
  { name: "closed and its ID given to a new pane", then: [[stranger]], listed: true, marked: true },
  { name: "a new shell in the same pane", then: [[pane(1, { terminalId: "fresh-1" })]], listed: true, marked: true },
  { name: "never restored", first: [pane(2)], then: [[pane(2)]], listed: true, marked: true },
  { name: "never restored and its ID given to a new pane", first: [pane(2)], then: [[pane(2), pane(1, { terminalId: "fresh-1" })], [pane(2)]], listed: true, marked: true },
];

for (const row of HOMES) {
  void test(`a missing agent's pane is a terminal: ${row.name}`, async (context) => {
    const made = await rig(context, [record(1), ...row.others ?? []]);
    made.state.ready = false;
    await made.list(row.first ?? [pane(1)]);
    made.state.ready = true;
    const counts = { since: new Map<string, number>() };
    let at = 0;
    let removed: string[] = [];
    for (const panes of row.then) {
      await made.list(panes);
      await unmarked(made, panes, counts, at);
      removed = await unmarked(made, panes, counts, at += 60_000);
    }
    const shown = made.sweep.entries().filter((entry) => entry.cairnAgentId === idOf(1)).map((entry) => entry.paneId);
    assert.deepEqual([shown, removed.includes(idOf(1))], [row.listed ? [row.startsIn] : [], !row.marked]);
    assert.deepEqual(made.state.started.map((target) => target.paneId), row.startsIn === undefined ? [] : [row.startsIn]);
  });
}

const answered = async (made: Rig, dismiss?: string) => {
  const answer = await made.sweep.answer(dismiss);
  assert.equal(answer.state, "listed");
  return answer.state === "listed" ? answer.entries : [];
};
const marked = async (made: Rig, index: number) => {
  const store = await readAgentIdentities(made.path);
  assert.equal(store.kind, "ok");
  return store.kind === "ok" && store.records.find((entry) => entry.cairnAgentId === idOf(index))?.attached !== undefined;
};
const commandFor = (name: string, kind: string, folder = `${FOLDER}`, terminal = "new-1") =>
  `cairn lane resume ${name} --kind ${kind} --pane w1:p1 --terminal ${terminal} --cwd ${folder} --session ${sessionOf(1)}`;

type Text = Readonly<{
  reason: string;
  records?: readonly AgentIdentityRecord[];
  panes?: readonly ListedPane[];
  options?: Partial<RestartSweepOptions>;
  answer?: () => Promise<unknown>;
  config?: string;
  agents?: readonly RawAgentSnapshot[];
  kind?: string;
  name?: string | null;
  paneId?: string | null;
  command: boolean;
}>;

const TEXTS: readonly Text[] = [
  { reason: "restarting", answer: () => new Promise(() => undefined), command: false },
  { reason: "waiting", options: { ready: () => false }, command: false },
  { reason: "no pane", panes: [], paneId: null, command: false },
  { reason: "folder gone", options: { folderExists: () => Promise.resolve(false) }, command: false },
  { reason: "another folder", panes: [pane(1, { cwd: "/work/two" })], command: false },
  { reason: "another session", panes: [pane(1, { agent: "claude" })], command: false },
  { reason: "held by two panes", panes: [pane(1), pane(2, { session: tupleOf(1) })], command: false },
  { reason: "no name or settings recorded", records: [without("lastName")], name: null, command: false },
  { reason: "bypass not allowed", answer: refusal("bypass-not-allowed"), command: false },
  { reason: "no login route", answer: refusal("claude-signed-out"), command: false },
  { reason: "pinned profile", options: { checkProfile: () => Promise.reject(new Error("pinned")) }, command: false },
  { reason: "started but not seen", answer: () => Promise.reject(new Error("unconfirmed")), command: true },
  { reason: "waiting for you", records: [codex()], panes: [codexPane()], kind: "codex", command: true,
    answer: () => Promise.reject(new LocalResumeRefusal("refused", "launch-precondition-failed", true, false, false, true)) },
  { reason: "waiting for you", records: [codex()], panes: [codexPane()], options: { platform: "win32", processInfo: () => Promise.resolve(front(10)) }, kind: "codex",
    command: true, answer: () => Promise.reject(new LocalResumeRefusal("refused", "launch-precondition-failed", true, false, false, true)) },
  { reason: "another Codex version", records: [codex()], panes: [codexPane()], kind: "codex", command: false, answer: refusal("codex-version-mismatch") },
  { reason: "no login route", records: [codex()], panes: [codexPane()], kind: "codex", command: false, answer: refusal("codex-signed-out") },
  { reason: "no saved conversation for its folder", records: [codex()], panes: [codexPane()], kind: "codex", command: false, answer: refusal("session-not-found") },
  { reason: "no name or settings recorded", records: [without("launchSettings")], command: true },
  { reason: "another session", records: [record(1, { attached: { cwd: FOLDER, working: true, otherSession: true } })], command: false },
  { reason: "no saved conversation for its folder", answer: refusal("session-not-found"), command: false },
  { reason: "start refused", answer: refusal("name-taken"), command: false },
  { reason: "pinned profile", records: [codex({ codexProfileDigest: "a".repeat(64) })], panes: [codexPane()], kind: "codex", command: false },
  { reason: "another session", records: [record(1, { agentKind: "codex" })], panes: [pane(1, { agent: "codex" })], kind: "codex", command: false },
];

for (const row of TEXTS) {
  void test(`the not-back list gives the reason and the command: ${row.reason}${row.kind === undefined ? "" : ` (${row.kind})`}${row.records?.[0]?.codexProfileDigest === undefined ? "" : " (pinned)"}${row.command ? "" : ", no command"}${row.config === undefined ? "" : " (restore on)"}`, async (context) => {
    const made = await rig(context, row.records ?? [record(1)], row.options, row.config);
    if (row.answer !== undefined) made.state.answer = row.answer;
    made.send(row.panes ?? [pane(1)], row.agents ?? []);
    await made.sweep.idle();
    // A start that has already answered is only named by the pass after it.
    if (row.reason !== "restarting") await made.sweep.settled();
    const kind = row.kind ?? "claude";
    assert.deepEqual(await answered(made), [{
      cairnAgentId: idOf(1), ...(row.name === null ? {} : { name: "lane-1" }), kind, ...(row.paneId === null ? {} : { paneId: "w1:p1" }),
      reason: row.reason, working: true, ...(row.command ? { command: commandFor("lane-1", kind) } : {}),
    }]);
  });
}

void test("the reasons the page reads again on are the words the sweep sends", async (context) => {
  assert.deepEqual(RESTART_UNFINISHED_REASONS, ["restarting", "waiting", "gateway unreachable", "gateway port not ready",
    "mode change pending", "Herdr config unchecked", "agy reader unavailable", "lock unreadable",
    "agy processes unreadable", "another Gemini agent runs here"]);
  const starting = await rig(context, [record(1)]);
  starting.state.answer = () => new Promise(() => undefined);
  starting.send([pane(1)]);
  await starting.sweep.idle();
  const held = await rig(context, [record(1)], { ready: () => false });
  await held.list([pane(1)]);
  const sent: (string | undefined)[] = [...starting.reasons(), ...held.reasons()];
  for (const [code, cause] of [["gateway-unreachable", "Model gateway unreachable."], ["gateway-unreachable", "Gemini gateway port not ready."],
    ["gateway-unreachable", "Fleet mode change pending."], ["launch-precondition-failed", "Herdr's restore setting could not be checked."],
    ["reader-unavailable", undefined]] as const) {
    const made = await rig(context, [gemini()]);
    made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", code, true, false, false, false, false, cause));
    await made.list([geminiPane()]);
    await made.list([geminiPane()]);
    sent.push(...made.reasons());
  }
  const unread = await rig(context, [gemini()], { geminiHeld: () => Promise.resolve(undefined) });
  await unread.list([geminiPane()]);
  await unread.list([geminiPane()]);
  sent.push(...unread.reasons());
  for (const lines of [undefined, ["agy.exe"]]) {
    const made = await rig(context, [gemini()], { ...windows, agyProcesses: () => Promise.resolve(lines && agys(lines)) });
    await made.list([geminiPane()]);
    await made.list([geminiPane()]);
    sent.push(...made.reasons());
  }
  assert.deepEqual(sent, RESTART_UNFINISHED_REASONS);
});

void test("waiting for Herdr and an empty list are different answers, and the first-seen time outlasts a lost host link", async (context) => {
  const made = await rig(context, [record(1)]);
  assert.deepEqual(await made.sweep.answer(), { state: "waiting" });
  await made.list([pane(1, { terminalId: "old-1", agent: "claude" })], [agent(1, "old-1")]);
  assert.deepEqual(await made.sweep.answer(), { state: "listed", since: FIRST_SEEN, entries: [] });
  made.state.ready = false;
  await made.list([pane(1)], [], 2);
  const before = await made.sweep.answer();
  made.sweep.reset();
  assert.deepEqual(await made.sweep.answer(), { state: "waiting" });
  // The old session is listed on the new terminal and the record followed it; nothing proves it back.
  await rewriteIdentityHints(made.path, [{ cairnAgentId: idOf(1), lastBoundTerminalId: "new-1", lastBoundPaneId: "w1:p1" }]);
  made.state.wallClock = "2026-12-23T13:00:00.000Z";
  await made.list([pane(1)], [], 3);
  assert.deepEqual(await made.sweep.answer(), before);
  assert.equal(before.state === "listed" && before.since === FIRST_SEEN && before.entries.length === 1, true);
  await made.list([pane(1, { terminalId: "later-1" })], [], 4);
  const later = await made.sweep.answer();
  assert.equal(later.state === "listed" && later.since, "2026-12-23T13:00:00.000Z");
});

void test("a Codex is resumed with its own kind and no Claude profile check", async (context) => {
  const made = await rig(context, [codex()], { checkProfile: () => assert.fail("a Claude check ran for a Codex") });
  await made.list([codexPane()]);
  assert.deepEqual(made.state.started.map((target) => [target.kind, target.sessionId, target.unasked]), [["codex", sessionOf(1), true]]);
});

void test("a Codex that would ask keeps no mark of the attempt", async (context) => {
  const made = await rig(context, [codex()]);
  made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", "launch-precondition-failed", true, false, false, true));
  await made.list([codexPane()]);
  assert.deepEqual([made.reasons(), await made.tried(1)], [["waiting for you"], undefined]);
});

void test("a dismissal finds a hand-resumed Codex agent that lists no session yet", async (context) => {
  const made = await rig(context, [record(1, { agentKind: "codex" })]);
  await made.list([pane(1)]);
  await made.list([pane(1)], [{ terminal_id: "new-1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle", agent: "codex" }]);
  made.state.processes.set("w1:p1", {
    shell_pid: 10, foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, name: "codex", argv: ["codex", "resume", sessionOf(1)] }],
  });
  assert.equal(await refusedWords(made, idOf(1)), "the agent is back");
  assert.deepEqual([await answered(made), await marked(made, 1)], [[], true]);
});

void test("a dismissed agent whose old session is still listed on another agent is not marked again", async (context) => {
  const made = await rig(context, [record(1)]);
  const panes = [pane(1, { agent: "claude" })];
  await made.list(panes, [agent(1)]);
  await rebind(made);
  await answered(made, idOf(1));
  const store = await readAgentIdentities(made.path);
  const view = { panes, run: made.run, counts: { since: new Map() }, nowMs: 0 };
  const stamped = stampFeedEvent({ event: "agent.list", agents: [{ ...agent(1), cwd: FOLDER }] }, store, "default", () => undefined, view);
  assert.deepEqual(stamped.attachments, []);
});

const refusedWords = async (made: Rig, dismiss: string) => (await made.sweep.answer(dismiss)).refused;

void test("a dismissal that takes no mark away says why: waiting for Herdr, restarting, or not listed", async (context) => {
  const made = await rig(context, [record(1)]);
  assert.deepEqual(await made.sweep.answer(idOf(1)), { state: "waiting", refused: "still waiting for Herdr" });
  const reached = Promise.withResolvers<void>();
  made.state.answer = () => {
    reached.resolve();
    return new Promise(() => undefined);
  };
  made.send([pane(1)]);
  // A reconnect before the start reaches the pane takes it back instead.
  await reached.promise;
  assert.equal(await refusedWords(made, idOf(1)), "the agent is restarting");
  made.sweep.reset();
  made.send([pane(1)], [], 2);
  await made.sweep.idle();
  assert.equal(await refusedWords(made, idOf(1)), "the agent is restarting");
  assert.equal(await refusedWords(made, idOf(9)), "not in the list");
  assert.equal(await marked(made, 1), true);
});

void test("a dismissal the caller has given up on takes no mark away", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.ready = false;
  await made.list([pane(1)]);
  await assert.rejects(made.sweep.answer(idOf(1), () => { throw new Error("action budget expired"); }), /budget expired/u);
  await made.sweep.idle();
  assert.equal(await marked(made, 1), true);
});

void test("a dismissal removes the listed agent's mark, and a second one or an unknown ID changes nothing", async (context) => {
  const made = await rig(context, [record(1), record(2)]);
  made.state.ready = false;
  await made.list([pane(1), pane(2)]);
  assert.deepEqual((await answered(made, idOf(9))).map((entry) => entry.cairnAgentId), [idOf(1), idOf(2)]);
  for (let call = 0; call < 2; call += 1) assert.deepEqual((await answered(made, idOf(1))).map((entry) => entry.cairnAgentId), [idOf(2)]);
  assert.deepEqual([await marked(made, 1), await marked(made, 2)], [false, true]);
  made.state.ready = true;
  await made.list([pane(1), pane(2)]);
  assert.deepEqual(made.state.started.map((target) => target.paneId), ["w1:p2"]);
});

void test("dismissing an agent that has come back keeps its mark, before and after a list shows it back", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.answer = refusal("session-not-found");
  await made.list([pane(1)]);
  await made.list([pane(1)], [agent(1)]);
  await rewriteIdentityHints(made.path, [{ cairnAgentId: idOf(1), lastBoundTerminalId: "new-1", lastBoundPaneId: "w1:p1" }]);
  made.state.processes.set("w1:p1", resumed(sessionOf(1)));
  assert.equal(await refusedWords(made, idOf(1)), "the agent is back");
  assert.equal(await marked(made, 1), true);
  await made.list([pane(1)], [agent(1)]);
  assert.deepEqual(await answered(made, idOf(1)), []);
  assert.equal(await marked(made, 1), true);
});

void test("a dismissal the store does not keep, and an unreadable store, are errors and not a list", async (context) => {
  const made = await rig(context, [record(1)], { write: () => undefined });
  await made.list([pane(1)]);
  await assert.rejects(made.sweep.answer(idOf(1)), /the dismissal could not be recorded/u);
  await writeFile(made.path, "{");
  await assert.rejects(made.sweep.answer(), /agents unread/u);
});

void test("a PowerShell resume command doubles every kind of single quote and quotes a comma or an at sign", async (context) => {
  for (const [cwd, quoted] of [
    ["C:\\a\u2018b\u2019c\u201Ad\u201Be", "'C:\\a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be'"],
    ["C:\\one,two", "'C:\\one,two'"],
    ["C:\\@work", "'C:\\@work'"],
  ] as const) {
    const made = await rig(context, [record(1, { attached: { cwd }, launchTerminalId: "new-1" })], { platform: "win32" });
    await made.list([pane(1, { cwd })]);
    assert.deepEqual((await answered(made)).map((entry) => entry.command), [commandFor("lane-1", "claude", quoted)]);
  }
});

void test("the resume command quotes a folder with a space and a quote for the machine's own shell", async (context) => {
  for (const [platform, cwd, quoted] of [
    ["darwin", "/work/it's here", "'/work/it'\\''s here'"],
    ["win32", "C:\\work\\it's here", "'C:\\work\\it''s here'"],
  ] as const) {
    const made = await rig(context, [record(1, { attached: { cwd }, launchTerminalId: "new-1" })], { platform });
    await made.list([pane(1, { cwd })]);
    assert.deepEqual((await answered(made)).map((entry) => entry.command), [commandFor("lane-1", "claude", quoted)]);
  }
});

void test("the action hands the list a check that throws once its deadline has passed", async () => {
  let now = 0;
  const outcome = Promise.withResolvers<string>();
  const executor = new ActionExecutor({
    nodeId: "node-a", client: { request: () => Promise.reject(new Error("no daemon call")) },
    maxBudgetMilliseconds: 5_000, maxOutstandingActions: 4, isCurrentLink: () => true, clock: () => now,
    agentRestarts: (_dismiss, assertWanted) => {
      now = 5_000;
      try { assertWanted(); outcome.resolve("still wanted"); }
      catch (error) { outcome.resolve((error as Error).message); }
      return Promise.resolve({ state: "off" });
    },
  });
  const link: ActionControlLink = { send: () => undefined };
  executor.receive({ type: "connector.action.request", requestId: "restarts-1", nodeId: "node-a", budgetMs: 5_000, fence: 1,
    daemonGeneration: 1, action: "agent.restarts", payload: { dismiss: idOf(1) } }, link);
  assert.equal(await outcome.promise, "action budget expired before execution");
});

void test("a moved agent is listed with its command under the pane's new ID, and stays out once dismissed", async (context) => {
  const made = await rig(context, [without("launchSettings")]);
  await made.list([pane(1)]);
  const moved = [pane(1, { paneId: "w2:p1" })];
  await made.list(moved);
  assert.deepEqual((await answered(made)).map((entry) => [entry.paneId, entry.command]),
    [["w2:p1", commandFor("lane-1", "claude").replace("w1:p1", "w2:p1")]]);
  // The host refuses a whole answer the wire's parser does not take, so both shapes go through it.
  const listedAnswer = await made.sweep.answer();
  const refusedAnswer = await made.sweep.answer(idOf(9));
  assert.equal(refusedAnswer.refused, "not in the list");
  for (const result of [listedAnswer, refusedAnswer]) {
    const frame = JSON.stringify({ type: "connector.action.reply", requestId: "r", action: "agent.restarts", outcome: "ok", result });
    assert.partialDeepStrictEqual(parseConnectorFrame(frame), { result });
  }
  await answered(made, idOf(1));
  await made.list(moved, [], 2);
  assert.deepEqual([await answered(made), await marked(made, 1)], [[], false]);
});

void test("a paid conversation with no way to stay paid is refused once, not tried again", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", "gateway-unreachable", true, false, false, false, true));
  await made.list([pane(1)]);
  await made.list([pane(1)]);
  assert.deepEqual([made.reasons(), made.state.started.length], [["paid key"], 1]);
});

const SWITCHES = new Map<string, object | undefined>(Object.entries({
  none: undefined,
  waiting: { process: { pid: process.pid, startedAtMs: 100 }, deadlineAtMs: Number.MAX_SAFE_INTEGER },
  "waiting, process gone": { goneAtMs: 5 },
  stopped: { state: "stopped", reason: "start-unconfirmed", goneAtMs: 5 },
  closed: { state: "closed", reason: "not-stopped" },
}));

const switched = (changes: object) => ({ id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: sessionOf(1),
  home: { paneId: "w1:p1", terminalId: "old-1", cwd: FOLDER }, process: { pid: 11, startedAtMs: 100 }, deadlineAtMs: 900_000,
  ...changes }) as NonNullable<AgentIdentityRecord["switch"]>;

/**
 * Each cell: the sessions started after a Herdr restart (2 is an ordinary agent listed after the switched one),
 * then the switch and the restore mark of the switched one.
 */
void test("an open switch, a Herdr restart, a left conversation, cancel and dismiss leave every other agent's restore alone", async (context) => {
  const second = agent(2, "old-2");
  const table: Record<string, Record<string, string>> = {
    none: {
      restart: "1,2 none tried", "ended by hand": "2 none unmarked", clear: "2 none marked", "resume of another record": "3,2 none unmarked",
      "another agent": "1,2 none tried", dismiss: "2 none unmarked",
    },
    waiting: {
      restart: "2 waiting marked", "ended by hand": "2 waiting unmarked", clear: "2 closed:conversation-changed marked",
      "resume of another record": "3,2 closed:conversation-changed unmarked", "another agent": "1,2 closed:conversation-changed tried",
      cancel: "2 waiting marked", dismiss: "2 waiting marked",
    },
    "waiting, process gone": {
      restart: "1,2 starting marked", "ended by hand": "1,2 starting unmarked", clear: "2 stopped:conversation-changed marked",
      "resume of another record": "3,2 stopped:conversation-changed unmarked", "another agent": "2 stopped:conversation-changed marked",
      cancel: "1,2 starting marked", dismiss: "1,2 starting marked",
    },
    stopped: {
      restart: "2 stopped:start-unconfirmed marked", "ended by hand": "2 stopped:start-unconfirmed unmarked",
      clear: "2 stopped:start-unconfirmed marked", "resume of another record": "3,2 stopped:start-unconfirmed unmarked",
      "another agent": "2 stopped:start-unconfirmed marked", cancel: "2 closed:cancelled unmarked", dismiss: "2 closed:cancelled unmarked",
    },
    closed: {
      restart: "1,2 closed:not-stopped tried", "ended by hand": "2 closed:not-stopped unmarked", clear: "2 closed:not-stopped marked",
      "resume of another record": "3,2 closed:not-stopped unmarked", "another agent": "1,2 closed:not-stopped tried",
      cancel: "2 none unmarked", dismiss: "2 none unmarked",
    },
  };
  const got = new Map<string, Map<string, string>>();
  for (const [state, cells] of Object.entries(table)) {
    const row = new Map<string, string>();
    got.set(state, row);
    for (const event of Object.keys(cells)) {
      row.set(event, await cell(state, event));
    }
  }
  assert.deepEqual(Object.fromEntries([...got].map(([state, row]) => [state, Object.fromEntries(row)])), table);

  async function cell(state: string, event: string): Promise<string> {
      const changes = SWITCHES.get(state);
      const first = record(1, changes === undefined ? {} : { switch: switched(changes) });
      const other = event === "resume of another record" ? [record(3, { attached: undefined as never, lastBoundTerminalId: "gone-3", lastBoundPaneId: "w9:p9" })] : [];
      const made = await rig(context, [first, record(2, { lastBoundTerminalId: "old-2" }), ...other]);
      const lists = new Map<string, readonly RawAgentSnapshot[]>(Object.entries({
        "ended by hand": [second],
        clear: [agent(1, "old-1", "w1:p1", sessionOf(9)), second],
        "resume of another record": [{ ...agent(1, "old-1", "w1:p1", sessionOf(3)), cwd: FOLDER }, second],
        "another agent": [{ ...newCodex, terminal_id: "old-1" }, second],
      }));
      const before = lists.get(event);
      if (before !== undefined) {
        const earlier = [pane(1, { terminalId: "old-1" }), pane(2, { terminalId: "old-2" })];
        const made2 = connectorLists(made.path);
        await made2.list(before, earlier);
        if (event === "ended by hand") {
          made2.state.now = 60_000;
          await made2.list(before, earlier);
        }
        await made2.connector.stop();
      }
      // Herdr restores a pane with the conversation it last held.
      const panes = [pane(1, event === "resume of another record" ? { session: tupleOf(3) } : {}), pane(2)];
      if (event === "cancel" || event === "dismiss") {
        made.state.ready = false;
        await made.list(panes);
        if (event === "cancel") {
          const answer = await made.sweep.cancelSwitch(idOf(1), () => undefined);
          // A missing agent counts as gone, so a waiting switch cannot be cancelled.
          assert.equal(typeof answer === "object" ? "cancelled" : answer, state.startsWith("waiting") ? "running" : "cancelled", state);
        }
        else await made.sweep.answer(idOf(1));
        made.state.ready = true;
      }
      await made.list(panes);
      const store = await readAgentIdentities(made.path);
      assert.ok(store.kind === "ok");
      const after = store.records.find((entry) => entry.cairnAgentId === idOf(1))!;
      const started = made.state.started.map((target) => Number(target.sessionId.slice(-2))).sort((a, b) => (a === 2 ? 1 : b === 2 ? -1 : a - b));
      const shown = after.switch === undefined ? "none" : [after.switch.state, after.switch.reason].filter(Boolean).join(":");
      const mark = after.attached === undefined ? "unmarked" : after.attached.tried === undefined ? "marked" : "tried";
      return `${started.join(",")} ${shown} ${mark}`;
  }
});

void test("the row of an away agent with a switch says whether it can still come back", async (context) => {
  for (const [state, reason] of [["waiting", "restarting"], ["stopped", "switch stopped"]] as const) {
    const made = await rig(context, [record(1, { switch: switched({ state }) })]);
    await made.list([pane(1)]);
    const answer = await made.sweep.answer();
    assert.ok(answer.state === "listed");
    assert.deepEqual(answer.entries.map((entry) => entry.reason), [reason], state);
  }
});

void test("a dropped Herdr connection leaves the row of a switch being started as it was", async (context) => {
  const made = await rig(context, [record(1, { switch: switched({ state: "waiting" }) })]);
  await made.list([pane(1)]);
  made.sweep.linkLost();
  const answer = await made.sweep.lastAnswer();
  assert.ok(answer.state === "listed");
  assert.deepEqual(answer.entries.map((entry) => [entry.reason, entry.command]), [["restarting", undefined]]);
});

void test("the not-back entry carries the open switch, and neither the paid key's name nor the route", async (context) => {
  const made = await rig(context, [record(1, { switch: switched({ paidKey: "secret-key-name", expectedRoute: { label: "Gemini gateway", revision: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" } }) })]);
  await made.list([pane(1)]);
  const answer = await made.sweep.answer();
  assert.ok(answer.state === "listed");
  assert.deepEqual([answer.entries[0]?.reason, answer.entries[0]?.switch], ["restarting", { id: "switch-1", permissionMode: "bypass", state: "waiting" }]);
  assert.doesNotMatch(JSON.stringify(answer), /secret|e{64}/u);
});

void test("cancel closes the switch of a missing agent whose mark went while it was being answered", async (context) => {
  const made = await rig(context, [record(1, { switch: switched({ state: "stopped", reason: "start-unconfirmed", goneAtMs: 5 }),
    launchSettings: { permissionMode: "default", paidKey: "team" } })]);
  made.state.ready = false;
  await made.list([pane(1)]);
  // As a list that binds another agent in the home pane does, during the wait.
  const unmark = () => {
    const stored = JSON.parse(readFileSync(made.path, "utf8")) as { records: Record<string, { attached?: unknown }> };
    delete stored.records[idOf(1)]!.attached;
    writeFileSync(made.path, JSON.stringify(stored));
  };
  await made.sweep.cancelSwitch(idOf(1), unmark);
  const store = await readAgentIdentities(made.path);
  assert.ok(store.kind === "ok");
  // The paid key goes with the mark, as for any agent that left.
  assert.deepEqual([store.records[0]?.switch?.state, store.records[0]?.attached, store.records[0]?.launchSettings?.paidKey], ["closed", undefined, undefined]);
});

void test("a mark dropped before the pass stops no agent listed after it", async (context) => {
  const made = await rig(context, [record(1), record(2)]);
  made.state.ready = false;
  await made.list([pane(1), pane(2)]);
  await rewriteIdentityHints(made.path, [{ cairnAgentId: idOf(1), attached: null }]);
  made.state.ready = true;
  await made.list([pane(1), pane(2)]);
  assert.deepEqual(made.state.started.map((target) => target.sessionId), [sessionOf(2)]);
});

void test("an agent resumed by hand in an open switch's shell between two Herdr restarts comes back, and no pane twice", async (context) => {
  const made = await rig(context, [record(1, { switch: switched({ goneAtMs: 5 }) }),
    record(3, { attached: undefined as never, lastBoundTerminalId: "gone-3", lastBoundPaneId: "w9:p9" })]);
  made.state.ready = false;
  await made.list([pane(1)]);
  made.state.ready = true;
  const resumed = { ...agent(3, "new-1", "w1:p1"), cwd: FOLDER };
  // The sweep is on, so the connector knows that the switched agent is missing.
  const second = connectorLists(made.path, {
    restartResume: { executable: join(made.root, "herdr"), configPath: join(made.root, "config.toml"), installConfigDirectory: made.root },
    herdrUpgradeStateRoot: made.root, daemonClient: { request: () => Promise.reject(new Error("no daemon")) },
  });
  await second.list([resumed], [pane(1, { session: tupleOf(3) })]);
  await second.connector.stop();
  await made.list([pane(1, { terminalId: "newer-1", session: tupleOf(3) })], [], 2);
  assert.deepEqual(made.state.started.map((target) => [target.sessionId, target.paneId]), [[sessionOf(3), "w1:p1"]]);
});

/** A switch to bypass whose checked process is proved gone, in the terminal the pane holds now. */
const goneSwitch = (changes: Partial<SavedSwitch> = {}, index = 1): SavedSwitch => ({
  id: `switch-${index}`, permissionMode: "bypass", state: "waiting", sessionId: sessionOf(index), process: { pid: 11, startedAtMs: 100 },
  home: { paneId: `w1:p${index}`, terminalId: `new-${index}`, cwd: FOLDER }, deadlineAtMs: 1, goneAtMs: 2, ...changes,
});
/** A shell with no list's session behind it, so only the switch's own facts decide. */
const shellPane = (changes: Partial<ListedPane> = {}): ListedPane => ({ paneId: "w1:p1", terminalId: "new-1", cwd: FOLDER, ...changes });
const inPane = (mode: "bypass" | "default", session = sessionOf(1)) => ({ shell_pid: 10, foreground_process_group_id: 20,
  foreground_processes: [{ pid: 20, name: "claude", argv: ["claude", "--resume", session,
    ...(mode === "bypass" ? ["--dangerously-skip-permissions"] : [])] }] });

async function switchRig(context: TestContext, saved: SavedSwitch = goneSwitch(), changes: Partial<RestartSweepOptions> = {},
  records: readonly AgentIdentityRecord[] = [record(1, { lastBoundTerminalId: "new-1" })]) {
  const made = await rig(context, records, changes);
  await saveAgentSwitch(made.path, { ...records[0]!, switch: saved });
  const stored = async () => {
    const read = await readAgentIdentities(made.path);
    assert.ok(read.kind === "ok");
    return read.records.find((entry) => entry.cairnAgentId === idOf(1))!;
  };
  const standing = async () => {
    const { switch: now } = await stored();
    return [now?.state, now?.reason, now?.detail];
  };
  return { ...made, stored, standing };
}

void test("a proved-gone switch is started once with its own mode and route, and marked before the call", async (context) => {
  const route = { label: "Gemini gateway", revision: "e".repeat(64) } as const;
  let atCall: unknown;
  const made = await switchRig(context, goneSwitch({ expectedRoute: route, paidKey: "work" }));
  made.state.answer = async () => { atCall = (await made.stored()).switch; };
  await made.list([shellPane()]);
  await made.list([shellPane()]);
  const [first, ...more] = made.state.started as [LocalResume, ...LocalResume[]];
  const target = Object.fromEntries(Object.entries(first).filter(([key]) => key !== "readyLine"));
  assert.deepEqual([target, more.length], [{ type: "session.resume", kind: "claude", unasked: true, switchId: "switch-1", name: "lane-1", paneId: "w1:p1",
    terminalId: "new-1", cwd: FOLDER, sessionId: sessionOf(1), permissionMode: "bypass", paidKey: "work", expectedRoute: route }, 0]);
  assert.deepEqual([(atCall as SavedSwitch).state, (atCall as SavedSwitch).written], ["starting", true]);
});

void test("a machine that restarts nothing after Herdr still starts a saved switch, and no other agent", async (context) => {
  const made = await switchRig(context, goneSwitch(), { gate: undefined },
    [record(1, { lastBoundTerminalId: "new-1" }), record(2)]);
  await made.list([shellPane(), pane(2)]);
  assert.deepEqual(made.state.started.map((target) => target.sessionId), [sessionOf(1)]);
  // It still says it restarts nothing; only the open switch has a row.
  const answer = await made.sweep.answer();
  assert.deepEqual([answer.state, "entries" in answer && answer.entries?.map((entry) => entry.cairnAgentId)], ["off", [idOf(1)]]);
  assert.equal((await made.sweep.answer(idOf(2))).refused, "this machine restarts nothing");
});

void test("the reading right before the first key decides, whatever the list showed", async (context) => {
  for (const [fresh, detail] of [
    [() => shellPane({ terminalId: "other" }), "Terminal changed"],
    [() => shellPane({ agent: "codex", session: tupleOf(1) }), "Pane taken"],
    [() => shellPane({ session: tupleOf(9) }), "Pane taken"],
    [() => { throw new Error("no answer"); }, "Pane unread"],
    [() => shellPane(), undefined],
  ] as const) {
    let free: boolean | undefined;
    const made = await switchRig(context, goneSwitch(), { resume: async (target) => {
      free = await target.readyLine!() === "ready";
      if (!free) throw new LocalResumeRefusal("refused", "source-held", true);
    } });
    made.state.fresh = fresh;
    await made.list([shellPane()]);
    assert.deepEqual([free, await made.standing()], detail === undefined
      ? [true, ["starting", undefined, undefined]] : [false, ["waiting", undefined, detail]]);
  }
});

void test("every way out of starting ends in waiting, stopped, closed or done", async (context) => {
  const refuse = (code: LocalResumeRefusal["code"], unwritten: boolean, asks = false) =>
    () => Promise.reject(new LocalResumeRefusal("refused", code, unwritten, false, false, asks));
  for (const [answer, expected] of [
    [refuse("busy", true), ["waiting", undefined, undefined]],
    [refuse("session-live", true), ["waiting", undefined, undefined]],
    [refuse("bypass-not-allowed", true), ["stopped", "start-refused", "bypass not allowed"]],
    [refuse("busy", true, true), ["stopped", "start-refused", "waiting for you"]],
    [refuse("busy", false), ["starting", undefined, undefined]],
    [() => Promise.reject(new Error("unconfirmed")), ["starting", undefined, undefined]],
  ] as const) {
    const made = await switchRig(context);
    made.state.answer = answer;
    await made.list([shellPane()]);
    assert.deepEqual(await made.standing(), expected);
    if (expected[0] !== "starting") continue;
    // Looked for only, for as long as a start may take.
    await made.list([shellPane()]);
    made.state.now += LOCAL_RESUME_BUDGET_MS;
    await made.list([shellPane()]);
    assert.deepEqual([await made.standing(), made.state.started.length], [["stopped", "start-unconfirmed", undefined], 1]);
  }
});

void test("five passing refusals in a row stop the switch", async (context) => {
  const made = await switchRig(context);
  made.state.answer = refusal("busy");
  for (let tries = 0; tries < 8; tries += 1, made.state.now += 120_000) await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, await made.standing()], [5, ["stopped", "start-refused", "start refused"]]);
  assert.equal(made.state.lines.filter((line) => /^switch \S+: stopped \(start-refused\)$/u.test(line)).length, 1);
});

void test("a Gemini start whose reader is unavailable once is tried again, and one agy starts", async (context) => {
  const session = sessionOf(1);
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: session } });
  const made = await switchRig(context, goneSwitch(), {}, [gemini]);
  let refusals = 0;
  made.state.answer = () => refusals++ === 0
    ? Promise.reject(new LocalResumeRefusal("refused", "reader-unavailable", true)) : Promise.resolve();
  await made.list([shellPane()]);
  await made.list([shellPane()]);
  assert.equal((await made.standing())[0], "waiting");
  made.state.now += 120_000;
  await made.list([shellPane()]);
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[0]], [2, "starting"]);
});

void test("a Gemini switch starts from its own home where the record carries no attached mark", async (context) => {
  const session = sessionOf(1);
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: session } });
  delete (gemini as { attached?: unknown }).attached;
  const made = await switchRig(context, goneSwitch(), {}, [gemini]);
  await made.list([shellPane()]);
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[0]], [1, "starting"]);
});

void test("a switch left starting by a crash before the first key is only looked for", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true }));
  await made.list([shellPane()]);
  made.state.now += LOCAL_RESUME_BUDGET_MS - 1;
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started, await made.standing()], [[], ["starting", undefined, undefined]]);
  made.state.now += 1;
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["stopped", "start-unconfirmed", undefined]);
});

void test("a process on the conversation ends the switch: done in the wanted mode, closed otherwise", async (context) => {
  const listed = [agent(1, "new-1")];
  for (const [state, info, at, expected] of [
    ["waiting", inPane("bypass"), "w1:p1", undefined],
    ["stopped", inPane("bypass"), "w1:p1", undefined],
    ["starting", inPane("default"), "w1:p1", ["closed", "other-mode"]],
    ["waiting", SHELL, "w1:p2", ["closed", "other-process"]],
  ] as const) {
    const made = await switchRig(context, goneSwitch({ state }), { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
    made.state.processes.set("w1:p1", info);
    await made.list([shellPane(), pane(2)], at === "w1:p1" ? listed : []);
    const { switch: now, launchSettings, permissionMode } = await made.stored();
    assert.deepEqual(now === undefined ? undefined : [now.state, now.reason], expected);
    // Done removes the switch and records the new mode in the same write.
    const { launchTerminalId, launchProcess } = await made.stored();
    if (expected === undefined) assert.deepEqual([launchSettings?.permissionMode, permissionMode], ["bypass", "bypass"]);
    // Without the found launch a resting bypass agent carries no mark.
    if (expected === undefined) assert.deepEqual([launchTerminalId, launchProcess], ["new-1", { pid: 20, startedAtMs: 500 }]);
    assert.equal(made.state.started.length, 0);
  }
});

void test("a model switch is done only for a process on the chosen model and effort", async (context) => {
  const tuple = { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) };
  const launch = { to: { model: "gemini-4-neon", effort: "high" } } as const;
  for (const [argv, expected] of [
    [["--model", "gemini-4-neon-high"], undefined],
    [["--model", "gemini-4-neon-low"], ["closed", "other-model"]],
    [["--model", "gemini-3.8-flash", "--effort", "high"], ["closed", "other-model"]],
    [[], ["closed", "other-model"]],
  ] as const) {
    const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini", tuple });
    const made = await switchRig(context, goneSwitch({ state: "starting", permissionMode: "default", launch }),
      { geminiBack: () => Promise.resolve(true), geminiHeld: () => Promise.resolve(true) }, [gemini]);
    made.state.processes.set("w1:p1", { shell_pid: 10, foreground_process_group_id: 20,
      foreground_processes: [{ pid: 20, name: "agy", argv: ["agy", "--conversation", sessionOf(1), ...argv] }] });
    await made.list([shellPane()], [{ ...agent(1, "new-1"), agent: "agy", agent_session: tuple }]);
    const { switch: now, launchSettings } = await made.stored();
    assert.deepEqual(now === undefined ? undefined : [now.state, now.reason], expected, argv.join(" "));
    if (expected === undefined) assert.deepEqual([launchSettings?.model, launchSettings?.effort], ["gemini-4-neon", "high"]);
  }
});

void test("another conversation or agent in the home terminal stops the switch, and nothing is typed", async (context) => {
  for (const [panes, agents, reason] of [
    [[shellPane({ session: tupleOf(9) })], [], "conversation-changed"],
    [[shellPane()], [agent(1, "new-1", "w1:p1", sessionOf(9))], "conversation-changed"],
  ] as const) {
    const made = await switchRig(context);
    await made.list(panes, agents);
    assert.deepEqual([await made.standing(), made.state.started], [["stopped", reason, undefined], []]);
  }
});

void test("a marked switch whose terminal the binder sees leave the conversation stops with that reason", async (context) => {
  const made = await switchRig(context);
  await rewriteIdentityHints(made.path, [{ cairnAgentId: idOf(1), judgedSwitch: "switch-1", switchClosed: "conversation-changed" }]);
  assert.deepEqual(await made.standing(), ["stopped", "conversation-changed", undefined]);
});

const handStarted = record(1);
delete (handStarted as { attached?: unknown }).attached;

void test("after a Herdr restart an unmarked agent's switch starts in the pane that holds its home", async (context) => {
  const made = await switchRig(context, goneSwitch({ home: { paneId: "w1:p1", terminalId: "old-1", cwd: FOLDER } }), {},
    [handStarted]);
  await made.list([shellPane()]);
  assert.deepEqual(made.state.started.map((target) => target.terminalId), ["new-1"]);
});

void test("an open switch keeps its row when its agent is not on the missing list, and dismissing it closes it", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "stopped", reason: "conversation-changed" }));
  await made.list([shellPane({ agent: "codex" })]);
  const answer = await made.sweep.answer();
  assert.ok(answer.state === "listed");
  assert.deepEqual(answer.entries.map((entry) => [entry.reason, entry.paneId, entry.switch?.state]), [["switch open", "w1:p1", "stopped"]]);
  await made.sweep.answer(idOf(1));
  await made.list([shellPane()]);
  assert.deepEqual([await made.standing(), made.state.started], [["closed", "cancelled", undefined], []]);
});

void test("a switch stopped as mode unread reads as an unconfirmed start once its process is gone", async (context) => {
  for (const [sessions, reason] of [
    [() => Promise.resolve(new Set<string>()), "start-unconfirmed"],
    [() => Promise.reject(new Error("unread")), "mode-unread"],
  ] as const) {
    const made = await switchRig(context, goneSwitch({ state: "stopped", reason: "mode-unread" }), { liveClaudeSessions: sessions });
    await made.list([shellPane()]);
    assert.deepEqual([await made.standing(), made.state.started], [["stopped", reason, undefined], []]);
  }
});

void test("after a Herdr restart an open switch's row names the pane that holds its agent", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "stopped", reason: "start-unconfirmed",
    home: { paneId: "w1:p1", terminalId: "old-1", cwd: FOLDER } }), {}, [handStarted]);
  await made.list([shellPane()]);
  const answer = await made.sweep.answer();
  assert.ok(answer.state === "listed");
  assert.deepEqual(answer.entries.map((entry) => [entry.reason, entry.paneId]), [["switch open", "w1:p1"]]);
});

void test("a second switch in the same pane is started after the first is done, past older records of the terminal", async (context) => {
  const live = new Set<string>();
  const first = record(1, { lastBoundTerminalId: "new-1" });
  const made = await switchRig(context, goneSwitch(), { liveClaudeSessions: () => Promise.resolve(live) },
    [first, record(2, { lastBoundTerminalId: "new-1", lastBoundPaneId: "w1:p1" })]);
  await made.list([shellPane()]);
  live.add(sessionOf(1));
  made.state.processes.set("w1:p1", inPane("bypass"));
  await made.list([shellPane()], [agent(1, "new-1")]);
  assert.equal((await made.stored()).switch, undefined);
  live.clear();
  made.state.processes.delete("w1:p1");
  await saveAgentSwitch(made.path, { ...first, switch: goneSwitch({ id: "switch-2" }) });
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.stored()).switch?.id], [2, "switch-2"]);
});

void test("a dismissal that throws leaves the agent listed as not dismissed", async (context) => {
  const made = await rig(context, [record(1)], { write: () => { throw new Error("disk"); } });
  await made.list([pane(1)]);
  await assert.rejects(made.sweep.answer(idOf(1)), /disk/u);
  assert.equal(made.run.dismissed.has(idOf(1)), false);
});

void test("a mark that another start wrote is not this start's", async (context) => {
  const made = await switchRig(context);
  made.state.prompt = async () => {
    await updateAgentSwitch(made.path, "switch-1", (saved) => ({ ...saved, state: "starting", written: true }));
    return "prompt";
  };
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started, await made.standing()], [[], ["starting", undefined, undefined]]);
});

void test("only a switch to default asks its start to name the mode", async (context) => {
  for (const permissionMode of ["default", "bypass"] as const) {
    const made = await switchRig(context, goneSwitch({ permissionMode }));
    await made.list([shellPane()]);
    assert.equal(made.state.started[0]?.sayDefaultMode, permissionMode === "default" ? true : undefined, permissionMode);
  }
});

void test("a switch saved on the own login says so in its start", async (context) => {
  const made = await switchRig(context);
  made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", "launch-precondition-failed", true, false, false, false, false,
    AGENT_SWITCH_REFUSALS.routeChanged));
  for (let tries = 0; tries < 8; tries += 1, made.state.now += 120_000) await made.list([shellPane()]);
  assert.deepEqual([made.state.started[0]?.ownLogin, made.state.started[0]?.expectedRoute, (await made.standing())[2]],
    [true, undefined, AGENT_SWITCH_REFUSALS.routeChanged]);
});

void test("a switch to default whose settings warn of bypass is closed as the wrong mode", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true, permissionMode: "default" }),
    { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
  made.state.processes.set("w1:p1", inPane("default"));
  made.state.settings = "warns";
  await made.list([shellPane()], [agent(1, "new-1")]);
  assert.deepEqual(await made.standing(), ["closed", "other-mode", undefined]);
});

void test("a switch to bypass is not done while Claude stands at its warning screen", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true }),
    { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
  made.state.processes.set("w1:p1", inPane("bypass"));
  made.state.settings = "warns";
  await made.list([shellPane()], [agent(1, "new-1")]);
  assert.deepEqual(await made.standing(), ["starting", undefined, undefined]);
  made.state.now += LOCAL_RESUME_BUDGET_MS;
  await made.list([shellPane()], [agent(1, "new-1")]);
  assert.deepEqual(await made.standing(), ["stopped", "mode-unread", undefined]);
  // Accepting the screen records that it is off.
  made.state.settings = "named";
  await made.list([shellPane()], [agent(1, "new-1")]);
  assert.equal((await made.stored()).switch, undefined);
});

void test("a switch whose record does not take the mark is not started", async (context) => {
  const made = await switchRig(context, goneSwitch(), { switches: {
    update: () => Promise.resolve(), complete: () => Promise.resolve(), readBirth: () => Promise.resolve(undefined),
    read: () => Promise.resolve(goneSwitch()), readPane: () => Promise.resolve(shellPane()),
    shellPrompt: () => Promise.resolve("prompt"), readCodexMode: () => Promise.resolve(undefined), readMode: () => Promise.resolve(undefined), settingsBypass: () => Promise.resolve("none"), rename: () => Promise.resolve(), listedAgent: () => Promise.resolve(undefined),
  } });
  await made.list([shellPane()]);
  assert.deepEqual(made.state.started, []);
});

void test("a record that moved to another conversation still has its switch judged on the switch's own", async (context) => {
  const moved = record(1, { tuple: tupleOf(9), lastBoundTerminalId: "new-1" });
  const made = await switchRig(context, goneSwitch(), { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) }, [moved]);
  await made.list([shellPane(), pane(2)]);
  assert.deepEqual([made.state.started, await made.standing()], [[], ["closed", "other-process", undefined]]);
});

void test("a starting switch is not stopped by an agent listed without a session yet", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true }));
  await made.list([shellPane({ agent: "claude" })]);
  assert.deepEqual(await made.standing(), ["starting", undefined, undefined]);
});

void test("a start after a Herdr restart is completed once the agent is proved back and its home forgotten", async (context) => {
  for (const connectorRestarted of [false, true]) {
    const live = new Set<string>();
    const made = await switchRig(context, goneSwitch({ home: { paneId: "w1:p1", terminalId: "old-1", cwd: FOLDER } }),
      { liveClaudeSessions: () => Promise.resolve(live) }, [record(1)]);
    await made.list([shellPane()]);
    assert.equal((await made.stored()).switch?.home.terminalId, "new-1");
    live.add(sessionOf(1));
    made.state.processes.set("w1:p1", inPane("bypass"));
    // The agent is proved back before Herdr lists its session.
    await made.list([shellPane()]);
    if (connectorRestarted) made.sweep.reset();
    made.run.forget(idOf(1));
    await made.list([shellPane()], [agent(1, "new-1")]);
    const { switch: now, launchSettings } = await made.stored();
    assert.deepEqual([now, launchSettings?.permissionMode], [undefined, "bypass"], String(connectorRestarted));
  }
});

void test("a switch completed after a cut-short start gives the unnamed pane its record's name", async (context) => {
  const own = { sessionId: sessionOf(1) };
  for (const [name, fresh, expected] of [
    [null, own, ["w1:p1 lane-1"]],
    ["lane-1", own, []],
    // The list is older than what the pane shows now: a name set since is left, and another agent gets none.
    [null, { ...own, name: "renamed-by-hand" }, []],
    [null, { sessionId: sessionOf(2) }, []],
  ] as const) {
    const made = await switchRig(context, goneSwitch({ state: "starting", home: { paneId: "w1:p1", terminalId: "new-1", cwd: FOLDER } }),
      { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
    made.state.processes.set("w1:p1", inPane("bypass"));
    made.state.listed = fresh;
    await made.list([shellPane()], [{ ...agent(1, "new-1"), name }]);
    assert.deepEqual([(await made.stored()).switch, made.state.renamed], [undefined, expected], JSON.stringify([name, fresh]));
  }
});

void test("an unknown home proves no other process, and a conversation shown in another pane does", async (context) => {
  for (const [listed, expected] of [[[], ["stopped", "start-unconfirmed", undefined]],
    [[agent(1, "new-2", "w1:p2", sessionOf(1))], ["closed", "other-process", undefined]]] as const) {
    const made = await switchRig(context, goneSwitch({ state: "starting", home: { paneId: "w9:p9", terminalId: "gone-9", cwd: FOLDER } }),
      { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
    await made.list([shellPane(), pane(2)], listed);
    made.state.now += LOCAL_RESUME_BUDGET_MS;
    await made.list([shellPane(), pane(2)], listed);
    assert.deepEqual(await made.standing(), expected);
  }
});

void test("a switch ended by End is started once and keeps nothing of the end", async (context) => {
  const made = await switchRig(context, goneSwitch({ endSentAtMs: 1, endSettled: true }));
  await made.list([shellPane()]);
  await made.list([shellPane()]);
  const now = (await made.stored()).switch;
  assert.deepEqual([made.state.started.length, now?.state, now?.endSentAtMs, now?.endSettled], [1, "starting", undefined, undefined]);
});

void test("a program that begins while the conversation is looked up gets no Ctrl+C", async (context) => {
  let typing = false;
  let asked: string | undefined;
  const made = await switchRig(context, goneSwitch(), {
    liveClaudeSessions: () => {
      if (typing) made.state.processes.set("w1:p1", inPane("default", sessionOf(9)));
      return Promise.resolve(new Set());
    },
    resume: async (target) => { typing = true; asked = await target.readyLine!(); },
  });
  await made.list([shellPane()]);
  assert.equal(asked, "busy");
});

void test("a starting switch whose conversations cannot be read still ends after its budget", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true }),
    { liveClaudeSessions: () => Promise.resolve(undefined) });
  await made.list([shellPane()]);
  made.state.now += LOCAL_RESUME_BUDGET_MS;
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["stopped", "start-unconfirmed", undefined]);
});

void test("a switch's shell must be proved at its prompt before its first line", async (context) => {
  for (const [prompt, started, standing] of [
    ["prompt", 1, ["starting", undefined, undefined]],
    ["busy", 0, ["stopped", "start-refused", "Pane busy"]],
    ["unknown", 0, ["stopped", "start-refused", "Prompt not proved"]],
  ] as const) {
    const made = await switchRig(context);
    made.state.prompt = () => Promise.resolve(prompt);
    await made.list([shellPane()]);
    // A shell that is busy has one start's time to come to its prompt.
    if (prompt === "busy") assert.deepEqual(await made.standing(), ["waiting", undefined, undefined]);
    made.state.now += LOCAL_RESUME_BUDGET_MS - 1;
    await made.list([shellPane()]);
    if (prompt === "busy") made.state.now += 1;
    await made.list([shellPane()]);
    assert.deepEqual([made.state.started.length, await made.standing()], [started, standing], prompt);
  }
});

void test("a shell that is busy between two lines ends the switch with nothing more typed", async (context) => {
  const asked: string[] = [];
  const made = await switchRig(context, goneSwitch(), { resume: async (target) => {
    asked.push(await target.readyLine!());
    made.state.prompt = () => Promise.resolve("busy");
    asked.push(await target.readyLine!());
    // As the executor answers once a line of its own has gone out.
    throw new LocalResumeRefusal("refused", "source-held", false);
  } });
  await made.list([shellPane()]);
  assert.deepEqual([asked, await made.standing()], [["ready", "busy"], ["stopped", "start-refused", "Pane busy"]]);
});

void test("a switch is done only where the session itself runs in the wanted mode", async (context) => {
  for (const [live, settings, standing] of [["bypass", "none", ["closed", "other-mode", undefined]],
    [undefined, "named", ["closed", "other-mode", undefined]], [undefined, "unread", ["stopped", "mode-unread", undefined]]] as const) {
    // No flag asks for the default mode, so Claude's own settings can start it in bypass.
    const made = await switchRig(context, goneSwitch({ state: "starting", written: true, permissionMode: "default" }),
      { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
    made.state.mode = () => Promise.resolve(live);
    made.state.settings = settings;
    made.state.processes.set("w1:p1", inPane("default", sessionOf(1)));
    await made.list([shellPane()], [agent(1)]);
    made.state.now += LOCAL_RESUME_BUDGET_MS;
    await made.list([shellPane()], [agent(1)]);
    assert.deepEqual(await made.standing(), standing, `${live} ${settings}`);
  }
});

void test("a starting switch whose reading throws still ends after its budget", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true }),
    { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
  made.state.mode = () => Promise.reject(new Error("unread"));
  made.state.processes.set("w1:p1", inPane("bypass", sessionOf(1)));
  await made.list([shellPane()], [agent(1)]);
  made.state.now += LOCAL_RESUME_BUDGET_MS;
  await made.list([shellPane()], [agent(1)]);
  assert.deepEqual(await made.standing(), ["stopped", "start-unconfirmed", undefined]);
});

void test("a shell is at its prompt only in front of its terminal with canonical input and echo off", async () => {
  const front = { shell_pid: 10, foreground_process_group_id: 10, foreground_processes: [{ pid: 10, name: "-zsh" }] };
  const tty = (flags: string) => (file: string) => Promise.resolve(file === "/bin/ps" ? "pts/3\n" : flags);
  for (const [info, platform, ask, expected] of [
    [front, "linux", tty("speed 38400 baud; -icanon isig -echo echoe"), "prompt"],
    [front, "darwin", tty("lflags: icanon isig echo"), "busy"],
    [front, "linux", tty("-icanon echo"), "busy"],
    [{ ...front, foreground_process_group_id: 11 }, "linux", tty("-icanon -echo"), "busy"],
    [front, "linux", tty(""), "unknown"],
    [front, "linux", () => Promise.reject(new Error("timed out")), "busy"],
    [{}, "linux", tty("-icanon -echo"), "unknown"],
    [{ ...front, foreground_processes: [{ pid: 10, name: "/bin/bash" }] }, "linux", tty("-icanon -echo"), "prompt"],
    [{ ...front, foreground_processes: [{ pid: 10, name: "fish" }] }, "linux", tty("-icanon -echo"), "unknown"],
  ] as const) assert.equal(await shellPrompt(info, platform, ask), expected, `${platform} ${expected}`);
});

/** The new process has recorded no mode, and the session file still holds the old one's. */
async function doneDespiteTheOldMode(context: TestContext, old: "bypass" | "default", wanted: "bypass" | "default"): Promise<void> {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true, permissionMode: wanted }),
    { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
  // Recorded before the new process started, so asked since that start the file says nothing.
  made.state.mode = (startedAt) => Promise.resolve(startedAt === undefined || startedAt <= 100 ? old : undefined);
  made.state.processes.set("w1:p1", inPane(wanted, sessionOf(1)));
  await made.list([shellPane()], [agent(1)]);
  assert.equal((await made.stored()).switch, undefined);
}

void test("a switch to bypass is done although the file holds only the old process's default mode", async (context) => {
  await doneDespiteTheOldMode(context, "default", "bypass");
});

void test("a switch to default is done although the file holds only the old process's bypass mode", async (context) => {
  await doneDespiteTheOldMode(context, "bypass", "default");
});

void test("an agent listed without a session is waited for one start's time, then stops the switch", async (context) => {
  const made = await switchRig(context);
  const listed = [shellPane({ agent: "claude" })];
  await made.list(listed);
  made.state.now += LOCAL_RESUME_BUDGET_MS - 1;
  await made.list(listed);
  assert.deepEqual(await made.standing(), ["waiting", undefined, undefined]);
  made.state.now += 1;
  await made.list(listed);
  assert.deepEqual(await made.standing(), ["stopped", "other-process", undefined]);
});

void test("nothing is typed while an agent without a session is listed, and the switch starts once it is gone", async (context) => {
  const made = await switchRig(context);
  // As Herdr lists it for a moment after the shell is back at its prompt: an entry with no kind and no session.
  await made.list([shellPane()], [{ terminal_id: "new-1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "unknown" }]);
  assert.deepEqual([made.state.started.length, await made.standing()], [0, ["waiting", undefined, undefined]]);
  await made.list([shellPane()]);
  assert.equal(made.state.started.length, 1);
});

void test("an agent named without a session right before a line counts as a busy shell", async (context) => {
  let asked: string | undefined;
  const made = await switchRig(context, goneSwitch(), { resume: async (target) => { asked = await target.readyLine!(); } });
  made.state.fresh = () => shellPane({ agent: "claude" });
  await made.list([shellPane()]);
  assert.equal(asked, "busy");
});

void test("a person's Start types once where the prompt can't be told, without clearing, and Cairn's own start types nothing", async (context) => {
  // The first reading decides whether a start is tried, the later ones whether the line is typed.
  for (const [byPerson, prompt, asked, later = prompt, platform = "win32"] of [[true, "unknown", "unproved"], [true, "busy", undefined],
    [true, "prompt", "busy", "busy"], [undefined, "unknown", undefined], [true, "unread", undefined], [true, "prompt", "busy", "unread"], [undefined, "prompt", "busy", "unread"],
    [true, "unknown", undefined, "unknown", "linux"]] as const) {
    let answer: string | undefined;
    const made = await switchRig(context, goneSwitch(byPerson === undefined ? {} : { byPerson }),
      { platform, resume: async (target) => { answer = await target.readyLine!(); } });
    let readings = 0;
    made.state.prompt = () => Promise.resolve(readings++ === 0 ? prompt : later);
    await made.list([shellPane()]);
    assert.equal(answer, asked, `${byPerson} ${prompt} ${later}`);
    // The tap is spent with the start it allowed.
    if (answer !== undefined) assert.equal((await made.stored()).switch?.byPerson, undefined);
  }
});

void test("a Windows PowerShell's measured console modes say prompt or busy, and anything else can't tell", async () => {
  const info = (name: string) => ({ shell_pid: 10, foreground_processes: [{ pid: 10, name }] });
  for (const [shell, read, expected] of [
    ["powershell.exe", () => Promise.resolve(0x1e4), "prompt"],
    ["powershell.exe", () => Promise.resolve(0x1f7), "busy"],
    ["powershell.exe", () => Promise.resolve(0x1e7), "busy"],
    ["powershell.exe", () => Promise.resolve(0x208), "busy"],
    ["powershell.exe", () => Promise.resolve(0x999), "unknown"],
    ["powershell.exe", () => Promise.resolve(undefined), "unread"],
    ["powershell.exe", () => Promise.reject(new Error("no helper")), "unread"],
    ["pwsh.exe", () => Promise.resolve(0x1e4), "prompt"],
    ["pwsh.exe", () => Promise.resolve(0x1f7), "busy"],
    ["cmd.exe", () => Promise.resolve(0x1e7), "unknown"],
    ["cmd.exe", () => Promise.resolve(0x1e4), "unknown"],
    ["bash.exe", () => Promise.resolve(0x1e4), "unknown"],
  ] as const) assert.equal(await shellPrompt(info(shell), "win32", undefined, undefined, read), expected, shell);
});

void test("a Windows PowerShell prompt in a console an ended agent left says left", async () => {
  const info = { shell_pid: 10, foreground_processes: [{ pid: 10, name: "powershell.exe" }] };
  for (const mode of [0x200, 0x204, 0x280]) {
    assert.equal(await shellPrompt(info, "win32", undefined, undefined, () => Promise.resolve(mode)), "left", mode.toString(16));
  }
});

void test("a saved switch whose pane could not be reset says the terminal is not ready", async (context) => {
  const made = await switchRig(context, goneSwitch(), { platform: "win32" });
  made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", "daemon-refused", true, false, false, false, false,
    "Could not reset the pane's terminal."));
  for (let tries = 0; tries < 8; tries += 1, made.state.now += 120_000) await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.stored()).switch?.detail], [5, "Prompt not proved"]);
});

void test("a restart whose pane cannot be reset is tried five times and then says the terminal is not ready", async (context) => {
  const made = await rig(context, [record(1)]);
  made.state.answer = () => Promise.reject(new LocalResumeRefusal("refused", "daemon-refused", true, false, false, false, false,
    "Could not reset the pane's terminal."));
  for (let tries = 0; tries < 9; tries += 1, made.state.now += 120_000) await made.list([pane(1)]);
  assert.deepEqual([made.state.started.length, made.reasons()], [5, ["terminal not ready, start it in a new pane"]]);
});

void test("a saved switch starts into a pane an ended agent left", async (context) => {
  const made = await switchRig(context, goneSwitch(), { platform: "win32" });
  made.state.prompt = () => Promise.resolve("left");
  await made.list([shellPane()]);
  assert.equal(made.state.started.length, 1);
});

void test("a saved switch knows its folder in a restored Windows pane that names it with a closing backslash", async (context) => {
  for (const [platform, stopped] of [["win32", undefined], ["linux", "another folder"]] as const) {
    const made = await switchRig(context, goneSwitch(), { platform });
    await made.list([shellPane({ cwd: `${FOLDER}\\` })]);
    const saved = (await made.stored()).switch;
    assert.equal(saved?.detail === "another folder" ? saved.detail : undefined, stopped, platform);
  }
});

void test("Cairn's own start asks again after a reading that failed, where a number nobody measured ends it", async (context) => {
  for (const [prompt, state] of [["unread", "waiting"], ["unknown", "stopped"]] as const) {
    const made = await switchRig(context, goneSwitch(), { platform: "win32" });
    made.state.prompt = () => Promise.resolve(prompt);
    await made.list([shellPane()]);
    assert.equal((await made.stored()).switch?.state, state, prompt);
  }
});

void test("a line a person's Start typed is looked for and never typed again when its reply is lost", async (context) => {
  const made = await switchRig(context, goneSwitch({ byPerson: true }), { platform: "win32",
    resume: async (target) => { await target.readyLine!(); throw new Error("reply lost"); } });
  made.state.prompt = () => Promise.resolve("unknown");
  await made.list([shellPane()]);
  assert.equal((await made.stored()).switch?.state, "starting");
});

void test("a person's Start types nothing after a reading that failed and then says busy", async (context) => {
  let asked: string | undefined;
  const made = await switchRig(context, goneSwitch({ byPerson: true }), { platform: "win32",
    resume: async (target) => { asked = await target.readyLine!(); } });
  let prompt: PromptState = "unread";
  made.state.prompt = () => Promise.resolve(prompt);
  await made.list([shellPane()]);
  assert.deepEqual([asked, (await made.stored()).switch?.state], [undefined, "waiting"]);
  prompt = "busy";
  await made.list([shellPane()]);
  assert.deepEqual([asked, (await made.stored()).switch?.state], [undefined, "waiting"]);
});

void test("a switch that can start nowhere ends as stopped, so a person can cancel it", async (context) => {
  for (const [name, options, panes] of [
    ["the machine is not ready", { ready: () => false }, [shellPane()]],
    ["the pane folder did not read", {}, [{ paneId: "w1:p1", terminalId: "old-1" }]],
  ] as const) {
    const made = await switchRig(context, goneSwitch({}), options);
    await made.list([...panes]);
    assert.equal((await made.standing())?.[0], "waiting", name);
    made.state.now += LOCAL_RESUME_BUDGET_MS;
    await made.list([...panes]);
    assert.equal((await made.standing())?.[0], "stopped", name);
  }
});

void test("a row that says switching ends as stopped, whatever keeps the switch from going on", async (context) => {
  const live = () => Promise.resolve(new Set([sessionOf(1)]));
  for (const [name, options, panes, ends, arrange] of [
    ["only the old process is read", { liveClaudeSessions: live }, [shellPane()], ["stopped", "other-process", undefined], "old"],
    ["a Claude outside Herdr has the conversation", { liveClaudeSessions: live }, [], ["stopped", "other-process", undefined], undefined],
    ["an upgrade holds the lock", {}, [shellPane()], ["stopped", "start-refused", undefined], "lock"],
    ["judging throws", {}, [shellPane()], ["stopped", "start-refused", undefined], "throws"],
    ["the sessions are unread", { liveClaudeSessions: () => Promise.resolve(undefined) }, [shellPane()], ["stopped", "start-refused", "Sessions unread"], undefined],
    ["a reconnect comes in the middle", { ready: () => false }, [shellPane()], ["stopped", "start-refused", "Machine not ready"], "reconnect"],
  ] as const) {
    const made = await switchRig(context, goneSwitch(arrange === "old" ? { process: { pid: 20, startedAtMs: 500 } } : {}), options);
    if (arrange === "old") made.state.processes.set("w1:p1", inPane("bypass"));
    const lock = arrange === "lock" ? await takeHerdrUpgradeLock(made.root) : undefined;
    if (arrange === "throws") made.state.prompt = () => Promise.reject(new Error("unread"));
    await made.list([...panes]);
    assert.equal((await made.standing())[0], "waiting", name);
    made.state.now += LOCAL_RESUME_BUDGET_MS / 2;
    if (arrange === "reconnect") made.sweep.reset();
    await made.list([...panes], [], 2);
    made.state.now += LOCAL_RESUME_BUDGET_MS / 2;
    await made.list([...panes], [], 2);
    lock?.release();
    assert.deepEqual(await made.standing(), ends, name);
  }
});

void test("a saved switch that needs a gateway isn't tried while the gateways move, and its Start stays good", async (context) => {
  let moving = true;
  const made = await switchRig(context, goneSwitch({ paidKey: "work", byPerson: true }), { gatewaysMoving: () => moving });
  for (let tries = 0; tries < 8; tries += 1, made.state.now += 120_000) await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[0], (await made.stored()).switch?.byPerson], [0, "waiting", true]);
  assert.equal(made.state.lines.some((line) => line.includes("switch")), false);
  moving = false;
  await made.list([shellPane()]);
  assert.equal(made.state.started.length, 1);
});

void test("a saved gateway Gemini switch waits out a move longer than a start's time", async (context) => {
  let moving = true;
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) } });
  const route = { label: GEMINI_GATEWAY_ROUTE_LABEL, revision: "e".repeat(64) } as const;
  const made = await switchRig(context, goneSwitch({ expectedRoute: route }), { gatewaysMoving: () => moving }, [gemini]);
  for (let tries = 0; tries < 8; tries += 1, made.state.now += 120_000) await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[0]], [0, "waiting"]);
  moving = false;
  await made.list([shellPane()]);
  assert.equal(made.state.started.length, 1);
});

void test("a saved Gemini switch waits past a start's time while another agy runs, and says so", async (context) => {
  let running = agys(["agy.exe"]);
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) } });
  const made = await switchRig(context, goneSwitch(), { platform: "win32", agyProcesses: () => Promise.resolve(running) }, [gemini]);
  for (let tries = 0; tries < 8; tries += 1, made.state.now += 120_000) await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[0]], [0, "waiting"]);
  assert.ok(JSON.stringify(await made.standing()).includes(AGENT_SWITCH_REFUSALS.geminiElsewhere));
  running = [];
  await made.list([shellPane()]);
  assert.equal(made.state.started.length, 1);
});

const savedGemini = () => record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini",
  tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) } });
const listedAgy = (session: string) => ({ terminal_id: "new-2", pane_id: "w1:p2", workspace_id: "w1", agent_status: "idle" as const,
  agent: "agy", agent_session: { agent: "agy", source: "herdr:agy", kind: "id" as const, value: session } });

void test("the read before a Windows start asks Herdr afresh who runs in this conversation", async (context) => {
  const made = await switchRig(context, goneSwitch(), { platform: "win32",
    agyProcesses: () => Promise.resolve(agys([`agy.exe --conversation ${sessionOf(2)}`])),
    listAgents: () => Promise.resolve([listedAgy(sessionOf(1))]), processInfo: () => Promise.resolve(front(10)),
    processTable: () => Promise.resolve(table(900)) }, [savedGemini(), record(2, { agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(2) } })]);
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[2]], [0, AGENT_SWITCH_REFUSALS.geminiElsewhere]);
});

void test("a stopped switch keeps why it stopped while another agy runs", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "stopped", reason: "start-refused", detail: "Pane busy" }),
    { platform: "win32", agyProcesses: () => Promise.resolve(agys(["agy.exe"])) }, [savedGemini()]);
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["stopped", "start-refused", "Pane busy"]);
});

void test("a switch with no pane to come back to stops over another agy", async (context) => {
  const made = await switchRig(context, goneSwitch(), { platform: "win32", agyProcesses: () => Promise.resolve(agys(["agy.exe"])) },
    [savedGemini()]);
  await made.list([]);
  assert.deepEqual((await made.standing()).slice(0, 2), ["stopped", "no-home-pane"]);
});

void test("a switch being started waits for its process to show in the pane", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true }),
    { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["starting", undefined, undefined]);
  made.state.processes.set("w1:p1", inPane("bypass"));
  await made.list([shellPane({ session: tupleOf(1), agent: "claude" })], [agent(1, "new-1")]);
  assert.equal((await made.stored()).switch, undefined);
});

void test("a switch being started whose process never shows in the pane ends as other-process", async (context) => {
  const made = await switchRig(context, goneSwitch({ state: "starting", written: true }),
    { liveClaudeSessions: () => Promise.resolve(new Set([sessionOf(1)])) });
  await made.list([shellPane()]);
  made.state.now += LOCAL_RESUME_BUDGET_MS;
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["stopped", "other-process", undefined]);
});

void test("a Gemini start the gateway refuses says the gateway's own reason", async (context) => {
  const made = await switchRig(context, goneSwitch(), { resume: () => Promise.reject(new LocalResumeRefusal("refused",
    "gateway-unreachable", true, false, false, false, false, "Gateway rejected this machine's key.")) }, [savedGemini()]);
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["stopped", "start-refused", "Gateway rejected this machine's key."]);
});

void test("a move that begins while the prompt is read leaves a person's Start unused", async (context) => {
  let asked = 0;
  const made = await switchRig(context, goneSwitch({ paidKey: "work", byPerson: true }), { gatewaysMoving: () => asked++ > 0 });
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.stored()).switch?.byPerson], [0, true]);
});

void test("a saved switch on its own sign-in goes on while the gateways move", async (context) => {
  const made = await switchRig(context, goneSwitch(), { gatewaysMoving: () => true });
  await made.list([shellPane()]);
  assert.equal(made.state.started.length, 1);
});

void test("a restore the move refuses is tried again until it works", async (context) => {
  const made = await rig(context, [record(1)]);
  // The connector's own refusal, so the retry rests on what the move refuses with.
  const follower = new FleetGatewayFollower({ route: undefined, recordPath: join(tmpdir(), "cairn-no-fleet-mode"), onDiagnostic: () => undefined });
  follower.hostMove(true);
  const refused = follower.launchRoute(() => assert.fail("launched during a move"))(null, "gemini", "w1:p1", 1, undefined, undefined, true);
  assert.ok(!(refused instanceof Promise) && !refused.accepted);
  made.state.answer = () => Promise.reject(new LocalResumeRefusal(refused.reason, refused.code!, true, refused.gatewayFailure === "configuration", false, false, false, refused.startCause));
  for (let tries = 0; tries < 8; tries += 1, made.state.now += 3_600_000) await made.list([pane(1)]);
  assert.equal(made.state.started.length, 8);
  made.state.answer = () => Promise.resolve(undefined);
  await made.list([pane(1)]);
  assert.equal(made.state.started.length, 9);
});

void test("a switch that can start nowhere is not timed while the gateways move", async (context) => {
  let moving = true;
  const made = await switchRig(context, goneSwitch({ paidKey: "work" }), { gatewaysMoving: () => moving, ready: () => false });
  for (let tries = 0; tries < 4; tries += 1, made.state.now += LOCAL_RESUME_BUDGET_MS) await made.list([shellPane()]);
  assert.equal((await made.standing())[0], "waiting", "during the move");
  moving = false;
  await made.list([shellPane()]);
  assert.equal((await made.standing())[0], "waiting", "just after");
  made.state.now += LOCAL_RESUME_BUDGET_MS;
  await made.list([shellPane()]);
  assert.equal((await made.standing())[0], "stopped");
});

void test("a Gemini switch is started once as agy, in its mode, with its route left to the conversation's record", async (context) => {
  const session = sessionOf(1);
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: session } });
  const route = { label: "Gemini gateway", revision: "e".repeat(64) } as const;
  const made = await switchRig(context, goneSwitch({ expectedRoute: route, permissionMode: "default" }), {}, [gemini]);
  await made.list([shellPane()]);
  await made.list([shellPane()]);
  const [first, ...more] = made.state.started as [LocalResume, ...LocalResume[]];
  const target = Object.fromEntries(Object.entries(first).filter(([key]) => key !== "readyLine"));
  assert.deepEqual([target, more.length], [{ type: "session.resume", kind: "gemini", unasked: true, switchId: "switch-1", name: "lane-1",
    paneId: "w1:p1", terminalId: "new-1", cwd: FOLDER, sessionId: session, permissionMode: "default", paidKey: null }, 0]);
});

void test("a restart for the role is saved, read again from disk and started with that role in the mode Claude ran in", async (context) => {
  for (const [live, named] of [["auto", { keptMode: "auto" }], ["default", { sayDefaultMode: true }], [undefined, {}]] as const) {
    const made = await rig(context, [record(1, { lastBoundTerminalId: "new-1" })]);
    const answered = await runAgentSwitch({ step: "save", switchId: "switch-1", paneId: "w1:p1", terminalId: "new-1", sessionId: sessionOf(1),
      permissionMode: "default", agentRole: "orchestrator", forRole: true }, {
      identities: {
        herdrSession: "default",
        read: async () => await readAgentIdentities(made.path),
        saveSwitch: async (candidate, checks) => await saveAgentSwitch(made.path, candidate, checks),
        cancelSwitch: async (switchId) => await cancelAgentSwitch(made.path, switchId),
      },
      listAgents: () => Promise.resolve([agent(1)]),
      processInfo: () => Promise.resolve(inPane("default")),
      readBirth: (pid) => Promise.resolve({ pid, startedAtMs: 100 }),
      nowMs: () => 0,
      newAgentId: () => idOf(9),
      allowBypass: true,
      readCodexMode: () => Promise.resolve(undefined),
      readMode: () => Promise.resolve(live),
      geminiRoute: () => undefined,
      settingsBypass: () => Promise.resolve("none"),
      refuse: (code, words) => new Error(`${code}: ${words}`),
    });
    assert.deepEqual(answered.switch, { id: "switch-1", permissionMode: "default", state: "waiting", forRole: true });
    await updateAgentSwitch(made.path, "switch-1", (saved) => ({ ...saved, goneAtMs: 2 }));
    await made.list([shellPane()]);
    const [started] = made.state.started;
    assert.deepEqual([started?.agentRole, started?.keptMode, started?.sayDefaultMode],
      ["orchestrator", "keptMode" in named ? named.keptMode : undefined, "sayDefaultMode" in named ? true : undefined], live);
  }
});

const switchedTuple = { agent: "codex", source: "herdr:codex", kind: "id", value: sessionOf(1) } as const;
const savedCodex = () => record(1, { lastBoundTerminalId: "new-1", agentKind: "codex", tuple: switchedTuple });
const codexInPane = { shell_pid: 10, foreground_process_group_id: 20,
  foreground_processes: [{ pid: 20, name: "codex", argv: ["codex", "--no-daemon", "resume", sessionOf(1)] }] };
const codexLine = `codex resume ${sessionOf(1)}`;

/** A Codex switch whose start has gone out; `running` puts its process where the sweep looks. */
async function codexStarted(context: TestContext, mode: "bypass" | "default" = "default", speed?: "priority") {
  const lines: string[] = [];
  const made = await switchRig(context, goneSwitch({ permissionMode: mode, agentRole: "orchestrator",
    ...(speed === undefined ? { forRole: true } : { codexSpeed: speed }) }),
    { commandLines: () => Promise.resolve(lines) }, [savedCodex()]);
  await made.list([shellPane()]);
  const running = () => {
    lines.push(codexLine);
    made.state.processes.set("w1:p1", codexInPane);
  };
  const listed = { ...agent(1), agent: "codex", agent_session: switchedTuple } as RawAgentSnapshot;
  return { ...made, running, listed: () => made.list([shellPane({ session: switchedTuple })], [listed]) };
}

void test("a Codex switch is started as a Codex resume with the role and mode, and is done once it is listed in that mode", async (context) => {
  const made = await codexStarted(context);
  const [started] = made.state.started;
  assert.deepEqual([started?.kind, started?.agentRole, started?.permissionMode, started?.expectedRoute, started?.ownLogin, started?.sayDefaultMode],
    ["codex", "orchestrator", "default", undefined, undefined, undefined]);
  made.running();
  await made.list([shellPane()]);
  assert.equal((await made.stored()).switch?.state, "starting", "not listed yet");
  await made.listed();
  assert.equal((await made.stored()).switch, undefined);
});

void test("a Codex that came back in another mode closes its switch", async (context) => {
  const made = await codexStarted(context);
  made.state.codexMode = { kind: "mode", mode: "bypass", atMs: 500 };
  made.running();
  await made.listed();
  assert.deepEqual(await made.standing(), ["closed", "other-mode", undefined]);
});

void test("a Codex permission switch sets asking flags only for asking switches and settles on records after goneAtMs", async (context) => {
  const listed = { ...agent(1), agent: "codex", agent_session: switchedTuple } as RawAgentSnapshot;
  const open = async (permissionMode: "default" | "bypass", dropArgv = false) => {
    const lines: string[] = []; let reads = 0;
    const made = await switchRig(context, goneSwitch({ permissionMode, goneAtMs: 400 }), { commandLines: () => Promise.resolve(lines),
      ...(dropArgv ? { processInfo: () => Promise.resolve(lines.length === 0 ? SHELL
        : ++reads === 1 ? codexInPane : { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, name: "codex" }] }) } : {}) }, [savedCodex()]);
    await made.list([shellPane()]);
    return { ...made, listed: (argv: readonly string[]) => {
      if (lines.length === 0) lines.push(codexLine);
      made.state.processes.set("w1:p1", { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20, name: "codex", argv }] });
      return made.list([shellPane({ session: switchedTuple })], [listed]);
    } };
  };
  const askArgv = ["codex", "--ask-for-approval", "on-request", "--sandbox", "workspace-write", "resume", sessionOf(1)];
  const asking = await open("default");
  asking.state.codexMode = { kind: "mode", mode: "default", atMs: 399 }; await asking.listed(askArgv);
  assert.deepEqual([asking.state.started[0]?.sayDefaultMode, (await asking.stored()).switch?.state], [true, "starting"]);
  asking.state.now += LOCAL_RESUME_BUDGET_MS; await asking.listed(askArgv);
  assert.deepEqual(await asking.standing(), ["stopped", "mode-unread", undefined]);
  asking.state.codexMode = { kind: "mode", mode: "default", atMs: 400 }; await asking.listed(askArgv);
  assert.equal((await asking.stored()).switch, undefined);
  // Fresh record beats unread argv, and a second Start accepts a record written after goneAtMs before birth.
  const bypass = await open("bypass", true);
  bypass.state.birth = 1_000; bypass.state.codexMode = { kind: "mode", mode: "bypass", atMs: 450 };
  await bypass.listed(["codex", "-p", "work", "resume", sessionOf(1)]);
  assert.deepEqual([bypass.state.started[0]?.sayDefaultMode, (await bypass.stored()).switch], [undefined, undefined]);
  const wrong = await open("bypass");
  wrong.state.codexMode = { kind: "mode", mode: "default", atMs: 450 };
  await wrong.listed(["codex", "--dangerously-bypass-approvals-and-sandbox", "resume", sessionOf(1)]);
  assert.deepEqual(await wrong.standing(), ["closed", "other-mode", undefined]);
});

void test("a Codex speed switch waits for the replacement's tier and closes on a different tier", async (context) => {
  for (const speed of ["priority", "default"] as const) {
    const made = await codexStarted(context, "default", "priority");
    assert.equal(made.state.started[0]?.codexSpeed, "priority");
    made.running();
    await made.listed();
    assert.equal((await made.stored()).switch?.state, "starting");
    made.state.codexSpeed = sinceMs => { assert.equal(sinceMs, 500); return speed; };
    await made.listed();
    if (speed === "priority") assert.equal((await made.stored()).switch, undefined);
    else assert.deepEqual(await made.standing(), ["closed", "start-refused", "Codex started at another speed"]);
  }
});

void test("a Codex start that fails and leaves the shell in front is never done, and ends stopped", async (context) => {
  const made = await codexStarted(context);
  await made.list([shellPane()]);
  made.state.now += LOCAL_RESUME_BUDGET_MS;
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["stopped", "start-unconfirmed", undefined]);
  assert.equal(made.state.started.length, 1);
});

void test("Muse restart verdict covers every fixed cause and distinguishes unread from held", () => {
  const retry = {
    "Fleet mode change pending.": "mode change pending",
    "Model gateway unreachable.": "gateway unreachable",
    "Muse gateway port not ready.": "gateway port not ready",
    "Herdr's restore setting could not be checked.": "Herdr config unchecked",
    "Could not check whether that Muse conversation is running": "lock unreadable",
  };
  const final = [
    "Gateway route missing.", "Fleet gateway choice is not known.", "Gateway agent kinds are unreadable.",
    "Gateway route does not match fleet mode.", "Fleet mode record unreadable.",
    "Gateway lacks gemini; rerun the gateway install with gemini.", "Muse is not served by the gateway.",
    "Gateway rejected this machine's key.", "Gateway refused the Muse start.", "Cairn could not write agy's gateway settings.",
    "Update Cairn to use this agy version.", "agy path is not registered.", "agy was never opened on this machine.",
    "Gateway key missing.", "Gateway key file is not private.", "Herdr still restores agents itself.",
    "Muse gateway needs macOS, Linux or Windows.", "This pane's shell can't take Muse's settings.",
    "Install Antigravity in its default folder.", "Muse gateway start refused.", "Gemini gateway resume unavailable",
    "Gemini gateway ACP unavailable", "Muse gateway route changed.", "Gemini gateway launch receipt unavailable",
    "Gemini gateway marked launch unavailable", "Gemini gateway agy executable unavailable", "Gemini gateway agy resolved to a script",
    "Conversation runs on the gateway.", "Conversation runs on its own sign-in.", "Gateway conversation was not recorded.",
    "Conversation records cannot be read.",
  ];
  const sentences = new Set([...Object.values(MUSE_GATEWAY_REFUSALS), MUSE_UNCHECKED_REFUSALS.resume]);
  assert.deepEqual(sentences, new Set([...Object.keys(retry), ...final]));
  for (const [cause, reason] of Object.entries(retry)) {
    assert.deepEqual(museRefusalVerdict("launch-precondition-failed", cause), { retry: true, reason });
    assert.ok(RESTART_UNFINISHED_REASONS.includes(reason));
  }
  for (const cause of final) assert.deepEqual(museRefusalVerdict("launch-precondition-failed", cause), { retry: false, reason: cause });
  assert.deepEqual(museRefusalVerdict("session-live", undefined), { retry: false, reason: "another session" });
});

void test("Muse restarts the rotated conversation past a stale pane session after an unread lock clears", async (context) => {
  const tuple = { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(2) };
  const muse = record(1, { agentKind: "muse", tuple, permissionMode: "bypass", launchSettings: { permissionMode: "bypass" } });
  const restored = pane(1, { session: { ...tuple, value: sessionOf(1) } });
  let held: boolean | undefined;
  const options = { allowBypass: false, muse: { backProcess: () => Promise.resolve(false as const), held: () => Promise.resolve(held) } };
  const made = await rig(context, [muse], options);
  await made.list([restored]);
  await made.list([restored]);
  assert.deepEqual([made.state.started.length, made.reasons()], [0, ["lock unreadable"]]);
  held = false;
  made.state.now += 60_000;
  await made.list([restored]);
  const [target] = made.state.started;
  assert.equal(target?.kind, "muse");
  assert.equal(target?.name, muse.lastName);
  assert.equal(target?.sessionId, tuple.value);
  assert.equal(await target?.stillFree?.(), true);
  held = true;
  assert.equal(await target?.stillFree?.(), false);
  held = undefined;
  assert.equal(await target?.stillFree?.(), undefined);
  const restoreOff = await rig(context, [muse], options, "[session]\nresume_agents_on_restore = true\n");
  await restoreOff.list([restored]);
  assert.equal(restoreOff.state.started.length, 0);
});

void test("an unread Muse lock at switch admission leaves it waiting with the lock reason", async context => {
  let lockReadable = true;
  const muse = record(1, { agentKind: "muse", lastBoundTerminalId: "new-1",
    tuple: { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(1) } });
  const made = await switchRig(context, goneSwitch({ permissionMode: "default" }), {
    muse: { held: () => Promise.resolve(lockReadable ? false : undefined), backProcess: () => Promise.resolve(false) },
    resume: async target => {
      lockReadable = false;
      const status = await target.readyLine?.();
      assert.equal(status, "busy");
      throw new LocalResumeRefusal("The shell is not ready for the line.", "source-held", true);
    },
  }, [muse]);
  await made.list([shellPane()]);
  assert.deepEqual(await made.standing(), ["waiting", undefined, "lock unreadable"]);
});

void test("a Muse switch waits for the ended process's registry lock and for a gateway move", async (context) => {
  let held = true;
  let moving = true;
  const muse = record(1, { agentKind: "muse", lastBoundTerminalId: "new-1",
    tuple: { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(1) } });
  const made = await switchRig(context, goneSwitch(), {
    muse: { held: () => Promise.resolve(held), backProcess: () => Promise.resolve(false) },
    gatewaysMoving: () => moving,
  }, [muse]);
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[0]], [0, "waiting"]);
  held = false;
  await made.list([shellPane()]);
  assert.deepEqual([made.state.started.length, (await made.standing())[0]], [0, "waiting"]);
  moving = false;
  await made.list([shellPane()]);
  assert.equal(made.state.started[0]?.kind, "muse");
});

void test("a Muse replacement needs a commit newer than the old process's end even in the same second", async context => {
  const tuple = { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(1) };
  const muse = record(1, { agentKind: "muse", lastBoundTerminalId: "new-1", tuple });
  const endSentAtMs = 650;
  const made = await switchRig(context, goneSwitch({ state: "starting", goneAtMs: 700, endSentAtMs }), {
    muse: { held: () => Promise.resolve(true), backProcess: () => Promise.resolve({ sessionId: tuple.value, pid: 21 }) },
  }, [muse]);
  made.state.processes.set("w1:p1", { shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [
    { pid: 21, argv: ["muse-bin-1.5.5-R11585.1"] },
  ] });
  let committedAtMs = endSentAtMs - 1;
  made.state.museMode = (sinceMs) => Promise.resolve(committedAtMs < sinceMs ? undefined : "bypass");
  const row = { ...agent(1), agent: "muse", agent_session: tuple };
  await made.list([shellPane()], [row]);
  assert.equal((await made.standing())[0], "starting");
  committedAtMs = endSentAtMs + 100;
  await made.list([shellPane()], [row]);
  assert.equal((await made.stored()).switch, undefined);
  assert.deepEqual((await made.stored()).launchProcess, { pid: 21, startedAtMs: 500 });
});

void test("a Muse replacement ignores a commit from before its launch in the same second", async context => {
  const tuple = { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(1) };
  const muse = record(1, { agentKind: "muse", lastBoundTerminalId: "new-1", tuple,
    launchProcess: { pid: 21, startedAtMs: 500 }, launchedAtMs: 810 });
  const made = await switchRig(context, goneSwitch({ state: "starting", goneAtMs: 650 }), {
    muse: { held: () => Promise.resolve(true), backProcess: () => Promise.resolve({ sessionId: tuple.value, pid: 21 }) },
  }, [muse]);
  made.state.processes.set("w1:p1", { foreground_processes: [{ pid: 21, argv: ["muse-bin-1.5.5-R11585.1"] }] });
  let committedAtMs = 800;
  made.state.museMode = sinceMs => Promise.resolve(committedAtMs < sinceMs ? undefined : "bypass");
  const row = { ...agent(1), agent: "muse", agent_session: tuple };
  await made.list([shellPane()], [row]);
  assert.equal((await made.standing())[0], "starting");
  committedAtMs = 820;
  await made.list([shellPane()], [row]);
  assert.equal((await made.stored()).switch, undefined);
});

void test("a Muse sweep waits on ambiguous foreground processes and can confirm a later reading", async context => {
  const tuple = { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(1) };
  const muse = record(1, { agentKind: "muse", lastBoundTerminalId: "new-1", tuple });
  const procRoot = await mkdtemp(join(tmpdir(), "cairn-muse-proc-"));
  context.after(async () => await rm(procRoot, { recursive: true, force: true }));
  const options = { platform: "linux" as const, procRoot,
    muse: { held: () => Promise.resolve(true), backProcess: () => Promise.resolve({ sessionId: tuple.value, pid: 21 }) } };
  const made = await switchRig(context, goneSwitch({ state: "starting" }), options, [muse]);
  const first = { pid: 21, argv: ["muse-bin-1.5.5-R11585.1"] };
  made.state.processes.set("w1:p1", { foreground_processes: [first, { ...first, pid: 22 }] });
  made.state.museMode = () => Promise.resolve("bypass");
  const row = { ...agent(1), agent: "muse", agent_session: tuple };
  await made.list([shellPane()], [row]);
  assert.equal((await made.standing())[0], "starting");
  assert.ok(made.state.lines.some(line => line.includes("foreground Muse")));
  made.state.processes.set("w1:p1", { foreground_processes: [first] });
  await made.list([shellPane()], [row]);
  assert.equal((await made.stored()).switch, undefined);
});

void test("a Muse switch cannot complete after its proven foreground process is replaced", async context => {
  const tuple = { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(1) };
  const muse = record(1, { agentKind: "muse", lastBoundTerminalId: "new-1", tuple });
  const made = await switchRig(context, goneSwitch({ state: "starting" }), {
    muse: { held: () => Promise.resolve(true), backProcess: () => Promise.resolve({ sessionId: tuple.value, pid: 21 }) },
  }, [muse]);
  const front = (pid: number) => ({ foreground_processes: [{ pid, argv: ["muse-bin-1.5.5-R11585.1"] }] });
  made.state.processes.set("w1:p1", front(22));
  made.state.museMode = () => Promise.resolve("bypass");
  const row = { ...agent(1), agent: "muse", agent_session: tuple };
  await made.list([shellPane()], [row]);
  assert.equal((await made.standing())[0], "starting");
  made.state.processes.set("w1:p1", front(21));
  made.state.museMode = () => {
    made.state.processes.set("w1:p1", front(22));
    return Promise.resolve("bypass");
  };
  await made.list([shellPane()], [row]);
  assert.equal((await made.standing())[0], "starting");
  made.state.processes.set("w1:p1", front(21));
  made.state.museMode = () => Promise.resolve("bypass");
  await made.list([shellPane()], [row]);
  assert.deepEqual((await made.stored()).launchProcess, { pid: 21, startedAtMs: 500 });
});

void test("a rapid Muse resume can commit before the second list confirms the old process exited", async context => {
  const tuple = { agent: "muse", source: "herdr:muse", kind: "id", value: sessionOf(1) };
  const muse = record(1, { agentKind: "muse", lastBoundTerminalId: "new-1", tuple });
  const made = await switchRig(context, goneSwitch({ state: "starting", goneAtMs: 850, endSentAtMs: 600 }), {
    muse: { held: () => Promise.resolve(true), backProcess: () => Promise.resolve({ sessionId: tuple.value, pid: 21 }) },
  }, [muse]);
  made.state.processes.set("w1:p1", { foreground_processes: [{ pid: 21, argv: ["muse-bin-1.5.5-R11585.1"] }] });
  const resumedAt = 650;
  made.state.museMode = sinceMs => Promise.resolve(resumedAt < sinceMs ? undefined : "bypass");
  await made.list([shellPane()], [{ ...agent(1), agent: "muse", agent_session: tuple }]);
  assert.equal((await made.stored()).switch, undefined);
});

function heldHarnessEnd(source: AgentIdentityRecord, process = { pid: 11, startedAtMs: 100 }) {
  return { id: "41d2919e-c45a-4c47-be18-7cc2271313bb", phase: "pending", markedAtMs: 1, children: null,
    target: { paneId: "w1:p1", terminalId: source.lastBoundTerminalId!, sessionId: source.tuple.value, process } } as const;
}

void test("ordinary restore skips a held occurrence and starts its later replacement", async context => {
  const source = record(1);
  const hold = heldHarnessEnd(source);
  const made = await rig(context, [{ ...source, harnessEnd: hold }, record(2)]);
  await made.list([pane(1), pane(2)]);
  assert.deepEqual(made.state.started.map(target => target.sessionId), [sessionOf(2)]);
  assert.equal(made.state.takes, 1);
  made.rewrite([{ cairnAgentId: source.cairnAgentId, attached: { cwd: FOLDER,
    harnessEndRead: { id: hold.id, process: { ...hold.target.process, startedAtMs: 200 } } } }]);
  await made.list([pane(1), pane(2)]);
  assert.deepEqual(made.state.started.map(target => target.sessionId), [sessionOf(2), sessionOf(1)]);
});

void test("restore rechecks a harness hold under the attempt write", async context => {
  const source = record(1);
  const held = heldHarnessEnd(source);
  let install: () => Promise<void> = () => assert.fail("store unavailable");
  const made = await rig(context, [source], { processInfo: async () => { await install(); return SHELL; } });
  install = async () => { await updateHarnessEnd(made.path, source.cairnAgentId, () => held); };
  await made.list([pane(1)]);
  assert.equal(await made.tried(1), undefined);
  assert.deepEqual(made.state.started, []);
});

void test("a hold arriving after the attempt write clears the unsent attempt", async context => {
  const source = record(1);
  const made: Awaited<ReturnType<typeof rig>> = await rig(context, [source], { read: async () => {
    const store = await readAgentIdentities(made.path);
    const current = store.kind === "ok" ? store.records[0] : undefined;
    if (current?.attached?.tried === undefined || current.harnessEnd !== undefined) return store;
    await updateHarnessEnd(made.path, source.cairnAgentId, () => heldHarnessEnd(source));
    return await readAgentIdentities(made.path);
  } });
  await made.list([pane(1)]);
  assert.equal(await made.tried(1), undefined);
  assert.deepEqual(made.state.started, []);
});

void test("an already stored permission switch cannot restart a held occurrence", async context => {
  const source = record(1, { lastBoundTerminalId: "new-1", switch: goneSwitch() });
  const made = await rig(context, [{ ...source, harnessEnd: heldHarnessEnd(source) }], { gate: undefined });
  await made.list([shellPane()]);
  assert.equal(made.state.started.length, 0);
  await updateHarnessEnd(made.path, source.cairnAgentId, () => null);
  await made.list([shellPane()]);
  assert.deepEqual(made.state.started.map(target => target.sessionId), [sessionOf(1)]);
});

void test("the binder keeps an unread occurrence held and records a proved replacement", async context => {
  const original = record(1);
  const hold = heldHarnessEnd(original);
  const source = { ...original, harnessEnd: hold };
  const made = await rig(context, [source]);
  const shown = { ...agent(1, "old-1"), cwd: FOLDER };
  const view = { panes: [pane(1, { terminalId: "old-1" })], run: undefined, counts: { since: new Map() }, nowMs: 2 };
  const stamped = (readAtMs: number) => stampFeedEvent({ event: "agent.list", agents: [shown] }, { kind: "ok", records: [source] },
    "default", () => ({ listedSession: source.tuple.value, readAtMs, process: { pid: 11, startedAtMs: 200 } }), view);
  assert.equal(stamped(1).attachments.length, 0);
  await rewriteIdentityHints(made.path, stamped(2).changes);
  const stored = await readAgentIdentities(made.path);
  assert.ok(stored.kind === "ok");
  assert.deepEqual(stored.records[0]?.attached?.harnessEndRead, { id: hold.id, process: { pid: 11, startedAtMs: 200 } });
});

void test("a retry of the old Gemini model finds either late process before typing", async (context) => {
  const tuple = { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) };
  const launch = { to: { model: "gemini-4-neon", effort: "high" },
    from: { model: "gemini-4-neon", effort: "low" }, next: "from" } as const;
  for (const [effort, reason] of [["high", "other-model"], ["low", undefined]] as const) {
    const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini", tuple });
    const made = await switchRig(context, goneSwitch({ state: "waiting", permissionMode: "default", launch }),
      { geminiBack: () => Promise.resolve(true), geminiHeld: () => Promise.resolve(true) }, [gemini]);
    made.state.processes.set("w1:p1", { shell_pid: 10, foreground_process_group_id: 20,
      foreground_processes: [{ pid: 20, argv: ["agy", "--conversation", sessionOf(1), "--model", `gemini-4-neon-${effort}`] }] });
    const listed = [{ ...agent(1, "new-1"), agent: "agy", agent_session: tuple }];
    if (reason === undefined) {
      const front = made.state.processes.get("w1:p1");
      made.state.afterGeminiRead = () => { made.state.processes.set("w1:p1", SHELL); };
      await made.list([shellPane()], listed);
      assert.equal((await made.stored()).switch?.id, "switch-1");
      made.state.afterGeminiRead = () => undefined;
      made.state.processes.set("w1:p1", front);
      made.state.afterGeminiRead = () => { made.state.birth += 1; };
      await made.list([shellPane()], listed);
      assert.equal((await made.stored()).switch?.id, "switch-1");
      made.state.afterGeminiRead = () => undefined;
    }
    await made.list([shellPane()], listed);
    assert.deepEqual(made.state.lines.filter(line => line.endsWith(" Gemini")), reason === undefined ? ["stage Gemini", "complete Gemini"] : []);
    const stored = await made.stored();
    assert.deepEqual([stored.switch?.reason, made.state.started], [reason, []]);
    if (reason === undefined) assert.equal(stored.launchSettings?.effort, "low");
    else assert.deepEqual((await answered(made))[0]?.switch, { id: "switch-1", permissionMode: "default",
      state: "closed", reason, launch });
  }
});

void test("a stopped Gemini switch retries with the saved old pair", async (context) => {
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) } });
  const launch = { to: { model: "gemini-new", effort: null }, from: { model: "gemini-old", effort: null }, next: "from" } as const;
  const made = await switchRig(context, goneSwitch({ launch, permissionMode: "default" }), {}, [gemini]);
  await made.list([shellPane()]);
  assert.deepEqual(made.state.started.map(({ launch: pair, returningModel }) => [pair, returningModel]), [[launch.from, true]]);
});

void test("Gemini confirmation leaves a newer choice for the next sweep", async (context) => {
  const tuple = { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) };
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini", tuple });
  const launch = { to: { model: "gemini-new", effort: null }, from: { model: "gemini-old", effort: null } } as const;
  const made = await switchRig(context, goneSwitch({ launch, permissionMode: "default" }),
    { geminiBack: () => Promise.resolve(true), geminiHeld: () => Promise.resolve(true) }, [gemini]);
  made.state.processes.set("w1:p1", { shell_pid: 10, foreground_process_group_id: 20,
    foreground_processes: [{ pid: 20, argv: ["agy", "--conversation", sessionOf(1), "--model", launch.to.model] }] });
  const listed = [{ ...agent(1, "new-1"), agent: "agy", agent_session: tuple }];
  made.state.beforeComplete = () => updateAgentSwitch(made.path, "switch-1",
    saved => ({ ...saved, launch: { ...launch, next: "from" } }));
  await made.list([shellPane()], listed);
  assert.deepEqual((await made.stored()).switch?.launch, { ...launch, next: "from" });
  await made.list([shellPane()], listed);
  assert.equal((await made.stored()).switch?.reason, "other-model");
  assert.deepEqual(made.state.started, []);
});

void test("a Gemini start with a proved substitute stays closed as other model", async (context) => {
  const tuple = { agent: "agy", source: "herdr:agy", kind: "id", value: sessionOf(1) };
  const gemini = record(1, { lastBoundTerminalId: "new-1", agentKind: "gemini", tuple });
  const launch = { to: { model: "gemini-new", effort: null }, from: { model: "gemini-old", effort: null }, next: "from" } as const;
  let appeared = false;
  const made = await switchRig(context, goneSwitch({ launch, permissionMode: "default" }),
    { geminiBack: () => Promise.resolve(appeared), geminiHeld: () => Promise.resolve(appeared) }, [gemini]);
  made.state.answer = () => {
    appeared = true;
    made.state.processes.set("w1:p1", { shell_pid: 10, foreground_process_group_id: 20,
      foreground_processes: [{ pid: 20, argv: ["agy", "--conversation", sessionOf(1), "--model", launch.from.model] }] });
    return Promise.reject(new LocalResumeRefusal("Gemini used a substitute", "gemini-model-mismatch", false));
  };
  await made.list([shellPane()]);
  await made.list([shellPane()], [{ ...agent(1, "new-1"), agent: "agy", agent_session: tuple }]);
  assert.deepEqual(await made.standing(), ["closed", "other-model", undefined]);
  assert.equal(made.state.started.length, 1);
});
