import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { DesignDecisionDraft } from "@cairn/contract";
import { addDesignDecision, readDesignDecisionsInForce } from "../src/design-decision-store.ts";
import { openAsks } from "../src/operator-asks.ts";
import { checkReceipt, recheckReceipts, type ReceiptCheckOptions } from "../src/receipt-check.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { TEST_HANG_CEILING_MILLISECONDS as timeout } from "./helpers.mts";

const OPERATOR = { kind: "operator", via: "web" } as const;
const MESSAGE = "5107de0a5286403ceab58c3f143e1296";
const id = (digit: string) => digit.repeat(32);
// Built at run time, so no key stands in the file.
const KEY = ["ghp", "a".repeat(36)].join("_");

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "receipt-check-"));
  const rolesPath = join(directory, "roles.sqlite");
  const identities = new SenderIdentityStore({ path: rolesPath, readDesignatedDirector: () => null });
  const db = openAsks(join(directory, "asks"));
  context.after(async () => {
    db.close();
    identities.close();
    await rm(directory, { recursive: true, force: true });
  });
  const errors: unknown[] = [];
  const options: ReceiptCheckOptions = { database: () => db, identities, onError: (error) => { errors.push(error); } };
  const send = (deliveryId: string, operatorText?: string, sender: Parameters<SenderIdentityStore["recordDelivery"]>[0]["sender"] = OPERATOR) => {
    assert.equal(identities.recordDelivery({ deliveryId, nodeId: "m1", sessionId: "session", sender, operatorText }), "recorded");
  };
  const answered = (answer: string, answeredOption?: string | null, askId: string = randomUUID()) => {
    db.prepare("INSERT INTO asks (id, position, record) VALUES (?, (SELECT COUNT(*) FROM asks), ?)")
      .run(askId, JSON.stringify({ title: "Ship it?", body: "The gateway change", status: "answered", answer, answeredOption }));
    return askId;
  };
  const message = (words: string, messageId = MESSAGE) => checkReceipt(options, { kind: "message", id: messageId, machine: "jetragon" }, words);
  const ask = (words: string, askId: string) => checkReceipt(options, { kind: "ask", id: askId }, words);
  /** Saves an entry the way an earlier host or another writer did, with or without a check row. */
  const entry = (receipt: DesignDecisionDraft["receipt"], words: string) => {
    const draft = { words, saidAt: "2027-01-15T00:00:00.000Z", covers: "Covers", proof: "Proves", receipt, tickets: [] };
    const saved = addDesignDecision(db, draft, { writtenBy: "lane", node: "m1" }, false, { result: "not-checked" }, new Date(), undefined);
    if (!("decision" in saved)) throw new Error(`Not saved: ${saved.kind}`);
    db.prepare("DELETE FROM design_decision_checks WHERE id = ?").run(saved.decision.entry.id);
  };
  const results = () => {
    const read = readDesignDecisionsInForce(() => db, () => undefined, "written");
    return read.kind === "read" ? read.decisions.map(({ check }) => [check.result, check.how ?? check.reason]) : read.kind;
  };
  return { db, options, errors, send, answered, message, ask, entry, results, rolesPath };
}

void test("a message gives found, words not in it or not from the operator, from its own row", { timeout }, async (context) => {
  const { send, message } = await fixture(context);
  send(MESSAGE, "Muse goes through the gateway, as Gemini does");
  send(id("a"), "Cache nothing");
  send(id("b"), undefined, { kind: "agent", name: "director" });
  assert.deepEqual(message("goes through the gateway"), { result: "found", how: "said", text: "Muse goes through the gateway, as Gemini does" });
  assert.equal(message("goes past the gateway").result, "not-in-words");
  // One part of each of two messages is in neither.
  assert.equal(message("through the gateway. Cache nothing").result, "not-in-words");
  // An agent's message that quotes the operator is not the operator's.
  assert.deepEqual(message("goes through the gateway", id("b")), { result: "not-from-operator" });
});

void test("a source or a quote that cannot be taken is refused with what is wrong", { timeout }, async (context) => {
  const { send, message, ask, db } = await fixture(context);
  send(MESSAGE, "Muse goes through the gateway");
  send(id("a"), undefined, { kind: "operator", via: "ask" });
  const unanswered = randomUUID();
  db.prepare("INSERT INTO asks (id, position, record) VALUES (?, 99, ?)").run(unanswered, JSON.stringify({ title: "Ship?", body: "Now", status: "open" }));
  const refused = [
    [message("Muse", id("f")), /no message with that ID.*why there is no message ID/u],
    [message("Muse", id("a")), /This is an answer\. Name the question's ID\./u],
    [message("Muse [...] gateway"), /one unbroken piece/u],
    [message("  "), /operator's words/u],
    [message(`the key is ${KEY}`), /hold a key/u],
    [ask("yes", randomUUID()), /no question with that ID/u],
    [ask("no", unanswered), /has no answer/u],
  ] as const;
  for (const [answer, problem] of refused) assert.match("refused" in answer ? answer.refused : JSON.stringify(answer), problem);
});

void test("an answer's clicked option is chosen, its typed part said, and an old answer not known", { timeout }, async (context) => {
  const { answered, ask } = await fixture(context);
  const how = (words: string, askId: string) => {
    const answer = ask(words, askId);
    return "refused" in answer ? answer.refused : `${answer.result} ${answer.how ?? ""}`.trim();
  };
  const clicked = answered("Ship it today (Recommended)", "Ship it today (Recommended)");
  const both = answered("Yes: but only on m1", "Yes");
  const typed = answered("Hold it", null, "abcdef00-0000-4000-8000-000000000001");
  const old = answered("Yes: but only on m1");
  assert.deepEqual([how("Ship it today", clicked), how("Ship it today (Recommended)", clicked), how("Yes", both), how("only on m1", both),
    how("Yes but only on m1", both), how("Hold it", typed), how("Hold it", typed.toUpperCase()), how("Yes: but only on m1", both), how("only on m1", old), how("on m5", old)],
  ["found chosen", "found chosen", "found chosen", "found said", "not-in-words", "found said", "found said", "found chosen", "found not-known", "not-in-words"]);
  assert.partialDeepStrictEqual(ask("Yes", both), { question: "Ship it?\n\nThe gateway change", text: "Yes: but only on m1" });
});

void test("what cannot be read says why, and a store that cannot be read is not checked", { timeout }, async (context) => {
  const { options, errors, send, message, rolesPath } = await fixture(context);
  send(MESSAGE);
  send(id("a"), `token ${KEY}`);
  assert.deepEqual(message("Muse"), { result: "unreadable", reason: "sender-not-confirmed" });
  assert.deepEqual(message("Muse", id("a")), { result: "unreadable", reason: "key" });
  assert.deepEqual(checkReceipt(options, { kind: "none", reason: "typed", conversation: "m1" }, "Muse"), { result: "unreadable", reason: "no-message-id" });
  const broken = new DatabaseSync(rolesPath);
  broken.exec("DROP TABLE prompt_deliveries");
  broken.close();
  assert.deepEqual(message("Muse"), { result: "not-checked" });
  assert.equal(errors.length, 1);
});

void test("an entry that can still change is read again, also one with no check row, and a withheld one is left", { timeout }, async (context) => {
  const { options, send, answered, entry, results, rolesPath } = await fixture(context);
  const roles = () => new DatabaseSync(rolesPath);
  const change = (sql: string) => { const db = roles(); db.exec(sql); db.close(); };
  send(MESSAGE);
  send(id("a"), `token ${KEY}`);
  change(`UPDATE prompt_deliveries SET text_missing = NULL WHERE delivery_id = '${MESSAGE}'`);
  entry({ kind: "message", id: MESSAGE, machine: "jetragon" }, "Muse goes through the gateway");
  entry({ kind: "message", id: id("a"), machine: "jetragon" }, "token");
  entry({ kind: "ask", id: answered("Yes", "Yes") }, "Yes");
  recheckReceipts(options);
  assert.deepEqual(results(), [["unreadable", "before-version"], ["unreadable", "key"], ["found", "chosen"]]);
  change("UPDATE prompt_deliveries SET operator_text = 'Muse goes through the gateway', text_source = 'filled', text_missing = NULL");
  recheckReceipts(options);
  assert.deepEqual(results(), [["found", "said"], ["unreadable", "key"], ["found", "chosen"]]);
});

void test("a key in an answer or its question withholds both, an empty text is left out and a long one is cut", { timeout }, async (context) => {
  const { send, message, ask, answered, db } = await fixture(context);
  const keyed = answered(`use ${KEY}`, null);
  const asked = answered("Yes", "Yes");
  db.prepare("UPDATE asks SET record = json_set(record, '$.body', ?) WHERE id = ?").run(`the key ${KEY}`, asked);
  for (const askId of [keyed, asked]) assert.deepEqual(ask("Yes", askId), { result: "unreadable", reason: "key" });
  send(MESSAGE, "");
  assert.deepEqual(message("Muse"), { result: "not-in-words" });
  send(id("a"), `${"word ".repeat(5000)}end`);
  assert.partialDeepStrictEqual(message("end", id("a")), { result: "found", text: "word ".repeat(4000), textLength: 25_003 });
});

void test("a read that fails leaves the stored reason", { timeout }, async (context) => {
  const { options, send, entry, results, rolesPath } = await fixture(context);
  send(MESSAGE);
  const db = new DatabaseSync(rolesPath);
  db.exec("UPDATE prompt_deliveries SET text_missing = NULL");
  db.close();
  entry({ kind: "message", id: MESSAGE, machine: "jetragon" }, "Muse");
  recheckReceipts(options);
  recheckReceipts({ ...options, identities: { keptWords: () => { throw new Error("busy"); } } });
  assert.deepEqual(results(), [["unreadable", "before-version"]]);
});

void test("a message stored before its key had a pattern is withheld when it is read", { timeout }, async (context) => {
  const { send, message, rolesPath } = await fixture(context);
  send(MESSAGE, "harmless");
  const db = new DatabaseSync(rolesPath);
  db.prepare("UPDATE prompt_deliveries SET operator_text = ?").run(`use ${KEY}`);
  db.close();
  assert.deepEqual(message("use"), { result: "unreadable", reason: "key" });
});
