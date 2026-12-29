import { once } from "node:events";
import { connect } from "node:net";
import type { CairnConfig } from "@cairn/contract/config";
import { resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { readLocalLine } from "./local-socket.ts";
import { loadSpawnRelayKeyInOpenSession, withSpawnRelayConnection } from "./spawn-relay-client.ts";

export const GATEWAYS_MOVING_REQUEST = "gateways.moving";
/** A local answer: a connector that takes longer counts as none. */
const ANSWER_MILLISECONDS = 3_000;

export type GatewaysMovingAnswer = "moving" | "not moving" | "no answer";

/**
 * For a program outside the connector, which doesn't hear the host: this machine's connector says whether the gateways
 * move. Each caller decides what no answer means.
 */
export async function askGatewaysMoving(
  connector: NonNullable<CairnConfig["connector"]>, signal?: AbortSignal,
  /** Told why there is no answer: a connector that is down or older. */
  onError: (error: unknown) => void = () => undefined,
): Promise<GatewaysMovingAnswer> {
  const { moving } = await askConnector(connector, signal, onError);
  return moving === true ? "moving" : moving === false ? "not moving" : "no answer";
}

/** Whether the host says now that the gateways move. No answer, or a host that isn't connected, counts as no. */
export async function hostSaysGatewaysMove(connector: NonNullable<CairnConfig["connector"]>, signal?: AbortSignal): Promise<boolean | "move-unknown"> {
  const { hostSays } = await askConnector(connector, signal, () => undefined);
  return hostSays === "move-unknown" ? hostSays : hostSays === true;
}

/** Throws unless something listens there. */
async function requireListener(socketPath: string, signal: AbortSignal): Promise<void> {
  const socket = connect(socketPath);
  socket.on("error", () => undefined);
  try { await once(socket, "connect", { signal }); } finally { socket.destroy(); }
}

async function askConnector(connector: NonNullable<CairnConfig["connector"]>, signal: AbortSignal | undefined,
  onError: (error: unknown) => void): Promise<Readonly<{ moving?: unknown; hostSays?: unknown }>> {
  const timeout = AbortSignal.timeout(ANSWER_MILLISECONDS);
  const limit = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const ended = new Promise<never>((_, reject) => {
    const end = (): void => reject(limit.reason as Error);
    if (limit.aborted) end(); else limit.addEventListener("abort", end, { once: true });
  });
  const ask = async () => {
    const socketPath = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
    // Loading the key needs PowerShell on Windows, which is nothing to spend where no connector runs.
    await requireListener(socketPath, limit);
    const key = await loadSpawnRelayKeyInOpenSession(connector.uplink.credentialPath, connector.paths.stateRoot);
    return await withSpawnRelayConnection(socketPath, key, limit, async (socket) => {
      socket.write(`${JSON.stringify({ type: GATEWAYS_MOVING_REQUEST })}\n`);
      const reply: unknown = JSON.parse(await readLocalLine(socket, 4096, limit));
      return typeof reply === "object" && reply !== null ? reply : {};
    });
  };
  try {
    // Loading the key takes no signal, so the whole question is raced against the limit.
    return await Promise.race([ended, ask()]);
  } catch (error: unknown) {
    onError(error);
    return {};
  }
}
