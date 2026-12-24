import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

import type { Clock } from "../../../src/yo-adapter/request-policy.ts";

export const HANG_CEILING_MS = 20_000;

export class SteppedClock implements Clock {
  readonly cancelled = new EventTarget();
  private readonly timers = new Map<number, { due: number; run: () => void }>();
  private timestamp = 0;
  now = () => this.timestamp;
  private nextId = 0;
  private waiting: { total: number; resolve: () => void }[] = [];

  get armed(): number {
    return this.nextId;
  }

  /** Resolves once this many timers have been armed in total, so a test steps time only after the server sets its deadline. */
  registered(total: number): Promise<void> {
    return this.nextId >= total ? Promise.resolve() : new Promise((resolve) => this.waiting.push({ total, resolve }));
  }

  after(milliseconds: number, run: () => void): () => void {
    const id = this.nextId++;
    this.waiting.filter((entry) => entry.total <= this.nextId).forEach((entry) => entry.resolve());
    this.timers.set(id, { due: this.timestamp + milliseconds, run });
    return () => { if (this.timers.delete(id)) this.cancelled.dispatchEvent(new Event(String(milliseconds))); };
  }

  step(milliseconds: number): void {
    this.timestamp += milliseconds;
    for (const [id, timer] of [...this.timers]) {
      if (timer.due <= this.timestamp) {
        this.timers.delete(id);
        timer.run();
      }
    }
  }
}

export async function listen(context: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  context.after(() => { server.close(); server.closeAllConnections(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}
