import assert from "node:assert/strict";
import test from "node:test";

import { sameLaunchSeat, type LaunchSeat } from "../src/fleet/launch-seat.ts";

const SEAT: LaunchSeat = {
  machine: "mac",
  agentId: "term-clear",
  paneId: "w2BR:p1",
  name: "acc-claude-mac",
  agentKind: "claude",
};

void test("two launches with every published value equal share a seat", () => {
  assert.equal(sameLaunchSeat(SEAT, { ...SEAT }), true);
});

const ONE_FIELD_DIFFERS: ReadonlyArray<Readonly<{ what: string; next: LaunchSeat }>> = [
  { what: "machine", next: { ...SEAT, machine: "jetliner" } },
  { what: "terminal", next: { ...SEAT, agentId: "term-other" } },
  { what: "pane", next: { ...SEAT, paneId: "w9:p9" } },
  { what: "name", next: { ...SEAT, name: "acc-other" } },
  { what: "name, by whitespace alone", next: { ...SEAT, name: " acc-claude-mac " } },
  { what: "name, by case alone", next: { ...SEAT, name: "ACC-claude-mac" } },
  { what: "agent kind", next: { ...SEAT, agentKind: "codex" } },
];

for (const differing of ONE_FIELD_DIFFERS) {
  void test(`a different ${differing.what} is another seat, whichever launch came first`, () => {
    assert.equal(sameLaunchSeat(SEAT, differing.next), false);
    assert.equal(sameLaunchSeat(differing.next, SEAT), false);
  });
}

const ONE_FIELD_MISSING: ReadonlyArray<Readonly<{ what: string; seat: LaunchSeat }>> = [
  { what: "machine", seat: { ...SEAT, machine: undefined } },
  { what: "terminal", seat: { ...SEAT, agentId: undefined } },
  { what: "pane", seat: { ...SEAT, paneId: undefined } },
  { what: "name", seat: { ...SEAT, name: undefined } },
  { what: "agent kind", seat: { ...SEAT, agentKind: undefined } },
];

for (const missing of ONE_FIELD_MISSING) {
  void test(`a ${missing.what} missing on either side is a mismatch, and so is one missing on both`, () => {
    assert.equal(sameLaunchSeat(missing.seat, SEAT), false);
    assert.equal(sameLaunchSeat(SEAT, missing.seat), false);
    assert.equal(sameLaunchSeat(missing.seat, { ...missing.seat }), false);
  });
}
