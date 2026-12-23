import type { FleetHealthSnapshotMessage } from "@cairn/contract";
import type { GatewayBalancerListing, GatewayKeysReconcileActionResult, ModelBalancerId } from "@cairn/contract/fleet";

export type GatewayKeyFailure = NonNullable<FleetHealthSnapshotMessage["gatewayKeyFailures"]>[number];
type Failing = Pick<GatewayKeyFailure, "reason" | "removedNodeIds"> & Readonly<{ since: number }>;

/** Which balancers cannot manage their keys, and since when. */
export class GatewayKeyFailures {
  readonly #failing = new Map<ModelBalancerId, Failing>();
  // Kept past a balancer that stops answering: its own report then lists every machine ever removed.
  readonly #held = new Map<ModelBalancerId, readonly string[]>();
  #expected: readonly ModelBalancerId[];
  #checked = false;

  public constructor(configured: readonly ModelBalancerId[]) {
    this.#expected = configured;
  }

  /** A pass that judged nothing. A running failure keeps its start time for the next one. */
  public skipped(): void {
    this.#checked = false;
  }

  public unanswered(admitted: readonly string[], now: number): void {
    this.#checked = true;
    for (const balancer of this.#expected) this.#record(balancer, "no-answer", admitted, now);
  }

  public answered(result: GatewayKeysReconcileActionResult, admitted: readonly string[], now: number): void {
    this.#checked = true;
    this.#expected = result.expected ?? (["claude", "codex", "gemini"] as const).filter((balancer) => result[balancer] !== undefined);
    for (const balancer of this.#failing.keys()) if (!this.#expected.includes(balancer)) this.#failing.delete(balancer);
    for (const balancer of this.#expected) {
      const listing = result[balancer];
      if (listing?.available === true) this.#held.set(balancer, holders(listing));
      const unreadable = listing?.available === true ? undefined : "unavailable";
      this.#record(balancer, listing?.failure ?? unreadable, admitted, now);
    }
  }

  /** Undefined while nothing is checked, so that "not checked" never reads as "fine". */
  public lasting(gatewayNodeId: string, now: number, forMilliseconds: number): GatewayKeyFailure[] | undefined {
    if (!this.#checked || this.#expected.length === 0) return undefined;
    return [...this.#failing]
      .filter(([, failing]) => now - failing.since >= forMilliseconds)
      .map(([balancer, { reason, removedNodeIds }]) => ({ nodeId: gatewayNodeId, balancer, reason, removedNodeIds }));
  }

  #record(balancer: ModelBalancerId, failure: GatewayKeyFailure["reason"] | undefined, admitted: readonly string[], now: number): void {
    const removedNodeIds = (this.#held.get(balancer) ?? []).filter((nodeId) => !admitted.includes(nodeId));
    const reason = failure ?? (removedNodeIds.length > 0 ? "key-left" : undefined);
    if (reason === undefined) this.#failing.delete(balancer);
    else this.#failing.set(balancer, { since: this.#failing.get(balancer)?.since ?? now, reason, removedNodeIds: [...removedNodeIds] });
  }
}

/** The machines whose key the balancer still stores or still accepts. */
function holders(listing: Extract<GatewayBalancerListing, { available: true }>): string[] {
  const left = (listing.cleanup ?? []).filter((removal) => !removal.storeAbsent || removal.reason === "key-accepted");
  return [...new Set([...listing.keys, ...left].map((entry) => entry.nodeId))].sort();
}
