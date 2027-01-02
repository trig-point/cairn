import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { withSharedPowerShell } from "@cairn/host-service";
import { startLaneStartFixture } from "./support/lane-start-fixture.mts";

const machine = ["--machine", "member"];
const token = "fixture-confirmation";
const reservation = { name: "web-orch", kind: "codex", phase: "start" } as const;

void test("lane starts lists IDs accepted by clear and reports an empty list after clearing", () => withSharedPowerShell(async () => {
  const staleId = randomUUID();
  const heldId = randomUUID();
  let stale = true;
  const { runCli, callCli, close } = await startLaneStartFixture({
    startManagement: message => {
      const { nodeId, requestId } = message;
      assert.equal(nodeId, "member");
      if (message.type === "agent.spawn.stuck.list") return {
        type: "agent.spawn.stuck.listed", nodeId, requestId,
        starts: stale ? [{ startAttemptId: staleId, name: reservation.name },
          { startAttemptId: heldId, name: "director", held: true, reason: "Start unconfirmed after 3 minutes" },
          { startAttemptId: heldId, name: "closed", settled: true, reason: "Terminal closed before the start was confirmed" }] : [],
      };
      const { startAttemptId, confirmed, confirmationToken, checkPane } = message;
      assert.equal(startAttemptId, staleId);
      assert.equal(checkPane, true);
      const result = { type: "agent.spawn.release.result", nodeId, requestId, startAttemptId } as const;
      if (!confirmed) return { ...result, outcome: "confirm", confirmationToken: token, reservation, paneVerified: true };
      assert.equal(confirmationToken, token);
      stale = false;
      return { ...result, outcome: "operator-release" };
    },
  });
  try {
    const list = ["starts", "list", ...machine];
    const listed = await runCli([], list);
    assert.deepEqual([listed.exit, listed.stdout.trim()], [0, `${staleId}  ${reservation.name}\n${heldId}  director  launch slot is still held  Start unconfirmed after 3 minutes\n${heldId}  closed  ended  Terminal closed before the start was confirmed`], listed.stderr);
    const cleared = await runCli([], ["starts", "clear", listed.stdout.trim().split(/\s+/u)[0]!, ...machine]);
    assert.deepEqual([cleared.exit, cleared.stdout.trim()], [0, "Start cleared"], cleared.stderr);
    assert.equal((await callCli([], list)).stdout.trim(), "No unresolved starts");
    assert.equal((await callCli([], ["starts", "clear", "invalid", ...machine])).exit, 2);
  } finally { await close(); }
}));

void test("lane starts refuses an unverified clear preview from an older plane", () => withSharedPowerShell(async () => {
  const attemptId = randomUUID();
  const { plane, callCli, close } = await startLaneStartFixture({
    startManagement: message => {
      assert.equal(message.type, "agent.spawn.release");
      const { nodeId, requestId, startAttemptId } = message;
      assert.equal(startAttemptId, attemptId);
      return { type: "agent.spawn.release.result", nodeId, requestId, startAttemptId,
        outcome: "confirm", confirmationToken: token, reservation, message: "Could not verify the pane" };
    },
  });
  try {
    const refused = await callCli([], ["starts", "clear", attemptId, ...machine]);
    assert.equal(refused.exit, 1, refused.stderr);
    assert.match(refused.stderr, /^Update Cairn on the host to clear starts$/mu);
    assert.deepEqual(plane.received.filter(message => message.type === "agent.spawn.release").map(({ confirmed }) => confirmed), [false]);
  } finally { await close(); }
}));

void test("lane starts list retries on a transient plane upgrade failure and succeeds", () => withSharedPowerShell(async () => {
  const { callCli, close } = await startLaneStartFixture({
    transientConnectFailures: 1,
    startManagement: message => ({ type: "agent.spawn.stuck.listed", nodeId: message.nodeId, requestId: message.requestId, starts: [] }),
  });
  try {
    const listed = await callCli([], ["starts", "list", ...machine]);
    assert.deepEqual([listed.exit, listed.stdout.trim()], [0, "No unresolved starts"], listed.stderr);
  } finally { await close(); }
}));
