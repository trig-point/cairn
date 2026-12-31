import type { LocalSignInRow } from "@cairn/contract";
import type { IncomingHttpHeaders } from "node:http";
import type { PersonChecks } from "../person-check.ts";
import { createAccessTokenVerifier, operatorAccessClaims, type AccessVerifierOptions } from "@cairn/host-service/access-assertion";

const ACCESS_ASSERTION_HEADER = "cf-access-jwt-assertion";
const ACCESS_ASSERTION_COOKIE = "CF_Authorization";

/** `assertion` is Cloudflare's signed token; a local sign-in has none. */
export type VerifiedOperatorAccess = Readonly<{ email: string; expiresAt: number; assertion?: string; localOwnerId?: string }>;

type OperatorConnection = Readonly<{
  operatorAccess?: VerifiedOperatorAccess;
  setupHostCurrent?: () => boolean;
  inputOrigin?: "operator" | "automation";
  laneNodeId?: string;
  laneCredentialCurrent?: () => boolean;
  automationExpiresAt?: number;
  revoked?: AbortSignal;
}>;

export function isLiveOperator(connection: OperatorConnection): boolean {
  if (connection.setupHostCurrent !== undefined || connection.laneNodeId !== undefined
    || connection.inputOrigin === "automation" || connection.revoked?.aborted === true) return false;
  const { operatorAccess } = connection;
  return operatorAccess !== undefined && Date.now() < operatorAccess.expiresAt;
}

export function isLiveAutomation(connection: OperatorConnection): boolean {
  if (connection.setupHostCurrent !== undefined || connection.revoked?.aborted === true) return false;
  if (connection.laneNodeId !== undefined) return connection.laneCredentialCurrent?.() === true;
  return connection.automationExpiresAt !== undefined && Date.now() < connection.automationExpiresAt;
}

export function canReportTransportDrop(connection: OperatorConnection): boolean {
  return connection.automationExpiresAt === undefined && isLiveOperator(connection);
}

export type AccessVerificationOutcome =
  /** No assertion on the request: the caller is not coming through Access. */
  | Readonly<{ kind: "absent" }>
  /** An assertion that failed verification. The cause is deliberately not reported to the caller. */
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "anonymous"; serviceExpiresAt?: number }>
  | Readonly<{ kind: "identity"; email: string; serviceExpiresAt?: number; operatorAccess?: VerifiedOperatorAccess }>;

export interface AccessAssertionVerifier {
  readonly localSignIn?: true;
  readonly localPersonCheck?: boolean;
  readonly personWebOrigin?: string;
  readonly personChecks?: PersonChecks;
  readonly localSignInRow?: (ownerId: string) => LocalSignInRow | undefined;
  /** The local verifier: this host's own page address, absent while another program may answer there. */
  readonly ownOrigin?: () => string | undefined;
  readonly claimOwnOrigin?: () => Promise<string | undefined>;
  /** The local verifier: the same address, known even while another program may answer there. */
  readonly ownAddress?: () => string | undefined;
  verify(headers: IncomingHttpHeaders): Promise<AccessVerificationOutcome>;
}

export function readAccessAssertion(headers: IncomingHttpHeaders): string | undefined {
  // Cloudflare recommends the header because the cookie is not guaranteed to be passed.
  const headerValue = headers[ACCESS_ASSERTION_HEADER];
  const assertionHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (assertionHeader !== undefined && assertionHeader.trim().length > 0) {
    return assertionHeader.trim();
  }
  return readAssertionCookie(headers.cookie);
}

function readAssertionCookie(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) {
    return undefined;
  }
  for (const cookiePair of cookieHeader.split(";")) {
    const separatorIndex = cookiePair.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }
    if (cookiePair.slice(0, separatorIndex).trim() !== ACCESS_ASSERTION_COOKIE) {
      continue;
    }
    const cookieValue = cookiePair.slice(separatorIndex + 1).trim();
    return cookieValue.length === 0 ? undefined : cookieValue;
  }
  return undefined;
}

export function createAccessAssertionVerifier(
  options: Omit<AccessVerifierOptions, "keySet"> & { keySet?: AccessVerifierOptions["keySet"]; operatorEmail?: string; excludedAudienceTag?: string | undefined },
): AccessAssertionVerifier {
  const { keySet, ...config } = options;
  const verifyToken = createAccessTokenVerifier(keySet === undefined ? config : { ...config, keySet });
  return {
    async verify(headers: IncomingHttpHeaders): Promise<AccessVerificationOutcome> {
      const assertion = readAccessAssertion(headers);
      if (assertion === undefined) {
        return { kind: "absent" };
      }
      const payload = await verifyToken(assertion);
      if (payload === undefined || (options.excludedAudienceTag !== undefined &&
        (Array.isArray(payload.aud) ? payload.aud : [payload.aud]).includes(options.excludedAudienceTag))) return { kind: "invalid" };
      const { email } = payload;
      const service = payload.type === "app" && typeof payload.common_name === "string"
        && payload.common_name.length > 0 && typeof payload.exp === "number"
        ? { serviceExpiresAt: payload.exp * 1_000 } : {};
      const claims = operatorAccessClaims(payload);
      const operatorAccess = claims !== undefined && claims.email === options.operatorEmail
        ? { email: claims.email, expiresAt: claims.exp * 1_000, assertion }
        : undefined;
      return typeof email === "string" && email.length > 0
        ? { kind: "identity", email, ...service,
            ...(operatorAccess === undefined ? {} : { operatorAccess }) }
        : { kind: "anonymous", ...service };
    },
  };
}
