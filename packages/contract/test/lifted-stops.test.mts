import assert from "node:assert/strict";
import { test } from "node:test";
import { reasonsLeft, stopReasonOf, stopReasonKey, type CoveringLift, type StartReason } from "../src/lifted-stops.ts";

const blocker = (issueId: string, ticket = "CAI-1"): StartReason => ({ kind: "blocker", connectionId: "c", issueId, ticket, holds: true });
const lift = (id: string, reasons: readonly StartReason[], takenBack?: object): CoveringLift =>
  ({ id, by: "operator", reasons: reasons.map((reason) => ({ reason: stopReasonOf(reason)! })), ...takenBack && { takenBack } });

void test("a lift covers exactly the shown reason, whatever key or text shows it now", () => {
  const a = blocker("A");
  const { left, lifted } = reasonsLeft([blocker("A", "OLD-9"), blocker("B")], [lift("1", [a])]);
  assert.deepEqual(left, [blocker("B")]);
  assert.deepEqual(lifted.map(({ lift: { id } }) => id), ["1"]);
});

void test("other words or another line is another reason", () => {
  const wait = (words: string): StartReason => ({ kind: "wait", where: "description", words, holds: true });
  assert.equal(reasonsLeft([wait("the release")], [lift("1", [wait("a release")])]).left.length, 1);
  const line = (text: string) => stopReasonKey({ kind: "design-decision", decisionId: "d", line: text });
  assert.equal(line("use  one\nfile"), line("use one file"));
  assert.notEqual(line("use one file"), line("use two files"));
});

void test("A lifted, then B, then A taken back: A holds again and B doesn't", () => {
  const [a, b] = [blocker("A"), blocker("B")];
  assert.deepEqual(reasonsLeft([a, b], [lift("1", [a], { at: "later" }), lift("2", [b])]).left, [a]);
});

void test("a blocker known only by its key is never matched", () => {
  const unnamed: StartReason = { kind: "blocker", connectionId: "c", ticket: "CAI-1", holds: true };
  assert.equal(stopReasonOf(unnamed), undefined);
  assert.equal(reasonsLeft([unnamed], [lift("1", [blocker("A", "CAI-1")])]).left.length, 1);
});
