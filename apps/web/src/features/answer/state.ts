import type {
  ErrorMessage,
  QuestionAnswerAcceptedMessage,
  ServerMessage,
} from "@cairn/contract";
import { answerDraftKey, setAnswerDraft } from "../../shared/keptDrafts.ts";

export type AnswerStatus =
  | "sent"
  | "accepted"
  | "partial"
  | "question-changed"
  | "failed"
  | "unknown";

export interface AnswerRecord {
  readonly id: string;
  readonly requestId: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly questionId: string;
  readonly answer: string;
  readonly sentAt: string;
  readonly status: AnswerStatus;
  readonly errorCode?: ErrorMessage["code"];
  readonly errorMessage?: string;
  readonly unknownReason?: string;
}

interface BeginAnswerInput {
  readonly requestId: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly questionId: string;
  readonly answer: string;
}

interface AnswerStateStoreOptions {
  readonly now?: () => string;
  readonly onProtocolError?: (error: Error) => void;
}

type AnswerStateListener = () => void;
type AnswerAcknowledgement = QuestionAnswerAcceptedMessage;

export class AnswerStateStore {
  private readonly records = new Map<string, AnswerRecord>();
  private readonly listeners = new Set<AnswerStateListener>();
  private readonly now: () => string;
  private readonly onProtocolError: (error: Error) => void;

  public constructor(options: AnswerStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.onProtocolError = options.onProtocolError ?? (() => undefined);
  }

  public subscribe(listener: AnswerStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(requestId: string): AnswerRecord | undefined {
    return this.records.get(requestId);
  }

  /** True while a sent answer can still receive its reply. */
  public hasPending(): boolean {
    return [...this.records.values()].some((record) => record.status === "sent");
  }

  public latest(
    nodeId: string,
    sessionId: string,
    agentId: string,
    questionId: string,
  ): AnswerRecord | undefined {
    let latestRecord: AnswerRecord | undefined;
    for (const record of this.records.values()) {
      if (
        record.nodeId !== nodeId
        || record.sessionId !== sessionId
        || record.agentId !== agentId
        || record.questionId !== questionId
      ) {
        continue;
      }
      if (
        latestRecord === undefined
        || record.sentAt > latestRecord.sentAt
        || (record.sentAt === latestRecord.sentAt && record.requestId > latestRecord.requestId)
      ) {
        latestRecord = record;
      }
    }
    return latestRecord;
  }

  public latestForQuestion(
    nodeId: string,
    sessionId: string,
    agentId: string,
    questionId: string,
  ): AnswerRecord | undefined {
    return this.latest(nodeId, sessionId, agentId, questionId);
  }

  public begin(input: BeginAnswerInput): boolean {
    if (this.records.has(input.requestId)) {
      this.onProtocolError(new Error(`Answer request ${input.requestId} was already recorded`));
      return false;
    }

    this.records.set(input.requestId, {
      id: input.requestId,
      ...input,
      sentAt: this.now(),
      status: "sent",
    });
    this.publish();
    return true;
  }

  public receive(message: ServerMessage): boolean {
    if (!isAnswerAcknowledgement(message) && message.type !== "error") {
      return false;
    }

    const requestId = message.requestId;
    if (requestId === undefined) {
      return false;
    }
    const currentRecord = this.records.get(requestId);
    if (currentRecord === undefined || currentRecord.status !== "sent") {
      return false;
    }

    if (message.type === "error") {
      const isQuestionChanged = message.code === "question-stale" || message.code === "answer-conflict";
      this.records.set(requestId, {
        ...currentRecord,
        status: isQuestionChanged ? "question-changed" : "failed",
        errorCode: message.code,
        errorMessage: message.message,
      });
      this.publish();
      return true;
    }

    if (
      currentRecord.agentId !== message.agentId
      || currentRecord.questionId !== message.questionId
    ) {
      return false;
    }

    this.records.set(requestId, {
      ...currentRecord,
      status: message.outcome === "partial-delivery" ? "partial" : "accepted",
    });
    if (message.outcome !== "partial-delivery") {
      setAnswerDraft(answerDraftKey(currentRecord.nodeId, currentRecord.sessionId, currentRecord.questionId), "");
    }
    this.publish();
    return true;
  }

  public markConnectionLost(reason = "connection lost while answer was pending"): void {
    let changed = false;
    for (const [requestId, record] of this.records) {
      if (record.status !== "sent") {
        continue;
      }
      setAnswerDraft(answerDraftKey(record.nodeId, record.sessionId, record.questionId), record.answer);
      this.records.set(requestId, {
        ...record,
        status: "unknown",
        unknownReason: reason,
      });
      changed = true;
    }
    if (changed) {
      this.publish();
    }
  }

  public markRequestUnknown(requestId: string, reason: string): boolean {
    const currentRecord = this.records.get(requestId);
    if (currentRecord === undefined || currentRecord.status !== "sent") {
      return false;
    }
    this.records.set(requestId, {
      ...currentRecord,
      status: "unknown",
      unknownReason: reason,
    });
    this.publish();
    return true;
  }

  public reset(): void {
    this.records.clear();
    this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function isAnswerAcknowledgement(message: ServerMessage): message is AnswerAcknowledgement {
  return message.type === "question.answer.accepted";
}
