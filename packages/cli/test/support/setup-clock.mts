import type { ToolClock } from "../../src/herdr-signing/mac-tools.ts";

export class SteppedClock implements ToolClock {
  callbacks = new Map<object, { at: number; callback: () => void }>();
  private now = 0;
  set(callback: () => void, milliseconds: number) { const handle = {}; this.callbacks.set(handle, { at: this.now + milliseconds, callback }); return handle; }
  clear(handle: unknown) { this.callbacks.delete(handle as object); }
  advance(milliseconds: number) {
    const target = this.now + milliseconds;
    for (;;) {
      const next = [...this.callbacks].sort((first, second) => first[1].at - second[1].at)[0];
      if (next === undefined || next[1].at > target) break;
      this.now = next[1].at; this.callbacks.delete(next[0]); next[1].callback();
    }
    this.now = target;
  }
  step() { const next = Math.min(...[...this.callbacks.values()].map((entry) => entry.at)); if (Number.isFinite(next)) this.advance(next - this.now); }
}
