import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";

export type GatewayKind = "claude" | "codex";

export const fields = {
  bindHost: "127.0.0.1",
  relayPort: 8424,
  claudePort: 3456,
  codexPort: 2455,
  teamClaudeCa: "model-gateway/teamclaude-ca.pem",
};

export const digest = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
type Definition = { path: string; text: string };
export type InstallRecord = {
  fleetModelGateway?: string; modelGateway?: unknown; tunnelDigest?: string;
  services: Record<string, { recorded: Definition[] | null; pending: Definition[] | null }>;
  pendingRestarts: string[];
};
type GatewayBlock = { mode: string; relayUrl: string; clientKeyPath: string;
  claude?: { port: number; caCertPath: string }; codex?: { port: number } };
export type Config = {
  daemon: { nodeId: string }; tunnel: { id?: string; relayHostname?: string };
  modelRelay?: { bindHost: string; port: number; gatewayNodeId: string; balancers: GatewayKind[] };
  connector: { paths: { stateRoot: string }; uplink: { credentialPath: string }; modelGateway?: GatewayBlock };
};

export const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;
export const gatewayPort = (kind: GatewayKind) => kind === "claude" ? fields.claudePort : fields.codexPort;

export async function readOptional(path: string): Promise<string | undefined> {
  try {
    assert.ok((await lstat(path)).isFile(), "Gateway input must be a regular file");
    return await readFile(path, "utf8");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; }
}

export async function readJson<Value>(path: string): Promise<Value> {
  const text = await readOptional(path);
  assert.ok(text !== undefined, "Installed Cairn file missing");
  try { return JSON.parse(text) as Value; }
  catch { throw new Error(`Invalid JSON in ${path}`); }
}

export const loadConfig = (path: string) => readJson<Config>(path);
export const loadRecord = (path: string) => readJson<InstallRecord>(path);

export function convertFields(config: Config, record: InstallRecord, nodeId: string, kind: GatewayKind, hostname: string): void {
  config.modelRelay = { bindHost: fields.bindHost, port: fields.relayPort, gatewayNodeId: nodeId, balancers: [kind] };
  config.tunnel.relayHostname = hostname;
  record.fleetModelGateway = "gateway";
}

export function ownLoginsFields(config: Config, record: InstallRecord): void {
  delete config.modelRelay;
  delete config.tunnel.relayHostname;
  delete config.connector.modelGateway;
  record.fleetModelGateway = "own-logins";
}

export function verifiedTunnel(text: string | undefined, expected: string | undefined): string {
  assert.ok(text !== undefined && digest(text) === expected, "Host tunnel differs from the install record");
  return text;
}

export function tunnelWithRelay(baseline: string, hostname: string): string {
  const last = "  - service: http_status:404\n";
  assert.ok(baseline.endsWith(last) && baseline.indexOf(last) === baseline.length - last.length, "Unrecognized baseline tunnel ingress");
  return baseline.slice(0, -last.length) + `  - hostname: ${JSON.stringify(hostname)}\n    service: http://${fields.bindHost}:${fields.relayPort}\n` + last;
}

export function repairTunnelDigest(record: InstallRecord, current: string, baseline: string, expected: string): void {
  assert.ok(current === baseline || current === expected, "Tunnel has unrelated edits");
  record.tunnelDigest = digest(current);
}
