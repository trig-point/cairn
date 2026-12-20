import { lookup } from "node:dns/promises";
import type { CairnConfig } from "@cairn/contract/config";

/** Resolves a hostname as the connector's relay dial does, rejecting with the resolver's error. */
export type RelayLookup = (hostname: string) => Promise<unknown>;

const systemRelayLookup: RelayLookup = (hostname) => lookup(hostname, { all: true });

/**
 * Names the relay hostname when this machine is the gateway machine and cannot resolve it. Its pool
 * then never reaches the relay, and every member's spawn is refused as gateway-offline (CAI-3165).
 */
export async function unresolvedRelayHostname(config: CairnConfig, relayLookup: RelayLookup = systemRelayLookup): Promise<string | undefined> {
  const gateway = config.connector?.modelGateway;
  if (gateway?.mode !== "gateway") return undefined;
  const hostname = new URL(gateway.relayUrl).hostname;
  try {
    await relayLookup(hostname);
    return undefined;
  } catch (error) {
    return `relay hostname ${hostname} does not resolve (${(error as NodeJS.ErrnoException).code ?? "no resolver code"})`;
  }
}
