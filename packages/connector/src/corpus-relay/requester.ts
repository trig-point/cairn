/*
 * Sends a corpus write from this machine up its control link for the host to run on the canonical
 * machine. One attempt per call: nothing is queued, and a request that may have reached the host
 * is never sent again under a new request ID.
 */
import { randomUUID } from "node:crypto";
import { SUGGEST_TOPICS_INTERNAL_READ, wantsTypedCorpusRead, corpusHostSilentMessage, corpusOwnLinkLostMessage, corpusLinkNotReadyMessage } from "@cairn/contract";
import {
  CORPUS_RELAY_LOCAL_VERSION,
  KNOWLEDGE_READ_UPGRADE_REQUIRED,
  isQuizWrite,
  isTopicNaming,
  KNOWLEDGE_RECORD_UPGRADE_REQUIRED,
  serializeFrame,
  type ConnectorCorpusWriteReplyFrame,
  type ConnectorCorpusReadReplyFrame,
  type CorpusReadLocalRequest,
  type CorpusReadLocalReply,
  type CorpusReadResult,
  type CorpusRelayLocalErrorCode,
  type CorpusRelayLocalReply,
  type CorpusRelayLocalRequest,
} from "@cairn/contract/fleet";
import type { UplinkTimer } from "../uplink/socket.ts";

export type CorpusRelayLink = Readonly<{ sendChecked(text: string): boolean }>;

export type CorpusRelayRequesterOptions = Readonly<{
  supportsDirectWriteReceipts?: (link: CorpusRelayLink) => boolean;
  knowledgeRecordUpgrade?: (link: CorpusRelayLink) => string | undefined;
  knowledgeReadUpgrade?: (link: CorpusRelayLink) => string | undefined;
  knowledgeTopicListUpgrade?: (link: CorpusRelayLink) => string | undefined;
  knowledgeNameTopicUpgrade?: (link: CorpusRelayLink) => string | undefined;
  knowledgeQuizUpgrade?: (link: CorpusRelayLink) => string | undefined;
  /** The control link once the host has admitted it and it has carried a feed frame; otherwise undefined. */
  readyLink: () => CorpusRelayLink | undefined;
  /** This machine, named when its own link is lost. */
  nodeId: string;
  /** The host's protocol version when its last answer was a version refusal. */
  refusedPlaneVersion: () => number | undefined;
  timer: UplinkTimer;
  /** How long one sent request waits for the host's reply. */
  replyTimeoutMs: number;
  /** How long a call waits for the link to be ready, retries included. */
  readinessWaitMs: number;
  /** Backoff before resending a request the host refused as machine-not-connected, which it never ran. */
  retryDelaysMs?: readonly number[];
  mintRequestId?: () => string;
  onDiagnostic?: (message: string) => void;
}>;

const DEFAULT_RETRY_DELAYS_MS = [250, 1_000, 2_000];

type SendOutcome =
  | Readonly<{ kind: "unsent" }>
  | Readonly<{ kind: "answered"; frame: ConnectorCorpusWriteReplyFrame }>
  | Readonly<{ kind: "lost" }>
  | Readonly<{ kind: "timed-out" }>;

type Pending = Readonly<{ link: CorpusRelayLink; operationId: string; settle: (outcome: SendOutcome) => void }>;

/** Expires once; every waiter registered on it wakes when it does. */
class Budget {
  #expired = false;
  readonly #waiters = new Set<() => void>();
  readonly #cancel: () => void;

  public constructor(timer: UplinkTimer, delayMs: number, signal?: AbortSignal) {
    const expire = () => {
      this.#expired = true;
      for (const wake of [...this.#waiters]) wake();
    };
    const handle = timer.setTimeout(expire, delayMs);
    if (signal?.aborted) expire();
    else signal?.addEventListener("abort", expire, { once: true });
    this.#cancel = () => {
      timer.clearTimeout(handle);
      signal?.removeEventListener("abort", expire);
    };
  }

  public get expired(): boolean {
    return this.#expired;
  }

  public onExpiry(wake: () => void): () => void {
    if (this.#expired) {
      queueMicrotask(wake);
      return () => undefined;
    }
    this.#waiters.add(wake);
    return () => this.#waiters.delete(wake);
  }

  public cancel(): void {
    this.#cancel();
  }
}

function localError(
  operationId: string,
  sent: boolean,
  code: CorpusRelayLocalErrorCode,
  message: string,
): CorpusRelayLocalReply {
  return { relay: CORPUS_RELAY_LOCAL_VERSION, operationId, sent, result: { outcome: "error", code, message } };
}

function deliveryUnconfirmed(operationId: string, kind?: CorpusRelayLocalRequest["payload"]["kind"]): CorpusRelayLocalReply {
  return localError(
    operationId,
    true,
    "delivery-unconfirmed",
    kind === "knowledge-record" ? "The corpus host did not confirm the knowledge record."
      : "The write reached the host but no answer came back; it may have been written. Retry with the same operation ID to learn what happened.",
  );
}

export class CorpusRelayRequester {
  readonly #options: CorpusRelayRequesterOptions;
  readonly #retryDelaysMs: readonly number[];
  readonly #mintRequestId: () => string;
  readonly #pending = new Map<string, Pending>();
  readonly #reads = new Map<string, Readonly<{ link: CorpusRelayLink; canonicalNodeId: string; settle: (result: CorpusReadResult) => void }>>();
  readonly #readinessWaiters = new Set<() => void>();

  public constructor(options: CorpusRelayRequesterOptions) {
    this.#options = options;
    this.#retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.#mintRequestId = options.mintRequestId ?? (() => `relay-${randomUUID()}`);
  }

  public async relay(request: CorpusRelayLocalRequest): Promise<CorpusRelayLocalReply> {
    const { operationId } = request;
    const budget = new Budget(this.#options.timer, this.#options.readinessWaitMs);
    try {
      for (let retries = 0; ; ) {
        const link = await this.#readyLink(budget);
        if (link === undefined) {
          return this.#notReady(operationId);
        }
        const upgrade = this.#upgradeRefusal(request, link);
        if (upgrade !== undefined) return upgrade;
        const outcome = await this.#sendOnce(link, request);
        if (outcome.kind === "unsent") {
          // The link took nothing, so it is closing; wait for it to go rather than retry it at once.
          await this.#readinessChange(budget);
          if (budget.expired) {
            return this.#notReady(operationId);
          }
          continue;
        }
        if (outcome.kind !== "answered") {
          return deliveryUnconfirmed(operationId, request.payload.kind);
        }
        const { result } = outcome.frame;
        const retryDelayMs = this.#retryDelaysMs[retries];
        if (result.outcome === "error" && result.code === "machine-not-connected" && retryDelayMs !== undefined && !budget.expired) {
          retries += 1;
          this.#options.onDiagnostic?.(`the host ran nothing for ${operationId} (machine-not-connected); retrying in ${String(retryDelayMs)} ms`);
          await this.#pause(retryDelayMs, budget);
          continue;
        }
        if (result.outcome === "written" && result.written.kind === "write"
          && result.written.stagedRelativePath === result.written.promotesTo
          && (request.directWriteReceipts !== true || this.#options.supportsDirectWriteReceipts?.(link) !== true)) {
          return deliveryUnconfirmed(operationId);
        }
        return { relay: CORPUS_RELAY_LOCAL_VERSION, operationId, sent: true, result };
      }
    } finally {
      budget.cancel();
    }
  }

  #upgradeRefusal(request: CorpusRelayLocalRequest, link: CorpusRelayLink): CorpusRelayLocalReply | undefined {
    if (request.payload.kind !== "knowledge-record") return undefined;
    const check = this.#options.knowledgeRecordUpgrade;
    let component = check === undefined ? "the connector" : check(link);
    const {statement} = request.payload;
    if (component === undefined && isTopicNaming(statement)) {
      const nameCheck = this.#options.knowledgeNameTopicUpgrade;
      component = nameCheck === undefined ? "the connector" : nameCheck(link);
    } else if (component === undefined && isQuizWrite(statement)) {
      const quizCheck = this.#options.knowledgeQuizUpgrade;
      component = quizCheck === undefined ? "the connector" : quizCheck(link);
    }
    return component === undefined ? undefined : localError(request.operationId, false, KNOWLEDGE_RECORD_UPGRADE_REQUIRED,
      `Upgrade ${component} to record knowledge. Nothing was sent.`);
  }

  #readUpgradeRefusal(request: CorpusReadLocalRequest, link: CorpusRelayLink): CorpusReadResult | undefined {
    if (request.tool !== "knowledge_read") return undefined;
    const check = this.#options.knowledgeReadUpgrade;
    const listCheck = this.#options.knowledgeTopicListUpgrade;
    let component = check === undefined ? "the connector" : check(link);
    let action = "read knowledge";
    // Presence, not truth: an older host refuses the key even when it is false.
    if (component === undefined && Object.hasOwn(request.arguments, "list_topics")) {
      component = listCheck === undefined ? "the connector" : listCheck(link);
      action = "list topics";
    }
    return component === undefined ? undefined : { outcome: "refused", refusal: KNOWLEDGE_READ_UPGRADE_REQUIRED,
      message: `Upgrade ${component} to ${action}. Nothing was sent.` };
  }

  /** Called whenever the control link, its admission or its first feed frame changes. */
  public readinessChanged(): void {
    for (const wake of [...this.#readinessWaiters]) wake();
  }

  public async relayRead(request: CorpusReadLocalRequest, signal?: AbortSignal): Promise<CorpusReadLocalReply> {
    const unavailable = this.#unreachable(request.canonicalNodeId);
    const timedOut: CorpusReadResult = { outcome: "refused", refusal: "host-corpus-restarting", message: corpusHostSilentMessage(request.canonicalNodeId) };
    const budget = new Budget(this.#options.timer, this.#options.readinessWaitMs, signal);
    try {
      signal?.throwIfAborted();
      // Best-effort post-write suggestions never wait out the 15 s link-readiness window.
      const link = request.tool === SUGGEST_TOPICS_INTERNAL_READ ? this.#options.readyLink() : await this.#readyLink(budget);
      signal?.throwIfAborted();
      if (link === undefined) return { relay: CORPUS_RELAY_LOCAL_VERSION,
        type: "connector.corpus.read.reply", requestId: request.requestId,
        result: { outcome: "refused", refusal: "host-corpus-restarting", message: corpusLinkNotReadyMessage(request.canonicalNodeId) } };
      const upgrade = this.#readUpgradeRefusal(request, link);
      if (upgrade !== undefined) return { relay: CORPUS_RELAY_LOCAL_VERSION,
        type: "connector.corpus.read.reply", requestId: request.requestId, result: upgrade };
      const requestId = this.#mintRequestId();
      let result = await new Promise<CorpusReadResult>((resolveResult) => {
        const handle = this.#options.timer.setTimeout(() => settle(timedOut), this.#options.replyTimeoutMs);
        const abort = () => settle(timedOut);
        const settle = (answer: CorpusReadResult): void => {
          if (!this.#reads.delete(requestId)) return;
          this.#options.timer.clearTimeout(handle);
          signal?.removeEventListener("abort", abort);
          resolveResult(answer);
        };
        this.#reads.set(requestId, { link, canonicalNodeId: request.canonicalNodeId, settle });
        signal?.addEventListener("abort", abort, { once: true });
        if (!link.sendChecked(serializeFrame({ type: "connector.corpus.read", requestId, canonicalNodeId: request.canonicalNodeId, tool: request.tool, arguments: request.arguments }))) settle(unavailable);
      });
      if (wantsTypedCorpusRead(request.tool, request.arguments)
        && result.outcome === "answered" && !result.isError && result.structuredContent === undefined) {
        result = { outcome: "refused", refusal: "typed-read-unavailable", message: "The corpus host returned no structured document" };
      }
      return { relay: CORPUS_RELAY_LOCAL_VERSION,
        type: "connector.corpus.read.reply", requestId: request.requestId, result };
    } finally {
      budget.cancel();
    }
  }

  public readReplyReceived(frame: ConnectorCorpusReadReplyFrame, link: CorpusRelayLink): void {
    const pending = this.#reads.get(frame.requestId);
    if (pending?.link === link) pending.settle(frame.result);
    else this.#options.onDiagnostic?.(`ignoring unmatched corpus read reply ${frame.requestId}`);
  }

  public replyReceived(frame: ConnectorCorpusWriteReplyFrame, link: CorpusRelayLink): void {
    const pending = this.#pending.get(frame.requestId);
    if (pending === undefined || pending.link !== link || pending.operationId !== frame.operationId) {
      this.#options.onDiagnostic?.(`ignoring corpus write reply ${frame.requestId}, which no request on this link is waiting on`);
      return;
    }
    pending.settle({ kind: "answered", frame });
  }

  /** A link that closed with requests on it: each may have reached the host, so none is resent. */
  public linkGone(link: CorpusRelayLink): void {
    for (const pending of [...this.#reads.values()]) {
      if (pending.link === link) pending.settle(this.#unreachable(pending.canonicalNodeId));
    }
    for (const pending of [...this.#pending.values()]) {
      if (pending.link === link) {
        pending.settle({ kind: "lost" });
      }
    }
    this.readinessChanged();
  }

  #unreachable(canonicalNodeId: string): CorpusReadResult {
    return { outcome: "refused", refusal: "host-unreachable", canonicalNodeId, message: corpusOwnLinkLostMessage(this.#options.nodeId, canonicalNodeId) };
  }

  #notReady(operationId: string): CorpusRelayLocalReply {
    const planeVersion = this.#options.refusedPlaneVersion();
    if (planeVersion !== undefined) {
      return localError(
        operationId,
        false,
        "version-mismatch",
        `This machine and the host run different releases (host protocol ${String(planeVersion)}). Nothing was sent.`,
      );
    }
    return localError(
      operationId,
      false,
      "machine-not-connected",
      "This machine's link to the host is not ready: the local feed has not reported yet. Nothing was sent.",
    );
  }

  async #readyLink(budget: Budget): Promise<CorpusRelayLink | undefined> {
    for (;;) {
      const link = this.#options.readyLink();
      if (link !== undefined) {
        return link;
      }
      if (budget.expired || this.#options.refusedPlaneVersion() !== undefined) {
        return undefined;
      }
      await this.#readinessChange(budget);
    }
  }

  /** Resolves on the next readiness change or when the budget runs out, whichever is first. */
  async #readinessChange(budget: Budget): Promise<void> {
    await new Promise<void>((wake) => {
      const waiters = this.#readinessWaiters;
      const stopExpiry = budget.onExpiry(done);
      waiters.add(done);
      function done(): void {
        stopExpiry();
        waiters.delete(done);
        wake();
      }
    });
  }

  async #pause(delayMs: number, budget: Budget): Promise<void> {
    await new Promise<void>((wake) => {
      const stopExpiry = budget.onExpiry(done);
      const handle = this.#options.timer.setTimeout(done, delayMs);
      const timer = this.#options.timer;
      function done(): void {
        stopExpiry();
        timer.clearTimeout(handle);
        wake();
      }
    });
  }

  async #sendOnce(link: CorpusRelayLink, request: CorpusRelayLocalRequest): Promise<SendOutcome> {
    const requestId = this.#mintRequestId();
    const settled = new Promise<SendOutcome>((resolveOutcome) => {
      const handle = this.#options.timer.setTimeout(() => settle({ kind: "timed-out" }), this.#options.replyTimeoutMs);
      const settle = (outcome: SendOutcome): void => {
        if (!this.#pending.has(requestId)) return;
        this.#pending.delete(requestId);
        this.#options.timer.clearTimeout(handle);
        resolveOutcome(outcome);
      };
      this.#pending.set(requestId, { link, operationId: request.operationId, settle });
    });
    const sent = link.sendChecked(serializeFrame({
      type: "connector.corpus.write",
      requestId,
      operationId: request.operationId,
      canonicalNodeId: request.canonicalNodeId,
      payload: request.payload,
      ...(request.directWriteReceipts === true && this.#options.supportsDirectWriteReceipts?.(link) === true
        ? { directWriteReceipts: true as const } : {}),
    }));
    if (!sent) {
      this.#pending.get(requestId)?.settle({ kind: "unsent" });
    }
    return await settled;
  }
}
