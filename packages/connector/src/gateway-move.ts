import type { CairnConfig } from "@cairn/contract/config";
import { resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { readLocalLine } from "./local-socket.ts";
import { loadSpawnRelayKey, withSpawnRelayConnection } from "./spawn-relay-client.ts";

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
  const timeout = AbortSignal.timeout(ANSWER_MILLISECONDS);
  const limit = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const ended = new Promise<never>((_, reject) => {
    const end = (): void => reject(limit.reason as Error);
    if (limit.aborted) end(); else limit.addEventListener("abort", end, { once: true });
  });
  const ask = async (): Promise<GatewaysMovingAnswer> => {
    const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot);
    return await withSpawnRelayConnection(resolveSpawnRelaySocketPath(connector.paths.stateRoot), key, limit, async (socket) => {
      socket.write(`${JSON.stringify({ type: GATEWAYS_MOVING_REQUEST })}\n`);
      const reply: unknown = JSON.parse(await readLocalLine(socket, 4096, limit));
      const moving = typeof reply === "object" && reply !== null && "moving" in reply ? reply.moving : undefined;
      return moving === true ? "moving" : moving === false ? "not moving" : "no answer";
    });
  };
  try {
    // Loading the key takes no signal, so the whole question is raced against the limit.
    return await Promise.race([ended, ask()]);
  } catch (error: unknown) {
    onError(error);
    return "no answer";
  }
}
