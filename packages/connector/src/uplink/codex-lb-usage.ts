import { resetAccountIdReader } from "./reset-account-id.ts";
import type { IncomingHttpHeaders } from "node:http";
import type { LocalProviderUsage } from "@cairn/contract/config";
import {
  classifyCodexPlan, MAX_PROVIDER_USAGE_ACCOUNTS, PROVIDER_USAGE_VERSION,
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
/** The only codex-lb dashboard routes Cairn calls. */
export const CODEX_LB_ROUTES = {
  guestLogin: "/api/dashboard-auth/guest/login",
  passwordLogin: "/api/dashboard-auth/password/login",
  accounts: "/api/accounts",
  session: "/api/dashboard-auth/session",
  signInStart: "/api/oauth/start",
  signInStatus: "/api/oauth/status",
} as const;
/** The refusals codex-lb answers a change with, as probed on the pinned version. */
const WRITE_REFUSALS = [
  "account_not_found", "authentication_required", "cross_site_request_rejected", "permission_required", "read_only_access",
] as const;
const header = { provider: "codex", version: PROVIDER_USAGE_VERSION } as const;
const unavailableWindow = { status: "unavailable" } as const;
type Failure = Extract<ProviderUsageUpdate, { status: "unavailable" }>;

type Session = {
  body?: string; identity?: string; cookie?: string | undefined; refusals: number; blockedUntil: number;
};

/** How one login file signs in: no `secrets` value may reach a label. `confirmServer` asks who listens first. */
export type CodexLbLogin = Readonly<{
  path: typeof CODEX_LB_ROUTES.guestLogin | typeof CODEX_LB_ROUTES.passwordLogin;
  body: string; secrets: readonly string[]; names: readonly string[]; confirmServer: boolean; accepts(role: unknown): boolean;
}>;

type Poll = Readonly<{
  port: number; login: CodexLbLogin; startedAt: number; signal: AbortSignal; now: () => number; wallClock: () => number;
}>;

export type CodexLbInventory = Readonly<{
  accounts: readonly Record<string, unknown>[]; observedAt: string; secrets: readonly string[]; names: readonly string[];
}>;

type NotCodexLb = Readonly<{ status: "unavailable"; reason: "not-codex-lb" }>;

export type CodexLbChange = Readonly<{ method: "GET" | "POST" | "PUT" | "DELETE"; path: string; body?: string }>;

type ReaderDependencies = Readonly<{
  now?: () => number; wallClock?: () => number; readKey?: typeof readPrivateClientKey;
  resetAccountKeyPath?: string; onDiagnostic?: (message: string) => void;
}>;

function unavailable(reason: Failure["reason"]): Failure {
  return { ...header, status: "unavailable", reason };
}

/** A login file holding exactly `fields`, each a non-empty string. */
export function parseLoginFile<Field extends string>(text: string, fields: readonly Field[]): Record<Field, string> | undefined {
  try {
    const file = record(JSON.parse(text) as unknown);
    if (file === undefined || Object.keys(file).sort().join() !== [...fields].sort().join()) return undefined;
    return fields.every((field) => typeof file[field] === "string" && file[field] !== "")
      ? file as Record<Field, string> : undefined;
  } catch {
    return undefined;
  }
}

function guestLogin(text: string): CodexLbLogin | undefined {
  const file = parseLoginFile(text, ["password"]);
  return file && { path: CODEX_LB_ROUTES.guestLogin, body: JSON.stringify({ password: file.password }),
    secrets: [file.password], names: [], confirmServer: false, accepts: (role) => role === "guest" };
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

/** Asks without a login, so that no password reaches another program that holds codex-lb's port. */
async function confirmCodexLb(poll: Poll): Promise<Failure | NotCodexLb | undefined> {
  const reply = await requestUsageJson({
    port: poll.port, path: CODEX_LB_ROUTES.session, headers: {}, maxBytes: MAX_LOGIN_BYTES, signal: poll.signal,
  });
  if (poll.signal.aborted || reply.status === undefined) return unavailable("read-failed");
  const session = reply.ok ? record(reply.body) : undefined;
  const fields = ["authenticated", "passwordRequired", "totpRequiredOnLogin", "guestAccessEnabled"];
  return fields.every((field) => typeof session?.[field] === "boolean") ? undefined : { status: "unavailable", reason: "not-codex-lb" };
}

/** Returns the session cookie and keeps it, or returns why there is none. */
async function logIn(session: Session, poll: Poll): Promise<Failure | NotCodexLb | string> {
  const { path, body } = poll.login;
  if (poll.login.confirmServer) {
    const stranger = await confirmCodexLb(poll);
    if (stranger !== undefined) return stranger;
  }
  const reply = await requestUsageJson({
    port: poll.port, path, body, maxBytes: MAX_LOGIN_BYTES, signal: poll.signal,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
  });
  if (poll.signal.aborted) return unavailable("read-failed");
  if ([400, 401, 403, 429].includes(reply.status ?? 0)) return refuse(session, poll, reply.headers);
  if (!reply.ok) return unavailable("read-failed");
  const login = record(reply.body);
  if (login?.authenticated !== true || !poll.login.accepts(login.role)) return refuse(session, poll, reply.headers);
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

export function codexLbAccountRow(
  account: Record<string, unknown>, observedAt: string, secrets: readonly string[], names: readonly string[] = [],
): ProviderUsageAccount {
  const usage = WINDOWED_STATUSES.has(account.status) ? record(account.usage) : undefined;
  return {
    provider: header.provider, observedAt, accountState: accountState(account.status),
    plan: classifyCodexPlan(account.planType ?? account.plan_type),
    displayLabel: usageDisplayLabel(account.alias, [account.accountId, account.email, ...names], secrets),
    fiveHour: usage === undefined ? unavailableWindow
      : window(usage.primaryRemainingPercent, account.resetAtPrimary, account.windowMinutesPrimary, 300),
    weekly: usage === undefined ? unavailableWindow
      : window(usage.secondaryRemainingPercent, account.resetAtSecondary, account.windowMinutesSecondary, 10_080),
  };
}

function inventory(body: unknown, poll: Poll, cookie: string): CodexLbInventory | Failure {
  const upstream = record(body)?.accounts;
  if (!Array.isArray(upstream)) return unavailable("invalid-inventory");
  if (upstream.length > MAX_PROVIDER_USAGE_ACCOUNTS) return unavailable("too-large");
  const accounts: Record<string, unknown>[] = [];
  for (const value of upstream) {
    const account = record(value);
    if (typeof account?.accountId !== "string") return unavailable("invalid-inventory");
    accounts.push(account);
  }
  return { accounts, observedAt: new Date(poll.wallClock()).toISOString(), secrets: [...poll.login.secrets, unquoted(cookie)], names: poll.login.names };
}

async function readInventory(session: Session, poll: Poll): Promise<CodexLbInventory | Failure | NotCodexLb> {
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
      port: poll.port, path: CODEX_LB_ROUTES.accounts, headers: { cookie }, maxBytes: MAX_ACCOUNTS_BYTES, signal: poll.signal,
    });
    if (poll.signal.aborted) return unavailable("read-failed");
    if (reply.status === 401 || reply.status === 403) {
      session.cookie = undefined;
      if (loggedIn) return refuse(session, poll, reply.headers);
      continue;
    }
    if (!reply.ok) return unavailable(reply.reason);
    const read = inventory(reply.body, poll, cookie);
    if (!("status" in read)) {
      session.refusals = 0;
      session.blockedUntil = 0;
    }
    return read;
  }
}

/** One opener for the life of the process: the cookie, password and cooldown outlive polls and reconnects. */
export function createCodexLbInventoryReader(parse: (text: string) => CodexLbLogin | undefined, {
  now = () => performance.now(), wallClock = Date.now, readKey = readPrivateClientKey,
}: ReaderDependencies = {}) {
  let session: Session = { refusals: 0, blockedUntil: 0 };
  return async (port: number, loginPath: string, signal: AbortSignal) => {
    if (signal.aborted) return undefined;
    const startedAt = now();
    const file = await openUsageFile(loginPath, signal, readKey);
    // The file reader also answers "unsafe" on an abort, which says nothing about the file.
    if (signal.aborted) return undefined;
    const login = file === undefined ? undefined : parse(file.text);
    if (file === undefined || login === undefined) {
      session.cookie = undefined;
      return undefined;
    }
    // A new login gets a new object, so a login still under way for the old one writes nowhere that is read again.
    if (login.body !== session.body) session = { body: login.body, refusals: 0, blockedUntil: 0 };
    else if (file.identity !== session.identity) session.cookie = undefined;
    session.identity = file.identity;
    const current = session;
    return {
      isCurrent: file.isCurrent,
      /** Sends one request with the cookie of the last read, never twice. Undefined: nothing was sent; `answered` false: no reply came. */
      async send({ method, path, body }: CodexLbChange, requestSignal: AbortSignal): Promise<Readonly<{ answered: boolean; refusal: string | undefined; body?: unknown }> | undefined> {
        const { cookie } = current;
        if (cookie === undefined || !await file.requireCurrent(requestSignal)) return undefined;
        return await withUsageDeadline(requestSignal, async (limit) => {
          const reply = await requestUsageJson({
            port, path, method, maxBytes: MAX_LOGIN_BYTES, signal: limit, errorCodes: WRITE_REFUSALS,
            headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }) },
            ...(body === undefined ? {} : { body }),
          });
          const answered = reply.status !== undefined;
          return reply.ok ? { answered, refusal: undefined, body: reply.body } : { answered, refusal: reply.code };
        });
      },
      async read(requestSignal: AbortSignal): Promise<CodexLbInventory | Failure | NotCodexLb> {
        if (!await file.requireCurrent(requestSignal) || transportDebugEnabled()) return unavailable("read-failed");
        if (now() < current.blockedUntil) return unavailable("authentication-failed");
        return await withUsageDeadline(requestSignal, (limit) =>
          readInventory(current, { port, login, startedAt, signal: limit, now, wallClock }));
      },
    };
  };
}

function usageUpdate({ accounts, observedAt, secrets }: CodexLbInventory, idFor: ReturnType<typeof resetAccountIdReader>): ProviderUsageUpdate {
  const rows = accounts.map(account => {
    const row = codexLbAccountRow(account, observedAt, secrets);
    const resetAccountId = typeof account.accountId === "string" && account.accountId !== "" ? idFor(account.accountId) : undefined;
    return {
      ...row,
      ...(resetAccountId === undefined ? {} : { resetAccountId }),
      fiveHour: row.fiveHour.status === "available" ? { ...row.fiveHour, measuredAt: observedAt } : row.fiveHour,
      weekly: row.weekly.status === "available" ? { ...row.weekly, measuredAt: observedAt } : row.weekly,
    };
  });
  sortByDisplayLabel(rows);
  return { ...header, status: "available", observedAt, accounts: rows };
}

export function createCodexLbUsageReader(dependencies: ReaderDependencies = {}) {
  const open = createCodexLbInventoryReader(guestLogin, dependencies);
  const idFor = resetAccountIdReader(dependencies.resetAccountKeyPath, dependencies.onDiagnostic ?? (() => undefined));
  return async ({ port, guestPasswordPath }: NonNullable<LocalProviderUsage["codex"]>, signal: AbortSignal) => {
    const witness = await open(port, guestPasswordPath, signal);
    return witness && {
      isCurrent: witness.isCurrent,
      async read(requestSignal: AbortSignal): Promise<ProviderUsageUpdate> {
        const read = await witness.read(requestSignal);
        if ("status" in read && read.reason === "not-codex-lb") return unavailable("read-failed");
        return "status" in read ? read : usageUpdate(read, idFor);
      },
    };
  };
}
