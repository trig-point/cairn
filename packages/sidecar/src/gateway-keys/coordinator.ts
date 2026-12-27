import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import type {
  GatewayBalancerListing,
  GatewayKeyIssueActionPayload,
  GatewayKeyIssueActionResult,
  GatewayKeyReport,
  GatewayKeyStoreActionResult,
  GatewayKeysReconcileActionResult,
  GatewayCleanupPass,
  ModelBalancerId,
} from "@cairn/contract/fleet";
import type { GatewayPause } from "../gateway-pause.ts";
import { acceptsKey, GatewayKeyFailures, type GatewayKeyFailure } from "./failures.ts";

/*
 * Gateway key contract (CAI-2412). A key is known by its fingerprint, the SHA-256 of its value, and
 * nothing else: no counter, no order between stores. Every decision is made again on every pass
 * from two things read fresh, so a crash, a late write or a restart only delays the next pass.
 *
 * - What each machine reports, on every hello and heartbeat: its key file's fingerprint, or missing
 *   or unsafe.
 * - What the balancers hold, listed by the gateway machine on every pass.
 *
 * A pass names the admitted machines. The gateway machine deletes every key of a machine not among
 * them, then lists what is left. Claude and Codex are judged together. Gemini has its own
 * retry interval and replaces a member's previous entry after adoption of the new key.
 * A member whose legacy key still works keeps it until every balancer accepts the replacement.
 * The gateway retains an unadopted key for delivery retries.
 *
 * Passes run on a hello, a changed report, a registry change, a machine becoming ready, and every
 * PASS_INTERVAL; they never overlap. No key or fingerprint reaches a diagnostic.
 */

type GatewayKeyResults = {
  "gateway.key.issue": GatewayKeyIssueActionResult;
  "gateway.key.store": GatewayKeyStoreActionResult;
  "gateway.keys.reconcile": GatewayKeysReconcileActionResult;
};
type GatewayKeyPayloads = {
  "gateway.key.issue": GatewayKeyIssueActionPayload;
  "gateway.key.store": Readonly<{ key: string }>;
  "gateway.keys.reconcile": Readonly<{ admitted: readonly string[]; generation?: number }>;
};
export type GatewayKeyAction = keyof GatewayKeyResults;

/** A failure names a refusal code or a dispatch cause, never anything from the payload. */
export type GatewayKeyDispatchResult<TAction extends GatewayKeyAction> =
  | Readonly<{ kind: "ok"; result: GatewayKeyResults[TAction] }>
  /** `refused` marks an answer the machine itself sent; anything else never reached it or never came back. */
  /** `unsent`: it certainly never left this host. Any other failure may still be running over there. */
  | Readonly<{ kind: "failed"; reason: string; refused?: true; unsent?: true }>;

export type GatewayKeyDispatch = <TAction extends GatewayKeyAction>(
  nodeId: string,
  action: TAction,
  payload: GatewayKeyPayloads[TAction],
) => Promise<GatewayKeyDispatchResult<TAction>>;

export type GatewayKeyTimer = Readonly<{
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(timer: unknown): void;
  /** Monotonic milliseconds, for the issue interval. */
  now(): number;
}>;

export type GatewayKeyCoordinatorOptions = Readonly<{
  gatewayNodeId: string;
  /** The balancers this host is configured for, until the gateway machine first answers. */
  balancers?: readonly ModelBalancerId[] | undefined;
  dispatch: GatewayKeyDispatch;
  /** The committed registry's admitted node ids, or undefined while it is not loaded. */
  admittedNodeIds(): readonly string[] | undefined;
  admissionSnapshot?(): Readonly<{ generation: number; admitted: readonly string[] }> | undefined;
  /** Whether a machine's control leg can take an action now. */
  isReady(nodeId: string): boolean;
  timer: GatewayKeyTimer;
  onDiagnostic(message: string): void;
  onPass?(pass: GatewayCleanupPass): Promise<void>;
  /** Nothing is sent to the gateway machine while the gateways move. */
  pause?: Readonly<{ gate: GatewayPause; actionMilliseconds: number }> | undefined;
}>;

const PASS_INTERVAL_MILLISECONDS = 60_000;
const ISSUE_INTERVAL_MILLISECONDS = 60_000;
// Two intervals are three regular passes, which a restarting balancer does not fail through.
const LASTING_FAILURE_MILLISECONDS = 2 * PASS_INTERVAL_MILLISECONDS;

const MOVING = "gateways-moving";

function heldDispatch({ dispatch, pause }: GatewayKeyCoordinatorOptions): GatewayKeyDispatch {
  if (pause === undefined) return dispatch;
  return async (nodeId, action, payload) => {
    // Storing writes a machine's own key file, not a gateway.
    if (action === "gateway.key.store") return await dispatch(nodeId, action, payload);
    const held = await pause.gate.begin(action === "gateway.key.issue" ? "key-issue" : "key-pass", pause.actionMilliseconds);
    if (held === undefined) return { kind: "failed", reason: await pause.gate.moving() ? MOVING : "host-record-unreadable", unsent: true };
    let neverLeft: true | undefined;
    try {
      held.left();
      const sent = await dispatch(nodeId, action, payload);
      if (sent.kind !== "failed") return sent;
      neverLeft = sent.unsent;
      // The gateway machine's own record refuses with "busy" a send that crossed the start of a move.
      return sent.reason === "busy" && await pause.gate.moving() ? { ...sent, reason: MOVING } : sent;
    } finally { held.end(neverLeft); }
  };
}

/** Reconciles admitted machines against the legacy balancers and Gemini. */
export class GatewayKeyCoordinator {
  readonly #options: GatewayKeyCoordinatorOptions;
  /** Every send goes through here, so each one to the gateway machine has a hold of its own. */
  readonly #dispatch: GatewayKeyDispatch;
  readonly #reports = new Map<string, GatewayKeyReport>();
  readonly #failures: GatewayKeyFailures;
  readonly #issuing = new Set<string>();
  readonly #lastIssue = new Map<string, number>();
  readonly #geminiIssuing = new Set<string>();
  readonly #lastGeminiIssue = new Map<string, { at: number; fingerprint: string | undefined; recoveryAt?: number }>();
  #running: Promise<void> | undefined;
  #wanted = false;
  #periodic: unknown;
  #stopped = false;

  public constructor(options: GatewayKeyCoordinatorOptions) {
    this.#options = options;
    this.#dispatch = heldDispatch(options);
    this.#failures = new GatewayKeyFailures(options.balancers ?? []);
    this.#armPeriodicPass();
  }

  /** From a hello: what that machine reports, or undefined for a machine with no gateway. */
  public helloReceived(nodeId: string, report: GatewayKeyReport | undefined): void {
    if (report === undefined) this.#reports.delete(nodeId);
    else this.#reports.set(nodeId, report);
    this.requestPass();
  }

  /** From a heartbeat: a pass runs only when the report changed. */
  public reportReceived(nodeId: string, report: GatewayKeyReport): void {
    const previous = this.#reports.get(nodeId);
    this.#reports.set(nodeId, report);
    if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(report)) this.requestPass();
  }

  /** A machine's control leg can take actions now, so a key it needs can be delivered. */
  public machineReady(): void {
    this.requestPass();
  }

  public registryChanged(): void {
    this.requestPass();
  }

  /** The balancers that have failed long enough to show. */
  public failures(): GatewayKeyFailure[] | undefined {
    return this.#failures.lasting(this.#options.gatewayNodeId, this.#options.timer.now(), LASTING_FAILURE_MILLISECONDS);
  }

  public stop(): void {
    this.#stopped = true;
    if (this.#periodic !== undefined) this.#options.timer.clearTimeout(this.#periodic);
    this.#periodic = undefined;
  }

  /** Coalesces: a pass asked for while one runs runs once more after it. */
  public requestPass(): void {
    if (this.#stopped) return;
    this.#wanted = true;
    if (this.#running !== undefined) return;
    this.#running = this.#passLoop().finally(() => {
      this.#running = undefined;
      if (this.#wanted) this.requestPass();
    });
  }

  async #passLoop(): Promise<void> {
    while (this.#wanted && !this.#stopped) {
      this.#wanted = false;
      try { await this.#pass(); }
      catch (error: unknown) { this.#options.onDiagnostic(`gateway key pass failed (${String(error)}); the next pass retries`); }
    }
  }

  #armPeriodicPass(): void {
    this.#periodic = this.#options.timer.setTimeout(() => {
      if (this.#stopped) return;
      this.requestPass();
      this.#armPeriodicPass();
    }, PASS_INTERVAL_MILLISECONDS);
  }

  async #pass(): Promise<void> {
    const gateway = this.#options.gatewayNodeId;
    const snapshot = this.#options.admissionSnapshot?.();
    const admitted = this.#options.admissionSnapshot === undefined ? this.#options.admittedNodeIds() : snapshot?.admitted;
    // A registry that is unread, empty or missing the gateway itself would read as "delete everything".
    if (admitted === undefined || !admitted.includes(gateway)) {
      this.#options.onDiagnostic("gateway key pass skipped: the registry does not name the gateway machine");
      this.#failures.skipped();
      return;
    }
    for (const nodeId of this.#lastGeminiIssue.keys()) if (!admitted.includes(nodeId)) this.#lastGeminiIssue.delete(nodeId);
    if (!this.#options.isReady(gateway)) {
      this.#failures.unlisted("no-answer", admitted, this.#readyReports(admitted), this.#options.timer.now());
      return;
    }
    const listed = await this.#dispatch(gateway, "gateway.keys.reconcile", { admitted: [...admitted], ...(snapshot === undefined ? {} : { generation: snapshot.generation }) });
    if (listed.kind === "failed") {
      if (listed.reason === MOVING) { this.#failures.skipped(); return; }
      this.#options.onDiagnostic(`gateway key pass incomplete (${listed.reason}); the next pass retries`);
      this.#failures.unlisted(listed.refused === true ? "refused" : "no-answer", admitted, this.#readyReports(admitted), this.#options.timer.now());
      return;
    }
    this.#failures.answered(listed.result, admitted, this.#readyReports(admitted), this.#options.timer.now());
    if (snapshot !== undefined && !this.#stopped) {
      try { await this.#options.onPass?.({ ...snapshot, result: listed.result }); }
      catch (error) { this.#options.onDiagnostic(`Gateway cleanup status unavailable: ${String(error)}; restore sidecar state access`); }
    }
    for (const nodeId of admitted) this.#judge(nodeId, listed.result);
  }

  #readyReports(admitted: readonly string[]): Map<string, GatewayKeyReport> {
    return new Map(admitted.flatMap((nodeId) => {
      const report = this.#reports.get(nodeId);
      return report !== undefined && this.#options.isReady(nodeId) ? [[nodeId, report] as const] : [];
    }));
  }

  #judge(nodeId: string, listing: GatewayKeysReconcileActionResult): void {
    const report = this.#reports.get(nodeId);
    if (report === undefined) return;
    if (report.state === "unsafe") {
      this.#options.onDiagnostic(`gateway key file on ${nodeId} is unsafe; fix its owner and mode`);
      return;
    }
    const served = [listing.claude, listing.codex].filter((balancer): balancer is GatewayBalancerListing => balancer !== undefined);
    const accepts = (balancer: GatewayBalancerListing): boolean => acceptsKey(balancer, nodeId, report);
    const mixed = served.length > 0;
    const legacyReady = mixed && served.every((balancer) => balancer.available);
    const needsLegacy = legacyReady && !served.every(accepts);
    const needsGemini = listing.gemini?.available === true && !accepts(listing.gemini);
    if (!this.#options.isReady(nodeId) || this.#issuing.has(nodeId)) return;
    const fingerprint = report.state === "present" ? report.fingerprint : undefined;
    const now = this.#options.timer.now();
    const last = this.#lastGeminiIssue.get(nodeId);
    const recovery = mixed && last?.recoveryAt !== undefined && last.fingerprint === fingerprint;
    const canRecover = recovery && needsGemini && legacyReady;
    if (needsLegacy || canRecover) {
      const lastLegacy = this.#lastIssue.get(nodeId) ?? -Infinity;
      const lastAttempt = needsLegacy ? lastLegacy : Math.max(lastLegacy, last?.recoveryAt ?? -Infinity);
      if (now - lastAttempt >= ISSUE_INTERVAL_MILLISECONDS) {
        this.#startIssue(nodeId, fingerprint, needsLegacy ? "legacy" : "recovery", mixed);
      }
      return;
    }
    if (needsGemini && !recovery && !this.#geminiIssuing.has(nodeId) &&
      (last === undefined || last.fingerprint !== fingerprint || now - last.at >= ISSUE_INTERVAL_MILLISECONDS)) {
      this.#startIssue(nodeId, fingerprint, "gemini", mixed);
    }
  }

  #startIssue(nodeId: string, fingerprint: string | undefined, mode: "legacy" | "gemini" | "recovery", mixed: boolean): void {
    this.#issue(nodeId, fingerprint, mode, mixed).catch((error: unknown) => {
      this.#options.onDiagnostic(`gateway key for ${nodeId} not delivered (${String(error)}); the next pass retries`);
    });
  }

  #dispatchIssue(nodeId: string, inUseFingerprint: string | undefined, only?: "gemini"): Promise<GatewayKeyDispatchResult<"gateway.key.issue">> {
    return this.#dispatch(this.#options.gatewayNodeId, "gateway.key.issue", { nodeId,
      ...(inUseFingerprint === undefined ? {} : { inUseFingerprint }), ...(only === undefined ? {} : { only }) });
  }

  async #enrollReplacement(nodeId: string, key: string, reportedFingerprint: string | undefined): Promise<boolean> {
    if (!this.#canDeliver(nodeId)) return false;
    const reportMatches = () => {
      const report = this.#reports.get(nodeId);
      return report?.state === "present" && report.fingerprint === reportedFingerprint;
    };
    const enrolled = reportMatches() ? await this.#dispatchIssue(nodeId, machineSecretHash(key), "gemini") : undefined;
    if (enrolled?.kind === "ok" && enrolled.result.key === key && reportMatches()) return true;
    const reason = enrolled?.kind === "failed" ? enrolled.reason
      : reportMatches() ? "gateway-key-not-accepted" : "gateway-key-report-changed";
    this.#options.onDiagnostic(`Gemini recovery for ${nodeId} deferred (${reason})`);
    return false;
  }

  #canDeliver(nodeId: string): boolean {
    return !this.#stopped && this.#options.admittedNodeIds()?.includes(nodeId) === true;
  }

  #requestPassAfterIssue(nodeId: string, mode: "legacy" | "gemini" | "recovery", fingerprint: string | undefined): void {
    const report = this.#reports.get(nodeId);
    if (mode === "recovery" || (mode === "gemini" && report?.state === "present" && report.fingerprint !== fingerprint)) this.requestPass();
  }

  async #issue(nodeId: string, inUseFingerprint: string | undefined, mode: "legacy" | "gemini" | "recovery", mixed: boolean): Promise<void> {
    const only = mode === "gemini" ? mode : undefined;
    const issuing = only === "gemini" ? this.#geminiIssuing : this.#issuing;
    const legacyIssue = this.#lastIssue.get(nodeId);
    const at = this.#options.timer.now();
    issuing.add(nodeId);
    if (only === "gemini") this.#lastGeminiIssue.set(nodeId, { at, fingerprint: inUseFingerprint });
    else if (mode === "recovery") this.#lastGeminiIssue.set(nodeId, { at, fingerprint: inUseFingerprint, recoveryAt: at });
    else this.#lastIssue.set(nodeId, at);
    try {
      const issued = await this.#dispatchIssue(nodeId, inUseFingerprint, only);
      if (issued.kind === "failed") {
        if (only === "gemini" && mixed && inUseFingerprint !== undefined && issued.reason === "gateway-key-unwritable") {
          this.#lastGeminiIssue.set(nodeId, { at, fingerprint: inUseFingerprint, recoveryAt: -Infinity });
          this.requestPass();
          return;
        }
        this.#options.onDiagnostic(`gateway key for ${nodeId} not issued (${issued.reason}); the next pass retries`);
        return;
      }
      const { key } = issued.result;
      const report = this.#reports.get(nodeId);
      const current = report?.state === "present" ? report.fingerprint : undefined;
      if (machineSecretHash(key) === current) return;
      if (only === "gemini" && (current !== inUseFingerprint || this.#issuing.has(nodeId) || this.#lastIssue.get(nodeId) !== legacyIssue)) return;
      if (only === "gemini" && mixed && current !== undefined) return;
      if (mode === "recovery" && !await this.#enrollReplacement(nodeId, key, inUseFingerprint)) return;
      if (!this.#canDeliver(nodeId)) return;
      const stored = await this.#dispatch(nodeId, "gateway.key.store", { key });
      if (stored.kind === "failed") this.#options.onDiagnostic(`gateway key for ${nodeId} not stored (${stored.reason}); the next pass retries`);
    } finally {
      issuing.delete(nodeId);
      this.#requestPassAfterIssue(nodeId, mode, inUseFingerprint);
    }
  }
}
