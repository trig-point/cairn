import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { HeldConversation } from "../src/gemini-lock.ts";
import { geminiFolderStamp, GeminiSessionSync, recordGeminiRoute, savedGeminiConversations, type GeminiForeground } from "../src/gemini-session-sync.ts";

const FIRST = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
const SECOND = "7d3f1a20-0c9e-4b7a-9d51-3f2a8c6e1b04";

/** One agy pane as Herdr, the system and agy's database would show it. */
function pane() {
  const state = {
    listed: FIRST as string | undefined, held: { conversation: FIRST } as HeldConversation, saved: true, routed: true,
    takes: true, startedAtMs: 1, terminalId: "term-1", pid: 11, folder: 1, restartAfterRead: false, summaries: 1, lockReadThrows: false,
    busy: false, inFront: true, looks: 0, diagnoses: 0,
  };
  const calls: string[] = [];
  const herdr = { name: undefined as string | undefined, refusesRename: false, swaps: "" as "" | "start" | "terminal" | "pid" | "conversation", setByPerson: false, reportThrows: false, renamesTo: undefined as string | undefined };
  const sync = new GeminiSessionSync({
    foreground: (): Promise<GeminiForeground | undefined> => {
      state.looks += 1;
      return Promise.resolve(state.inFront ? { terminalId: state.terminalId, workspaceId: "w1", session: state.listed,
        pid: state.pid, startedAtMs: state.startedAtMs, info: {} } : undefined);
    },
    readHeld: () => {
      calls.push("read");
      if (state.restartAfterRead) state.startedAtMs += 1;
      return state.lockReadThrows ? Promise.reject(new Error("presence unreadable")) : Promise.resolve(new Map([[11, state.held]]));
    },
    saved: () => state.busy ? undefined : new Set(state.saved ? [FIRST, SECOND] : []),
    record: (_pane, conversation) => {
      calls.push(`record ${conversation}`);
      return Promise.resolve(state.routed);
    },
    report: (_paneId, conversation) => {
      calls.push(`report ${conversation}`);
      if (state.takes) state.listed = conversation;
      // Herdr drops the name when the conversation changes.
      if (state.takes) herdr.name = herdr.setByPerson ? "theirs" : undefined;
      if (herdr.swaps === "start") state.startedAtMs += 1;
      if (herdr.swaps === "terminal") state.terminalId = "term-2";
      if (herdr.swaps === "pid") state.pid = 12;
      if (herdr.swaps === "conversation") state.listed = FIRST;
      return herdr.reportThrows ? Promise.reject(new Error("socket closed")) : Promise.resolve();
    },
    listedName: () => Promise.resolve(herdr.name),
    rename: (_paneId, name) => {
      calls.push(`rename ${name}`);
      if (herdr.refusesRename) return Promise.reject(new Error("agent_name_taken"));
      herdr.name = herdr.renamesTo ?? name;
      return Promise.resolve();
    },
    refresh: () => { calls.push("refresh"); },
    folderStamp: () => String(state.folder),
    summariesStamp: () => String(state.summaries),
    onDiagnostic: () => { state.diagnoses += 1; },
  });
  const list = async () => {
    calls.length = 0;
    await sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: state.listed }]);
    return [...calls];
  };
  const cleared = () => { state.held = { conversation: SECOND }; state.folder += 1; };
  return { state, sync, list, cleared, herdr };
}

void test("a cleared agent's conversation is recorded on its route before Herdr hears of it", async () => {
  const { sync, list, cleared } = pane();
  // The listed conversation has its route remembered too.
  assert.deepEqual(await list(), ["read", "refresh", `record ${FIRST}`]);
  assert.equal(sync.proven("term-1", FIRST), true);
  cleared();
  assert.deepEqual(await list(), ["read", "refresh", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
  assert.equal(sync.proven("term-1", SECOND), true);
  assert.equal(sync.proven("term-1", FIRST), false);
});

void test("a report of another conversation leaves the agent under its name", async () => {
  for (const [row, set, after, renames, diagnoses] of [
    ["kept", {}, "gem", 1, 0], ["none listed", { name: undefined }, undefined, 0, 0], ["rename refused", { refusesRename: true }, undefined, 1, 1],
    ["another process in front", { swaps: "start" }, undefined, 0, 1], ["another terminal", { swaps: "terminal" }, undefined, 0, 1],
    ["another PID", { swaps: "pid" }, undefined, 0, 1], ["another conversation listed", { swaps: "conversation" }, undefined, 0, 1], ["a name set meanwhile", { setByPerson: true }, "theirs", 0, 0],
    ["the report threw", { reportThrows: true }, "gem", 1, 1], ["the listing shows another name", { renamesTo: "other" }, "other", 1, 1],
  ] as const) {
    const { state, list, cleared, herdr } = pane();
    Object.assign(herdr, { name: "gem" }, set);
    await list();
    cleared();
    const calls = await list();
    assert.deepEqual([herdr.name, calls.filter((call) => call.startsWith("rename")).length, state.diagnoses, state.listed], [after, renames, diagnoses, row === "another conversation listed" ? FIRST : SECOND], row);
  }
});

void test("an idle agy pane reads no lock after it was read once", async () => {
  const { sync, list } = pane();
  await list();
  assert.deepEqual(await list(), []);
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read"]);
});

void test("an unsaved conversation is reported only at a later status change that finds it saved", async () => {
  const { state, sync, list, cleared } = pane();
  await list();
  state.saved = false;
  cleared();
  assert.deepEqual(await list(), ["read", "refresh"]);
  assert.deepEqual(await list(), [], "not looked at again on every list");
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read"], "the first message's status change can still find no step");
  state.saved = true;
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a row agy saves after the last status change is found when its database changes", async () => {
  const { state, list, cleared } = pane();
  await list();
  state.saved = false;
  cleared();
  await list();
  state.summaries += 1;
  assert.deepEqual(await list(), [], "a write that saved nothing reads no lock");
  state.saved = true;
  assert.deepEqual(await list(), [], "an unchanged database is not asked again");
  state.summaries += 1;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a lock reading that throws is made again on the next list", async () => {
  const { state, list, cleared } = pane();
  await list();
  cleared();
  state.lockReadThrows = true;
  assert.deepEqual(await list(), ["read"]);
  state.lockReadThrows = false;
  assert.deepEqual(await list(), ["read", "refresh", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("no lock, a failed reading, a changed process and an unrouted agy report nothing", async () => {
  for (const [name, arrange] of [
    ["no lock", (state: ReturnType<typeof pane>["state"]) => { state.held = "none"; }],
    ["failed", (state: ReturnType<typeof pane>["state"]) => { state.held = "unknown"; }],
    ["restarted", (state: ReturnType<typeof pane>["state"]) => { state.restartAfterRead = true; }],
    ["unrouted", (state: ReturnType<typeof pane>["state"]) => { state.routed = false; }],
  ] as const) {
    const { state, list, cleared } = pane();
    await list();
    cleared();
    arrange(state);
    const calls = await list();
    assert.equal(calls.some((call) => call.startsWith("report")), false, name);
    if (name === "restarted") assert.equal(calls.some((call) => call.startsWith("record")), false, "read again before the route is recorded");
  }
});

void test("a route that cannot be recorded without the daemon's identity is an error, so it is tried again", async () => {
  const pane = { paneId: "w1:p1", terminalId: "term-1", workspaceId: "w1", session: FIRST, pid: 11, startedAtMs: 1, info: {} };
  const attempts = { geminiTerminalLane: () => undefined, recordGeminiGatewayConversation: () => true, rememberOwnGeminiConversation: () => true };
  const mark = (gateway: boolean | undefined) => () => Promise.resolve(gateway);
  await assert.rejects(recordGeminiRoute(attempts, undefined, pane, SECOND, mark(false)), /identity/u);
  assert.equal(await recordGeminiRoute(attempts, "daemon", pane, SECOND, mark(false)), true);
  assert.equal(await recordGeminiRoute(attempts, "daemon", pane, SECOND, mark(true)), false, "a gateway agy with no lane has no route");
  await assert.rejects(recordGeminiRoute(attempts, "daemon", pane, SECOND, mark(undefined)), /environment/u);
  assert.equal(await recordGeminiRoute(undefined, undefined, pane, SECOND, mark(false)), true);
});

void test("a busy database has the pane looked at again", async () => {
  const { state, list, cleared } = pane();
  await list();
  state.busy = true;
  cleared();
  assert.deepEqual(await list(), ["read", "refresh"]);
  state.busy = false;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a new daemon generation drops the lock proofs and pane states", async () => {
  const { sync, list } = pane();
  await list();
  sync.reset();
  assert.equal(sync.proven("term-1", FIRST), false);
  assert.deepEqual(await list(), ["read", "refresh", `record ${FIRST}`]);
});

void test("a pane listed as agy with no agy in front stops being looked at", async () => {
  const { state, list } = pane();
  state.inFront = false;
  for (let lists = 0; lists < 8; lists += 1) await list();
  const looks = state.looks;
  await list();
  assert.equal(state.looks, looks);
});

void test("a lock proof is dropped when the pane has no agy in front", async () => {
  const { state, sync, list } = pane();
  await list();
  state.inFront = false;
  sync.statusChanged("w1:p1");
  await list();
  assert.equal(sync.proven("term-1", FIRST), false);
});

void test("a lock reading that keeps failing is diagnosed once", async () => {
  const { state, list, cleared } = pane();
  await list();
  cleared();
  state.lockReadThrows = true;
  await list();
  await list();
  assert.equal(state.diagnoses, 1);
});

void test("a listed conversation whose route could not be recorded is asked again", async () => {
  const { state, sync, list } = pane();
  state.routed = false;
  assert.deepEqual(await list(), ["read", "refresh", `record ${FIRST}`]);
  state.routed = true;
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read", `record ${FIRST}`]);
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read"], "a recorded route is not asked again");
  assert.equal(state.diagnoses, 1);
});

void test("a report Herdr ignored is sent again on the next list", async () => {
  const { state, list, cleared } = pane();
  await list();
  cleared();
  state.takes = false;
  assert.deepEqual(await list(), ["read", "refresh", `record ${SECOND}`, `report ${SECOND}`]);
  state.takes = true;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a conversation is saved once agy's database holds a step for it, and an unreadable database is diagnosed once", async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-saved-"));
  const diagnoses: string[] = [];
  const saved = savedGeminiConversations(geminiHome, (message) => { diagnoses.push(message); });
  try {
    assert.equal(saved(), undefined, "a database that is not there was not read");
    assert.equal(saved(), undefined);
    assert.equal(diagnoses.length, 1);
    const database = new DatabaseSync(join(geminiHome, "conversation_summaries.db"));
    database.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, step_count integer)");
    database.prepare("INSERT INTO conversation_summaries VALUES (?, 2), (?, 0)").run(FIRST, SECOND);
    database.close();
    assert.deepEqual([...saved() ?? []], [FIRST]);
    const writer = new DatabaseSync(join(geminiHome, "conversation_summaries.db"));
    writer.exec("BEGIN EXCLUSIVE");
    assert.equal(saved(), undefined, "a busy database is not an unsaved conversation");
    writer.close();
    assert.equal(diagnoses.length, 1);
  } finally {
    await rm(geminiHome, { recursive: true, force: true });
  }
});

void test("the stamp changes for a new lock file and for a resume that only rewrites agy's last conversations", async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-stamp-"));
  try {
    const missing = geminiFolderStamp(geminiHome);
    await mkdir(join(geminiHome, "presence"));
    const locked = geminiFolderStamp(geminiHome);
    await mkdir(join(geminiHome, "cache"));
    await writeFile(join(geminiHome, "cache", "last_conversations.json"), "{}");
    assert.equal(new Set([missing, locked, geminiFolderStamp(geminiHome)]).size, 3);
  } finally {
    await rm(geminiHome, { recursive: true, force: true });
  }
});

void test("a fresh list is asked for as soon as the held conversation changes, reported or not", async () => {
  for (const [name, set] of [["first read", {}], ["unsaved", { saved: false }], ["refused", { routed: false }]] as const) {
    const { state, list, cleared } = pane();
    if (name !== "first read") { await list(); cleared(); Object.assign(state, set); }
    assert.deepEqual((await list()).slice(0, 2), ["read", "refresh"], name);
  }
});

void test("an agy in front that holds no conversation is told apart from one not read", async () => {
  const { state, sync, list } = pane();
  state.held = "none";
  const told: (string | null | undefined)[] = [];
  for (let reading = 0; reading < 5; reading += 1) {
    await list();
    told.push(sync.heldNow().get("term-1"));
  }
  assert.deepEqual(told, [undefined, undefined, undefined, undefined, null]);
});

void test("a read that fails says nothing to the record, and keeps the proof", async () => {
  for (const [row, fail] of [["locks", { lockReadThrows: true }], ["unknown", { held: "unknown" as const }]] as const) {
    const { state, sync, list } = pane();
    await list();
    Object.assign(state, fail);
    state.folder += 1;
    await list();
    assert.deepEqual([sync.heldNow().has("term-1"), sync.proven("term-1", FIRST), sync.lastHeld("term-1")], [false, true, FIRST], row);
    Object.assign(state, { lockReadThrows: false, held: { conversation: FIRST } });
    await list();
    assert.equal(sync.heldNow().get("term-1"), FIRST, row);
  }
});

void test("an agy resumed by hand after a quit is read again when its first reading holds nothing", async () => {
  const { state, sync, list } = pane();
  await list();
  state.inFront = false;
  sync.statusChanged("w1:p1");
  await list();
  Object.assign(state, { inFront: true, held: "none" });
  sync.statusChanged("w1:p1");
  await list();
  assert.equal(sync.heldNow().get("term-1"), null);
  // The lock appears, and nothing else happens in the pane.
  state.held = { conversation: FIRST };
  await list();
  assert.equal(sync.heldNow().get("term-1"), FIRST);
});

void test("the start of the agy holding a conversation is known once its lock was read", async () => {
  const { state, sync, list } = pane();
  state.startedAtMs = 42;
  assert.equal(sync.startedAt(FIRST), undefined);
  await list();
  assert.deepEqual([sync.startedAt(FIRST), sync.startedAt(SECOND)], [42, undefined]);
  sync.reset();
  assert.equal(sync.startedAt(FIRST), undefined);
});

void test("the start of an agy that has ended is forgotten", async () => {
  const { sync, list } = pane();
  await list();
  await sync.observe([]);
  assert.equal(sync.startedAt(FIRST), undefined);
});

void test("a conversation reopened in another terminal keeps its start across later lists", async () => {
  const { state, sync, list } = pane();
  await list();
  await sync.observe([]);
  state.terminalId = "term-2";
  state.startedAtMs = 42;
  state.folder += 1;
  for (let turn = 0; turn < 2; turn += 1) await sync.observe([{ paneId: "w1:p2", terminalId: "term-2", session: state.listed }]);
  assert.equal(sync.startedAt(FIRST), 42);
});
