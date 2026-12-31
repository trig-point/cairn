import { isDeepStrictEqual } from "node:util";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { gatewayRestartAttemptSchema, gatewayRestartPath, permitsGatewayStep, readGatewayRestart, type GatewayRestartState } from "@cairn/contract/host-move";
import { configuredNodeId, readRecordEntries } from "@cairn/contract/host-record";
import { recordedLaunchCommand, recordedProgramArguments, GATEWAY_RESTART_WORKER, type ServiceManager, type ServiceSpec, type ServiceTarget } from "@cairn/host-service";
import type { GatewayRoleRestart } from "./gateway-role-restart.ts";

type Options = Readonly<{
  environment: ConfigEnvironment; writes: ConfigWriteOperations | undefined; manager: ServiceManager; target: ServiceTarget;
}>;

function stepReason(error: unknown): string {
  return ((error instanceof Error ? error.message || error.name : String(error)) || "Gateway restart failed.").slice(0, 1_000);
}

async function save(state: GatewayRestartState, { environment, writes }: Options): Promise<void> {
  const path = gatewayRestartPath(environment);
  await writeConfigFileAtomically(path, `${JSON.stringify(state)}\n`, { replaceExisting: true, flushFolder: true }, writes);
  if (!isDeepStrictEqual(await readGatewayRestart(environment), state)) throw new Error("The gateway restart state did not read back.");
}

async function current(attempt: GatewayRestartState["attempt"], environment: ConfigEnvironment): Promise<boolean> {
  return attempt.expiresAt > Date.now() && permitsGatewayStep(attempt.request, await configuredNodeId(environment), await readRecordEntries(environment));
}

function readAttempt(payload: string): GatewayRestartState["attempt"] {
  return gatewayRestartAttemptSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
}

export async function registerGatewayRestart(payload: string, options: Options, spec: ServiceSpec): Promise<void> {
  const attempt = readAttempt(payload);
  const { environment, manager, target } = options;
  if (!await current(attempt, environment)) throw new Error("The gateway restart is no longer current.");
  const saved = await readGatewayRestart(environment);
  if (saved !== undefined && isDeepStrictEqual(saved.attempt.request, attempt.request)) throw new Error("The gateway restart was already dispatched.");
  if ((await manager.inspect(target)).status !== "absent") throw new Error("A gateway restart job is still registered.");
  await save({ version: 1, attempt, result: { status: "running" } }, options);
  const registered = await manager.register(spec);
  if (registered.outcome !== "registered") {
    const reason = registered.outcome === "failed" || registered.outcome === "refused" ? stepReason(registered.message) : "The gateway restart job was not registered.";
    await save({ version: 1, attempt, result: { status: "failed", reason } }, options);
    throw new Error(reason);
  }
}

export async function runGatewayRestart(payload: string, options: Options, restart: () => Promise<GatewayRoleRestart>): Promise<void> {
  const attempt = readAttempt(payload);
  const { environment, manager, target } = options;
  const owned = await manager.inspect(target);
  const command = owned.status !== "present" ? undefined : target.kind === "launchd"
    ? recordedProgramArguments(owned.definitions, target.kind) : recordedLaunchCommand(owned.definitions, target.kind);
  if (!isDeepStrictEqual(command?.slice(2), ["role-move", GATEWAY_RESTART_WORKER, payload])) {
    throw new Error("The gateway restart job no longer matches.");
  }
  const state = await readGatewayRestart(environment);
  if (state !== undefined && isDeepStrictEqual(state.attempt, attempt) && state.result.status === "running") {
    const result = await Promise.resolve().then(async (): Promise<GatewayRestartState["result"]> => {
      if (!await current(attempt, environment)) return { status: "failed", reason: "The gateway restart is no longer current." };
      const result = await restart();
      return result.status === "running" ? { status: "done" } : { status: "failed", reason: stepReason(result.reason) };
    }).catch((error: unknown) => ({ status: "failed" as const, reason: stepReason(error) }));
    await save({ ...state, result }, options);
  }
  const removed = await manager.removeSelf?.(target);
  if (removed?.outcome !== "removed") {
    throw new Error(removed?.outcome === "failed" || removed?.outcome === "refused" ? removed.message : "Could not remove the gateway restart job.");
  }
}
