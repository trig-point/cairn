import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Duplex } from "node:stream";
import { HerdrDaemonClient } from "@cairn/herdr-client";

import {
  AGENT_SWITCH_REFUSALS, CONNECTOR_PROTOCOL_VERSION, HARNESS_END_REFUSALS, type HarnessEndPayload, parseConnectorFrame, parseSidecarFrame, serializeFrame, type AgentSwitchActionPayload, type FeedEventListener, type RawAgentSnapshot,
} from "@cairn/contract/fleet";

import {
  cancelAgentSwitch, completeAgentSwitch, readAgentIdentities, recordAgentIdentity, holdsHarnessRestart, resolveAgentIdentitiesPath, rewriteIdentityHints, saveAgentSwitch, updateAgentSwitch, updateHarnessEnd, type SavedSwitch,
} from "../src/agent-identities.ts";
import { ActionExecutor } from "../src/actions/executor.ts";
import { MuseSessions } from "../src/muse-sessions.ts";
import { withMuseSession, type MuseSessionState } from "../src/muse-session-stamp.ts";
import { createAgentIdentities, IdentityHintWriter } from "../src/agent-identity-runtime.ts";
import { ClaudeSessionStatusReader } from "../src/claude-session-status.ts";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { stampFeedEvent } from "../src/agent-identity-binder.ts";
import type { AgentIdentityRecord } from "../src/agent-identities.ts";
import { endHarnessAgent, modelRefusalWords, runAgentSwitch, settleAgentSwitches, SWITCH_STOP_DEADLINE_MS, type AgentSwitchDependencies } from "../src/agent-switch-action.ts";
import { LivePermissionModeReader } from "../src/live-permission-mode.ts";
import type { FleetConnectorOptions } from "../src/connector.ts";
import { connectorLists } from "./support/connector-lists.mts";
import { fakeSockets } from "./support/fake-socket.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { shutdownFixture } from "./support/shutdown-fixture.mts";
import { waitUntil } from "./support/settle.mts";

const switchSession = "c0d0a14e-6c83-4ecd-9135-10f472c5874d";
const save = { step: "save", switchId: "switch-1", paneId: "w1:p1", terminalId: "term-1", sessionId: "session-1",
  permissionMode: "bypass" } as const satisfies AgentSwitchActionPayload;
const agent = { terminal_id: "term-1", pane_id: "w1:p1", name: "worker", cwd: "/work",
  agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" } } as unknown as RawAgentSnapshot;

async function scratch(t: test.TestContext, over: Partial<AgentSwitchDependencies> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-action-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const path = resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"));
  const agents = [agent];
  const deps: AgentSwitchDependencies = {
    identities: {
      herdrSession: "default",
      read: async () => await readAgentIdentities(path),
      saveSwitch: async (candidate, checks) => await saveAgentSwitch(path, candidate, checks),
      cancelSwitch: async (switchId, assertWanted, unmark, keepClosed) => await cancelAgentSwitch(path, switchId, assertWanted, unmark, keepClosed),
      updateSwitch: async (switchId, change) => await updateAgentSwitch(path, switchId, change),
    },
    listAgents: () => Promise.resolve(agents),
    processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
      foreground_processes: [{ pid: 11, argv: ["claude"] }] }),
    readBirth: (pid) => Promise.resolve({ pid, startedAtMs: 100 }),
    nowMs: () => 1_000,
    newAgentId: () => "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d",
    allowBypass: true,
    readCodexMode: () => Promise.resolve(undefined),
    readMode: () => Promise.resolve("default"),
    geminiRoute: () => undefined,
    settingsBypass: () => Promise.resolve("none"),
    refuse: (code, words) => new Error(`${code}: ${words}`),
    ...over,
  };
  return { path, agents, deps };
}

void test("save records the checked process, the mode and the deadline, and shows none of them on the row", async (t) => {
  const { path, deps } = await scratch(t);
  assert.deepEqual(await runAgentSwitch(save, deps), { switch: { id: "switch-1", permissionMode: "bypass", state: "waiting" } });
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  const [record] = read.records;
  assert.deepEqual([record?.switch?.process, record?.switch?.deadlineAtMs, record?.launchSettings, record?.attached],
    [{ pid: 11, startedAtMs: 100 }, 1_000 + SWITCH_STOP_DEADLINE_MS, { permissionMode: "default" }, undefined]);
});

void test("the same switch ID is answered from the record after its agent is gone", async (t) => {
  const { agents, deps } = await scratch(t);
  const first = await runAgentSwitch(save, deps);
  agents.length = 0;
  assert.deepEqual(await runAgentSwitch(save, deps), first);
});

void test("save is refused, and nothing is written, for an agent that is gone, unread or not allowed the mode", async (t) => {
  for (const [over, words] of [
    [{ listAgents: () => Promise.resolve([]) }, /not-found: Agent gone/u],
    [{ readBirth: () => Promise.resolve(undefined) }, /Process unread/u],
    [{ allowBypass: false }, /Bypass not allowed here/u],
  ] as const) {
    const { path, deps } = await scratch(t, over);
    await assert.rejects(runAgentSwitch(save, deps), words);
    assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
  }
});

void test("end is refused as not built, and start or cancel of an unknown switch is not found", async (t) => {
  const { deps } = await scratch(t);
  await assert.rejects(runAgentSwitch({ step: "end", switchId: "switch-1" }, deps), /Not built yet/u);
  await assert.rejects(runAgentSwitch({ step: "start", switchId: "switch-1" }, deps), /not-found/u);
  await assert.rejects(runAgentSwitch({ step: "cancel", switchId: "switch-1" }, deps), /not-found/u);
});

const end = { step: "end", switchId: save.switchId } as const;
const cancelEnd = { step: "cancel", switchId: save.switchId } as const;

void test("end reads back its reservation before sending and a lost reply never sends again", async (context) => {
  const { path, deps } = await scratch(context);
  const effects: number[] = [];
  const ending: AgentSwitchDependencies = { ...deps, end: {
    preflight: () => Promise.resolve(),
    send: async (saved, dispatch) => {
      const stored = await readAgentIdentities(path);
      assert.equal(stored.kind === "ok" && stored.records[0]?.switch?.endSentAtMs, deps.nowMs());
      dispatch();
      effects.push(saved.process.pid);
      throw new Error("lost end reply");
    },
    writes: new Map(),
  } };
  await runAgentSwitch(save, deps);
  await assert.rejects(runAgentSwitch(end, ending), /Could not confirm the agent ended/u);
  const settle = { ...listsOf(), identities: deps.identities, processExists: () => false, nowMs: deps.nowMs, readBirth: deps.readBirth };
  await settleAgentSwitches(settle);
  await settleAgentSwitches({ ...settle, list: 2 });
  const reply = await runAgentSwitch(end, { ...ending, end: { ...ending.end!, writes: new Map() } });
  assert.equal(reply.switch.state, "starting");
  assert.deepEqual(effects, [11]);
  const stored = await readAgentIdentities(path);
  assert.equal(stored.kind === "ok" && stored.records[0]?.switch?.goneAtMs, deps.nowMs());
});

void test("a lost Windows end reply lets a fresh live read free Cancel after the deadline", async (context) => {
  for (const lost of [false, true]) {
    const { deps } = await scratch(context);
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<boolean>();
    let now = 1_000;
    let sends = 0;
    const ending: AgentSwitchDependencies = { ...deps, nowMs: () => now, end: {
      preflight: () => Promise.resolve(),
      send: (_saved, dispatch) => {
        dispatch(6_000);
        sends += 1;
        sent.resolve();
        return reply.promise;
      },
      writes: new Map(),
    } };
    await runAgentSwitch(save, ending);
    const request = runAgentSwitch(end, ending);
    const failed = assert.rejects(request, /Could not confirm the agent ended/u);
    await Promise.race([sent.promise, request]);
    if (lost) {
      reply.reject(new Error("lost reply"));
      await failed;
    }
    const settle = { ...listsOf(), identities: deps.identities, endWrites: ending.end!.writes,
      processExists: () => true, nowMs: ending.nowMs, readBirth: deps.readBirth };
    try {
      now = 5_999;
      await settleAgentSwitches(settle);
      await assert.rejects(runAgentSwitch(cancelEnd, ending), /still running/u);
      now = 6_000;
      await settleAgentSwitches({ ...settle, list: 2 });
      assert.equal((await runAgentSwitch(end, ending)).switch.state, "waiting");
      assert.equal((await runAgentSwitch(cancelEnd, ending)).switch.reason, "cancelled");
      assert.equal(sends, 1);
    } finally {
      if (!lost) reply.reject(new Error("lost reply"));
      await failed;
    }
  }
});

void test("a crash after writing the end reservation frees Cancel only after a fresh proof of life", async (context) => {
  const { deps } = await scratch(context);
  await runAgentSwitch(save, deps);
  await deps.identities.updateSwitch!(save.switchId, (saved) => ({ ...saved, endSentAtMs: 1_000 }));
  await assert.rejects(runAgentSwitch(cancelEnd, deps), /still running/u);
  const settle = { ...listsOf(), identities: deps.identities, processExists: () => true, nowMs: () => 2_000, readBirth: deps.readBirth };
  await settleAgentSwitches({ ...settle, readBirth: () => Promise.resolve(undefined) });
  await assert.rejects(runAgentSwitch(cancelEnd, deps), /still running/u);
  await settleAgentSwitches({ ...settle, list: 2, lastReads: new Map() });
  assert.equal((await runAgentSwitch(cancelEnd, deps)).switch.reason, "cancelled");
});

void test("a second end and Cancel cannot overtake an end whose reservation is being checked", async (context) => {
  const { path, deps } = await scratch(context);
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const effects: number[] = [];
  const ending: AgentSwitchDependencies = { ...deps, end: {
    preflight: () => Promise.resolve(),
    send: async (saved, dispatch) => {
      reading.resolve();
      await release.promise;
      dispatch();
      effects.push(saved.process.pid);
      return true;
    },
    writes: new Map(),
  } };
  await runAgentSwitch(save, deps);
  const first = runAgentSwitch(end, ending);
  await Promise.race([reading.promise, first]);
  try {
    assert.equal((await runAgentSwitch(end, ending)).switch.state, "waiting");
    await assert.rejects(runAgentSwitch(cancelEnd, ending), /still running/u);
    const before = await readAgentIdentities(path);
    assert.equal(before.kind === "ok" && before.records[0]?.switch?.endSentAtMs, deps.nowMs());
    assert.deepEqual(effects, []);
  } finally {
    release.resolve();
    await first;
  }
  assert.deepEqual(effects, [11]);
});

void test("an end that cannot verify its reservation sends nothing", async (context) => {
  const { path, deps } = await scratch(context);
  const before = await runAgentSwitch(save, deps);
  const ending: AgentSwitchDependencies = { ...deps, identities: { ...deps.identities, updateSwitch: async (id, change) => {
    const stored = await readAgentIdentities(path);
    assert.ok(stored.kind === "ok");
    const saved = stored.records.find((record) => record.switch?.id === id)?.switch;
    assert.ok(saved);
    change(saved);
  } },
    end: {
      preflight: () => Promise.resolve(),
      send: () => Promise.reject(new Error("The unrecorded end reached the signal")),
      writes: new Map(),
    } };
  await assert.rejects(runAgentSwitch(end, ending), /Conversation changed/u);
  assert.deepEqual(await runAgentSwitch(save, deps), before);
  const read = await readAgentIdentities(path);
  assert.equal(read.kind === "ok" && read.records[0]?.switch?.endSentAtMs, undefined);
});

/** What one settling is told about the lists, for a first list with none received since. */
function listsOf() {
  return { lastReads: new Map<string, number>(), seenDead: new Map<string, number>(), list: 1, newestList: () => 1, onError: () => undefined };
}

void test("only a process proved alive past the deadline ends the switch, and one proved gone never does", async (t) => {
  const late = 1_000 + SWITCH_STOP_DEADLINE_MS;
  for (const [exists, startedAtMs, nowMs, expected] of [
    [true, 100, late - 1, ["waiting", undefined, undefined]],
    [true, 100, late, ["closed", "not-stopped", undefined]],
    [true, undefined, late, ["waiting", undefined, undefined]],
    [false, 100, late, ["waiting", undefined, late]],
    [true, 200, 5_000, ["waiting", undefined, 5_000]],
  ] as const) {
    const { path, deps } = await scratch(t);
    await runAgentSwitch(save, deps);
    const settle = { ...listsOf(), identities: deps.identities, processExists: () => exists, nowMs: () => nowMs,
      readBirth: (pid: number) => Promise.resolve(startedAtMs === undefined ? undefined : { pid, startedAtMs }) };
    // Two lists: a process found dead is called gone only after the second.
    await settleAgentSwitches(settle);
    await settleAgentSwitches({ ...settle, list: 2 });
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    const saved = read.records[0]?.switch;
    assert.deepEqual([saved?.state, saved?.reason, saved?.goneAtMs], expected);
    if (saved?.goneAtMs === undefined) continue;
    await settleAgentSwitches({ ...settle, list: 3, processExists: () => true, nowMs: () => late * 2, readBirth: (pid) => Promise.resolve({ pid, startedAtMs: 100 }) });
    const again = await readAgentIdentities(path);
    assert.ok(again.kind === "ok");
    assert.equal(again.records[0]?.switch?.state, "waiting");
  }
});

void test("save keeps the worktree folder in the switch and leaves the mark as it was", async (t) => {
  const { path, agents, deps } = await scratch(t);
  agents[0] = { ...agent, foreground_cwd: "/work/tree" };
  await recordAgentIdentity(path, { cairnAgentId: "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d", herdrSession: "default", agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" }, attached: { cwd: "/old", working: true, tried: "term-0" } }, []);
  await runAgentSwitch(save, deps);
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.deepEqual([read.records[0]?.switch?.home, read.records[0]?.attached],
    [{ paneId: "w1:p1", terminalId: "term-1", cwd: "/work", agentFolder: "/work/tree" }, { cwd: "/old", working: true, tried: "term-0" }]);
});

void test("lists within a minute read the checked process's start time once, and once more at the deadline", async (t) => {
  const { deps } = await scratch(t);
  await runAgentSwitch(save, deps);
  let nowMs = 2_000;
  let reads = 0;
  const settle = { ...listsOf(), identities: deps.identities, processExists: () => true, nowMs: () => nowMs,
    readBirth: (pid: number) => { reads += 1; return Promise.resolve({ pid, startedAtMs: 100 }); } };
  for (let list = 0; list < 20; list += 1, nowMs += 2_000) await settleAgentSwitches(settle);
  assert.equal(reads, 1);
  nowMs = 1_000 + SWITCH_STOP_DEADLINE_MS - 1;
  await settleAgentSwitches(settle);
  nowMs += 1;
  await settleAgentSwitches(settle);
  assert.equal(reads, 3);
});

/** A connector that reads one agent, with the process read held where `held` is set. */
async function wired(t: test.TestContext, over?: {
  agentSession?: string; paneSession?: string; paneAgent?: "codex"; screen?: string;
  infoPid?: number; refusedTrust?: boolean; argv?: readonly string[]; githubWithoutRepository?: string;
  harness?: {
    status: "idle" | "working"; close(): "ok" | "lost" | "confirmation_required" | "pane_not_found"; pid: number; birth(): number | undefined; listed(): boolean; listRows?: () => readonly RawAgentSnapshot[];
    terminal?: string; foregroundPid?: number; kind?: "muse"; windowsRows?: NonNullable<ConstructorParameters<typeof AgentProcessReader>[0]["readWindowsMuseTable"]>;
    beforeUpdate?: (path: string) => Promise<void>; afterReserve?: () => Promise<void>;
    failReserve?: boolean; closeFailed?: () => void; inspected?: (method: string) => void; timer?: FleetConnectorOptions["actionTimer"];
  };
}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-wired-"));
  const path = join(directory, "agent-identities.json");
  const state = { now: 0, held: undefined as Promise<void> | undefined, reads: 0 };
  const diagnostics: string[] = [];
  const harness = over?.harness;
  const kind = harness?.kind ?? "claude";
  const pid = harness?.pid ?? over?.infoPid ?? 11;
  const info = { shell_pid: 10, foreground_process_group_id: harness?.foregroundPid ?? pid,
    foreground_processes: harness?.windowsRows === undefined
      ? [{ pid, argv: over?.argv ?? [kind === "muse" ? "muse-bin-fixture" : "claude"] }]
      : [{ pid: 10, argv: ["pwsh.exe"] }] };
  const reader = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve(info),
    ...(harness?.windowsRows === undefined ? {} : { readWindowsMuseTable: harness.windowsRows }),
    readStartedAtMs: async () => { state.reads += 1; await state.held; return harness === undefined ? 100 : harness.birth(); },
  });
  const identities = createAgentIdentities({ path, herdrSession: "default", timer: new ManualTimer(), processReader: reader,
    onDiagnostic: (message) => { diagnostics.push(message); }, startCodexThreadServer: () => assert.fail("no Codex"), startMuseSessionServer: () => assert.fail("no Muse") });
  const listed = { ...agent, cwd: directory, workspace_id: "w1", agent: kind, agent_status: harness?.status ?? "idle",
    agent_session: { ...agent.agent_session, agent: kind, source: `herdr:${kind}`, value: over?.agentSession ?? save.sessionId } };
  const sockets = fakeSockets();
  let feed: FeedEventListener | undefined;
  const respond = (method: string) => {
    harness?.inspected?.(method);
    if (method === "agent.list") return Promise.resolve({ type: "agent_list", agents: harness?.listRows?.() ?? (harness?.listed() === false ? [] : [listed]) });
    if (method === "agent.get") return Promise.resolve({ type: "agent_info", agent: {
      ...listed, agent: over?.paneAgent ?? listed.agent, terminal_id: harness?.terminal ?? listed.terminal_id,
      agent_session: { ...listed.agent_session, value: over?.paneSession ?? listed.agent_session.value },
    } });
    if (method === "pane.get") return Promise.resolve({ pane: { pane_id: save.paneId, terminal_id: save.terminalId, cwd: directory } });
    if (method === "pane.read") return Promise.resolve({ read: { text: over?.screen ?? "──────────────\n❯\n──────────────" } });
    assert.equal(method, "pane.process_info");
    return Promise.resolve({ type: "pane_process_info", process_info: info });
  };
  const connector = shutdownFixture({
    socketFactory: sockets.factory, reconnectDelayTimer: new ManualTimer(), actionClock: () => state.now, allowBypass: true,
    onDiagnostic: (message: string) => { diagnostics.push(message); },
    feedSource: { nodeId: "gateway", subscribe: (listener) => { feed = listener; return () => { feed = undefined; }; } },
    ...(kind === "muse" ? { museSessions: new MuseSessions(() => true, directory) } : {}),
    ...(harness?.timer === undefined ? {} : { actionTimer: harness.timer }),
    agentIdentities: { ...identities, port: { ...identities.port, updateHarnessEnd: async (id, change) => {
      await harness?.beforeUpdate?.(path);
      let pending = false;
      const updated = await updateHarnessEnd(path, id, record => {
        const next = change(record);
        pending = next?.phase === "pending";
        if (harness?.failReserve && pending) throw new Error("fixture reservation failed");
        return next;
      });
      if (pending) await harness?.afterReserve?.();
      return updated;
    } }, hintWriter: new IdentityHintWriter(async (updates) => await rewriteIdentityHints(path, updates), () => undefined) },
    ...(over === undefined || over.harness !== undefined ? {} : {
      processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 4096,
        read: () => Promise.resolve({ kind: "ok", durationMs: 1, rows: [
          { kind: "valid", pid: info.shell_pid, parentPid: 1, startedAtMs: 10, basename: "pwsh", state: undefined },
          { kind: "valid", pid: 12, parentPid: info.shell_pid, startedAtMs: 50, basename: "wrapper", state: undefined },
          { kind: "valid", pid: over.infoPid ?? info.foreground_process_group_id, parentPid: 12, startedAtMs: 100, basename: "claude", state: undefined },
        ] }) },
      sessionLister: { find: () => Promise.resolve(true), list: () => Promise.reject(new Error("Unexpected conversation list")) },
      seedTrust: () => Promise.resolve(over.refusedTrust === true ? "failed" as const : "already-trusted" as const),
      claudeSessionStatus: new ClaudeSessionStatusReader({ source: {
        listFileNames: () => Promise.resolve(["11.json"]),
        readFile: () => Promise.resolve(JSON.stringify({ pid: 11, sessionId: switchSession, procStart: "116444736001000000",
          statusUpdatedAt: 100, status: "idle" })),
        readProcessStartTimes: () => Promise.resolve(new Map([[11, 100]])),
        isAlive: () => true,
      } }),
      ownSignIn: () => true,
      readGithubWithoutRepository: () => Promise.resolve(over.githubWithoutRepository),
      agentCliPresence: () => ({ claude: "present" as const }),
    }),
    daemonClient: over?.harness === undefined ? { request: (_node, method) => respond(method) }
      : harnessTestClient(harnessTestDaemon(() => over.harness!.close(), respond, () => state.now), harness?.closeFailed),
  });
  t.after(async () => { await connector.stop(); await rm(directory, { recursive: true, force: true }); });
  connector.start();
  sockets.latest().open();
  sockets.latest().receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 }));
  const hello = sockets.latest().sent.map(frame => parseConnectorFrame(frame)).find(frame => frame.type === "connector.hello");
  assert.equal(hello?.capabilities?.includes("agent.harness.end"), true);
  connector.daemonGenerationChanged(1);
  if (over?.harness !== undefined) sockets.latest().receive(serializeFrame({ type: "connector.fence", nodeId: "gateway", fence: 1 }));
  // A fresh list always has its panes: without them nothing about a switch is decided.
  connector.panesListed([{ paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }]);
  let asked = 0;
  const ask = async (payload: AgentSwitchActionPayload | HarnessEndPayload, whileHeld?: () => void) => {
    const requestId = `switch-request-${asked += 1}`;
    const action = "cairnAgentId" in payload ? { action: "agent.harness.end", payload } as const
      : { action: "agent.switch", payload } as const;
    sockets.latest().receive(serializeFrame({ type: "connector.action.request", requestId, nodeId: "gateway", ...action,
      budgetMs: 1_000, fence: over?.harness === undefined ? 0 : 1, daemonGeneration: 1 }));
    whileHeld?.();
    const reply = () => sockets.latest().sent.map((frame) => parseConnectorFrame(frame))
      .find((frame) => frame.type === "connector.action.reply" && frame.requestId === requestId);
    assert.equal(await waitUntil(() => reply() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true);
    return reply() as Extract<ReturnType<typeof parseConnectorFrame>, { type: "connector.action.reply" }>;
  };
  const stored = async () => {
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    return read.records[0]?.switch;
  };
  return { path, state, diagnostics, ask, stored, reader, list: (agents: readonly RawAgentSnapshot[] = []) => feed?.({ event: "agent.list", agents }) };
}

function harnessTestClient(daemon: HerdrDaemonClient, closeFailed?: () => void) {
  return { request: async (...args: Parameters<HerdrDaemonClient["request"]>) => {
    try { return await daemon.request(...args); }
    catch (error: unknown) {
      if (args[1] === "pane.close") closeFailed?.();
      throw error;
    }
  } };
}

function harnessTestDaemon(close: () => "ok" | "lost" | "confirmation_required" | "pane_not_found", respond: (method: string) => Promise<object>,
  clock: () => number): HerdrDaemonClient {
  const daemon = new HerdrDaemonClient({
    nodeId: "gateway", stateFeedUrl: "unix:///harness-switch-fixture", callDeadlineMs: 1_000, maxReplyFrameBytes: 65_536, clock,
    socketFactory: () => {
      const socket = new Duplex({
        read() {},
        write(frame: Buffer, _encoding, done) {
          const { id, method, params } = JSON.parse(frame.toString()) as { id: string; method: string; params: unknown };
          if (method === "pane.close") assert.deepEqual(params, { pane_id: save.paneId });
          const result = method === "pane.close" ? close() : undefined;
          if (result === "confirmation_required" || result === "pane_not_found") {
            const message = result === "pane_not_found" ? "pane not found" : "closing this pane would close a worktree group";
            socket.push(JSON.stringify({ id, error: { code: result, message } }) + "\n");
            done();
            return;
          }
          if (result === "lost") {
            socket.destroy();
            done();
            return;
          }
          const reply = method === "ping" ? Promise.resolve({ type: "pong", protocol: 22 })
            : method === "pane.close" ? Promise.resolve({ type: "ok" }) : respond(method);
          void reply.then(result => { socket.push(JSON.stringify({ id, result }) + "\n"); done(); }, done);
        },
      });
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    },
  });
  daemon.setFeedGeneration(1);
  return daemon;
}

void test("save and cancel go through the connector, and a refusal's words cross the wire", async (t) => {
  t.mock.method(process, "kill", () => true);
  const made = await wired(t);
  const named = { ...save, paidKey: "secret-key-name", expectedRoute: { label: "Gemini gateway", revision: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" } };
  const saved = await made.ask(named);
  const refused = await made.ask({ ...named, switchId: "switch-2" });
  const cancelled = await made.ask({ step: "cancel", switchId: "switch-1" });
  assert.deepEqual([saved.outcome, cancelled.outcome, (await made.stored())?.state], ["ok", "ok", "closed"]);
  assert.deepEqual(refused.outcome === "refused" && refused.reason, { code: "busy", cause: "A switch is already open" });
  assert.doesNotMatch(JSON.stringify([saved, refused, cancelled]), /secret|e{64}/u);
});

void test("end refuses a changed pane conversation, a draft or unconfirmed trust without leaving a mark", async (context) => {
  const signal = context.mock.method(process, "kill", () => true);
  for (const [reading, cause] of [
    [{ paneSession: "another-conversation" }, "Conversation changed"],
    [{ paneAgent: "codex" }, "Conversation changed"],
    [{ screen: "──────────────\n❯ A draft\n──────────────" }, "Input box is not empty"],
    [{ refusedTrust: true }, "Claude workspace trust unconfirmed"],
  ] as const) {
    const made = await wired(context, { agentSession: switchSession, ...reading });
    assert.equal((await made.ask({ ...save, sessionId: switchSession })).outcome, "ok");
    const before = await made.stored();
    const reply = await made.ask(end);
    assert.deepEqual(reply.outcome === "refused" && reply.reason, { code: "launch-precondition-failed", cause });
    assert.deepEqual(await made.stored(), before);
    // Three comparisons share one answer, so the log says which one it was.
    const named = made.diagnostics.filter((line) => line.startsWith("switch switch-1: conversation changed"));
    assert.equal(named.length, cause === "Conversation changed" ? 1 : 0);
    assert.doesNotMatch(named.join(), /[0-9a-z-]{13,}/u);
  }
  assert.deepEqual(signal.mock.calls, []);
});

void test("end refuses before the session ends when Cairn's GitHub commands cannot serve its restart", async (context) => {
  const signal = context.mock.method(process, "kill", () => true);
  const made = await wired(context, { agentSession: switchSession, githubWithoutRepository: "cairn" });
  assert.equal((await made.ask({ ...save, sessionId: switchSession })).outcome, "ok");
  const before = await made.stored();
  const reply = await made.ask(end);
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: "GitHub lanes are not set up on this machine." });
  assert.deepEqual(await made.stored(), before);
  assert.deepEqual(signal.mock.calls, []);
});

void test("end explains an unverified Claude launch on a conversation without a paid key", async (context) => {
  const made = await wired(context, { agentSession: switchSession, argv: ["node", "claude-wrapper.js"] });
  assert.equal((await made.ask({ ...save, sessionId: switchSession })).outcome, "ok");
  const reply = await made.ask(end);
  assert.deepEqual(reply.outcome === "refused" && reply.reason, {
    code: "launch-precondition-failed", cause: "Could not recognize Claude in this pane",
  });
  assert.equal((await made.stored())?.endSentAtMs, undefined);
});

void test("a save whose caller was already told it failed writes nothing", async (t) => {
  const made = await wired(t);
  const release = Promise.withResolvers<void>();
  made.state.held = release.promise;
  const reply = await made.ask(save, () => {
    void waitUntil(() => made.state.reads > 0, CONNECTOR_TEST_HANG_CEILING_MS).then(() => { made.state.now = 5_000; release.resolve(); });
  });
  assert.notEqual(reply.outcome, "ok");
  assert.equal(await made.stored(), undefined);
});

void test("a list settles the saved switches", async (t) => {
  const made = await wired(t);
  await saveAgentSwitch(made.path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default", agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" },
    switch: { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-1", process: { pid: 2 ** 30, startedAtMs: 100 },
      home: { paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }, deadlineAtMs: 900_000 } });
  // The second list after the death is the one that may call it gone.
  assert.equal(await waitUntil(() => { made.list(); return readFileSync(made.path, "utf8").includes("goneAtMs"); }, CONNECTOR_TEST_HANG_CEILING_MS), true);
});

void test("what a list alone decides about an open switch reaches the store through the connector", async (t) => {
  const tuple = (value: string) => ({ agent: "claude", source: "herdr:claude", kind: "id", value });
  const listed = (session: string, over: Partial<RawAgentSnapshot> = {}) => ({ ...agent, workspace_id: "w1", agent: "claude",
    agent_status: "idle", agent_session: tuple(session), ...over }) as RawAgentSnapshot;
  const codex = listed("x", { agent: "codex", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "other" } });
  const here = { paneId: "w1:p1", terminalId: "term-1", cwd: "/work" };
  const wish = { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-1", process: { pid: process.pid, startedAtMs: 100 },
    home: here, deadlineAtMs: Number.MAX_SAFE_INTEGER } as const;
  const got: unknown[] = [];
  for (const [name, list] of [["another agent", codex], ["clear", listed("session-2")], ["resume of another record", listed("session-3")],
    ["moved", listed("session-1", { pane_id: "w1:p7", foreground_cwd: "/work/tree" })], ["ended by hand", undefined]] as const) {
    const directory = await mkdtemp(join(tmpdir(), "cairn-switch-lists-"));
    t.after(async () => await rm(directory, { recursive: true, force: true }));
    const path = join(directory, "agent-identities.json");
    const base = { herdrSession: "default", agentKind: "claude", lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" };
    await saveAgentSwitch(path, { ...base, cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", tuple: tuple("session-1"),
      switch: name === "ended by hand" ? { ...wish, process: { pid: 2 ** 30, startedAtMs: 100 } } : wish });
    if (name === "resume of another record") {
      await recordAgentIdentity(path, { ...base, cairnAgentId: "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d", tuple: tuple("session-3") }, []);
    }
    const made = connectorLists(path);
    await made.list(list === undefined ? [] : [list], [{ paneId: list?.pane_id ?? "w1:p1", terminalId: "term-1", cwd: "/work" }]);
    // Settling follows the writes, so the gone mark lands a little after them.
    // A later list has to find the process still dead.
    if (name === "ended by hand") {
      await waitUntil(() => { made.feed([]); return readFileSync(path, "utf8").includes("goneAtMs"); }, CONNECTOR_TEST_HANG_CEILING_MS);
    }
    await made.connector.stop();
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    const saved = read.records.find((record) => record.switch !== undefined)?.switch;
    got.push([name, saved?.state, saved?.reason, saved?.home.paneId, saved?.home.agentFolder, saved?.goneAtMs !== undefined]);
  }
  assert.deepEqual(got, [
    ["another agent", "closed", "conversation-changed", "w1:p1", undefined, false],
    ["clear", "closed", "conversation-changed", "w1:p1", undefined, false],
    ["resume of another record", "closed", "conversation-changed", "w1:p1", undefined, false],
    ["moved", "waiting", undefined, "w1:p7", "/work/tree", false],
    ["ended by hand", "waiting", undefined, "w1:p1", undefined, true],
  ]);
});

void test("cancel of an agent that a restart ended is refused while its switch waits, and dismisses it once stopped", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-missing-"));
  const path = join(directory, "agent-identities.json");
  await writeFile(join(directory, "config.toml"), "");
  const tuple = { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" };
  await saveAgentSwitch(path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default", agentKind: "claude", tuple,
    lastBoundTerminalId: "old-1", lastBoundPaneId: "w1:p1",
    switch: { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-1", process: { pid: 11, startedAtMs: 100 },
      home: { paneId: "w1:p1", terminalId: "old-1", cwd: directory }, deadlineAtMs: 5, goneAtMs: 5 } });
  await rewriteIdentityHints(path, [{ cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", attached: { cwd: directory } }]);
  const made = connectorLists(path, {
    restartResume: { executable: join(directory, "herdr"), configPath: join(directory, "config.toml"), installConfigDirectory: directory },
    herdrUpgradeStateRoot: directory,
  });
  t.after(async () => { await made.connector.stop(); await rm(directory, { recursive: true, force: true }); });
  // A pane whose folder is unread keeps the switch waiting.
  await made.list([], [{ paneId: "w1:p1", terminalId: "new-1" }]);
  made.sockets.latest().receive(serializeFrame({ type: "connector.action.request", requestId: "cancel-missing", nodeId: "gateway",
    action: "agent.switch", budgetMs: 10_000, fence: 0, daemonGeneration: 1, payload: { step: "cancel", switchId: "switch-1" } }));
  const reply = () => made.sockets.latest().sent.map((frame) => parseConnectorFrame(frame))
    .find((frame) => frame.type === "connector.action.reply");
  assert.equal(await waitUntil(() => reply() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true);
  const outcomeOf = (frame: unknown) => (frame as { outcome?: string; reason?: { cause?: string } } | undefined);
  assert.deepEqual([outcomeOf(reply())?.outcome, outcomeOf(reply())?.reason?.cause], ["refused", "The switch is still running"]);
  const kept = await readAgentIdentities(path);
  assert.ok(kept.kind === "ok");
  // The mark and the switch are all that start the agent again.
  assert.deepEqual([kept.records[0]?.switch?.state, kept.records[0]?.attached !== undefined], ["waiting", true]);
  await updateAgentSwitch(path, "switch-1", (saved) => ({ ...saved, state: "stopped", reason: "start-unconfirmed" }));
  made.sockets.latest().receive(serializeFrame({ type: "connector.action.request", requestId: "cancel-stopped", nodeId: "gateway",
    action: "agent.switch", budgetMs: 10_000, fence: 0, daemonGeneration: 1, payload: { step: "cancel", switchId: "switch-1" } }));
  const second = () => made.sockets.latest().sent.map((frame) => parseConnectorFrame(frame))
    .find((frame) => frame.type === "connector.action.reply" && (frame as { requestId: string }).requestId === "cancel-stopped");
  assert.equal(await waitUntil(() => second() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true);
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.deepEqual([read.records[0]?.switch?.reason, read.records[0]?.attached], ["cancelled", undefined]);
});

void test("the run's own cancel leaves a closed switch for its row to say why, and the row's Dismiss removes it", async (t) => {
  const { deps, path } = await scratch(t);
  await runAgentSwitch(save, deps);
  await updateAgentSwitch(path, save.switchId, (saved) => ({ ...saved, state: "closed", reason: "other-mode" }));
  const reason = async () => {
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    return read.records[0]?.switch?.reason;
  };
  await runAgentSwitch({ step: "cancel", switchId: save.switchId, onlyOpen: true }, deps);
  assert.equal(await reason(), "other-mode");
  await runAgentSwitch({ step: "cancel", switchId: save.switchId }, deps);
  assert.equal(await reason(), undefined);
});

void test("no caller takes a switch away once its process is dead, also before that is written", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-dead-"));
  const path = join(directory, "agent-identities.json");
  await writeFile(join(directory, "config.toml"), "");
  const tuple = { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" };
  await saveAgentSwitch(path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default", agentKind: "claude", tuple,
    lastBoundTerminalId: "old-1", lastBoundPaneId: "w1:p1",
    switch: { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-1", process: { pid: 2 ** 30, startedAtMs: 100 },
      home: { paneId: "w1:p1", terminalId: "old-1", cwd: directory }, deadlineAtMs: Number.MAX_SAFE_INTEGER } });
  const made = connectorLists(path, {
    restartResume: { executable: join(directory, "herdr"), configPath: join(directory, "config.toml"), installConfigDirectory: directory },
    herdrUpgradeStateRoot: directory,
  });
  t.after(async () => { await made.connector.stop(); await rm(directory, { recursive: true, force: true }); });
  await made.list([], [{ paneId: "w1:p1", terminalId: "new-1" }]);
  // The row and the host's run ask by the same step; `cairn lane not-back dismiss` asks for the list's dismissal.
  for (const [name, action, payload] of [
    ["the row", "agent.switch", { step: "cancel", switchId: "switch-1" }],
    ["the host's run", "agent.switch", { step: "cancel", switchId: "switch-1", onlyOpen: true }],
    ["not-back dismiss", "agent.restarts", { dismiss: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d" }],
  ] as const) {
    made.sockets.latest().receive(serializeFrame({ type: "connector.action.request", requestId: name, nodeId: "gateway",
      action, budgetMs: 10_000, fence: 0, daemonGeneration: 1, payload } as Parameters<typeof serializeFrame>[0]));
    const reply = () => made.sockets.latest().sent.map((frame) => parseConnectorFrame(frame))
      .find((frame) => frame.type === "connector.action.reply" && (frame as { requestId: string }).requestId === name);
    assert.equal(await waitUntil(() => reply() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true, name);
    assert.match(JSON.stringify(reply()), /The switch is still running/u, name);
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    assert.equal(read.records[0]?.switch?.state, "waiting", name);
  }
});

const SAVED = { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-2", process: { pid: process.pid, startedAtMs: 100 },
  home: { paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }, deadlineAtMs: Number.MAX_SAFE_INTEGER } as const;
const HOME = [{ paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }];
const conversation = (value: string) => ({ agent: "claude", source: "herdr:claude", kind: "id", value });
const listedOn = (session: string) => ({ ...agent, workspace_id: "w1", agent: "claude", agent_status: "idle",
  agent_session: conversation(session) }) as RawAgentSnapshot;

async function switchedStore(t: test.TestContext, switches: readonly SavedSwitch[]) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-age-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const path = join(directory, "agent-identities.json");
  for (const [at, saved] of switches.entries()) {
    await saveAgentSwitch(path, { cairnAgentId: `7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4${at}`, herdrSession: "default", agentKind: "claude",
      tuple: conversation(saved.sessionId), lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1", switch: saved });
  }
  const stored = async () => {
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    return read.records.map((record) => record.switch);
  };
  return { path, stored };
}

void test("a republished list from before the switch decides nothing about it", async (t) => {
  const { path, stored } = await switchedStore(t, [SAVED]);
  const made = connectorLists(path);
  t.after(async () => await made.connector.stop());
  // What a republish does: the last list is stamped again, with no panes.
  made.connector["decorateFeedEvent"]({ event: "agent.list", agents: [listedOn("session-1")] });
  await made.list([listedOn("session-2")], HOME);
  assert.deepEqual((await stored()).map((saved) => [saved?.state, saved?.reason]), [["waiting", undefined]]);
  // Only the fresh list is counted for settling.
  assert.equal(made.connector["freshLists"], 1);
});

void test("a list judged before a switch was saved changes nothing about it", async (t) => {
  const { path, stored } = await switchedStore(t, [{ ...SAVED, id: "switch-2" }]);
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  // What the list was judged on: another switch, or none.
  for (const earlier of [{ ...SAVED }, undefined]) {
    const records = read.records.map((record) => ({ ...record, switch: earlier }) as AgentIdentityRecord);
    const { decide } = stampFeedEvent({ event: "agent.list", agents: [listedOn("session-1")] }, { kind: "ok", records }, "default",
      () => undefined, { panes: HOME, run: undefined, counts: { since: new Map() }, nowMs: 0 });
    await rewriteIdentityHints(path, [decide!]);
  }
  assert.deepEqual((await stored()).map((saved) => [saved?.id, saved?.state]), [["switch-2", "waiting"]]);
});

void test("a process that died after a list is called gone only once a later list is written", async (t) => {
  const { path, stored } = await switchedStore(t, [{ ...SAVED, sessionId: "session-1" }]);
  const made = connectorLists(path);
  t.after(async () => await made.connector.stop());
  // The list still shows Claude, and by the time the process is read another one holds its number.
  made.state.startedAtMs = 999;
  await made.list([listedOn("session-1")], HOME);
  // The settling after this list has read the process and is done with it.
  const settled = () => made.state.reads.length > 0 && !made.connector["actionExecutor"]!["settlingSwitches"];
  assert.equal(await waitUntil(settled, CONNECTOR_TEST_HANG_CEILING_MS), true);
  await made.list([{ ...listedOn("x"), agent: "codex", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "other" } }], HOME);
  assert.deepEqual((await stored()).map((saved) => [saved?.state, saved?.reason, saved?.goneAtMs]), [["closed", "conversation-changed", undefined]]);
});

void test("a failed write settles nothing, and one switch that cannot be read does not stop the next", async (t) => {
  for (const failure of ["failWrites", "unreadable"] as const) {
    const one = await switchedStore(t, [{ ...SAVED, sessionId: "session-1" }]);
    const made = connectorLists(one.path);
    t.after(async () => await made.connector.stop());
    made.state[failure] = true;
    made.state.now = 1;
    await made.list([{ ...listedOn("session-1"), pane_id: "w1:p7" }], [{ paneId: "w1:p7", terminalId: "term-1", cwd: "/work" }]);
    made.state[failure] = false;
    made.state.now = 2;
    await made.list([listedOn("session-1")], HOME);
    assert.equal(await waitUntil(() => made.state.reads.length > 0, CONNECTOR_TEST_HANG_CEILING_MS), true);
    assert.deepEqual(made.state.reads, [2], failure);
  }

  const two = await switchedStore(t, [{ ...SAVED, sessionId: "session-1", deadlineAtMs: 1 },
    // Test contract corrected because: CAI-7280 two open switches can no longer hold one pane.
    { ...SAVED, id: "switch-2", sessionId: "session-3", process: { pid: 12, startedAtMs: 100 }, deadlineAtMs: 1,
      home: { ...SAVED.home, paneId: "w1:p2", terminalId: "term-2" } }]);
  const errors: unknown[] = [];
  await settleAgentSwitches({ identities: { herdrSession: "default", read: async () => await readAgentIdentities(two.path),
    updateSwitch: async (id, change) => await updateAgentSwitch(two.path, id, change) }, ...listsOf(), processExists: () => true, nowMs: () => 5, onError: (message) => errors.push(message),
    readBirth: (pid) => pid === 12 ? Promise.resolve({ pid, startedAtMs: 100 }) : Promise.reject(new Error("unreadable")) });
  assert.deepEqual([(await two.stored()).map((saved) => saved?.state), errors.length], [["waiting", "closed"], 1]);
});

void test("a hand-started agent is saved in the mode its session runs in, never the one its arguments name", async (t) => {
  for (const [live, saved, detail] of [["bypass", "bypass", undefined], ["auto", "default", undefined],
    [undefined, undefined, "Previous mode unread"]] as const) {
    const { path, deps } = await scratch(t, { readMode: () => Promise.resolve(live), processInfo: () => Promise.resolve({ shell_pid: 10,
      foreground_process_group_id: 11, foreground_processes: [{ pid: 11, argv: ["claude", "--dangerously-skip-permissions"] }] }) });
    await runAgentSwitch(save, deps);
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    assert.deepEqual([read.records[0]?.launchSettings?.permissionMode, read.records[0]?.switch?.detail], [saved, detail]);
  }
});

void test("start puts only a stopped switch back to waiting", async (t) => {
  const { path, deps } = await scratch(t);
  await runAgentSwitch(save, deps);
  const step = { step: "start", switchId: "switch-1" } as const;
  assert.equal((await runAgentSwitch(step, deps)).switch.state, "waiting");
  await updateAgentSwitch(path, "switch-1", (saved) => ({ ...saved, state: "stopped", reason: "start-unconfirmed", written: true }));
  // Without the proof that its process is gone, Start invents none.
  assert.equal((await runAgentSwitch(step, deps)).switch.state, "stopped");
  await updateAgentSwitch(path, "switch-1", (saved) => ({ ...saved, goneAtMs: 5 }));
  assert.deepEqual(await runAgentSwitch(step, deps), { switch: { id: "switch-1", permissionMode: "bypass", state: "starting" } });
  await updateAgentSwitch(path, "switch-1", (saved) => ({ ...saved, state: "closed", reason: "cancelled" }));
  assert.equal((await runAgentSwitch(step, deps)).switch.state, "closed");
});

void test("a list through a connector that restarts nothing gives an open switch its row", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-row-"));
  const path = join(directory, "agent-identities.json");
  await saveAgentSwitch(path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default", agentKind: "claude",
    tuple: conversation("session-1"), lastName: "worker",
    switch: { ...SAVED, sessionId: "session-1", state: "stopped", reason: "start-unconfirmed" } });
  const made = connectorLists(path, { herdrUpgradeStateRoot: directory,
    daemonClient: { request: () => Promise.reject(new Error("no daemon")) } });
  t.after(async () => { await made.connector.stop(); await rm(directory, { recursive: true, force: true }); });
  await made.list([], HOME);
  let rows: unknown;
  assert.equal(await waitUntil(() => {
    void made.connector.agentRestarts().then((answer) => { rows = answer.state === "off" ? answer.entries ?? rows : rows; });
    return rows !== undefined;
  }, CONNECTOR_TEST_HANG_CEILING_MS), true);
  assert.deepEqual((rows as { reason: string; paneId: string }[]).map((row) => [row.reason, row.paneId]), [["switch open", "w1:p1"]]);
});

void test("a save through the connector takes a hand-started agent's mode from its session, not its arguments", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-mode-"));
  const path = join(directory, "agent-identities.json");
  const argv = ["claude", "--dangerously-skip-permissions"];
  const made = connectorLists(path, { allowBypass: true,
    livePermissionMode: new LivePermissionModeReader({ readClaude: () => Promise.resolve({ permissionMode: "auto" }), codex: undefined, onDiagnostic: () => undefined }),
    daemonClient: { request: (_node: string, method: string) => Promise.resolve(method === "agent.list"
      ? { type: "agent_list", agents: [{ ...listedOn("session-1"), pane_id: "w1:p1" }] }
      : { type: "pane_process_info", process_info: { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, argv }] } }) } as unknown as NonNullable<FleetConnectorOptions["daemonClient"]> });
  t.after(async () => { await made.connector.stop(); await rm(directory, { recursive: true, force: true }); });
  made.sockets.latest().receive(serializeFrame({ type: "connector.action.request", requestId: "save", nodeId: "gateway",
    action: "agent.switch", budgetMs: 10_000, fence: 0, daemonGeneration: 1, payload: save }));
  assert.equal(await waitUntil(() => made.sockets.latest().sent.some((frame) => frame.includes("connector.action.reply")),
    CONNECTOR_TEST_HANG_CEILING_MS), true);
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok", made.sockets.latest().sent.join("\n"));
  assert.deepEqual(read.records.map((record) => record.launchSettings?.permissionMode), ["default"],
    made.sockets.latest().sent.join("\n"));
});

void test("a second Start answers with the switch as the store holds it", async (context) => {
  const { path, deps } = await scratch(context);
  await runAgentSwitch(save, deps);
  await deps.identities.updateSwitch!(save.switchId, (saved) => ({ ...saved, state: "stopped", reason: "start-refused", goneAtMs: 1 }));
  const before = await readAgentIdentities(path);
  // The second tap read the store before the first one's write.
  const late = { ...deps, identities: { ...deps.identities, read: () => Promise.resolve(before) } };
  const start = { step: "start", switchId: save.switchId } as const;
  await runAgentSwitch(start, deps);
  assert.equal((await runAgentSwitch(start, late)).switch.state, "starting");
});

void test("the run's own cancel leaves a stopped switch, so the row keeps its Start", async (t) => {
  const { deps, path } = await scratch(t);
  await runAgentSwitch(save, deps);
  await updateAgentSwitch(path, save.switchId, (saved) => ({ ...saved, state: "stopped", reason: "start-refused" }));
  await runAgentSwitch({ step: "cancel", switchId: save.switchId, onlyOpen: true }, deps);
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.equal(read.records[0]?.switch?.state, "stopped");
});

void test("a Claude that leaves while its start is read is proved gone, and the cancel keeps its switch", async (t) => {
  const { path } = await switchedStore(t, []);
  let alive = true;
  t.mock.method(process, "kill", () => {
    if (!alive) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    return true;
  });
  await saveAgentSwitch(path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default", agentKind: "claude",
    tuple: conversation("session-1"), switch: { ...SAVED, sessionId: "session-1", process: { pid: 4242, startedAtMs: 100 } } });
  const reader = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve(undefined),
    readStartedAtMs: () => { alive = false; return Promise.resolve(undefined); },
  });
  const identities = createAgentIdentities({ path, herdrSession: "default", timer: new ManualTimer(), processReader: reader,
    onDiagnostic: () => undefined, startCodexThreadServer: () => assert.fail("no Codex"), startMuseSessionServer: () => assert.fail("no Muse") });
  assert.equal((await identities.port.cancelSwitch!(SAVED.id, () => undefined)).kind, "in-effect");
});

const agy = { ...agent, agent: "agy",
  agent_session: { agent: "agy", source: "herdr:agy", kind: "id", value: "session-1" } } as unknown as RawAgentSnapshot;
const GEMINI_ROUTE = { label: "Gemini gateway", revision: "e".repeat(64) } as const;

/** A Gemini agent whose arguments hold these, on the route the machine recorded for its conversation. */
const geminiScratch = async (t: test.TestContext, args: readonly string[], route: AgentSwitchDependencies["geminiRoute"]) =>
  await scratch(t, {
    listAgents: () => Promise.resolve([agy]),
    processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
      foreground_processes: [{ pid: 11, argv: ["agy", ...args] }] }),
    geminiRoute: route,
  });

void test("a Gemini save keeps the mode its arguments say and the route the machine recorded, not the host's", async (t) => {
  for (const [args, mode] of [[[], "default"], [["--dangerously-skip-permissions"], "bypass"]] as const) {
    const { path, deps } = await geminiScratch(t, args, () => GEMINI_ROUTE);
    await runAgentSwitch({ ...save, expectedRoute: { label: "model gateway", revision: "host" } }, deps);
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    const [record] = read.records;
    assert.deepEqual([record?.agentKind, record?.launchSettings, record?.switch?.expectedRoute],
      ["gemini", { permissionMode: mode }, GEMINI_ROUTE]);
  }
});

void test("a Gemini save whose conversation route cannot be read saves nothing", async (t) => {
  const { path, deps } = await geminiScratch(t, [], () => { throw new Error("unrecorded"); });
  await assert.rejects(runAgentSwitch(save, deps), /Conversation unreadable/u);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
});

void test("the role and the restart's mark cross the wire both ways", () => {
  const payload = { ...save, agentRole: null, forRole: true } as const;
  const request = parseSidecarFrame(serializeFrame({ type: "connector.action.request", requestId: "save", nodeId: "gateway",
    action: "agent.switch", budgetMs: 1_000, fence: 0, daemonGeneration: 1, payload }));
  assert.ok(request.type === "connector.action.request");
  assert.deepEqual(request.payload, payload);
  const shown = { id: "switch-1", permissionMode: "default", state: "waiting", forRole: true } as const;
  const reply = parseConnectorFrame(serializeFrame({ type: "connector.action.reply", requestId: "save",
    action: "agent.switch", outcome: "ok", result: { switch: shown } }));
  assert.ok(reply.type === "connector.action.reply" && reply.outcome === "ok");
  assert.deepEqual(reply.result, { switch: shown });
});

void test("a restart for the role reads the mode itself: the record, then the arguments, then the settings", async (t) => {
  const running = (...args: string[]) => ({ processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
    foreground_processes: [{ pid: 11, argv: ["claude", ...args] }] }) });
  const unrecorded = { readMode: () => Promise.resolve(undefined) };
  for (const [over, permissionMode, keptMode] of [
    [{ readMode: () => Promise.resolve("auto"), ...running("--dangerously-skip-permissions") }, "default", "auto"],
    [{ readMode: () => Promise.resolve("bypass") }, "bypass", undefined],
    [{ ...unrecorded, ...running("--permission-mode", "plan") }, "default", "plan"],
    [{ ...unrecorded, ...running("--permission-mode", "manual") }, "default", "default"],
    [{ ...unrecorded, ...running("--settings", "{}") }, "default", undefined],
    [{ ...unrecorded, ...running("--dangerously-skip-permissions") }, "bypass", undefined],
    [{ ...unrecorded, settingsBypass: () => Promise.resolve("named" as const) }, "bypass", undefined],
    [unrecorded, "default", undefined],
  ] as const) {
    const { path, deps } = await scratch(t, over);
    // The request names the other mode.
    await runAgentSwitch({ ...save, forRole: true, permissionMode: permissionMode === "bypass" ? "default" : "bypass" }, deps);
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    assert.deepEqual([read.records[0]?.switch?.permissionMode, read.records[0]?.switch?.keptMode], [permissionMode, keptMode]);
  }
});

void test("a restart for the role saves nothing where the mode is unread or is a bypass this machine does not allow", async (t) => {
  const unrecorded = { readMode: () => Promise.resolve(undefined) };
  const running = (...args: string[]) => ({ processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
    foreground_processes: [{ pid: 11, argv: ["claude", ...args] }] }) });
  const folder = await mkdtemp(join(tmpdir(), "cairn-switch-settings-"));
  t.after(async () => await rm(folder, { recursive: true, force: true }));
  const settings = join(folder, "settings.json");
  await writeFile(settings, JSON.stringify({ permissions: { defaultMode: "plan" } }));
  for (const [over, words] of [
    [{ ...unrecorded, ...running("--permission-mode", "later-mode") }, /can't read this agent's permission mode/u],
    [{ ...unrecorded, ...running("--settings", settings) }, /can't read this agent's permission mode/u],
    [{ readMode: () => Promise.reject(new Error("unreadable transcript")) }, /can't read this agent's permission mode/u],
    [{ ...unrecorded, settingsBypass: () => Promise.resolve("unread" as const) }, /can't read this agent's permission mode/u],
    [{ ...unrecorded, settingsBypass: () => Promise.resolve("warns" as const) }, /can't read this agent's permission mode/u],
    [{ readMode: () => Promise.resolve("bypass"), allowBypass: false }, /Bypass not allowed here/u],
  ] as const) {
    const { path, deps } = await scratch(t, over);
    await assert.rejects(runAgentSwitch({ ...save, forRole: true, permissionMode: "default" }, deps), words);
    assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
  }
});

const codexAgent = { ...agent, agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "session-1" } } as unknown as RawAgentSnapshot;
const codexRunning = (over: Partial<AgentSwitchDependencies> = {}): Partial<AgentSwitchDependencies> => ({
  listAgents: () => Promise.resolve([codexAgent]),
  // The arguments the process began with, which its record has since left behind.
  processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
    foreground_processes: [{ pid: 11, argv: ["codex", "--dangerously-bypass-approvals-and-sandbox"] }] }),
  readMode: () => Promise.reject(new Error("Claude's reader is not Codex's")),
  readCodexMode: () => Promise.resolve({ kind: "mode", mode: "default", atMs: 100 }),
  ...over,
});

void test("a Codex restart for the role saves the mode its newest record says, never what its arguments say", async (t) => {
  for (const mode of ["default", "bypass"] as const) {
    const { path, deps } = await scratch(t, codexRunning({ readCodexMode: () => Promise.resolve({ kind: "mode", mode, atMs: 100 }) }));
    await runAgentSwitch({ ...save, forRole: true, agentRole: "orchestrator", permissionMode: "default" }, deps);
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    const saved = read.records[0]?.switch;
    assert.deepEqual([read.records[0]?.agentKind, saved?.permissionMode, saved?.agentRole, saved?.keptMode, saved?.expectedRoute],
      ["codex", mode, "orchestrator", undefined, undefined]);
  }
});

void test("a Codex permission switch saves both directions, keeps previous mode on cancel, and applies a waiting role", async (context) => {
  for (const [current, wanted, allowBypass] of [["default", "bypass", true], ["bypass", "default", false]] as const) {
    const { path, deps } = await scratch(context, codexRunning({ allowBypass, readCodexMode: () => Promise.resolve({ kind: "mode", mode: current, atMs: 100 }) }));
    await runAgentSwitch({ ...save, permissionMode: wanted, agentRole: "orchestrator" }, deps);
    const savedRead = await readAgentIdentities(path); assert.ok(savedRead.kind === "ok");
    assert.deepEqual([savedRead.records[0]?.switch?.permissionMode, savedRead.records[0]?.switch?.agentRole, savedRead.records[0]?.launchSettings?.permissionMode], [wanted, "orchestrator", current]);
    await runAgentSwitch({ step: "cancel", switchId: save.switchId }, deps);
    const afterCancel = await readAgentIdentities(path); assert.ok(afterCancel.kind === "ok");
    assert.deepEqual([afterCancel.records[0]?.launchSettings?.permissionMode, afterCancel.records[0]?.permissionMode], [current, current === "bypass" ? "bypass" : undefined]);
  }
});

void test("a Codex switch saves nothing for same mode, an unread mode, a pinned profile or a disallowed bypass", async (context) => {
  for (const [over, payload, words, pinned] of [
    [{}, { permissionMode: "default" as const }, new RegExp(AGENT_SWITCH_REFUSALS.sameMode, "u"), false],
    [{ readCodexMode: () => Promise.resolve({ kind: "none" as const }) }, {}, /can't read this agent's permission mode/u, false],
    [{ readCodexMode: () => Promise.resolve({ kind: "unread" as const }) }, { forRole: true as const }, /can't read this agent's permission mode/u, false],
    [{ readCodexMode: () => Promise.reject(new Error("unreadable")) }, { forRole: true as const }, /can't read this agent's permission mode/u, false],
    [{ allowBypass: false }, { permissionMode: "bypass" as const }, /Bypass not allowed here/u, false],
    [{ readCodexMode: () => Promise.resolve({ kind: "mode" as const, mode: "bypass" as const, atMs: 100 }), allowBypass: false }, { forRole: true as const }, /Bypass not allowed here/u, false],
    [{}, { permissionMode: "bypass" as const }, new RegExp(AGENT_SWITCH_REFUSALS.codexProfile, "u"), true],
    [{}, { forRole: true as const }, new RegExp(AGENT_SWITCH_REFUSALS.codexProfile, "u"), true],
  ] as const) {
    const { path, deps } = await scratch(context, codexRunning(over));
    if (pinned) {
      await recordAgentIdentity(path, { cairnAgentId: "9b0c3c3e-6c1f-4f43-9a0e-2d8a1d2f7a10", herdrSession: "default", agentKind: "codex",
        tuple: { agent: "codex", source: "herdr:codex", kind: "id", value: "session-1" }, codexProfileDigest: "a".repeat(64) }, []);
    }
    const before = await readAgentIdentities(path);
    await assert.rejects(runAgentSwitch({ ...save, ...payload }, deps), words);
    assert.deepEqual(await readAgentIdentities(path), before);
  }
});

const geminiAgent = { ...agent, agent_status: "idle",
  agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: switchSession } } as unknown as RawAgentSnapshot;
const modelSave = { step: "save", switchId: "switch-1", paneId: "w1:p1", terminalId: "term-1", sessionId: switchSession,
  launch: { to: { model: "gemini-4-neon", effort: "high" } } } as const satisfies AgentSwitchActionPayload;

function geminiProcess(...argv: readonly string[]): Partial<AgentSwitchDependencies> {
  return { listAgents: () => Promise.resolve([geminiAgent]), processInfo: () => Promise.resolve({ shell_pid: 10,
    foreground_process_group_id: 11, foreground_processes: [{ pid: 11, argv: ["agy", ...argv] }] }) };
}

const quiet: NonNullable<AgentSwitchDependencies["model"]> = {
  refusal: () => Promise.resolve(undefined), newestAnswer: () => Promise.resolve(undefined),
};

void test("a model switch is saved with the mode its process runs in and the pair it leaves", async (context) => {
  const low = { pair: { model: "gemini-4-neon", effort: "low" }, atMs: 200 } as const;
  for (const [name, argv, answer, mode, from] of [
    ["from the arguments", ["--model", "gemini-4-neon-medium"], undefined, "default", { model: "gemini-4-neon", effort: "medium" }],
    ["a newer answer wins", ["--model", "gemini-4-neon-medium", "--dangerously-skip-permissions"], low, "bypass", low.pair],
    ["an answer older than the process", ["--model", "gemini-4-neon-medium"], { ...low, atMs: 50 }, "default",
      { model: "gemini-4-neon", effort: "medium" }],
    ["nothing names one", [], undefined, "default", undefined],
  ] as const) {
    const { deps } = await scratch(context, { ...geminiProcess(...argv),
      model: { ...quiet, newestAnswer: () => Promise.resolve(answer) } });
    const { switch: saved } = await runAgentSwitch(modelSave, deps);
    assert.deepEqual([saved.permissionMode, saved.launch],
      [mode, { to: modelSave.launch.to, ...(from === undefined ? {} : { from }) }], name);
  }
});

void test("a model switch saves nothing for an agent that is not quiet, unread or already on the pair", async (context) => {
  for (const [over, words] of [
    ...(["working", "question", "draft", "background-task", "queued", "screen-unread"] as const).map((refusal) =>
      [{ ...geminiProcess(), model: { ...quiet, refusal: () => Promise.resolve(refusal) } },
        new RegExp(modelRefusalWords(refusal), "u")] as const),
    [{ ...geminiProcess("--model", "gemini-4-neon-high"), model: quiet }, /Already runs that model/u],
    [{ ...geminiProcess(), processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
      foreground_processes: [{ pid: 11 }] }), model: quiet }, /permission mode/u],
    [{ ...geminiProcess("--dangerously-skip-permissions"), allowBypass: false, model: quiet }, /Bypass not allowed here/u],
    [geminiProcess(), /saves no switch/u],
  ] as const) {
    const { path, deps } = await scratch(context, over);
    await assert.rejects(runAgentSwitch(modelSave, deps), words);
    assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
  }
});

void test("a model switch refuses an effort agy does not take, and saves nothing", async (context) => {
  const { path, deps } = await scratch(context, { ...geminiProcess(), model: quiet });
  await assert.rejects(runAgentSwitch({ ...modelSave, launch: { to: { model: "gemini-4-neon", effort: "ultra" } } }, deps),
    new RegExp(AGENT_SWITCH_REFUSALS.modelNotPassed, "u"));
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
});

void test("the record keeps the old pair until a model switch is confirmed, then takes the new one", async (context) => {
  for (const to of [{ model: "gemini-4-neon", effort: "high" }, { model: "gemini-3.8-flash", effort: null }] as const) {
    const { path, deps } = await scratch(context, { ...geminiProcess(), model: quiet });
    await recordAgentIdentity(path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default",
      agentKind: "gemini", tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: switchSession },
      launchSettings: { model: "gemini-4-neon", effort: "low", permissionMode: "default" } }, []);
    await runAgentSwitch({ ...modelSave, launch: { to } }, deps);
    const settings = async () => {
      // Read from the file, as a connector started again between the start and the confirmation would.
      const stored = await readAgentIdentities(path);
      assert.ok(stored.kind === "ok");
      return [stored.records[0]?.launchSettings, stored.records[0]?.switch?.launch?.to];
    };
    assert.deepEqual(await settings(), [{ model: "gemini-4-neon", effort: "low", permissionMode: "default" }, to]);
    await completeAgentSwitch(path, "switch-1", { paneId: "w1:p1", terminalId: "term-1", process: { pid: 12, startedAtMs: 200 }, modelPair: to });
    assert.deepEqual(await settings(), [{ model: to.model, ...(to.effort === null ? {} : { effort: to.effort }),
      permissionMode: "default" }, undefined]);
  }
});

void test("a model switch keeps role and bypass, and a restart for the role keeps the model", async (context) => {
  const before = { model: "gemini-4-neon", effort: "low", permissionMode: "bypass" } as const;
  for (const [name, asked, pair] of [
    ["model switch", { ...modelSave, agentRole: "lane" }, { model: "gemini-4-neon", effort: "high" }],
    ["restart for the role", { ...save, sessionId: switchSession, forRole: true, permissionMode: "default", agentRole: "lane" },
      { model: before.model, effort: before.effort }],
  ] as const) {
    const { path, deps } = await scratch(context, { ...geminiProcess("--dangerously-skip-permissions"), model: quiet });
    await recordAgentIdentity(path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default",
      agentKind: "gemini", tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: switchSession },
      launchSettings: before, permissionMode: "bypass" }, []);
    const { switch: shown } = await runAgentSwitch(asked, deps);
    const stored = await readAgentIdentities(path);
    assert.ok(stored.kind === "ok");
    assert.deepEqual([shown.permissionMode, stored.records[0]?.switch?.agentRole], ["bypass", "lane"], name);
    await completeAgentSwitch(path, "switch-1", { paneId: "w1:p1", terminalId: "term-1", process: { pid: 12, startedAtMs: 200 },
      ...("launch" in asked ? { modelPair: pair } : {}) });
    const completed = await readAgentIdentities(path);
    assert.ok(completed.kind === "ok");
    assert.deepEqual(completed.records[0]?.launchSettings, { ...pair, permissionMode: "bypass" }, name);
  }
});

void test("Muse saves the foreground Muse process and refuses a redundant permission switch", async (t) => {
  const current = { ...agent, agent_session: { agent: "muse", source: "herdr:muse", kind: "id", value: save.sessionId } } as RawAgentSnapshot;
  const { deps, path } = await scratch(t, {
    listAgents: () => Promise.resolve([current]),
    processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
      foreground_processes: [{ pid: 11, argv: ["wrapper"] }, { pid: 12, argv: ["muse-bin-1.5.5-R11585.1"] }] }),
  });
  const muse = { mode: () => Promise.resolve("default" as const) };
  await assert.rejects(runAgentSwitch({ ...save, permissionMode: "default" }, { ...deps, muse }), /Already runs that permission mode/u);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
  await runAgentSwitch(save, { ...deps, muse });
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.deepEqual(read.records[0]?.switch?.process, { pid: 12, startedAtMs: 100 });
});

void test("a Codex speed switch saves its target with the running permission mode", async (context) => {
  const { path, deps } = await scratch(context, codexRunning({
    readCodexMode: () => Promise.resolve({ kind: "mode", mode: "bypass", atMs: 100 }),
    codexSpeed: { read: () => Promise.resolve("default"), refusal: () => Promise.resolve(undefined) },
  }));
  const { permissionMode, ...target } = save;
  void permissionMode;
  const reply = await runAgentSwitch({ ...target, codexSpeed: "priority" }, deps);
  assert.partialDeepStrictEqual(reply, { switch: { codexSpeed: "priority", permissionMode: "bypass" } });
  const loaded = await readAgentIdentities(path);
  assert.ok(loaded.kind === "ok");
  assert.equal(loaded.records[0]?.switch?.codexSpeed, "priority");
  await completeAgentSwitch(path, target.switchId, { paneId: target.paneId, terminalId: target.terminalId,
    process: { pid: 12, startedAtMs: 200 } });
  const completed = await readAgentIdentities(path);
  assert.ok(completed.kind === "ok");
  assert.deepEqual(completed.records[0]?.launchSettings, { codexSpeed: "priority", permissionMode: "bypass" });
});

void test("Codex speed save refuses unsafe input and unread, unchanged or already switching sessions", async (context) => {
  const { permissionMode, ...target } = save;
  void permissionMode;
  const cases = [
    ["default", "busy", AGENT_SWITCH_REFUSALS.busy],
    ["default", "draft", AGENT_SWITCH_REFUSALS.draft],
    ["default", "question", AGENT_SWITCH_REFUSALS.question],
    ["default", "queued", AGENT_SWITCH_REFUSALS.queued],
    ["priority", undefined, AGENT_SWITCH_REFUSALS.sameSpeed],
    [undefined, undefined, AGENT_SWITCH_REFUSALS.speedUnread],
  ] as const;
  for (const [speed, screen, words] of cases) {
    const { path, deps } = await scratch(context, codexRunning({
      codexSpeed: { read: () => Promise.resolve(speed), refusal: () => Promise.resolve(screen) },
    }));
    await assert.rejects(runAgentSwitch({ ...target, codexSpeed: "priority" }, deps), { message: new RegExp(words, "u") });
    assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
  }
  const { deps } = await scratch(context, codexRunning({
    codexSpeed: { read: () => Promise.resolve("default"), refusal: () => Promise.resolve(undefined) },
  }));
  await runAgentSwitch({ ...target, codexSpeed: "priority" }, deps);
  await assert.rejects(runAgentSwitch({ ...target, switchId: "other-switch", codexSpeed: "priority" }, deps),
    { message: new RegExp(AGENT_SWITCH_REFUSALS.open, "u") });
});

const harnessOccurrence = { paneId: save.paneId, terminalId: save.terminalId, sessionId: save.sessionId,
  process: { pid: 11, startedAtMs: 100 } };
const harnessTarget = { ...harnessOccurrence,
  cairnAgentId: "ca0c970f-0049-4166-9387-b629c3ea3a7f", switchId: "c56db456-337f-48ce-b48c-d4df25bfd661" };

async function recordHarnessTarget(path: string, kind = "claude", launchSettings?: AgentIdentityRecord["launchSettings"]) {
  const record = {
    cairnAgentId: harnessTarget.cairnAgentId, herdrSession: "default", agentKind: kind,
    lastBoundPaneId: harnessTarget.paneId, lastBoundTerminalId: harnessTarget.terminalId,
    tuple: { agent: kind, source: `herdr:${kind}`, kind: "id", value: harnessTarget.sessionId },
    attached: { cwd: "/work" },
    ...(launchSettings === undefined ? {} : { launchSettings }),
  } satisfies AgentIdentityRecord;
  assert.equal((await recordAgentIdentity(path, record, [])).kind, "recorded");
}

const wireScenarios: ReadonlySet<string> = new Set(["working", "idle", "changed", "lost-before", "lost-after"]);

async function checkHarnessEndOnWire(child: test.TestContext, scenario: string) {
  let writes = 0;
  let listed = true;
  const loseReply = scenario === "lost-before" || scenario === "lost-after";
  const harness = {
    status: scenario === "idle" ? "idle" as const : "working" as const, pid: process.pid,
    listed: () => listed, birth: () => listed ? 100 : 200,
    close: () => { writes += 1; if (scenario === "lost-after") listed = false; return loseReply ? "lost" as const : "ok" as const; },
  };
  const { ask, path } = await wired(child, {
    harness, ...(scenario === "changed" ? { paneSession: "other-session" } : {}),
  });
  await recordHarnessTarget(path);
  const reply = await ask({ ...harnessTarget, step: "close", process: { ...harnessTarget.process, pid: harness.pid } });
  const result = scenario === "changed" ? "refused" : "ok";
  assert.equal(reply.outcome, result, JSON.stringify(reply));
  if (scenario === "changed") {
    assert.ok(reply.outcome === "refused");
    assert.deepEqual(reply.reason, { code: "launch-precondition-failed", cause: HARNESS_END_REFUSALS.session });
  }
  else assert.ok(reply.outcome === "ok" && reply.action === "agent.harness.end" && reply.result.kind === "wait");
  if (loseReply) {
    const proof = await ask({ ...harnessTarget, step: "check", process: { ...harnessTarget.process, pid: harness.pid } });
    assert.ok(proof.outcome === "ok" && proof.action === "agent.harness.end");
    assert.equal(proof.result.kind, scenario === "lost-after" ? "ended" : "wait");
  }
  assert.equal(writes, scenario === "changed" ? 0 : 1);
}

void test("harness end follows one process occurrence through its guarded close and proof", async context => {
  const cases = [
    ["a working turn can be closed", "working"],
    ["an idle agent can be closed", "idle"],
    ["a replacement session refuses the close", "changed"],
    ["a lost reply before the daemon closes the pane waits", "lost-before"],
    ["a lost reply after the daemon closes the pane waits", "lost-after"],
    ["a connector restart before dispatch leaves a cancelable marker", "restart-before"],
    ["a connector restart after dispatch keeps the marker until proof", "restart-after"],
    ["an incomplete list leaves the close waiting", "incomplete"],
    ["a complete list still naming the old session leaves the close waiting", "still-listed"],
    ["a recycled process ID can prove the old process gone", "recycled"],
    ["the source session on another terminal still blocks proof", "listed-elsewhere"],
  ] as const;
  for (const [title, scenario] of cases) await context.test(title, async child => {
    if (wireScenarios.has(scenario)) {
      await checkHarnessEndOnWire(child, scenario);
      return;
    }
    const { path } = await scratch(child);
    await recordHarnessTarget(path);
    let alive = true;
    let bornAt = harnessTarget.process.startedAtMs;
    let writes = 0;
    let lists = 0;
    const lost = new Error("close reply lost");
    const read = () => readHarnessRecord(path);
    const deps = () => ({
      read: () => readAgentIdentities(path),
      update: (id: string, change: Parameters<typeof updateHarnessEnd>[2]) => updateHarnessEnd(path, id, change),
      nowMs: () => 1_000,
      processExists: (pid: number) => pid === 12 || alive,
      readBirth: (pid: number) => Promise.resolve({ pid, startedAtMs: pid === 12 ? 200 : bornAt }),
      listAgents: (): Promise<readonly RawAgentSnapshot[]> => {
        lists += 1;
        if (scenario === "incomplete") return Promise.reject(new Error("incomplete list"));
        return Promise.resolve(alive && bornAt === harnessTarget.process.startedAtMs || scenario === "still-listed" || scenario === "listed-elsewhere"
          ? [{ ...agent, agent: "claude", ...(scenario === "listed-elsewhere" ? { terminal_id: "replacement-terminal" } : {}) }]
          : [{ ...agent, terminal_id: "replacement-terminal" }]);
      },
      close: async (_owner: AgentIdentityRecord, reserve: (children: NonNullable<AgentIdentityRecord["harnessEnd"]>["children"]) => Promise<boolean>, written: () => void) => {
        assert.equal((await read()).harnessEnd?.phase, "prepared");
        assert.equal(holdsHarnessRestart(await read()), true);
        if (scenario === "restart-before") throw lost;
        assert.equal(await reserve([{ pid: 12, kind: "helper", startedAtMs: 200 }]), true);
        assert.equal((await read()).harnessEnd?.phase, "pending");
        written();
        writes += 1;
        if (scenario !== "recycled") alive = false;
        if (scenario === "recycled") bornAt += 1;
        if (scenario === "restart-after") throw lost;
      },
      refuse: (words: string) => new Error(words),
      refusedClose: () => undefined,
      assertWanted: () => undefined,
      onError: (message: string, error: unknown) => assert.ok(error instanceof Error, message),
    });
    const close = { ...harnessTarget, step: "close" } as const;
    const check = () => endHarnessAgent({ ...close, step: "check" }, deps());
    const cancel = () => endHarnessAgent({ ...close, step: "cancel" }, deps());
    if (scenario === "restart-before") {
      await updateHarnessEnd(path, close.cairnAgentId,
        () => ({ target: harnessOccurrence, id: close.switchId, phase: "prepared", markedAtMs: 1_000, children: null }));
      assert.equal((await read()).harnessEnd?.phase, "prepared");
      assert.deepEqual(await cancel(), { kind: "cancelled" });
      assert.equal(holdsHarnessRestart(await read()), false);
      assert.equal(writes, 0);
      return;
    }
    const first = await endHarnessAgent(close, deps());
    const ended = { kind: "ended", survivors: [{ pid: 12, kind: "helper" }], survivorCensus: "complete" };
    if (scenario === "restart-after") {
      assert.deepEqual(first, { kind: "wait", reason: "close-unconfirmed" });
      assert.equal(lists, 0);
      assert.deepEqual(await cancel(), { kind: "wait", reason: "close-unconfirmed" });
      assert.equal(holdsHarnessRestart(await read()), true);
      assert.deepEqual(await check(), ended);
    } else {
      assert.deepEqual(first, scenario === "recycled" ? ended : { kind: "wait", reason: "checking" });
      assert.equal(lists, 1);
    }
    assert.equal(writes, 1);
    const old = await read();
    assert.ok(old.harnessEnd !== undefined);
    assert.equal(holdsHarnessRestart({ ...old, lastBoundTerminalId: "a-new-terminal" }), false);
    assert.equal(holdsHarnessRestart({ ...old, tuple: { ...old.tuple, value: "new-session" } }), false);
    assert.equal(holdsHarnessRestart({ ...old, attached: { cwd: "/work",
      harnessEndRead: { id: old.harnessEnd.id, process: { ...harnessTarget.process, startedAtMs: 200 } } } }), false);
  });
});

const checking = { kind: "wait", reason: "checking" };
const unconfirmed = { kind: "wait", reason: "close-unconfirmed" };

async function readHarnessRecord(path: string) {
  const store = await readAgentIdentities(path);
  assert.ok(store.kind === "ok" && store.records[0] !== undefined);
  return store.records[0];
}

function harnessResult(reply: Awaited<ReturnType<Awaited<ReturnType<typeof wired>>["ask"]>>) {
  assert.ok(reply.outcome === "ok" && reply.action === "agent.harness.end", JSON.stringify(reply));
  return reply.result;
}

function runningHarness() {
  return { status: "working" as const, pid: process.pid, close: () => "ok" as const, birth: () => 100, listed: () => true };
}

void test("a failed harness reservation clears the unsent hold", async context => {
  const fixture = await wired(context, { harness: { ...runningHarness(), failReserve: true, close: () => assert.fail("close sent") } });
  await recordHarnessTarget(fixture.path);
  const reply = await fixture.ask({ ...harnessTarget, step: "close", process: { pid: process.pid, startedAtMs: 100 } });
  assert.equal(reply.outcome, "refused");
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
  assert.ok(fixture.diagnostics.includes("Harness close reservation failed"));
});

void test("cancel waits for an unanswered harness close while its process lives", async context => {
  const fixture = await wired(context, { harness: { ...runningHarness(), close: () => "lost" } });
  await recordHarnessTarget(fixture.path);
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  const waiting = { kind: "wait", reason: "close-unconfirmed" };
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), waiting);
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "cancel" })), waiting);
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd?.phase, "pending");
});

void test("handover release requires the ended occurrence and matching switch ID", async context => {
  let alive = true;
  let listed = true;
  let closes = 0;
  const harness = { ...runningHarness(), listed: () => listed, birth: () => alive ? 100 : 200,
    close: () => { closes += 1; return "ok" as const; } };
  const fixture = await wired(context, { harness });
  await recordHarnessTarget(fixture.path, "claude", { permissionMode: "default", paidKey: "work" });
  assert.equal((await readHarnessRecord(fixture.path)).launchSettings?.paidKey, "work");
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), checking);
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), checking);
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "release" })), checking);
  assert.equal(closes, 1);
  assert.deepEqual((await readHarnessRecord(fixture.path)).harnessEnd?.target, { ...harnessOccurrence, process: request.process });
  listed = false;
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "check" })), checking);
  listed = true;
  alive = false;
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "check" })), checking);
  listed = false;
  assert.equal(harnessResult(await fixture.ask({ ...request, step: "check" })).kind, "ended");
  const wrong = { ...request, switchId: "521400c8-4b6e-4cd7-aefb-e3cff1c285a5" };
  assert.deepEqual(harnessResult(await fixture.ask({ ...wrong, step: "release" })), checking);
  assert.ok(holdsHarnessRestart(await readHarnessRecord(fixture.path)));
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "release" })), { kind: "released" });
  const released = await readHarnessRecord(fixture.path);
  assert.equal(released.attached, undefined);
  assert.deepEqual(released.launchSettings, { permissionMode: "default" });
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "release" })), { kind: "released" });
});

void test("terminal and process checks refuse before writing a harness close", async context => {
  for (const [harness, reason] of [
    [{ ...runningHarness(), terminal: "replacement-terminal" }, HARNESS_END_REFUSALS.pane],
    [{ ...runningHarness(), birth: () => 200 }, HARNESS_END_REFUSALS.process],
  ] as const) {
    const fixture = await wired(context, { harness: { ...harness, close: () => assert.fail("close was written") } });
    await recordHarnessTarget(fixture.path);
    const reply = await fixture.ask({ ...harnessTarget, step: "close", process: { pid: process.pid, startedAtMs: 100 } });
    assert.ok(reply.outcome === "refused" && "cause" in reply.reason);
    assert.equal(reply.reason.cause, reason);
    assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
  }
});

void test("Muse close and attachment use the same process beyond its group leader", async context => {
  for (const platform of ["mac", "windows"] as const) {
    const pid = process.pid;
    let birth = 100;
    const other = { ...agent, workspace_id: "w1", agent_status: "idle", terminal_id: "other", agent: "muse",
      agent_session: { agent: "muse", source: "herdr:muse", kind: "id", value: "other-session" } } as const;
    const harness = { ...runningHarness(), birth: () => birth, listRows: () => [other], kind: "muse" as const, foregroundPid: 10, ...(platform === "windows" ? {
      windowsRows: () => Promise.resolve([
        { kind: "valid" as const, pid: 10, parentPid: 1, startedAtMs: 10, basename: "pwsh.exe", state: undefined },
        { kind: "valid" as const, pid, parentPid: 10, startedAtMs: 100, basename: "muse-bin-fixture.exe", state: undefined },
      ]),
    } : {}) };
    const fixture = await wired(context, { harness });
    await recordHarnessTarget(fixture.path, "muse");
    const request = { ...harnessTarget, process: { pid, startedAtMs: 100 } };
    assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), checking);
    const row = { ...agent, agent: "muse", agent_session: { ...agent.agent_session!, agent: "muse", source: "herdr:muse" } };
    fixture.list([row]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.reader.readingFor(harnessTarget.terminalId)?.process, request.process);
    assert.ok(holdsHarnessRestart(await readHarnessRecord(fixture.path)));
    birth = 200;
    assert.equal(harnessResult(await fixture.ask({ ...request, step: "check" })).kind, "ended");
  }
});

void test("expiry during the pending write removes the unsent harness hold", async context => {
  const reserve = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const methods: string[] = [];
  const fixture = await wired(context, { harness: {
    ...runningHarness(), inspected: method => methods.push(method),
    afterReserve: async () => { reserve.resolve(); await resume.promise; }, closeFailed: failed.resolve,
    close: () => assert.fail("expired close was sent"),
  } });
  await recordHarnessTarget(fixture.path);
  const reply = fixture.ask({ ...harnessTarget, step: "close", process: { pid: process.pid, startedAtMs: 100 } });
  try {
    await reserve.promise;
    assert.equal((await readHarnessRecord(fixture.path)).harnessEnd?.phase, "pending");
    await failed.promise;
    assert.equal((await readHarnessRecord(fixture.path)).harnessEnd?.phase, "pending");
  } finally {
    resume.resolve();
  }
  await reply;
  assert.deepEqual(methods, ["pane.process_info", "agent.get"]);
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
});

void test("a permission switch and a harness close refuse to overlap", async context => {
  let birth = 100;
  const fixture = await wired(context, { harness: { ...runningHarness(), birth: () => birth, close: () => "lost" } });
  await recordHarnessTarget(fixture.path);
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  assert.equal((await fixture.ask(save)).outcome, "ok");
  const blocked = await fixture.ask({ ...request, step: "close" });
  assert.ok(blocked.outcome === "refused", JSON.stringify(blocked));
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
  assert.equal((await fixture.ask({ step: "cancel", switchId: save.switchId })).outcome, "ok");
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), unconfirmed);
  birth = 200;
  const nextSwitch = await fixture.ask({ ...save, switchId: "later-permission-switch" });
  assert.partialDeepStrictEqual(nextSwitch, { outcome: "refused", reason: { cause: AGENT_SWITCH_REFUSALS.open } });
});

void test("an unanswered close stays held after the deadline until manual process exit", async context => {
  let writes = 0;
  let alive = true;
  let expired: () => void = () => assert.fail("no action deadline");
  const harness = { ...runningHarness(), listed: () => alive, birth: () => alive ? 100 : 200,
    timer: (fire: () => void) => { expired = fire; return () => undefined; },
    close: () => { writes += 1; expired(); return "lost" as const; },
  };
  const fixture = await wired(context, { harness });
  await recordHarnessTarget(fixture.path);
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), unconfirmed);
  fixture.state.now = 1_000;
  const before = await readHarnessRecord(fixture.path);
  assert.equal(before.harnessEnd?.phase, "pending");
  assert.ok(holdsHarnessRestart(before));
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "cancel" })), unconfirmed);
  assert.deepEqual((await readHarnessRecord(fixture.path)).harnessEnd, before.harnessEnd);
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), unconfirmed);
  assert.equal(writes, 1);
  alive = false;
  assert.equal(harnessResult(await fixture.ask({ ...request, step: "check" })).kind, "ended");
  assert.equal(writes, 1);
});

void test("confirmation required takes the unsent effect out of the restart hold", async context => {
  const fixture = await wired(context, { harness: { ...runningHarness(), close: () => "confirmation_required" } });
  await recordHarnessTarget(fixture.path);
  const reply = await fixture.ask({ ...harnessTarget, step: "close", process: { pid: process.pid, startedAtMs: 100 } });
  assert.ok(reply.outcome === "refused", JSON.stringify(reply));
  assert.deepEqual(reply.reason, { code: "daemon-refused", cause: "closing this pane would close a worktree group" });
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
});

void test("the Windows close stays held until the scoped cleanup finishes", async context => {
  const { path } = await scratch(context);
  await recordHarnessTarget(path);
  const agentPid = process.pid;
  const target = { ...harnessTarget, process: { pid: agentPid, startedAtMs: 100 } };
  const childPid = agentPid + 1;
  const unrelatedPid = agentPid + 2;
  const shellPid = agentPid + 3;
  const cleanup = Promise.withResolvers<{ targets: readonly { pid: number; startedAtMs: number }[]; drain: unknown }>();
  const diagnostics: string[] = [];
  const timer = new ManualTimer();
  let now = 0;
  const finish = Promise.withResolvers<{ ended: number[]; failures: string[] }>();
  const info = { shell_pid: shellPid, foreground_process_group_id: agentPid,
    foreground_processes: [{ pid: agentPid, argv: ["claude"] }] };
  const daemon = harnessTestDaemon(() => "ok", method => {
    if (method === "pane.process_info") return Promise.resolve({ type: "pane_process_info", process_info: info });
    assert.equal(method, "agent.get");
    return Promise.resolve({ type: "agent_info", agent: { ...agent, agent: "claude", agent_status: "working" } });
  }, () => 0);
  const identities = createAgentIdentities({ path, herdrSession: "default", timer: new ManualTimer(),
    onDiagnostic: () => undefined, startCodexThreadServer: () => assert.fail("no Codex"), startMuseSessionServer: () => assert.fail("no Muse") });
  const reader = new AgentProcessReader({ readProcessInfo: () => Promise.resolve(info), readStartedAtMs: () => Promise.resolve(100) });
  const replies: ReturnType<typeof parseConnectorFrame>[] = [];
  const link = { send: (text: string) => replies.push(parseConnectorFrame(text)) };
  const statusReads: (readonly number[])[] = [];
  const rows = [[shellPid, 1, "shell"], [agentPid, shellPid, "claude"], [childPid, agentPid, "child"], [unrelatedPid, shellPid, "other"]] as const;
  const executor = new ActionExecutor({
    nodeId: "gateway", client: daemon, identities: identities.port, startProcessReader: reader, isCurrentLink: candidate => candidate === link,
    platform: "win32", maxBudgetMilliseconds: 8_000, maxOutstandingActions: 4, clock: () => now,
    onDiagnostic: message => diagnostics.push(message),
    timer: (fire, delay) => {
      const ticket = timer.setTimeout(fire, delay);
      return () => timer.clearTimeout(ticket);
    },
    processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 4096,
      read: () => Promise.resolve({ kind: "ok", durationMs: 1, rows: rows.map(([pid, parentPid, basename]) =>
        ({ kind: "valid", pid, parentPid, startedAtMs: 100, basename, state: undefined })) }),
      readStatuses: pids => {
        statusReads.push(pids);
        return Promise.resolve({ status: "read", rows: pids.map(pid => ({ kind: "identity", pid, startedAtMs: 100 })) });
      },
    },
    endProcesses: (targets, drain) => { cleanup.resolve({ targets, drain }); return finish.promise; },
  });
  const send = (step: HarnessEndPayload["step"], requestId: string = step) =>
    executor.receive({ type: "connector.action.request", requestId, nodeId: "gateway", action: "agent.harness.end",
      fence: 1, daemonGeneration: 1, budgetMs: 8_000, payload: { ...target, step } }, link);
  const reply = async (requestId: string) => {
    const found = () => replies.find(frame => frame.type === "connector.action.reply" && frame.requestId === requestId);
    assert.equal(await waitUntil(() => found() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true);
    const outcome = found();
    assert.ok(outcome?.type === "connector.action.reply");
    return harnessResult(outcome);
  };
  send("close");
  const { targets, drain } = await cleanup.promise;
  try {
    now = 7_750;
    if (timer.countDelay(now) > 0) timer.runDelay(now);
    send("cancel", "during");
    assert.deepEqual(await reply("during"), unconfirmed);
    assert.equal((await readHarnessRecord(path)).harnessEnd?.phase, "pending");
    assert.deepEqual(targets, [{ pid: agentPid, startedAtMs: 100 }, { pid: childPid, startedAtMs: 100 }]);
    assert.deepEqual(statusReads, [[agentPid, childPid]]);
  } finally {
    finish.reject(new Error("fixture cleanup failed"));
  }
  assert.deepEqual(await reply("close"), checking);
  assert.deepEqual(drain, { drain: true });
  assert.ok(diagnostics.some(message => message.includes("fixture cleanup failed")));
  assert.equal((await readHarnessRecord(path)).harnessEnd?.phase, "settled");
  send("cancel", "after");
  assert.deepEqual(await reply("after"), { kind: "cancelled" });
  assert.equal((await readHarnessRecord(path)).harnessEnd, undefined);
});

void test("a pane that disappears during close keeps the hold for the ordinary proof", async context => {
  let alive = true;
  let writes = 0;
  const fixture = await wired(context, { harness: {
    ...runningHarness(), birth: () => alive ? 100 : 200, listed: () => alive,
    close: () => { writes += 1; return "pane_not_found"; },
  } });
  await recordHarnessTarget(fixture.path);
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), checking);
  const record = await readHarnessRecord(fixture.path);
  assert.equal(record.harnessEnd?.phase, "settled");
  assert.ok(holdsHarnessRestart(record));
  alive = false;
  assert.equal(harnessResult(await fixture.ask({ ...request, step: "check" })).kind, "ended");
  assert.equal(writes, 1);
});

void test("a repeated cancel acknowledges removal and leaves a different switch held", async context => {
  const fixture = await wired(context, { harness: runningHarness() });
  await recordHarnessTarget(fixture.path);
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  const cancel = { ...request, step: "cancel" } as const;
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), checking);
  await fixture.ask(cancel);
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
  assert.deepEqual(harnessResult(await fixture.ask(cancel)), { kind: "cancelled" });
  const replacement = { ...request, switchId: "ed06ada6-cf51-497e-8268-92a47ce71bc5" };
  assert.deepEqual(harnessResult(await fixture.ask({ ...replacement, step: "close" })), checking);
  const held = (await readHarnessRecord(fixture.path)).harnessEnd;
  assert.ok(held !== undefined);
  assert.deepEqual(harnessResult(await fixture.ask(cancel)), checking);
  assert.deepEqual((await readHarnessRecord(fixture.path)).harnessEnd, held);
});

void test("an unproven Muse row elsewhere holds the end until its session is known", async context => {
  let birth = 100;
  let state: MuseSessionState = { kind: "unproven" };
  const otherMuse = { ...agent, agent: "muse", agent_status: "idle", workspace_id: "w1", terminal_id: "other-terminal" } as const;
  const fixture = await wired(context, { harness: { ...runningHarness(), kind: "muse",
    birth: () => birth, listRows: () => [withMuseSession(otherMuse, () => state)] } });
  await recordHarnessTarget(fixture.path, "muse");
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), checking);
  birth = 200;
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "check" })), checking);
  state = { kind: "none" };
  assert.equal(harnessResult(await fixture.ask({ ...request, step: "check" })).kind, "ended");
});

void test("settled cancel needs a fresh live process reading", async context => {
  let read: () => number | undefined = () => 100;
  const fixture = await wired(context, { harness: { ...runningHarness(), birth: () => read() } });
  await recordHarnessTarget(fixture.path);
  const request = { ...harnessTarget, process: { pid: process.pid, startedAtMs: 100 } };
  assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "close" })), checking);
  const held = (await readHarnessRecord(fixture.path)).harnessEnd;
  assert.equal(held?.phase, "settled");
  for (const birth of [() => 200, () => undefined, () => { throw new Error("fixture process read failed"); }]) {
    read = birth;
    assert.deepEqual(harnessResult(await fixture.ask({ ...request, step: "cancel" })), checking);
    assert.deepEqual((await readHarnessRecord(fixture.path)).harnessEnd, held);
  }
  assert.ok(fixture.diagnostics.some(message => message.includes("Harness cancellation process unreadable")));
});

void test("a harness close cannot use another agent's pane", async context => {
  const calls: string[] = [];
  const fixture = await wired(context, { harness: { ...runningHarness(), inspected: method => calls.push(method) } });
  await recordHarnessTarget(fixture.path);
  const reply = await fixture.ask({ ...harnessTarget, step: "close", paneId: "w1:p2", process: { pid: process.pid, startedAtMs: 100 } });
  assert.ok(reply.outcome === "refused" && "cause" in reply.reason);
  assert.equal(reply.reason.cause, HARNESS_END_REFUSALS.binding);
  assert.deepEqual(calls, []);
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
});

void test("a harness close rechecks the pane when saving the marker", async context => {
  let writes = 0;
  const fixture = await wired(context, { harness: { ...runningHarness(),
    close: () => { writes += 1; return "ok"; },
    beforeUpdate: path => rewriteIdentityHints(path, [{ cairnAgentId: harnessTarget.cairnAgentId,
      lastBoundTerminalId: "moved-terminal", lastBoundPaneId: "w1:p2" }]),
  } });
  await recordHarnessTarget(fixture.path);
  const request = { ...harnessTarget, step: "close", process: { pid: process.pid, startedAtMs: 100 } } as const;
  assert.deepEqual(harnessResult(await fixture.ask(request)), checking);
  assert.equal(writes, 0);
  assert.equal((await readHarnessRecord(fixture.path)).harnessEnd, undefined);
});

void test("a harness check reports when its marker is missing", async context => {
  const fixture = await wired(context, { harness: runningHarness() });
  await recordHarnessTarget(fixture.path);
  const reply = await fixture.ask({ ...harnessTarget, step: "check", process: { pid: process.pid, startedAtMs: 100 } });
  assert.deepEqual(harnessResult(reply), { kind: "no-marker" });
});

void test("Start selects a known old model and a plain Start clears the choice", async (context) => {
  for (const known of [true, false]) {
    const { deps } = await scratch(context, { ...geminiProcess(...(known ? ["--model", "gemini-4-neon-low"] : [])), model: quiet });
    const { switch: saved } = await runAgentSwitch(modelSave, deps);
    await deps.identities.updateSwitch!(saved.id, current => ({ ...current, state: "stopped", goneAtMs: 10 }));
    const start = { step: "start", switchId: saved.id, next: "from" } as const;
    if (!known) {
      assert.equal(saved.launch?.from, undefined);
      await assert.rejects(runAgentSwitch(start, deps), /Previous model unknown/u);
      continue;
    }
    const { switch: started } = await runAgentSwitch(start, deps);
    assert.equal(started.state, "starting");
    assert.deepEqual(started.launch, { ...saved.launch, next: "from" });
    assert.deepEqual((await runAgentSwitch(start, deps)).switch, started);
    await assert.rejects(runAgentSwitch({ step: "start", switchId: saved.id }, deps), /Another model is already queued/u);
    assert.deepEqual((await runAgentSwitch(start, deps)).switch, started);
    await deps.identities.updateSwitch!(saved.id, current => ({ ...current, state: "stopped" }));
    assert.deepEqual((await runAgentSwitch({ step: "start", switchId: saved.id }, deps)).switch.launch, saved.launch);
  }
});
