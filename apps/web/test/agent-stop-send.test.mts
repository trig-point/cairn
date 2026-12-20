import assert from "node:assert/strict";
import test from "node:test";

import { stopAgent } from "../src/features/agent/useStopControl.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import type { LeaseState } from "../src/features/lease/state.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import type { SendTransportContextValue } from "../src/features/send/hooks/useSendState.ts";

const agent = { machine: "machine-a", sessionId: "session-a", feed: "live" as const };
const key = { nodeId: "machine-a", sessionId: "session-a" };
const held: LeaseState = {
  kind: "yours",
  ownerId: "operator",
  epoch: 3,
  expiresAt: "2099-01-01T00:00:00.000Z",
  reason: null,
  requestId: null,
  asOf: null,
};

function transport(sendKeysResult: boolean): { sendTransport: SendTransportContextValue; sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    sendTransport: {
      store: new SendStateStore(),
      keyboardStore: new KeyboardStateStore(),
      sendInput: () => false,
      sendKeys: (_key, _epoch, data) => {
        sent.push(data);
        return sendKeysResult;
      },
      sendPrompt: () => false,
    },
  };
}

void test("a Stop the page sends goes out as Ctrl+C and records nothing", () => {
  const { sendTransport, sent } = transport(true);
  assert.equal(stopAgent({ agent, leaseState: held }, sendTransport, key), true);
  assert.deepEqual(sent, ["\u0003"]);
  assert.equal(sendTransport.keyboardStore.get(key), null);
});

void test("a Stop the page cannot send shows Not sent", () => {
  for (const [label, target, sendKeysResult] of [
    ["feed down", { agent: { ...agent, feed: "dropped" as const }, leaseState: held }, true],
    ["no lease reading", { agent, leaseState: undefined }, true],
    ["no agent", { agent: null, leaseState: held }, true],
    ["transport refused", { agent, leaseState: held }, false],
  ] as const) {
    const { sendTransport } = transport(sendKeysResult);
    assert.equal(stopAgent(target, sendTransport, key), false, label);
    assert.equal(sendTransport.keyboardStore.get(key), "Not sent", label);
  }
});
