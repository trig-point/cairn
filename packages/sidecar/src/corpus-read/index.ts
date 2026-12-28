import { corpusHostSilentMessage, corpusHostUnreachableMessage, corpusReadLimitMessage } from "@cairn/contract";
import { randomUUID } from "node:crypto";
import { CORPUS_MEMBER_READ_DEADLINE_MS, KNOWLEDGE_READ_UPGRADE_REQUIRED, MAX_CORPUS_REQUESTS_PER_MACHINE } from "@cairn/contract/fleet";
import type {
  ConnectorCorpusReadFrame,
  ConnectorCorpusServeFrame,
  ConnectorCorpusServeReplyFrame,
  CorpusReadResult,
} from "@cairn/contract/fleet";

type CorpusReadTimer = Readonly<{
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}>;

/** The canonical host's current control leg: the identity its reply must arrive on, and its sender. */
export type CorpusReadHost = Readonly<{ leg: object; readsKnowledge?: boolean; listsKnowledgeTopics?: boolean; send(frame: ConnectorCorpusServeFrame): boolean }>;

type CorpusReadRouterOptions = Readonly<{
  canonicalNodeId: string;
  maxReadsPerMachine?: number;
  deadlineMs?: number;
  timer?: CorpusReadTimer;
  onDiagnostic?: (message: string) => void;
}>;

type Pending = Readonly<{ leg: object; memberNodeId: string; settle: (result: CorpusReadResult) => void }>;

const restarting = (message: string): CorpusReadResult => ({ outcome: "refused", refusal: "host-corpus-restarting", message });
const systemTimer: CorpusReadTimer = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs).unref(),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Carries members' corpus reads to the canonical host's reader. Reads are counted per requesting
 * machine, apart from writes, and a count is released only when its read settles, so a member that
 * reconnects cannot free slots its earlier reads still hold.
 */
export class CorpusReadRouter {
  readonly #pending = new Map<string, Pending>();
  readonly #inFlight = new Map<string, number>();
  readonly #canonicalNodeId: string;
  readonly #maxReadsPerMachine: number;
  readonly #deadlineMs: number;
  readonly #timer: CorpusReadTimer;
  readonly #onDiagnostic: (message: string) => void;

  public constructor(options: CorpusReadRouterOptions) {
    this.#canonicalNodeId = options.canonicalNodeId;
    this.#maxReadsPerMachine = options.maxReadsPerMachine ?? MAX_CORPUS_REQUESTS_PER_MACHINE;
    this.#deadlineMs = options.deadlineMs ?? CORPUS_MEMBER_READ_DEADLINE_MS;
    this.#timer = options.timer ?? systemTimer;
    this.#onDiagnostic = options.onDiagnostic ?? (() => undefined);
  }

  /** `hostFor` answers undefined while the canonical machine has no control leg that can serve reads. */
  public relay(memberNodeId: string, frame: ConnectorCorpusReadFrame, hostFor: (canonicalNodeId: string) => CorpusReadHost | undefined,
    memberListsKnowledgeTopics = false): Promise<CorpusReadResult> {
    if (frame.canonicalNodeId !== this.#canonicalNodeId) {
      return Promise.resolve({
        outcome: "refused",
        refusal: "not-canonical-host",
        message: `Corpus reads go to the canonical machine ${this.#canonicalNodeId}, not ${frame.canonicalNodeId}`,
      });
    }
    const open = this.#inFlight.get(memberNodeId) ?? 0;
    if (open >= this.#maxReadsPerMachine) {
      return Promise.resolve({ outcome: "refused", refusal: "read-limit-reached", message: corpusReadLimitMessage(memberNodeId) });
    }
    const canonical = hostFor(this.#canonicalNodeId);
    // Connection loss is distinct from the connected host's reader restarting.
    if (canonical === undefined) return Promise.resolve(this.#unreachable("no-connector"));
    if (frame.tool === "knowledge_read" && canonical.readsKnowledge !== true) {
      return Promise.resolve({ outcome: "refused", refusal: KNOWLEDGE_READ_UPGRADE_REQUIRED,
        message: `Upgrade the connector on corpus host ${this.#canonicalNodeId} to read knowledge. Nothing was sent.` });
    }
    if (frame.tool === "knowledge_read" && Object.hasOwn(frame.arguments, "list_topics")) {
      // An older member connector forwards the key without checking, so its leg is checked here.
      const component = !memberListsKnowledgeTopics ? "this machine's connector"
        : canonical.listsKnowledgeTopics !== true ? `the connector on corpus host ${this.#canonicalNodeId}` : undefined;
      if (component !== undefined) {
        return Promise.resolve({ outcome: "refused", refusal: KNOWLEDGE_READ_UPGRADE_REQUIRED,
          message: `Upgrade ${component} to list topics. Nothing was sent.` });
      }
    }
    const requestId = randomUUID();
    this.#inFlight.set(memberNodeId, open + 1);
    return new Promise((resolve) => {
      const deadline = this.#timer.setTimeout(() => this.#settle(requestId, restarting(corpusHostSilentMessage(this.#canonicalNodeId))), this.#deadlineMs);
      this.#pending.set(requestId, {
        leg: canonical.leg,
        memberNodeId,
        settle: (result) => { this.#timer.clearTimeout(deadline); resolve(result); },
      });
      if (!canonical.send({ type: "connector.corpus.serve", requestId, tool: frame.tool, arguments: frame.arguments })) {
        this.#settle(requestId, this.#unreachable("connection-lost"));
      }
    });
  }

  /** A reply settles only the read sent on the same leg; a late or foreign one is dropped. */
  public replyReceived(leg: object, frame: ConnectorCorpusServeReplyFrame): void {
    const pending = this.#pending.get(frame.requestId);
    if (pending?.leg !== leg) {
      this.#onDiagnostic(`corpus read reply ${frame.requestId} matched no read sent on its leg; dropped`);
      return;
    }
    this.#settle(frame.requestId, frame.result);
  }

  public legClosed(leg: object): void {
    for (const [requestId, pending] of [...this.#pending]) {
      if (pending.leg === leg) this.#settle(requestId, this.#unreachable("connection-lost"));
    }
  }

  #unreachable(cause: "no-connector" | "connection-lost"): CorpusReadResult {
    return { outcome: "refused", refusal: "host-unreachable", canonicalNodeId: this.#canonicalNodeId, message: corpusHostUnreachableMessage(this.#canonicalNodeId, cause) };
  }

  #settle(requestId: string, result: CorpusReadResult): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    this.#pending.delete(requestId);
    const open = (this.#inFlight.get(pending.memberNodeId) ?? 0) - 1;
    if (open > 0) this.#inFlight.set(pending.memberNodeId, open);
    else this.#inFlight.delete(pending.memberNodeId);
    pending.settle(result);
  }
}
