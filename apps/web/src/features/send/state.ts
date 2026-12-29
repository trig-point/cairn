import type {
  EncodedPromptAttachment,
  ErrorMessage,
  InputAcceptedMessage,
  InputLineRows,
  KeysAcceptedMessage,
  PromptAcceptedMessage,
  PromptDeliveredMessage,
  PromptDeliveryWay,
  PromptPendingMessage,
  ServerMessage,
  TranscriptPageMessage,
} from "@cairn/contract";
import { isSlashPrompt } from "@cairn/contract";
import { setDroppedPrompt } from "../../shared/keptDrafts.ts";

export type SendKind = "input" | "prompt";
/**
 * Pane acknowledgements track progress; a transcript receipt marks a prompt as seen. `not-received`
 * is the time limit passing without one, which a later receipt still settles.
 */
type SendStatus =
  | "sent"
  | "delivered"
  | "started"
  | "pending"
  | "seen"
  | "not-received"
  | "canceled"
  | "not-seen"
  | "unconfirmed"
  | "failed"
  | "unknown";

export interface SendRecord {
  readonly id: string;
  readonly requestId: string;
  readonly kind: SendKind;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly occurrenceId?: string;
  readonly targetOccurrenceId?: string;
  readonly text: string;
  /** How many images went with the prompt; the bytes stay in the store, not the record. */
  readonly attachmentCount?: number;
  readonly sentAt: string;
  /** When the send became `seen`. */
  readonly seenAt?: string;
  /** The IDs of the pictures on the page that received the send. */
  readonly pageImageIds?: readonly string[];
  readonly status: SendStatus;
  readonly errorCode?: ErrorMessage["code"];
  /** The host's whole line for a refused prompt; only its known short lines are shown as written. */
  readonly errorMessage?: string;
  /** The rows in the agent's input line on a refused send. */
  readonly inputLine?: InputLineRows;
  readonly unknownReason?: string;
  readonly deliveryNote?: string;
  readonly delivery?: PromptDeliveryWay;
  readonly deliveryOutcome?: "held" | "unconfirmed";
  readonly startedBy?: PromptAcceptedMessage["startedBy"];
  readonly waitedMs?: number;
}

export interface BeginSendInput {
  readonly requestId: string;
  readonly kind: SendKind;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly occurrenceId?: string;
  readonly targetOccurrenceId?: string;
  readonly text: string;
  readonly attachments?: readonly EncodedPromptAttachment[];
  readonly delivery?: PromptDeliveryWay;
}

export interface SendStateStoreOptions {
  readonly now?: () => string;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  readonly onProtocolError?: (error: Error) => void;
}

export type SendStateListener = () => void;

type SendAcknowledgement = InputAcceptedMessage | PromptAcceptedMessage | KeysAcceptedMessage;
type PromptStageMessage = PromptDeliveredMessage | PromptPendingMessage;

const SLASH_PENDING_NOTE = "slash command delivered; only a change to working shows it started";
export const PROMPT_RECEIPT_TIMEOUT_MS = 10 * 60_000;

export class SendStateStore {
  private readonly records = new Map<string, SendRecord>();
  // Held until the request leaves sent, which a lease-recovery retry never does, so a retry
  // always finds the batch it first sent.
  private readonly attachmentBatches = new Map<string, readonly EncodedPromptAttachment[]>();
  private readonly listSnapshots = new Map<string, readonly SendRecord[]>();
  private readonly listeners = new Set<SendStateListener>();
  private readonly now: () => string;
  private readonly schedule: (callback: () => void, delayMs: number) => () => void;
  private readonly receiptTimers = new Map<string, () => void>();
  private readonly held = new Set<string>();
  private readonly onProtocolError: (error: Error) => void;

  public constructor(options: SendStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.schedule = options.schedule ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      return () => clearTimeout(timer);
    });
    this.onProtocolError = options.onProtocolError ?? (() => undefined);
  }

  public subscribe(listener: SendStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(requestId: string): SendRecord | undefined {
    return this.records.get(requestId);
  }

  /** True while a sent prompt can still receive its reply. */
  public hasPending(): boolean {
    return [...this.records.values()].some((record) => record.kind === "prompt" && record.status === "sent");
  }

  public attachmentsFor(requestId: string): readonly EncodedPromptAttachment[] | undefined {
    return this.attachmentBatches.get(requestId);
  }

  public list(nodeId: string, sessionId: string): readonly SendRecord[] {
    const listKey = JSON.stringify([nodeId, sessionId]);
    const cachedRecords = this.listSnapshots.get(listKey);
    if (cachedRecords !== undefined) {
      return cachedRecords;
    }

    const records = Array.from(this.records.values())
      .filter((record) => record.nodeId === nodeId && record.sessionId === sessionId)
      .sort((leftRecord, rightRecord) => leftRecord.sentAt.localeCompare(rightRecord.sentAt));
    this.listSnapshots.set(listKey, records);
    return records;
  }

  public begin(input: BeginSendInput): boolean {
    if (this.records.has(input.requestId)) {
      this.onProtocolError(new Error(`Send request ${input.requestId} was already recorded`));
      return false;
    }

    const { attachments, ...recordInput } = input;
    this.records.set(input.requestId, {
      id: input.requestId,
      ...recordInput,
      ...(attachments === undefined ? {} : { attachmentCount: attachments.length }),
      sentAt: this.now(),
      status: "sent",
    });
    if (attachments !== undefined) {
      this.attachmentBatches.set(input.requestId, attachments);
    }
    if (input.kind === "prompt" && !isSlashPrompt(input.text)) this.awaitReceipt(input.requestId);
    this.publish();
    return true;
  }

  private awaitReceipt(requestId: string): void {
    this.receiptTimers.set(requestId, this.schedule(() => {
      this.receiptTimers.delete(requestId);
      const record = this.records.get(requestId);
      if (record === undefined || record.status === "seen" || record.status === "failed") return;
      // A missing receipt does not prove the agent never received the prompt.
      this.records.set(requestId, { ...record, status: "not-received" });
      this.publish();
    }, PROMPT_RECEIPT_TIMEOUT_MS));
  }

  /** A send the machine says is waiting has no time limit; the limit starts again once it stops being named. */
  private holdWaiting(nodeId: string, sessionId: string, waiting: readonly string[]): void {
    for (const requestId of this.held) {
      const record = this.records.get(requestId);
      if (record === undefined || record.nodeId !== nodeId || record.sessionId !== sessionId || waiting.includes(requestId)) continue;
      this.held.delete(requestId);
      if (record.status !== "seen" && record.status !== "failed" && record.status !== "canceled") this.awaitReceipt(requestId);
    }
    let revived = false;
    for (const requestId of waiting) {
      const record = this.records.get(requestId);
      if (record === undefined || record.nodeId !== nodeId || record.sessionId !== sessionId) continue;
      this.held.add(requestId);
      this.receiptTimers.get(requestId)?.();
      this.receiptTimers.delete(requestId);
      if (record.status !== "not-received") continue;
      this.records.set(requestId, { ...record, status: "sent" });
      revived = true;
    }
    if (revived) this.publish();
  }

  public receive(message: ServerMessage): boolean {
    if (!isSendAcknowledgement(message) && !isPromptStage(message) && message.type !== "error") {
      return false;
    }

    const requestId = message.requestId;
    if (requestId === undefined) {
      return false;
    }
    const currentRecord = this.records.get(requestId);
    if (currentRecord === undefined) {
      return false;
    }

    if (message.type === "error") {
      return this.receiveError(currentRecord, message);
    }
    if (message.type === "prompt.delivered" || message.type === "prompt.pending" || message.type === "prompt.accepted") {
      return this.receivePromptStage(currentRecord, message);
    }

    if (currentRecord.status !== "sent" || !acknowledgementMatchesRecord(currentRecord, message)) {
      return false;
    }

    this.records.set(requestId, acknowledgedRecord(currentRecord, message, this.now()));
    this.publish();
    return true;
  }

  /** Late pane replies cannot undo a transcript receipt or an expired wait. */
  private receivePromptStage(
    currentRecord: SendRecord,
    message: PromptStageMessage | PromptAcceptedMessage,
  ): boolean {
    if (currentRecord.kind !== "prompt" || !promptStageMatchesRecord(currentRecord, message)) {
      return false;
    }
    const inFlight = currentRecord.status === "sent" || currentRecord.status === "delivered";
    const lateSettlement = (currentRecord.status === "not-seen" || currentRecord.status === "unconfirmed")
      && message.type === "prompt.pending";
    if (!inFlight && !lateSettlement) {
      return false;
    }
    if (message.type === "prompt.delivered") {
      if (currentRecord.status !== "sent") {
        return false;
      }
      this.records.set(currentRecord.requestId, { ...currentRecord, status: "delivered" });
    } else if (message.type === "prompt.accepted") {
      this.records.set(currentRecord.requestId, {
        ...currentRecord,
        status: "started",
        startedBy: message.startedBy,
      });
    } else {
      const slashNote = isSlashPrompt(currentRecord.text) ? SLASH_PENDING_NOTE : undefined;
      const deliveryNote = message.deliveryNote ?? slashNote;
      this.records.set(currentRecord.requestId, {
        ...currentRecord,
        status: "pending",
        waitedMs: message.waitedMs,
        ...(deliveryNote === undefined ? {} : { deliveryNote }),
      });
    }
    this.publish();
    return true;
  }

  private receiveError(currentRecord: SendRecord, message: ErrorMessage): boolean {
    if (currentRecord.status !== "sent") {
      return false;
    }
    // An image send may be typed before its files are confirmed written, which does not count as sent.
    const unconfirmedStatus = currentRecord.attachmentCount === undefined ? "not-seen" : "unconfirmed";
    const heldInPane = message.message === "Prompt not submitted" || message.message === "Images are still in the input line.";
    const nextRecord: SendRecord = message.code === "delivery-unconfirmed"
      ? {
          ...currentRecord,
          status: unconfirmedStatus,
          deliveryNote: message.message,
          ...(currentRecord.delivery === undefined ? {} : { deliveryOutcome: heldInPane ? "held" : "unconfirmed" }),
        }
      : {
          ...currentRecord,
          status: "failed",
          errorCode: message.code,
          ...(currentRecord.kind === "prompt" ? { errorMessage: message.message } : {}),
          ...(message.inputLine === undefined ? {} : { inputLine: message.inputLine }),
        };
    this.records.set(currentRecord.requestId, nextRecord);
    this.publish();
    return true;
  }

  /** Drops a refused send's rows once the composer has taken them over. */
  public forgetInputLine(requestId: string): void {
    const record = this.records.get(requestId);
    if (record?.inputLine === undefined) return;
    const { inputLine, ...rest } = record;
    void inputLine;
    this.records.set(requestId, rest);
    this.publish();
  }

  public markConnectionLost(reason = "connection lost while pending"): void {
    let changed = false;
    for (const [requestId, record] of this.records) {
      if (record.status !== "sent" && record.status !== "delivered") {
        continue;
      }
      if (record.kind === "prompt" && record.status === "sent") {
        setDroppedPrompt(record.nodeId, record.sessionId, record.text);
      }
      this.records.set(requestId, {
        ...record,
        status: "unknown",
        unknownReason: record.status === "delivered"
          ? `${reason}; the prompt was delivered and not yet seen starting`
          : reason,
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
    for (const cancel of this.receiptTimers.values()) cancel();
    this.receiptTimers.clear();
    this.held.clear();
    this.records.clear();
    this.publish();
  }

  /** A send is received once the host's page of its own machine and session names its ID. */
  public receivePage({ nodeId, sessionId, items, waiting }: Pick<TranscriptPageMessage, "nodeId" | "sessionId" | "items" | "waiting">): void {
    // A page that does not say what waits changes nothing about it.
    if (waiting !== undefined) this.holdWaiting(nodeId, sessionId, waiting);
    const mine = (canceled: boolean): SendRecord[] => items
      .flatMap((item) => (item.kind === "you" && (item.canceled === true) === canceled ? item.sends ?? [] : []))
      .flatMap((requestId) => this.records.get(requestId) ?? [])
      .filter((record) => record.nodeId === nodeId && record.sessionId === sessionId
        && record.status !== "seen" && record.status !== "failed");
    const received = mine(false);
    const takenBack = mine(true).filter((record) => record.status !== "canceled" && !received.includes(record));
    if (received.length === 0 && takenBack.length === 0) return;
    const pageImageIds = items.flatMap((item) => (item.kind === "you" ? item.images ?? [] : [])).map(({ id }) => id);
    for (const record of takenBack) {
      const { deliveryOutcome: _, ...rest } = record;
      void _;
      this.records.set(record.requestId, { ...rest, status: "canceled", pageImageIds });
    }
    for (const record of received) {
      const { deliveryOutcome: _, ...rest } = record;
      void _;
      this.records.set(record.requestId, { ...rest, status: "seen", seenAt: this.now(), pageImageIds });
    }
    this.publish();
  }

  private publish(): void {
    for (const [requestId, cancel] of this.receiptTimers) {
      const status = this.records.get(requestId)?.status;
      if (status === "seen" || status === "failed" || status === "canceled") {
        cancel();
        this.receiptTimers.delete(requestId);
      }
    }
    for (const requestId of this.attachmentBatches.keys()) {
      const status = this.records.get(requestId)?.status;
      // "not-received" keeps them: the machine may still say the message is waiting.
      if (status !== "sent" && status !== "not-received") {
        this.attachmentBatches.delete(requestId);
      }
    }
    this.listSnapshots.clear();
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function isSendAcknowledgement(message: ServerMessage): message is SendAcknowledgement {
  return message.type === "input.accepted"
    || message.type === "keys.accepted"
    || message.type === "prompt.accepted";
}

function isPromptStage(message: ServerMessage): message is PromptStageMessage {
  return message.type === "prompt.delivered" || message.type === "prompt.pending";
}

function promptStageMatchesRecord(
  currentRecord: SendRecord,
  message: PromptStageMessage | PromptAcceptedMessage,
): boolean {
  if (currentRecord.occurrenceId === undefined) {
    return "sessionId" in message && currentRecord.sessionId === message.sessionId;
  }
  return "occurrenceId" in message
    && currentRecord.nodeId === message.nodeId
    && currentRecord.occurrenceId === message.occurrenceId;
}

function acknowledgementMatchesRecord(
  currentRecord: SendRecord,
  message: InputAcceptedMessage | KeysAcceptedMessage,
): boolean {
  const expectedKind: SendKind = message.type === "input.accepted" ? "input" : "prompt";
  if (currentRecord.kind !== expectedKind) {
    return false;
  }
  return message.type === "keys.accepted"
    ? "occurrenceId" in message
      && currentRecord.nodeId === message.nodeId
      && currentRecord.occurrenceId === message.occurrenceId
    : currentRecord.sessionId === message.sessionId;
}

function acknowledgedRecord(
  currentRecord: SendRecord,
  message: InputAcceptedMessage | KeysAcceptedMessage,
  now: string,
): SendRecord {
  const keysDeliveryNote = message.type === "keys.accepted" ? message.deliveryNote : undefined;
  return {
    ...currentRecord,
    ...(message.type === "keys.accepted" ? { status: "delivered" as const } : { status: "seen" as const, seenAt: now }),
    ...(keysDeliveryNote === undefined ? {} : { deliveryNote: keysDeliveryNote }),
  };
}
