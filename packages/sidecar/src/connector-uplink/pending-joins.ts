import { randomBytes } from "node:crypto";
import { formatJoinComparisonValue, memberAdmissionRefusal, type ConnectorJoinFrame, type JoinCloseName, type JoinOs, type JoinAdmissionPhase } from "@cairn/contract/fleet";
import type { MachineAdmission, MachineCredentialVerifier } from "./registry.ts";
import type { FenceReadinessTimer } from "./fence-readiness.ts";
import type { FleetJoinAnswerMessage, FleetJoinResultMessage } from "@cairn/contract";

export interface PendingJoinRequest {
  readonly requestId: string;
  readonly nodeId: string;
  readonly machineName: string;
  readonly os: JoinOs;
  readonly comparisonValue: string;
  readonly firstSeen: string;
  readonly lastSeen: string;
}
export interface PendingJoinSnapshot {
  readonly generation: number;
  readonly requests: readonly PendingJoinRequest[];
}
export interface PendingJoinSource {
  snapshot(): PendingJoinSnapshot;
  subscribe(listener: (snapshot: PendingJoinSnapshot) => void): () => void;
}
export type JoinClock = Readonly<{ now(): number; timer: FenceReadinessTimer }>;
const systemJoinClock: JoinClock = {
  now: () => Date.now(),
  timer: (callback, milliseconds) => {
    const handle = setTimeout(callback, milliseconds);
    handle.unref?.();
    return () => clearTimeout(handle);
  },
};
type JoinAssignment = Pick<FleetJoinAnswerMessage, "role" | "crew">;
type Entry = {
  request: PendingJoinRequest;
  lastAcceptedDialAt: number;
  state: "waiting" | "approved" | "denied" | "queued" | "claimed";
  phase?: JoinAdmissionPhase;
  assignment?: JoinAssignment;
};
export type JoinAdmissionResult =
  | Readonly<{ status: "admitted" }>
  | Readonly<{ status: "failed"; reason: NonNullable<FleetJoinResultMessage["reason"]>; refusal?: NonNullable<FleetJoinResultMessage["refusal"]> }>;
export type JoinAdmitter = (request: PendingJoinRequest & JoinAssignment, secret: string, onPhase?: (phase: JoinAdmissionPhase) => void,
  onCompletionRecorded?: () => void) => Promise<JoinAdmissionResult>;
type FinalJoinResult = JoinAdmissionResult | Readonly<{ status: "incomplete"; reason: "Host setup unconfirmed" }>;
export type JoinSubmission =
  | Readonly<{ kind: "pending" | "approved"; request: PendingJoinRequest; phase?: JoinAdmissionPhase }>
  | Readonly<{ kind: JoinCloseName }>;
type JoinAnswer = Pick<FleetJoinResultMessage, "status" | "reason">;

function pendingSubmission(entry: Entry): JoinSubmission {
  return { kind: "pending", request: entry.request, ...(entry.phase === undefined ? {} : { phase: entry.phase }) };
}

export class PendingJoinStore implements PendingJoinSource {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<(snapshot: PendingJoinSnapshot) => void>();
  private readonly refusals = new Map<string, number>();
  private generation = 0;
  private lastSummary: number;
  private tail: Promise<void> = Promise.resolve();
  private readonly verifier: MachineCredentialVerifier;
  public readonly clock: JoinClock;
  private readonly diagnostic: (message: string) => void;
  private readonly admitter: JoinAdmitter | undefined;
  private readonly resultListeners = new Set<(result: FleetJoinResultMessage) => void>();
  private admissionTail: Promise<void> = Promise.resolve();
  private runningRequestId: string | undefined;
  private sealed = false;

  public constructor(verifier: MachineCredentialVerifier, clock: JoinClock = systemJoinClock,
    diagnostic: (message: string) => void = () => undefined, admitter?: JoinAdmitter) {
    this.verifier = verifier;
    this.clock = clock;
    this.diagnostic = diagnostic;
    this.lastSummary = clock.now();
    this.admitter = admitter;
  }

  public snapshot(): PendingJoinSnapshot {
    return Object.freeze({ generation: this.generation, requests: Object.freeze([...this.entries.values()]
      .filter((entry) => entry.state === "waiting").map((entry) => entry.request)
      .sort((left, right) => left.firstSeen.localeCompare(right.firstSeen) || left.requestId.localeCompare(right.requestId))) });
  }

  public subscribe(listener: (snapshot: PendingJoinSnapshot) => void): () => void {
    this.listeners.add(listener);
    this.deliver(listener, this.snapshot());
    return () => { this.listeners.delete(listener); };
  }

  public refuse(reason: string): void {
    this.refusals.set(reason, (this.refusals.get(reason) ?? 0) + 1);
  }

  public subscribeResults(listener: (result: FleetJoinResultMessage) => void): () => void {
    this.resultListeners.add(listener);
    return () => { this.resultListeners.delete(listener); };
  }

  public answer(requestId: string, decision: "approve" | "deny", current: () => boolean = () => true, { role = "member", crew }: JoinAssignment = {}): Promise<JoinAnswer> {
    return this.mutate(() => {
      if (!current() || !this.available()) return { status: "failed", reason: "Host unavailable" };
      const found = [...this.entries].find(([, entry]) => entry.request.requestId === requestId);
      if (found === undefined) return { status: "failed", reason: "Request expired" };
      const [hash, entry] = found;
      if (this.expired(entry)) {
        this.entries.delete(hash);
        return { status: "failed", reason: "Request expired" };
      }
      if (entry.state !== "waiting") return { status: "failed", reason: "Request already answered" };
      if (this.resolve(hash).kind !== "unknown" || decision === "approve" && this.admitter === undefined) {
        return { status: "failed", reason: "Host unavailable" };
      }
      if (decision === "approve") {
        const reason = memberAdmissionRefusal({ role, crew });
        if (reason !== undefined) return { status: "failed", reason };
        entry.assignment = { role, ...(crew === undefined ? {} : { crew }) };
        entry.phase = "approved";
      }
      entry.state = decision === "approve" ? "approved" : "denied";
      this.record(decision === "approve" ? "approved" : "denied", entry.request);
      return { status: decision === "approve" ? "approved" : "denied" };
    });
  }

  public admit(requestId: string, secret: string): Promise<void> {
    const run = this.admissionTail.then(async () => {
      let claimed: { hash: string; request: PendingJoinRequest } | undefined;
      let result: FinalJoinResult;
      let completionRecorded = false;
      try {
        const claim = await this.mutate(() => {
          const found = [...this.entries].find(([, entry]) => entry.request.requestId === requestId);
          if (!this.available()) return "Host unavailable" as const;
          if (found === undefined) return "Request expired" as const;
          const [hash, entry] = found;
          if (this.expired(entry)) {
            this.entries.delete(hash);
            return "Request expired" as const;
          }
          if (entry.state !== "queued" || this.resolve(hash).kind !== "unknown") return "Host unavailable" as const;
          entry.state = "claimed";
          this.runningRequestId = requestId;
          return { hash, request: { ...entry.request, ...entry.assignment } };
        });
        if (typeof claim !== "string") claimed = claim;
        // Reload publishes through this store, so admission must run after the mutation queue releases.
        result = typeof claim === "string" ? { status: "failed", reason: claim }
          : await (this.admitter?.(claim.request, secret, (phase) => {
            const entry = [...this.entries.values()].find((candidate) => candidate.request.requestId === requestId);
            if (entry !== undefined) entry.phase = phase;
            this.record(phase, claim.request);
          }, () => { completionRecorded = true; }) ?? Promise.resolve({ status: "failed" as const, reason: "Host unavailable" as const }));
      } catch { result = { status: "failed", reason: "Admission failed" }; }
      finally { this.runningRequestId = undefined; }
      await this.mutate(() => {
        // Publication precedes live reload effects and the record that revoke needs.
        // A credential conflict refuses the binding before publication.
        if (result.status === "failed" && result.refusal !== "Member credential conflict" && claimed !== undefined) {
          const admission = this.resolve(claimed.hash);
          if (admission.kind === "admitted" && admission.nodeId === claimed.request.nodeId) {
            result = completionRecorded && result.refusal === undefined
              ? { status: "admitted" }
              : { status: "incomplete", reason: "Host setup unconfirmed" };
          }
        }
        for (const [hash, entry] of this.entries) if (entry.request.requestId === requestId) {
          this.entries.delete(hash);
        }
      });
      this.report(`join ${result.status} requestId=${requestId}`);
      for (const listener of this.resultListeners) {
        try { listener({ type: "fleet.join.result", joinRequestId: requestId, ...result }); }
        catch { this.refuse("listener-error"); }
      }
    });
    this.admissionTail = run.catch(() => { this.refuse("admission-error"); });
    return run;
  }

  public submit(hash: string, frame: ConnectorJoinFrame, current: () => boolean = () => true): Promise<JoinSubmission> {
    return this.mutate(() => {
      if (!current()) return { kind: "join-refused" };
      const admission = this.resolve(hash);
      if (admission.kind !== "unknown") {
        this.entries.delete(hash);
        return { kind: admission.kind === "admitted" ? "already-admitted" : "join-refused" };
      }
      const now = this.clock.now();
      const machineName = frame.machineLabel ?? frame.machineName;
      if (this.entries.has(hash) && this.expired(this.entries.get(hash)!)) this.entries.delete(hash);
      const existing = this.entries.get(hash);
      if (existing !== undefined) {
        const identity = existing.request;
        if (identity.nodeId !== frame.nodeId || identity.os !== frame.os) return { kind: "join-refused" };
        if (existing.state === "approved") {
          existing.state = "queued";
          existing.phase = "queued";
          this.record("queued", identity);
          existing.lastAcceptedDialAt = now;
          return { kind: "approved", request: identity, phase: "queued" };
        }
        // Pending acknowledgements keep the member waiting without claiming approval twice.
        if (existing.state === "denied" || existing.state === "claimed" && identity.requestId !== this.runningRequestId) return { kind: "join-refused" };
        if (now - existing.lastAcceptedDialAt < 2_000) return { kind: "join-too-soon" };
        existing.lastAcceptedDialAt = now;
        if (existing.state === "waiting") existing.request = Object.freeze({ ...identity, machineName, lastSeen: new Date(now).toISOString() });
        return pendingSubmission(existing);
      }
      if (this.entries.size >= 8) return { kind: "join-queue-full" };
      const requestId = randomBytes(16).toString("hex");
      const request = Object.freeze({ requestId, nodeId: frame.nodeId, machineName, os: frame.os,
        comparisonValue: formatJoinComparisonValue(hash), firstSeen: new Date(now).toISOString(), lastSeen: new Date(now).toISOString() });
      this.entries.set(hash, { request, lastAcceptedDialAt: now, state: "waiting" });
      this.record("recorded", request);
      return { kind: "pending", request };
    });
  }

  public reconcile(): Promise<void> {
    return this.mutate(() => {
      for (const hash of this.entries.keys()) {
        const admission = this.resolve(hash);
        if (admission.kind === "revoked" || admission.kind === "admitted" && this.entries.get(hash)?.request.requestId !== this.runningRequestId) this.entries.delete(hash);
      }
    });
  }

  public seal(): Promise<void> {
    this.sealed = true;
    return this.mutate(() => {
      for (const entry of this.entries.values()) this.record("seal-cleared", entry.request);
      this.entries.clear();
    }, true);
  }

  public sweep(): Promise<void> {
    return this.mutate(() => {
      for (const [hash, entry] of this.entries) {
        if (this.expired(entry)) {
          this.entries.delete(hash);
          this.record("expired", entry.request);
        }
      }
      if (this.clock.now() - this.lastSummary >= 60_000 && this.refusals.size > 0) {
        this.report(`join refusals ${[...this.refusals].map(([reason, count]) => `${reason}=${count}`).join(" ")}`);
        this.refusals.clear();
        this.lastSummary = this.clock.now();
      }
    });
  }

  public startExpiry(): () => void {
    let stopped = false;
    let cancel: () => void;
    const arm = (): void => {
      cancel = this.clock.timer(() => {
        void this.sweep().finally(() => { if (!stopped) arm(); });
      }, 30_000);
    };
    arm();
    return () => { stopped = true; cancel(); };
  }

  private mutate<TResult>(operation: () => TResult, forceChange = false): Promise<TResult> {
    let committed: PendingJoinSnapshot | undefined;
    let committedListeners: readonly ((snapshot: PendingJoinSnapshot) => void)[] = [];
    const run = this.tail.then(() => {
      const before = this.snapshot().requests;
      const result = operation();
      const after = this.snapshot().requests;
      if (forceChange || before.length !== after.length || after.some((request, index) =>
        request.requestId !== before[index]?.requestId || request.machineName !== before[index]?.machineName)) {
        this.generation += 1;
        committed = this.snapshot();
        committedListeners = [...this.listeners];
      }
      return result;
    });
    this.tail = run.then(() => undefined, () => undefined);
    return this.tail.then(async () => {
      const result = await run;
      if (committed !== undefined) for (const listener of committedListeners) {
        if (this.listeners.has(listener)) this.deliver(listener, committed);
      }
      return result;
    });
  }

  private resolve(hash: string): MachineAdmission {
    try {
      return this.available() ? this.verifier.resolveHash(hash) : { kind: "unavailable" };
    } catch {
      this.refuse("verifier-error");
      return { kind: "unavailable" };
    }
  }

  private expired(entry: Entry): boolean {
    return entry.request.requestId !== this.runningRequestId && this.clock.now() - Date.parse(entry.request.firstSeen) > 600_000;
  }

  private available(): boolean {
    try { return !this.sealed && this.verifier.availability() === "available"; }
    catch { this.refuse("verifier-error"); return false; }
  }

  private deliver(listener: (snapshot: PendingJoinSnapshot) => void, snapshot: PendingJoinSnapshot): void {
    try { listener(snapshot); } catch { this.refuse("listener-error"); }
  }
  private record(action: string, request: PendingJoinRequest): void {
    this.report(`join ${action} requestId=${request.requestId} comparisonValue=${request.comparisonValue} nodeId=${request.nodeId}`);
  }
  private report(message: string): void {
    try { this.diagnostic(`${new Date(this.clock.now()).toISOString()} ${message}`); } catch { this.refuse("diagnostic-error"); }
  }
}
