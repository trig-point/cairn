import { renameSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AgentIdentityCache,
  deleteAgentIdentity,
  readAgentIdentities,
  recordAgentIdentity,
  registerAgentIdentity,
  relaunchAgentIdentity,
  resolveAgentIdentitiesPath,
  rewriteIdentityHints,
  type AgentIdentityRecord,
  type SavedSwitch, recordSessionRotations, saveAgentSwitch, cancelAgentSwitch,
} from "../src/agent-identities.ts";
import { stampFeedEvent } from "../src/agent-identity-binder.ts";

const FIRST_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const SECOND_ID = "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d";

function claudeRecord(cairnAgentId: string, value: string): AgentIdentityRecord {
  return {
    cairnAgentId,
    herdrSession: "default",
    agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value },
    launchPaneId: "w1:p1",
  };
}

async function scratchStore(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-identities-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  return resolveAgentIdentitiesPath(join(directory, "dispatch-roster.json"));
}

void test("a missing store reads as empty, and a written record reads back", async (t) => {
  const path = await scratchStore(t);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
  assert.deepEqual(await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), []), { kind: "recorded" });
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [claudeRecord(FIRST_ID, "session-1")] });
});

void test("re-registering in the same terminal keeps the launch process only for a matching foreground PID", async (context) => {
  const launchProcess = { pid: 11, startedAtMs: 100 };
  const record: AgentIdentityRecord = {
    ...claudeRecord(FIRST_ID, "session-1"),
    launchTerminalId: "term-1",
    launchId: "launch-1",
    launchSettings: { permissionMode: "default" },
    githubRepo: "owner/name",
    githubRepoVerified: true,
  };
  for (const [observedPid, expectedProcess] of [[11, launchProcess], [12, undefined], [undefined, undefined]] as const) {
    const path = await scratchStore(context);
    assert.deepEqual(await recordAgentIdentity(path, { ...record, launchProcess }, []), { kind: "recorded" });
    const registered = await registerAgentIdentity(path, { ...record, cairnAgentId: SECOND_ID }, [], record.launchId, observedPid);
    assert.equal(registered.cairnAgentId, FIRST_ID);
    assert.deepEqual(registered.launchProcess, expectedProcess, `foreground PID ${observedPid}`);
    assert.equal(registered.githubRepoVerified, expectedProcess === undefined ? undefined : true, `foreground PID ${observedPid}`);
    assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [registered] });
  }
});

void test("only the same launch of a conversation registered again keeps its paid key", async (context) => {
  const launchProcess = { pid: 11, startedAtMs: 1_783_000_000_000 };
  const record: AgentIdentityRecord = { ...claudeRecord(FIRST_ID, "session-1"), launchId: "launch-1", launchTerminalId: "term-1",
    launchProcess, launchSettings: { permissionMode: "default", paidKey: "work" } };
  const again = { ...record, cairnAgentId: SECOND_ID, launchSettings: { permissionMode: "default" as const } };
  for (const [observedPid, expected] of [[11, "work"], [12, undefined]] as const) {
    const path = await scratchStore(context);
    assert.deepEqual(await recordAgentIdentity(path, record, []), { kind: "recorded" });
    const registered = await registerAgentIdentity(path, again, [], record.launchId, observedPid);
    assert.equal(registered.launchSettings?.paidKey, expected, `foreground PID ${observedPid}`);
  }
});

void test("a conversation registered again in another terminal sends no repository until that launch verifies one", async (context) => {
  const path = await scratchStore(context);
  const unchecked: AgentIdentityRecord = {
    ...claudeRecord(FIRST_ID, "session-1"),
    launchTerminalId: "term-1",
    launchSettings: { permissionMode: "default" },
  };
  const first: AgentIdentityRecord = { ...unchecked, githubRepo: "owner/name", githubRepoVerified: true };
  assert.deepEqual(await recordAgentIdentity(path, first, []), { kind: "recorded" });
  const sent = async (terminalId: string) => {
    const agent = { terminal_id: terminalId, pane_id: "w1:p1", agent: "claude", agent_session: first.tuple };
    const stamped = stampFeedEvent({ event: "agent.list", agents: [agent] } as never, await readAgentIdentities(path), "default");
    assert.ok(stamped.event.event === "agent.list");
    return stamped.event.agents[0]?.github_repo;
  };
  assert.equal(await sent("term-1"), "owner/name");
  const registered = await registerAgentIdentity(path, { ...unchecked, launchTerminalId: "term-2" }, []);
  assert.equal(registered.githubRepo, "owner/name");
  assert.equal(await sent("term-2"), undefined);
  assert.deepEqual(await relaunchAgentIdentity(path, {
    cairnAgentId: FIRST_ID, tuple: first.tuple, expectedLaunchTerminalId: "term-2", expectedLaunchId: undefined,
    launch: { herdrSession: "default", launchTerminalId: "term-3", githubRepoVerified: true },
  }).then(outcome => outcome.kind), "relaunched");
  assert.equal(await sent("term-3"), "owner/name");
});

void test("a second record for the same Cairn agent ID is refused and changes nothing", async (t) => {
  const path = await scratchStore(t);
  await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), []);
  const before = await readFile(path, "utf8");
  assert.deepEqual(
    await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-2"), []),
    { kind: "id-already-recorded" },
  );
  assert.equal(await readFile(path, "utf8"), before);
});

void test("a tuple another record holds is refused", async (t) => {
  const path = await scratchStore(t);
  await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), []);
  assert.deepEqual(
    await recordAgentIdentity(path, claudeRecord(SECOND_ID, "session-1"), []),
    { kind: "session-already-listed" },
  );
});

void test("a tuple the guard's list shows on any agent, recorded or hand-started, is refused", async (t) => {
  const path = await scratchStore(t);
  assert.deepEqual(
    await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), [
      { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" },
    ]),
    { kind: "session-already-listed" },
  );
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
});

for (const [label, contents] of [
  ["text that is not JSON", "{"],
  ["an unknown version", JSON.stringify({ version: 2, records: {} })],
  ["a record under a key that is not a Cairn agent ID", JSON.stringify({ version: 1, records: { "not-an-id": {} } })],
  ["a record missing its tuple", JSON.stringify({ version: 1, records: { [FIRST_ID]: { herdrSession: "default", agentKind: "claude" } } })],
] as const) {
  void test(`a store holding ${label} is unreadable and is never overwritten`, async (t) => {
    const path = await scratchStore(t);
    await writeFile(path, contents);
    const read = await readAgentIdentities(path);
    assert.equal(read.kind, "unreadable");
    const outcome = await recordAgentIdentity(path, claudeRecord(SECOND_ID, "session-9"), []);
    assert.equal(outcome.kind, "store-unreadable");
    // Test contract corrected because: a queued write that could skip in silence was taken to be in the store.
    await assert.rejects(rewriteIdentityHints(path, [{ cairnAgentId: FIRST_ID, lastBoundTerminalId: "t", lastBoundPaneId: "p" }]), /unreadable/u);
    assert.equal(await deleteAgentIdentity(path, FIRST_ID), false);
    assert.equal(await readFile(path, "utf8"), contents);
  });
}

void test("delete removes only the named record", async (t) => {
  const path = await scratchStore(t);
  await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), []);
  await recordAgentIdentity(path, claudeRecord(SECOND_ID, "session-2"), []);
  assert.equal(await deleteAgentIdentity(path, FIRST_ID), true);
  assert.equal(await deleteAgentIdentity(path, FIRST_ID), false);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [claudeRecord(SECOND_ID, "session-2")] });
});

void test("hint rewrites change display fields only and skip a record that has gone", async (t) => {
  const path = await scratchStore(t);
  await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), []);
  await rewriteIdentityHints(path, [
    { cairnAgentId: FIRST_ID, lastBoundTerminalId: "term-2", lastBoundPaneId: "w1:p1", lastName: "lane-a" },
    { cairnAgentId: SECOND_ID, lastBoundTerminalId: "term-9", lastBoundPaneId: "w9:p9" },
  ]);
  assert.deepEqual(await readAgentIdentities(path), {
    kind: "ok",
    records: [{ ...claudeRecord(FIRST_ID, "session-1"), lastBoundTerminalId: "term-2", lastBoundPaneId: "w1:p1", lastName: "lane-a" }],
  });
});

void test("the binder's cache sees a record another writer adds, and an unreadable store", async (t) => {
  const path = await scratchStore(t);
  const diagnostics: string[] = [];
  const cache = new AgentIdentityCache(path, (message) => diagnostics.push(message));
  assert.deepEqual(cache.current(), { kind: "ok", records: [] });
  await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), []);
  assert.deepEqual(cache.current(), { kind: "ok", records: [claudeRecord(FIRST_ID, "session-1")] });
  await writeFile(path, "{ broken");
  assert.equal(cache.current().kind, "unreadable");
  assert.equal(cache.current().kind, "unreadable");
  assert.equal(diagnostics.length, 1, "one diagnostic per distinct failure, not one per list");
});

void test("a bypass record keeps its permission mode and launch terminal through a write and a read", async (t) => {
  const path = await scratchStore(t);
  const bypass: AgentIdentityRecord = { ...claudeRecord(FIRST_ID, "session-1"), launchTerminalId: "term-1", permissionMode: "bypass" };
  assert.deepEqual(await recordAgentIdentity(path, bypass, []), { kind: "recorded" });
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [bypass] });
});

void test("a record with an unknown permission mode makes the store unreadable, like any malformed field", async (t) => {
  const path = await scratchStore(t);
  await writeFile(path, JSON.stringify({
    version: 1,
    records: {
      [FIRST_ID]: {
        herdrSession: "default",
        agentKind: "claude",
        tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" },
        permissionMode: "yolo",
      },
    },
  }), "utf8");
  assert.equal((await readAgentIdentities(path)).kind, "unreadable");
});

void test("a record whose launch terminal is not text makes the store unreadable", async (t) => {
  const path = await scratchStore(t);
  for (const launchTerminalId of [42, ""]) {
    await writeFile(path, JSON.stringify({
      version: 1,
      records: {
        [FIRST_ID]: {
          herdrSession: "default",
          agentKind: "claude",
          tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" },
          launchTerminalId,
          permissionMode: "bypass",
        },
      },
    }), "utf8");
    assert.equal((await readAgentIdentities(path)).kind, "unreadable", JSON.stringify(launchTerminalId));
  }
});

void test("a Windows rename refused once is tried again and lands in the same store", async (context) => {
  const path = await scratchStore(context);
  await recordAgentIdentity(path, claudeRecord(FIRST_ID, "session-1"), []);
  const { tuple } = claudeRecord(FIRST_ID, "session-1");
  let renames = 0;
  const outcome = await relaunchAgentIdentity(path, { cairnAgentId: FIRST_ID, tuple, expectedLaunchTerminalId: undefined,
    expectedLaunchId: undefined, launch: { herdrSession: "default", launchId: "second" } }, {
    platform: "win32",
    wait: () => Promise.resolve(),
    renameFile: (source, target) => {
      if (++renames === 1) throw Object.assign(new Error("held open"), { code: "EPERM" });
      renameSync(source, target);
    },
  });
  assert.equal(outcome.kind, "relaunched");
  assert.equal(renames, 2);
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok");
  assert.equal(read.records[0]?.launchId, "second");
});

const switchTuple = { agent: "claude", source: "herdr:claude", kind: "id", value: "session-1" };
const launchProcess = { pid: 11, startedAtMs: 100 };

const wish: SavedSwitch = { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: "session-1",
  home: { paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }, process: launchProcess, deadlineAtMs: 900_000 };
const switchCandidate: AgentIdentityRecord & { switch: SavedSwitch } = { cairnAgentId: FIRST_ID, herdrSession: "default", agentKind: "claude", tuple: switchTuple,
  lastName: "worker", lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1", launchSettings: { permissionMode: "default" },
  switch: wish };

async function only(path: string): Promise<AgentIdentityRecord> {
  const read = await readAgentIdentities(path);
  assert.ok(read.kind === "ok" && read.records.length === 1, JSON.stringify(read));
  return read.records[0]!;
}

void test("a saved switch reads back whole, with a record made for an agent that had none", async (t) => {
  const path = await scratchStore(t);
  const full: SavedSwitch = { ...wish, paidKey: "key-one", endSentAtMs: 5, goneAtMs: 6, written: true, reason: "start-refused", detail: "Folder gone" };
  assert.deepEqual(await saveAgentSwitch(path, { ...switchCandidate, switch: full }), { kind: "saved", switch: full });
  assert.deepEqual(await only(path), { ...switchCandidate, switch: full });
});

void test("a switch reuses the conversation's record and keeps its saved settings", async (t) => {
  const path = await scratchStore(t);
  const saved = { permissionMode: "default", model: "opus" } as const;
  await recordAgentIdentity(path, { cairnAgentId: SECOND_ID, herdrSession: "default", agentKind: "claude", tuple: switchTuple, launchSettings: saved }, []);
  await saveAgentSwitch(path, switchCandidate);
  const record = await only(path);
  assert.deepEqual([record.cairnAgentId, record.launchSettings, record.attached, record.switch?.id], [SECOND_ID, saved, undefined, "switch-1"]);
});

void test("the same switch ID gets the saved answer, and a second open switch is refused", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, switchCandidate);
  assert.deepEqual(await saveAgentSwitch(path, { ...switchCandidate, switch: { ...wish, permissionMode: "default" } }), { kind: "saved", switch: wish });
  assert.deepEqual(await saveAgentSwitch(path, { ...switchCandidate, switch: { ...wish, id: "switch-2" } }), { kind: "another-open" });
});

void test("cancel closes an open switch and leaves the restore mark, and a second cancel dismisses it", async (t) => {
  const path = await scratchStore(t);
  await recordAgentIdentity(path, { ...switchCandidate, switch: undefined, attached: { cwd: "/work" } } as unknown as AgentIdentityRecord, []);
  await saveAgentSwitch(path, switchCandidate);
  assert.equal((await cancelAgentSwitch(path, "switch-1")).kind, "cancelled");
  const closed = await only(path);
  assert.deepEqual([closed.switch?.state, closed.switch?.reason, closed.attached], ["closed", "cancelled", { cwd: "/work" }]);
  assert.equal((await cancelAgentSwitch(path, "switch-1")).kind, "cancelled");
  assert.equal((await only(path)).switch, undefined);
  assert.deepEqual(await cancelAgentSwitch(path, "switch-1"), { kind: "not-found" });
});

void test("cancel is refused while an end or a start can still take effect", async (t) => {
  for (const pending of [{ endSentAtMs: 5 }, { state: "starting" as const, written: true as const }]) {
    const path = await scratchStore(t);
    await saveAgentSwitch(path, { ...switchCandidate, switch: { ...wish, ...pending } });
    assert.deepEqual(await cancelAgentSwitch(path, "switch-1"), { kind: "in-effect" });
  }
});

void test("a new conversation closes the switch in the same write", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, { ...switchCandidate, launchId: "launch-1", launchTerminalId: "term-1", launchProcess });
  await recordSessionRotations(path, [{ cairnAgentId: FIRST_ID, fromTuple: switchTuple, tuple: { ...switchTuple, value: "session-2" },
    launchProcess, launchTerminalId: "term-1", launchId: "launch-1", judgedSwitch: wish.id }]);
  const record = await only(path);
  assert.deepEqual([record.tuple.value, record.switch?.state, record.switch?.reason], ["session-2", "closed", "conversation-changed"]);
});

void test("a move judged on a switch that has since gone leaves the newer one open", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, { ...switchCandidate, launchId: "launch-1", launchTerminalId: "term-1", launchProcess,
    switch: { ...wish, id: "switch-2" } });
  for (const judgedSwitch of [null, "switch-1"]) {
    await recordSessionRotations(path, [{ cairnAgentId: FIRST_ID, fromTuple: switchTuple, tuple: { ...switchTuple, value: "session-2" },
      launchProcess, launchTerminalId: "term-1", launchId: "launch-1", judgedSwitch }]);
  }
  const record = await only(path);
  assert.deepEqual([record.tuple.value, record.switch?.id, record.switch?.state], [switchTuple.value, "switch-2", "waiting"]);
});

void test("a save for a conversation whose record went, or a caller that stopped waiting, writes nothing", async (t) => {
  const path = await scratchStore(t);
  assert.deepEqual(await saveAgentSwitch(path, switchCandidate, { hadRecord: true }), { kind: "conversation-changed" });
  await assert.rejects(saveAgentSwitch(path, switchCandidate, { assertWanted: () => { throw new Error("too late"); } }), /too late/u);
  assert.deepEqual(await readAgentIdentities(path), { kind: "ok", records: [] });
});

void test("a switch that stopped after its start line was written can be cancelled", async (t) => {
  const path = await scratchStore(t);
  await saveAgentSwitch(path, { ...switchCandidate, switch: { ...wish, state: "stopped", reason: "start-unconfirmed", written: true, endSentAtMs: 5 } });
  assert.equal((await cancelAgentSwitch(path, "switch-1")).kind, "cancelled");
});

void test("registerAgentIdentity preserves hiddenSkills on refresh and omits empty lists", async (t) => {
  const path = await scratchStore(t);
  const candidate: AgentIdentityRecord = {
    ...claudeRecord(FIRST_ID, "session-1"),
    launchTerminalId: "term-1",
    launchId: "launch-1",
    launchSettings: { permissionMode: "default", agentRole: "lane" },
  };
  const initial: AgentIdentityRecord = { ...candidate, hiddenSkills: ["alpha-skill"] };
  assert.deepEqual(await recordAgentIdentity(path, initial, []), { kind: "recorded" });
  const refreshed = await registerAgentIdentity(path, candidate, [], "launch-1");
  assert.deepEqual(refreshed.hiddenSkills, ["alpha-skill"]);
  assert.deepEqual((await readAgentIdentities(path)), { kind: "ok", records: [refreshed] });

  const emptyPath = await scratchStore(t);
  assert.deepEqual(await recordAgentIdentity(emptyPath, { ...candidate, hiddenSkills: [] }, []), { kind: "recorded" });
  const rawStored = JSON.parse(await readFile(emptyPath, "utf8")) as { records: Record<string, Record<string, unknown>> };
  assert.equal(Object.hasOwn(rawStored.records[FIRST_ID]!, "hiddenSkills"), false);
  const parsedRead = await readAgentIdentities(emptyPath);
  assert.equal(parsedRead.kind, "ok");
  assert.equal(Object.hasOwn(parsedRead.records[0]!, "hiddenSkills"), false);

  const quotedPath = await scratchStore(t);
  assert.deepEqual(await recordAgentIdentity(quotedPath, initial, []), { kind: "recorded" });
  const withSmartQuote = await readFile(quotedPath, "utf8");
  await writeFile(quotedPath, withSmartQuote.replace("alpha-skill", "bad\\u2019skill"));
  assert.equal((await readAgentIdentities(quotedPath)).kind, "unreadable");
});

void test("Muse rotation saves the new conversation and clears the away mark in the same write", async (context) => {
  const path = await scratchStore(context);
  const fromTuple = { agent: "muse", source: "herdr:muse", kind: "id", value: "01a2b7ab-ba3f-7e12-a717-10302d75fe46" };
  const tuple = { ...fromTuple, value: "01a2b7ac-9104-7b20-8901-1bdac5ecd239" };
  await recordAgentIdentity(path, { ...claudeRecord(FIRST_ID, fromTuple.value), agentKind: "muse", tuple: fromTuple,
    launchTerminalId: "term-1", launchProcess, attached: { cwd: "/work", otherSession: true } }, []);
  await recordSessionRotations(path, [{ cairnAgentId: FIRST_ID, fromTuple, tuple, launchProcess,
    launchTerminalId: "term-1", launchId: undefined, judgedSwitch: null, heldNow: () => tuple.value }]);
  const resumed = await only(path);
  assert.deepEqual(resumed.tuple, tuple);
  assert.deepEqual(resumed.attached, { cwd: "/work" });
});
