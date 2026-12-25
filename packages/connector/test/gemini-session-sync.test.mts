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
    takes: true, startedAtMs: 1, folder: 1, restartOnRecord: false, summaries: 1, lockReadThrows: false,
  };
  const calls: string[] = [];
  const sync = new GeminiSessionSync({
    foreground: (): Promise<GeminiForeground> => Promise.resolve({ terminalId: "term-1", workspaceId: "w1", session: state.listed,
      pid: 11, startedAtMs: state.startedAtMs, info: {} }),
    readHeld: () => {
      calls.push("read");
      return state.lockReadThrows ? Promise.reject(new Error("presence unreadable")) : Promise.resolve(new Map([[11, state.held]]));
    },
    saved: () => state.saved,
    record: (_pane, conversation) => {
      calls.push(`record ${conversation}`);
      if (state.restartOnRecord) state.startedAtMs += 1;
      return state.routed;
    },
    report: (_paneId, conversation) => {
      calls.push(`report ${conversation}`);
      if (state.takes) state.listed = conversation;
      return Promise.resolve();
    },
    refresh: () => { calls.push("refresh"); },
    folderStamp: () => String(state.folder),
    summariesStamp: () => String(state.summaries),
    onDiagnostic: () => {},
  });
  const list = async () => {
    calls.length = 0;
    await sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: state.listed }]);
    return [...calls];
  };
  const cleared = () => { state.held = { conversation: SECOND }; state.folder += 1; };
  return { state, sync, list, cleared };
}

void test("a cleared agent's conversation is recorded on its route before Herdr hears of it", async () => {
  const { sync, list, cleared } = pane();
  assert.deepEqual(await list(), ["read"]);
  assert.equal(sync.proven("term-1", FIRST), true);
  cleared();
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
  assert.equal(sync.proven("term-1", SECOND), true);
  assert.equal(sync.proven("term-1", FIRST), false);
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
  assert.deepEqual(await list(), ["read"]);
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
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("no lock, a failed reading, a changed process and an unrouted agy report nothing", async () => {
  for (const [name, arrange] of [
    ["no lock", (state: ReturnType<typeof pane>["state"]) => { state.held = "none"; }],
    ["failed", (state: ReturnType<typeof pane>["state"]) => { state.held = "unknown"; }],
    ["restarted", (state: ReturnType<typeof pane>["state"]) => { state.restartOnRecord = true; }],
    ["unrouted", (state: ReturnType<typeof pane>["state"]) => { state.routed = false; }],
  ] as const) {
    const { state, list, cleared } = pane();
    await list();
    cleared();
    arrange(state);
    const calls = await list();
    assert.equal(calls.some((call) => call.startsWith("report")), false, name);
  }
});

void test("a route that cannot be recorded without the daemon's identity is an error, so it is tried again", () => {
  const pane = { paneId: "w1:p1", terminalId: "term-1", workspaceId: "w1", session: FIRST, pid: 11, startedAtMs: 1, info: {} };
  const attempts = { geminiGatewayLane: () => undefined, recordGeminiGatewayConversation: () => true };
  assert.throws(() => recordGeminiRoute(attempts, undefined, pane, SECOND), /identity/u);
  assert.equal(recordGeminiRoute(attempts, "daemon", pane, SECOND), true);
  assert.equal(recordGeminiRoute(undefined, undefined, pane, SECOND), true);
});

void test("a report Herdr ignored is sent again on the next list", async () => {
  const { state, list, cleared } = pane();
  await list();
  cleared();
  state.takes = false;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`]);
  state.takes = true;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a conversation is saved once agy's database holds a step for it, and an unreadable database says not saved once", async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-saved-"));
  const diagnoses: string[] = [];
  const saved = savedGeminiConversations(geminiHome, (message) => { diagnoses.push(message); });
  try {
    assert.equal(saved(FIRST), false);
    assert.equal(saved(FIRST), false);
    assert.equal(diagnoses.length, 1);
    const database = new DatabaseSync(join(geminiHome, "conversation_summaries.db"));
    database.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, step_count integer)");
    database.prepare("INSERT INTO conversation_summaries VALUES (?, 2), (?, 0)").run(FIRST, SECOND);
    database.close();
    assert.deepEqual([saved(FIRST), saved(SECOND)], [true, false]);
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
