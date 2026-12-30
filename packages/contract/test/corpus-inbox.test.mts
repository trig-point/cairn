import assert from "node:assert/strict";
import test from "node:test";
import { ZodError } from "zod";
import { parseClientMessage, parseServerMessage, wireMessageTable } from "../src/index.ts";
import type { FieldDefinition } from "../src/index.ts";
import {
  CORPUS_INBOX_REFUSAL_REASONS,
  UplinkWireError,
  parseConnectorFrame,
  parseSidecarFrame,
} from "../src/fleet.ts";

// Written out by hand so a reason added to or dropped from either list fails here.
const expectedInboxRefusals = [
  "entry-not-found",
  "outside-inbox",
  "collision",
  "wipe",
  "stale",
  "research-gate",
  "research-override-stale",
  "secret-detected",
  "secret-scan-failed",
] as const;

function enumValues(fieldDefinition: FieldDefinition | undefined): readonly string[] {
  if (fieldDefinition === undefined || fieldDefinition.kind !== "enum") {
    return [];
  }
  return fieldDefinition.values;
}

function issuePaths(parse: () => unknown): readonly string[] {
  try {
    parse();
  } catch (error) {
    assert.ok(error instanceof ZodError, `expected a ZodError, got ${String(error)}`);
    return error.issues.map((issue) => issue.path.join("."));
  }
  assert.fail("expected the frame to be rejected");
}

const blockTarget = {
  fingerprint: {
    documentId: "_global/personal/cairn/notes-research.md",
    fanout: { sessionId: "session-1", runId: "run-1" },
    verification: null,
    ledger: null,
  },
  clusters: [{
    clusterId: "cluster-1",
    claimIds: ["claim-1"],
    origins: ["origin-a"],
    importance: "vital",
    states: ["never-checked"],
  }],
  stagedSha256: "b".repeat(64),
  verdictKind: "block",
  unavailableReason: null,
} as const;

const listedEntry = {
  stagedRelativePath: "_inbox/_global/personal/cairn/notes.md",
  promotesTo: "_global/personal/cairn/notes.md",
  title: "Notes",
  op: "update",
  source: "cairn-plane:owner:owner-1",
  stagedAt: "2026-09-24T05:00:00.000Z",
  updatesPath: "_global/personal/cairn/notes.md",
  baseSha256: "a".repeat(64),
  proposedTopics: ["cairn"],
  proposedStatus: "Idea",
  clearProposedStatus: false,
  modifiedAt: "2026-09-24T05:00:00.000Z",
  bytes: 42,
  contentSha256: "c".repeat(64),
  diff: [
    { type: "ctx", text: "# Notes" },
    { type: "del", text: "old line" },
    { type: "add", text: "new line" },
  ],
  stagedBody: null,
  stagedBodyTruncated: false,
} as const;

const createEntry = { ...listedEntry, op: "create", diff: null, proposedStatus: null, stagedBody: "# Notes\n", stagedBodyTruncated: false } as const;

void test("the inbox refusal reasons are the hand-written list on both legs", () => {
  assert.deepEqual(CORPUS_INBOX_REFUSAL_REASONS, expectedInboxRefusals);
  assert.deepEqual(enumValues(wireMessageTable.error.fields.corpusInboxRefusal), expectedInboxRefusals);
});

void test("the three inbox requests round trip through the client validator", () => {
  const requests = [
    { type: "corpus.inbox", requestId: "request-1", nodeId: "node-a" },
    {
      type: "corpus.promote",
      requestId: "request-2",
      nodeId: "node-a",
      stagedRelativePath: listedEntry.stagedRelativePath,
      allowWipe: true,
    },
    {
      type: "corpus.discard",
      requestId: "request-3",
      nodeId: "node-a",
      stagedRelativePath: listedEntry.stagedRelativePath,
    },
  ] as const;
  for (const request of requests) {
    assert.deepEqual(parseClientMessage(request), request);
  }
});

void test("the three inbox replies round trip through the server validator", () => {
  const replies = [
    { type: "corpus.inbox.listing", requestId: "request-1", entries: [listedEntry, createEntry, { ...createEntry, stagedBodyTruncated: true }] },
    {
      type: "corpus.promoted",
      requestId: "request-2",
      stagedRelativePath: listedEntry.stagedRelativePath,
      promotesTo: listedEntry.promotesTo,
      stagedCleanupFailed: false,
      lockReleaseFailed: true,
    },
    { type: "corpus.discarded", requestId: "request-3", stagedRelativePath: listedEntry.stagedRelativePath },
  ] as const;
  for (const reply of replies) {
    assert.deepEqual(parseServerMessage(reply), reply);
  }
});

void test("retired promote keys are accepted and stripped on both legs", () => {
  const payload = { stagedRelativePath: listedEntry.stagedRelativePath, allowWipe: false };
  const browser = { type: "corpus.promote", requestId: "request-2", nodeId: "node-a", ...payload };
  for (const value of [undefined, null, false, 7, "old", [], { reason: "checked", expected: blockTarget }, { unexpected: true }]) {
    const legacy = { ...payload, researchOverride: value, researchEvidence: value };
    assert.doesNotThrow(() => parseClientMessage({ ...browser, ...legacy }));
    assert.deepEqual(parseClientMessage({ ...browser, ...legacy }), browser);
    assert.doesNotThrow(() => parseSidecarFrame(requestFrame("corpus.promote", legacy)));
    const parsed = parseSidecarFrame(requestFrame("corpus.promote", legacy));
    assert.ok(parsed.type === "connector.action.request" && parsed.action === "corpus.promote");
    assert.deepEqual(parsed.payload, payload);
  }
});

void test("the uplink carries a create's staged body, and rejects an entry with both, neither, or a flag without a body", () => {
  const listed = parseConnectorFrame(replyFrame("corpus.inbox", {
    outcome: "listed",
    entries: [createEntry, { ...createEntry, stagedBodyTruncated: true }],
  }));
  assert.ok(listed.type === "connector.action.reply" && listed.action === "corpus.inbox" && listed.outcome === "ok");
  assert.deepEqual(listed.result, { outcome: "listed", entries: [createEntry, { ...createEntry, stagedBodyTruncated: true }] });
  const rejected = [
    [{ ...listedEntry, stagedBody: "# Notes\n" }, /exactly one of diff and stagedBody/u],
    [{ ...createEntry, stagedBody: null }, /exactly one of diff and stagedBody/u],
    [{ ...createEntry, stagedBody: null, diff: listedEntry.diff, stagedBodyTruncated: true }, /stagedBodyTruncated/u],
    [{ ...createEntry, stagedBodyTruncated: undefined }, /stagedBodyTruncated/u],
  ] as const;
  for (const [entry, pattern] of rejected) {
    assert.throws(
      () => parseConnectorFrame(replyFrame("corpus.inbox", { outcome: "listed", entries: [entry] })),
      (error: unknown) => error instanceof UplinkWireError && pattern.test(error.message),
    );
  }
});

void test("an inbox refusal keeps attribution and ignores retired gate values", () => {
  for (const refusal of ["stale", "research-gate", "research-override-stale"]) {
    const current = { type: "error", requestId: "request-2", code: "corpus-inbox-refused", message: "blocked", corpusInboxRefusal: refusal };
    for (const researchGate of [undefined, null, false, 7, "old", [], { waivable: true, target: blockTarget }, { unexpected: true }]) {
      assert.doesNotThrow(() => parseServerMessage({ ...current, researchGate }));
      assert.deepEqual(parseServerMessage({ ...current, researchGate }), current);
    }
  }
  assert.deepEqual(
    issuePaths(() => parseServerMessage({ type: "error", requestId: "r", code: "corpus-inbox-refused", message: "m" })),
    ["corpusInboxRefusal"],
  );
  assert.deepEqual(
    issuePaths(() => parseServerMessage({ type: "error", requestId: "r", code: "internal", message: "m", corpusInboxRefusal: "stale" })),
    ["corpusInboxRefusal"],
  );
  assert.deepEqual(
    parseServerMessage({ type: "error", requestId: "r", code: "operator-session-required", message: "m" }),
    { type: "error", requestId: "r", code: "operator-session-required", message: "m" },
  );
});

function requestFrame(action: string, payload: unknown): string {
  return JSON.stringify({
    type: "connector.action.request",
    requestId: "request-1",
    nodeId: "node-canonical",
    budgetMs: 1_000,
    fence: 1,
    daemonGeneration: 1,
    action,
    payload,
  });
}

function replyFrame(action: string, result: unknown): string {
  return JSON.stringify({
    type: "connector.action.reply",
    requestId: "request-1",
    action,
    outcome: "ok",
    result,
  });
}

void test("the uplink parses each inbox request to its own action", () => {
  const inbox = parseSidecarFrame(requestFrame("corpus.inbox", {}));
  assert.equal(inbox.type === "connector.action.request" && inbox.action, "corpus.inbox");

  const promote = parseSidecarFrame(requestFrame("corpus.promote", {
    stagedRelativePath: listedEntry.stagedRelativePath,
    allowWipe: false,
  }));
  assert.ok(promote.type === "connector.action.request" && promote.action === "corpus.promote");
  assert.deepEqual(promote.payload, {
    stagedRelativePath: listedEntry.stagedRelativePath,
    allowWipe: false,
  });

  const discard = parseSidecarFrame(requestFrame("corpus.discard", { stagedRelativePath: listedEntry.stagedRelativePath }));
  assert.ok(discard.type === "connector.action.request" && discard.action === "corpus.discard");
  assert.deepEqual(discard.payload, { stagedRelativePath: listedEntry.stagedRelativePath });
});

void test("the uplink rejects an inbox request whose payload belongs to another action", () => {
  assert.throws(
    () => parseSidecarFrame(requestFrame("corpus.promote", { stagedRelativePath: listedEntry.stagedRelativePath })),
    (error: unknown) => error instanceof UplinkWireError && /allowWipe/u.test(error.message),
  );
  assert.throws(
    () => parseSidecarFrame(requestFrame("corpus.discard", { kind: "write", relativePath: "x.md" })),
    (error: unknown) => error instanceof UplinkWireError && /stagedRelativePath/u.test(error.message),
  );
});

void test("the uplink parses each inbox reply, success and refusal", () => {
  const listed = parseConnectorFrame(replyFrame("corpus.inbox", { outcome: "listed", entries: [listedEntry] }));
  assert.ok(listed.type === "connector.action.reply" && listed.action === "corpus.inbox" && listed.outcome === "ok");
  assert.deepEqual(listed.result, { outcome: "listed", entries: [listedEntry] });

  const promotedFacts = {
    stagedRelativePath: listedEntry.stagedRelativePath,
    promotesTo: listedEntry.promotesTo,
    stagedCleanupFailed: false,
    lockReleaseFailed: false,
  };
  const promoted = parseConnectorFrame(replyFrame("corpus.promote", { outcome: "promoted", promoted: promotedFacts }));
  assert.ok(promoted.type === "connector.action.reply" && promoted.action === "corpus.promote" && promoted.outcome === "ok");
  assert.deepEqual(promoted.result, { outcome: "promoted", promoted: promotedFacts });

  const gate = { outcome: "inbox-refused", refusal: "research-gate", detail: "blocked", researchGate: { waivable: true, target: blockTarget } };
  assert.doesNotThrow(() => parseConnectorFrame(replyFrame("corpus.promote", gate)));
  const refused = parseConnectorFrame(replyFrame("corpus.promote", gate));
  assert.ok(refused.type === "connector.action.reply" && refused.outcome === "ok");
  // A refusal without secretScan, as every frame before CAI-2067 was, parses with it null.
  assert.deepEqual(refused.result, { outcome: "inbox-refused", refusal: "research-gate", detail: "blocked", secretScan: null });

  const guard = parseConnectorFrame(replyFrame("corpus.discard", { outcome: "guard-refused", refusal: "root-is-snapshot" }));
  assert.ok(guard.type === "connector.action.reply" && guard.outcome === "ok");
  assert.deepEqual(guard.result, { outcome: "guard-refused", refusal: "root-is-snapshot" });

  const discarded = parseConnectorFrame(replyFrame("corpus.discard", { outcome: "discarded", stagedRelativePath: listedEntry.stagedRelativePath }));
  assert.ok(discarded.type === "connector.action.reply" && discarded.outcome === "ok");
  assert.deepEqual(discarded.result, { outcome: "discarded", stagedRelativePath: listedEntry.stagedRelativePath });
});

void test("a promote reply carries the proposal outcome across both legs, and an older peer's reply without it stays without it", () => {
  const proposals = {
    topicsApplied: ["cairn-web"],
    topicsSkipped: ["not-live"],
    topicsFailed: ["broken-topic"],
    statusApplied: "Final Review",
    statusCleared: false,
  } as const;
  const facts = {
    stagedRelativePath: listedEntry.stagedRelativePath,
    promotesTo: listedEntry.promotesTo,
    stagedCleanupFailed: false,
    lockReleaseFailed: false,
  };

  const promoted = parseConnectorFrame(replyFrame("corpus.promote", { outcome: "promoted", promoted: { ...facts, proposals } }));
  assert.ok(promoted.type === "connector.action.reply" && promoted.action === "corpus.promote" && promoted.outcome === "ok");
  assert.deepEqual(promoted.result, { outcome: "promoted", promoted: { ...facts, proposals } });
  const reply = { type: "corpus.promoted", requestId: "request-2", ...facts, proposals };
  assert.deepEqual(parseServerMessage(reply), reply);

  const older = parseConnectorFrame(replyFrame("corpus.promote", { outcome: "promoted", promoted: facts }));
  assert.ok(older.type === "connector.action.reply" && older.action === "corpus.promote" && older.outcome === "ok");
  assert.deepEqual(older.result, { outcome: "promoted", promoted: facts });
  const olderReply = { type: "corpus.promoted", requestId: "request-2", ...facts } as const;
  assert.deepEqual(parseServerMessage(olderReply), olderReply);

  assert.throws(
    () => parseConnectorFrame(replyFrame("corpus.promote", { outcome: "promoted", promoted: { ...facts, proposals: { ...proposals, statusApplied: "Done" } } })),
    UplinkWireError,
  );
  assert.throws(() => parseServerMessage({ ...reply, proposals: { ...proposals, topicsFailed: undefined } }), ZodError);
});

const secretScan = {
  findings: [
    { kind: "GitHub personal access token", where: "text", line: 6, column: null },
    { kind: "credential assignment", where: "frontmatter", line: 3, column: 1 },
    { kind: "Slack token", where: "path", line: null, column: null },
  ],
  topicProposal: false,
  destinationSha256: "a".repeat(64),
  destinationDisplay: "_global/personal/proj/‹redacted:Slack token›.md",
} as const;

void test("a secret-detected refusal carries its findings to the browser, and no other refusal carries any (CAI-2067)", () => {
  const detected = {
    type: "error",
    requestId: "request-3",
    code: "corpus-inbox-refused",
    message: "not promoted",
    corpusInboxRefusal: "secret-detected",
    secretScan,
  } as const;
  assert.deepEqual(parseServerMessage(detected), detected);
  const scanFailed = { type: "error", requestId: "r", code: "corpus-inbox-refused", message: "m", corpusInboxRefusal: "secret-scan-failed" } as const;
  assert.deepEqual(parseServerMessage(scanFailed), scanFailed);

  assert.deepEqual(issuePaths(() => parseServerMessage({ ...detected, secretScan: undefined })), ["secretScan"]);
  assert.deepEqual(issuePaths(() => parseServerMessage({ ...scanFailed, secretScan })), ["secretScan"]);
  // Compared as segments: a dotted issue path reads as a hostname to the config guard.
  const segments = (parse: () => unknown): string[][] => issuePaths(parse).map((path) => path.split("."));
  assert.deepEqual(segments(() => parseServerMessage({ ...detected, secretScan: { ...secretScan, findings: [] } })), [["secretScan", "findings"]]);
  assert.deepEqual(
    segments(() => parseServerMessage({ ...detected, secretScan: { ...secretScan, findings: [{ ...secretScan.findings[0], where: "key" }] } })),
    [["secretScan", "findings", "0", "where"]],
  );
});

void test("the uplink carries a secret-detected refusal typed, and tolerates an older refusal without the field (CAI-2067)", () => {
  const detected = { outcome: "inbox-refused", refusal: "secret-detected", detail: "not promoted", secretScan };
  const parsed = parseConnectorFrame(replyFrame("corpus.promote", detected));
  assert.ok(parsed.type === "connector.action.reply" && parsed.outcome === "ok");
  assert.deepEqual(parsed.result, detected);

  const failed = { outcome: "inbox-refused", refusal: "secret-scan-failed", detail: "could not run", secretScan: null };
  const parsedFailure = parseConnectorFrame(replyFrame("corpus.promote", failed));
  assert.ok(parsedFailure.type === "connector.action.reply" && parsedFailure.outcome === "ok");
  assert.deepEqual(parsedFailure.result, failed);

  // An older connector's refusal has no secretScan key at all.
  const older = { outcome: "inbox-refused", refusal: "stale", detail: "moved", researchGate: null };
  assert.doesNotThrow(() => parseConnectorFrame(replyFrame("corpus.promote", older)));
  const parsedOlder = parseConnectorFrame(replyFrame("corpus.promote", older));
  assert.ok(parsedOlder.type === "connector.action.reply" && parsedOlder.outcome === "ok");
  assert.deepEqual(parsedOlder.result, { outcome: "inbox-refused", refusal: "stale", detail: "moved", secretScan: null });

  assert.throws(
    () => parseConnectorFrame(replyFrame("corpus.promote", { ...detected, secretScan: null })),
    (error: unknown) => error instanceof UplinkWireError && /secretScan/u.test(error.message),
  );
  assert.throws(
    () => parseConnectorFrame(replyFrame("corpus.promote", { ...older, secretScan })),
    (error: unknown) => error instanceof UplinkWireError && /secretScan/u.test(error.message),
  );
  assert.throws(
    () => parseConnectorFrame(replyFrame("corpus.promote", { ...detected, secretScan: { ...secretScan, findings: [] } })),
    (error: unknown) => error instanceof UplinkWireError && /at least one finding/u.test(error.message),
  );
  assert.throws(
    () => parseConnectorFrame(replyFrame("corpus.promote", {
      ...detected,
      secretScan: { ...secretScan, findings: [{ ...secretScan.findings[0], line: 0 }] },
    })),
    (error: unknown) => error instanceof UplinkWireError && /line/u.test(error.message),
  );
});

void test("the approval request cannot carry an operator identity", () => {
  const request = {
    type: "corpus.approval", requestId: "save", nodeId: "canonical", controlEpoch: "active",
    request: { op: "save", saveId: "02b50986-2eb6-4bac-af29-d4b3906948c8", rootId: "a".repeat(64), approvalRequired: false },
  };
  assert.deepEqual(parseClientMessage(request), request);
  const withProof = { ...request, request: { ...request.request, personProof: '{"id":"answer","response":{}}' } };
  assert.deepEqual(parseClientMessage(withProof), withProof);
  const accessIdentity = "supplied@cairn.invalid";
  for (const invalid of [{ ...request, accessIdentity }, { ...request, request: { ...request.request, accessIdentity } }]) {
    assert.throws(() => parseClientMessage(invalid), ZodError);
  }
});
