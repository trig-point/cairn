import { createHash } from "node:crypto";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import { MAX_CONTENT_BYTES } from "@cairn/corpus-core/inbox-publisher";
import {
  isQuizWrite,
  isTopicNaming,
  KNOWLEDGE_RECORD_UPGRADE_REQUIRED,
  type ConnectorCorpusWriteFrame,
  type CorpusRelayErrorCode,
  type CorpusRelayResult,
  type CorpusWriteActionPayload,
  type CorpusWriteActionResult,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import type {
  AuthorityOutcome,
  AuthorityCaller,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import {
  withCurrentFenceReadiness,
  type FenceReadinessTimer,
} from "../connector-uplink/fence-readiness.ts";

export type CorpusWriteHandlerOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  canonicalNodeId: string;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
  supportsKnowledgeRecord?: (nodeId: string) => boolean;
  supportsKnowledgeNameTopic?: (nodeId: string) => boolean;
  supportsKnowledgeQuiz?: (nodeId: string) => boolean;
  isConnectedFor: (nodeId: string) => boolean;
  callDeadlineMs: number;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

/** The publisher's catch-all for a failure it did not classify, which is ours to call internal. */
const PUBLISHER_UNCLASSIFIED_CODE = "IO_ERROR";
type RoutedWrite = Readonly<{
  nodeId: string;
  caller: AuthorityCaller;
  payload: CorpusWriteActionPayload;
}>;

type ReadyWriteOutcome =
  | Readonly<{ kind: "completed"; reply: CorpusRelayResult }>
  | Readonly<{ kind: "dispatched"; outcome: AuthorityOutcome<"corpus.write"> }>;

function relayError(code: CorpusRelayErrorCode, message: string): CorpusRelayResult {
  return { outcome: "error", code, message };
}

const MEMBER_SOURCE_PREFIX = "cairn-plane:node:";
/** The publisher refuses a source longer than this (corpus-core's SOURCE_RE). */
const SOURCE_MAX_LENGTH = 64;
const OWNER_HASH_LENGTH = 8;
const VERBATIM_OWNER_TOKEN = /^[a-z0-9][a-z0-9._-]*$/u;

function sourceToken(ownerId: string, prefix: string): string {
  const maxTokenLength = SOURCE_MAX_LENGTH - prefix.length;
  if (VERBATIM_OWNER_TOKEN.test(ownerId) && ownerId.length <= maxTokenLength) {
    return ownerId;
  }
  const hash = createHash("sha256").update(ownerId, "utf8").digest("hex").slice(0, OWNER_HASH_LENGTH);
  const body = ownerId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .slice(0, maxTokenLength - OWNER_HASH_LENGTH - 1)
    .replace(/^-+|-+$/gu, "");
  return body === "" ? hash : `${body}-${hash}`;
}

/** A member's write is stamped with the node its leg was admitted as; the frame names no source. */
function memberWriteSource(nodeId: string): string {
  return `${MEMBER_SOURCE_PREFIX}${sourceToken(nodeId, MEMBER_SOURCE_PREFIX)}`;
}

/**
 * Settlement causes that the dispatcher sets locally when the canonical leg could not take the
 * frame, so provably nothing was sent. A connector's own refusal carries cause "reply" instead.
 */
const UNSENT_TO_CANONICAL_CAUSES: ReadonlySet<string> = new Set([
  "no-control-connection",
  "socket-not-open",
]);

function canonicalUnreachable(nodeId: string): CorpusRelayResult {
  return relayError(
    "canonical-unreachable",
    `The canonical corpus machine ${nodeId} could not be sent this write (no open control connection), so nothing was written. Retry once its connector is connected; if it stays unreachable, the fleet screen shows why.`,
  );
}

function refusalCode(reason: unknown): string {
  if (typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string") {
    return reason.code;
  }
  return String(reason);
}

/**
 * Routes corpus.write to the connector of the one node the config names canonical, where the
 * publisher runs. A write aimed anywhere else is refused before anything is sent.
 */
export class CorpusWriteHandler {
  readonly #authority: MachineAuthorityRegistry;
  readonly #canonicalNodeId: string;
  readonly #capabilitiesFor: CorpusWriteHandlerOptions["capabilitiesFor"];
  readonly #supportsKnowledgeRecord: CorpusWriteHandlerOptions["supportsKnowledgeRecord"];
  readonly #supportsKnowledgeNameTopic: CorpusWriteHandlerOptions["supportsKnowledgeNameTopic"];
  readonly #supportsKnowledgeQuiz: CorpusWriteHandlerOptions["supportsKnowledgeQuiz"];
  readonly #isConnectedFor: CorpusWriteHandlerOptions["isConnectedFor"];
  readonly #callDeadlineMs: number;
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;

  public constructor(options: CorpusWriteHandlerOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#canonicalNodeId = options.canonicalNodeId;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#supportsKnowledgeRecord = options.supportsKnowledgeRecord;
    this.#supportsKnowledgeNameTopic = options.supportsKnowledgeNameTopic;
    this.#supportsKnowledgeQuiz = options.supportsKnowledgeQuiz;
    this.#isConnectedFor = options.isConnectedFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeoutHandle = setTimeout(callback, delayMs);
      return () => clearTimeout(timeoutHandle);
    });
  }

  /** A member connector's write, relayed by the uplink; the frame parser already checked its fields. */
  public async relay(memberNodeId: string, frame: ConnectorCorpusWriteFrame): Promise<CorpusRelayResult> {
    // The publisher refuses this anyway; checking here keeps an oversized write off the canonical leg.
    const contentBytes = "content" in frame.payload ? Buffer.byteLength(frame.payload.content, "utf8") : 0;
    if (contentBytes > MAX_CONTENT_BYTES) {
      return {
        outcome: "error",
        code: "validation-failed",
        message: `The content is ${String(contentBytes)} bytes; the corpus accepts at most ${String(MAX_CONTENT_BYTES)}. Nothing was sent.`,
      };
    }
    return this.#handle({
      nodeId: frame.canonicalNodeId,
      caller: {
        sessionKey: { nodeId: frame.canonicalNodeId, sessionId: `corpus-write:node:${memberNodeId}:${frame.requestId}` },
        ownerId: `node:${memberNodeId}`,
        epoch: 0,
      },
      payload: {
        ...frame.payload, source: memberWriteSource(memberNodeId), operationId: frame.operationId, memberNodeId,
        ...(frame.directWriteReceipts === true ? { directWriteReceipts: true as const } : {}),
      },
    });
  }

  async #handle(write: RoutedWrite): Promise<CorpusRelayResult> {
    const { nodeId, payload } = write;
    if (nodeId !== this.#canonicalNodeId) {
      return relayError(
        "not-canonical-machine",
        `Corpus writes go to the canonical machine ${this.#canonicalNodeId}, not ${nodeId}`,
      );
    }
    // Never queued: a write held for a machine that comes back later could land out of order.
    if (!this.#isConnectedFor(nodeId)) {
      return canonicalUnreachable(nodeId);
    }
    const deadline = Deadline.after(this.#callDeadlineMs, this.#clock);
    const readyOutcome = await withCurrentFenceReadiness<ReadyWriteOutcome>({
      authority: this.#authority,
      nodeId,
      deadline,
      timer: this.#timer,
      runReady: () => {
        const refusal = this.#dispatchRefusal(nodeId, payload);
        if (refusal !== undefined) return { kind: "completed", reply: refusal };
        return {
          kind: "dispatched",
          outcome: this.#authority.dispatch(
            nodeId,
            write.caller,
            "corpus.write",
            payload,
            { deadline, mutation: true },
          ),
        };
      },
      onTimedOut: () => ({ kind: "completed", reply: canonicalUnreachable(nodeId) }),
      onWaitRejected: () => ({
        kind: "completed",
        reply: relayError("internal", "The corpus write could not wait for machine fence readiness"),
      }),
    });
    if (readyOutcome.kind === "completed") {
      return readyOutcome.reply;
    }
    const outcome = readyOutcome.outcome;
    if (outcome.kind === "refused") {
      return outcome.reason === "not-connected"
        ? canonicalUnreachable(nodeId)
        : relayError("internal", `The corpus write was refused: ${outcome.reason}`);
    }
    const { settlement } = await outcome.settled;
    switch (settlement.outcome) {
      case "ok":
        return this.#reply(payload, settlement.result);
      case "unknown":
        return relayError(
          "delivery-unconfirmed",
          payload.kind === "knowledge-record" ? "The corpus host did not confirm the knowledge record."
            : "The canonical machine did not confirm the corpus write; the document may have been staged. Check the document before sending the change under a new operation ID; a new ID can repeat the change.",
        );
      case "refused":
      case "unsupported": {
        if (settlement.outcome === "refused" && UNSENT_TO_CANONICAL_CAUSES.has(settlement.cause)) {
          return canonicalUnreachable(nodeId);
        }
        const code = refusalCode(settlement.reason);
        const retryGuidance = settlement.outcome === "refused"
          && (code === "stale-fence" || code === "stale-leg" || code === "budget-expired" || code === "cancelled")
          ? ". Nothing was published. A new operation ID is safe."
          : "";
        return relayError(
          "internal",
          `The canonical machine refused the corpus write: ${code}${retryGuidance}`,
        );
      }
    }
  }

  #dispatchRefusal(nodeId: string, payload: CorpusWriteActionPayload): CorpusRelayResult | undefined {
    if (!this.#isConnectedFor(nodeId)) return canonicalUnreachable(nodeId);
    if (payload.kind === "knowledge-record" && (this.#supportsKnowledgeRecord?.(nodeId) !== true
      || isTopicNaming(payload.statement) && this.#supportsKnowledgeNameTopic?.(nodeId) !== true
      || isQuizWrite(payload.statement) && this.#supportsKnowledgeQuiz?.(nodeId) !== true)) {
      return relayError(KNOWLEDGE_RECORD_UPGRADE_REQUIRED, `Upgrade the connector on corpus host ${nodeId} to record knowledge. Nothing was sent.`);
    }
    if (!(this.#capabilitiesFor(nodeId) ?? []).includes("corpus.write")) {
      return relayError("not-implemented", `Node ${nodeId} does not support corpus writes`);
    }
    return undefined;
  }

  #reply(payload: CorpusWriteActionPayload, result: CorpusWriteActionResult): CorpusRelayResult {
    switch (result.outcome) {
      case "knowledge-recorded":
      case "knowledge-topic-named":
      case "knowledge-refused":
        return knowledgeReply(payload, result);
      case "written":
        if (result.written.kind !== payload.kind) {
          return relayError(
            "internal",
            `The publisher answered a ${payload.kind} write with a ${result.written.kind} result`,
          );
        }
        if (payload.directWriteReceipts !== true && (result.written.kind === "write" || result.written.kind === "topic-proposal")
          && result.written.stagedRelativePath === result.written.promotesTo) {
          return relayError("delivery-unconfirmed", "This route cannot confirm a live publication receipt.");
        }
        return { outcome: "written", written: result.written };
      case "guard-refused":
        return {
          outcome: "error",
          code: "corpus-write-refused",
          corpusWriteRefusal: result.refusal,
          message: payload.kind === "knowledge-record" ? `The publisher on corpus host ${this.#canonicalNodeId} refused the write: ${result.refusal}`
            : `The canonical machine's publisher refused the write: ${result.refusal}`,
        };
      case "publisher-rejected":
        if (result.code === "DURABILITY_UNCONFIRMED") {
          return relayError(
            "delivery-unconfirmed",
            `${result.code}: ${result.message} Check the document before sending the change under a new operation ID; a new ID can repeat the change.`,
          );
        }
        if (result.code === "DEADLINE_EXCEEDED") {
          return relayError("validation-failed", `${result.code}: ${result.message} Nothing was published. A new operation ID is safe.`);
        }
        return relayError(
          result.code === PUBLISHER_UNCLASSIFIED_CODE ? "internal" : "validation-failed",
          `${result.code}: ${result.message}`,
        );
      case "unreadable":
        return relayError("delivery-unconfirmed", `The publisher's reply could not be read. ${result.detail} Check the document before sending the change under a new operation ID; a new ID can repeat the change.`);
      case "operation-conflict":
      case "operation-capacity-exhausted":
      case "delivery-unconfirmed":
        return relayError(result.outcome, result.outcome === "delivery-unconfirmed" && payload.kind === "knowledge-record"
          ? "The corpus host did not confirm the knowledge record." : result.detail);
    }
  }
}

function knowledgeReply(payload: CorpusWriteActionPayload, result: Extract<CorpusWriteActionResult,
  {outcome: "knowledge-recorded" | "knowledge-topic-named" | "knowledge-refused"}>): CorpusRelayResult {
  if (payload.kind !== "knowledge-record") return relayError("internal", "The publisher returned a knowledge result for a document write");
  if (result.outcome === "knowledge-refused") return {outcome: result.outcome, refusal: result.refusal};
  if (isTopicNaming(payload.statement) !== (result.outcome === "knowledge-topic-named")) {
    return relayError("delivery-unconfirmed", "The corpus host did not confirm the knowledge record.");
  }
  // Rebuilt field by field: the relay reply parser refuses the publisher's extra operation fields.
  return {outcome: result.outcome, receipt: result.receipt} as CorpusRelayResult;
}
