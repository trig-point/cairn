import { timingSafeEqual } from "node:crypto";
import { get } from "node:http";
import type { LocalProviderUsage } from "@cairn/contract/config";
import {
  MAX_PROVIDER_USAGE_ACCOUNTS, PROVIDER_USAGE_VERSION,
  type ProviderUsageAccount, type ProviderUsageUpdate, type ProviderUsageWindow,
} from "@cairn/contract/fleet";
import { readPrivateClientKey } from "../model-gateway/client-key.ts";

const REQUEST_DEADLINE_MS = 10_000;
const MAX_STATUS_BYTES = 2 * 1024 * 1024;
const MAX_MEASUREMENT_SKEW_MS = 30_000;
const header = { provider: "claude", version: PROVIDER_USAGE_VERSION } as const;
const unavailableWindow = { status: "unavailable" } as const;
const idPattern = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{32}|[0-7][0-9a-hjkmnp-tv-z]{25}|(?:^|[^a-z\d])(?:(?:acct|account|org|user|wrkspc)_[a-z\d]+|sk[-][a-z\d_-]+)/i;
type Failure = Extract<ProviderUsageUpdate, { status: "unavailable" }>;

function unavailable(reason: Failure["reason"]): Failure {
  return { ...header, status: "unavailable", reason };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function displayLabel(account: Record<string, unknown>, key: string | undefined): string | null {
  const label = account.name;
  if (typeof label !== "string" || label.length === 0 || label.length > 160 || [...label].length > 80
    || label !== label.trim() || /[@\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(label)
    || /^\d+$/u.test(label) || idPattern.test(label) || (key !== undefined && label.includes(key))) return null;
  const lower = label.toLowerCase();
  const identities = [account.id, account.accountId, account.accountUuid, account.orgUuid, account.email];
  return identities.some((identity) => typeof identity === "string" && identity.trim() !== ""
    && lower.includes(identity.trim().toLowerCase())) ? null : label;
}

function timestamp(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  const iso = date.toISOString();
  return iso.length === 24 ? iso : undefined;
}

function window(quota: Record<string, unknown> | undefined, field: "unified5h" | "unified7d", now: number): ProviderUsageWindow {
  const usage = quota?.[field];
  const resetAt = timestamp(quota?.[`${field}Reset`]);
  const measuredAt = timestamp(quota?.[`${field}SeenAt`]);
  if (typeof usage !== "number" || !Number.isFinite(usage) || usage < 0 || usage > 1
    || resetAt === undefined || measuredAt === undefined
    || (measuredAt !== null && Date.parse(measuredAt) > now + MAX_MEASUREMENT_SKEW_MS)) return unavailableWindow;
  return { status: "available", percentUsed: usage === 0 ? 0 : usage * 100, resetAt, measuredAt };
}

export function normalizeTeamClaudeUsage(body: unknown, now: number, key?: string): ProviderUsageUpdate {
  const upstream = record(body)?.accounts;
  const observedAt = timestamp(now);
  if (!Array.isArray(upstream) || typeof observedAt !== "string") return unavailable("invalid-inventory");
  const accounts: ProviderUsageAccount[] = [];
  for (const value of upstream) {
    const account = record(value);
    if (account === undefined || typeof account.provider !== "string" || account.provider.trim() === "") {
      return unavailable("invalid-inventory");
    }
    if (account.provider !== "anthropic") continue;
    if (typeof account.disabled !== "boolean") return unavailable("invalid-inventory");
    if (accounts.length === MAX_PROVIDER_USAGE_ACCOUNTS) return unavailable("too-large");
    const quota = account.disabled ? undefined : record(account.quota);
    accounts.push({ provider: header.provider, observedAt, displayLabel: displayLabel(account, key),
      fiveHour: window(quota, "unified5h", now), weekly: window(quota, "unified7d", now) });
  }
  accounts.sort((left, right) => {
    if (left.displayLabel === right.displayLabel) return 0;
    if (left.displayLabel === null) return 1;
    if (right.displayLabel === null) return -1;
    return left.displayLabel < right.displayLabel ? -1 : 1;
  });
  return { ...header, status: "available", observedAt, accounts };
}

async function requestStatus(port: number, key: string | undefined, signal: AbortSignal, now: () => number): Promise<ProviderUsageUpdate> {
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(), REQUEST_DEADLINE_MS);
  try {
    return await new Promise<ProviderUsageUpdate>((resolve) => {
      const request = get({
        host: "127.0.0.1", port, path: "/teamclaude/status", agent: false,
        signal: AbortSignal.any([deadline.signal, signal]),
        headers: { "accept-encoding": "identity", ...(key === undefined ? {} : { "x-api-key": key }) },
      }, (response) => {
        const fail = (reason: Failure["reason"]) => {
          resolve(unavailable(reason));
          response.destroy();
        };
        response.on("error", () => fail("read-failed"));
        if (response.statusCode === 401 || response.statusCode === 403) return fail("authentication-failed");
        if (response.statusCode !== 200 || (response.headers["content-encoding"] ?? "identity") !== "identity") {
          return fail("read-failed");
        }
        if (Number(response.headers["content-length"]) > MAX_STATUS_BYTES) return fail("too-large");
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_STATUS_BYTES) fail("too-large");
          else chunks.push(chunk);
        });
        response.once("end", () => {
          try {
            const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
            resolve(normalizeTeamClaudeUsage(JSON.parse(raw) as unknown, now(), key));
          } catch {
            resolve(unavailable("invalid-inventory"));
          }
        });
      });
      request.on("error", () => resolve(unavailable("read-failed")));
    });
  } catch {
    return unavailable("read-failed");
  } finally {
    clearTimeout(timeout);
  }
}

export async function openTeamClaudeUsage(
  { port, keyPath }: NonNullable<LocalProviderUsage["claude"]>,
  signal: AbortSignal,
  now: () => number = Date.now,
  readKey: typeof readPrivateClientKey = readPrivateClientKey,
) {
  if (signal.aborted) return undefined;
  if (keyPath === undefined) {
    return { read: (requestSignal: AbortSignal) => requestStatus(port, undefined, requestSignal, now),
      isCurrent: (checkSignal: AbortSignal) => Promise.resolve(!checkSignal.aborted) };
  }
  const opened = await readKey(keyPath, signal);
  if (signal.aborted || opened.kind !== "read") return undefined;
  const keyBytes = Buffer.from(opened.key);
  let refused = false;
  const isCurrent = async (checkSignal: AbortSignal): Promise<boolean> => {
    if (refused || checkSignal.aborted) return false;
    try {
      const current = await readKey(keyPath, checkSignal);
      if (!checkSignal.aborted && current.kind === "read" && current.identity === opened.identity) {
        const currentBytes = Buffer.from(current.key);
        if (keyBytes.length === currentBytes.length && timingSafeEqual(keyBytes, currentBytes)) return true;
      }
    } catch {
      // The publisher also calls this after read(), so a recovered key must still refuse this poll.
    }
    refused = true;
    return false;
  };
  return {
    isCurrent,
    async read(requestSignal: AbortSignal): Promise<ProviderUsageUpdate> {
      if (!await isCurrent(requestSignal)) {
        refused = true;
        return unavailable("read-failed");
      }
      return await requestStatus(port, opened.key, requestSignal, now);
    },
  };
}
