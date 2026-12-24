import {
  decodeProviderUsageUpdate, isProviderUsageNonce, MAX_PROVIDER_USAGE_BYTES, MAX_USAGE_FRESHNESS_MS, MAX_USAGE_MEASUREMENT_AGE_MS,
  PROVIDER_USAGE_VERSION, USAGE_PROVIDERS,
  type PlaneUsageWindow, type ProviderUsageEcho, type ProviderUsageEnvelope, type ProviderUsageProbe,
  type ProviderUsageUpdate, type ProviderUsageWindow, type UsageProvider, type UsageProviderState, type UsageSnapshot,
} from "@cairn/contract/fleet";
import type { ReviewCapacityClock } from "./review-capacity.ts";

const maxPermits = 4;
type Source = Readonly<{ nodeId: string; mode: "managed" | "explicit" }>;
type Leg = Readonly<{ id: string; nodeId: string; credentialGeneration: number }>;
type Failure = Extract<UsageProviderState, { status: "unavailable" }>["reason"];
type Grant = {
  generation: number;
  port: number;
  processedRevision: number;
  receivedRevision: number | undefined;
  permits: Map<string, number>;
};
type Slot = {
  source?: Source | undefined;
  leg?: Leg | undefined;
  grant?: Grant | undefined;
  reading?: { update: ProviderUsageUpdate; deadline: number; wallOffset: number } | undefined;
  lastObservedAt: string | null;
  failure: Failure;
};
type Options = Readonly<{
  sourceFor: (provider: UsageProvider) => Source | undefined;
  admittedGeneration: (nodeId: string) => number | undefined;
  clock?: ReviewCapacityClock;
}>;

function rememberPermit(grant: Grant, nonce: string, acknowledgedAt: number): void {
  for (const [older, deadline] of grant.permits) {
    if (deadline > acknowledgedAt && grant.permits.size < maxPermits) break;
    grant.permits.delete(older);
  }
  grant.permits.set(nonce, acknowledgedAt + MAX_USAGE_FRESHNESS_MS);
}

export class ProviderUsageReadings {
  private readonly slots: Record<UsageProvider, Slot> = {
    claude: { lastObservedAt: null, failure: "disconnected" },
    codex: { lastObservedAt: null, failure: "disconnected" },
  };
  private readonly controls = new Map<string, Leg>();
  private readonly highestNonce = new WeakMap<Leg, bigint>();
  private readonly clock: ReviewCapacityClock;
  private readonly options: Options;
  private generation = 0;

  public constructor(options: Options) {
    this.options = options;
    this.clock = options.clock ?? (() => ({ wallMs: Date.now(), monotonicMs: performance.now() }));
  }

  public controlOpened(leg: Leg): void {
    this.controls.set(leg.nodeId, leg);
    for (const provider of USAGE_PROVIDERS) {
      const slot = this.currentSlot(provider);
      if (slot.source?.nodeId !== leg.nodeId) continue;
      slot.leg = leg;
      this.withdraw(slot, "waiting-for-observation");
    }
  }

  public controlClosed(leg: Leg, revoked: boolean): void {
    if (this.controls.get(leg.nodeId) === leg) this.controls.delete(leg.nodeId);
    for (const provider of USAGE_PROVIDERS) {
      const slot = this.currentSlot(provider);
      if (slot.leg !== leg) continue;
      slot.leg = undefined;
      this.withdraw(slot, revoked ? "revoked" : "disconnected");
    }
  }

  public heartbeat(
    leg: Leg, nonce: string, probe: ProviderUsageProbe | undefined, send: (echo?: ProviderUsageEcho) => boolean,
  ): boolean {
    if (leg.credentialGeneration !== this.options.admittedGeneration(leg.nodeId) || !isProviderUsageNonce(nonce)) return send();
    const sequence = BigInt(nonce);
    if (sequence <= (this.highestNonce.get(leg) ?? 0n)) return send();
    this.highestNonce.set(leg, sequence);
    const offered = new Map<UsageProvider, Grant>();
    const grants: ProviderUsageEcho["grants"] = {};
    for (const provider of USAGE_PROVIDERS) {
      const slot = this.currentSlot(provider);
      if (slot.leg !== leg) continue;
      if (probe === undefined) {
        if (slot.failure === "waiting-for-observation" && slot.grant === undefined) slot.failure = "incompatible";
        continue;
      }
      const grant = this.grantForPort(slot, probe.ports[provider]);
      if (grant === undefined) continue;
      const { port, generation, receivedRevision } = grant;
      grants[provider] = { port, generation, ...(receivedRevision === undefined ? {} : { receivedRevision }) };
      offered.set(provider, grant);
    }
    const acknowledgedAt = this.clock().monotonicMs;
    const sent = send(probe === undefined ? undefined : { version: PROVIDER_USAGE_VERSION, grants });
    if (!sent || this.highestNonce.get(leg) !== sequence) return sent;
    for (const [provider, grant] of offered) {
      const slot = this.currentSlot(provider);
      if (slot.leg !== leg || slot.grant !== grant) continue;
      rememberPermit(grant, nonce, acknowledgedAt);
    }
    return sent;
  }

  public receive(leg: Leg, frame: ProviderUsageEnvelope): void {
    const { provider, generation, revision, pollNonce } = frame;
    const slot = this.currentSlot(provider);
    const grant = slot.grant;
    if (slot.leg !== leg || grant?.generation !== generation || revision <= grant.processedRevision) return;
    grant.processedRevision = revision;
    const deadline = pollNonce === undefined ? undefined : grant.permits.get(pollNonce);
    const { wallMs, monotonicMs: now } = this.clock();
    slot.reading = undefined;
    if (deadline === undefined) {
      slot.failure = "invalid-update";
      return;
    }
    for (const nonce of grant.permits.keys()) {
      grant.permits.delete(nonce);
      if (nonce === pollNonce) break;
    }
    if (deadline <= now) {
      slot.failure = "stale";
      return;
    }
    const update = decodeProviderUsageUpdate(frame.body);
    if (update?.provider !== provider) {
      slot.failure = "invalid-update";
      return;
    }
    grant.receivedRevision = revision;
    slot.reading = { update, deadline, wallOffset: wallMs - now };
    if (update.status === "available") slot.lastObservedAt = update.observedAt;
  }

  public read(): UsageSnapshot {
    const { wallMs, monotonicMs } = this.clock();
    let next = Infinity;
    let nextWindow = Infinity;
    const windowState = (window: ProviderUsageWindow, expiryWallMs: number): PlaneUsageWindow => {
      if (window.status === "unavailable") return { status: "unavailable" };
      const cutoff = Math.min(
        window.resetAt === null ? Infinity : Date.parse(window.resetAt),
        window.measuredAt === null ? Infinity : Date.parse(window.measuredAt) + MAX_USAGE_MEASUREMENT_AGE_MS,
      );
      const stale = cutoff <= expiryWallMs;
      if (!stale) nextWindow = Math.min(nextWindow, cutoff - expiryWallMs);
      return { ...window, stale };
    };
    const providerState = (provider: UsageProvider): UsageProviderState => {
      const slot = this.currentSlot(provider);
      if (slot.source === undefined) return { status: "unconfigured" };
      const { lastObservedAt, reading } = slot;
      if (reading === undefined) return { status: "unavailable", reason: slot.failure, lastObservedAt };
      const { update, deadline } = reading;
      if (deadline <= monotonicMs) {
        slot.reading = undefined;
        slot.failure = "stale";
        return { status: "unavailable", reason: "stale", lastObservedAt };
      }
      if (update.status === "unavailable") {
        return { status: "unavailable", reason: update.reason, lastObservedAt };
      }
      reading.wallOffset = Math.max(reading.wallOffset, wallMs - monotonicMs);
      const expiryWallMs = reading.wallOffset + monotonicMs;
      nextWindow = Infinity;
      const state: UsageProviderState = { status: "fresh", observedAt: update.observedAt, accounts: update.accounts.map((account) => ({
        ...account, fiveHour: windowState(account.fiveHour, expiryWallMs), weekly: windowState(account.weekly, expiryWallMs),
      })) };
      if (Buffer.byteLength(JSON.stringify(state)) > MAX_PROVIDER_USAGE_BYTES) {
        return { status: "unavailable", reason: "too-large", lastObservedAt };
      }
      next = Math.min(next, nextWindow, deadline - monotonicMs);
      return state;
    };
    const providers = { claude: providerState("claude"), codex: providerState("codex") };
    return { version: PROVIDER_USAGE_VERSION, evaluatedAt: new Date(wallMs).toISOString(),
      nextFreshnessInMs: next === Infinity ? null : Math.floor(next), providers };
  }

  /** True only for a fresh, empty list read from this gateway; any other reading proves nothing. */
  public hasNoAccount(provider: UsageProvider, gatewayNodeId: string | undefined): boolean {
    // An explicit source can be another balancer on the same machine.
    const source = this.options.sourceFor(provider);
    if (gatewayNodeId === undefined || source?.nodeId !== gatewayNodeId || source.mode !== "managed") return false;
    const state = this.read().providers[provider];
    return state.status === "fresh" && state.accounts.length === 0;
  }

  /** A new grant follows, so a poll sent before an account change can no longer be received. */
  public discard(provider: UsageProvider): void {
    this.withdraw(this.currentSlot(provider), "waiting-for-observation");
  }

  private currentSlot(provider: UsageProvider): Slot {
    const slot = this.slots[provider];
    const source = this.options.sourceFor(provider);
    if (source?.nodeId !== slot.source?.nodeId || source?.mode !== slot.source?.mode) {
      slot.source = source;
      slot.leg = source === undefined ? undefined : this.controls.get(source.nodeId);
      slot.lastObservedAt = null;
      this.withdraw(slot, slot.leg === undefined ? "disconnected" : "waiting-for-observation");
    }
    if (slot.leg !== undefined && slot.leg.credentialGeneration !== this.options.admittedGeneration(slot.leg.nodeId)) {
      slot.leg = undefined;
      this.withdraw(slot, "revoked");
    }
    return slot;
  }

  private grantForPort(slot: Slot, port: number | undefined): Grant | undefined {
    if (port === undefined) {
      this.withdraw(slot, "reader-disabled");
      return undefined;
    }
    if (slot.grant?.port !== port) {
      this.withdraw(slot, "waiting-for-observation");
      slot.grant = { port, generation: ++this.generation, processedRevision: 0, receivedRevision: undefined, permits: new Map() };
    }
    return slot.grant;
  }

  private withdraw(slot: Slot, reason: Failure): void {
    slot.grant = undefined;
    slot.reading = undefined;
    slot.failure = reason;
  }
}
