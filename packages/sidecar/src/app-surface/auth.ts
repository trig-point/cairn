import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { APP_KEY_PREFIX, APP_SURFACE_HTTP_ERRORS, APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";

const suffix = /[A-Za-z0-9_-]/u;
const keyPattern = new RegExp(`^${APP_KEY_PREFIX}([a-f0-9]{32})_([A-Za-z0-9_-]{43})$(?![\\s\\S])`, "u");
const secretPattern = new RegExp(`${APP_KEY_PREFIX}${suffix.source}+`, "u");
const digest = (secret: string) => createHash("sha256").update(secret).digest();
const invalidKey = { ok: false, status: APP_SURFACE_HTTP_ERRORS.invalid_api_key, code: "invalid_api_key" } as const;
const rateLimited = { ok: false, status: APP_SURFACE_HTTP_ERRORS.rate_limited, code: "rate_limited" } as const;
const unknownDigest = Buffer.alloc(32);
export type AppKeyRecord = {
  keyId: string; appId: string; label: string; secretSha256: string; createdAt: string; expiresAt: string | null;
};
export type DailyTurnCount = { kind: "counted" } | { kind: "limit" } | { kind: "unavailable"; error: unknown };
export function mintKey<Fields extends object>(fields: Fields, now: Date,
  save: (record: Fields & { keyId: string; createdAt: string; secretSha256: string }) => boolean) {
  const keyId = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const record = { ...fields, keyId, createdAt: now.toISOString() };
  if (!save({ ...record, secretSha256: digest(secret).toString("hex") })) return null;
  return { ...record, key: `${APP_KEY_PREFIX}${keyId}_${secret}` };
}
export function mintAppKey(store: { addKey(key: AppKeyRecord): boolean }, appId: string, label: string, now: Date, expiresAt?: Date) {
  return mintKey({ appId, label, expiresAt: expiresAt?.toISOString() ?? null }, now, record => store.addKey(record));
}

export function appUserIdHeader(header: string | string[] | undefined): string | null {
  const parsed = APP_SURFACE_SCHEMAS.appUserId.safeParse(header);
  return parsed.success ? parsed.data : null;
}

type Window = { max: number; milliseconds: number };
function buckets({ max, milliseconds }: Window, evictOldest = false) {
  if (!Number.isSafeInteger(max) || max <= 0 || !Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw new RangeError("Invalid app surface rate limit");
  }
  const counts = new Map<string, number>();
  const maxBuckets = 4096;
  let currentWindow = 0;
  function count(key: string, now: number) {
    const window = Math.floor(now / milliseconds);
    if (window > currentWindow) {
      counts.clear();
      currentWindow = window;
    }
    return counts.get(key) ?? (!evictOldest && counts.size >= maxBuckets ? max : 0);
  }
  return {
    blocked: (key: string, now: number) => count(key, now) >= max,
    take(key: string, now: number) {
      const used = count(key, now);
      if (used >= max) return false;
      if (evictOldest && !counts.has(key) && counts.size >= maxBuckets) {
        const oldest = counts.keys().next();
        if (!oldest.done) counts.delete(oldest.value);
      }
      counts.set(key, used + 1);
      return true;
    },
  };
}
type ClientAddress = { socketIp?: string | undefined; verifiedAppAccess?: { connectingIp: string | string[] | undefined } };
function clientIp({ socketIp, verifiedAppAccess }: ClientAddress) {
  const forwarded = verifiedAppAccess?.connectingIp;
  if (typeof forwarded === "string" && isIP(forwarded)) return forwarded;
  return socketIp !== undefined && isIP(socketIp) ? socketIp : "unknown";
}

/** Share one verifier across both listeners and their app routes. */
export function createAppAuth(store: {
  getKey(keyId: string): (AppKeyRecord & { revokedAt: string | null }) | null;
  countTurn(appId: string, limit: number, now: Date): DailyTurnCount;
}, limits: { failures: Window; requests: Window }) {
  const ipFailures = buckets(limits.failures, true), keyFailures = buckets(limits.failures, true);
  const requests = buckets(limits.requests);
  return {
    verify(header: string | string[] | undefined, address: ClientAddress, now: Date) {
      const match = typeof header === "string" && header.slice(0, 7).toLowerCase() === "bearer " ? keyPattern.exec(header.slice(7)) : null;
      const keyId = match?.[1];
      const time = now.getTime();
      const ip = clientIp(address);
      const bucket = keyId ?? APP_KEY_PREFIX;
      if (ipFailures.blocked(ip, time) || keyFailures.blocked(bucket, time)) return invalidKey;
      const found = keyId === undefined ? null : store.getKey(keyId);
      const record = found?.revokedAt === null && (found.expiresAt === null || Date.parse(found.expiresAt) > time) ? found : null;
      const expected = record === null ? unknownDigest : Buffer.from(record.secretSha256, "hex");
      const matches = timingSafeEqual(digest(match?.[2] ?? ""), expected);
      if (!matches || record === null) {
        ipFailures.take(ip, time);
        keyFailures.take(bucket, time);
        return invalidKey;
      }
      if (!requests.take(record.appId, time)) return rateLimited;
      return { ok: true as const, appId: record.appId, keyId: record.keyId };
    },
    countTurn: (appId: string, limit: number, now: Date) => store.countTurn(appId, limit, now),
  };
}

export function carriesSecret(text: string, extraSecrets: readonly string[] = []): boolean {
  return secretPattern.test(text) || extraSecrets.some(secret => secret !== "" && text.includes(secret));
}

export function createStreamSecretRedactor(extraSecrets: readonly string[] = []) {
  const secrets = extraSecrets.filter(secret => secret !== "");
  let pending = "";
  let masked = 0;
  let inAppKey = false;
  let wasMasked = false;
  function consume(delta: string, final: boolean) {
    const input = pending + delta;
    let output = "";
    let offset = 0;
    for (; offset < input.length; offset += 1) {
      const char = input.charAt(offset);
      const remaining = input.length - offset;
      if (!final && ((remaining <= APP_KEY_PREFIX.length && APP_KEY_PREFIX.startsWith(input.slice(offset))) ||
        secrets.some(secret => remaining < secret.length && secret.startsWith(input.slice(offset))))) break;
      if (input.startsWith(APP_KEY_PREFIX, offset) && suffix.test(input.charAt(offset + APP_KEY_PREFIX.length))) inAppKey = true;
      inAppKey &&= suffix.test(char);
      for (const secret of secrets) if (input.startsWith(secret, offset)) masked = Math.max(masked, secret.length);
      const hide = inAppKey || masked > 0;
      if (hide && !wasMasked) output += "[REDACTED]";
      else if (!hide) output += char;
      wasMasked = hide;
      if (masked > 0) masked -= 1;
    }
    pending = input.slice(offset);
    return output;
  }
  return {
    push: (delta: string) => consume(delta, false),
    flush() {
      const output = consume("", true);
      inAppKey = false;
      wasMasked = false;
      return output;
    },
  };
}
