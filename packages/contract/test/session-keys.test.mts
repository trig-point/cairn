import assert from "node:assert/strict";
import test from "node:test";

import { parseClientMessage, parseServerMessage } from "../src/index.ts";

void test("the contract accepts raw session.keys frames and their acknowledgement", () => {
  const request = {
    type: "session.keys",
    requestId: "keys-request",
    nodeId: "node-keys",
    sessionId: "session-keys",
    epoch: 3,
    data: "\x1b[B",
  } as const;
  assert.deepEqual(parseClientMessage(request), request);

  const acknowledgement = {
    type: "keys.accepted",
    requestId: request.requestId,
    nodeId: request.nodeId,
    sessionId: request.sessionId,
  } as const;
  assert.deepEqual(parseServerMessage(acknowledgement), acknowledgement);
});
