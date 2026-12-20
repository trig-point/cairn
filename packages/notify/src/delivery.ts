import type { NotificationSettings } from "@cairn/contract/config";
import type { NotificationPublish } from "./event.ts";
import type { LogNotification } from "./log.ts";
import { NOTIFICATION_LIMITS as limits } from "./limits.ts";
import type { NotificationStore, PendingDelivery } from "./store.ts";

type PublishResult = Readonly<{ accepted: true; status: number; messageId?: string }>
  | Readonly<{ accepted: false; status: number | "timeout" | "network" }>;
export type Publisher = (job: PendingDelivery, signal: AbortSignal) => Promise<PublishResult>;

export function ntfyPublisher(config: NotificationSettings): Publisher {
  return (job, signal) => publishNtfy(config.ntfy, job.payload, signal);
}

export async function publishNtfy(config: NotificationSettings["ntfy"], payload: NotificationPublish, signal: AbortSignal): Promise<PublishResult> {
  try {
    const response = await fetch(config.serverUrl, {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${config.token.reveal()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ topic: config.topic, ...payload }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { accepted: false, status: response.status };
    }
    const messageId = await readNtfyId(response);
    return { accepted: true, status: response.status, ...(messageId === undefined ? {} : { messageId }) };
  } catch { return { accepted: false, status: signal.aborted ? "timeout" : "network" }; }
}

export type DeliveryClock = Readonly<{
  now: () => number;
  schedule: (callback: () => void, milliseconds: number) => () => void;
}>;
const realDeliveryClock: DeliveryClock = {
  now: Date.now,
  schedule(callback, milliseconds) { const timer = setTimeout(callback, milliseconds); return () => clearTimeout(timer); },
};

export class DeliveryQueue {
  readonly #store: NotificationStore;
  readonly #publisher: Publisher;
  readonly #log: LogNotification;
  readonly #clock: DeliveryClock;
  readonly #onFailure: () => void;
  readonly #active = new Map<string, Readonly<{ abort: AbortController; done: Promise<void> }>>();
  #cancelWake: (() => void) | undefined;
  #closed = false;

  public constructor(store: NotificationStore, publisher: Publisher, log: LogNotification, clock = realDeliveryClock, onFailure = () => undefined) {
    this.#store = store; this.#publisher = publisher; this.#log = log; this.#clock = clock;
    this.#onFailure = onFailure;
  }

  public wake(): void {
    if (this.#closed) return;
    try { this.advance(); } catch { this.fail(); }
  }

  private advance(): void {
    this.#cancelWake?.();
    if (this.#active.size < limits.concurrency) {
      for (const job of this.#store.due(this.#clock.now(), new Set(this.#active.keys()))) {
        if (job.attempt > limits.attempts) {
          this.#store.remove(job.key);
          this.#log({ source: job.source, decision: "attempts-exhausted", attempt: job.attempt - 1, status: "failed" });
          continue;
        }
        const abort = new AbortController();
        const done = Promise.resolve().then(() => this.deliver(job, abort)).catch(() => this.fail()).finally(() => {
          this.#active.delete(job.key);
          this.wake();
        });
        this.#active.set(job.key, { abort, done });
      }
    }
    this.#cancelWake = this.#clock.schedule(() => this.wake(), 250);
  }

  private fail(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelWake?.();
    for (const job of this.#active.values()) job.abort.abort();
    this.#log({ decision: "state-unavailable", attempt: 0, status: "failed" });
    this.#onFailure();
  }

  public async close(): Promise<void> {
    this.#closed = true;
    this.#cancelWake?.();
    for (const job of this.#active.values()) job.abort.abort();
    await Promise.all(Array.from(this.#active.values(), (job) => job.done));
  }

  private async deliver(job: PendingDelivery, abort: AbortController): Promise<void> {
    if (this.#closed) return;
    const cancelDeadline = this.#clock.schedule(() => abort.abort(), limits.deliveryMilliseconds);
    let result: PublishResult;
    try {
      let publishing: Promise<PublishResult>;
      try { publishing = this.#publisher(job, abort.signal); }
      catch { publishing = Promise.resolve({ accepted: false, status: abort.signal.aborted ? "timeout" : "network" }); }
      try { this.#store.startedAttempt(job.key, job.attempt); }
      catch (error) {
        void publishing.catch(() => undefined);
        abort.abort();
        throw error;
      }
      try { result = await publishing; }
      catch { result = { accepted: false, status: abort.signal.aborted ? "timeout" : "network" }; }
    }
    finally { cancelDeadline(); }
    if (result.accepted) {
      this.#store.ntfyAccepted(job.key, result.status, result.messageId, this.#clock.now());
      this.#log({ source: job.source, decision: "ntfy-accepted", attempt: job.attempt, status: result.status });
    } else if (!this.#closed) {
      if (job.attempt >= limits.attempts) this.#store.remove(job.key);
      else this.#store.retry(job.key, this.#clock.now() + Math.min(limits.retryCapMilliseconds, limits.retryBaseMilliseconds * 2 ** (job.attempt - 1)));
      this.#log({ source: job.source, decision: job.attempt >= limits.attempts ? "attempts-exhausted" : "retry", attempt: job.attempt, status: result.status });
    }
  }
}

async function readNtfyId(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes <= 8192) {
      const chunk = await reader.read();
      if (chunk.done) {
        const raw: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const id = typeof raw === "object" && raw !== null && "id" in raw ? raw.id : undefined;
        return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(id) ? id : undefined;
      }
      bytes += chunk.value.byteLength;
      if (bytes <= 8192) chunks.push(chunk.value);
    }
  } catch { return undefined; }
  finally { await reader.cancel().catch(() => undefined); }
  return undefined;
}
