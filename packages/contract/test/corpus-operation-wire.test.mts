import assert from "node:assert/strict";
import test from "node:test";
import { parseServerMessage } from "../src/index.ts";
import { parseConnectorFrame, parseSidecarFrame } from "../src/fleet.ts";

const OPERATION_ID = "caller:operation-001";
const payloads = [
  ["write", { relativePath: "notes.md", content: "notes" }],
  ["update", { relativePath: "notes.md", content: "notes", mode: "replace" }],
  ["handoff-create", { relativePath: "handoff.md", content: "notes", scope: "repo", summary: "shift" }],
  ["topic-proposal", { slug: "notes", title: "Notes" }],
] as const;

for (const [kind, fields] of payloads) {
  void test(`operation wire: ${kind} preserves the caller ID on successful replies`, () => {
    const written = {
      kind, stagedRelativePath: "_inbox/notes.md", promotesTo: "notes.md",
      bytesWritten: 5, contentSha256: "a".repeat(64),
      writeResult: kind === "write" ? {} : null,
      updateResult: kind === "update" ? { baseSha256: "b".repeat(64), inPlace: false } : null,
      handoffResult: kind === "handoff-create" ? { indexPath: "INDEX.md", supersedes: null } : null,
    };
    const result = { outcome: "written", operationId: OPERATION_ID, written };
    const uplink = parseConnectorFrame(JSON.stringify({
      type: "connector.action.reply", requestId: "transport", action: "corpus.write", outcome: "ok", result,
    }));
    assert.deepEqual(uplink.type === "connector.action.reply" && uplink.outcome === "ok" ? uplink.result : undefined, result);
  });

  void test(`operation wire: ${kind} preserves the caller ID in the action request`, () => {
    const connector = parseSidecarFrame(JSON.stringify({
      type: "connector.action.request", requestId: "transport-002", nodeId: "canonical",
      budgetMs: 1_000, fence: 1, daemonGeneration: 1, action: "corpus.write",
      payload: { kind, ...fields, source: "cairn-plane:owner:first", operationId: OPERATION_ID },
    }));
    assert.equal(connector.type === "connector.action.request" && "operationId" in connector.payload
      ? connector.payload.operationId : undefined, OPERATION_ID);
  });
}

for (const outcome of ["operation-conflict", "operation-capacity-exhausted", "delivery-unconfirmed"] as const) {
  void test(`operation wire: ${outcome} retains its name and ID through both replies`, () => {
    const result = { outcome, operationId: OPERATION_ID, detail: "Check the document before repeating the change." };
    const uplink = parseConnectorFrame(JSON.stringify({
      type: "connector.action.reply", requestId: "transport", action: "corpus.write", outcome: "ok", result,
    }));
    assert.deepEqual(uplink.type === "connector.action.reply" && uplink.outcome === "ok" ? uplink.result : undefined, result);
    const browser = parseServerMessage({ type: "error", requestId: "transport", code: outcome, operationId: OPERATION_ID, message: result.detail });
    assert.equal("operationId" in browser ? browser.operationId : undefined, OPERATION_ID);
  });
}
