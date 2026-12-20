import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, parseSidecarFrame, serializeFrame } from "../src/fleet.ts";

const ack = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "member-node", fence: 0 } as const;

void test("the host's corpus node survives the ack's serialize and parse", () => {
  assert.deepEqual(parseSidecarFrame(serializeFrame({ ...ack, canonicalCorpusNodeId: "host-node" })), { ...ack, canonicalCorpusNodeId: "host-node" });
});
