import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveFleetStatePath, withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { gatewayMoveStateSchema, type GatewayMoveState, type GatewayMoveStateIdentity } from "@cairn/contract/gateway-move-state";
import { readHostFile, removeHostFile } from "@cairn/contract/host-record";
import { GATEWAY_MOVE_STATE_FILE } from "@cairn/contract/host-state-list";

export function resolveGatewayMoveStatePath(environment: NodeJS.ProcessEnv): string {
  return join(dirname(resolveFleetStatePath(undefined, withSystemHome(environment))), GATEWAY_MOVE_STATE_FILE);
}

export type GatewayMoveStateLocation = Readonly<{ environment: NodeJS.ProcessEnv; move: GatewayMoveStateIdentity; operations?: ConfigWriteOperations }>;

async function readState(path: string, move: GatewayMoveStateIdentity, recover?: (state: GatewayMoveState) => Promise<void>, preparing = false) {
  const state = await readHostFile(path, gatewayMoveStateSchema);
  if (state !== undefined && (state.number !== move.number || state.recordAt !== move.recordAt || state.dockerHost !== move.dockerHost)) {
    if (recover !== undefined && state.number <= move.number && (state.number < move.number || preparing || Date.parse(state.recordAt) < Date.parse(move.recordAt))
      && state.triedImage !== undefined && state.held === undefined && state.packHelper === undefined
      && state.unpacked === undefined && state.containers === undefined) {
      if (!preparing || state.number !== move.number) await recover(state);
      return undefined;
    }
    throw new GatewayMoveStateMismatch("Gateway recovery state belongs to a different move or Docker endpoint.");
  }
  return state;
}

export class GatewayMoveStateMismatch extends Error {}

/** Read back only state that can survive a restart, including a previous unconfirmed save. */
export async function readGatewayMoveState({ environment, move, operations }: GatewayMoveStateLocation, recover?: (state: GatewayMoveState) => Promise<void>, preparing = false): Promise<GatewayMoveState | undefined> {
  const path = resolveGatewayMoveStatePath(environment);
  const state = await readState(path, move, recover, preparing);
  if (state === undefined) return undefined;
  await confirmConfigFileSurvives(path, operations);
  if (!isDeepStrictEqual(await readState(path, move), state)) throw new Error("Gateway recovery state changed during confirmation.");
  return state;
}

/** The caller supplies private write operations and holds the install lock through the Docker changes. */
export async function saveGatewayMoveState({ environment, move, operations }: GatewayMoveStateLocation & { operations: ConfigWriteOperations },
  recovery: Pick<GatewayMoveState, "held" | "packHelper" | "unpacked" | "containers" | "triedImage">): Promise<void> {
  const path = resolveGatewayMoveStatePath(environment);
  const state = gatewayMoveStateSchema.parse({ ...recovery, ...move, version: 1 });
  const text = `${JSON.stringify(state)}\n`;
  const previous = await readState(path, move);
  await writeConfigFileAtomically(path, text, { replaceExisting: previous !== undefined, flushFolder: true }, operations);
  if (!isDeepStrictEqual(await readState(path, move), gatewayMoveStateSchema.parse(JSON.parse(text)))) throw new Error("Gateway recovery state did not read back as written.");
}
export async function clearGatewayMoveState({ environment, move, operations }: GatewayMoveStateLocation): Promise<void> {
  const path = resolveGatewayMoveStatePath(environment);
  if (await readState(path, move) !== undefined) await removeHostFile(path);
  try { await stat(dirname(path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await confirmConfigFileSurvives(path, operations);
}
/** A stop signal is tied to a Docker container run even when the host record is unavailable. */
export async function readGatewayStopMarkers(environment: NodeJS.ProcessEnv, dockerHost: GatewayMoveStateIdentity["dockerHost"]) {
  const state = await readHostFile(resolveGatewayMoveStatePath(environment), gatewayMoveStateSchema);
  return new Map(state?.dockerHost === dockerHost ? state.held?.flatMap(({ id, stopping }) => stopping === undefined ? [] : [[id, stopping] as const]) : []);
}
