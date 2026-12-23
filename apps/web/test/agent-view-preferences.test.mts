import assert from "node:assert/strict";
import test from "node:test";

import { readAgentView } from "../src/features/agent/state/agentViewPreferences.ts";

void test("a start-up ask's address opens the terminal over a saved chat choice, and no other address does", context => {
  const held = Object.getOwnPropertyDescriptor(globalThis, "window");
  context.after(() => held === undefined ? Reflect.deleteProperty(globalThis, "window") : Object.defineProperty(globalThis, "window", held));
  for (const [search, view] of [["?view=ask-terminal&node=mac", "terminal"], ["?view=terminal", "chat"], ["", "chat"]] as const) {
    Object.defineProperty(globalThis, "window", { configurable: true,
      value: { location: { search }, localStorage: { getItem: () => "chat" } } });
    assert.equal(readAgentView(), view, search);
  }
});
