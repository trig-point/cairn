import type { GatewayKeyActions } from "../../src/model-gateway/key-actions.ts";

export const KEY = "fixture-key:0001:placeholder";
export const PRINT = "a".repeat(64);
type Recorded = { stored: string[]; issued: string[]; inUse: Array<string | undefined>; reconciled: Array<readonly string[]> };

export function fakeKeys(role: "gateway" | "client" = "client", behaviour: Partial<GatewayKeyActions> = {}): Readonly<{ keys: GatewayKeyActions; recorded: Recorded }> {
  const recorded: Recorded = { stored: [], issued: [], inUse: [], reconciled: [] };
  const keys: GatewayKeyActions = {
    stop: () => Promise.resolve(),
    serves: (action) => action === "gateway.key.store" || role === "gateway",
    keyReport: () => ({ state: "missing" }),
    issue: async (nodeId, inUseFingerprint) => {
      recorded.issued.push(nodeId);
      recorded.inUse.push(inUseFingerprint);
      return await Promise.resolve({ kind: "ok", value: KEY });
    },
    store: async (key) => {
      recorded.stored.push(key);
      return await Promise.resolve(PRINT);
    },
    reconcile: async (admitted) => {
      recorded.reconciled.push(admitted);
      return await Promise.resolve({ kind: "ok", value: { claude: { available: false }, codex: { available: true, keys: [{ nodeId: "gateway", fingerprint: PRINT, accepted: true }] } } });
    },
    ...behaviour,
  };
  return { keys, recorded };
}
