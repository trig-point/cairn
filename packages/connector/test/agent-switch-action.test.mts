import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AgentSwitchActionPayload, RawAgentSnapshot } from "@cairn/contract/fleet";

import {
  cancelAgentSwitch, readAgentIdentities, recordAgentIdentity, resolveAgentIdentitiesPath, saveAgentSwitch, updateAgentSwitch,
} from "../src/agent-identities.ts";
import type { AgentIdentityPort } from "../src/actions/executor.ts";
import { runAgentSwitch, settleAgentSwitches, SWITCH_STOP_DEADLINE_MS, type AgentSwitchDependencies } from "../src/agent-switch-action.ts";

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
      saveSwitch: async (candidate) => await saveAgentSwitch(path, candidate),
      cancelSwitch: async (switchId) => await cancelAgentSwitch(path, switchId),
      updateSwitch: async (switchId, change) => await updateAgentSwitch(path, switchId, change),
    } as AgentIdentityPort,
    listAgents: () => Promise.resolve(agents),
    processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
      foreground_processes: [{ pid: 11, argv: ["claude"] }] }),
    readBirth: (pid) => Promise.resolve({ pid, startedAtMs: 100 }),
    nowMs: () => 1_000,
    newAgentId: () => "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d",
    allowBypass: true,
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
    [{ pid: 11, startedAtMs: 100 }, 1_000 + SWITCH_STOP_DEADLINE_MS, { permissionMode: "default" }, { cwd: "/work" }]);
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

void test("end and start are refused as not built, and cancel of an unknown switch is not found", async (t) => {
  const { deps } = await scratch(t);
  for (const step of ["end", "start"] as const) await assert.rejects(runAgentSwitch({ step, switchId: "switch-1" }, deps), /Not built yet/u);
  await assert.rejects(runAgentSwitch({ step: "cancel", switchId: "switch-1" }, deps), /not-found/u);
});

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
    const settle = { identities: deps.identities, lastReads: new Map<string, number>(), processExists: () => exists, nowMs: () => nowMs,
      readBirth: (pid: number) => Promise.resolve(startedAtMs === undefined ? undefined : { pid, startedAtMs }) };
    await settleAgentSwitches(settle);
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    const saved = read.records[0]?.switch;
    assert.deepEqual([saved?.state, saved?.reason, saved?.goneAtMs], expected);
    if (saved?.goneAtMs === undefined) continue;
    await settleAgentSwitches({ ...settle, processExists: () => true, nowMs: () => late * 2, readBirth: (pid) => Promise.resolve({ pid, startedAtMs: 100 }) });
    const again = await readAgentIdentities(path);
    assert.ok(again.kind === "ok");
    assert.equal(again.records[0]?.switch?.state, "waiting");
  }
});

void test("a hand-started agent in bypass is saved as bypass under either spelling", async (t) => {
  for (const argv of [["claude", "--dangerously-skip-permissions"], ["claude", "--permission-mode", "bypassPermissions"], ["claude", "--permission-mode=bypassPermissions"]]) {
    const { path, deps } = await scratch(t, { processInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: 11,
      foreground_processes: [{ pid: 11, argv }] }) });
    await runAgentSwitch({ ...save, permissionMode: "default" }, deps);
    const read = await readAgentIdentities(path);
    assert.ok(read.kind === "ok");
    assert.equal(read.records[0]?.launchSettings?.permissionMode, "bypass");
  }
});

void test("save keeps an agent's worktree folder, and what the old mark says", async (t) => {
  const { path, agents, deps } = await scratch(t);
  agents[0] = { ...agent, foreground_cwd: "/work/tree" };
  await recordAgentIdentity(path, { cairnAgentId: "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d", herdrSession: "default", agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" }, attached: { cwd: "/old", working: true, tried: "term-0" } }, []);
  await runAgentSwitch(save, deps);
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.deepEqual(read.records[0]?.attached, { cwd: "/work", agentFolder: "/work/tree", working: true, tried: "term-0" });
});

void test("lists within a minute read the checked process's start time once, and once more at the deadline", async (t) => {
  const { deps } = await scratch(t);
  await runAgentSwitch(save, deps);
  let nowMs = 2_000;
  let reads = 0;
  const settle = { identities: deps.identities, lastReads: new Map<string, number>(), processExists: () => true, nowMs: () => nowMs,
    readBirth: (pid: number) => { reads += 1; return Promise.resolve({ pid, startedAtMs: 100 }); } };
  for (let list = 0; list < 20; list += 1, nowMs += 2_000) await settleAgentSwitches(settle);
  assert.equal(reads, 1);
  nowMs = 1_000 + SWITCH_STOP_DEADLINE_MS - 1;
  await settleAgentSwitches(settle);
  nowMs += 1;
  await settleAgentSwitches(settle);
  assert.equal(reads, 3);
});
