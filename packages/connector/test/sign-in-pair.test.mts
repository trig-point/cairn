import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SIGN_IN_PAIR_MAX_AGE_MS, type CurrentSignInPair } from "@cairn/contract/fleet";
import { SignInPairReader } from "../src/uplink/sign-in-pair.ts";

void test("pair readback requires an opted-in exact reply within the request deadline", () => {
  let now = 100;
  const reader = new SignInPairReader("fixture-local", "fixture-peer", () => now);
  const ack = (nonce: string) => ({ type: "connector.heartbeat.ack" as const, nonce, signInPairSupported: true as const });
  const pair: CurrentSignInPair = { version: 1, status: "current", members: [
    { nodeId: "fixture-local", generation: 1, controlIncarnation: randomUUID() },
    { nodeId: "fixture-peer", generation: 2, controlIncarnation: randomUUID() },
  ] };

  reader.request();
  assert.deepEqual(reader.fields("1"), {});
  reader.acknowledge(ack("1"));
  assert.deepEqual(reader.fields("2"), { signInPairRequest: { version: 1, peerNodeId: "fixture-peer" } });
  assert.deepEqual(reader.fields("unexpected-retry"), {});
  reader.acknowledge({ ...ack("1"), signInPairReply: pair });
  assert.equal(reader.current(), undefined);
  reader.acknowledge({ ...ack("2"), signInPairReply: { ...pair, members: [
    pair.members[0], { ...pair.members[1], nodeId: "fixture-other" },
  ] } });
  assert.equal(reader.current(), undefined);

  reader.request();
  reader.fields("3");
  reader.acknowledge({ ...ack("3"), signInPairReply: pair });
  assert.deepEqual(reader.current({ ...pair, members: [pair.members[1], pair.members[0]] }), pair);
  for (const previous of [{ ...pair.members[0], generation: 0 }, { ...pair.members[0], controlIncarnation: randomUUID() }]) {
    assert.equal(reader.current({ ...pair, members: [previous, pair.members[1]] }), undefined);
  }
  now += SIGN_IN_PAIR_MAX_AGE_MS;
  assert.equal(reader.current(), undefined);

  reader.request();
  reader.fields("4");
  now += SIGN_IN_PAIR_MAX_AGE_MS;
  reader.request();
  assert.ok(reader.fields("5").signInPairRequest);
  reader.acknowledge({ ...ack("4"), signInPairReply: pair });
  assert.equal(reader.current(), undefined);
  assert.deepEqual(reader.fields("6"), {});
});
