import { reviewHistoryReplyLimit } from "./review-history.ts";

const prefix = "connector.review-history.part:";
const failurePrefix = "connector.review-history.failure:";
const cancelPrefix = "connector.review-history.cancel:";
const failurePayload = /^([01]):([a-f0-9-]{36})$/u;
const maxControlBytes = 2_048;
const maxPartCharacters = 8192;
const maxEncodedPartBytes = 50 * 1024;
const transferLifetimeMs = 5_000;
const maxBufferedBytes = 10 * 1024 * 1024;
const bufferPollMilliseconds = 10;
export const REVIEW_HISTORY_ATTEMPT_MS = 30_000;
export const MAX_REVIEW_HISTORY_IN_FLIGHT = 8;
const encoder = new TextEncoder();

export function isReviewHistoryPart(text: string): boolean {
  return text.startsWith(prefix);
}

export function isReviewHistoryControl(text: string): boolean {
  return text.startsWith(failurePrefix) || text.startsWith(cancelPrefix);
}

type ReviewHistoryControl =
  | { kind: "failure"; requestId: string; dispatched: boolean }
  | { kind: "cancel"; requestId: string };

export function parseReviewHistoryControl(text: string): ReviewHistoryControl | undefined {
  if (text.startsWith(cancelPrefix)) {
    const requestId = text.slice(cancelPrefix.length, cancelPrefix.length + 17);
    return requestId.length + cancelPrefix.length === text.length && /^[1-9][0-9]{0,15}$/u.test(requestId)
      ? { kind: "cancel", requestId } : undefined;
  }
  if (!text.startsWith(failurePrefix) || text.length !== failurePrefix.length + 38) return undefined;
  const match = failurePayload.exec(text.slice(failurePrefix.length));
  return match === null ? undefined : { kind: "failure", requestId: match[2]!, dispatched: match[1] === "1" };
}

export function sendReviewHistoryText(text: string, send: (part: string) => boolean): boolean {
  if (!fits(text, false)) return false;
  for (const { part } of reviewHistoryParts(text)) if (!send(part)) return false;
  return true;
}

function fits(text: string, largeReply: boolean, overhead = 0): boolean {
  const limit = reviewHistoryReplyLimit(largeReply) + overhead;
  return text.length > 0 && text.length <= limit && encoder.encode(text).byteLength <= limit;
}

function* reviewHistoryParts(text: string, replyId?: string): Generator<{part: string; final: boolean}> {
  const transferId = crypto.randomUUID();
  let sequence = 0;
  for (let start = 0; start < text.length; sequence++) {
    let end = Math.min(start + maxPartCharacters, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    const final = end === text.length;
    const fields = [transferId, sequence, final, text.slice(start, end)];
    if (replyId !== undefined) fields.push(replyId);
    yield { part: prefix + JSON.stringify(fields), final };
    start = end;
  }
}

type ReviewHistoryLink = {
  current: () => boolean;
  bufferedBytes: () => number;
  send: (part: string) => Promise<boolean>;
};

type SendOptions = { replyId?: string | undefined; overhead?: number; active?: () => boolean; onFinal?: () => void };
type QueuedSend = { text: string; deadline: number; options: SendOptions; resolve: (written: boolean) => void };

export class ReviewHistorySender {
  private queue: QueuedSend[] = [];
  private writing = false;
  private controlBytes = 0;
  private readonly link: ReviewHistoryLink;

  constructor(link: ReviewHistoryLink) { this.link = link; }

  discardInactive(): void {
    const now = performance.now();
    this.queue = this.queue.filter((entry) => {
      if (entry.deadline > now && entry.options.active?.() !== false) return true;
      entry.resolve(false);
      return false;
    });
  }

  send(text: string, deadline: number, options: SendOptions = {}): Promise<boolean> {
    this.discardInactive();
    if (!fits(text, options.replyId !== undefined, options.overhead) ||
        this.queue.length + Number(this.writing) >= MAX_REVIEW_HISTORY_IN_FLIGHT + 2) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.queue.push({ text, deadline, options, resolve });
      if (!this.writing) void this.drain();
    });
  }

  sendFailure(requestId: string, dispatched: boolean): Promise<boolean> {
    return this.sendControl(failurePrefix + Number(dispatched) + ":" + requestId);
  }

  sendCancel(requestId: string, signal?: AbortSignal): Promise<boolean> {
    return this.sendControl(cancelPrefix + requestId, signal);
  }

  private async sendControl(text: string, signal = AbortSignal.timeout(REVIEW_HISTORY_ATTEMPT_MS)): Promise<boolean> {
    // Bound control writes independently so a stalled reply cannot suppress a refusal.
    const bytes = encoder.encode(text).byteLength;
    if (signal.aborted || !this.link.current() || this.controlBytes + bytes > maxControlBytes ||
        this.link.bufferedBytes() + bytes > maxBufferedBytes + maxControlBytes) return false;
    this.controlBytes += bytes;
    try {
      return await this.write(text, signal);
    } finally {
      this.controlBytes -= bytes;
    }
  }

  private async drain(): Promise<void> {
    this.writing = true;
    for (let entry = this.queue.shift(); entry !== undefined; entry = this.queue.shift()) {
      entry.resolve(await this.sendParts(entry.text, entry.deadline, entry.options).catch(() => false));
    }
    this.writing = false;
  }

  private async sendParts(text: string, deadline: number, { replyId, active, onFinal }: SendOptions): Promise<boolean> {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) return false;
    const signal = AbortSignal.timeout(remaining);
    const canSend = () => !signal.aborted && performance.now() < deadline && this.link.current() && active?.() !== false;
    for (const { part, final } of reviewHistoryParts(text, replyId)) {
      const bytes = encoder.encode(part).byteLength;
      if (bytes > maxEncodedPartBytes) return false;
      while (canSend() && this.link.bufferedBytes() + bytes > maxBufferedBytes) {
        await new Promise<void>((resolve) => setTimeout(resolve, bufferPollMilliseconds));
      }
      if (!canSend()) return false;
      if (final) onFinal?.();
      if (!await this.write(part, signal)) return false;
    }
    return true;
  }

  private write(text: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (written: boolean) => { signal.removeEventListener("abort", abort); resolve(written); };
      const abort = () => finish(false);
      signal.addEventListener("abort", abort, { once: true });
      try {
        void this.link.send(text).then(finish, abort);
      } catch {
        abort();
      }
    });
  }
}

type Transfer = {
  id: string;
  replyId: string | undefined;
  parts: string[];
  bytes: number;
  expiresAt: number;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
};

export class ReviewHistoryTransfer {
  private pending: Transfer | undefined;

  private readonly now: () => number;
  private readonly extendOnProgress: boolean;

  constructor(now = () => performance.now(), extendOnProgress = false) {
    this.now = now;
    this.extendOnProgress = extendOnProgress;
  }

  receive(text: string): string | undefined {
    return this.receiveFrame(text)?.text;
  }

  receiveFrame(text: string, acceptsReply?: (id: string) => boolean, serveOverhead = 0): { text: string; replyId: string | undefined } | undefined {
    const part = this.parse(text);
    if (part === undefined) return this.clear();
    const [id, sequence, final, body, replyId] = part;
    if (replyId !== undefined && acceptsReply?.(replyId) !== true) return this.discardReply(replyId);
    if (sequence === 0 && this.pending?.id !== id) this.clear();
    if (sequence !== (this.pending?.parts.length ?? 0) ||
        (this.pending !== undefined && (this.pending.id !== id || this.pending.replyId !== replyId ||
          this.now() >= this.pending.expiresAt))) return this.clear();

    const bytes = (this.pending?.bytes ?? 0) + encoder.encode(body).byteLength;
    const limit = reviewHistoryReplyLimit(replyId !== undefined) + (replyId === undefined ? serveOverhead : 0);
    if (bytes > limit || sequence >= limit / maxPartCharacters + 1) return this.clear();
    if (final) {
      const completed = (this.pending?.parts.join("") ?? "") + body;
      this.clear();
      return { text: completed, replyId };
    }
    this.pending ??= {
      id,
      replyId,
      parts: [],
      bytes: 0,
      expiresAt: this.now() + transferLifetimeMs,
      deadline: this.now() + REVIEW_HISTORY_ATTEMPT_MS,
      timer: setTimeout(() => this.clear(), transferLifetimeMs),
    };
    this.pending.timer.unref?.();
    if (replyId !== undefined || this.extendOnProgress) {
      const now = this.now();
      const delay = Math.min(transferLifetimeMs, this.pending.deadline - now);
      this.pending.expiresAt = now + delay;
      if (delay === transferLifetimeMs) {
        this.pending.timer.refresh?.();
      } else {
        clearTimeout(this.pending.timer);
        this.pending.timer = setTimeout(() => this.clear(), delay);
        this.pending.timer.unref?.();
      }
    }
    this.pending.parts.push(body);
    this.pending.bytes = bytes;
    return undefined;
  }

  clear(): undefined {
    if (this.pending !== undefined) clearTimeout(this.pending.timer);
    this.pending = undefined;
    return undefined;
  }

  discardReply(id: string): undefined {
    if (this.pending?.replyId === id) this.clear();
    return undefined;
  }

  private parse(text: string): [string, number, boolean, string, string?] | undefined {
    if (!isReviewHistoryPart(text) || text.length > maxEncodedPartBytes ||
        encoder.encode(text).byteLength > maxEncodedPartBytes) return undefined;
    let part: unknown;
    try {
      part = JSON.parse(text.slice(prefix.length));
    } catch {
      return undefined;
    }
    if (!Array.isArray(part) || (part.length !== 4 && part.length !== 5)) return undefined;
    const [id, sequence, final, body, replyId] = part as unknown[];
    if (typeof id !== "string" || id.length !== 36 || typeof sequence !== "number" || !Number.isInteger(sequence) || sequence < 0 ||
        typeof final !== "boolean" || typeof body !== "string" || body.length === 0 ||
        body.length > maxPartCharacters || /[\uD800-\uDFFF]/u.test(body)) return undefined;
    if (part.length === 4) return [id, sequence, final, body];
    return typeof replyId === "string" && replyId.length > 0 && replyId.length <= 128
      ? [id, sequence, final, body, replyId] : undefined;
  }
}
