import { accountPlanText, weightedUsageSentence } from "./account-plan.ts";
import { RESET_NEWS_SOURCES, resetNewsText } from "./provider-account-usage.ts";
import { GEMINI_FAMILY_NAMES, type GeminiAccountUsage, type GeminiKeyUsage, type GeminiUsage, type GeminiUsageWindow, type MuseUsage } from "./gemini-usage.ts";
import type { PlaneUsageWindow, UsageProviderState, UsageSnapshot } from "./provider-account-usage.ts";

type UsageAccount = Extract<UsageProviderState, { status: "fresh" }>["accounts"][number];
type FormatTime = (instant: number) => string;

const NO_GATEWAY = "No shared accounts in use";
const NOT_SHARING: Record<Exclude<UsageAccount["accountState"], "active" | "unknown">, string> = {
  "sign-in-required": "needs a sign-in", refused: "refused", off: "turned off",
};

/** What the account has left in percent, or null when it cannot be told. Codex accounts can report a week and no five-hour window. */
export function accountRoom({ accountState, plan, fiveHour, weekly }: UsageAccount): number | null {
  if (plan?.kind === "billed-per-use" || accountState !== "active" || weekly.status !== "available" || weekly.stale
    || (fiveHour.status === "available" && fiveHour.stale)) return null;
  return 100 - Math.max(fiveHour.status === "available" ? Math.round(fiveHour.percentUsed) : 0, Math.round(weekly.percentUsed));
}

// The generic name stays right when the clocks change.
const zoneName = (now: number, timeZone: string | undefined): string | undefined =>
  new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" }).formatToParts(now)
    .find(part => part.type === "timeZoneName")?.value;

function timeFormat(now: number, timeZone: string | undefined): FormatTime {
  const day = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "short", day: "numeric" });
  const date = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" });
  const clock = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  // Some ICU versions put a narrow no-break space before AM and PM.
  const plain = (text: string) => text.replace(/\u202f/gu, " ");
  return instant => plain(day.format(instant) === day.format(now)
    ? clock.format(instant) : `${date.format(instant)}, ${clock.format(instant)}`);
}

const resetTime = (window: PlaneUsageWindow): number | undefined =>
  window.status === "available" && window.resetAt !== null ? Date.parse(window.resetAt) : undefined;

// A current week at 100 percent is full whatever an old 5-hour reading says, which the judge's `accountRoom` leaves unknown.
const summaryRoom = (account: UsageAccount): number | null => {
  const { accountState, weekly } = account;
  return accountState === "active" && weekly.status === "available" && !weekly.stale && Math.round(weekly.percentUsed) >= 100
    ? 0 : accountRoom(account);
};

/** When a full account has room again: the later reset of its full windows. */
function freeAt({ fiveHour, weekly }: UsageAccount): number | undefined {
  const resets = [fiveHour, weekly].filter(window => window.status === "available" && !window.stale && Math.round(window.percentUsed) >= 100).map(resetTime);
  return resets.every(reset => reset !== undefined) ? Math.max(...resets) : undefined;
}

function firstAfter(now: number, instants: readonly (number | undefined)[]): number | undefined {
  const later = instants.filter(instant => instant !== undefined).filter(instant => instant > now);
  return later.length === 0 ? undefined : Math.min(...later);
}

function poolSummary(name: string, accounts: readonly UsageAccount[], now: number, format: FormatTime): string {
  const sharing = accounts.filter(({ accountState }) => accountState === "active" || accountState === "unknown");
  if (sharing.length === 0) return `${name}: no account is sharing the work`;
  const pooled = sharing.filter(({ plan }) => plan?.kind !== "billed-per-use");
  if (pooled.length === 0) return `${name}: only billed-per-use accounts are sharing the work`;
  const rooms = pooled.map(account => ({ account, room: summaryRoom(account) }));
  const free = rooms.filter(({ room }) => room !== null && room > 0).length;
  const unknown = rooms.filter(({ room }) => room === null).length;
  const parts = [`${name}: ${free} of ${pooled.length} accounts can take requests.`];
  if (unknown > 0) parts.push(`${unknown} not known.`);
  const readWeeks = pooled.flatMap(({ weekly }) => weekly.status === "available" && !weekly.stale ? [weekly] : []);
  const weeks = readWeeks.map(weekly => Math.round(weekly.percentUsed));
  if (weeks.length > 0) {
    const [least, most] = [Math.min(...weeks), Math.max(...weeks)];
    parts.push(`Week used: ${least === most ? `${most}%` : `${least}% to ${most}%`}.`);
  }
  const full = rooms.filter(({ room }) => room === 0);
  const freeTimes = full.map(({ account }) => freeAt(account));
  // An unknown account, or a full one with no reset still to come, could be the first one free, so no time is given.
  const next = full.length > 0
    ? unknown === 0 && freeTimes.every(time => time !== undefined && time > now) ? firstAfter(now, freeTimes) : undefined
    : firstAfter(now, readWeeks.map(resetTime));
  if (next !== undefined) parts.push(`${full.length > 0 ? "Next one free" : "First week resets"}: ${format(next)}`);
  return parts.join(" ");
}

function windowText(label: string, window: PlaneUsageWindow, missing: string, format: FormatTime): string {
  if (window.status === "unavailable") return `${label} ${missing}`;
  if (window.stale) return `${label} old reading`;
  const reset = resetTime(window);
  return `${label} ${Math.round(window.percentUsed)}%${reset === undefined ? "" : `, resets ${format(reset)}`}`;
}

function accountText(account: UsageAccount, format: FormatTime): string {
  const { accountState, plan, fiveHour, weekly } = account;
  const planLabel = accountPlanText(plan);
  if (accountState === "sign-in-required" || accountState === "refused" || accountState === "off") return `${planLabel} · ${NOT_SHARING[accountState]}`;
  const windows = `${windowText("5 hours", fiveHour, "not reported", format)} · ${windowText("week", weekly, "not read", format)}`;
  return accountState === "unknown" ? `${planLabel} · state not known · ${windows}` : `${planLabel} · ${windows}`;
}

function rows(entries: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(0, ...entries.map(([name]) => name.length));
  return entries.map(([name, text]) => `  ${name.padEnd(width)}  ${text}`);
}

function providerLines(name: string, state: UsageProviderState, now: number, format: FormatTime): string[] {
  if (state.status === "unconfigured") return [`${name}: ${NO_GATEWAY.toLowerCase()}`];
  if (state.status === "unavailable") {
    const last = state.lastObservedAt === null ? "" : `, last read ${format(Date.parse(state.lastObservedAt))}`;
    return [`${name}: ${state.reason === "stale" ? "old reading" : "not read"}${last}`];
  }
  const weighted = weightedUsageSentence(state.accounts, now, format);
  // The number is the account's place in the list, which the gateway keeps in one order.
  return [poolSummary(name, state.accounts, now, format), ...(weighted === undefined ? [] : [`  ${weighted}`]),
    ...rows(state.accounts.map((account, index) => [account.displayLabel ?? `${name} ${index + 1}`, accountText(account, format)] as const))];
}

type GeminiRead = Extract<GeminiUsage, { status: "available" }>;
type GeminiWindowReason = Extract<GeminiUsageWindow, { status: "unavailable" }>["reason"];

const GEMINI_KEY_STATE: Partial<Record<NonNullable<GeminiKeyUsage["state"]>, string>> = {
  disabled: "turned off",
};

const GEMINI_WINDOW_REASON: Readonly<Record<GeminiWindowReason, string>> = {
  refused: "Google refused the reading",
  stopped: "reading stopped",
  failed: "not read",
  "not-asked": "not read",
  "not-understood": "not understood",
  reading: "limits are being read",
};

function ageText(ageMs: number): string {
  const minutes = Math.floor(Math.max(0, ageMs) / 60_000);
  if (minutes < 1) return "under 1m old";
  if (minutes < 60) return `${minutes}m old`;
  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? `${hours}h old` : `${hours}h ${rest}m old`;
  }
  return `${Math.floor(minutes / (24 * 60))}d old`;
}

function geminiWindowText(label: string, window: GeminiUsageWindow | undefined, now: number, format: FormatTime): string {
  if (window === undefined) return `${label} not read`;
  if (window.status === "unavailable") return `${label} ${GEMINI_WINDOW_REASON[window.reason]}`;
  const reset = window.resetAt === null ? undefined : Date.parse(window.resetAt);
  const passed = reset !== undefined && reset <= now;
  const old = window.stale || passed ? ` (${ageText(now - Date.parse(window.measuredAt))})` : "";
  if (passed) return `${label} was ${Math.round(window.percentUsed)}%, reset since${old}`;
  return `${label} ${Math.round(window.percentUsed)}%${reset === undefined ? "" : `, resets ${format(reset)}`}${old}`;
}

function geminiAccountText(row: GeminiAccountUsage, now: number, format: FormatTime): string {
  const { state, pausedUntil, fiveHour, weekly } = row;
  if (state === "sign-in-required" || state === "refused" || state === "off") return NOT_SHARING[state];
  const windows = `${geminiWindowText("5 hours", fiveHour, now, format)} · ${geminiWindowText("week", weekly, now, format)}`;
  if (state === "active") return windows;
  if (state === "paused") return `paused${pausedUntil === null ? "" : ` until ${format(Date.parse(pausedUntil))}`} · ${windows}`;
  return `state not known · ${windows}`;
}

function geminiKeyText(row: GeminiKeyUsage): string {
  const state = row.state === null ? "state not known" : GEMINI_KEY_STATE[row.state] ?? row.state;
  const counts = row.counts === null ? "requests not read" : `${row.counts.success} worked, ${row.counts.failed} failed`;
  return `${state} · ${counts}`;
}

function geminiHalf(kind: string, half: GeminiRead["accounts" | "keys"], readingLimits = false): string | undefined {
  if (half.status === "not-read") return readingLimits ? "limits are being read" : `${kind} not read`;
  const flags = [half.stale ? "old reading" : undefined, readingLimits ? "limits are being read" : undefined].filter(flag => flag !== undefined);
  const suffix = flags.length === 0 ? "" : ` (${flags.join(", ")})`;
  if (half.rows.length === 0) return suffix === "" ? undefined : `no ${kind}${suffix}`;
  const unknown = half.rows.filter(row => row.state === null || row.state === "unknown").length;
  if (unknown === half.rows.length) return `state of ${unknown} ${kind} not known${suffix}`;
  const active = half.rows.filter(row => row.state === "active").length;
  return `${active} of ${half.rows.length} ${kind} active${unknown > 0 ? ` (${unknown} not known)` : ""}${suffix}`;
}

function geminiLines(gemini: GeminiUsage | undefined, now: number, format: FormatTime): string[] {
  if (gemini === undefined || gemini.status === "not-installed") return [`Gemini: ${NO_GATEWAY.toLowerCase()}`];
  if (gemini.status === "unavailable") return [gemini.limitsReading === true ? "Gemini: limits are being read" : "Gemini: not read"];
  const { accounts, keys } = gemini;
  const accountEntries = accounts.status === "read"
    ? accounts.rows.map((row, index) => [`Gemini ${index + 1}`, `${geminiAccountText(row, now, format)}${accounts.stale ? " · old reading" : ""}`] as const)
    : [];
  const keyEntries = keys.status === "read"
    ? keys.rows.map((row, index) => [`Gemini key ${index + 1}`, `${geminiKeyText(row)}${keys.stale ? " · old reading" : ""}`] as const)
    : [];
  const halves = [geminiHalf("accounts", accounts, gemini.limitsReading === true), geminiHalf("keys", keys)].filter(half => half !== undefined);
  const pausedLines = accounts.status === "read"
    ? (gemini.pausedModels ?? []).filter(({ until }) => until === null || Date.parse(until) > now)
      .map(({ family, until }) => `  ${GEMINI_FAMILY_NAMES[family]} paused${until === null ? "" : ` until ${format(Date.parse(until))}`}${accounts.stale ? " · old reading" : ""}`)
    : [];
  return [`Gemini: ${halves.join(", ") || "no accounts or keys"}`, ...rows([...accountEntries, ...keyEntries]), ...pausedLines];
}

const MUSE_UNAVAILABLE = {
  "no-account": "no account", "not-asked": "not read yet", refused: "Meta refused the reading",
  stopped: "reading stopped", failed: "could not read", "subscription-inactive": "subscription inactive",
  "container-stopped": "gateway stopped", "helper-unavailable": "usage helper unavailable. On the gateway machine, run: cairn model-gateway login",
  moving: "gateway moving", reading: "limits are being read",
};

function museLines(muse: MuseUsage | undefined, now: number, format: FormatTime): string[] {
  if (muse === undefined || muse.status === "not-installed") return [];
  if (muse.status === "unavailable") return [`Muse Code: ${MUSE_UNAVAILABLE[muse.reason]}`];
  const window = (label: string, key: "fiveHour" | "weekly") => {
    const value = muse[key];
    if (typeof value === "string") return `${label} ${value === "not-reported" ? "not reported" : "not understood"}`;
    return geminiWindowText(label, { status: "available", ...value, measuredAt: muse.measuredAt, stale: muse.stale[key] }, now, format);
  };
  return [`Muse Code: ${window("5 hours", "fiveHour")} · ${window("week", "weekly")}`];
}

/** One line per provider at the left edge, then its accounts indented, then the zone. Times are in `timeZone`, by default the reader's. */
export function usageSummary({ providers: { claude, codex }, gemini, muse, resetNews }: UsageSnapshot, now: number, timeZone?: string): string {
  if (claude.status === "unconfigured" && codex.status === "unconfigured" && (gemini?.status ?? "not-installed") === "not-installed" && (muse?.status ?? "not-installed") === "not-installed" && resetNews === undefined) {
    return NO_GATEWAY;
  }
  const format = timeFormat(now, timeZone);
  return [...providerLines("Claude", claude, now, format), ...providerLines("Codex", codex, now, format), ...geminiLines(gemini, now, format), ...museLines(muse, now, format),
    ...(resetNews === undefined ? [] : [[resetNewsText(resetNews),
      ...Object.entries(RESET_NEWS_SOURCES).filter(([id]) => id !== "posts" || resetNews.posts === "read" || resetNews.posts === "incomplete")
        .map(([, source]) => `Data from ${source.name}: ${source.url}`)].join(" · ")]),
    `Times: ${zoneName(now, timeZone)}`].join("\n");
}
