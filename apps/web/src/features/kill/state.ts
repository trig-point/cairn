import type {
  AgentKillAckMessage,
  AgentKillReportMessage,
  AgentKillStalledMessage,
  ErrorMessage,
  ServerMessage,
} from "@cairn/contract";

import type { KillState } from "../agent/index.ts";

export type { KillState } from "../agent/index.ts";

/**
 * The recorded facts: "stalled" says a bounded wait ended without a departure, and
 * only renderedKillState turns that into a did-not-take claim.
 */
type KillStatus = "confirming" | "ending" | "stalled" | "departed" | "failed";

export interface KillTarget {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly agentId: string;
  // A pane outlives its launches, so the request names the launch it means to close.
  readonly occurrenceId: string;
  readonly paneId: string;
}

/** What the row itself names; the machine and session come from the lease key. */
type KillTargetIdentity = Pick<KillTarget, "agentId" | "occurrenceId" | "paneId">;

/** A kill on the wire names the confirmation the operator pressed confirm on. */
export type KillSendRequest = KillTargetIdentity & { readonly confirmationId: string };

/**
 * What the sidecar read from the machine's process table about this kill. Only an accepted close
 * promises a report, so a record with none never shows a process panel.
 */
type KillReportState =
  | Readonly<{ kind: "pending"; dueAtMs: number }>
  | Readonly<{ kind: "arrived"; report: AgentKillReportMessage }>
  | Readonly<{ kind: "unavailable"; reason: "not-received-in-time" | "connection-lost" }>;

export interface KillRecord extends KillTarget {
  readonly requestId: string | null;
  readonly status: KillStatus;
  // Set while confirming: the id the opening surface holds, and whether its operator pressed confirm.
  readonly confirmationId?: string;
  readonly confirmed?: boolean;
  readonly startedAt: string;
  readonly daemonResult?: AgentKillAckMessage["daemonResult"];
  readonly waitedMs?: number;
  readonly stalledEvidence?: AgentKillStalledMessage["evidence"];
  readonly errorCode?: ErrorMessage["code"];
  readonly errorMessage?: string;
  readonly report?: KillReportState;
}

export type KillReportTimer = (callback: () => void, delayMs: number) => () => void;

export interface KillStateStoreOptions {
  readonly now?: () => string;
  /** The clock the report's due time is measured on; tests step it by hand. */
  readonly nowMs?: () => number;
  readonly schedule?: KillReportTimer;
  readonly onProtocolError?: (error: Error) => void;
}

const defaultSchedule: KillReportTimer = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(handle);
  };
};

export type KillStateListener = () => void;

/**
 * A stalled report is a conclusion about a live machine, so a feed that is not
 * reporting withdraws the claim and leaves the agent ending.
 */
export function renderedKillState(
  record: KillRecord | undefined,
  feedIsLive: boolean,
): KillState {
  if (record === undefined) {
    return "idle";
  }

  switch (record.status) {
    case "confirming":
      return "confirming";
    case "ending":
      return "ending";
    case "stalled":
      return feedIsLive ? "did-not-take" : "ending";
    case "departed":
      return "departed";
    case "failed":
      return "idle";
  }
}

/** Whether this confirmation is still the one on the record, open or confirmed. */
export function holdsConfirmation(record: KillRecord | undefined, confirmationId: string): boolean {
  return record?.status === "confirming" && record.confirmationId === confirmationId;
}

export class KillStateStore {
  private readonly records = new Map<string, KillRecord>();
  private readonly requestIndex = new Map<string, string>();
  private readonly listeners = new Set<KillStateListener>();
  private readonly reportTimers = new Map<string, () => void>();
  private readonly now: () => string;
  private readonly nowMs: () => number;
  private readonly schedule: KillReportTimer;
  private readonly onProtocolError: (error: Error) => void;
  private confirmationCount = 0;

  public constructor(options: KillStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.nowMs = options.nowMs ?? Date.now;
    this.schedule = options.schedule ?? defaultSchedule;
    this.onProtocolError = options.onProtocolError ?? (() => undefined);
  }

  public subscribe(listener: KillStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(occurrenceId: string): KillRecord | undefined {
    return this.records.get(occurrenceId);
  }

  /**
   * Opens a confirmation and returns its id, or null while another one or a kill is in flight.
   * When a kill does not take, the operator is most likely to retry, so a stalled record accepts
   * a fresh confirmation and hands the dialog what it waited for.
   */
  public beginConfirm(target: KillTarget): string | null {
    const currentRecord = this.records.get(target.occurrenceId);
    if (currentRecord !== undefined
      && currentRecord.status !== "failed"
      && currentRecord.status !== "stalled") {
      return null;
    }

    this.confirmationCount += 1;
    const confirmationId = `confirmation-${String(this.confirmationCount)}`;
    this.cancelReportTimer(target.occurrenceId);
    this.records.set(target.occurrenceId, {
      ...target,
      ...(currentRecord?.waitedMs === undefined ? {} : { waitedMs: currentRecord.waitedMs }),
      ...(currentRecord?.stalledEvidence === undefined
        ? {}
        : { stalledEvidence: currentRecord.stalledEvidence }),
      requestId: null,
      status: "confirming",
      confirmationId,
      confirmed: false,
      startedAt: this.now(),
    });
    this.publish();
    return confirmationId;
  }

  /** Records the operator's confirm press; only a confirmed confirmation may become a kill. */
  public confirm(occurrenceId: string, confirmationId: string): boolean {
    const currentRecord = this.records.get(occurrenceId);
    if (currentRecord === undefined
      || !holdsConfirmation(currentRecord, confirmationId)
      || currentRecord.confirmed === true) {
      return false;
    }
    this.records.set(occurrenceId, { ...currentRecord, confirmed: true });
    this.publish();
    return true;
  }

  /** Ends a confirmation that will never be sent, so the row reports why instead of staying busy. */
  public failConfirmation(
    occurrenceId: string,
    confirmationId: string,
    errorCode: ErrorMessage["code"],
    errorMessage: string,
  ): boolean {
    const currentRecord = this.records.get(occurrenceId);
    if (currentRecord === undefined || !holdsConfirmation(currentRecord, confirmationId)) {
      return false;
    }
    this.records.set(occurrenceId, { ...currentRecord, status: "failed", errorCode, errorMessage });
    this.publish();
    return true;
  }

  public cancel(occurrenceId: string, confirmationId: string): boolean {
    if (!holdsConfirmation(this.records.get(occurrenceId), confirmationId)) {
      return false;
    }
    this.cancelReportTimer(occurrenceId);
    this.records.delete(occurrenceId);
    this.publish();
    return true;
  }

  public beginKill(request: KillTarget & { readonly requestId: string; readonly confirmationId: string }): boolean {
    const currentRecord = this.records.get(request.occurrenceId);
    if (!holdsConfirmation(currentRecord, request.confirmationId) || currentRecord?.confirmed !== true) {
      return false;
    }
    if (this.requestIndex.has(request.requestId)) {
      this.onProtocolError(new Error(`Kill request ${request.requestId} was already recorded`));
      return false;
    }

    this.requestIndex.set(request.requestId, request.occurrenceId);
    this.records.set(request.occurrenceId, {
      ...request,
      status: "ending",
      startedAt: this.now(),
    });
    this.publish();
    return true;
  }

  /**
   * Returns whether the dispatch may stop here. agent.gone is applied and still
   * returns false, because the board consumes the same departure.
   */
  public receive(message: ServerMessage): boolean {
    if (message.type === "agent.gone") {
      this.settleDeparture(message.occurrenceId);
      return false;
    }

    if (message.type !== "agent.kill.ack"
      && message.type !== "agent.kill.stalled"
      && message.type !== "agent.kill.report"
      && message.type !== "error") {
      return false;
    }
    if (message.requestId === undefined) {
      return false;
    }
    const occurrenceId = this.requestIndex.get(message.requestId);
    if (occurrenceId === undefined) {
      return false;
    }
    const currentRecord = this.records.get(occurrenceId);
    // A reply settles only the request still on the record: a refused kill that was
    // confirmed again must not be moved by a frame belonging to the abandoned one.
    if (currentRecord === undefined || currentRecord.requestId !== message.requestId) {
      return false;
    }

    if (message.type === "agent.kill.ack") {
      const report: KillReportState | undefined = message.reportDueMs === undefined
        ? currentRecord.report
        : { kind: "pending", dueAtMs: this.nowMs() + message.reportDueMs };
      this.records.set(occurrenceId, {
        ...currentRecord,
        daemonResult: message.daemonResult,
        ...(report === undefined ? {} : { report }),
      });
      if (report?.kind === "pending") {
        this.armReportTimer(occurrenceId, report.dueAtMs);
      }
      this.publish();
      return true;
    }

    // Before the departed check: a report routinely arrives after the agent has gone.
    if (message.type === "agent.kill.report") {
      this.receiveReport(occurrenceId, currentRecord, message);
      return true;
    }

    if (currentRecord.status === "departed") {
      return true;
    }

    if (message.type === "agent.kill.stalled") {
      this.records.set(occurrenceId, {
        ...currentRecord,
        status: "stalled",
        waitedMs: message.waitedMs,
        stalledEvidence: message.evidence,
      });
      this.publish();
      return true;
    }

    this.records.set(occurrenceId, {
      ...currentRecord,
      status: "failed",
      errorCode: message.code,
      errorMessage: message.message,
    });
    this.publish();
    return true;
  }

  public markSendFailed(occurrenceId: string, reason: string): boolean {
    const currentRecord = this.records.get(occurrenceId);
    if (currentRecord === undefined || currentRecord.status !== "ending") {
      return false;
    }
    this.records.set(occurrenceId, {
      ...currentRecord,
      status: "failed",
      errorMessage: reason,
    });
    this.publish();
    return true;
  }

  public markConnectionLost(
    reason = "connection lost while the kill was in flight",
  ): void {
    let changed = false;
    for (const [occurrenceId, record] of this.records) {
      // The report was bound to the connection that asked, so it can no longer arrive.
      const report: KillReportState | undefined = record.report?.kind === "pending"
        ? { kind: "unavailable", reason: "connection-lost" }
        : record.report;
      this.cancelReportTimer(occurrenceId);
      if (record.status !== "ending" && record.status !== "stalled") {
        if (report !== record.report) {
          this.records.set(occurrenceId, { ...record, ...(report === undefined ? {} : { report }) });
          changed = true;
        }
        continue;
      }
      this.records.set(occurrenceId, {
        ...record,
        status: "failed",
        errorMessage: reason,
        ...(report === undefined ? {} : { report }),
      });
      changed = true;
    }
    if (changed) {
      this.publish();
    }
  }

  /** A timer in a hidden tab can fire late or not at all, so a page coming back looks again. */
  public resume(): void {
    for (const [occurrenceId, record] of [...this.records]) {
      if (record.report?.kind === "pending") {
        this.checkReportDue(occurrenceId);
      }
    }
  }

  public reset(): void {
    this.cancelAllReportTimers();
    this.records.clear();
    this.requestIndex.clear();
    this.publish();
  }

  public dispose(): void {
    this.cancelAllReportTimers();
  }

  /**
   * A report for this request and occurrence replaces a pending or unavailable one, or an
   * arrived one with a lower revision; anything else is not this record's.
   */
  private receiveReport(occurrenceId: string, record: KillRecord, message: AgentKillReportMessage): void {
    if (message.occurrenceId !== record.occurrenceId) {
      return;
    }
    const current = record.report;
    if (current?.kind === "arrived" && current.report.revision >= message.revision) {
      return;
    }
    this.cancelReportTimer(occurrenceId);
    this.records.set(occurrenceId, { ...record, report: { kind: "arrived", report: message } });
    this.publish();
  }

  private armReportTimer(occurrenceId: string, dueAtMs: number): void {
    this.cancelReportTimer(occurrenceId);
    const cancel = this.schedule(() => {
      this.reportTimers.delete(occurrenceId);
      this.checkReportDue(occurrenceId);
    }, Math.max(0, dueAtMs - this.nowMs()));
    this.reportTimers.set(occurrenceId, cancel);
  }

  private checkReportDue(occurrenceId: string): void {
    const record = this.records.get(occurrenceId);
    if (record?.report?.kind !== "pending") {
      this.cancelReportTimer(occurrenceId);
      return;
    }
    if (this.nowMs() < record.report.dueAtMs) {
      this.armReportTimer(occurrenceId, record.report.dueAtMs);
      return;
    }
    this.cancelReportTimer(occurrenceId);
    this.records.set(occurrenceId, { ...record, report: { kind: "unavailable", reason: "not-received-in-time" } });
    this.publish();
  }

  private cancelReportTimer(occurrenceId: string): void {
    this.reportTimers.get(occurrenceId)?.();
    this.reportTimers.delete(occurrenceId);
  }

  private cancelAllReportTimers(): void {
    for (const cancel of this.reportTimers.values()) {
      cancel();
    }
    this.reportTimers.clear();
  }

  private settleDeparture(occurrenceId: string): void {
    const currentRecord = this.records.get(occurrenceId);
    if (currentRecord === undefined || currentRecord.status === "departed") {
      return;
    }
    this.records.set(occurrenceId, { ...currentRecord, status: "departed" });
    this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
