import assert from "node:assert/strict";
import test from "node:test";

import { machineCanStreamPanes } from "../src/features/terminal/machineReadiness.ts";

void test("a machine with no connector leg lists no actions and cannot stream a pane", () => {
  assert.equal(machineCanStreamPanes({ actionCapabilities: [] }), false);
});

void test("a feed with no action list, or no feed yet, does not hold the pane back", () => {
  assert.equal(machineCanStreamPanes({}), true);
  assert.equal(machineCanStreamPanes(undefined), true);
});
