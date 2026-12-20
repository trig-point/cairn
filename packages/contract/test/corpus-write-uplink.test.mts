import assert from "node:assert/strict";
import test from "node:test";
import {
  UplinkWireError,
  parseConnectorFrame,
  parseSidecarFrame,
} from "../src/fleet.ts";

const expectedRefusalReasons = [
  "no-canonical-config",
  "not-canonical-host",
  "root-is-snapshot",
  "not-authoring-root",
  "snapshot-marker-present",
  "root-unresolvable",
  "authoring-root-unresolvable",
  "destination-is-snapshot",
  "destination-escapes-authoring-root",
  "destination-unresolvable",
  "destination-dangling-symlink",
] as const;

function requestFrame(payload: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.action.request",
    requestId: "request-1",
    nodeId: "node-canonical",
    budgetMs: 1_000,
    fence: 1,
    daemonGeneration: 1,
    action: "corpus.write",
    payload,
  });
}

function replyFrame(result: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.action.reply",
    requestId: "request-1",
    action: "corpus.write",
    outcome: "ok",
    result,
  });
}

const writePayload = {
  kind: "write",
  relativePath: "_global/personal/cairn/2026-09-23-example-notes.md",
  content: "# Example\n",
  source: "cairn-plane:owner:owner-1",
};

const writtenFacts = {
  kind: "write",
  stagedRelativePath: "_inbox/_global/personal/cairn/2026-09-23-example-notes.md",
  promotesTo: "_global/personal/cairn/2026-09-23-example-notes.md",
  bytesWritten: 12,
  contentSha256: "a".repeat(64),
  writeResult: {},
  updateResult: null,
  handoffResult: null,
};

void test("a corpus.write request carrying one kind parses to that kind", () => {
  const frame = parseSidecarFrame(requestFrame(writePayload));
  assert.equal(frame.type, "connector.action.request");
  assert.deepEqual(frame.type === "connector.action.request" ? frame.payload : null, writePayload);
});

void test("a corpus.write request is refused when its fields belong to another kind", () => {
  const illegalPayloads: Readonly<Record<string, Record<string, unknown>>> = {
    "a write carrying an update's fields": {
      kind: "write",
      mode: "replace",
      content: "x",
      source: "cairn-plane:owner:owner-1",
    },
    "an update without its mode": {
      kind: "update",
      relativePath: "_global/a-notes.md",
      content: "x",
      source: "cairn-plane:owner:owner-1",
    },
    "a handoff without its scope": {
      kind: "handoff-create",
      relativePath: "_global/handoffs/2026-09-23-a-handoff.md",
      content: "x",
      summary: "s",
      source: "cairn-plane:owner:owner-1",
    },
    "a topic proposal carrying a write's fields": {
      kind: "topic-proposal",
      relativePath: "_global/a-notes.md",
      content: "x",
      source: "cairn-plane:owner:owner-1",
    },
    "an unknown kind": { ...writePayload, kind: "delete" },
    "an unknown update mode": {
      kind: "update",
      relativePath: "_global/a-notes.md",
      mode: "replace_section",
      content: "x",
      source: "cairn-plane:owner:owner-1",
    },
    "a payload with no source": { ...writePayload, source: undefined },
    "a payload that switches off the secret scan": { ...writePayload, allowSecrets: true },
    "a payload that names allowSecrets false": { ...writePayload, allowSecrets: false },
  };
  for (const [label, payload] of Object.entries(illegalPayloads)) {
    assert.throws(() => parseSidecarFrame(requestFrame(payload)), UplinkWireError, label);
  }
});

void test("a corpus.write reply parses each of its four outcomes", () => {
  const written = parseConnectorFrame(replyFrame({ outcome: "written", written: writtenFacts }));
  assert.deepEqual(
    written.type === "connector.action.reply" && written.outcome === "ok" ? written.result : null,
    { outcome: "written", written: writtenFacts },
  );
  for (const refusal of expectedRefusalReasons) {
    const refused = parseConnectorFrame(replyFrame({ outcome: "guard-refused", refusal }));
    assert.deepEqual(
      refused.type === "connector.action.reply" && refused.outcome === "ok" ? refused.result : null,
      { outcome: "guard-refused", refusal },
    );
  }
  const rejected = parseConnectorFrame(replyFrame({
    outcome: "publisher-rejected",
    code: "UNKNOWN_TOPIC",
    message: "unknown topic slug(s): no-such-topic.",
  }));
  assert.deepEqual(
    rejected.type === "connector.action.reply" && rejected.outcome === "ok" ? rejected.result : null,
    { outcome: "publisher-rejected", code: "UNKNOWN_TOPIC", message: "unknown topic slug(s): no-such-topic." },
  );
  const unreadable = parseConnectorFrame(replyFrame({ outcome: "unreadable", detail: "tool text" }));
  assert.deepEqual(
    unreadable.type === "connector.action.reply" && unreadable.outcome === "ok" ? unreadable.result : null,
    { outcome: "unreadable", detail: "tool text" },
  );
});

void test("a corpus.write reply is refused when it breaks its own outcome's shape", () => {
  const illegalResults: Readonly<Record<string, Record<string, unknown>>> = {
    "a write carrying an update result": {
      outcome: "written",
      written: { ...writtenFacts, updateResult: { baseSha256: "", inPlace: true } },
    },
    "a write without its write result": {
      outcome: "written",
      written: { ...writtenFacts, writeResult: null },
    },
    "a written reply with no content hash": {
      outcome: "written",
      written: { ...writtenFacts, contentSha256: "" },
    },
    "a refusal reason outside the eleven": { outcome: "guard-refused", refusal: "disk-full" },
    "a publisher rejection with no code": { outcome: "publisher-rejected", message: "x" },
    "an unknown outcome": { outcome: "maybe" },
  };
  for (const [label, result] of Object.entries(illegalResults)) {
    assert.throws(() => parseConnectorFrame(replyFrame(result)), UplinkWireError, label);
  }
});
