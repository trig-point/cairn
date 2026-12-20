import assert from "node:assert/strict";
import test from "node:test";
import {
  NOT_STARTED_RECORD,
  STAGE_START_TIMEOUT_MS,
  startStageRun,
} from "./spawn-stages-harness.mts";

void test("accepted keys with no session show delivered and not started, with the time waited", async () => {
  const run = await startStageRun();
  assert.deepEqual(run.delivered, [{
    type: "agent.spawn.delivered",
    requestId: "stage-request",
    nodeId: "node-remote",
    name: "agent-one",
    paneId: "pane-1",
  }]);
  assert.equal(run.settled(), undefined, "delivery alone must not settle the spawn");

  run.emit(NOT_STARTED_RECORD, "occurrence-idle");
  run.clock.advance(STAGE_START_TIMEOUT_MS);
  const reply = await run.finished;

  assert.deepEqual(reply, {
    type: "agent.spawn.pending",
    requestId: "stage-request",
    nodeId: "node-remote",
    name: "agent-one",
    paneId: "pane-1",
    waitedMs: STAGE_START_TIMEOUT_MS,
  });
  assert.equal(
    run.harness.dispatcher.actions.includes("pane.close"),
    false,
    "a pending spawn may still start, so its pane stays open",
  );
});

void test("a daemon refusal shows the refusal, never delivered", async () => {
  const run = await startStageRun((harness) => {
    harness.dispatcher.queue("agent.start", {
      outcome: "refused",
      reason: { code: "name-taken" },
    });
  });
  const reply = await run.finished;

  assert.deepEqual(run.delivered, []);
  assert.equal(reply.type, "error");
  assert.equal(reply.type === "error" ? reply.code : undefined, "agent-name-taken");
});
