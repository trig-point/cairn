import { writeFile } from "node:fs/promises";
import { gatewayCleanupPaths, type GatewayCleanupStatus } from "@cairn/contract/fleet";

export const fingerprint = "a".repeat(64);
export const cleanupIdentity = { pid: 8123, incarnation: "current-instance" };
export function gatewayCleanupStatus(overrides: Partial<GatewayCleanupStatus> = {}): GatewayCleanupStatus {
  const removal = { nodeId: "member", fingerprint, storeAbsent: true, liveRejected: true };
  return { version: 1, ...cleanupIdentity, gatewayNodeId: "gateway", generation: 8, admitted: ["gateway"], result: {
    expected: ["claude", "codex"], claude: { available: true, keys: [], cleanup: [removal] }, codex: { available: true, keys: [], cleanup: [removal] },
  }, ...overrides };
}
export async function publishGatewayCleanup(statePath: string, value: unknown, identity = cleanupIdentity): Promise<void> {
  const paths = gatewayCleanupPaths(statePath);
  await writeFile(paths.instance, JSON.stringify(identity), { mode: 0o600 });
  await writeFile(paths.status, JSON.stringify(value), { mode: 0o600 });
}
