import assert from "node:assert/strict";
import test from "node:test";
import { parseConnectorFrame } from "../src/fleet/uplink-wire.ts";

function refusedFrame(reason: unknown): string {
  return JSON.stringify({ type: "connector.action.reply", requestId: "create-1",
    action: "workspace.create", outcome: "refused", reason });
}

void test("workspace creation carries the required Node version without private details", () => {
  const reason = { code: "node-version-unavailable", requiredNodeVersion: "22.23.4" };
  const frame = parseConnectorFrame(refusedFrame(reason));
  assert.equal(frame.type, "connector.action.reply");
  if (frame.type === "connector.action.reply" && frame.outcome === "refused") assert.deepEqual(frame.reason, reason);
  else assert.fail("expected a refused reply");
});
