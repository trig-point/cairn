import assert from "node:assert/strict";
import test from "node:test";



import { sharedConversationLabels } from "../src/features/fleet/components/sharedConversation.ts";





void test("only rows on one machine sharing a session id are labelled", () => {
  const labels = sharedConversationLabels([
    { machine: "mac", id: "first", name: "first", sessionId: "session-a" },
    { machine: "mac", id: "second", name: "second", sessionId: "session-a" },
    { machine: "mac", id: "third", name: "third", sessionId: "session-a" },
    { machine: "jetliner", id: "remote", name: "remote", sessionId: "session-a" },
    { machine: "mac", id: "stub", name: "stub", sessionId: "session-a", isParentStub: true },
    { machine: "mac", id: "starting", name: "starting", sessionId: null },
    { machine: "mac", id: "starting-too", name: "starting-too", sessionId: null },
  ]);
  assert.deepEqual([...labels.entries()], [
    ["mac\u0000first", "same conversation as second, third"],
    ["mac\u0000second", "same conversation as first, third"],
    ["mac\u0000third", "same conversation as first, second"],
  ]);
});
