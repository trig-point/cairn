import type { FleetHealthSnapshotMessage } from "@cairn/contract";
import type { GatewayBalancerListing, GatewayKeyReport, GatewayKeysReconcileActionResult, ModelBalancerId } from "@cairn/contract/fleet";

export type GatewayKeyFailure = NonNullable<FleetHealthSnapshotMessage["gatewayKeyFailures"]>[number];
type Reason = GatewayKeyFailure["reason"];
type Available = Extract<GatewayBalancerListing, { available: true }>;
type Failing = Readonly<{ reason: Reason; removedNodeIds: readonly string[]; since: number }>;
/** A machine without an accepted key, with the report that the balancer did not accept. */
type Lacking = Readonly<{ since: number; report: GatewayKeyReport }>;
/** Removed machines whose key is still there, and those whose removal the balancer has not confirmed. */
type Removals = Readonly<{ left: readonly string[]; unconfirmed: readonly string[] }>;

const NONE: Removals = { left: [], unconfirmed: [] };

export function acceptsKey(listing: GatewayBalancerListing, nodeId: string, report: GatewayKeyReport): boolean {
  return listing.available && report.state === "present"
    && listing.keys.some((key) => key.nodeId === nodeId && key.fingerprint === report.fingerprint && key.accepted);
}

/**
 * Which balancers have not had all their key work confirmed, and since when. A balancer is healthy
 * only when its removals are confirmed and every judged machine's key is accepted.
 */
export class GatewayKeyFailures {
  readonly #failing = new Map<ModelBalancerId, Failing>();
  // Kept past a balancer that stops answering: its own report then lists every machine ever removed.
  readonly #removals = new Map<ModelBalancerId, Removals>();
  // Since when each machine has had no accepted key, so that machines joining in turn do not add up.
  readonly #withoutKey = new Map<ModelBalancerId, ReadonlyMap<string, Lacking>>();
  #expected: readonly ModelBalancerId[];
  #admitted: readonly string[] = [];
  #checked = false;

  public constructor(configured: readonly ModelBalancerId[]) {
    this.#expected = configured;
  }

  /** A pass that judged nothing. A running failure keeps its start time for the next one. */
  public skipped(): void {
    this.#checked = false;
  }

  /** The pass got no listing: the gateway machine refused it, or nothing came back. */
  public unlisted(
    reason: "no-answer" | "refused",
    admitted: readonly string[],
    judged: ReadonlyMap<string, GatewayKeyReport>,
    now: number,
  ): void {
    this.#begin(admitted);
    this.#forget(judged);
    for (const balancer of this.#expected) this.#record(balancer, reason, now);
  }

  public answered(
    result: GatewayKeysReconcileActionResult,
    admitted: readonly string[],
    judged: ReadonlyMap<string, GatewayKeyReport>,
    now: number,
  ): void {
    this.#begin(admitted);
    this.#forget(judged, result);
    const listed = (["claude", "codex", "gemini"] as const).filter((balancer) => result[balancer] !== undefined);
    // The gateway machine leaves `expected` out only when it could not look up its Gemini install.
    const lookupFailed = result.expected === undefined;
    this.#expected = result.expected ?? [...new Set([...this.#expected, ...listed, "gemini" as const])];
    for (const map of [this.#failing, this.#withoutKey]) {
      for (const balancer of map.keys()) if (!this.#expected.includes(balancer)) map.delete(balancer);
    }
    for (const balancer of this.#expected) {
      const listing = result[balancer];
      if (listing?.available === true) {
        this.#removals.set(balancer, removals(listing));
        this.#judgeKeys(balancer, listing, judged, now);
      }
      const unlisted = lookupFailed && balancer === "gemini" ? "install-unreadable" : "unavailable";
      this.#record(balancer, listing?.failure ?? (listing?.available === true ? undefined : unlisted), now);
    }
  }

  /** Undefined while nothing is checked, so that "not checked" never reads as "fine". */
  public lasting(gatewayNodeId: string, now: number, forMilliseconds: number): GatewayKeyFailure[] | undefined {
    if (!this.#checked || this.#expected.length === 0) return undefined;
    const lasted = (since: number): boolean => now - since >= forMilliseconds;
    return this.#expected.flatMap((balancer) => {
      const failing = this.#failing.get(balancer);
      const shown = failing !== undefined && lasted(failing.since) ? failing : undefined;
      // A balancer's own failure that goes on as a missing key names its machines at once.
      const withoutKeyNodeIds = [...this.#withoutKey.get(balancer) ?? []]
        .filter(([, lacking]) => shown?.reason === "key-not-given" || lasted(lacking.since))
        .map(([nodeId]) => nodeId).sort();
      if (shown === undefined && withoutKeyNodeIds.length === 0) return [];
      return [{ nodeId: gatewayNodeId, balancer, reason: shown?.reason ?? "key-not-given",
        removedNodeIds: [...shown?.removedNodeIds ?? []], withoutKeyNodeIds }];
    });
  }

  #begin(admitted: readonly string[]): void {
    this.#checked = true;
    this.#admitted = [...admitted];
  }

  /** `judged` holds the admitted, ready machines. A good listing decides itself; without one, the report must not have changed. */
  #forget(judged: ReadonlyMap<string, GatewayKeyReport>, result?: GatewayKeysReconcileActionResult): void {
    for (const [balancer, machines] of this.#withoutKey) {
      const listed = result?.[balancer]?.available === true;
      this.#withoutKey.set(balancer, new Map([...machines].filter(([nodeId, { report }]) =>
        judged.has(nodeId) && (listed || JSON.stringify(judged.get(nodeId)) === JSON.stringify(report)))));
    }
  }

  #judgeKeys(balancer: ModelBalancerId, listing: Available, judged: ReadonlyMap<string, GatewayKeyReport>, now: number): void {
    const before = this.#withoutKey.get(balancer);
    this.#withoutKey.set(balancer, new Map([...judged]
      .filter(([nodeId, report]) => !acceptsKey(listing, nodeId, report))
      .map(([nodeId, report]) => [nodeId, { since: before?.get(nodeId)?.since ?? now, report }])));
  }

  #record(balancer: ModelBalancerId, listingFailure: Reason | undefined, now: number): void {
    const { left, unconfirmed } = this.#removals.get(balancer) ?? NONE;
    const removed = (nodeIds: readonly string[]) => nodeIds.filter((nodeId) => !this.#admitted.includes(nodeId));
    const reason = listingFailure ?? (removed(left).length > 0 ? "key-left"
      : removed(unconfirmed).length > 0 ? "delete-unconfirmed"
        // A running failure ends only once every key is accepted; a missing key alone starts none.
        : this.#failing.has(balancer) && (this.#withoutKey.get(balancer)?.size ?? 0) > 0 ? "key-not-given" : undefined);
    if (reason === undefined) this.#failing.delete(balancer);
    else this.#failing.set(balancer, { reason, since: this.#failing.get(balancer)?.since ?? now,
      removedNodeIds: [...new Set(removed([...left, ...unconfirmed]))].sort() });
  }
}

function removals(listing: Available): Removals {
  // An absent key whose value is gone can never be tested, so it would stay shown for ever.
  const open = (listing.cleanup ?? []).filter((removal) => !removal.storeAbsent
    || (removal.reason !== undefined && removal.reason !== "raw-key-unavailable"));
  const unconfirmed = open.filter((removal) => removal.storeAbsent && removal.reason === "probe-unknown");
  return {
    left: [...listing.keys, ...open.filter((removal) => !unconfirmed.includes(removal))].map((entry) => entry.nodeId),
    unconfirmed: unconfirmed.map((entry) => entry.nodeId),
  };
}
