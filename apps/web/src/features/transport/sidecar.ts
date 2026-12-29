import { LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX } from "@cairn/contract";
import {
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  SIDECAR_WEBSOCKET_PATH,
} from "@cairn/contract/protocol";

type WebImportEnvironment = ImportMeta & {
  env?: {
    readonly VITE_CAIRN_SIDECAR_URL?: string;
  };
};

/** The host takes one credential, and only the sign-in shows that it is the person. */
export function createSidecarSocketProtocols(token: string | undefined, localSignIn?: string): string[] {
  const protocols = [SIDECAR_AUTH_SUBPROTOCOL];
  if (localSignIn !== undefined) {
    protocols.push(`${LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX}${localSignIn}`);
  } else if (token !== undefined) {
    protocols.push(encodedTokenProtocol(token));
  }
  return protocols;
}

export function redactTransportDiagnostic(message: string, token: string | undefined): string {
  if (token === undefined || token.length === 0) {
    return message;
  }

  return message
    .replaceAll(encodedTokenProtocol(token), "[REDACTED]")
    .replaceAll(token, "[REDACTED]");
}

export function resolveSidecarWebSocketUrl(
  browserLocation: Pick<Location, "protocol" | "host"> = window.location,
): string {
  const configuredUrl = (import.meta as WebImportEnvironment).env?.VITE_CAIRN_SIDECAR_URL;
  if (configuredUrl !== undefined && configuredUrl.trim().length > 0) {
    const parsedUrl = new URL(configuredUrl);
    if (parsedUrl.protocol !== "ws:" && parsedUrl.protocol !== "wss:") {
      throw new Error("VITE_CAIRN_SIDECAR_URL must use ws: or wss:");
    }
    return parsedUrl.toString();
  }

  const websocketProtocol = browserLocation.protocol === "https:" ? "wss:" : "ws:";
  return new URL(
    SIDECAR_WEBSOCKET_PATH,
    `${websocketProtocol}//${browserLocation.host}`,
  ).toString();
}

function encodedTokenProtocol(token: string): string {
  return `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${encodeBase64Url(token)}`;
}

function encodeBase64Url(value: string): string {
  const encodedBytes = new TextEncoder().encode(value);
  let binaryValue = "";
  for (const byteIndex of encodedBytes) {
    binaryValue += String.fromCharCode(byteIndex);
  }
  return btoa(binaryValue)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}
