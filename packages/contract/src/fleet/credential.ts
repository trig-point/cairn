import { SIDECAR_AUTH_SUBPROTOCOL } from "../protocol.ts";

export const MACHINE_TOKEN_SUBPROTOCOL_PREFIX = "cairn-machine.";
const MINIMUM_SECRET_BYTES = 16;

export type MachineCredential = Readonly<{
  nodeId: string;
  secret: string;
}>;

export class MachineCredentialError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MachineCredentialError";
  }
}

export function parseMachineCredential(value: unknown): MachineCredential {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MachineCredentialError("Machine credential must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const nodeId = record.nodeId;
  const secret = record.secret;
  if (typeof nodeId !== "string" || nodeId.length === 0) {
    throw new MachineCredentialError("Machine credential must carry a non-empty nodeId");
  }
  if (typeof secret !== "string" || utf8ByteLength(secret) < MINIMUM_SECRET_BYTES) {
    throw new MachineCredentialError(
      `Machine credential secret must be at least ${MINIMUM_SECRET_BYTES} bytes`,
    );
  }
  return { nodeId, secret };
}

/** The credential travels as a subprotocol, which keeps it out of proxy logs and referrers. */
export function machineSubprotocols(secret: string): readonly string[] {
  return [SIDECAR_AUTH_SUBPROTOCOL, `${MACHINE_TOKEN_SUBPROTOCOL_PREFIX}${base64UrlEncode(secret)}`];
}

/**
 * Total by contract: anyone who can open a socket can present this header, so a payload that is not
 * base64url is an absent credential rather than a thrown error on the authentication path.
 */
export function decodeMachineSubprotocol(subprotocol: string): string | undefined {
  if (!subprotocol.startsWith(MACHINE_TOKEN_SUBPROTOCOL_PREFIX)) {
    return undefined;
  }
  try {
    return base64UrlDecode(subprotocol.slice(MACHINE_TOKEN_SUBPROTOCOL_PREFIX.length));
  } catch {
    return undefined;
  }
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

// TextEncoder and the two atob/btoa globals rather than Buffer: this module sits on the contract,
// which stays free of Node built-ins so a browser build never drags one in.
function base64UrlEncode(value: string): string {
  const encoded = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of encoded) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlDecode(value: string): string {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
  const bytes = new Uint8Array(binary.length);
  for (let byteIndex = 0; byteIndex < binary.length; byteIndex += 1) {
    bytes[byteIndex] = binary.charCodeAt(byteIndex);
  }
  return new TextDecoder().decode(bytes);
}
