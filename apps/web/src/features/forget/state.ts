import type { AgentForgetResultMessage, ServerMessage } from "@cairn/contract";

export type ForgetResultKind = AgentForgetResultMessage["kind"];

/** The operator's words for each result kind. A totality test writes every row out by hand. */
export const FORGET_KIND_WORDS = {
  pane_closed: "pane closed",
  record_dropped: "record dropped",
  unknown_agent: "unknown agent",
  no_leg: "machine not connected",
  live_agent: "agent is running, use Kill",
  record_kept: "pane closed, record kept",
} as const satisfies Readonly<Record<ForgetResultKind, string>>;

// Shown on the page, not in a title attribute, because nobody hovers a disabled button.
const FORGET_UNAVAILABLE_REASON = "Forget is not on the wire yet (CAI-1872).";

export function machineOffersForget(
  machineFeed: Readonly<{ actionCapabilities?: readonly string[] }> | undefined,
): boolean {
  return machineFeed?.actionCapabilities?.includes("agent.forget") === true;
}

export interface ForgetTarget {
  readonly nodeId: string;
  readonly agentId: string;
  readonly occurrenceId: string;
  readonly paneId: string;
  readonly agentName?: string;
}

type ForgetStatus = "sending" | "settled" | "failed";

export interface ForgetRecord extends ForgetTarget {
  readonly requestId: string;
  readonly status: ForgetStatus;
  readonly kind?: ForgetResultKind;
  readonly errorMessage?: string;
}

/** A terminal id outlives a launch, so the stuck row reads only the record of its own launch. */
export function forgetRecordForOccurrence(
  record: ForgetRecord | undefined,
  occurrenceId: string | undefined,
): ForgetRecord | undefined {
  return record !== undefined && record.occurrenceId === occurrenceId ? record : undefined;
}

export interface RenderedForgetState {
  readonly canForget: boolean;
  readonly busy: boolean;
  readonly notice: string | null;
}

export function renderedForgetState(
  record: ForgetRecord | undefined,
  machineOffersForget: boolean,
): RenderedForgetState {
  if (!machineOffersForget) {
    return { canForget: false, busy: false, notice: FORGET_UNAVAILABLE_REASON };
  }
  if (record === undefined) {
    return { canForget: true, busy: false, notice: null };
  }
  switch (record.status) {
    case "sending":
      return { canForget: false, busy: true, notice: null };
    case "failed":
      return { canForget: true, busy: false, notice: `Forget failed: ${record.errorMessage ?? "no reply"}` };
    case "settled":
      return {
        // Only an unreachable machine can change its answer; every other kind is final.
        canForget: record.kind === "no_leg",
        busy: false,
        notice: record.kind === undefined ? null : FORGET_KIND_WORDS[record.kind],
      };
  }
}

export type ForgetStateListener = () => void;

export class ForgetStateStore {
  private readonly records = new Map<string, ForgetRecord>();
  private readonly listeners = new Set<ForgetStateListener>();

  public subscribe(listener: ForgetStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(agentId: string): ForgetRecord | undefined {
    return this.records.get(agentId);
  }

  public begin(request: ForgetTarget & { readonly requestId: string }): boolean {
    if (this.records.get(request.agentId)?.status === "sending") {
      return false;
    }
    this.records.set(request.agentId, { ...request, status: "sending" });
    this.publish();
    return true;
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "agent.forget.result" && message.type !== "error") {
      return false;
    }
    const record = this.findSending(message.requestId);
    if (record === undefined) {
      return false;
    }
    this.records.set(record.agentId, message.type === "agent.forget.result"
      ? { ...record, status: "settled", kind: message.kind }
      : { ...record, status: "failed", errorMessage: message.message });
    this.publish();
    return true;
  }

  public markSendFailed(agentId: string, reason: string): void {
    const record = this.records.get(agentId);
    if (record?.status !== "sending") {
      return;
    }
    this.records.set(agentId, { ...record, status: "failed", errorMessage: reason });
    this.publish();
  }

  public markConnectionLost(): void {
    let changed = false;
    for (const [agentId, record] of this.records) {
      if (record.status === "sending") {
        this.records.set(agentId, { ...record, status: "failed", errorMessage: "connection lost" });
        changed = true;
      }
    }
    if (changed) {
      this.publish();
    }
  }

  public reset(): void {
    this.records.clear();
    this.publish();
  }

  private findSending(requestId: string | undefined): ForgetRecord | undefined {
    for (const record of this.records.values()) {
      if (record.status === "sending" && record.requestId === requestId) {
        return record;
      }
    }
    return undefined;
  }

  private publish(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
