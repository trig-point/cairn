type SourceTimerHandle = ReturnType<typeof setTimeout>;

type SourceScheduledTimer = Readonly<{
  callback: () => void;
  dueAt: number;
  intervalMs?: number;
}>;

export class ManualSourceTimer {
  private readonly timers = new Map<SourceTimerHandle, SourceScheduledTimer>();
  private nextHandleId = 0;
  private currentTime = 0;

  public readonly setTimeout = (callback: () => void, delayMs: number): ReturnType<typeof setTimeout> => {
    const timerHandle = this.createHandle();
    this.timers.set(timerHandle, { callback, dueAt: this.currentTime + delayMs });
    return timerHandle;
  };

  public readonly clearTimeout = (timerHandle: ReturnType<typeof setTimeout>): void => {
    this.timers.delete(timerHandle);
  };

  public readonly setInterval = (callback: () => void, delayMs: number): ReturnType<typeof setInterval> => {
    const timerHandle = this.createHandle();
    this.timers.set(timerHandle, { callback, dueAt: this.currentTime + delayMs, intervalMs: delayMs });
    return timerHandle;
  };

  public readonly clearInterval = (timerHandle: ReturnType<typeof setInterval>): void => {
    this.timers.delete(timerHandle);
  };

  public advance(milliseconds: number): void {
    const targetTime = this.currentTime + milliseconds;
    let dueTimer = this.findDueTimer(targetTime);
    while (dueTimer !== undefined) {
      this.currentTime = dueTimer.timer.dueAt;
      if (dueTimer.timer.intervalMs === undefined) {
        this.timers.delete(dueTimer.timerHandle);
      } else {
        this.timers.set(dueTimer.timerHandle, {
          ...dueTimer.timer,
          dueAt: dueTimer.timer.dueAt + dueTimer.timer.intervalMs,
        });
      }
      dueTimer.timer.callback();
      dueTimer = this.findDueTimer(targetTime);
    }
    this.currentTime = targetTime;
  }

  public timeoutDelays(): readonly number[] {
    return [...this.timers.values()]
      .filter((scheduledTimer) => scheduledTimer.intervalMs === undefined)
      .map((scheduledTimer) => scheduledTimer.dueAt - this.currentTime);
  }

  private createHandle(): SourceTimerHandle {
    this.nextHandleId += 1;
    return { id: this.nextHandleId } as unknown as SourceTimerHandle;
  }

  private findDueTimer(targetTime: number): Readonly<{
    timerHandle: SourceTimerHandle;
    timer: SourceScheduledTimer;
  }> | undefined {
    for (const [timerHandle, timer] of this.timers) {
      if (timer.dueAt <= targetTime) {
        return { timerHandle, timer };
      }
    }
    return undefined;
  }
}
