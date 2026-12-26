import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONNECTOR_PROTOCOL_VERSION, parseConnectorFrame, serializeFrame, type AgentSwitchActionPayload, type FeedEventListener, type RawAgentSnapshot,
} from "@cairn/contract/fleet";

import {
  cancelAgentSwitch, readAgentIdentities, recordAgentIdentity, resolveAgentIdentitiesPath, rewriteIdentityHints, saveAgentSwitch, updateAgentSwitch, type SavedSwitch,
} from "../src/agent-identities.ts";
import { createAgentIdentities, IdentityHintWriter } from "../src/agent-identity-runtime.ts";
import { AgentProcessReader } from "../src/agent-process-reader.ts";
import { stampFeedEvent } from "../src/agent-identity-binder.ts";
import type { AgentIdentityRecord } from "../src/agent-identities.ts";
import { runAgentSwitch, settleAgentSwitches, SWITCH_STOP_DEADLINE_MS, type AgentSwitchDependencies } from "../src/agent-switch-action.ts";
import { LivePermissionModeReader } from "../src/live-permission-mode.ts";
import type { FleetConnectorOptions } from "../src/connector.ts";
import { connectorLists } from "./support/connector-lists.mts";
import { fakeSockets } from "./support/fake-socket.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { shutdownFixture } from "./support/shutdown-fixture.mts";
import { waitUntil } from "./support/settle.mts";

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
      cancelSwitch: async (switchId, assertWanted) => await cancelAgentSwitch(path, switchId, assertWanted),
      updateSwitch: async (switchId, change) => await updateAgentSwitch(path, switchId, change),
    },
    listAgents: () => Promise.resolve(agents),
    processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
      foreground_processes: [{ pid: 11, argv: ["claude"] }] }),
    readBirth: (pid) => Promise.resolve({ pid, startedAtMs: 100 }),
    nowMs: () => 1_000,
    newAgentId: () => "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d",
    allowBypass: true,
    readMode: () => Promise.resolve("default"),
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
async function wired(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-wired-"));
  const path = join(directory, "agent-identities.json");
  const state = { now: 0, held: undefined as Promise<void> | undefined, reads: 0 };
  const info = { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, argv: ["claude"] }] };
  const reader = new AgentProcessReader({
    readProcessInfo: () => Promise.resolve(info),
    readStartedAtMs: async () => { state.reads += 1; await state.held; return 100; },
  });
  const identities = createAgentIdentities({ path, herdrSession: "default", timer: new ManualTimer(), processReader: reader,
    onDiagnostic: () => undefined, startCodexThreadServer: () => assert.fail("no Codex"), startMuseSessionServer: () => assert.fail("no Muse") });
  const sockets = fakeSockets();
  let feed: FeedEventListener | undefined;
  const connector = shutdownFixture({
    socketFactory: sockets.factory, reconnectDelayTimer: new ManualTimer(), actionClock: () => state.now, allowBypass: true,
    feedSource: { nodeId: "gateway", subscribe: (listener) => { feed = listener; return () => { feed = undefined; }; } },
    agentIdentities: { ...identities, hintWriter: new IdentityHintWriter(async (updates) => await rewriteIdentityHints(path, updates), () => undefined) },
    daemonClient: { request: (_node, method) => Promise.resolve(method === "agent.list"
      ? { type: "agent_list", agents: [{ ...agent, workspace_id: "w1", agent: "claude", agent_status: "idle" }] }
      : { type: "pane_process_info", process_info: info }) },
  });
  t.after(async () => { await connector.stop(); await rm(directory, { recursive: true, force: true }); });
  connector.start();
  sockets.latest().open();
  sockets.latest().receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 }));
  connector.daemonGenerationChanged(1);
  // A fresh list always has its panes: without them nothing about a switch is decided.
  connector.panesListed([{ paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }]);
  let asked = 0;
  const ask = async (payload: AgentSwitchActionPayload, whileHeld?: () => void) => {
    const requestId = `switch-request-${asked += 1}`;
    sockets.latest().receive(serializeFrame({ type: "connector.action.request", requestId, nodeId: "gateway", action: "agent.switch",
      budgetMs: 1_000, fence: 0, daemonGeneration: 1, payload }));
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
  return { path, state, ask, stored, list: () => feed?.({ event: "agent.list", agents: [] }) };
}

void test("save and cancel go through the connector, and a refusal's words cross the wire", async (t) => {
  const made = await wired(t);
  const named = { ...save, paidKey: "secret-key-name", expectedRoute: { label: "Gemini gateway", revision: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" } };
  const saved = await made.ask(named);
  const refused = await made.ask({ ...named, switchId: "switch-2" });
  const cancelled = await made.ask({ step: "cancel", switchId: "switch-1" });
  assert.deepEqual([saved.outcome, cancelled.outcome, (await made.stored())?.state], ["ok", "ok", "closed"]);
  assert.deepEqual(refused.outcome === "refused" && refused.reason, { code: "busy", cause: "A switch is already open" });
  assert.doesNotMatch(JSON.stringify([saved, refused, cancelled]), /secret|e{64}/u);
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

void test("cancel of an agent that a restart ended goes through the connector to the not-back list's dismissal", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switch-missing-"));
  const path = join(directory, "agent-identities.json");
  await writeFile(join(directory, "config.toml"), "");
  const tuple = { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" };
  await saveAgentSwitch(path, { cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", herdrSession: "default", agentKind: "claude", tuple,
    lastBoundTerminalId: "old-1", lastBoundPaneId: "w1:p1",
    switch: { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-1", process: { pid: 11, startedAtMs: 100 },
      home: { paneId: "w1:p1", terminalId: "old-1", cwd: "/work" }, deadlineAtMs: 5, goneAtMs: 5 } });
  await rewriteIdentityHints(path, [{ cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d", attached: { cwd: "/work" } }]);
  const made = connectorLists(path, {
    restartResume: { executable: join(directory, "herdr"), configPath: join(directory, "config.toml"), installConfigDirectory: directory },
    herdrUpgradeStateRoot: directory,
  });
  t.after(async () => { await made.connector.stop(); await rm(directory, { recursive: true, force: true }); });
  await made.list([], [{ paneId: "w1:p1", terminalId: "new-1", cwd: "/work" }]);
  made.sockets.latest().receive(serializeFrame({ type: "connector.action.request", requestId: "cancel-missing", nodeId: "gateway",
    action: "agent.switch", budgetMs: 10_000, fence: 0, daemonGeneration: 1, payload: { step: "cancel", switchId: "switch-1" } }));
  const reply = () => made.sockets.latest().sent.map((frame) => parseConnectorFrame(frame))
    .find((frame) => frame.type === "connector.action.reply");
  assert.equal(await waitUntil(() => reply() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true);
  assert.equal(reply()?.type === "connector.action.reply" && (reply() as { outcome: string }).outcome, "ok");
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.deepEqual([read.records[0]?.switch?.reason, read.records[0]?.attached], ["cancelled", undefined]);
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
    { ...SAVED, id: "switch-2", sessionId: "session-3", process: { pid: 12, startedAtMs: 100 }, deadlineAtMs: 1 }]);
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
  assert.deepEqual(await runAgentSwitch(step, deps), { switch: { id: "switch-1", permissionMode: "bypass", state: "waiting" } });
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
    livePermissionMode: new LivePermissionModeReader({ readClaude: () => Promise.resolve("auto"), codex: undefined, onDiagnostic: () => undefined }),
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
