import assert from "node:assert/strict";
import test from "node:test";
import { fenceHarness, HARNESS_NODE_ID, waitFor } from "./fleet-fence-harness.mts";

const INITIAL_OWNER = {
  sessionKey: { nodeId: HARNESS_NODE_ID, sessionId: "restart-session" },
  ownerId: "restart-owner",
  epoch: 1,
} as const;

void test("C1: a sidecar restart rebases a lower fence before a mutation dispatches (negative: a connector that keeps the old sidecar namespace)", async () => {
  const harness = await fenceHarness();
  try {
    await harness.settle();
    harness.emitLease({ key: INITIAL_OWNER.sessionKey, kind: "granted", ownerId: INITIAL_OWNER.ownerId, epoch: 1 });
    for (let raiseNumber = 2; raiseNumber <= 8; raiseNumber += 1) {
      harness.authority.credentialGenerationChanged([HARNESS_NODE_ID]);
    }
    await harness.settle();

    const beforeRestart = harness.authority.inspect(HARNESS_NODE_ID);
    assert.equal(beforeRestart.fence, 8);
    assert.equal(beforeRestart.acknowledgedFence, 8);
    assert.equal(harness.connector.executionFence.highestAcknowledgedFence, 8);

    await harness.restartSidecar();
    await waitFor(
      () => {
        const afterRestart = harness.authority.inspect(HARNESS_NODE_ID);
        return afterRestart.fence === 1 &&
          afterRestart.legAcknowledged &&
          afterRestart.acknowledgedFence === 1;
      },
      "the replacement sidecar's fence 1 to be acknowledged",
    );

    assert.equal(harness.connector.executionFence.highestAcknowledgedFence, 1);
    assert.match(
      harness.diagnostics.join("\n"),
      /sidecar incarnation changed from sidecar-initial at fence 8 to sidecar-restarted at fence 0/u,
    );
    const mutation = harness.dispatchAs(INITIAL_OWNER, "workspace.create", {
      workingDirectory: "/tmp",
      label: "after-restart",
    });
    assert.equal(mutation.kind, "dispatched");
    await harness.settle();
    assert.equal(harness.dispatcher.sentFrames.at(-1)?.fence, 1);
  } finally {
    await harness.stop();
  }
});
