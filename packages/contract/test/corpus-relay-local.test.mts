import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { resolveCorpusRelaySocketPath } from "../src/config.ts";
import {
  UplinkWireError,
  parseCorpusRelayLocalReply,
  parseCorpusRelayLocalRequest,
  type CorpusRelayLocalReply,
} from "../src/fleet.ts";

const OPERATION_ID = "caller:local-relay-1";
const SOCKET_NAME = ["corpus-relay", "sock"].join(".");

function requestLine(payload: Readonly<Record<string, unknown>>, extra: Readonly<Record<string, unknown>> = {}): string {
  return JSON.stringify({ relay: 1, operationId: OPERATION_ID, canonicalNodeId: "jetliner", payload, ...extra });
}

const WRITE = { kind: "write", relativePath: "_global/personal/cairn/2026-10-12-local.md", content: "# Local\n" } as const;

void test("the relay socket sits in the connector's state root, or a pipe named for it on Windows", () => {
  assert.equal(resolveCorpusRelaySocketPath("/state/connector", "darwin"), join("/state/connector", SOCKET_NAME));
  const pipe = resolveCorpusRelaySocketPath("/state/connector", "win32");
  assert.match(pipe, /^\\\\\.\\pipe\\cairn-corpus-relay-[0-9a-f]{24}$/u);
  assert.equal(resolveCorpusRelaySocketPath("/state/connector", "win32"), pipe, "the same root names the same pipe");
  assert.notEqual(resolveCorpusRelaySocketPath("/state/other", "win32"), pipe, "two installs on one machine stay apart");
  assert.throws(() => resolveCorpusRelaySocketPath("state/connector", "darwin"));
});

void test("a local request carries one write through the host's payload rules", () => {
  assert.deepEqual(parseCorpusRelayLocalRequest(requestLine(WRITE)), {
    relay: 1,
    operationId: OPERATION_ID,
    canonicalNodeId: "jetliner",
    payload: WRITE,
  });
});

void test("empty optional text is treated as absent, so it never reaches the uplink parser that refuses it", () => {
  const topic = parseCorpusRelayLocalRequest(requestLine({ kind: "topic-proposal", slug: "relay", title: "Relay", description: "" }));
  assert.deepEqual(topic.payload, { kind: "topic-proposal", slug: "relay", title: "Relay" });
  const update = parseCorpusRelayLocalRequest(requestLine({
    kind: "update",
    relativePath: WRITE.relativePath,
    mode: "replace",
    content: "x\n",
    section: "",
    status: "",
  }));
  assert.deepEqual(update.payload, { kind: "update", relativePath: WRITE.relativePath, mode: "replace", content: "x\n" });
});

const REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["another local version", requestLine(WRITE, { relay: 2 })],
  ["no local version", JSON.stringify({ operationId: OPERATION_ID, canonicalNodeId: "jetliner", payload: WRITE })],
  ["a source", requestLine({ ...WRITE, source: "someone" })],
  ["allowSecrets", requestLine({ ...WRITE, allowSecrets: true })],
  ["a fifth kind", requestLine({ kind: "promote", relativePath: "a.md" })],
  ["an unknown top-level field", requestLine(WRITE, { nodeId: "mac" })],
  ["an operation ID outside the caller form", requestLine(WRITE, { operationId: "bad id" })],
  ["text that is not JSON", "{not json"],
];

for (const [name, line] of REFUSED) {
  void test(`a local request with ${name} is refused`, () => {
    assert.doesNotThrow(() => parseCorpusRelayLocalRequest(requestLine(WRITE)));
    assert.throws(() => parseCorpusRelayLocalRequest(line), UplinkWireError);
  });
}

void test("a local reply round-trips a written result, a host error and a version refusal", () => {
  const replies: CorpusRelayLocalReply[] = [
    {
      relay: 1,
      operationId: OPERATION_ID,
      sent: true,
      result: {
        outcome: "written",
        written: {
          kind: "write",
          stagedRelativePath: "_inbox/a.md",
          promotesTo: "a.md",
          bytesWritten: 8,
          contentSha256: "f".repeat(64),
          writeResult: {},
          updateResult: null,
          handoffResult: null,
        },
      },
    },
    { relay: 1, operationId: OPERATION_ID, sent: true, result: { outcome: "error", code: "canonical-unreachable", message: "m" } },
    { relay: 1, sent: false, result: { outcome: "error", code: "version-mismatch", message: "m" } },
  ];
  for (const reply of replies) {
    assert.deepEqual(parseCorpusRelayLocalReply(JSON.stringify(reply)), reply);
  }
  assert.throws(() => parseCorpusRelayLocalReply(JSON.stringify({
    relay: 1,
    sent: false,
    result: { outcome: "error", code: "version-mismatch", message: "m", corpusWriteRefusal: "root-is-snapshot" },
  })), UplinkWireError);
});

void test("a topic naming and its identity receipt cross the relay", () => {
  const statement = {name: "Raft", operator_confirmed: true, new_topic_confirmed: true};
  const request = parseCorpusRelayLocalRequest(JSON.stringify({relay: 1, operationId: "knowledge:name", canonicalNodeId: "canonical",
    payload: {kind: "knowledge-record", statement}}));
  assert.deepEqual(request.payload, {kind: "knowledge-record", statement});
  const result = {outcome: "knowledge-topic-named", receipt: {topicId: "11111111-1111-4111-8111-111111111111", alreadyRecorded: false}};
  assert.deepEqual(parseCorpusRelayLocalReply(JSON.stringify({relay: 1, operationId: "knowledge:name", sent: true, result})).result, result);
});
