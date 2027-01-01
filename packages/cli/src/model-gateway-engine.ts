import type { InstallRecord } from "./install-shared-types.ts";
import { DOCKER_ENGINE_ID_ARGS, validGatewayEngineId, type ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

export type GatewayEngineReading =
  | Readonly<{ kind: "remote" }>
  | Readonly<{ kind: "unavailable"; cause?: unknown }>
  | Readonly<{ kind: "local"; id: string; proven: boolean }>;

type Run = ModelGatewayDockerAdapter["run"];

export async function readLocalEngineId(run: Run, signal?: AbortSignal): Promise<string | undefined> {
  const result = await run(DOCKER_ENGINE_ID_ARGS, "capture", signal).catch(probeFailure);
  const id = result.stdout.trim();
  return result.exitCode === 0 && validGatewayEngineId(id) ? id : undefined;
}

function probeFailure(cause: unknown) {
  return { exitCode: 1, stdout: "", cause };
}

export async function inspectLocalEngine(run: Run, gateway: ModelGatewayInstallRecord | undefined, signal?: AbortSignal,
  known?: { id: string | undefined }): Promise<GatewayEngineReading> {
  try {
    const id = known === undefined ? await readLocalEngineId(run, signal) : known.id;
    signal?.throwIfAborted();
    if (id === undefined) return { kind: "unavailable" };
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

export async function saveGatewayEngine(record: InstallRecord, reading: GatewayEngineReading | undefined, persist: () => Promise<void>,
  first?: ModelGatewayInstallRecord, adopted = false): Promise<void> {
  const gateway = first === undefined ? record.modelGateway : { ...first, ...record.modelGateway };
  if (gateway === undefined || reading === undefined) return;
  const next = { ...gateway };
  if (reading.kind === "remote") delete next.engineId;
  else if (reading.kind === "local" && (reading.proven || adopted || gateway.resources.length === 0 && gateway.engineId === undefined)) next.engineId = reading.id;
  if (next.engineId === gateway.engineId) return;
  const previous = record.modelGateway;
  record.modelGateway = next;
  try { await persist(); }
  catch (error) {
    if (previous === undefined) delete record.modelGateway;
    else record.modelGateway = previous;
    throw error;
  }
}
