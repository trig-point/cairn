import type { InstallRecord } from "./install-shared-types.ts";
import { DOCKER_ENGINE_ID_ARGS, validGatewayEngineId, type ModelGatewayContainerRecord, type ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { GatewayEngineReading, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { withinGatewayReadiness } from "./model-gateway-dashboard.ts";
import type { AdmissionClock } from "./admission-probe.ts";
import { WSL_HOLDER_START_MILLISECONDS } from "./outside-command-limits.ts";

type Run = ModelGatewayDockerAdapter["run"];

export function hasGatewayEngineEvidence(gateway: ModelGatewayInstallRecord | undefined): boolean {
  return gateway?.engineId !== undefined || gateway?.resources.some(entry => entry.kind === "container" && entry.containerId !== undefined) === true;
}

export function probeGatewayEngine(run: Run, clock: AdmissionClock, caller?: AbortSignal): Run {
  // WSL may have to start before Docker can answer.
  let remaining = WSL_HOLDER_START_MILLISECONDS;
  return (args, mode) => {
    const started = clock.now();
    return withinGatewayReadiness(clock, started + remaining, signal => run(args, mode, signal), false, caller)
      .catch((cause: unknown) => {
        caller?.throwIfAborted();
        return { exitCode: 127, stdout: "", stderr: "Docker did not answer", cause };
      }).finally(() => { remaining -= clock.now() - started; });
  };
}

export async function inspectLocalEngine(run: Run, gateway: ModelGatewayInstallRecord | undefined, signal?: AbortSignal,
  known?: { id: string | undefined }): Promise<GatewayEngineReading> {
  try {
    const reading = known === undefined ? await run(DOCKER_ENGINE_ID_ARGS, "capture", signal) : undefined;
    const id = reading === undefined ? known?.id : reading.exitCode === 0 ? reading.stdout.trim() : undefined;
    signal?.throwIfAborted();
    if (!validGatewayEngineId(id)) return { kind: "unavailable" };
    if (id === gateway?.engineId) return { kind: "local", id, proven: true };
    const ids = gateway?.resources.flatMap(entry => entry.kind === "container" && entry.containerId !== undefined ? [entry.containerId] : []) ?? [];
    if (ids.length === 0) return { kind: "local", id, proven: false };
    const listing = await run(["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"], "capture", signal);
    if (listing.exitCode !== 0) return { kind: "unavailable" };
    const found = new Set(listing.stdout.trim().split(/\r?\n/u));
    return { kind: "local", id, proven: ids.some(containerId => found.has(containerId)) };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { kind: "unavailable", cause: error };
  }
}

export async function readCreatedGatewayEngine(adapter: ModelGatewayDockerAdapter, resource: ModelGatewayContainerRecord,
  publicCaPath: string): Promise<Readonly<{ id: string | undefined }>> {
  const reading = await adapter.inspectEngine?.({ resources: [resource], publicCaPath });
  return { id: reading?.kind === "local" && reading.proven ? reading.id : undefined };
}

export async function saveGatewayEngine(record: InstallRecord, reading: GatewayEngineReading | undefined,
  persist: (next: ModelGatewayInstallRecord) => Promise<void>): Promise<void> {
  const gateway = record.modelGateway;
  if (gateway === undefined || reading === undefined) return;
  const next = { ...gateway };
  if (reading.kind === "remote") delete next.engineId;
  else if (reading.kind === "local" && reading.proven) next.engineId = reading.id;
  if (next.engineId !== gateway.engineId) await persist(next);
}
