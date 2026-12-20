import { createHash } from "node:crypto";

export function planeConfigDigest(text: string): string {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch { throw new Error("invalid-plane-config"); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("invalid-plane-config");
  const config = raw as Record<string, unknown>;
  delete config.notifications;
  // The relay's own settings must not restart the sidecar; admission publishes the gateway machine and balancers.
  const relay = config.modelRelay;
  delete config.modelRelay;
  if (typeof relay === "object" && relay !== null) {
    config.modelGatewayNode = (relay as Record<string, unknown>).gatewayNodeId;
    config.modelGatewayBalancers = (relay as Record<string, unknown>).balancers;
  }
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}
