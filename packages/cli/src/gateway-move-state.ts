import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveFleetStatePath, withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { gatewayMoveStateSchema, type GatewayMoveState, type GatewayMoveStateIdentity } from "@cairn/contract/gateway-move-state";
import { readHostFile } from "@cairn/contract/host-record";
import { GATEWAY_MOVE_STATE_FILE } from "@cairn/contract/host-state-list";

export function resolveGatewayMoveStatePath(environment: NodeJS.ProcessEnv): string {
  return join(dirname(resolveFleetStatePath(undefined, withSystemHome(environment))), GATEWAY_MOVE_STATE_FILE);
}

type Location = Readonly<{ environment: NodeJS.ProcessEnv; move: GatewayMoveStateIdentity; operations?: ConfigWriteOperations }>;

async function readState(path: string, move: GatewayMoveStateIdentity) {
  const state = await readHostFile(path, gatewayMoveStateSchema);
  if (state !== undefined && (state.number !== move.number || state.recordAt !== move.recordAt || state.dockerHost !== move.dockerHost)) {
    throw new Error("Gateway recovery state belongs to a different move or Docker endpoint.");
  }
  return state;
}

/** Read back only state that can survive a restart, including a previous unconfirmed save. */
export async function readGatewayMoveState({ environment, move, operations }: Location): Promise<GatewayMoveState | undefined> {
  const path = resolveGatewayMoveStatePath(environment);
  const state = await readState(path, move);
  if (state === undefined) return undefined;
  await confirmConfigFileSurvives(path, operations);
  if (!isDeepStrictEqual(await readState(path, move), state)) throw new Error("Gateway recovery state changed during confirmation.");
  return state;
}

/** The caller supplies private write operations and holds the install lock through the Docker changes. */
export async function saveGatewayMoveState({ environment, move, operations }: Location & { operations: ConfigWriteOperations },
  recovery: Pick<GatewayMoveState, "held" | "unpacked" | "containers">): Promise<void> {
  const path = resolveGatewayMoveStatePath(environment);
  const state = gatewayMoveStateSchema.parse({ ...recovery, ...move, version: 1 });
  const text = `${JSON.stringify(state)}\n`;
  const previous = await readState(path, move);
  await writeConfigFileAtomically(path, text, { replaceExisting: previous !== undefined, flushFolder: true }, operations);
  if (!isDeepStrictEqual(await readState(path, move), gatewayMoveStateSchema.parse(JSON.parse(text)))) throw new Error("Gateway recovery state did not read back as written.");
}
