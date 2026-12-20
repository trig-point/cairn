import assert from "node:assert/strict";
import test from "node:test";
import { parseConnectorFrame } from "../src/fleet.ts";

function readReply(result: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({
    type: "connector.action.reply",
    requestId: "read-reply",
    action: "pane.read",
    outcome: "ok",
    result,
  });
}

function parsedResult(result: Readonly<Record<string, unknown>>): unknown {
  const frame = parseConnectorFrame(readReply(result));
  return frame.type === "connector.action.reply" && frame.outcome === "ok" ? frame.result : undefined;
}

void test("a pane.read reply keeps a coverage that agrees with its truncated flag", () => {
  const agreeing = [
    ["complete", false],
    ["limit-reached", true],
    ["screen-only", true],
    ["unconfirmed", true],
  ] as const;
  for (const [coverage, truncated] of agreeing) {
    assert.deepEqual(parsedResult({ text: "row\n", truncated, coverage }), { text: "row\n", truncated, coverage });
  }
});

void test("a pane.read reply whose coverage contradicts its truncated flag is refused", () => {
  const contradicting = [
    ["complete", true],
    ["limit-reached", false],
    ["screen-only", false],
    ["unconfirmed", false],
  ] as const;
  for (const [coverage, truncated] of contradicting) {
    assert.throws(() => parsedResult({ text: "row\n", truncated, coverage }), /contradicts its truncated flag/u);
  }
});
