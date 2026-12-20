import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  serializeFrame,
} from "@cairn/contract/fleet";
import { WebSocket } from "ws";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { riggedResources, startUplink, uplinkUrlFor } from "./connector-uplink-harness.mts";
import { waitForUplinkCondition } from "./connector-uplink-test-deadline.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const CREDENTIAL = { nodeId: "canonical", secret: "canonical-secret-value-here" };
const OLDER_SYNC_STATUS = { kind: "unavailable", reason: "missing" };

void test("an older connector's heartbeat with sync status is acknowledged, the field named once, and the leg keeps working", async () => {
  const fixture = await riggedResources(async (register) => {
    const diagnostics: string[] = [];
    const server = await startUplink(register, {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS,
      verifier: new StaticMachineRegistry([CREDENTIAL]),
      onDiagnostic: (message: string) => diagnostics.push(message),
    });
    const socket = new WebSocket(uplinkUrlFor(server.address().port), machineSubprotocols(CREDENTIAL.secret));
    const received: Record<string, unknown>[] = [];
    socket.on("message", (data) => received.push(JSON.parse(decodeSocketText(data)) as Record<string, unknown>));
    socket.on("error", () => undefined);
    register(() => socket.terminate());
    await waitForUplinkCondition(() => socket.readyState === WebSocket.OPEN, "the connector socket");
    socket.send(serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 }));
    await waitForUplinkCondition(() => received.some((frame) => frame.type === "connector.hello.ack"), "the hello acknowledgement");
    socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    for (const nonce of ["older", "older-again"]) {
      socket.send(JSON.stringify({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1, corpusSync: OLDER_SYNC_STATUS }));
    }
    socket.send(JSON.stringify({ type: "connector.heartbeat", nonce: "current", sentAtMilliseconds: 2 }));
    await waitForUplinkCondition(() => received.some((frame) => frame.nonce === "current"), "the later heartbeat's acknowledgement");
    return { received, diagnostics, socket };
  });
  try {
    const acks = fixture.value.received.filter((frame) => frame.type === "connector.heartbeat.ack");
    assert.deepEqual(acks.map((frame) => frame.nonce), ["older", "older-again", "current"]);
    assert.equal(acks.some((frame) => "corpusSyncReceipt" in frame), false);
    assert.deepEqual(fixture.value.diagnostics.filter((line) => line.includes("corpusSync")),
      ["connector canonical: launch status ignored (corpusSync: retired field ignored)"]);
    assert.equal(fixture.value.socket.readyState, WebSocket.OPEN);
  } finally {
    await fixture.release();
  }
});
