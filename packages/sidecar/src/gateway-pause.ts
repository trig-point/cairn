import { PROVIDER_ENDPOINTS_DEADLINE_MILLISECONDS, PROVIDER_KEYS_DEADLINE_MILLISECONDS } from "@cairn/contract";
import type { RouterDispositionTable } from "./router/router.ts";

/** The connector's budget cap; no write runs longer on the gateway machine. */
const CONNECTOR_BUDGET_MILLISECONDS = 60_000;
const LONGEST_WRITE_MILLISECONDS = Math.max(CONNECTOR_BUDGET_MILLISECONDS, PROVIDER_ENDPOINTS_DEADLINE_MILLISECONDS, PROVIDER_KEYS_DEADLINE_MILLISECONDS);

export type GatewayWrite = Readonly<{
  /** Its reply never came, so it may still run until its deadline. */
  lost(): void;
  end(): void;
}>;
export type GatewayPauseState = Readonly<{ state: "none" | "waiting" | "reached"; waitingOn: string[] }>;

/** The host's side of the pause: refuses a new write while the gateways move, and says when the begun ones have ended. */
export class GatewayPause {
  readonly #paused: () => Promise<boolean>;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #held = new Set<{ name: string; until: number; lost: boolean }>();

  public constructor({ paused, now = () => performance.now() }: Readonly<{ paused: () => Promise<boolean>; now?: () => number }>) {
    this.#paused = paused;
    this.#now = now;
    this.#startedAt = now();
  }

  /** A list the stopped gateways can't give says why, so nobody goes looking for a fault. */
  public async explain<Result extends Readonly<{ status: string; reason?: string }>>(result: Result | undefined): Promise<Result | Readonly<{ status: "unavailable"; reason: "moving" }> | undefined> {
    if (result?.status !== "unavailable" || result.reason === "not-configured" || !await this.#paused()) return result;
    return { status: "unavailable", reason: "moving" };
  }

  /** Undefined while the gateways move. Held before the record is read, so a move opened meanwhile still sees it. */
  public async begin(name: string, longestMilliseconds: number): Promise<GatewayWrite | undefined> {
    this.#dropEnded();
    const held = { name, until: this.#now() + longestMilliseconds, lost: false };
    this.#held.add(held);
    let paused = true;
    try { paused = await this.#paused(); }
    finally { if (paused) this.#held.delete(held); }
    if (paused) return undefined;
    return {
      lost: () => { held.lost = true; },
      end: () => { if (!held.lost) this.#held.delete(held); },
    };
  }

  #dropEnded(): void {
    const now = this.#now();
    for (const held of this.#held) if (held.lost && now >= held.until) this.#held.delete(held);
  }

  public async state(): Promise<GatewayPauseState> {
    if (!await this.#paused()) return { state: "none", waitingOn: [] };
    this.#dropEnded();
    const waiting = new Set([...this.#held].map(({ name }) => name));
    // A write sent before this sidecar started is in no memory here; only its deadline ends the doubt.
    if (this.#now() - this.#startedAt < LONGEST_WRITE_MILLISECONDS) waiting.add("restart");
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
