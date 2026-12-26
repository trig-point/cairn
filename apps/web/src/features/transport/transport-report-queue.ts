import type { ServerMessage, TransportDropMessage } from "@cairn/contract";
import { createPromptRequestId } from "./hello.ts";

const REPORT_PREFIX = "transport-drop-";
const ACK_WAIT_MS = 35_000;
const REPORT_MAX_AGE_MS = 120_000;
const MAX_SENDS = 3;
const MAX_REPORTS = 16;

export interface ReportClock {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (timer: number) => void;
}

type Entry = {
  payload: string;
  expires: number;
  retryAt: number;
  sends: number;
  timer?: number | undefined;
};

export function protectReporting<Result>(action: () => Result): Result | undefined {
  try {
    return action();
  } catch (error) {
    console.error("Connection reporting failed.", error);
    return undefined;
  }
}

export function isTransportReportReply(frame: unknown): boolean {
  return typeof frame === "object" && frame !== null && "requestId" in frame
    && typeof frame.requestId === "string" && frame.requestId.startsWith(REPORT_PREFIX);
}

export function createTransportReportId(): string {
  return REPORT_PREFIX + createPromptRequestId();
}

export function createTransportReportQueue(clock: ReportClock, warn: () => void) {
  const pending = new Map<string, Entry>();
  let carrier: ((payload: string) => void) | undefined;
  let awaiting: Entry | undefined;

  const remove = (requestId: string, entry: Entry): void => {
    pending.delete(requestId);
    if (entry.timer !== undefined) clock.clearTimeout(entry.timer);
    if (awaiting === entry) awaiting = undefined;
  };

  const pump = (): void => {
    const now = clock.now();
    if (awaiting !== undefined && now >= Math.min(awaiting.retryAt, awaiting.expires)) awaiting = undefined;
    for (const [requestId, entry] of pending) {
      const waiting = now < entry.retryAt;
      if (now >= entry.expires || (!waiting && entry.sends === MAX_SENDS)) {
        remove(requestId, entry);
        warn();
        continue;
      }
      const send = !waiting && awaiting === undefined ? carrier : undefined;
      if (send !== undefined) {
        awaiting = entry;
        entry.sends += 1;
        entry.retryAt = now + ACK_WAIT_MS;
      }
      if (entry.timer !== undefined) clock.clearTimeout(entry.timer);
      const wake = waiting || send !== undefined ? Math.min(entry.retryAt, entry.expires) : entry.expires;
      entry.timer = clock.setTimeout(() => protectReporting(pump), wake - now);
      if (send !== undefined) protectReporting(() => send(entry.payload));
    }
  };

  return {
    enqueue(report: TransportDropMessage, completedAt: number): void {
      if (pending.size >= MAX_REPORTS) {
        warn();
        return;
      }
      pending.set(report.requestId, {
        payload: JSON.stringify(report), expires: completedAt + REPORT_MAX_AGE_MS, retryAt: -Infinity, sends: 0,
      });
      pump();
    },
    setCarrier(send?: (payload: string) => void): void {
      carrier = send;
      if (send !== undefined) pump();
    },
    receive(message: ServerMessage): void {
      if ((message.type !== "transport.drop.ack" && message.type !== "error") || message.requestId === undefined) return;
      const entry = pending.get(message.requestId);
      if (entry === undefined || entry.sends === 0) return;
      if (message.type === "error" && message.code === "operation-capacity-exhausted") {
        if (awaiting === entry) awaiting = undefined;
      } else {
        remove(message.requestId, entry);
        if (message.type === "error") warn();
      }
      pump();
    },
    clear(): void {
      carrier = undefined;
      for (const [requestId, entry] of pending) remove(requestId, entry);
    },
  };
}
