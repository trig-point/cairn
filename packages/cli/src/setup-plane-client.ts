import { SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SIDECAR_WEBSOCKET_PATH } from "@cairn/contract";
import { parseExistingConfig, resolveConfigFilePath, type CairnConfig } from "@cairn/contract/config";
import { machineSubprotocols, parseMachineCredential } from "@cairn/contract/fleet";
import type { PlaneEndpoint } from "@cairn/host-service/plane-client";
import { readProtectedText } from "./admission-files.ts";

/** Thrown where the config names no host credential, which is every machine but the host. */
export class NotHostError extends Error {}

export function hostPlaneCredentialPath({ daemon, sidecar }: CairnConfig): string {
  const self = sidecar.fleet?.machines.find(row => row.nodeId === daemon.nodeId);
  if (self === undefined) throw new NotHostError("Host fleet credential is missing.");
  return self.credentialPath;
}

export function hostPlaneEndpoint(
  { daemon, sidecar }: CairnConfig, configPath: string, credentialPath: string, credentialText: string,
): PlaneEndpoint {
  if (!["127.0.0.1", "::1"].includes(sidecar.bindHost) || sidecar.port === 0) throw new Error("Host sidecar must use loopback.");
  const origin = sidecar.allowedOrigins[0];
  const token = sidecar.authToken.reveal();
  if (origin === undefined || !token.trim()) throw new Error("Host sidecar authentication is missing.");
  const credential = parseMachineCredential(parsePlaneConfigJson(credentialText));
  if (credential.nodeId !== daemon.nodeId) throw new Error("Host fleet credential belongs to another machine.");
  const [, machineCredential] = machineSubprotocols(credential.secret);
  if (machineCredential === undefined) throw new Error("Host fleet credential is unavailable.");
  const host = sidecar.bindHost === "::1" ? "[::1]" : sidecar.bindHost;
  return {
    url: `ws://${host}:${sidecar.port}${SIDECAR_WEBSOCKET_PATH}`, origin,
    credentialFiles: [configPath, credentialPath], headers: { Origin: origin },
    protocols: [SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(token).toString("base64url"),
      machineCredential],
  };
}

/** The host's own connection, from files that only its user account can read. */
export async function loadHostPlaneEndpoint(environment: NodeJS.ProcessEnv, onWarning: (line: string) => void): Promise<PlaneEndpoint> {
  const configPath = resolveConfigFilePath(environment);
  // Route the host credential using the same bytes that passed the protected read.
  const configText = await readProtectedText(configPath);
  if (configText === undefined) throw new Error("Host configuration is unreadable.");
  const config = parseExistingConfig(configText, configPath, { environment, onWarning });
  const credentialPath = hostPlaneCredentialPath(config);
  const credentialText = await readProtectedText(credentialPath);
  if (credentialText === undefined) throw new Error("Host fleet credential is unreadable.");
  return hostPlaneEndpoint(config, configPath, credentialPath, credentialText);
}

export function parsePlaneConfigJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; }
  // eslint-disable-next-line preserve-caught-error -- Parsing diagnostics can contain credential text.
  catch { throw new Error("Host configuration or credential is malformed."); }
}
