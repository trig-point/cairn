import assert from "node:assert/strict";
import test from "node:test";

import { AGENT_COMMANDS } from "../src/agent-command.ts";

void test("the approved commands are exactly these, with the text typed and the output that means it worked", () => {
  assert.deepEqual(AGENT_COMMANDS, {
    "reconnect-tools": { text: "/mcp reconnect cairn-corpus", name: "/mcp", args: "reconnect cairn-corpus", success: "Reconnected to cairn-corpus" },
  });
});
