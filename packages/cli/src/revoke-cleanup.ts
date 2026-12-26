import { gatewayCleanupPaths, MODEL_BALANCER_IDS, parseGatewayCleanupStatus, parseGatewayInstance, type GatewayCleanupStatus, type ModelBalancerId } from "@cairn/contract/fleet";
import { withWindowsScriptSignal } from "@cairn/host-service";
import { readProtectedText } from "./admission-files.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import type { OwnedSidecar } from "./admission-service.ts";

type CleanupInputs = {
  statePath: string; gatewayNodeId: string; nodeId: string; generation: number; admittedCount: number;
  balancers: readonly ModelBalancerId[]; restartedPid?: number;
  inspect: () => Promise<OwnedSidecar>; clock?: AdmissionClock; signal?: AbortSignal; waitMilliseconds?: number;
};
export async function waitForRevokeCleanup(inputs: CleanupInputs): Promise<{ confirmed: boolean; reason?: string }> {
  const clock = inputs.clock ?? admissionClock;
  // Allow time to reconnect, finish queued work and make a pass.
  const budget = inputs.waitMilliseconds ?? (inputs.admittedCount + 2) * 50_000 + 60_000;
  const deadline = clock.now() + budget;
  const abort = new AbortController();
  const interrupted = () => abort.abort();
  const cancel = budget === 0 ? () => {} : clock.schedule(interrupted, budget);
  inputs.signal?.addEventListener("abort", interrupted, { once: true });
  if (inputs.signal?.aborted) abort.abort();
  let remaining = "No cleanup receipt verified";
  const paths = gatewayCleanupPaths(inputs.statePath);
  const expired = () => abort.signal.aborted || budget !== 0 && clock.now() >= deadline;
  try {
    if (abort.signal.aborted) return unconfirmed();
    const stopped = new Promise<{ confirmed: boolean; reason?: string }>((resolve) => {
      abort.signal.addEventListener("abort", () => resolve(unconfirmed()), { once: true });
    });
    return await Promise.race([stopped, withWindowsScriptSignal(abort.signal, poll)]);
  } finally { abort.abort(); cancel(); inputs.signal?.removeEventListener("abort", interrupted); }

  function unconfirmed() {
    return { confirmed: false, reason: remaining.startsWith("No gateway key observed") ? remaining : `Cleanup unconfirmed: ${remaining}` };
  }
  async function poll() {
    while (!expired()) {
      try {
        const service = await inputs.inspect();
        const identity = await readEvidence(paths.instance, "Sidecar instance", parseGatewayInstance);
        const text = await readProtectedText(paths.status);
        const current = await inputs.inspect();
        if (expired()) break;
        assertCurrentInstance(service, current, identity, inputs);
        const status = text === undefined ? undefined : parseEvidence(text, "Cleanup status", parseGatewayCleanupStatus);
        assertCurrentPass(identity, status, inputs);
        const failure = assessPass(status, inputs);
        if (failure === undefined) return { confirmed: true };
        remaining = failure.reason;
        if (failure.terminal) break;
      } catch (error) {
        if (expired()) break;
        remaining = error instanceof Error ? error.message : "Cleanup evidence unreadable";
      }
      if (budget === 0 || expired()) break;
      await clock.wait(Math.min(500, deadline - clock.now()), abort.signal);
    }
    return unconfirmed();
  }
}

function assertCurrentInstance(service: OwnedSidecar, current: OwnedSidecar, identity: ReturnType<typeof parseGatewayInstance>, inputs: CleanupInputs): void {
  if (!service.running || !service.loaded || !current.running || !current.loaded) throw new Error("Sidecar unavailable");
  if (current.pid !== service.pid || service.pid !== identity.pid || inputs.restartedPid !== undefined && current.pid !== inputs.restartedPid) throw new Error("Sidecar service and instance disagree or changed");
}
function assertCurrentPass(identity: ReturnType<typeof parseGatewayInstance>, status: GatewayCleanupStatus | undefined, inputs: CleanupInputs): asserts status is GatewayCleanupStatus {
  if (status === undefined || status.pid !== identity.pid || status.incarnation !== identity.incarnation || status.generation < inputs.generation) {
    throw new Error(inputs.restartedPid === undefined ? "Sidecar has recorded no current key pass"
      : `the restarted sidecar has recorded no key pass; check gateway machine ${inputs.gatewayNodeId}`);
  }
  if (status.gatewayNodeId !== inputs.gatewayNodeId) throw new Error("Gateway identity changed");
  if (status.admitted.includes(inputs.nodeId) || !status.admitted.includes(inputs.gatewayNodeId)) throw new Error("Cleanup membership changed");
}

async function readEvidence<Value>(path: string, label: string, parse: (text: string) => Value): Promise<Value> {
  const text = await readProtectedText(path);
  if (text === undefined) throw new Error(`${label} file missing`);
  return parseEvidence(text, label, parse);
}
function parseEvidence<Value>(text: string, label: string, parse: (text: string) => Value): Value {
  try { return parse(text); }
  catch (error) { throw new Error(`${label} invalid: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
}

function assessPass(status: GatewayCleanupStatus, { nodeId, balancers }: CleanupInputs): { reason: string; terminal: boolean } | undefined {
  const { result } = status;
  const { expected } = result;
  if (expected === undefined) return { reason: "Expected balancers missing", terminal: false };
  const missing = balancers.find((balancer) => !expected.includes(balancer));
  if (missing !== undefined) return { reason: `${missing} missing from expected balancers`, terminal: true };
  const extra = MODEL_BALANCER_IDS.find((balancer) => result[balancer] !== undefined && !expected.includes(balancer));
  if (extra !== undefined) return { reason: `${extra} missing from expected balancers`, terminal: false };
  const rawMissing = expected.find((balancer) => result[balancer]?.cleanup?.some((entry) => entry.nodeId === nodeId && entry.reason === "raw-key-unavailable"));
  if (rawMissing !== undefined) return { reason: `${rawMissing}: raw-key-unavailable`, terminal: true };
  const known = expected.flatMap((balancer) => {
    const listing = result[balancer];
    return [...(listing?.cleanup ?? []), ...(listing?.available ? listing.keys : [])];
  }).filter((entry) => entry.nodeId === nodeId);
  const unreadable = expected.flatMap((balancer) => {
    const listing = result[balancer];
    return listing?.available !== true || listing.failure !== undefined ? [`${balancer} unreadable (${listing?.failure ?? "live listing unavailable"})`] : [];
  });
  if (known.length === 0) {
    return unreadable.length > 0 ? { reason: unreadable.join(", "), terminal: false }
      : { reason: `No gateway key observed for ${nodeId}${expected.includes("gemini") ? " (Gemini cleanup unconfirmed)" : ""}`, terminal: true };
  }
  const fingerprints = [...new Set(known.map((entry) => entry.fingerprint))];
  const failures = expected.flatMap((balancer) => {
    const listing = result[balancer];
    const target = listing?.cleanup?.filter((entry) => entry.nodeId === nodeId) ?? [];
    return fingerprints.filter((fingerprint) => listing?.available !== true || listing.failure !== undefined
      || listing.keys.some((entry) => entry.nodeId === nodeId && entry.fingerprint === fingerprint)
      || !target.some((entry) => entry.fingerprint === fingerprint && entry.storeAbsent && entry.liveRejected && entry.reason === undefined)
      || target.some((entry) => entry.fingerprint === fingerprint && (!entry.storeAbsent || !entry.liveRejected || entry.reason !== undefined)))
      .map((fingerprint) => `${balancer} ${fingerprint}: ${listing?.failure ?? (listing?.available !== true ? "live listing unavailable" : listing.keys.some((entry) => entry.nodeId === nodeId && entry.fingerprint === fingerprint) ? "still listed" : target.find((entry) => entry.fingerprint === fingerprint && entry.reason !== undefined)?.reason ?? "removal unconfirmed")}`);
  });
  return failures.length === 0 ? undefined : { reason: failures.join(", "), terminal: false };
}
