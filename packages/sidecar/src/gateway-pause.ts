import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS, DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS } from "@cairn/contract/config";
import type { RouterDispositionTable } from "./router/router.ts";

/**
 * One send to the gateway machine. After `left` it may run there until its deadline, so only `answered`, a clear ok,
 * lets `end` drop it sooner. A send that never left just ends.
 */
export type GatewayWrite = Readonly<{ left(): void; answered(): void; end(): void }>;
export type GatewayPauseState = Readonly<{ state: "none" | "waiting" | "reached"; waitingOn: string[] }>;

/** The host's side of the pause: refuses a new write while the gateways move, and says when the sent ones have ended. */
export class GatewayPause {
  readonly #paused: () => Promise<boolean>;
  readonly #now: () => number;
  /** The machine counts an action's time from its arrival, so the way there comes on top. */
  readonly #transit: number;
  readonly #startedAt: number;
  readonly #held = new Set<{ name: string; until: number }>();

  public constructor({ paused, now = () => performance.now(), transitMilliseconds = DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS }:
    Readonly<{ paused: () => Promise<boolean>; now?: () => number; transitMilliseconds?: number }>) {
    this.#paused = paused;
    this.#now = now;
    this.#transit = transitMilliseconds;
    this.#startedAt = now();
  }

  /** A list the stopped gateways can't give says why, so nobody goes looking for a fault. */
  public async explain<Result extends Readonly<{ status: string }>>(result: Result | undefined): Promise<Result | Readonly<{ status: "unavailable"; reason: "moving" }> | undefined> {
    if (result?.status !== "unavailable" || !await this.#paused()) return result;
    return { status: "unavailable", reason: "moving" };
  }

  /** Undefined while the gateways move. Held before the record is read, so a move opened meanwhile still sees it. */
  public async begin(name: string, actionMilliseconds: number): Promise<GatewayWrite | undefined> {
    this.#dropEnded();
    // No deadline until it leaves.
    const held = { name, until: Infinity };
    this.#held.add(held);
    let paused = true;
    try { paused = await this.#paused(); }
    finally { if (paused) this.#held.delete(held); }
    if (paused) return undefined;
    let open = false;
    return {
      left: () => { open = true; held.until = this.#now() + actionMilliseconds + this.#transit; },
      answered: () => { open = false; },
      end: () => { if (!open) this.#held.delete(held); },
    };
  }

  #dropEnded(): void {
    const now = this.#now();
    for (const held of this.#held) if (now >= held.until) this.#held.delete(held);
  }

  public async state(): Promise<GatewayPauseState> {
    if (!await this.#paused()) return { state: "none", waitingOn: [] };
    this.#dropEnded();
    const waiting = new Set([...this.#held].map(({ name }) => name));
    // A write sent before this sidecar started is in no memory here; only its deadline ends the doubt.
    if (this.#now() - this.#startedAt < DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS + this.#transit) waiting.add("restart");
    return { state: waiting.size === 0 ? "reached" : "waiting", waitingOn: [...waiting] };
  }
}

export function gatewayPauseDisposition({ pause, onError }: Readonly<{ pause: GatewayPause; onError: (error: Error) => void }>): RouterDispositionTable["gateway.pause.request"] {
  return { kind: "handler", async handle({ requestId }, context) {
    try { context.send({ type: "gateway.pause.result", requestId, ...await pause.state() }); }
    catch (error: unknown) {
      onError(new Error("Gateway pause could not be read", { cause: error }));
      context.send({ type: "gateway.pause.result", requestId, state: "waiting", waitingOn: ["unread"] });
    }
  } };
}
