import { useCallback, useRef, useSyncExternalStore } from "react";
import type { DisplayGrace, FleetTransport } from "./model.ts";
import type { FleetSource } from "./source.ts";
import { useOptionalFleetSource } from "./source.ts";

export class DisplayHold<Value> {
  private last: Value | undefined;
  private drop: number | undefined;

  read(value: Value | undefined, transport: FleetTransport, holdThroughReconnect = false): Readonly<{ value: Value | undefined; held: boolean }> {
    const waiting = this.drop !== undefined && transport.displayGrace?.active.includes(this.drop) === true;
    if (transport.state === "live" && value !== undefined && !(holdThroughReconnect && waiting)) {
      this.last = value;
      this.drop = undefined;
      return { value, held: false };
    }
    const grace: DisplayGrace | undefined = transport.displayGrace;
    if (this.drop === undefined && transport.state !== "live") this.drop = grace?.drop;
    if (this.last !== undefined && this.drop !== undefined && grace?.active.includes(this.drop) === true) {
      return { value: this.last, held: true };
    }
    this.last = undefined;
    this.drop = undefined;
    return { value: transport.state === "live" ? value : undefined, held: false };
  }
}

export function useDisplayHold<Value>(value: Value | undefined, shared?: DisplayHold<Value>, holdThroughReconnect = false, sourceOverride?: FleetSource): Readonly<{ value: Value | undefined; held: boolean }> {
  const contextSource = useOptionalFleetSource();
  const source = sourceOverride ?? contextSource;
  const subscribe = useCallback((listener: () => void) => source?.subscribe(listener) ?? (() => undefined), [source]);
  const read = useCallback(() => {
    const transport = source?.snapshot().transport;
    return JSON.stringify(transport === undefined ? { state: "live" } : { state: transport.state, displayGrace: transport.displayGrace });
  }, [source]);
  const transport = JSON.parse(useSyncExternalStore(subscribe, read, read)) as FleetTransport;
  const hold = useRef<DisplayHold<Value> | null>(null);
  hold.current ??= new DisplayHold<Value>();
  return (shared ?? hold.current).read(value, transport, holdThroughReconnect);
}
