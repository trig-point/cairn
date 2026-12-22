import { gatewayCleanupPaths, parseGatewayCleanupStatus, parseGatewayInstance, type GatewayCleanupStatus } from "@cairn/contract/fleet";
import { readProtectedText } from "./admission-files.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import type { OwnedSidecar } from "./admission-service.ts";

type CleanupInputs = {
  statePath: string; gatewayNodeId: string; nodeId: string; generation: number; admittedCount: number;
  inspect: () => Promise<OwnedSidecar>; clock?: AdmissionClock; signal?: AbortSignal; waitMilliseconds?: number;
};
export async function waitForRevokeCleanup(inputs: CleanupInputs): Promise<{ confirmed: boolean; reason?: string }> {
  const clock = inputs.clock ?? admissionClock;
  // One running pass and queued issues must finish before the requested pass can confirm cleanup.
  const budget = inputs.waitMilliseconds ?? (inputs.admittedCount + 2) * 50_000 + 60_000;
  const deadline = clock.now() + budget;
  const abort = new AbortController();
  const interrupted = () => abort.abort();
  const cancel = budget === 0 ? () => {} : clock.schedule(interrupted, budget);
  inputs.signal?.addEventListener("abort", interrupted, { once: true });
  if (inputs.signal?.aborted) abort.abort();
  let remaining = ["Cleanup verification interrupted"];
  const paths = gatewayCleanupPaths(inputs.statePath);
  try {
    while (!abort.signal.aborted) {
      try {
        const service = await inputs.inspect();
        const identity = await readEvidence(paths.instance, "Sidecar instance", parseGatewayInstance);
        const status = await readEvidence(paths.status, "Cleanup status", parseGatewayCleanupStatus);
        const current = await inputs.inspect();
        assertCurrentPass(service, current, identity, status, inputs);
        remaining = unconfirmedKeys(status, inputs.nodeId);
        if (remaining.length === 0) return { confirmed: true };
      } catch (error) { remaining = [error instanceof Error ? error.message : "Cleanup evidence unreadable"]; }
      if (clock.now() >= deadline) break;
      await clock.wait(Math.min(500, deadline - clock.now()), abort.signal);
    }
    const reason = remaining.join(", ");
    return { confirmed: false, reason: reason.startsWith("No gateway key observed") ? reason : `Cleanup unconfirmed: ${reason}; run cairn revoke ${inputs.nodeId} --restart-sidecar` };
  } finally { abort.abort(); cancel(); inputs.signal?.removeEventListener("abort", interrupted); }
}

function assertCurrentPass(service: OwnedSidecar, current: OwnedSidecar, identity: ReturnType<typeof parseGatewayInstance>, status: GatewayCleanupStatus, inputs: CleanupInputs): void {
  if (!service.running || !service.loaded || !current.running || !current.loaded) throw new Error("Sidecar unavailable");
  if (current.pid !== service.pid || service.pid !== identity.pid || status.pid !== identity.pid || status.incarnation !== identity.incarnation) throw new Error("Sidecar instance changed");
  if (status.gatewayNodeId !== inputs.gatewayNodeId) throw new Error("Gateway identity changed");
  if (status.generation < inputs.generation) throw new Error("Stale cleanup generation");
  if (status.admitted.includes(inputs.nodeId) || !status.admitted.includes(inputs.gatewayNodeId)) throw new Error("Cleanup membership changed");
}

async function readEvidence<Value>(path: string, label: string, parse: (text: string) => Value): Promise<Value> {
  const text = await readProtectedText(path);
  if (text === undefined) throw new Error(`${label} file missing`);
  try { return parse(text); }
  catch (error) { throw new Error(`${label} invalid: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
}

function unconfirmedKeys(status: GatewayCleanupStatus, nodeId: string): string[] {
  const { result } = status;
  if (result.expected === undefined) return ["Expected balancers missing"];
  if (result.gemini !== undefined && !result.expected.includes("gemini")) return ["Gemini missing from expected balancers"];
  const known = [result.claude, result.codex, result.gemini].flatMap((listing) => [...(listing?.cleanup ?? []), ...(listing?.available ? listing.keys : [])]).filter((entry) => entry.nodeId === nodeId);
  const unreadable = result.expected.flatMap((balancer) => {
    const listing = result[balancer];
    return listing?.available !== true || listing.failure !== undefined ? [`${balancer} unreadable (${listing?.failure ?? "live listing unavailable"})`] : [];
  });
  if (known.length === 0) {
    return unreadable.length > 0 ? unreadable : [`No gateway key observed for ${nodeId}${result.expected.includes("gemini") ? " (Gemini cleanup unconfirmed)" : ""}: cairn revoke ${nodeId} --restart-sidecar`];
  }
  const fingerprints = [...new Set(known.map((entry) => entry.fingerprint))];
  return result.expected.flatMap((balancer) => {
    const listing = result[balancer];
    const target = listing?.cleanup?.filter((entry) => entry.nodeId === nodeId) ?? [];
    return fingerprints.filter((fingerprint) => listing?.available !== true || listing.failure !== undefined
      || listing.keys.some((entry) => entry.nodeId === nodeId && entry.fingerprint === fingerprint)
      || !target.some((entry) => entry.fingerprint === fingerprint && entry.storeAbsent && entry.liveRejected && entry.reason === undefined)
      || target.some((entry) => entry.fingerprint === fingerprint && (!entry.storeAbsent || !entry.liveRejected || entry.reason !== undefined)))
      .map((fingerprint) => `${balancer} ${fingerprint}: ${listing?.failure ?? (listing?.available !== true ? "live listing unavailable" : listing.keys.some((entry) => entry.nodeId === nodeId && entry.fingerprint === fingerprint) ? "still listed" : target.find((entry) => entry.fingerprint === fingerprint && entry.reason !== undefined)?.reason ?? "removal unconfirmed")}`);
  });
}
