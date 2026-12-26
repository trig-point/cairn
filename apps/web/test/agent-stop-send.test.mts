import assert from "node:assert/strict";
import test from "node:test";

import { stopAgent } from "../src/features/agent/useStopControl.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import type { LeaseState } from "../src/features/lease/state.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import type { SendTransportContextValue } from "../src/features/send/hooks/useSendState.ts";

const agent = { machine: "machine-a", sessionId: "session-a", feed: "live" as const, agentKind: "gemini" as const };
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

function transport(sendKeysResult: boolean): { sendTransport: SendTransportContextValue; sent: string[]; purposes: unknown[] } {
  const sent: string[] = [];
  const purposes: unknown[] = [];
  return {
    sent,
    purposes,
    sendTransport: {
      store: new SendStateStore(),
      keyboardStore: new KeyboardStateStore(),
      sendInput: () => false,
      sendKeys: (_key, _epoch, data, _listener, purpose) => {
        sent.push(data);
        purposes.push(purpose);
        return sendKeysResult;
      },
      sendPrompt: () => false,
    },
  };
}

void test("a Stop the page sends goes out as Ctrl+C and records nothing", () => {
  for (const agentKind of ["gemini", "muse"] as const) {
    const { sendTransport, sent } = transport(true);
    assert.equal(stopAgent({ agent: { ...agent, agentKind }, leaseState: held }, sendTransport, key), true);
    assert.deepEqual(sent, ["\u0003"]);
    assert.equal(sendTransport.keyboardStore.get(key), null);
  }
});

void test("Claude and Codex Stop send one marked Escape per press", () => {
  for (const agentKind of ["claude", "codex"] as const) {
    const { sendTransport, sent, purposes } = transport(true);
    assert.equal(stopAgent({ agent: { ...agent, agentKind }, leaseState: held, guardedStopAvailable: true }, sendTransport, key), true);
    assert.deepEqual(sent, ["\x1b"]);
    assert.deepEqual(purposes, ["stop"]);
  }
});

void test("Stop can send while another tab holds the session", () => {
  const { sendTransport, sent, purposes } = transport(true);
  const leaseState: LeaseState = { ...held, kind: "held-by-someone-else", ownerId: "desktop" };
  const target = { agent: { ...agent, agentKind: "claude" as const }, leaseState, guardedStopAvailable: true };
  assert.equal(stopAgent(target, { ...sendTransport, takeoverAvailable: () => true }, key), true);
  assert.deepEqual([sent, purposes], [["\x1b"], ["stop"]]);
});

void test("Claude and Codex Stop never use the ordinary key route", () => {
  for (const agentKind of ["claude", "codex"] as const) {
    const { sendTransport, sent } = transport(true);
    const target = { agent: { ...agent, agentKind }, leaseState: held };
    assert.equal(stopAgent(target, sendTransport, key), false, agentKind);
    assert.deepEqual(sent, [], agentKind);
    assert.equal(sendTransport.keyboardStore.get(key), "Not sent", agentKind);
  }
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
