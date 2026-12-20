import { readFileSync } from "node:fs";
import type { CairnConfig } from "@cairn/contract/config";
import { validatedGatewayCa } from "./gateway-ca.ts";

type ConnectorConfig = NonNullable<CairnConfig["connector"]>;

/**
 * On the gateway machine, the TeamClaude public CA its hello reports so the host can hand it to
 * every client. Undefined on every other machine. An unreadable or invalid CA sends none, and the host keeps the last one.
 */
export function gatewayCaReport(config: ConnectorConfig, read: (path: string) => string = (path) => readFileSync(path, "utf8")): (() => string | undefined) | undefined {
  const gateway = config.modelGateway;
  if (gateway?.mode !== "gateway" || gateway.claude === undefined) return undefined;
  const path = gateway.claude.caCertPath;
  return () => {
    let text: string;
    try { text = read(path); }
    catch { return undefined; }
    const reading = validatedGatewayCa(text);
    return reading.kind === "ok" ? reading.bundle : undefined;
  };
}
