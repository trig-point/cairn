import assert from "node:assert/strict";
import test from "node:test";


import { stopsWithInterrupt } from "../src/shared/fleet/inputReading.ts";


void test("Stop is offered for a turn in progress, never for background work", () => {
  assert.equal(stopsWithInterrupt({ assignment: "working" }), true);
  assert.equal(stopsWithInterrupt({ assignment: "working", background: true }), false);
  assert.equal(stopsWithInterrupt({ assignment: "waiting" }), false);
});
