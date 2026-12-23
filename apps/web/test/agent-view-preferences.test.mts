import assert from "node:assert/strict";
import test from "node:test";

import { openingView } from "../src/features/agent/state/agentViewPreferences.ts";

void test("a start-up ask's address opens the terminal over a saved chat choice, and no other address does", () => {
  for (const [search, saved, view] of [["?view=ask-terminal&node=mac", "chat", "terminal"], ["?view=terminal", "chat", "chat"],
    ["", null, "chat"], ["", "terminal", "terminal"]] as const) {
    assert.equal(openingView(search, saved), view, `${search} ${saved}`);
  }
});
