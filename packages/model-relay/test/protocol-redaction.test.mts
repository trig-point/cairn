import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { openRelayStream } from "../src/clients.ts";
import { encodeControlFrame, MAX_CONTROL_MESSAGE_BYTES, parseControlFrame, parseReviewControlFrame } from "../src/protocol.ts";
import {
  echo, exchange, FLEET_NODE, GATEWAY_NODE, HANG_CEILING_MILLISECONDS, OTHER_NODE, SECRETS, snapshotOf, startBalancer,
  startHarness, startPool, untilIdlePool, secretOf,
} from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };
const UNREGISTERED = randomBytes(24).toString("hex");

void test("control frames parse only in their exact shapes and within the size bound", () => {
  const ids = { streamId: "07e5b0b6-1129-43d4-b34d-39be65afe575", balancerConnectionId: "969904d7-351d-4ee2-ad65-a34d9bc733c9" };
  const valid = [
    { type: "welcome", poolTarget: 4 }, { type: "open", balancer: "codex" }, { type: "ready" },
    { type: "open", balancer: "claude", ...ids }, { type: "ready", ...ids },
    { type: "refused", reason: "balancer-unreachable" }, { type: "heartbeat", nonce: "7" },
    { type: "heartbeat-ack", nonce: "7" }, { type: "end" },
  ] as const;
  for (const frame of valid) assert.deepEqual(parseControlFrame(encodeControlFrame(frame)), frame);
  assert.equal(parseReviewControlFrame(JSON.stringify({ type: "ready", ...ids })), undefined);
  for (const text of [
    "", "null", "[]", "{}", '{"type":"open","balancer":"127.0.0.1:22"}', '{"type":"end","extra":1}',
    '{"type":"welcome","poolTarget":0}', '{"type":"heartbeat","nonce":"has space"}', '{"type":"refused","reason":"other"}',
    JSON.stringify({ type: "ready", streamId: ids.streamId }),
    JSON.stringify({ type: "open", balancer: "claude", ...ids, balancerConnectionId: "invalid" }),
    JSON.stringify({ type: "ready", ...ids, extra: true }),
    JSON.stringify({ type: "heartbeat", nonce: "a".repeat(MAX_CONTROL_MESSAGE_BYTES) }),
  ]) assert.equal(parseControlFrame(text), undefined, text);
});

void test("no secret or subprotocol value reaches a log entry, refusal or close reason", options, async () => {
  const harness = await startHarness({}, snapshotOf(1, [GATEWAY_NODE, FLEET_NODE], [secretOf(OTHER_NODE)]));
  const balancer = await startBalancer(echo);
  const pool = startPool(harness, balancer.port, 1);
  const surfaces: string[] = [];
  try {
    await untilIdlePool(harness.relay, 1);
    assert.equal((await exchange(harness, Buffer.from("payload"))).toString("utf8"), "payload");
    for (const node of [OTHER_NODE, FLEET_NODE]) {
      const outcome = await openRelayStream({
        baseUrl: harness.baseUrl, secret: secretOf(node), balancer: node === FLEET_NODE ? "nonexistent" : "claude",
        onClose: (code, reason) => surfaces.push(`${String(code)} ${reason}`),
      });
      surfaces.push(JSON.stringify(outcome));
    }
    harness.document.commit(snapshotOf(2, [GATEWAY_NODE], [secretOf(FLEET_NODE), secretOf(OTHER_NODE)]));
    await untilIdlePool(harness.relay, 1);
    const denied = await openRelayStream({ baseUrl: harness.baseUrl, secret: UNREGISTERED, balancer: "claude" });
    surfaces.push(JSON.stringify(denied));
    const text = [...surfaces, ...harness.logs.map((entry) => JSON.stringify(entry))].join("\n");
    assert.match(text, /revoked/u, "the check reads real refusal text");
    for (const secret of [...SECRETS.values(), UNREGISTERED]) {
      assert.equal(text.includes(secret), false, "a secret reached a surface");
      for (const subprotocol of machineSubprotocols(secret).slice(1)) assert.equal(text.includes(subprotocol), false);
    }
    assert.equal(text.includes("SENTINEL"), false);
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});
