import assert from "node:assert/strict";
import test from "node:test";
import type { ControlReadiness, FenceAcknowledgementWait } from "../src/connector-uplink/machine-authority.ts";
import { withCurrentFenceReadiness } from "../src/connector-uplink/fence-readiness.ts";

void test("dispatch runs in the same turn as the readiness read before a newer fence", async () => {
  const leg = {};
  let currentFence = 1;
  let acknowledgedFence: number | undefined;
  let readinessReads = 0;
  let dispatches = 0;
  const authority = {
    controlReadiness: (nodeId: string): ControlReadiness => {
      assert.equal(nodeId, "node-a");
      readinessReads += 1;
      if (readinessReads > 1) {
        queueMicrotask(() => {
          currentFence = 2;
          acknowledgedFence = undefined;
        });
      }
      return { leg, acknowledgedFence };
    },
    waitForCurrentFenceAcknowledgement: (nodeId: string): FenceAcknowledgementWait => {
      assert.equal(nodeId, "node-a");
      acknowledgedFence = currentFence;
      return {
        acknowledged: Promise.resolve(currentFence),
        currentFence: () => currentFence,
        cancel: () => undefined,
      };
    },
  };
  const result = await withCurrentFenceReadiness({
    authority,
    nodeId: "node-a",
    deadline: { expired: () => false, remainingMs: () => 1_000 },
    timer: (callback, delayMs) => {
      assert.equal(typeof callback, "function");
      assert.equal(delayMs, 1_000);
      return () => undefined;
    },
    runReady: () => {
      if (acknowledgedFence !== currentFence) {
        return "unsupported";
      }
      dispatches += 1;
      return "dispatched";
    },
    onTimedOut: () => "timed-out",
    onWaitRejected: () => "rejected",
  });

  assert.equal(dispatches, 1);
  assert.equal(result, "dispatched");
});
