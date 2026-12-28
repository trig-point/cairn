import type {
  CorpusWriteActionPayload,
  CorpusWriteActionResult,
  CorpusWriteKind,
  CorpusWriteRefusalReason,
  CorpusWrittenFacts,
} from "@cairn/contract/fleet";
import {
  isTopicNaming, knowledgeNameReceiptSchema, knowledgeRecordReceiptSchema, knowledgeRecordRefusalSchema,
} from "@cairn/contract/fleet";
import {sanitizeFilesystemRefusalMessage} from "@cairn/corpus-core/errors";
import type { PublisherToolCall } from "./mcp-stdio.ts";

/** The publisher's MCP tool for each kind, and the tool name its audit line carries. */
const PUBLISHER_TOOL_BY_KIND = {
  write: "aidb_write",
  update: "aidb_update",
  "handoff-create": "create_handoff",
  "topic-proposal": "aidb_propose_topic",
  "knowledge-record": "knowledge_record",
  "knowledge-name": "knowledge_name_topic",
} as const satisfies Readonly<Record<PublisherReplyKind, string>>;

/** A reply is read by what was asked, and one wire kind carries both knowledge writes. */
export type PublisherReplyKind = CorpusWriteKind | "knowledge-name";

export function publisherReplyKind(payload: CorpusWriteActionPayload): PublisherReplyKind {
  return payload.kind === "knowledge-record" && isTopicNaming(payload.statement) ? "knowledge-name" : payload.kind;
}

export const KNOWLEDGE_REPLIES = {
  "knowledge-record": {schema: knowledgeRecordReceiptSchema, outcome: "knowledge-recorded"},
  "knowledge-name": {schema: knowledgeNameReceiptSchema, outcome: "knowledge-topic-named"},
} as const;

/**
 * The prose each guard refusal's tool text carries, keyed by its wire reason. Copied by hand from
 * the bundle's replies, because the tool text names no code: a reworded reason in the publisher
 * reads as unreadable here until the fixtures are recaptured.
 */
export const GUARD_REFUSAL_PROSE = {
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
  "destination-dangling-symlink":
    "the write destination passes through a link that does not resolve",
} as const satisfies Readonly<Record<CorpusWriteRefusalReason, string>>;

const GUARD_REFUSAL_CODE = "CORPUS_WRITE_REFUSED";
/**
 * Codes after which the write may still have landed: unconfirmed durability on the local publisher,
 * an unanswered handoff from a relaying publisher, and a relayed `internal` (which includes failures
 * after the write began).
 */
const UNCONFIRMED_PUBLISHER_CODES: ReadonlySet<string> = new Set(["DURABILITY_UNCONFIRMED", "LIVE_DURABILITY_UNCONFIRMED", "delivery-unconfirmed", "internal"]);
/**
 * The local publisher writes UPPER_SNAKE codes. Route and relay refusals use kebab-case
 * (`config-invalid`, `stale-bundle`), and a relayed guard refusal reads `corpus-write-refused: <reason>` (CAI-3123).
 */
const PUBLISHER_ERROR_TEXT = /^\[(?:corpus-write-refused: ([a-z][a-z-]*)|([A-Z][A-Z_]*|[a-z][a-z-]*))\] ([\s\S]*)$/u;
const AUDIT_LINE_PREFIX = "[cairn-mcp audit] ";
const INBOX_PREFIX = "_inbox/";

export type PublisherReply = Omit<PublisherToolCall, "serverVersion">;

type StagingFacts = Readonly<{
  /** The hash the tool text states, when it states one; the audit line must agree with it. */
  statedSha256?: string;
  publishedBytes?: number;
  /** The path the audit line's resolved path must end with. */
  auditedPath: string;
  written: (contentSha256: string) => CorpusWrittenFacts;
}>;

/** Maps a payload to the tool call the publisher's MCP host registers for its kind. */
export function publisherToolCall(payload: CorpusWriteActionPayload): Readonly<{
  toolName: string;
  toolArguments: Readonly<Record<string, unknown>>;
}> {
  switch (payload.kind) {
    case "write":
      return {
        toolName: PUBLISHER_TOOL_BY_KIND.write,
        toolArguments: definedEntries({
          relative_path: payload.relativePath,
          content: payload.content,
          source: payload.source,
          topics: payload.topics,
          create: payload.create,
          status: payload.status,
        }),
      };
    case "update":
      return {
        toolName: PUBLISHER_TOOL_BY_KIND.update,
        toolArguments: definedEntries({
          relative_path: payload.relativePath,
          // The wire keeps its enums kebab; the tool names its modes with underscores.
          mode: payload.mode.replaceAll("-", "_"),
          content: payload.content,
          section: payload.section,
          source: payload.source,
          topics: payload.topics,
          create: payload.create,
          status: payload.status,
          clear_status: payload.clearStatus,
          expected_sha256: payload.expectedSha256,
          allow_wipe: payload.allowWipe,
        }),
      };
    case "handoff-create":
      return {
        toolName: PUBLISHER_TOOL_BY_KIND["handoff-create"],
        toolArguments: definedEntries({
          relative_path: payload.relativePath,
          content: payload.content,
          scope: payload.scope,
          summary: payload.summary,
          status: payload.status,
          source: payload.source,
        }),
      };
    case "topic-proposal":
      return {
        toolName: PUBLISHER_TOOL_BY_KIND["topic-proposal"],
        toolArguments: definedEntries({
          slug: payload.slug,
          title: payload.title,
          description: payload.description,
          seed_docs: payload.seedDocs,
          source: payload.source,
        }),
      };
    case "knowledge-record":
      return {toolName: PUBLISHER_TOOL_BY_KIND[publisherReplyKind(payload)], toolArguments: definedEntries({
        ...payload.statement, operation_id: payload.operationId,
      })};
  }
}

function definedEntries(fields: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(fields).filter(([, fieldValue]) => fieldValue !== undefined));
}

function unreadable(reason: string): CorpusWriteActionResult {
	const safeReason = sanitizeFilesystemRefusalMessage(reason);
	return {
		outcome: "unreadable",
		detail: safeReason.endsWith(".") ? safeReason : `${safeReason}.`,
	};
}

/** Reads one publisher reply into the uplink result; anything it cannot read is unreadable. */
export function interpretPublisherReply(
  kind: PublisherReplyKind,
  reply: PublisherReply,
): CorpusWriteActionResult {
  if (reply.isError) {
    const rejection = interpretRejection(reply);
    if (!(kind === "knowledge-record" || kind === "knowledge-name") || rejection.outcome !== "publisher-rejected") return rejection;
    const refusal = knowledgeRecordRefusalSchema.safeParse(reply.structuredContent);
    if (!refusal.success || refusal.data.code !== rejection.code) return rejection;
    return { outcome: "knowledge-refused", refusal: {...refusal.data, message: rejection.message} };
  }
  if (kind === "knowledge-record" || kind === "knowledge-name") return interpretKnowledgeReceipt(kind, reply);
  const facts = stagingFactsOf(kind, reply.text);
  if (facts === undefined) {
		return unreadable(`The ${PUBLISHER_TOOL_BY_KIND[kind]} success text did not parse`);
  }
  const audited = auditedSha256(PUBLISHER_TOOL_BY_KIND[kind], facts, reply.stderr);
  if (audited.kind === "unreadable") {
		return unreadable(audited.reason);
  }
  if (facts.statedSha256 !== undefined && facts.statedSha256 !== audited.sha256) {
		return unreadable("The tool text and its audit line name different content hashes");
  }
  return { outcome: "written", written: facts.written(audited.sha256) };
}

function interpretKnowledgeReceipt(kind: keyof typeof KNOWLEDGE_REPLIES, reply: PublisherReply): CorpusWriteActionResult {
  const {schema, outcome} = KNOWLEDGE_REPLIES[kind];
  const receipt = schema.safeParse(reply.structuredContent);
  if (!receipt.success) return unreadable("The knowledge tool returned no valid receipt");
  const audit = reply.stderr.split("\n").filter(line => line.startsWith(AUDIT_LINE_PREFIX));
  const matches = audit.filter(line => {
    try {
      const entry: unknown = JSON.parse(line.slice(AUDIT_LINE_PREFIX.length));
      if (typeof entry !== "object" || entry === null || !("receipt" in entry)
        || !("tool" in entry) || entry.tool !== PUBLISHER_TOOL_BY_KIND[kind]
        || !("outcome" in entry) || entry.outcome !== outcome) return false;
      const audited = schema.safeParse(entry.receipt);
      return audited.success && JSON.stringify(audited.data) === JSON.stringify(receipt.data);
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) return unreadable("The knowledge receipt has no unique matching audit line");
  return {outcome, receipt: receipt.data} as CorpusWriteActionResult;
}

/** Whether a publisher-rejected code leaves the write unconfirmed because it may have landed. */
export function isUnconfirmedPublisherCode(code: string): boolean {
  return UNCONFIRMED_PUBLISHER_CODES.has(code);
}

/** Whether a reply settles the write either way: published, or refused with nothing published. */
export function isDefinitePublisherReply(result: CorpusWriteActionResult): boolean {
  return result.outcome === "written" || result.outcome === "knowledge-recorded" || result.outcome === "knowledge-topic-named"
    || result.outcome === "knowledge-refused" || result.outcome === "guard-refused"
    || (result.outcome === "publisher-rejected" && !isUnconfirmedPublisherCode(result.code));
}

function interpretRejection(reply: PublisherReply): CorpusWriteActionResult {
  const rejection = PUBLISHER_ERROR_TEXT.exec(reply.text);
  if (rejection === null) {
		return unreadable("The publisher's error text carries no bracketed code");
  }
  const [, relayedRefusal, code = "", message = ""] = rejection;
  if (relayedRefusal !== undefined) {
    return relayedGuardRefusal(relayedRefusal);
  }
  if (code !== GUARD_REFUSAL_CODE) {
		return { outcome: "publisher-rejected", code, message: sanitizeFilesystemRefusalMessage(message) };
  }
  for (const [refusal, prose] of Object.entries(GUARD_REFUSAL_PROSE)) {
    if (message === prose || message.startsWith(`${prose}: `)) {
      return { outcome: "guard-refused", refusal: refusal as CorpusWriteRefusalReason };
    }
  }
	return unreadable("The guard refusal names a reason this connector does not know");
}

function relayedGuardRefusal(refusal: string): CorpusWriteActionResult {
  if (!Object.hasOwn(GUARD_REFUSAL_PROSE, refusal)) {
    return unreadable("The guard refusal names a reason this connector does not know");
  }
  return { outcome: "guard-refused", refusal: refusal as CorpusWriteRefusalReason };
}

type AuditReading =
  | Readonly<{ kind: "sha256"; sha256: string }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

/**
 * A handoff also audits the prior head it relinks, so one tool can write several lines: only the
 * line whose resolved path ends at the path the tool text names is this write's.
 */
function auditedSha256(toolName: string, facts: StagingFacts, stderr: string): AuditReading {
  const { auditedPath, publishedBytes } = facts;
  const matching: string[] = [];
  for (const line of stderr.split("\n")) {
    if (!line.startsWith(AUDIT_LINE_PREFIX)) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(line.slice(AUDIT_LINE_PREFIX.length));
    } catch {
      return { kind: "unreadable", reason: "An audit line is not JSON" };
    }
    if (typeof entry !== "object" || entry === null) {
      return { kind: "unreadable", reason: "An audit line is not a JSON object" };
    }
    const { tool, requested, resolved, sha256, outcome, publicationMode, bytesWritten } = entry as Readonly<Record<string, unknown>>;
    // A write's topic lines can end like a root document of the same name.
    const topicLine = typeof requested === "string" && requested.startsWith("_topics/") && !auditedPath.includes("_topics/");
    if (tool !== toolName || topicLine || typeof resolved !== "string" || !endsAtRelativePath(resolved, auditedPath)) {
      continue;
    }
    if (publishedBytes !== undefined && (
      outcome !== "published" || publicationMode !== "direct" || bytesWritten !== publishedBytes || requested !== auditedPath
    )) {
      return { kind: "unreadable", reason: "The published receipt and its audit do not agree" };
    }
    if (publishedBytes === undefined && outcome === "published") {
      return { kind: "unreadable", reason: "A published audit cannot confirm a staged receipt" };
    }
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) {
      return { kind: "unreadable", reason: "The matching audit line carries no content hash" };
    }
    matching.push(sha256);
  }
  if (matching.length !== 1) {
    return {
      kind: "unreadable",
      reason: `Expected one ${toolName} audit line for ${auditedPath}, found ${String(matching.length)}`,
    };
  }
  return { kind: "sha256", sha256: matching[0] ?? "" };
}

/** A Windows publisher prints native backslash paths; the match still needs a whole segment boundary. */
function endsAtRelativePath(resolved: string, relativePath: string): boolean {
  return resolved.replaceAll("\\", "/").endsWith(`/${relativePath.replaceAll("\\", "/")}`);
}

/** Splits a topic warning, which the publisher prepends as its own paragraphs, from the status line. */
function statusLine(text: string, pattern: RegExp): Readonly<{
  match: RegExpExecArray;
  topicWarning?: string;
}> | undefined {
  const separatorIndex = text.lastIndexOf("\n\n");
  const line = separatorIndex < 0 ? text : text.slice(separatorIndex + 2);
  const match = pattern.exec(line);
  if (match === null) {
    return undefined;
  }
  return separatorIndex < 0 ? { match } : { match, topicWarning: text.slice(0, separatorIndex) };
}

function byteCount(text: string | undefined): number | undefined {
  const count = Number(text);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

const PUBLISHED_WRITE_STATUS = /^Published to (\S+) \((\d+) bytes\)\. sha256=([0-9a-f]{64})\.$/u;
const WRITE_STATUS =
  /^Staged to (\S+) \((\d+) bytes\)\. Promote to (\S+) to make it live\. sha256=([0-9a-f]{64})\.$/u;
const UPDATE_IN_PLACE_STATUS =
  /^Edited staged doc (\S+) in place \((\d+) bytes\)\. It remains in the Inbox quarantine for review; promote to apply it \(or discard\)\.$/u;
const UPDATE_STAGED_STATUS =
  /^Staged update to (\S+) \((\d+) bytes\), replacing live (\S+)\. Review the diff in the in-app Inbox and promote to apply it \(or discard\)\. base_sha256=([0-9a-f]{64})\.$/u;
const UPDATE_LIVE_HANDOFF_STATUS =
  /^Handoff updated live at (\S+) \((\d+) bytes\)\. sha256=([0-9a-f]{64})\. base_sha256=([0-9a-f]{64})\.$/u;
const UPDATE_LIVE_STATUS =
  /^Updated live at (\S+) \((\d+) bytes\)\. sha256=([0-9a-f]{64})\. base_sha256=([0-9a-f]{64})\.$/u;
const TOPIC_STATUS =
  /^Staged new-topic proposal to (\S+) \((\d+) bytes\)\. Promote it in the Inbox to mint (\S+) \(or discard\)\.$/u;
const LIVE_TOPIC_STATUS = /^Published topic to (\S+) \((\d+) bytes\)\. sha256=([0-9a-f]{64})\.$/u;
const HANDOFF_STATUS =
  /^Published handoff LIVE to (\S+) \((\d+) bytes, (?:first in its chain|superseding (\S+))\)\. Repointed (\S+) head for scope "[^"\n]*"\. sha256=([0-9a-f]{64})\.$/u;

function stagingFactsOf(kind: CorpusWrittenFacts["kind"], text: string): StagingFacts | undefined {
  switch (kind) {
    case "write":
      return writeFacts(text);
    case "update":
      return updateFacts(text);
    case "handoff-create":
      return handoffFacts(text);
    case "topic-proposal":
      return liveTopicFacts(text) ?? topicFacts(text);
  }
}

function writeFacts(text: string): StagingFacts | undefined {
  const live = statusLine(text, PUBLISHED_WRITE_STATUS);
  const status = live ?? statusLine(text, WRITE_STATUS);
  const [, path, bytes, target, stagedSha] = status?.match ?? [];
  const bytesWritten = byteCount(bytes);
  const sha256 = live === undefined ? stagedSha : target;
  const promotesTo = live === undefined ? target : path;
  if (status === undefined || path === undefined || promotesTo === undefined || bytesWritten === undefined) {
    return undefined;
  }
  if (live !== undefined && (!/^(?:[a-z0-9_][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*\.md$/u.test(path)
    || path.startsWith(INBOX_PREFIX) || path.split("/").some((part) => part === ".." || part === ".")
    || (status.topicWarning ?? "").split("\n").some((line) => WRITE_STATUS.test(line) || PUBLISHED_WRITE_STATUS.test(line)))) {
    return undefined;
  }
  const topicWarning = status.topicWarning;
  return {
    ...(sha256 === undefined ? {} : { statedSha256: sha256 }),
    auditedPath: path,
    ...(live === undefined ? {} : { publishedBytes: bytesWritten }),
    written: (contentSha256) => ({
      kind: "write",
      stagedRelativePath: path,
      promotesTo,
      bytesWritten,
      contentSha256,
      writeResult: topicWarning === undefined ? {} : { topicWarning },
      updateResult: null,
      handoffResult: null,
    }),
  };
}

function updateFacts(text: string): StagingFacts | undefined {
  const live = liveHandoffUpdateFacts(text) ?? liveDocumentUpdateFacts(text);
  if (live !== undefined) {
    return live;
  }
  const inPlace = statusLine(text, UPDATE_IN_PLACE_STATUS);
  if (inPlace !== undefined) {
    const [, staged, bytes] = inPlace.match;
    const bytesWritten = byteCount(bytes);
    // An in-place edit names no live path; the staging rule puts it under _inbox/ of that path.
    if (staged === undefined || bytesWritten === undefined || !staged.startsWith(INBOX_PREFIX)) {
      return undefined;
    }
    return updateStaging(staged, staged.slice(INBOX_PREFIX.length), bytesWritten, "", true, inPlace.topicWarning);
  }
  const staged = statusLine(text, UPDATE_STAGED_STATUS);
  const [, stagedPath, bytes, promotesTo, baseSha256] = staged?.match ?? [];
  const bytesWritten = byteCount(bytes);
  if (
    staged === undefined
    || stagedPath === undefined
    || promotesTo === undefined
    || baseSha256 === undefined
    || bytesWritten === undefined
  ) {
    return undefined;
  }
  return updateStaging(stagedPath, promotesTo, bytesWritten, baseSha256, false, staged.topicWarning);
}

/** A direct update's audit line records a publication, so it is held to the published bytes. */
function liveDocumentUpdateFacts(text: string): StagingFacts | undefined {
  const status = statusLine(text, UPDATE_LIVE_STATUS);
  const [, livePath, bytes, sha256, baseSha256] = status?.match ?? [];
  const bytesWritten = byteCount(bytes);
  if (status === undefined || livePath === undefined || sha256 === undefined || baseSha256 === undefined
    || bytesWritten === undefined || livePath.startsWith(INBOX_PREFIX)) {
    return undefined;
  }
  return {
    ...updateStaging(livePath, livePath, bytesWritten, baseSha256, true, status.topicWarning),
    statedSha256: sha256,
    publishedBytes: bytesWritten,
  };
}

/** A live handoff is overwritten where it lives, so its staged path and its live path are one path. */
function liveHandoffUpdateFacts(text: string): StagingFacts | undefined {
  const match = UPDATE_LIVE_HANDOFF_STATUS.exec(text);
  const [, livePath, bytes, sha256, baseSha256] = match ?? [];
  const bytesWritten = byteCount(bytes);
  if (
    livePath === undefined
    || sha256 === undefined
    || baseSha256 === undefined
    || bytesWritten === undefined
  ) {
    return undefined;
  }
  return {
    ...updateStaging(livePath, livePath, bytesWritten, baseSha256, true, undefined),
    statedSha256: sha256,
  };
}

function updateStaging(
  stagedRelativePath: string,
  promotesTo: string,
  bytesWritten: number,
  baseSha256: string,
  inPlace: boolean,
  topicWarning: string | undefined,
): StagingFacts {
  return {
    auditedPath: stagedRelativePath,
    written: (contentSha256) => ({
      kind: "update",
      stagedRelativePath,
      promotesTo,
      bytesWritten,
      contentSha256,
      writeResult: null,
      updateResult: {
        baseSha256,
        inPlace,
        ...(topicWarning === undefined ? {} : { topicWarning }),
      },
      handoffResult: null,
    }),
  };
}

function handoffFacts(text: string): StagingFacts | undefined {
  const match = HANDOFF_STATUS.exec(text);
  const [, livePath, bytes, supersedes, indexPath, sha256] = match ?? [];
  const bytesWritten = byteCount(bytes);
  if (livePath === undefined || indexPath === undefined || sha256 === undefined || bytesWritten === undefined) {
    return undefined;
  }
  // A handoff is published live, so the path it staged to is the path it lives at.
  return {
    statedSha256: sha256,
    auditedPath: livePath,
    written: (contentSha256) => ({
      kind: "handoff-create",
      stagedRelativePath: livePath,
      promotesTo: livePath,
      bytesWritten,
      contentSha256,
      writeResult: null,
      updateResult: null,
      handoffResult: { indexPath, supersedes: supersedes ?? null },
    }),
  };
}

/** A live topic's audit line records a publication, so it is held to the published bytes. */
function liveTopicFacts(text: string): StagingFacts | undefined {
  const status = statusLine(text, LIVE_TOPIC_STATUS);
  const [, path, bytes, sha256] = status?.match ?? [];
  const bytesWritten = byteCount(bytes);
  if (status === undefined || path === undefined || sha256 === undefined || bytesWritten === undefined) return undefined;
  return {
    auditedPath: path,
    statedSha256: sha256,
    publishedBytes: bytesWritten,
    written: (contentSha256) => ({
      kind: "topic-proposal",
      stagedRelativePath: path,
      promotesTo: path,
      bytesWritten,
      contentSha256,
      writeResult: status.topicWarning === undefined ? null : { topicWarning: status.topicWarning },
      updateResult: null,
      handoffResult: null,
    }),
  };
}

function topicFacts(text: string): StagingFacts | undefined {
  const status = statusLine(text, TOPIC_STATUS);
  const [, staged, bytes, promotesTo] = status?.match ?? [];
  const bytesWritten = byteCount(bytes);
  if (status === undefined || staged === undefined || promotesTo === undefined || bytesWritten === undefined) {
    return undefined;
  }
  return {
    auditedPath: staged,
    written: (contentSha256) => ({
      kind: "topic-proposal",
      stagedRelativePath: staged,
      promotesTo,
      bytesWritten,
      contentSha256,
      writeResult: status.topicWarning === undefined ? null : { topicWarning: status.topicWarning },
      updateResult: null,
      handoffResult: null,
    }),
  };
}
