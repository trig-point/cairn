import assert from "node:assert/strict";
import test from "node:test";
import { SpawnRelayRequester } from "../src/spawn-relay.ts";
import { parseConnectorFrame } from "@cairn/contract/fleet";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const request = { relay: 1 as const, nodeId: "target", name: "lane", kind: "codex" as const, workingDirectory: "/work", keepOpen: false, firstPrompt: "PRIVATE-CANARY" };
void test("four pending relays refuse a fifth and a reply frees capacity", options, async () => {
  const sent: string[] = [];
  const link = { sendChecked(text: string) { sent.push(text); return true; } };
  const requester = new SpawnRelayRequester(() => link);
  const pending = Array.from({ length: 4 }, () => requester.relay(request));
  try {
    assert.equal(sent.length, 4);
    const fifth = requester.relay(request);
    pending.push(fifth);
    assert.equal(sent.length, 4);
    assert.deepEqual(await fifth, { relay: 1, outcome: "refused", code: "input-overloaded" });
    const first = JSON.parse(sent[0]!) as { requestId: string };
    requester.reply({
      type: "connector.agent.spawn.reply",
      requestId: first.requestId, result: { relay: 1, outcome: "refused", code: "unknown-machine" } }, link);
    await pending[0];
    pending.push(requester.relay(request));
    assert.equal(sent.length, 5);
  } finally { requester.linkGone(link); await Promise.all(pending); }
});
void test("one attempt is bound to the sending link; disconnect reports unknown without retry", options, async () => {
  const sent: string[] = [];
  const link = { sendChecked(text: string) { sent.push(text); return true; } };
  const requester = new SpawnRelayRequester(() => link);
  const pending = requester.relay(request);
  const frame = JSON.parse(sent[0]!) as { requestId: string };
  requester.reply({
    type: "connector.agent.spawn.reply",
    requestId: frame.requestId, result: { relay: 1, outcome: "refused", code: "not-used" } }, { sendChecked: () => true });
  requester.linkGone(link);
  assert.deepEqual(await pending, { relay: 1, outcome: "delivery-unconfirmed" });
  assert.equal(sent.length, 1);
  assert.deepEqual(await new SpawnRelayRequester(() => undefined).relay(request), { relay: 1, outcome: "refused", code: "machine-not-connected" });
});
void test("timeout clears pending state and a later call uses a new link without replay", options, async () => {
  const tasks = new Set<() => void>();
  const sent: string[] = [];
  let link = { sendChecked(text: string) { sent.push(text); return true; } };
  const requester = new SpawnRelayRequester(() => link, { setTimeout(callback: () => void) { tasks.add(callback); return callback; }, clearTimeout(handle: unknown) { tasks.delete(handle as () => void); } });
  const first = requester.relay(request);
  [...tasks][0]!();
  assert.deepEqual(await first, { relay: 1, outcome: "delivery-unconfirmed" });
  assert.equal(tasks.size, 0);
  link = { sendChecked(text: string) { sent.push(text); return true; } };
  const second = requester.relay(request);
  const frame = JSON.parse(sent[1]!) as { requestId: string };
  requester.reply({
    type: "connector.agent.spawn.reply",
    requestId: frame.requestId, result: { relay: 1, outcome: "refused", code: "unknown-machine" } }, link);
  assert.deepEqual(await second, { relay: 1, outcome: "refused", code: "unknown-machine" });
  assert.equal(sent.length, 2);
  assert.equal(tasks.size, 0);
});
void test("the uplink frame carries the request's keepOpen", options, async () => {
  for (const keepOpen of [true, false]) {
    const sent: string[] = [];
    const link = { sendChecked(text: string) { sent.push(text); return true; } };
    const requester = new SpawnRelayRequester(() => link);
    const pending = requester.relay({ ...request, keepOpen });
    const frame = parseConnectorFrame(sent[0]!);
    assert.equal(frame.type, "connector.agent.spawn");
    assert.equal("keepOpen" in frame ? frame.keepOpen : undefined, keepOpen);
    requester.linkGone(link);
    await pending;
  }
});

void test("the canary deadline bounds an in-flight relay and prevents a late send", options, async context => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  const sent: string[] = [];
  const link = { sendChecked(text: string) { sent.push(text); return true; } };
  const requester = new SpawnRelayRequester(() => link);
  const canary = { relay: 1, startOnly: true, requestId: "canary", nodeId: "target", name: "cairn-lane-canary",
    kind: "claude", workingDirectory: "/work", keepOpen: false, deadlineAt: 1_040 } as const;
  try {
    const pending = requester.relay(canary);
    assert.partialDeepStrictEqual(parseConnectorFrame(sent[0]!), { deadlineAt: canary.deadlineAt });
    context.mock.timers.tick(40);
    assert.partialDeepStrictEqual(await Promise.race([pending, Promise.resolve(null)]), {
      code: "relay-unconfirmed", dispatch: "dispatch unconfirmed", closed: false,
    });
    assert.partialDeepStrictEqual(await requester.relay(canary), { code: "canary-timeout", dispatch: "not dispatched" });
    assert.equal(sent.length, 1);
  } finally { requester.linkGone(link); }
});
