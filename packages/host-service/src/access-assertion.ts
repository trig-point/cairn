import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

const JWKS_FETCH_TIMEOUT_MS = 5_000;
const JWKS_REFETCH_COOLDOWN_MS = 30_000;

export type AccessVerifierOptions = Readonly<{
  teamDomain: string;
  audienceTag: string;
  keySet?: JWTVerifyGetKey;
}>;

export type AccessTokenVerifier = (assertion: string) => Promise<JWTPayload | undefined>;

export function operatorAccessClaims(payload: JWTPayload | undefined): Readonly<{ email: string; exp: number }> | undefined {
  if (typeof payload?.email !== "string" || !payload.email.trim() || payload.type !== "app"
    || payload.common_name !== undefined || typeof payload.exp !== "number") return undefined;
  return { email: payload.email, exp: payload.exp };
}

export function createAccessTokenVerifier(options: AccessVerifierOptions): AccessTokenVerifier {
  const issuer = `https://${options.teamDomain}`;
  const keySet = options.keySet ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
    timeoutDuration: JWKS_FETCH_TIMEOUT_MS,
    cooldownDuration: JWKS_REFETCH_COOLDOWN_MS,
  });
  return async (assertion) => {
    try {
      const { payload } = await jwtVerify(assertion, keySet, {
        algorithms: ["RS256"],
        audience: options.audienceTag,
        issuer,
      });
      return payload;
    } catch {
      return undefined;
    }
  };
}
