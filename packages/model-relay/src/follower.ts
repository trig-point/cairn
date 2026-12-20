import { timingSafeEqual } from "node:crypto";
import { constants } from "node:os";
import { basename } from "node:path";
import { machineSecretHash, type RegistrySnapshot, type RegistrySnapshotRead } from "@cairn/contract/fleet-revocation";
import type { RelayClock } from "./clock.ts";
import { createRegistryRead, type InspectionLogEntry, type RegistryReadHost, type RegistryReadMismatch } from "./registry-read.ts";

export type FollowerAdmission =
  | Readonly<{ kind: "admitted"; nodeId: string; credentialGeneration: number }>
  | Readonly<{ kind: "revoked" | "unknown" | "stale" }>;

export type LegStanding = "admitted" | "revoked" | "stale";

/** What the relay needs from credential state; the follower below is the production one. */
export interface CredentialAuthority {
  admit(secret: string): FollowerAdmission;
  standing(nodeId: string, credentialGeneration: number): LegStanding;
  /** Called after every poll, so the relay re-checks every live leg against the latest answer. */
  onChange(listener: () => void): void;
}

export type FollowerTimings = Readonly<{
  pollIntervalMilliseconds: number;
  /** A snapshot older than this, measured from the start of the read that produced it, is stale. */
  freshnessLimitMilliseconds: number;
  /** A read still pending after this is abandoned, so one hung read cannot stop the polling. */
  readTimeoutMilliseconds: number;
}>;

/**
 * Polling every second and going stale at 3.5 s puts the worst case for closing a revoked leg at
 * 4.5 s after the commit, which leaves the relay's 0.5 s close grace inside the 5 s bound.
 */
export const DEFAULT_FOLLOWER_TIMINGS: FollowerTimings = {
  pollIntervalMilliseconds: 1_000,
  freshnessLimitMilliseconds: 3_500,
  readTimeoutMilliseconds: 2_000,
};

const EVENT_LOOP_LAG_THRESHOLD_MS = 250;

type ReadOutcome = Exclude<RegistrySnapshotRead["kind"], "present"> | "ok" | "timeout" | "rolled-back";

export type FollowerLogEntry =
  | Readonly<{ event: "registry-read"; registry: string; outcome: ReadOutcome; durationMs: number; aclCacheMiss: boolean; errorCode?: string; mismatch?: RegistryReadMismatch }>
  | InspectionLogEntry
  | Readonly<{ event: "event-loop-lag"; lagMs: number }>;

type PendingRead = { startedAt: number; deadline: number; aclCacheMiss: boolean; errorCode?: string; mismatch?: RegistryReadMismatch };

export type RegistryFollowerOptions = Readonly<{
  statePath: string;
  clock: RelayClock;
  timings?: FollowerTimings;
  read?: ReturnType<typeof createRegistryRead>;
  log?: (entry: FollowerLogEntry) => void;
  /** Where the default read runs; ignored when `read` is given. */
  registryHost?: RegistryReadHost;
}>;

/**
 * A read-only follower of the sidecar's published revocation document. It never opens the writer's
 * store or takes its lock, and never asks the sidecar, so it keeps answering while the sidecar is
 * down. A failed, malformed, rolled-back or hung read leaves the last good snapshot ageing, and once
 * that is stale every answer is "stale": the relay then refuses new streams and closes live ones.
 */
export class RegistryFollower implements CredentialAuthority {
  private readonly options: RegistryFollowerOptions;
  private readonly timings: FollowerTimings;
  private readonly read: ReturnType<typeof createRegistryRead>;
  private readonly listeners: (() => void)[] = [];
  private snapshot: RegistrySnapshot | undefined;
  private snapshotReadStartedAt = Number.NEGATIVE_INFINITY;
  private pendingRead: PendingRead | undefined;
  private timer: unknown;
  private run: { controller: AbortController; ready: Promise<void> } | undefined;

  public constructor(options: RegistryFollowerOptions) {
    this.options = options;
    this.timings = options.timings ?? DEFAULT_FOLLOWER_TIMINGS;
    this.read = options.read ?? createRegistryRead({ ...options.registryHost, clock: options.clock, ...(options.log === undefined ? {} : { log: options.log }) });
  }

  /**
   * Resolves once the first read settles or its read timeout passes, whichever comes first; a stalled
   * first read leaves the follower stale and polling, the same as a stalled later one.
   */
  public async start(): Promise<void> {
    if (this.run !== undefined) return this.run.ready;
    const controller = new AbortController();
    const { promise: ready, resolve } = Promise.withResolvers<void>();
    this.run = { controller, ready };
    const finish = () => {
      this.options.clock.clearTimeout(deadline);
      controller.signal.removeEventListener("abort", finish);
      resolve();
    };
    const deadline = this.options.clock.setTimeout(finish, this.timings.readTimeoutMilliseconds);
    controller.signal.addEventListener("abort", finish, { once: true });
    void this.poll(controller.signal).then(finish);
    this.schedule(controller.signal);
    return ready;
  }

  public stop(): void {
    const run = this.run;
    this.run = undefined;
    this.pendingRead = undefined;
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer);
    this.timer = undefined;
    run?.controller.abort();
  }

  public onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  public admit(secret: string): FollowerAdmission {
    const snapshot = this.freshSnapshot();
    if (snapshot === undefined) return { kind: "stale" };
    const presented = machineSecretHash(secret);
    for (const credential of snapshot.admitted) {
      if (digestsEqual(credential.secretHash, presented)) {
        return { kind: "admitted", nodeId: credential.nodeId, credentialGeneration: credential.credentialGeneration };
      }
    }
    return snapshot.revokedHashes.some((revokedHash) => digestsEqual(revokedHash, presented))
      ? { kind: "revoked" } : { kind: "unknown" };
  }

  public standing(nodeId: string, credentialGeneration: number): LegStanding {
    const snapshot = this.freshSnapshot();
    if (snapshot === undefined) return "stale";
    return snapshot.admitted.some((credential) => credential.nodeId === nodeId && credential.credentialGeneration === credentialGeneration)
      ? "admitted" : "revoked";
  }

  private freshSnapshot(): RegistrySnapshot | undefined {
    const age = this.options.clock.now() - this.snapshotReadStartedAt;
    return age > this.timings.freshnessLimitMilliseconds ? undefined : this.snapshot;
  }

  private schedule(run: AbortSignal): void {
    if (run.aborted) return;
    const dueAt = this.options.clock.now() + this.timings.pollIntervalMilliseconds;
    this.timer = this.options.clock.setTimeout(() => {
      if (run.aborted) return;
      this.timer = undefined;
      const lagMs = this.options.clock.now() - dueAt;
      if (lagMs > EVENT_LOOP_LAG_THRESHOLD_MS) this.options.log?.({ event: "event-loop-lag", lagMs });
      void this.poll(run);
      this.notify();
      this.schedule(run);
    }, this.timings.pollIntervalMilliseconds);
  }

  private async poll(run: AbortSignal): Promise<void> {
    if (run.aborted) return;
    const startedAt = this.options.clock.now();
    if (this.pendingRead !== undefined) {
      if (startedAt < this.pendingRead.deadline) return;
      this.logRead(this.pendingRead, "timeout", "ETIMEDOUT");
    }
    const pending: PendingRead = { startedAt, deadline: startedAt + this.timings.readTimeoutMilliseconds, aclCacheMiss: false };
    const recordError = (error: unknown): void => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (typeof code === "string" && Object.hasOwn(constants.errno, code)) pending.errorCode = code;
    };
    this.pendingRead = pending;
    let reading: RegistrySnapshotRead;
    try {
      reading = await this.read(this.options.statePath, () => { pending.aclCacheMiss = true; }, recordError, run, pending.deadline,
        mismatch => { pending.mismatch = mismatch; });
    } catch (error: unknown) {
      recordError(error);
      reading = { kind: "unreadable" };
    }
    if (run.aborted || this.pendingRead !== pending) return;
    this.pendingRead = undefined;
    if (this.options.clock.now() >= pending.deadline) {
      this.logRead(pending, "timeout", "ETIMEDOUT");
      return;
    }
    const previousGeneration = this.snapshot?.generation ?? Number.NEGATIVE_INFINITY;
    if (reading.kind !== "present" || reading.snapshot.generation < previousGeneration) {
      this.logRead(pending, reading.kind === "present" ? "rolled-back" : reading.kind);
      return;
    }
    this.snapshot = reading.snapshot;
    this.snapshotReadStartedAt = startedAt;
    this.logRead(pending, "ok");
    this.notify();
  }

  private logRead(pending: PendingRead, outcome: ReadOutcome, errorCode = pending.errorCode): void {
    this.options.log?.({
      event: "registry-read", registry: basename(this.options.statePath), outcome,
      durationMs: this.options.clock.now() - pending.startedAt, aclCacheMiss: pending.aclCacheMiss,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(pending.mismatch === undefined ? {} : { mismatch: pending.mismatch }),
    });
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Constant-time, so a refused handshake learns nothing about how much of a digest matched. */
function digestsEqual(expected: string, presented: string): boolean {
  const expectedBytes = Buffer.from(expected, "utf8");
  const presentedBytes = Buffer.from(presented, "utf8");
  return expectedBytes.byteLength === presentedBytes.byteLength && timingSafeEqual(expectedBytes, presentedBytes);
}
