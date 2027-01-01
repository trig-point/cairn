import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import {
  LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
} from "@cairn/contract";
import { canonicalBrowserOrigin, type SecretValue } from "@cairn/contract/config";
import type { AccessAssertionVerifier, AccessVerificationOutcome, VerifiedOperatorAccess } from "./access/index.ts";
import type { LocalSignIn, LocalSignIns } from "./local-sign-in.ts";

const RFC_6455_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;

export type UpgradeAuthConfig = Readonly<{
  allowedOrigins: readonly string[];
  authToken: SecretValue | undefined;
  /** Absent on a sidecar that is not behind Access, which then authenticates by token alone. */
  accessVerifier?: AccessAssertionVerifier | undefined;
  localSignIns?: LocalSignIns | undefined;
  /** The only origin a local sign-in is taken from. */
  localOrigin?: string | undefined;
}>;

export type UpgradeAuthDecision =
  | Readonly<{ accepted: true; accessEmail?: string; operatorAccess?: VerifiedOperatorAccess; tokenVerified?: true; automationExpiresAt?: number; localSignIn?: LocalSignIn }>
  /**
   * A refused assertion, answered on an accepted socket rather than as an upgrade status, because
   * a browser is told nothing but "the handshake failed" when an upgrade is rejected.
   */
  | Readonly<{ accepted: false; refusedAssertion: true }>
  | Readonly<{ accepted: false; message: string; statusCode: 400 | 403 }>;

function accessDecision(outcome: Extract<AccessVerificationOutcome, { kind: "identity" }>): UpgradeAuthDecision {
  const { operatorAccess } = outcome;
  return { accepted: true, accessEmail: outcome.email, ...(operatorAccess === undefined ? {} : { operatorAccess }) };
}

export function credentialSubprotocol(authToken: SecretValue): string {
  return `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(
    authToken.reveal(),
    "utf8",
  ).toString("base64url")}`;
}

function isLegalSubprotocolToken(subprotocol: string): boolean {
  return RFC_6455_TOKEN_PATTERN.test(subprotocol);
}

function authorizeLocalSignIn(
  signIns: readonly string[],
  tokenCredentials: number,
  origin: string,
  config: UpgradeAuthConfig,
): UpgradeAuthDecision {
  if (signIns.length > 1 || tokenCredentials > 0) return rejection(400, `One ${PRODUCT_NAME} credential at a time`);
  if (origin !== config.localOrigin) return rejection(403, "Origin is not allowed");
  const token = signIns[0]!.slice(LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX.length);
  const signIn = config.localSignIns?.find(token);
  if (signIn === undefined) return rejection(403, "Signed out");
  return { accepted: true, operatorAccess: signIn.operatorAccess, localSignIn: signIn };
}

export async function authorizeUpgrade(
  headers: IncomingHttpHeaders,
  requestTarget: string,
  config: UpgradeAuthConfig,
  rawHeaders: readonly string[] = [],
): Promise<UpgradeAuthDecision> {
  const origin = headers.origin;
  if (origin === undefined) {
    return rejection(400, "Origin header is required");
  }
  if (!config.allowedOrigins.some(allowed => canonicalBrowserOrigin(allowed) === origin)) {
    return rejection(403, "Origin is not allowed");
  }

  if (headers.authorization !== undefined) {
    return rejection(400, "Authorization header credentials are forbidden");
  }
  if (requestTargetHasToken(requestTarget)) {
    return rejection(400, "Query parameter credentials are forbidden");
  }

  if (hasMultipleHeaderLines(rawHeaders, "sec-websocket-protocol")) {
    return rejection(400, "Sec-WebSocket-Protocol must be a single header");
  }
  const protocolHeader = headers["sec-websocket-protocol"];
  if (Array.isArray(protocolHeader)) {
    return rejection(400, "Sec-WebSocket-Protocol must be a single header");
  }
  const protocols = parseSubprotocols(protocolHeader);
  if (protocols === undefined) {
    return rejection(400, "Sec-WebSocket-Protocol is malformed");
  }

  const markerCount = protocols.filter(
    (protocol) => protocol === SIDECAR_AUTH_SUBPROTOCOL,
  ).length;
  if (markerCount !== 1) {
    return rejection(400, `Exactly one ${PRODUCT_NAME} auth marker is required`);
  }

  const credentialProtocols = protocols.filter((protocol) =>
    protocol.startsWith(SIDECAR_TOKEN_SUBPROTOCOL_PREFIX),
  );
  if (credentialProtocols.length > 1) {
    return rejection(400, `At most one ${PRODUCT_NAME} token credential is allowed`);
  }

  const signIns = protocols.filter((protocol) => protocol.startsWith(LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX));
  if (signIns.length > 0) return authorizeLocalSignIn(signIns, credentialProtocols.length, origin, config);

  const accessOutcome: AccessVerificationOutcome | undefined =
    await config.accessVerifier?.verify(headers);
  if (accessOutcome?.kind === "invalid") {
    return { accepted: false, refusedAssertion: true };
  }
  const credentialProtocol = credentialProtocols[0];
  const accessIdentity = accessOutcome?.kind === "identity" ? accessOutcome : undefined;
  if (accessIdentity !== undefined && (accessIdentity.serviceExpiresAt === undefined || credentialProtocol === undefined)) {
    return accessDecision(accessIdentity);
  }

  const automationExpiresAt = accessOutcome?.kind === "anonymous" ? accessOutcome.serviceExpiresAt : accessIdentity?.serviceExpiresAt;
  return authorizeToken(credentialProtocol, config.authToken, automationExpiresAt);
}

function authorizeToken(
  credentialProtocol: string | undefined,
  expectedToken: SecretValue | undefined,
  automationExpiresAt: number | undefined,
): UpgradeAuthDecision {
  if (expectedToken === undefined) {
    return credentialProtocol === undefined
      ? { accepted: true }
      : rejection(403, "Token credentials are forbidden in tokenless mode");
  }
  if (credentialProtocol === undefined) {
    return rejection(403, "Token credential is required");
  }
  const suppliedToken = decodeCredentialProtocol(credentialProtocol);
  if (suppliedToken === undefined) {
    return rejection(403, "Token credential is malformed");
  }

  const expectedDigest = createHash("sha256")
    .update(Buffer.from(expectedToken.reveal(), "utf8"))
    .digest();
  const suppliedDigest = createHash("sha256").update(suppliedToken).digest();
  if (!timingSafeEqual(expectedDigest, suppliedDigest)) return rejection(403, "Token credential is invalid");
  return { accepted: true, tokenVerified: true, ...(automationExpiresAt === undefined ? {} : { automationExpiresAt }) };
}

function rejection(
  statusCode: 400 | 403,
  message: string,
): UpgradeAuthDecision {
  return { accepted: false, message, statusCode };
}

function requestTargetHasToken(requestTarget: string): boolean {
  const queryStart = requestTarget.indexOf("?");
  if (queryStart === -1) {
    return false;
  }
  return new URLSearchParams(requestTarget.slice(queryStart + 1)).has("token");
}

function hasMultipleHeaderLines(rawHeaders: readonly string[], headerName: string): boolean {
  let matchingHeaderCount = 0;
  for (let headerIndex = 0; headerIndex < rawHeaders.length; headerIndex += 2) {
    if (rawHeaders[headerIndex]?.toLowerCase() === headerName) {
      matchingHeaderCount += 1;
    }
  }
  return matchingHeaderCount > 1;
}

function parseSubprotocols(protocolHeader: string | undefined): string[] | undefined {
  if (protocolHeader === undefined || protocolHeader.length === 0) {
    return [];
  }
  const protocols = protocolHeader.split(",").map((protocol) => protocol.trim());
  return protocols.every(
    (protocol) =>
      protocol.length > 0 &&
      (isLegalSubprotocolToken(protocol) ||
        protocol.startsWith(SIDECAR_TOKEN_SUBPROTOCOL_PREFIX)),
  )
    ? protocols
    : undefined;
}

function decodeCredentialProtocol(credentialProtocol: string): Buffer | undefined {
  const encodedToken = credentialProtocol.slice(SIDECAR_TOKEN_SUBPROTOCOL_PREFIX.length);
  if (
    !BASE64URL_PATTERN.test(encodedToken) ||
    encodedToken.includes("=") ||
    encodedToken.length % 4 === 1
  ) {
    return undefined;
  }
  const decodedToken = Buffer.from(encodedToken, "base64url");
  return decodedToken.toString("base64url") === encodedToken
    ? decodedToken
    : undefined;
}
