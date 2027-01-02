import { useCallback, useRef, useSyncExternalStore } from "react";
import type { FleetTransport } from "./model.ts";
import { useOptionalFleetSource } from "./source.ts";

export class DisplayHold<Value> {
  private last: Value | undefined;
  private drop: number | undefined;

  read(value: Value | undefined, transport: FleetTransport): Readonly<{ value: Value | undefined; held: boolean }> {
    if (transport.state === "live" && value !== undefined) {
      this.last = value;
      this.drop = undefined;
      return { value, held: false };
    }
    const grace = transport.displayGrace;
    if (this.drop === undefined && transport.state !== "live") this.drop = grace?.drop;
    if (this.last !== undefined && this.drop !== undefined && grace?.active.includes(this.drop) === true) {
      return { value: this.last, held: true };
    }
    this.last = undefined;
    this.drop = undefined;
    return { value: transport.state === "live" ? value : undefined, held: false };
  }
}

export function useDisplayHold<Value>(value: Value | undefined, shared?: DisplayHold<Value>): Readonly<{ value: Value | undefined; held: boolean }> {
  const source = useOptionalFleetSource();
  const subscribe = useCallback((listener: () => void) => source?.subscribe(listener) ?? (() => undefined), [source]);
  const read = useCallback(() => {
    const transport = source?.snapshot().transport;
    return JSON.stringify(transport === undefined ? { state: "live" } : { state: transport.state, displayGrace: transport.displayGrace });
  }, [source]);
  const transport = JSON.parse(useSyncExternalStore(subscribe, read, read)) as FleetTransport;
  const hold = useRef<DisplayHold<Value> | null>(null);
  hold.current ??= new DisplayHold<Value>();
  return (shared ?? hold.current).read(value, transport);
}
