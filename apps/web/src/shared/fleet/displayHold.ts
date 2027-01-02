import { useCallback, useRef, useSyncExternalStore } from "react";
import type { DisplayGrace, FleetTransport } from "./model.ts";
import { useOptionalFleetSource } from "./source.ts";

export class DisplayHold<Value> {
  private last: Value | undefined;
  private drop: number | undefined;

  clear(): void {
    this.last = undefined;
    this.drop = undefined;
  }

  record(value: Value): void {
    this.last = value;
    this.drop = undefined;
  }

  update(transport: FleetTransport): void {
    const grace: DisplayGrace | undefined = transport.displayGrace;
    if (transport.state !== "live" && this.drop === undefined) this.drop = grace?.drop;
    if ((transport.state !== "live" && grace === undefined)
      || (this.drop !== undefined && grace?.active.includes(this.drop) !== true)) {
      this.clear();
    }
  }

  read(value: Value | undefined, transport: FleetTransport): Readonly<{ value: Value | undefined; held: boolean }> {
    return this.last !== undefined && this.drop !== undefined && transport.displayGrace?.active.includes(this.drop) === true
      ? { value: this.last, held: true }
      : { value, held: false };
  }
}

export function useDisplayHold<Value>(value: Value | undefined, shared?: DisplayHold<Value>): Readonly<{ value: Value | undefined; held: boolean; connected: boolean }> {
  const source = useOptionalFleetSource();
  const hold = useRef<DisplayHold<Value> | null>(null);
  hold.current ??= new DisplayHold<Value>();
  const display = shared ?? hold.current;
  const subscribe = useCallback((listener: () => void) => source?.subscribe((snapshot) => { display.update(snapshot.transport); listener(); }) ?? (() => undefined), [display, source]);
  const read = useCallback(() => {
    const transport = source?.snapshot().transport;
    return JSON.stringify(transport === undefined ? { state: "live" } : { state: transport.state, displayGrace: transport.displayGrace });
  }, [source]);
  const transport = JSON.parse(useSyncExternalStore(subscribe, read, read)) as FleetTransport;
  return { ...display.read(value, transport), connected: transport.state === "live" };
}
