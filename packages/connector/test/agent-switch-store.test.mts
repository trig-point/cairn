import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  cancelAgentSwitch, readAgentIdentities, recordAgentIdentity, recordSessionRotations, resolveAgentIdentitiesPath,
  rewriteIdentityHints, saveAgentSwitch, type AgentIdentityRecord, type SavedSwitch,
} from "../src/agent-identities.ts";

const FIRST_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const SECOND_ID = "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d";
const tuple = { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" };
const launchProcess = { pid: 11, startedAtMs: 100 };

const wish: SavedSwitch = { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-1",
  terminalId: "term-1", process: launchProcess, deadlineAtMs: 900_000 };
const candidate: AgentIdentityRecord & { switch: SavedSwitch } = { cairnAgentId: FIRST_ID, herdrSession: "default", agentKind: "claude", tuple,
  lastName: "worker", lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1", launchSettings: { permissionMode: "default" },
  attached: { cwd: "/work" }, switch: wish };

async function scratchStore(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-switches-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  return resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"));
}

async function only(path: string): Promise<AgentIdentityRecord> {
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok" && read.records.length === 1, JSON.stringify(read));
  return read.records[0]!;
}

void test("a saved switch reads back whole, with a record made for an agent that had none", async (t) => {
  const path = await scratchStore(t);
  const full: SavedSwitch = { ...wish, paidKey: "key-one", endSentAtMs: 5, goneAtMs: 6, written: true, reason: "start-refused", detail: "Folder gone" };
  assert.deepEqual(await saveAgentSwitch(path, { ...candidate, switch: full }), { kind: "saved", switch: full });
  assert.deepEqual(await only(path), { ...candidate, switch: full });
});

void test("a switch reuses the conversation's record and keeps its saved settings", async (t) => {
  const path = await scratchStore(t);
  const saved = { permissionMode: "default", model: "opus" } as const;
  await recordAgentIdentity(path, { cairnAgentId: SECOND_ID, herdrSession: "default", agentKind: "claude", tuple, launchSettings: saved }, []);
  await saveAgentSwitch(path, candidate);
  const record = await only(path);
  assert.deepEqual([record.cairnAgentId, record.launchSettings, record.attached, record.switch?.id], [SECOND_ID, saved, { cwd: "/work" }, "switch-1"]);
});

void test("the same switch ID gets the saved answer, and a second open switch is refused", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, candidate);
  assert.deepEqual(await saveAgentSwitch(path, { ...candidate, switch: { ...wish, permissionMode: "default" } }), { kind: "saved", switch: wish });
  assert.deepEqual(await saveAgentSwitch(path, { ...candidate, switch: { ...wish, id: "switch-2" } }), { kind: "another-open" });
});

void test("cancel closes an open switch so that nothing starts the agent, and a second cancel dismisses it", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, candidate);
  assert.equal((await cancelAgentSwitch(path, "switch-1")).kind, "cancelled");
  const closed = await only(path);
  assert.deepEqual([closed.switch?.state, closed.switch?.reason, closed.attached], ["closed", "cancelled", undefined]);
  assert.equal((await cancelAgentSwitch(path, "switch-1")).kind, "cancelled");
  assert.equal((await only(path)).switch, undefined);
  assert.deepEqual(await cancelAgentSwitch(path, "switch-1"), { kind: "not-found" });
});

void test("cancel is refused while an end or a start can still take effect", async (t) => {
  for (const pending of [{ endSentAtMs: 5 }, { state: "starting" as const, written: true as const }]) {
    const path = await scratchStore(t);
    await saveAgentSwitch(path, { ...candidate, switch: { ...wish, ...pending } });
    assert.deepEqual(await cancelAgentSwitch(path, "switch-1"), { kind: "in-effect" });
  }
});

void test("an open switch keeps its folder and home pane when the list no longer holds the agent", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, candidate);
  await rewriteIdentityHints(path, [{ cairnAgentId: FIRST_ID, attached: null }]);
  const record = await only(path);
  assert.deepEqual([record.attached, record.lastBoundPaneId], [{ cwd: "/work" }, "w1:p1"]);
});

void test("a new conversation closes the switch in the same write", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, { ...candidate, launchId: "launch-1", launchTerminalId: "term-1", launchProcess });
  await recordSessionRotations(path, [{ cairnAgentId: FIRST_ID, fromTuple: tuple, tuple: { ...tuple, value: "session-2" },
    launchProcess, launchTerminalId: "term-1", launchId: "launch-1" }]);
  const record = await only(path);
  assert.deepEqual([record.tuple.value, record.switch?.state, record.switch?.reason], ["session-2", "closed", "conversation-changed"]);
});

void test("another conversation listed in the terminal closes the switch of an agent Cairn did not start", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, candidate);
  await rewriteIdentityHints(path, [{ cairnAgentId: FIRST_ID, attached: { cwd: "/work", otherSession: true } }]);
  assert.equal((await only(path)).switch?.reason, "conversation-changed");
});

void test("a switch that stopped after its start line was written can be cancelled", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, { ...candidate, switch: { ...wish, state: "stopped", reason: "start-unconfirmed", written: true, endSentAtMs: 5 } });
  assert.equal((await cancelAgentSwitch(path, "switch-1")).kind, "cancelled");
});
