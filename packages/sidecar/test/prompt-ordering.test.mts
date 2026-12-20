import assert from "node:assert/strict";
import test from "node:test";

import type { ServerMessage } from "@cairn/contract";
import {
  startOrderingHandler,
} from "./prompt-stages-harness.mts";
import { drainMicrotasks } from "./spawn-stages-harness.mts";



// Pairs whose input chains differ, so B can be issued while A is still waiting. Session prompts
// run in both kinds: an ordinary one awaits the pane baseline read before its write.






function stageOf(frames: readonly ServerMessage[]): string | undefined {
  return frames.find((frame) => frame.type === "prompt.accepted" || frame.type === "prompt.pending")?.type;
}

for (const kind of ["slash", "ordinary"] as const) {
  void test(`session then session on one session (${kind}): B is written only after A settles`, async () => {
    const run = startOrderingHandler();
    const first = run.sendSession("first", "target-a", kind);
    await drainMicrotasks();
    const second = run.sendSession("second", "target-a", kind);
    await drainMicrotasks();
    assert.equal(run.writes.length, 1);

    await run.confirm("first");
    await run.runToDeadline();
    assert.equal(stageOf(first.frames), "prompt.pending");
    assert.equal(run.writes.length, 2);
    await run.confirm("second");
    await run.runToDeadline();
    assert.equal(stageOf(second.frames), "prompt.pending");
  });
}
