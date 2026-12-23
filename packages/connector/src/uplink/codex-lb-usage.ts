import type { IncomingHttpHeaders } from "node:http";
import type { LocalProviderUsage } from "@cairn/contract/config";
import {
  MAX_PROVIDER_USAGE_ACCOUNTS, PROVIDER_USAGE_VERSION,
  type ProviderAccountState, type ProviderUsageAccount, type ProviderUsageUpdate, type ProviderUsageWindow,
} from "@cairn/contract/fleet";
import { transportDebugEnabled } from "@cairn/host-service";
import { readPrivateClientKey } from "../model-gateway/client-key.ts";
import {
  openUsageFile, record, requestUsageJson, sortByDisplayLabel, usageDisplayLabel, withUsageDeadline,
} from "./usage-source.ts";

const MAX_LOGIN_BYTES = 64 * 1024;
const MAX_ACCOUNTS_BYTES = 2 * 1024 * 1024;
const FIRST_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 15 * 60_000;
/** A poll every 60 seconds can start a few milliseconds early and must not wait for the next one. */
const COOLDOWN_TOLERANCE_MS = 1_000;
const COOKIE_NAME = "codex_lb_dashboard_session";
const WINDOWED_STATUSES = new Set<unknown>(["active", "rate_limited", "quota_exceeded"]);
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const header = { provider: "codex", version: PROVIDER_USAGE_VERSION } as const;
const unavailableWindow = { status: "unavailable" } as const;
type Failure = Extract<ProviderUsageUpdate, { status: "unavailable" }>;

type Session = {
  password?: string; identity?: string; cookie?: string | undefined; refusals: number; blockedUntil: number;
};

type Poll = Readonly<{
  port: number; password: string; startedAt: number; signal: AbortSignal; now: () => number; wallClock: () => number;
}>;

type ReaderDependencies = Readonly<{
  now?: () => number; wallClock?: () => number; readKey?: typeof readPrivateClientKey;
}>;

function unavailable(reason: Failure["reason"]): Failure {
  return { ...header, status: "unavailable", reason };
}

function parsePassword(text: string): string | undefined {
  try {
    const file = record(JSON.parse(text) as unknown);
    if (file === undefined || Object.keys(file).join() !== "password") return undefined;
    return typeof file.password === "string" && file.password !== "" ? file.password : undefined;
  } catch {
    return undefined;
  }
}

function unquoted(cookie: string): string {
  return cookie.slice(cookie.indexOf("=") + 1).replace(/^"(.*)"$/u, "$1");
}

function sessionCookie(headers: IncomingHttpHeaders): string | undefined {
  const pairs = (headers["set-cookie"] ?? []).map((line) => (line.split(";", 1)[0] ?? "").trim())
    .filter((pair) => pair.startsWith(`${COOKIE_NAME}=`));
  const [pair] = pairs;
  return pairs.length === 1 && pair !== undefined && unquoted(pair) !== "" ? pair : undefined;
}

function refuse(session: Session, poll: Poll, headers: IncomingHttpHeaders): Failure {
  const delay = Math.min(FIRST_COOLDOWN_MS * 2 ** session.refusals, MAX_COOLDOWN_MS);
  const retryAfter = headers["retry-after"];
  const retryDelay = retryAfter !== undefined && /^\d+$/u.test(retryAfter)
    ? Math.min(Number(retryAfter) * 1000, MAX_COOLDOWN_MS) : 0;
  session.refusals += 1;
  session.blockedUntil = Math.max(poll.startedAt + delay - COOLDOWN_TOLERANCE_MS, poll.now() + retryDelay);
  return unavailable("authentication-failed");
}

/** Returns the session cookie and keeps it, or returns why there is none. */
async function logIn(session: Session, poll: Poll): Promise<Failure | string> {
  const body = JSON.stringify({ password: poll.password });
  const reply = await requestUsageJson({
    port: poll.port, path: "/api/dashboard-auth/guest/login", body, maxBytes: MAX_LOGIN_BYTES, signal: poll.signal,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
  });
  if (poll.signal.aborted) return unavailable("read-failed");
  if ([400, 401, 403, 429].includes(reply.status ?? 0)) return refuse(session, poll, reply.headers);
  if (!reply.ok) return unavailable("read-failed");
  const login = record(reply.body);
  if (login?.authenticated !== true || login.role !== "guest") return refuse(session, poll, reply.headers);
  const cookie = sessionCookie(reply.headers);
  if (cookie === undefined) return unavailable("read-failed");
  session.cookie = cookie;
  return cookie;
}

function resetTime(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !ZONED_ISO.test(value)) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  const iso = date.toISOString();
  return iso.length === 24 ? iso : undefined;
}

function window(remaining: unknown, reset: unknown, minutes: unknown, expectedMinutes: number): ProviderUsageWindow {
  const resetAt = resetTime(reset);
  if (minutes !== expectedMinutes || resetAt === undefined || typeof remaining !== "number"
    || !(remaining >= 0 && remaining <= 100)) return unavailableWindow;
  return { status: "available", percentUsed: 100 - remaining, resetAt, measuredAt: null };
}

function accountState(status: unknown): ProviderAccountState {
  if (WINDOWED_STATUSES.has(status)) return "active";
  switch (status) {
    case "reauth_required": return "sign-in-required";
    case "deactivated": return "refused";
    case "paused": return "off";
    default: return "unknown";
  }
}

function accountRow(account: Record<string, unknown>, observedAt: string, secrets: readonly string[]): ProviderUsageAccount {
  const usage = WINDOWED_STATUSES.has(account.status) ? record(account.usage) : undefined;
  return {
    provider: header.provider, observedAt, accountState: accountState(account.status),
    displayLabel: usageDisplayLabel(account.alias, [account.accountId, account.email], secrets),
    fiveHour: usage === undefined ? unavailableWindow
      : window(usage.primaryRemainingPercent, account.resetAtPrimary, account.windowMinutesPrimary, 300),
    weekly: usage === undefined ? unavailableWindow
      : window(usage.secondaryRemainingPercent, account.resetAtSecondary, account.windowMinutesSecondary, 10_080),
  };
}

function accountRows(body: unknown, poll: Poll, cookie: string): ProviderUsageUpdate {
  const upstream = record(body)?.accounts;
  if (!Array.isArray(upstream)) return unavailable("invalid-inventory");
  if (upstream.length > MAX_PROVIDER_USAGE_ACCOUNTS) return unavailable("too-large");
  const observedAt = new Date(poll.wallClock()).toISOString();
  const accounts: ProviderUsageAccount[] = [];
  for (const value of upstream) {
    const account = record(value);
    if (typeof account?.accountId !== "string") return unavailable("invalid-inventory");
    accounts.push(accountRow(account, observedAt, [poll.password, unquoted(cookie)]));
  }
  sortByDisplayLabel(accounts);
  return { ...header, status: "available", observedAt, accounts };
}

async function readAccounts(session: Session, poll: Poll): Promise<ProviderUsageUpdate> {
  let loggedIn = false;
  for (;;) {
    let cookie = session.cookie;
    if (cookie === undefined) {
      const login = await logIn(session, poll);
      if (typeof login !== "string") return login;
      cookie = login;
      loggedIn = true;
    }
    const reply = await requestUsageJson({
      port: poll.port, path: "/api/accounts", headers: { cookie }, maxBytes: MAX_ACCOUNTS_BYTES, signal: poll.signal,
    });
    if (poll.signal.aborted) return unavailable("read-failed");
    if (reply.status === 401 || reply.status === 403) {
      session.cookie = undefined;
      if (loggedIn) return refuse(session, poll, reply.headers);
      continue;
    }
    if (!reply.ok) return unavailable(reply.reason);
    const update = accountRows(reply.body, poll, cookie);
    if (update.status === "available") {
      session.refusals = 0;
      session.blockedUntil = 0;
    }
    return update;
  }
}

/** One opener for the life of the process: the cookie, password and cooldown outlive polls and reconnects. */
export function createCodexLbUsageReader({
  now = () => performance.now(), wallClock = Date.now, readKey = readPrivateClientKey,
}: ReaderDependencies = {}) {
  const session: Session = { refusals: 0, blockedUntil: 0 };
  return async ({ port, guestPasswordPath }: NonNullable<LocalProviderUsage["codex"]>, signal: AbortSignal) => {
    if (signal.aborted) return undefined;
    const startedAt = now();
    const file = await openUsageFile(guestPasswordPath, signal, readKey);
    // The file reader also answers "unsafe" on an abort, which says nothing about the file.
    if (signal.aborted) return undefined;
    const password = file === undefined ? undefined : parsePassword(file.text);
    if (file === undefined || password === undefined) {
      session.cookie = undefined;
      return undefined;
    }
    if (password !== session.password) Object.assign(session, { cookie: undefined, refusals: 0, blockedUntil: 0 });
    else if (file.identity !== session.identity) session.cookie = undefined;
    session.password = password;
    session.identity = file.identity;
    return {
      isCurrent: file.isCurrent,
      async read(requestSignal: AbortSignal): Promise<ProviderUsageUpdate> {
        if (!await file.requireCurrent(requestSignal) || transportDebugEnabled()) return unavailable("read-failed");
        if (now() < session.blockedUntil) return unavailable("authentication-failed");
        return await withUsageDeadline(requestSignal, (limit) =>
          readAccounts(session, { port, password, startedAt, signal: limit, now, wallClock }));
      },
    };
  };
}
