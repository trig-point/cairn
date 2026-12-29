import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import {
  AGENT_MESSAGE_LIMITS, AGENT_MESSAGE_MOVES, AgentMessageStore, type AgentMessageMove, type AgentMessageState, type NewAgentMessage,
} from "../src/agent-message-store.ts";

const message = (id: string, more: Partial<NewAgentMessage> = {}): NewAgentMessage => ({ id, senderKey: "m5:p1", written: "orch@jetragon",
  question: false, text: "DONE", targetKey: "jetragon:agent-1", sender: { name: "lane" }, target: { node: "jetragon" }, ...more });

function opened(context: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "agent-messages-"));
  const path = join(folder, "messages.sqlite");
  const stores: AgentMessageStore[] = [];
  const open = () => { const store = new AgentMessageStore(path, () => 1_000); stores.push(store); return store; };
  context.after(() => {
    for (const store of stores) try { store.close(); } catch (error) { assert.match(String(error), /not open/u); }
    rmSync(folder, { recursive: true, force: true });
  });
  return { path, open };
}

/** Written out by hand: where each move may start, where it ends and whether the text is left. */
const moves: Record<AgentMessageMove, readonly [AgentMessageState, AgentMessageState, boolean]> = {
  attempt: ["held", "trying", true],
  untyped: ["trying", "held", true],
  unproven: ["trying", "unconfirmed", false],
  proven: ["trying", "delivered", false],
  posted: ["held", "delivered", false],
  abandon: ["held", "given-up", false],
};
/** How a saved message gets into each standing. `lost` is a try that ended unproven. */
const standings: Record<string, readonly AgentMessageMove[]> = {
  held: [], trying: ["attempt"], lost: ["attempt", "unproven"], delivered: ["posted"], "given-up": ["abandon"],
};
const allowed: Record<AgentMessageMove, readonly string[]> = {
  attempt: ["held"], untyped: ["trying"], unproven: ["trying", "lost"], proven: ["trying", "lost"],
  posted: ["held"], abandon: ["held"],
};

void test("each move changes a message only from where it starts, and the state survives a restart", (context) => {
  assert.deepEqual(Object.keys(AGENT_MESSAGE_MOVES).toSorted(), Object.keys(moves).toSorted());
  const { open } = opened(context);
  let store = open();
  for (const [name, [from, to, keepsText]] of Object.entries(moves) as [AgentMessageMove, (typeof moves)[AgentMessageMove]][]) {
    for (const [standing, path] of Object.entries(standings)) {
      const id = `${name}-${standing}`;
      store.accept(message(id, { targetKey: id }));
      for (const step of path) assert.equal(store.move(id, step), true, `${id} setup ${step}`);
      const before = store.answered(message(id));
      const may = allowed[name].includes(standing);
      assert.equal(store.move(id, name, { reason: "why" }), may, id);
      store.close();
      store = open();
      assert.deepEqual(store.answered(message(id)), may ? { kind: "saved", state: to, reason: "why" } : before, id);
      if (may) assert.equal(store.open().some((each) => each.id === id), keepsText, `${id} text from ${from}`);
    }
  }
});

void test("a repeated ID answers from the saved state, and anything changed is refused", (context) => {
  const store = opened(context).open();
  assert.deepEqual(store.accept(message("a")), { kind: "held" });
  store.move("a", "attempt");
  store.move("a", "proven");
  const saved = { kind: "saved", state: "delivered", reason: undefined };
  assert.deepEqual(store.accept(message("a")), saved);
  // A row that is gone names no target.
  assert.deepEqual(store.targetOf("purged"), {});
  // The target and sender are looked up again on a repeat, and may read differently by then.
  assert.deepEqual(store.answered(message("a", { targetKey: "moved", sender: {}, target: {} })), saved);
  for (const changed of [{ senderKey: "m5:p2" }, { written: "--parent" }, { text: "DONE." }, { question: true }]) {
    assert.deepEqual(store.accept(message("a", changed)), { kind: "differs", sameSender: !("senderKey" in changed) }, JSON.stringify(changed));
  }
});

void test("a notice is saved with the move it tells of, once, and counts against no limit", (context) => {
  const store = opened(context).open();
  for (let index = 0; index < AGENT_MESSAGE_LIMITS.perTarget; index += 1) store.accept(message(`m${String(index)}`));
  assert.equal(store.accept(message("over")).kind, "full");
  // A sender is owed a line only once told "pending".
  store.toldPending("m0");
  assert.equal(store.move("m0", "abandon", { notice: message("notice") }), true);
  assert.equal(store.move("m0", "abandon", { notice: message("second") }), false);
  assert.deepEqual(store.open().filter((each) => each.notice).map((each) => each.id), ["notice"]);
  assert.deepEqual(store.accept(message("next")), { kind: "held" });
  store.toldPending("m1");
  assert.deepEqual(store.open().filter((each) => each.toldPending).map((each) => each.id), ["m1"]);
});

void test("the limits over all targets hold for the count and for the bytes", (context) => {
  for (const [text, fits] of [["x", AGENT_MESSAGE_LIMITS.count], ["é".repeat(40_000), Math.floor(AGENT_MESSAGE_LIMITS.bytes / 80_000)]] as const) {
    const store = opened(context).open();
    for (let index = 0; index < fits; index += 1) assert.equal(store.accept(message(`m${String(index)}`, { text, targetKey: `t${String(index)}` })).kind, "held");
    assert.equal(store.accept(message("over", { text, targetKey: "new" })).kind, "full", `after ${String(fits)}`);
    assert.equal(store.move("m0", "posted"), true);
    assert.equal(store.accept(message("over", { text, targetKey: "new" })).kind, "held");
  }
});

void test("a file in a form this program does not know is refused in one line and left as it is", (context) => {
  const { path, open } = opened(context);
  const store = open();
  store.accept(message("a"));
  store.close();
  const change = (sql: string) => { const db = new DatabaseSync(path); db.exec(sql); db.close(); };
  for (const spoil of [() => { change("PRAGMA user_version = 2"); }, () => { change("PRAGMA user_version = 0"); }, () => { writeFileSync(path, "not a database".repeat(100)); }]) {
    spoil();
    const before = readFileSync(path);
    assert.throws(open, (error: Error) => /^The host's saved messages [^\n]+\.$/u.test(error.message));
    assert.deepEqual(readFileSync(path), before);
  }
  // A newer program that stopped without closing leaves its rows only in the -wal.
  const newer = `${path}.newer`;
  rmSync(path);
  open().close();
  const writer = new DatabaseSync(path);
  writer.exec("PRAGMA wal_autocheckpoint = 0; PRAGMA user_version = 2; CREATE TABLE later (words TEXT); INSERT INTO later VALUES ('only in the WAL')");
  for (const side of ["", "-wal"]) copyFileSync(path + side, newer + side);
  writer.close();
  assert.throws(() => new AgentMessageStore(newer, () => 1_000), /does not know/u);
  const read = new DatabaseSync(newer);
  assert.deepEqual(read.prepare("SELECT words FROM later").all().map((found) => found.words), ["only in the WAL"]);
  read.close();
});
