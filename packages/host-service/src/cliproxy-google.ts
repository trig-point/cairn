import { CLIPROXY_GOOGLE_ACCOUNTS_PATH, CLIPROXY_OAUTH_CONFIG_PATH, CliproxyReadError, cliproxyHttpReadFailure, type CliproxyManagement } from "./cliproxy-management.ts";
import { GEMINI_HELIUM_MODEL } from "@cairn/contract";

type GoogleAccountState = "active" | "sign-in-required" | "refused" | "off" | "unknown";
export type GooglePause = Readonly<{ until: string | null }>;
export type ActiveCooldown = Readonly<{ scope: "credential" | "model"; modelKey: string | null; reason: string | null; retryAt: string | null; untilMs: number }>;
/** `name` is the balancer's file name, which can hold an address: it never leaves the gateway machine. */
export type GoogleAccount = Readonly<{ name: string; state: GoogleAccountState; pause?: GooglePause; stamp: string }>;

const BAD_LIST = "Invalid Google account list response.";
const BAD_CONFIG = "Invalid CLIProxyAPI OAuth config response.";

function object(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CliproxyReadError(message, "malformed-response");
  return value as Record<string, unknown>;
}

function parsed(body: string, message: string): unknown {
  try { return JSON.parse(body) as unknown; }
  catch (error) {
    // The parser's own words can quote the body, which holds raw keys.
    if (error instanceof SyntaxError) throw new CliproxyReadError(message, "malformed-response");
    throw error;
  }
}

export function googleAccountState(entry: Record<string, unknown>): GoogleAccountState {
  const message = typeof entry.status_message === "string" ? entry.status_message : "";
  if ((entry.tos_appeal_url ?? "") !== "" || (entry.tos_appeal_url_text ?? "") !== "" || message.includes("TOS_VIOLATION")) return "refused";
  if (entry.requires_sign_in === true) return "sign-in-required";
  if (entry.disabled === true) return "off";
  // A quota pause leaves the account signed in and not blocked.
  return entry.status === "active" || entry.status === "refreshing" || entry.quota_blocked === true ? "active" : "unknown";
}

function cooldownExpiry(item: Record<string, unknown>, now: number): Readonly<{ retryAt: string | null; untilMs: number }> {
  const parsedTime = typeof item.retry_at === "string" ? Date.parse(item.retry_at) : Number.NaN;
  if (!Number.isNaN(parsedTime)) return { retryAt: new Date(parsedTime).toISOString(), untilMs: parsedTime };
  const seconds = item.remaining_seconds;
  return { retryAt: null, untilMs: typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? now + seconds * 1_000 : Number.NaN };
}

/** Unexpired cooldown entries from a credential row. */
export function activeCooldowns(value: unknown, now: number): ActiveCooldown[] {
  if (!Array.isArray(value)) return [];
  const active: ActiveCooldown[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (item.scope !== "credential" && item.scope !== "model") continue;
    const { retryAt, untilMs } = cooldownExpiry(item, now);
    if (Number.isNaN(untilMs) || untilMs <= now) continue;
    active.push({
      scope: item.scope,
      modelKey: typeof item.model_key === "string" ? item.model_key : null,
      reason: typeof item.reason === "string" ? item.reason : null,
      retryAt,
      untilMs,
    });
  }
  return active;
}

/** The quota pause an otherwise active account is in; one whose time has passed is over. */
export function googleAccountPause(entry: Record<string, unknown>, now: number): GooglePause | undefined {
  if (entry.quota_blocked !== true || googleAccountState(entry) !== "active") return undefined;
  const retry = typeof entry.next_retry_after === "string" ? Date.parse(entry.next_retry_after) : Number.NaN;
  const cooldowns = activeCooldowns(entry.cooldowns, now).filter(item => item.scope === "credential" || item.reason === "quota");
  // next_retry_after can reflect an earlier short timer; prefer the latest account-wide or quota block.
  const until = cooldowns.length > 0 ? Math.max(Number.isNaN(retry) ? 0 : retry, ...cooldowns.map(item => item.untilMs)) : retry;
  return until <= now ? undefined : { until: Number.isNaN(until) ? null : new Date(until).toISOString() };
}

/** The one order of the Google accounts, by file name, so a number stays with its account. The name stays on this machine. */
export function googleAccountOrder(left: Readonly<{ name?: unknown }>, right: Readonly<{ name?: unknown }>): number {
  const [first, second] = [String(left.name), String(right.name)];
  return first < second ? -1 : first > second ? 1 : 0;
}

/** The Google accounts alone: the balancer's list also holds raw Gemini keys, which are dropped here. */
export async function readGoogleAccounts(manage: CliproxyManagement, signal?: AbortSignal, now = Date.now()): Promise<readonly GoogleAccount[]> {
  const result = await manage({ method: "GET", path: CLIPROXY_GOOGLE_ACCOUNTS_PATH }, signal);
  if (result.status !== 200) throw new CliproxyReadError(`CLIProxyAPI refused the account list read (HTTP ${result.status}).`, cliproxyHttpReadFailure(result.status));
  const { files } = object(parsed(result.body, BAD_LIST), BAD_LIST);
  if (!Array.isArray(files)) throw new CliproxyReadError(BAD_LIST, "malformed-response");
  return files.map((file) => object(file, BAD_LIST)).filter((entry) => entry.provider === "antigravity").sort(googleAccountOrder).map((entry) => {
    if (typeof entry.name !== "string" || entry.name === "") throw new CliproxyReadError(BAD_LIST, "malformed-response");
    const pause = googleAccountPause(entry, now);
    return { name: entry.name, state: googleAccountState(entry), ...(pause === undefined ? {} : { pause }), stamp: [entry.updated_at, entry.last_refresh, entry.modtime].map((value) => String(value)).join("|") };
  });
}

/** The names a request uses, and the account's own model each one reaches. */
export const GOOGLE_MODEL_NAMES = [
  ["gemini-4-neon", "gemini-4-neon-high"],
  ["gemini-4-hydrogen", "gemini-4-hydrogen-high"],
  // The bare ID keeps its existing default; each Helium variant is already a native catalog ID.
  [GEMINI_HELIUM_MODEL, `${GEMINI_HELIUM_MODEL}-high`],
  ["gemini-3.8-flash", "gemini-3.8-flash-tiered"],
] as const;

/** Writes the four names and turns paid credits off, only when something differs. Every other entry is kept. */
export async function applyGoogleModelNames(manage: CliproxyManagement, signal?: AbortSignal): Promise<void> {
  let unanswered: unknown;
  for (let attempt = 1; ; attempt += 1) {
    // The section and its tag come from one read, and a conflict or a lost reply is read again before any write.
    const read = await manage({ method: "GET", path: CLIPROXY_OAUTH_CONFIG_PATH }, signal);
    if (read.status !== 200) throw new CliproxyReadError(`CLIProxyAPI refused the OAuth config read (HTTP ${read.status}).`, cliproxyHttpReadFailure(read.status));
    if (read.etag === undefined) throw new CliproxyReadError(BAD_CONFIG, "malformed-response");
    const oauth = object(parsed(read.body, BAD_CONFIG), BAD_CONFIG);
    const next = withGoogleNames(oauth);
    if (next === undefined) return;
    if (attempt > 2) throw new Error("CLIProxyAPI did not confirm the Google model names.", { cause: unanswered });
    let status: number | undefined;
    try {
      ({ status } = await manage({ method: "PUT", path: CLIPROXY_OAUTH_CONFIG_PATH, ifMatch: read.etag, body: next }, signal));
    } catch (error) {
      // A reply that was lost or cannot be read may follow a write that is in, so the section is read again.
      unanswered = error;
      signal?.throwIfAborted();
    }
    if (status !== undefined && status !== 200 && status !== 409 && status !== 412) {
      throw new CliproxyReadError(`CLIProxyAPI refused the Google model names (HTTP ${status}).`, cliproxyHttpReadFailure(status));
    }
  }
}

/** The section as it must be, or undefined when it already is. */
function withGoogleNames(oauth: Record<string, unknown>): Record<string, unknown> | undefined {
  const aliases = object(oauth["model-alias"] ?? {}, BAD_CONFIG);
  const held: unknown = aliases.antigravity ?? [];
  if (!Array.isArray(held)) throw new CliproxyReadError(BAD_CONFIG, "malformed-response");
  const entries = held.map((entry) => object(entry, BAD_CONFIG));
  const providers = object(oauth.providers ?? {}, BAD_CONFIG);
  const antigravity = object(providers.antigravity ?? {}, BAD_CONFIG);
  const right = GOOGLE_MODEL_NAMES.every(([alias, name]) => {
    const named = entries.filter((entry) => entry.alias === alias);
    return named.length === 1 && named[0]!.name === name && named[0]!.fork === true;
  });
  if (right && antigravity["antigravity-credits"] === false) return undefined;
  const ours = new Set<unknown>(GOOGLE_MODEL_NAMES.map(([alias]) => alias));
  return {
    ...oauth,
    "model-alias": { ...aliases, antigravity: [...entries.filter((entry) => !ours.has(entry.alias)), ...GOOGLE_MODEL_NAMES.map(([alias, name]) => ({ ...entries.find((entry) => entry.alias === alias), name, alias, fork: true }))] },
    providers: { ...providers, antigravity: { ...antigravity, "antigravity-credits": false } },
  };
}
