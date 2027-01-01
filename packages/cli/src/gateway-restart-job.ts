import { isDeepStrictEqual } from "node:util";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { gatewayRestartAttemptSchema, gatewayRestartPath, permitsGatewayStep, readGatewayRestart, readGatewayRestartFile, type GatewayRestartFile, type GatewayRestartState } from "@cairn/contract/host-move";
import { configuredNodeId, readRecordEntries, UnreadableHostFile } from "@cairn/contract/host-record";
import { resolveInstallLockPath } from "@cairn/contract/install-config";
import { describeLockRefusal, protectInstallLock, tryTakeRunLock, recordedLaunchCommand, recordedProgramArguments, GATEWAY_RESTART_BUSY_EXIT, GATEWAY_RESTART_QUEUED_EXIT, GATEWAY_RESTART_STALE_EXIT, GATEWAY_RESTART_WORKER, type ServiceInspection, type ServiceManager, type ServiceSpec, type ServiceTarget } from "@cairn/host-service";
import { removeOwnedMoveJob } from "./role-move-start.ts";
import type { GatewayRoleRestart } from "./gateway-role-restart.ts";

type Options = Readonly<{
  environment: ConfigEnvironment; writes: ConfigWriteOperations | undefined; manager: ServiceManager; target: ServiceTarget; launchers: string;
}>;

export function stepReason(error: unknown): string {
  return ((error instanceof Error ? error.message || error.name : String(error)) || "Gateway restart failed.").slice(0, 1_000);
}

async function save(state: GatewayRestartFile, { environment, writes }: Pick<Options, "environment" | "writes">): Promise<void> {
  const path = gatewayRestartPath(environment);
  await writeConfigFileAtomically(path, `${JSON.stringify(state)}\n`, { replaceExisting: true, flushFolder: true }, writes);
  if (!isDeepStrictEqual(await readGatewayRestartFile(environment), state)) throw new Error("The gateway restart state did not read back.");
}

async function current(attempt: GatewayRestartState["attempt"], environment: ConfigEnvironment): Promise<boolean> {
  return attempt.expiresAt > Date.now() && permitsGatewayStep(attempt.request, await configuredNodeId(environment), await readRecordEntries(environment));
}
function readAttempt(payload: string): GatewayRestartState["attempt"] {
  return gatewayRestartAttemptSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
}

export async function withGatewayRestartLock(environment: ConfigEnvironment, work: () => Promise<number>, busy?: (command: string) => void): Promise<number> {
  const path = resolveInstallLockPath(environment);
  const held = await tryTakeRunLock(path, "ending a gateway restart");
  if (held.kind === "busy") {
    busy?.(held.holder?.command ?? "Another command");
    return GATEWAY_RESTART_BUSY_EXIT;
  }
  if (held.kind !== "held") throw new Error(describeLockRefusal(held));
  try { await protectInstallLock(path); return await work(); }
  finally { held.lock.release(); }
}

async function failAttempt(state: GatewayRestartState, reason: string, options: Options): Promise<void> {
  const removed = await removeOwnedMoveJob(options.manager, options.target, options.launchers);
  if (!removed.ok) throw new Error(removed.message);
  await save({ ...state, result: { status: "failed", reason } }, options);
}
function matchesJob(job: ServiceInspection, target: ServiceTarget, payload: string): boolean {
  if (job.status !== "present") return false;
  const command = target.kind === "launchd"
    ? recordedProgramArguments(job.definitions, target.kind) : recordedLaunchCommand(job.definitions, target.kind);
  return isDeepStrictEqual(command?.slice(2), ["role-move", GATEWAY_RESTART_WORKER, payload]);
}

export function reconcileGatewayRestart(payload: string, cancel: boolean, options: Options): Promise<number> {
  const attempt = readAttempt(payload);
  return withGatewayRestartLock(options.environment, async () => {
    const saved = await readGatewayRestart(options.environment);
    if (saved?.result.status !== "running" || !isDeepStrictEqual(saved.attempt, attempt)) return 0;
    const job = await options.manager.inspect(options.target);
    if (job.status === "unreadable") throw new Error(job.message);
    if (job.status === "present" && !matchesJob(job, options.target, payload)) throw new Error("The gateway restart job no longer matches.");
    if (!cancel && job.status === "present" && job.loaded && await current(attempt, options.environment)) return GATEWAY_RESTART_QUEUED_EXIT;
    if (!cancel) {
      if (job.status === "present") return GATEWAY_RESTART_STALE_EXIT;
      await save({ ...saved, result: { status: "failed", reason: "The gateway restart job cannot finish." } }, options);
    } else {
      await failAttempt(saved, "The gateway restart was stopped before it began.", options);
    }
    return 0;
  });
}

export async function markGatewayRestartEnded(environment: ConfigEnvironment, writes: ConfigWriteOperations | undefined, number?: number): Promise<boolean> {
  const endedThrough = number ?? (await readRecordEntries(environment)).findLast(({ role }) => role === "gateways")?.number;
  if (endedThrough === undefined) return false;
  const saved = await readGatewayRestartFile(environment).catch((error: unknown) => {
    if (error instanceof UnreadableHostFile) return error;
    throw error;
  });
  if (saved !== undefined && "endedThrough" in saved && saved.endedThrough >= endedThrough) return false;
  await save({ version: 1, endedThrough }, { environment, writes });
  return saved !== undefined && "attempt" in saved;
}

export async function registerGatewayRestart(payload: string, options: Options, spec: ServiceSpec): Promise<void> {
  const attempt = readAttempt(payload);
  const { environment, manager, target } = options;
  if (!await current(attempt, environment)) throw new Error("The gateway restart is no longer current.");
  const saved = await readGatewayRestartFile(environment);
  if (saved !== undefined && "endedThrough" in saved && attempt.request.number <= saved.endedThrough) {
    throw new Error("That gateway move was ended.");
  }
  const previous = saved !== undefined && "attempt" in saved ? saved.attempt.request : undefined;
  if (previous?.runStartedAt === attempt.request.runStartedAt && previous.number === attempt.request.number
    && previous.attempt >= attempt.request.attempt) throw new Error("The gateway restart was already dispatched.");
  if ((await manager.inspect(target)).status !== "absent") throw new Error("A gateway restart job is still registered.");
  const pending: GatewayRestartState = { version: 1, attempt, result: { status: "running" } };
  await save(pending, options);
  try {
    const registered = await manager.register(spec);
    if (registered.outcome === "registered") return;
    throw new Error(registered.outcome === "failed" || registered.outcome === "refused" ? registered.message : "The gateway restart job was not registered.");
  } catch (error) {
    await failAttempt(pending, stepReason(error), options);
    throw error;
  }
}

export async function runGatewayRestart(payload: string, options: Options, restart: () => Promise<GatewayRoleRestart>, onSelfRemoveStart: () => void): Promise<void> {
  const attempt = readAttempt(payload);
  const { environment, manager, target } = options;
  const owned = await manager.inspect(target);
  if (!matchesJob(owned, target, payload)) throw new Error("The gateway restart job no longer matches.");
  const state = await readGatewayRestart(environment);
  if (state !== undefined && isDeepStrictEqual(state.attempt, attempt) && state.result.status === "running") {
    const result = await Promise.resolve().then(async (): Promise<GatewayRestartState["result"]> => {
      if (!await current(attempt, environment)) return { status: "failed", reason: "The gateway restart is no longer current." };
      const result = await restart();
      return result.status === "running" ? { status: "done" } : { status: "failed", reason: stepReason(result.reason) };
    }).catch((error: unknown) => ({ status: "failed" as const, reason: stepReason(error) }));
    await save({ ...state, result }, options);
  }
  onSelfRemoveStart();
  const removed = await manager.removeSelf?.(target);
  if (removed?.outcome !== "removed") {
    throw new Error(removed?.outcome === "failed" || removed?.outcome === "refused" ? removed.message : "Could not remove the gateway restart job.");
  }
}
