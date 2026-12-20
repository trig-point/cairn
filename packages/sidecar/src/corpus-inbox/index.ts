import { isLiveOperator, type VerifiedOperatorAccess } from "../access/index.ts";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type {
  CorpusDiscardMessage,
  CorpusInboxMessage,
  CorpusPromoteMessage,
  ServerMessage,
} from "@cairn/contract";
import type {
  CorpusDiscardActionResult,
  CorpusInboxActionResult,
  CorpusInboxRefusedResult,
  CorpusPromoteActionPayload,
  CorpusPromoteActionResult,
  UplinkActionName,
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

export type CorpusInboxHandlerOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  canonicalNodeId: string;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
  isConnectedFor: (nodeId: string) => boolean;
  callDeadlineMs: number;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

export type CorpusInboxRequest = CorpusInboxMessage | CorpusPromoteMessage | CorpusDiscardMessage;

/** Who sent the request: the owner id every connection has, and the Access email only an operator has. */
export type CorpusInboxCaller = Readonly<{ ownerId: string; operatorAccess?: VerifiedOperatorAccess; automationCurrent?: () => boolean; signal?: AbortSignal }>;

type ErrorCode = Extract<ServerMessage, { type: "error" }>["code"];

function errorMessage(requestId: string, code: ErrorCode, message: string): ServerMessage {
  return { type: "error", requestId, code, message };
}

/** No session and no pane to lease, so the caller is keyed to this request alone. */
function inboxCaller(message: CorpusInboxRequest, ownerId: string): AuthorityCaller {
  return {
    sessionKey: { nodeId: message.nodeId, sessionId: `${message.type}:${ownerId}:${message.requestId}` },
    ownerId,
    epoch: 0,
  };
}

function refusalReply(requestId: string, result: CorpusInboxRefusedResult): ServerMessage {
  if (result.outcome === "guard-refused") {
    return {
      type: "error",
      requestId,
      code: "corpus-write-refused",
      corpusWriteRefusal: result.refusal,
      message: `The canonical machine's publisher refused: ${result.refusal}`,
    };
  }
  return {
    type: "error",
    requestId,
    code: "corpus-inbox-refused",
    corpusInboxRefusal: result.refusal,
    ...(result.secretScan === null ? {} : { secretScan: result.secretScan }),
    message: result.detail,
  };
}

type InboxResult = CorpusInboxActionResult | CorpusPromoteActionResult | CorpusDiscardActionResult;
type ReadyInboxOutcome =
  | Readonly<{ kind: "completed"; reply: ServerMessage }>
  | Readonly<{ kind: "dispatched"; outcome: AuthorityOutcome<"corpus.inbox" | "corpus.promote" | "corpus.discard"> }>;

/**
 * Routes inbox actions to the canonical connector for an operator or authenticated automation.
 */
export class CorpusInboxHandler {
  readonly #authority: MachineAuthorityRegistry;
  readonly #canonicalNodeId: string;
  readonly #capabilitiesFor: CorpusInboxHandlerOptions["capabilitiesFor"];
  readonly #isConnectedFor: CorpusInboxHandlerOptions["isConnectedFor"];
  readonly #callDeadlineMs: number;
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;

  public constructor(options: CorpusInboxHandlerOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#canonicalNodeId = options.canonicalNodeId;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#isConnectedFor = options.isConnectedFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeoutHandle = setTimeout(callback, delayMs);
      return () => clearTimeout(timeoutHandle);
    });
  }

  public async handle(message: CorpusInboxRequest, caller: CorpusInboxCaller): Promise<ServerMessage> {
    const receivedAtMs = this.#clock();
    const deadline = Deadline.at(receivedAtMs + this.#callDeadlineMs, this.#clock);
    const { requestId, nodeId, type: action } = message;
    const permitted = () => caller.signal?.aborted !== true
      && (caller.automationCurrent?.() === true || (caller.operatorAccess !== undefined && isLiveOperator(caller)));
    if (!permitted()) {
      return errorMessage(
        requestId,
        "operator-session-required",
        "Corpus inbox access denied",
      );
    }
    if (nodeId !== this.#canonicalNodeId) {
      return errorMessage(
        requestId,
        "not-canonical-machine",
        `The corpus inbox lives on the canonical machine ${this.#canonicalNodeId}, not ${nodeId}`,
      );
    }
    if (!this.#isConnectedFor(nodeId)) {
      return errorMessage(requestId, "machine-not-connected", `The canonical machine ${nodeId} is not connected`);
    }
    const callerKey = inboxCaller(message, caller.ownerId);
    const dispatchRead = (): ReadyInboxOutcome => {
      if (!(this.#capabilitiesFor(nodeId) ?? []).includes(action)) {
        return {
          kind: "completed",
          reply: errorMessage(requestId, "not-implemented", `Node ${nodeId} does not offer ${action}`),
        };
      }
      return {
        kind: "dispatched",
        outcome: this.#authority.dispatch(nodeId, callerKey, "corpus.inbox", {}, { deadline, mutation: false }),
      };
    };
    const readyOutcome = action === "corpus.inbox"
      ? dispatchRead()
      : await withCurrentFenceReadiness<ReadyInboxOutcome>({
      authority: this.#authority,
      nodeId,
      deadline,
      timer: this.#timer,
      runReady: () => {
        if (!permitted()) return { kind: "completed", reply: errorMessage(requestId, "operator-session-required", "Operator sign-in required") };
        if (deadline.expired() || !this.#isConnectedFor(nodeId)) {
          return {
            kind: "completed",
            reply: errorMessage(requestId, "machine-not-connected", `The canonical machine ${nodeId} is not connected`),
          };
        }
        if (!(this.#capabilitiesFor(nodeId) ?? []).includes(action)) {
          return {
            kind: "completed",
            reply: errorMessage(requestId, "not-implemented", `Node ${nodeId} does not offer ${action}`),
          };
        }
        const outcome = message.type === "corpus.promote"
          ? this.#authority.dispatch(nodeId, callerKey, "corpus.promote", promotePayload(message), {
              deadline,
              mutation: true,
            })
          : this.#authority.dispatch(nodeId, callerKey, "corpus.discard", {
              stagedRelativePath: message.stagedRelativePath,
            }, { deadline, mutation: true });
        return { kind: "dispatched", outcome };
      },
      onTimedOut: () => ({
        kind: "completed",
        reply: errorMessage(requestId, "machine-not-connected", `The canonical machine ${nodeId} is not connected`),
      }),
      onWaitRejected: () => ({
        kind: "completed",
        reply: errorMessage(requestId, "internal", `The ${action} could not wait for machine fence readiness`),
      }),
    });
    if (readyOutcome.kind === "completed") {
      return readyOutcome.reply;
    }
    const outcome = readyOutcome.outcome;
    if (outcome.kind === "refused") {
      return outcome.reason === "not-connected"
        ? errorMessage(requestId, "machine-not-connected", `The canonical machine ${nodeId} is not connected`)
        : errorMessage(requestId, "internal", `The ${action} was refused: ${outcome.reason}`);
    }
    const { settlement } = await outcome.settled;
    if (action === "corpus.inbox" && !permitted()) return errorMessage(requestId, "operator-session-required", "Operator sign-in required");
    switch (settlement.outcome) {
      case "ok":
        return this.#reply(message, settlement.result);
      case "unknown":
        return action === "corpus.inbox"
          ? errorMessage(requestId, "internal", "The canonical machine did not answer the inbox listing")
          : errorMessage(
              requestId,
              "delivery-unconfirmed",
              `The canonical machine did not confirm the ${action}; the entry may have been changed`,
            );
      case "refused":
      case "unsupported":
        return errorMessage(requestId, "internal", `The canonical machine refused the ${action}`);
    }
  }

  #reply(message: CorpusInboxRequest, result: InboxResult): ServerMessage {
    const { requestId } = message;
    if (result.outcome === "guard-refused" || result.outcome === "inbox-refused") {
      return refusalReply(requestId, result);
    }
    if (message.type === "corpus.inbox" && result.outcome === "listed") {
      return { type: "corpus.inbox.listing", requestId, entries: [...result.entries] };
    }
    if (message.type === "corpus.promote" && result.outcome === "promoted") {
      return { type: "corpus.promoted", requestId, ...result.promoted };
    }
    if (message.type === "corpus.discard" && result.outcome === "discarded") {
      return { type: "corpus.discarded", requestId, stagedRelativePath: result.stagedRelativePath };
    }
    return errorMessage(requestId, "internal", `The canonical machine answered ${message.type} with ${result.outcome}`);
  }
}

function promotePayload(message: CorpusPromoteMessage): CorpusPromoteActionPayload {
  return {
    stagedRelativePath: message.stagedRelativePath,
    allowWipe: message.allowWipe ?? false,
    researchOverride: null,
  };
}
