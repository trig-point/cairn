import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CORPUS_RELAY_LOCAL_ERROR_CODES, knowledgeNameReceiptSchema, knowledgeRecordReceiptSchema, type CorpusWriteActionPayload, type CorpusWriteActionResult,
} from "@cairn/contract/fleet";
import { aidbWrite, PENDING_TOPIC_SUGGESTIONS_LINE } from "@cairn/corpus-core";
import { formatWriteRefusal, type WriteErrorCode } from "@cairn/corpus-core/errors";
import { forwardedToolResult, writeSuccessText } from "@cairn/corpus-core/write-forwarding";
import fc from "fast-check";
import {
  GUARD_REFUSAL_PROSE,
  interpretPublisherReply,
  KNOWLEDGE_REPLIES,
  isDefinitePublisherReply,
  isUnconfirmedPublisherCode,
  publisherReplyKind,
  publisherToolCall,
  type PublisherReply,
} from "../src/corpus/publisher-reply.ts";

type CapturedCase = Readonly<{
  name: string;
  payload: CorpusWriteActionPayload;
  reply: PublisherReply;
}>;

const captured = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/corpus-publisher-replies.json", import.meta.url)),
    "utf8",
  ),
) as Readonly<{ bundleRevision: string; cases: readonly CapturedCase[] }>;

void test("a knowledge receipt requires an audit with the same observation and calibration outcome", () => {
  const receipt = {topicId: "11111111-1111-4111-8111-111111111111", sourceId: "22222222-2222-4222-8222-222222222222",
    calibration: "exited", alreadyRecorded: false};
  const reply = {isError: false, text: JSON.stringify(receipt), structuredContent: receipt};
  const audit = {tool: "knowledge_record", outcome: "knowledge-recorded", receipt};
  const parse = (stderr: string) => interpretPublisherReply("knowledge-record", {...reply, stderr});
  assert.deepEqual(parse(`[cairn-mcp audit] ${JSON.stringify(audit)}`), {outcome: "knowledge-recorded", receipt});
  for (const malformed of [{...audit, receipt: {...receipt, calibration: "calibrated"}}, {...audit, tool: "aidb_write"}]) {
    assert.equal(parse(`[cairn-mcp audit] ${JSON.stringify(malformed)}`).outcome, "unreadable");
  }
  assert.equal(parse("").outcome, "unreadable");
});

void test("a topic naming calls its own tool and requires that tool's audit line", () => {
  const payload: CorpusWriteActionPayload = {kind: "knowledge-record", source: "node", operationId: "knowledge:name",
    statement: {name: "Raft", operator_confirmed: true, new_topic_confirmed: true}};
  assert.deepEqual(publisherToolCall(payload), {toolName: "knowledge_name_topic",
    toolArguments: {name: "Raft", operator_confirmed: true, new_topic_confirmed: true, operation_id: "knowledge:name"}});
  const receipt = {topicId: "11111111-1111-4111-8111-111111111111", alreadyRecorded: false};
  const audit = {tool: "knowledge_name_topic", outcome: "knowledge-topic-named", receipt};
  const parse = (entry: unknown) => interpretPublisherReply(publisherReplyKind(payload),
    {isError: false, text: JSON.stringify(receipt), structuredContent: receipt, stderr: `[cairn-mcp audit] ${JSON.stringify(entry)}`});
  assert.deepEqual(parse(audit), {outcome: "knowledge-topic-named", receipt});
  assert.equal(isDefinitePublisherReply(parse(audit)), true);
  assert.equal(parse({...audit, tool: "knowledge_record"}).outcome, "unreadable");
});

void test("each knowledge write reads its own receipt and audit outcome", () => {
  assert.deepEqual(KNOWLEDGE_REPLIES, {
    "knowledge-record": {schema: knowledgeRecordReceiptSchema, outcome: "knowledge-recorded"},
    "knowledge-name": {schema: knowledgeNameReceiptSchema, outcome: "knowledge-topic-named"},
  });
});

function capturedCase(name: string): CapturedCase {
  const found = captured.cases.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(`the fixture has no ${name} case`);
  }
  return found;
}

function interpret(name: string, reply?: Partial<PublisherReply>) {
  const entry = capturedCase(name);
  return interpretPublisherReply(entry.payload.kind, { ...entry.reply, ...reply });
}

// The eleven prose reasons as the bundle printed them, written out apart from the adapter's table
// so a reworded or dropped entry there fails here.
const expectedGuardProse = {
  "no-canonical-config": "no canonical configuration on this host",
  "not-canonical-host": "host is not the canonical host",
  "root-is-snapshot": "root is an installed snapshot",
  "not-authoring-root": "root is not the authoring root",
  "snapshot-marker-present": "root carries a snapshot marker",
  "root-unresolvable": "root cannot be resolved",
  "authoring-root-unresolvable": "the configured authoring root cannot be resolved",
  "destination-is-snapshot": "the write destination is an installed snapshot",
  "destination-escapes-authoring-root": "the write destination escapes the authoring root",
  "destination-unresolvable": "the write destination cannot be resolved",
  "destination-dangling-symlink": "the write destination passes through a link that does not resolve",
} as const;

void test("each kind's captured success reads as written with the audit line's content hash", () => {
  const expected = {
    write: { kind: "write", staged: "_inbox/_global/personal/cairn/2026-09-23-sandbox-notes.md" },
    "update-in-place": { kind: "update", staged: "_inbox/_global/personal/cairn/2026-09-23-sandbox-notes.md" },
    "update-staged": { kind: "update", staged: "_inbox/_global/personal/cairn/2026-09-23-seed-notes.md" },
    "topic-proposal": { kind: "topic-proposal", staged: "_inbox/_topics/sandbox-topic.md" },
    "handoff-create": {
      kind: "handoff-create",
      staged: "_global/personal/cairn/handoffs/2026-09-23-sandbox-handoff.md",
    },
  } as const;
  for (const [name, expectation] of Object.entries(expected)) {
    const result = interpret(name);
    assert.equal(result.outcome, "written", name);
    if (result.outcome !== "written") {
      continue;
    }
    assert.equal(result.written.kind, expectation.kind, name);
    assert.equal(result.written.stagedRelativePath, expectation.staged, name);
    const auditLine = capturedCase(name).reply.stderr
      .split("\n")
      .find((line) => line.includes(`"resolved":`) && line.includes(expectation.staged));
    assert.ok(auditLine !== undefined, name);
    assert.ok(auditLine.includes(`"sha256":"${result.written.contentSha256}"`), name);
  }
});

void test("a captured non-guard publisher error crosses as publisher-rejected with its code and text", () => {
  const unknownTopic = interpret("unknown-topic");
  assert.equal(unknownTopic.outcome, "publisher-rejected");
  assert.equal(unknownTopic.outcome === "publisher-rejected" ? unknownTopic.code : "", "UNKNOWN_TOPIC");
  assert.match(
    unknownTopic.outcome === "publisher-rejected" ? unknownTopic.message : "",
    /^unknown topic slug\(s\): no-such-topic\./u,
  );
  const missingSection = interpret("section-not-found");
  assert.equal(missingSection.outcome === "publisher-rejected" ? missingSection.code : "", "SECTION_NOT_FOUND");
});

void test("a lowercase config refusal crosses as publisher-rejected with its code and text", () => {
  // Observed from a canonical machine's publisher on 2026-10-21 (CAI-3123).
  const result = interpret("unknown-topic", {
    text: "[config-invalid] the Cairn config is invalid, so the write was not sent",
    stderr: "",
  });
  assert.deepEqual(result, {
    outcome: "publisher-rejected",
    code: "config-invalid",
    message: "the Cairn config is invalid, so the write was not sent",
  });
});

// The route codes come from the publisher's own refusals before it relays; the rest come from the relay socket.
const routeCodes = ["config-invalid", "NO_CORPUS", "stale-bundle", "bundle-staleness-unknown", "connector-relay-down", "validation-failed"];
const localWriteCodes = [
  "INVALID_PATH", "INVALID_FILENAME", "INVALID_FRONTMATTER", "CONVENTION_VIOLATION", "CONTENT_TOO_LARGE",
  "SECRET_DETECTED", "SECRET_SCAN_FAILED", "ALREADY_EXISTS", "SYMLINK_IN_PATH", "ESCAPES_INBOX", "ESCAPES_ROOT", "NOT_A_HANDOFF",
  "STALE_INDEX", "NOT_FOUND", "PROPOSAL_ON_HANDOFF", "HANDOFF_SUPERSEDED", "SECTION_NOT_FOUND",
  "WOULD_DELETE_BODY", "UNKNOWN_TOPIC", "CORPUS_INCOMPLETE", "UNKNOWN_STATUS", "STATUS_CONFLICT",
  "INVALID_TOPIC_SLUG", "INVALID_TOPIC_TITLE", "TOPIC_EXISTS", "CORPUS_WRITE_REFUSED", "DURABILITY_UNCONFIRMED",
  "LIVE_DURABILITY_UNCONFIRMED", "PUBLISHER_ORPHANED", "STAGED_DOC_CONFLICT", "DEADLINE_EXCEEDED", "IO_ERROR",
  "LIVE_DOC_CONFLICT", "EXPECTED_HASH_REQUIRED",
] as const satisfies readonly WriteErrorCode[];
// Fails typecheck if the publisher adds a write error code not listed here.
const everyLocalWriteCodeListed: [Exclude<WriteErrorCode, (typeof localWriteCodes)[number]>] extends [never] ? true : false = true;
const expectedUnconfirmedCodes: ReadonlySet<string> = new Set(["DURABILITY_UNCONFIRMED", "LIVE_DURABILITY_UNCONFIRMED", "delivery-unconfirmed", "internal"]);

void test("every definite route and relay refusal crosses as publisher-rejected", () => {
  const definiteCodes = [...routeCodes, ...CORPUS_RELAY_LOCAL_ERROR_CODES].filter((code) => !expectedUnconfirmedCodes.has(code));
  for (const code of definiteCodes) {
    const result = interpret("unknown-topic", { text: formatWriteRefusal(code, "nothing was sent"), stderr: "" });
    assert.deepEqual(result, { outcome: "publisher-rejected", code, message: "nothing was sent" }, code);
  }
});

void test("only the codes after which a write may have landed leave it unconfirmed", () => {
  assert.equal(everyLocalWriteCodeListed, true);
  const knownCodes: readonly string[] = [...routeCodes, ...CORPUS_RELAY_LOCAL_ERROR_CODES, ...localWriteCodes, "HANDOFF_ERROR"];
  for (const code of expectedUnconfirmedCodes) {
    assert.ok(knownCodes.includes(code), code);
  }
  for (const code of knownCodes) {
    assert.equal(isUnconfirmedPublisherCode(code), expectedUnconfirmedCodes.has(code), code);
  }
});

void test("a reply is definite when it published or refused with nothing published", () => {
  const rows: ReadonlyArray<readonly [CorpusWriteActionResult, boolean]> = [
    [interpret("write"), true],
    [{ outcome: "guard-refused", refusal: "not-canonical-host" }, true],
    [{ outcome: "publisher-rejected", code: "DEADLINE_EXCEEDED", message: "m" }, true],
    [{ outcome: "publisher-rejected", code: "STALE_INDEX", message: "m" }, true],
    [{ outcome: "publisher-rejected", code: "DURABILITY_UNCONFIRMED", message: "m" }, false],
    [{ outcome: "publisher-rejected", code: "internal", message: "m" }, false],
    [{ outcome: "unreadable", detail: "d" }, false],
  ];
  for (const [result, definite] of rows) {
    assert.equal(isDefinitePublisherReply(result), definite, JSON.stringify(result));
  }
});

void test("a relayed internal error crosses with its code for the executor to leave unconfirmed", () => {
  const result = interpret("unknown-topic", { text: formatWriteRefusal("internal", "the relay failed"), stderr: "" });
  assert.deepEqual(result, { outcome: "publisher-rejected", code: "internal", message: "the relay failed" });
  assert.equal(isUnconfirmedPublisherCode("internal"), true);
});

void test("any code in either label shape the publisher writes parses back to itself", () => {
  const publisherCode = fc.oneof(fc.stringMatching(/^[A-Z][A-Z_]*$/u), fc.stringMatching(/^[a-z][a-z-]*$/u))
    .filter((code) => code !== "CORPUS_WRITE_REFUSED");
  fc.assert(fc.property(publisherCode, fc.string(), (code, message) => {
    const result = interpret("unknown-topic", { text: formatWriteRefusal(code, message), stderr: "" });
    assert.equal(result.outcome, "publisher-rejected");
    assert.equal(result.outcome === "publisher-rejected" ? result.code : "", code);
  }));
});

function relayedRefusalText(refusal: string): string {
  const label = forwardedToolResult(
    { outcome: "failed", code: "corpus-write-refused", message: "the canonical machine refused the write", refusal },
    () => assert.fail("a refusal has no success text"),
  );
  return label.content[0].text;
}

void test("a relayed guard refusal crosses as its typed reason", () => {
  for (const refusal of Object.keys(expectedGuardProse)) {
    const result = interpret("not-canonical-host", { text: relayedRefusalText(refusal), stderr: "" });
    assert.deepEqual(result, { outcome: "guard-refused", refusal }, refusal);
  }
});

void test("a relayed refusal label the connector cannot type crosses as unreadable", () => {
  const unknownReason = interpret("not-canonical-host", { text: relayedRefusalText("root-is-haunted"), stderr: "" });
  assert.deepEqual(unknownReason, {
    outcome: "unreadable",
    detail: "The guard refusal names a reason this connector does not know.",
  });
  const reasonOnAnotherCode = interpret("not-canonical-host", {
    text: "[config-invalid: not-canonical-host] refused",
    stderr: "",
  });
  assert.deepEqual(reasonOnAnotherCode, {
    outcome: "unreadable",
    detail: "The publisher's error text carries no bracketed code.",
  });
});

void test("captured guard refusals cross as their typed reason", () => {
  assert.deepEqual(interpret("snapshot-marker-present"), {
    outcome: "guard-refused",
    refusal: "snapshot-marker-present",
  });
  assert.deepEqual(interpret("not-canonical-host"), {
    outcome: "guard-refused",
    refusal: "not-canonical-host",
  });
});

void test("every one of the eleven refusal proses maps to its own reason and to no other", () => {
  assert.deepEqual(GUARD_REFUSAL_PROSE, expectedGuardProse);
  for (const [refusal, prose] of Object.entries(expectedGuardProse)) {
    assert.deepEqual(
      interpret("not-canonical-host", { text: `[CORPUS_WRITE_REFUSED] ${prose}: detail of ${refusal}` }),
      { outcome: "guard-refused", refusal },
      refusal,
    );
  }
});

void test("sanitized guard refusals keep every typed reason without a filesystem path", () => {
  const sentinelPath = join(tmpdir(), "CAI-2073-sentinel", "config.json");
  for (const [refusal, prose] of Object.entries(expectedGuardProse)) {
    const text = formatWriteRefusal("CORPUS_WRITE_REFUSED", `${prose}: expected ${sentinelPath}`);
    const result = interpret("not-canonical-host", {
      text,
      stderr: `[cairn-mcp audit] {"error":"${sentinelPath} was refused"}`,
    });

    assert.deepEqual(result, { outcome: "guard-refused", refusal }, refusal);
    assert.equal(JSON.stringify(result).includes("CAI-2073-sentinel"), false, refusal);
  }
});

void test("an unreadable publisher reply does not return its tool text or stderr", () => {
  const sentinelPath = join(tmpdir(), "CAI-2073-sentinel", "audit.json");
  const result = interpret("not-canonical-host", {
    text: `[CORPUS_WRITE_REFUSED] unknown guard reason at ${sentinelPath}`,
    stderr: `[cairn-mcp audit] {"error":"raw publisher failure at ${sentinelPath}"}`,
  });

  assert.equal(result.outcome, "unreadable");
  assert.equal(
    result.outcome === "unreadable" ? result.detail : "",
    "The guard refusal names a reason this connector does not know.",
  );
  assert.equal(JSON.stringify(result).includes("CAI-2073-sentinel"), false);
});

void test("publisher rejections preserve their code and reason without filesystem diagnostics", () => {
  const sentinelPath = join(tmpdir(), "CAI-2073-sentinel", "current.json");
  const result = interpret("unknown-topic", {
    text: `[IO_ERROR] cannot read the snapshot pointer at ${sentinelPath}: EACCES: permission denied, open '${sentinelPath}'`,
  });

  assert.equal(result.outcome, "publisher-rejected");
  assert.equal(result.outcome === "publisher-rejected" ? result.code : "", "IO_ERROR");
  assert.match(result.outcome === "publisher-rejected" ? result.message : "", /cannot read the snapshot pointer/u);
  assert.equal(JSON.stringify(result).includes("CAI-2073-sentinel"), false);
  assert.equal(JSON.stringify(result).includes("EACCES:"), false);
});

void test("a success with no audit line crosses as unreadable with its parse reason only", () => {
  const entry = capturedCase("write");
  const stderrWithoutAudit = entry.reply.stderr
    .split("\n")
    .filter((line) => !line.startsWith("[cairn-mcp audit]"))
    .join("\n");
  const result = interpret("write", { stderr: stderrWithoutAudit });
  assert.equal(result.outcome, "unreadable");
  assert.match(result.outcome === "unreadable" ? result.detail : "", /Expected one aidb_write audit line/u);
  assert.equal(result.outcome === "unreadable" && result.detail.includes(entry.reply.text), false);
  assert.equal(result.outcome === "unreadable" && result.detail.includes("Publisher stderr:"), false);
});

void test("a malformed audit line crosses as unreadable", () => {
  const entry = capturedCase("write");
  const result = interpret("write", { stderr: `${entry.reply.stderr}\n[cairn-mcp audit] {"tool":"aidb_write",` });
  assert.equal(result.outcome, "unreadable");
  assert.match(result.outcome === "unreadable" ? result.detail : "", /An audit line is not JSON/u);
});

void test("an audit line for another path or another tool does not count, and two matches are refused", () => {
  const entry = capturedCase("handoff-create");
  const auditLine = entry.reply.stderr.split("\n").find((line) => line.includes("created-live"));
  assert.ok(auditLine !== undefined);
  const priorHeadLine = auditLine
    .replaceAll("2026-09-23-sandbox-handoff.md", "2026-09-22-prior-handoff.md")
    .replace("created-live", "rollback-failed");
  const otherToolLine = auditLine.replace(`"tool":"create_handoff"`, `"tool":"aidb_write"`);
  assert.equal(
    interpret("handoff-create", { stderr: `${entry.reply.stderr}\n${priorHeadLine}\n${otherToolLine}` }).outcome,
    "written",
  );
  const duplicated = interpret("handoff-create", { stderr: `${entry.reply.stderr}\n${auditLine}` });
  assert.equal(duplicated.outcome, "unreadable");
  assert.match(duplicated.outcome === "unreadable" ? duplicated.detail : "", /found 2/u);
});

void test("a tool text whose hash disagrees with its audit line crosses as unreadable", () => {
  const entry = capturedCase("write");
  const result = interpret("write", {
    text: entry.reply.text.replace(/sha256=[0-9a-f]{64}\./u, `sha256=${"0".repeat(64)}.`),
  });
  assert.equal(result.outcome, "unreadable");
});

void test("a success text that no longer parses crosses as unreadable", () => {
  const result = interpret("topic-proposal", { text: "Staged something somewhere." });
  assert.equal(result.outcome, "unreadable");
});

void test("the tool calls carry the tool's own argument names and never allow_secrets", () => {
  assert.deepEqual(publisherToolCall(capturedCase("update-in-place").payload), {
    toolName: "aidb_update",
    toolArguments: {
      relative_path: "_inbox/_global/personal/cairn/2026-09-23-sandbox-notes.md",
      mode: "replace_section",
      content: "The staged note, revised in place.\n",
      section: "Summary",
      source: "cairn-plane:owner:sandbox-owner",
    },
  });
  for (const entry of captured.cases) {
    assert.equal("allow_secrets" in publisherToolCall(entry.payload).toolArguments, false, entry.name);
  }
});

const liveHandoffUpdate = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/corpus-publisher-live-handoff-update.json", import.meta.url)),
    "utf8",
  ),
) as Readonly<{ bundleRevision: string; cases: readonly CapturedCase[] }>;

function liveHandoffUpdateCase(): CapturedCase {
  const found = liveHandoffUpdate.cases.find((entry) => entry.name === "update-live-handoff");
  if (found === undefined) {
    throw new Error("the live handoff fixture has no update-live-handoff case");
  }
  return found;
}

const LIVE_HANDOFF_PATH = "_global/personal/cairn/handoffs/2026-09-23-sandbox-handoff.md";

void test("a captured live handoff update reads as written at its live path", () => {
  const entry = liveHandoffUpdateCase();
  const result = interpretPublisherReply(entry.payload.kind, entry.reply);
  assert.equal(result.outcome, "written");
  assert.deepEqual(result.outcome === "written" ? result.written : null, {
    kind: "update",
    stagedRelativePath: LIVE_HANDOFF_PATH,
    promotesTo: LIVE_HANDOFF_PATH,
    bytesWritten: 497,
    contentSha256: "8ada1fba6b9aea5fbb3a19cbcdc97ac667a26394666a743df051dac54cb41b8d",
    writeResult: null,
    updateResult: {
      baseSha256: "290f0e8a895ad131af42f0957c4846475e9ac208cdc9a6f77970a6c2e7e7aae7",
      inPlace: true,
    },
    handoffResult: null,
  });
});

void test("a live handoff update whose stated hash disagrees with its audit line crosses as unreadable", () => {
  const entry = liveHandoffUpdateCase();
  const result = interpretPublisherReply(entry.payload.kind, {
    ...entry.reply,
    text: entry.reply.text.replace(/ sha256=[0-9a-f]{64}\./u, ` sha256=${"0".repeat(64)}.`),
  });
  assert.equal(result.outcome, "unreadable");
});

void test("a direct update reads as written only when its audit line records that publication", () => {
  const path = "_global/personal/cairn/notes.md";
  const [sha256, baseSha256] = ["a".repeat(64), "b".repeat(64)];
  const audit = {tool: "aidb_update", requested: path, resolved: `/corpus/${path}`, sha256, outcome: "published",
    publicationMode: "direct", bytesWritten: 42};
  const parse = (entry: unknown) => interpretPublisherReply("update", {isError: false,
    text: `A copy still waits at _inbox/${path}.\nThe document is no longer marked as reviewed.\n\nUpdated live at ${path} (42 bytes). sha256=${sha256}. base_sha256=${baseSha256}.`,
    stderr: `[cairn-mcp audit] ${JSON.stringify(entry)}`});
  assert.deepEqual(parse(audit), {outcome: "written", written: {kind: "update", stagedRelativePath: path, promotesTo: path,
    bytesWritten: 42, contentSha256: sha256, writeResult: null, handoffResult: null,
    updateResult: {baseSha256, inPlace: true, topicWarning: `A copy still waits at _inbox/${path}.\nThe document is no longer marked as reviewed.`}}});
  for (const wrong of [{...audit, outcome: "created"}, {...audit, bytesWritten: 41}, {...audit, sha256: baseSha256}]) {
    assert.equal(parse(wrong).outcome, "unreadable");
  }
});

const WINDOWS_AUTHORING_ROOT = String.raw`D:\corpus\AIDB`;

/** Rewrites every audit line's resolved path the way the publisher prints it on a Windows host. */
function windowsAuditStderr(stderr: string, resolvedFor: (relativePath: string) => string): string {
  return stderr.split("\n").map((line) => {
    if (!line.startsWith("[cairn-mcp audit] ")) return line;
    const entry = JSON.parse(line.slice("[cairn-mcp audit] ".length)) as Record<string, unknown>;
    const resolved = String(entry.resolved);
    const relativePath = resolved.slice(resolved.indexOf("/authoring/") + "/authoring/".length);
    return `[cairn-mcp audit] ${JSON.stringify({...entry, resolved: resolvedFor(relativePath)})}`;
  }).join("\n");
}

for (const name of ["write", "update-in-place", "update-staged", "handoff-create", "topic-proposal"]) {
  void test(`a ${name} audited at a native Windows path reads as written with that line's hash`, () => {
    const entry = capturedCase(name);
    const stderr = windowsAuditStderr(
      entry.reply.stderr,
      (relativePath) => `${WINDOWS_AUTHORING_ROOT}\\${relativePath.replaceAll("/", "\\")}`,
    );
    assert.ok(stderr.includes(String.raw`"resolved":"D:\\corpus\\AIDB\\`), name);
    const result = interpret(name, { stderr });
    assert.equal(result.outcome, "written", result.outcome === "unreadable" ? result.detail : name);
    assert.deepEqual(result, interpret(name), name);
  });
}

void test("a live receipt requires direct audit evidence for the same file, size and hash", () => {
  const path = "notes/direct.md";
  const sha256 = "c".repeat(64);
  const text = `Published to ${path} (42 bytes). sha256=${sha256}.`;
  const audit = { tool: "aidb_write", requested: path, resolved: join(tmpdir(), "_inbox", path), outcome: "published", publicationMode: "direct", bytesWritten: 42, sha256 };
  const read = (fields: Partial<typeof audit>) => interpretPublisherReply("write", {
    isError: false, text, stderr: `[cairn-mcp audit] ${JSON.stringify({ ...audit, ...fields })}`,
  });
  const result = read({});
  assert.equal(result.outcome, "written");
  assert.ok(result.outcome === "written" && result.written.stagedRelativePath === path);
  for (const fields of [{ bytesWritten: 41 }, { sha256: "d".repeat(64) }, { outcome: "created" },
    { publicationMode: "review" }, { requested: "other.md" }]) {
    assert.equal(read(fields).outcome, "unreadable");
  }
});

void test("a topic published live reads as written only when its audit line records that publication", () => {
  const path = "_topics/macro.md";
  const sha256 = "a".repeat(64);
  const audit = {tool: "aidb_propose_topic", requested: path, resolved: `/corpus/${path}`, sha256, outcome: "published",
    publicationMode: "direct", bytesWritten: 42};
  const parse = (entry: unknown) => interpretPublisherReply("topic-proposal", {isError: false,
    text: `Left out, not found: a.md.\n\nPublished topic to ${path} (42 bytes). sha256=${sha256}.`,
    stderr: `[cairn-mcp audit] ${JSON.stringify(entry)}`});
  assert.deepEqual(parse(audit), {outcome: "written", written: {kind: "topic-proposal", stagedRelativePath: path, promotesTo: path,
    bytesWritten: 42, contentSha256: sha256, writeResult: {topicWarning: "Left out, not found: a.md."}, updateResult: null, handoffResult: null}});
  for (const wrong of [{...audit, outcome: "created"}, {...audit, bytesWritten: 41}]) assert.equal(parse(wrong).outcome, "unreadable");
});

void test("a staged topic proposal keeps the line that says why it waits", () => {
  const path = "_inbox/_topics/macro.md";
  const why = "Waiting for approval, because Cairn could not confirm that approval is off: rights unproven";
  const result = interpretPublisherReply("topic-proposal", {isError: false,
    text: `${why}\n\nStaged new-topic proposal to ${path} (42 bytes). Promote it in the Inbox to mint _topics/macro.md (or discard).`,
    stderr: `[cairn-mcp audit] ${JSON.stringify({tool: "aidb_propose_topic", requested: "_topics/macro.md", resolved: `/corpus/${path}`,
      sha256: "a".repeat(64), outcome: "created"})}`});
  assert.ok(result.outcome === "written" && result.written.kind === "topic-proposal", JSON.stringify(result));
  assert.deepEqual(result.written.writeResult, {topicWarning: why});
});

void test("publisher-reply preserves a real aidbWrite topic warning with the pending suggestions line and topic roster", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-publisher-reply-warning-"));
  const previousConfig = process.env.AIDB_CORPUS_CONFIG;
  const previousLock = process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
  try {
    const authoringRoot = join(scratch, "authoring");
    mkdirSync(join(authoringRoot, "_topics"), { recursive: true });
    writeFileSync(join(authoringRoot, "_topics", "home.md"), "---\ntitle: Home\ndocs: []\ntickets: []\n---\n", "utf8");
    const publisherConfig = join(scratch, "publisher.json");
    writeFileSync(publisherConfig, JSON.stringify({
      corpusHome: join(scratch, "corpus-home"),
      remoteUrl: "file:///unused-remote",
      fetchIntervalMinutes: 5,
      freshnessWindowMinutes: 15,
      canonical: { host: hostname().split(".")[0], authoringRoot },
    }), "utf8");
    process.env.AIDB_CORPUS_CONFIG = publisherConfig;
    process.env.CAIRN_CORPUS_WRITE_LOCK_DB = join(scratch, "lock.db");

    const written = await aidbWrite({
      relativePath: "p/real-warning.md",
      content: "# Real warning\n\nBody.\n",
      source: "mcp:test",
      aidbRoot: authoringRoot,
    });
    const text = writeSuccessText(written);
    const auditLine = `[cairn-mcp audit] ${JSON.stringify({
      tool: "aidb_write",
      requested: "p/real-warning.md",
      resolved: written.absolutePath,
      sha256: written.contentSha256,
      outcome: "created",
    })}`;
    const interpreted = interpretPublisherReply("write", { isError: false, text, stderr: auditLine });
    assert.equal(interpreted.outcome, "written");
    if (interpreted.outcome !== "written" || interpreted.written.kind !== "write") {
      throw new Error("expected a written write result");
    }
    assert.equal(interpreted.written.contentSha256, written.contentSha256);
    assert.ok(interpreted.written.writeResult?.topicWarning?.includes(PENDING_TOPIC_SUGGESTIONS_LINE));
    assert.ok(interpreted.written.writeResult?.topicWarning?.includes("`home` | Home"));
  } finally {
    if (previousConfig === undefined) delete process.env.AIDB_CORPUS_CONFIG;
    else process.env.AIDB_CORPUS_CONFIG = previousConfig;
    if (previousLock === undefined) delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
    else process.env.CAIRN_CORPUS_WRITE_LOCK_DB = previousLock;
    rmSync(scratch, { recursive: true, force: true });
  }
});

void test("a root document named like its topic is read from its own audit line", () => {
  const path = "macro.md";
  const [sha256, other] = ["a".repeat(64), "b".repeat(64)];
  const line = (requested: string, resolved: string, hash: string) => `[cairn-mcp audit] ${JSON.stringify({tool: "aidb_write", requested, resolved,
    sha256: hash, outcome: "published", publicationMode: "direct", bytesWritten: 42})}`;
  const result = interpretPublisherReply("write", {isError: false, text: `Published to ${path} (42 bytes). sha256=${sha256}.`,
    stderr: [line(path, "/corpus/macro.md", sha256), line("_topics/macro.md", "/corpus/_topics/macro.md", other)].join("\n")});
  assert.equal(result.outcome, "written");
});
