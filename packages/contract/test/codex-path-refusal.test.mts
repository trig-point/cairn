import assert from "node:assert/strict";
import test from "node:test";
import { parseConnectorFrame } from "../src/fleet/uplink-wire.ts";

void test("property: future refusal codes stay failures without leaking their text", async () => {
  const fc = await import("fast-check");
  fc.assert(fc.property(fc.string({ maxLength: 64 }), (suffix) => {
    const frame = parseConnectorFrame(JSON.stringify({ type: "connector.action.reply", requestId: "start-1",
      action: "agent.start", outcome: "refused", reason: { code: `future:${suffix}` } }));
    assert.equal(frame.type, "connector.action.reply");
    if (frame.type === "connector.action.reply" && frame.outcome === "refused") assert.deepEqual(frame.reason, { code: "internal" });
    else assert.fail("expected a refused reply");
  }));
});
