import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CORPUS_WRITE_REFUSAL_REASONS,
  type CorpusDiscardActionPayload,
  type CorpusDiscardActionResult,
  type CorpusInboxActionResult,
  type CorpusInboxEntry,
  type CorpusInboxRefusedResult,
  type CorpusPromoteActionPayload,
  type CorpusPromoteActionResult,
} from "@cairn/contract/fleet";
import { assertWriteAuthorized } from "@cairn/corpus-core/corpus-write-guard";
import { CorpusWriteRefusedError, formatWriteRefusal, sanitizeFilesystemRefusalMessage, WriteError } from "@cairn/corpus-core/errors";
import {
  PromoteCollisionError,
  PromoteSecretDetectedError,
  PromoteSecretScanFailedError,
  PromoteStaleError,
  PromoteWipeError,
  isInboxPath,
} from "@cairn/corpus-core/inbox";
import {
  MAX_CONTENT_BYTES,
  discardInbox,
  isInboxWriteBusy,
  listInbox,
  promoteInbox,
  redactedDestination,
  type InboxListing,
} from "@cairn/corpus-core/inbox-publisher";
import type { CorpusInboxPort } from "./inbox-port.ts";

// corpus-core throws a plain Error for a promote whose staged file is gone; this is its text.
const STAGED_FILE_GONE = /^staged file no longer exists: /u;

export type InProcessCorpusInboxOptions = Readonly<{
  /** The authoring root the publisher stages under; the write guard holds it to the canonical one. */
  root: string;
  /** Whether a staged file exists; a test injects a probe that misses while the file is present. */
  stagedEntryExists?: (stagedPath: string) => Promise<boolean>;
  /** Maximum staged-body bytes an entry can carry; a test lowers it to trigger truncation. */
  stagedBodyCapBytes?: number;
  /** The publisher's promotion; a test injects one whose secret scan cannot run. */
  promoteEntry?: typeof promoteInbox;
}>;

/** Uses lstat, so a link inside the inbox is treated as present without probing its target. */
async function stagedFileExists(stagedPath: string): Promise<boolean> {
  return await lstat(stagedPath).then(() => true, (error: unknown) => {
    if (isMissing(error)) {
      return false;
    }
    throw error;
  });
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function entryNotFound(
  stagedRelativePath: string,
): Extract<CorpusInboxRefusedResult, { outcome: "inbox-refused" }> {
  return {
    outcome: "inbox-refused",
    refusal: "entry-not-found",
    detail: `no staged entry at ${stagedRelativePath}: already promoted, discarded, or never staged`,
    researchGate: null,
    secretScan: null,
  };
}

/** Truncate at the last complete UTF-8 character at or under the cap, so no replacement character is emitted. */
function cappedBody(staged: string, capBytes: number): Readonly<{ body: string; truncated: boolean }> {
  const encoded = Buffer.from(staged, "utf8");
  if (encoded.byteLength <= capBytes) {
    return { body: staged, truncated: false };
  }
  let end = capBytes;
  while (end > 0 && (encoded.readUInt8(end) & 0xc0) === 0x80) {
    end -= 1;
  }
  return { body: encoded.subarray(0, end).toString("utf8"), truncated: true };
}

function wireEntry(listing: InboxListing, capBytes: number): CorpusInboxEntry {
  const { entry, staged, diff } = listing;
  // An update carries its diff; a create, or an update whose live document is gone, carries its text.
  const body = diff === null ? cappedBody(staged, capBytes) : null;
  return {
    // The inbox mirrors the live tree, so the staged path is the promotion target under _inbox/.
    stagedRelativePath: `_inbox/${entry.promotesTo}`,
    promotesTo: entry.promotesTo,
    title: entry.title,
    op: entry.op,
    source: entry.source,
    stagedAt: entry.stagedAt,
    updatesPath: entry.updatesPath,
    baseSha256: entry.baseSha256,
    proposedTopics: [...entry.proposedTopics],
    // Typed by @cairn/core, which the connector does not depend on; the wire enum is the same list.
    proposedStatus: entry.proposedStatus as CorpusInboxEntry["proposedStatus"],
    clearProposedStatus: entry.clearProposedStatus,
    modifiedAt: new Date(entry.mtimeMs).toISOString(),
    bytes: Buffer.byteLength(staged, "utf8"),
    contentSha256: sha256Hex(staged),
    diff: diff === null ? null : diff.map((row) => ({ type: row.type, text: row.text })),
    stagedBody: body === null ? null : body.body,
    stagedBodyTruncated: body?.truncated ?? false,
  };
}

function guardRefusal(error: CorpusWriteRefusedError): CorpusInboxRefusedResult {
  const refusal = error.reason.toLowerCase().replaceAll("_", "-");
  const known = CORPUS_WRITE_REFUSAL_REASONS.find((reason) => reason === refusal);
  if (known === undefined) {
    throw error;
  }
  return { outcome: "guard-refused", refusal: known };
}

/**
 * Every refusal the inbox entries can raise, as its typed answer. Anything else is rethrown, which
 * the executor reports as an unknown outcome because the entry may have acted before it threw.
 */
function inboxRefusal(
  error: unknown,
  stagedRelativePath: string,
): CorpusInboxRefusedResult {
  const detail = error instanceof Error ? error.message : String(error);
  const refused = (refusal: Exclude<CorpusInboxRefusedResult, { outcome: "guard-refused" }>["refusal"]) => ({
    outcome: "inbox-refused" as const,
    refusal,
    detail: sanitizeFilesystemRefusalMessage(detail),
    researchGate: null,
    secretScan: null,
  });
  if (error instanceof CorpusWriteRefusedError) {
    return guardRefusal(error);
  }
  if (isInboxWriteBusy(error)) {
    return { ...refused("stale"), detail: "Corpus is busy. Try again." };
  }
  if (error instanceof WriteError && (error.code === "ESCAPES_INBOX" || error.code === "ESCAPES_ROOT")) {
    return refused("outside-inbox");
  }
  if (error instanceof PromoteCollisionError) {
    return refused("collision");
  }
  if (error instanceof PromoteWipeError) {
    return refused("wipe");
  }
  if (error instanceof WriteError && error.code === "STAGED_DOC_CONFLICT") {
    return { ...refused("stale"), detail: formatWriteRefusal(error.code, detail) };
  }
  if (error instanceof PromoteStaleError) {
    return refused("stale");
  }
  if (error instanceof PromoteSecretDetectedError) {
    // The destination is the staged path under the inbox, so it can carry the text that matched.
    const promotesTo = stagedRelativePath.replace(/^_inbox\//u, "");
    return {
      ...refused("secret-detected"),
      secretScan: {
        findings: error.findings.map((finding) => ({ ...finding })),
        topicProposal: error.topicProposal,
        destinationSha256: sha256Hex(promotesTo),
        destinationDisplay: redactedDestination(promotesTo),
      },
    };
  }
  if (error instanceof PromoteSecretScanFailedError) {
    return refused("secret-scan-failed");
  }
  if (error instanceof Error && STAGED_FILE_GONE.test(error.message)) {
    const missing = entryNotFound(stagedRelativePath);
    return { ...missing, detail: sanitizeFilesystemRefusalMessage(missing.detail) };
  }
  throw error;
}

/**
 * Runs the publisher's own inbox entries in process, on the canonical machine only. There is no
 * MCP tool for them, so the spawned publisher cannot carry these the way it carries writes.
 */
export class InProcessCorpusInbox implements CorpusInboxPort {
  readonly #root: string;
  readonly #stagedEntryExists: (stagedPath: string) => Promise<boolean>;
  readonly #stagedBodyCapBytes: number;
  readonly #promoteEntry: typeof promoteInbox;

  public constructor(options: InProcessCorpusInboxOptions) {
    this.#root = options.root;
    this.#stagedEntryExists = options.stagedEntryExists ?? stagedFileExists;
    this.#stagedBodyCapBytes = options.stagedBodyCapBytes ?? MAX_CONTENT_BYTES;
    this.#promoteEntry = options.promoteEntry ?? promoteInbox;
  }

  public async list(): Promise<CorpusInboxActionResult> {
    try {
      return { outcome: "listed", entries: (await listInbox(this.#root)).map((listing) => wireEntry(listing, this.#stagedBodyCapBytes)) };
    } catch (error) {
      return inboxRefusal(error, "_inbox");
    }
  }

  public async promote(payload: CorpusPromoteActionPayload): Promise<CorpusPromoteActionResult> {
    const { stagedRelativePath, allowWipe } = payload;
    try {
      const result = await this.#promoteEntry(this.#root, await this.#stagedPath(stagedRelativePath), {
        allowWipe,
      });
      return {
        outcome: "promoted",
        promoted: {
          stagedRelativePath,
          promotesTo: stagedRelativePath.replace(/^_inbox\//u, ""),
          stagedCleanupFailed: result.stagedCleanupFailed,
          lockReleaseFailed: result.lockReleaseFailed === true,
          proposals: {
            topicsApplied: result.topics.applied,
            topicsSkipped: result.topics.skipped,
            topicsFailed: result.topics.failed,
            // Typed by @cairn/core, which the connector does not depend on; the wire enum is the same list.
            statusApplied: (result.status?.applied ?? null) as CorpusInboxEntry["proposedStatus"],
            statusCleared: result.status?.cleared === true,
          },
        },
      };
    } catch (error) {
      return inboxRefusal(error, stagedRelativePath);
    }
  }

  public async discard(payload: CorpusDiscardActionPayload): Promise<CorpusDiscardActionResult> {
    const { stagedRelativePath } = payload;
    try {
      // The guard and corpus-core's inbox rule run before any filesystem call on the caller's path.
      const realRoot = await assertWriteAuthorized(this.#root);
      const stagedPath = resolve(realRoot, stagedRelativePath);
      if (!isInboxPath(stagedPath, realRoot)) {
        throw new WriteError("ESCAPES_INBOX", `${stagedRelativePath} is not a staged markdown file under the inbox`);
      }
      if (!(await this.#stagedEntryExists(stagedPath))) {
        // Nothing is unlinked here, so a write landing after the probe survives.
        return entryNotFound(stagedRelativePath);
      }
      await discardInbox(this.#root, stagedPath);
      return { outcome: "discarded", stagedRelativePath };
    } catch (error) {
      return inboxRefusal(error, stagedRelativePath);
    }
  }

  /** Joined under the real root, because the publisher tests the staged path against the real root. */
  async #stagedPath(stagedRelativePath: string): Promise<string> {
    const realRoot = await realpath(this.#root).catch(() => this.#root);
    return join(realRoot, stagedRelativePath);
  }
}
