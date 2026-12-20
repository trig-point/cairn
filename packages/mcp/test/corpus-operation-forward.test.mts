import assert from "node:assert/strict";
import test from "node:test";
import { isCorpusOperationId } from "@cairn/contract";
import {  type CorpusWriteToolName } from "@cairn/corpus-core";
import { createForwardWrite } from "../src/forward/forward-write.ts";
import type { CorpusRelayLocalRequest } from "@cairn/contract/fleet";
import type { ExchangeResult } from "../src/forward/relay-client.ts";

const target = { socketPath: "/unused/corpus-relay.sock", canonicalNodeId: "canonical", replyTimeoutMilliseconds: 5_000 };
const tools = ["aidb_write", "aidb_update", "create_handoff", "aidb_propose_topic"] as const;
const toolArguments: Record<CorpusWriteToolName, Record<string, unknown>> = {
  aidb_write: { relative_path: "_global/personal/cairn/notes.md", content: "notes" },
  aidb_update: { relative_path: "_global/personal/cairn/notes.md", mode: "append_section", section: "Summary", content: "notes" },
  create_handoff: { relative_path: "_global/personal/cairn/handoffs/notes.md", content: "notes", scope: "repo", summary: "notes" },
  aidb_propose_topic: { slug: "notes", title: "Notes" },
};

for (const tool of tools) {
  void test(`operation forwarding: ${tool} refuses malformed IDs before exchange`, async () => {
    const frames: CorpusRelayLocalRequest[] = [];
    const forward = createForwardWrite({
      resolveRoute: () => Promise.resolve({ route: "forward", target }), log: () => undefined,
      exchange: (_target, frame) => { frames.push(frame); return Promise.resolve<ExchangeResult>({ ok: true, reply: { type: "error", code: "internal", message: "sent" } }); },
    });
    for (const operation_id of [null, "", "short", "bad id here", "x".repeat(129), 123]) {
      const outcome = await forward(tool, { operation_id, content: "notes" });
      assert.equal(outcome.outcome === "failed" ? outcome.code : outcome.outcome, "validation-failed");
      assert.deepEqual(frames, []);
    }
  });
}

void test("operation forwarding: unavailable bundle identity cannot permit a local write", async () => {
  const forward = createForwardWrite({
    resolveRoute: () => Promise.resolve({route: "local", reason: "canonical"}), log: () => undefined,
    exchange: () => { throw new Error("a refused local write must not exchange"); },
  });
  const outcome = await forward("aidb_write", {});
  assert.equal(outcome.outcome === "failed" ? outcome.code : outcome.outcome, "bundle-staleness-unknown");
});

void test("operation forwarding: a synthesized transport failure retains the ID", async () => {
  const forward = createForwardWrite({
    resolveRoute: () => Promise.resolve({ route: "forward", target }), log: () => undefined,
    exchange: () => Promise.resolve<ExchangeResult>({ ok: false, sent: true, message: "lost reply" }),
  });
  const outcome = await forward("aidb_write", { ...toolArguments.aidb_write, operation_id: "caller:operation-001" });
  assert.equal(outcome.outcome === "failed" ? outcome.reply?.operationId : undefined, "caller:operation-001");
  assert.match(outcome.outcome === "failed" ? outcome.message : "", /Retry with the same operation_id/u);
});

const WRITTEN_REPLY = { type: "corpus.written", stagedRelativePath: "_inbox/notes.md", promotesTo: "notes.md", bytesWritten: 5, contentSha256: "c".repeat(64) };

function recordingForwarder(exchangeResult: ExchangeResult = { ok: true, reply: WRITTEN_REPLY }) {
  const frames: CorpusRelayLocalRequest[] = [];
  const forward = createForwardWrite({
    resolveRoute: () => Promise.resolve({ route: "forward", target }), log: () => undefined,
    exchange: (_target, frame) => { frames.push(frame); return Promise.resolve(exchangeResult); },
  });
  return { forward, frames };
}

for (const tool of tools) {
  void test(`operation forwarding: ${tool} without an ID is forwarded under a minted ID that the reply carries`, async () => {
    const { forward, frames } = recordingForwarder();
    const outcome = await forward(tool, toolArguments[tool]);
    assert.equal(outcome.outcome, "written");
    assert.equal(frames.length, 1);
    const minted = frames[0]?.operationId;
    assert.ok(isCorpusOperationId(minted), `minted ID ${String(minted)} does not match the operation ID pattern`);
    assert.match(minted, /^mcp:/u);
    assert.equal(outcome.outcome === "written" ? outcome.reply.operationId : undefined, minted);
  });
}

void test("operation forwarding: two calls without an ID get different minted IDs", async () => {
  const { forward, frames } = recordingForwarder();
  await forward("aidb_write", toolArguments.aidb_write);
  await forward("aidb_write", toolArguments.aidb_write);
  assert.equal(frames.length, 2);
  assert.notEqual(frames[0]?.operationId, frames[1]?.operationId);
});

void test("operation forwarding: one call's frame and failure reply share its minted ID", async () => {
  const { forward, frames } = recordingForwarder({ ok: false, sent: true, message: "lost reply" });
  const outcome = await forward("aidb_update", toolArguments.aidb_update);
  assert.equal(frames.length, 1);
  const minted = frames[0]?.operationId;
  assert.ok(isCorpusOperationId(minted));
  assert.ok(outcome.outcome === "failed");
  assert.equal(outcome.code, "delivery-unconfirmed");
  assert.equal(outcome.reply?.operationId, minted);
});

void test("operation forwarding: a caller's valid ID reaches the wire and the reply unchanged", async () => {
  const { forward, frames } = recordingForwarder();
  const outcome = await forward("create_handoff", { ...toolArguments.create_handoff, operation_id: "caller:operation-001" });
  assert.deepEqual(frames.map((frame) => frame.operationId), ["caller:operation-001"]);
  assert.equal(outcome.outcome === "written" ? outcome.reply.operationId : undefined, "caller:operation-001");
});
