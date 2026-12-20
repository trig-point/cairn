import type { UplinkTimer } from "../../src/uplink/socket.ts";

type ScheduledCallback = Readonly<{
  callback: () => void;
  delayMilliseconds: number;
}>;

/**
 * A timer the test fires by hand, so a deadline test observes a schedule rather than a runner.
 *
 * Shared by the keepalive and the close backstop, which are the two places a real `setTimeout`
 * would make an assertion depend on how loaded the machine is.
 */
export class ManualTimer implements UplinkTimer {
  private nextTimerId = 0;
  private readonly callbacks = new Map<number, ScheduledCallback>();

  public setTimeout(callback: () => void, delayMilliseconds: number): number {
    this.nextTimerId += 1;
    this.callbacks.set(this.nextTimerId, { callback, delayMilliseconds });
    return this.nextTimerId;
  }

  public clearTimeout(timer: unknown): void {
    this.callbacks.delete(Number(timer));
  }

  public runNext(): void {
    const nextEntry = this.callbacks.entries().next().value;
    if (nextEntry === undefined) {
      throw new Error("the manual timer has no scheduled callback");
    }
    const [timerId, scheduledCallback] = nextEntry;
    this.callbacks.delete(timerId);
    scheduledCallback.callback();
  }

  public runDelay(delayMilliseconds: number): void {
    const matchingEntry = [...this.callbacks.entries()].find(
      ([, scheduledCallback]) => scheduledCallback.delayMilliseconds === delayMilliseconds,
    );
    if (matchingEntry === undefined) {
      throw new Error(`the manual timer has no ${String(delayMilliseconds)} ms callback`);
    }
    const [timerId, scheduledCallback] = matchingEntry;
    this.callbacks.delete(timerId);
    scheduledCallback.callback();
  }

  public countDelay(delayMilliseconds: number): number {
    return [...this.callbacks.values()].filter(
      (scheduledCallback) => scheduledCallback.delayMilliseconds === delayMilliseconds,
    ).length;
  }
}
