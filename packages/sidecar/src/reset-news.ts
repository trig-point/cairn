import {
  RESET_NEWS_SOURCES, RESET_PROVIDER_NAMES, type ResetNewsStatus, type ResetProvider,
} from "@cairn/contract/fleet";
import { openWalStore } from "./director-inbox.ts";

const USER_AGENT = "limit-reset-reader";
export const RESET_NEWS_CHECK_INTERVAL_MS = 60_000;
const HOUR = 60 * RESET_NEWS_CHECK_INTERVAL_MS;
const MAX_BYTES = 128 * 1024;
const EARLY_DROP_POINTS = 25;
const NEARLY_FULL_PERCENT_USED = 10;

type SourceId = keyof typeof RESET_NEWS_SOURCES;
type Event = {
  provider: ResetProvider;
  key: string;
  kind: "announced" | "landed" | "banked";
  at?: number;
  link?: string;
  text?: string;
  unannounced?: boolean;
};
type Parsed = { providers: ResetProvider[]; events: Event[] };
type Week = { label: string; used: number; measuredAt: number; refreshAt: number; stable: boolean };
type Options = {
  path: string;
  enabled: () => boolean;
  providers: () => ResetProvider[];
  weeks: (provider: ResetProvider) => Week[];
  post: (key: string, text: string) => boolean;
  onError: (error: unknown) => void;
  now?: () => number;
  fetch?: typeof fetch;
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const identifier = (value: unknown) => typeof value === "string" && /^[\w-]{1,100}$/u.test(value) ? value : undefined;
function time(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 32 || !/^\d{4}-\d{2}-\d{2}(?:T.*Z)?$/u.test(value)) return undefined;
  const result = Date.parse(value);
  return Number.isFinite(result) ? result : undefined;
}
function https(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512 || /[\s\p{Cc}\p{Cf}]/u.test(value)) return undefined;
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.username === "" && url.password === "" ? url.href : undefined;
}
function postKey(link: string | undefined, fallback: string): string {
  if (link === undefined) return fallback;
  const url = new URL(link);
  const post = /^\/(?:[^/]+\/status|i\/web\/status)\/(\d+)\/?$/u.exec(url.pathname);
  if (post !== null && ["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(url.hostname)) return `post:${post[1]}`;
  return url.origin + url.pathname.replace(/\/$/u, "");
}

function siAnnouncement(provider: ResetProvider, value: unknown): Event | undefined {
  const row = object(value);
  const id = identifier(row?.tweet_id);
  const link = https(row?.tweet_url);
  if (id === undefined || link === undefined || (row?.reset_type !== "full" && row?.reset_type !== "banked")) return undefined;
  const at = time(row.scheduled_for);
  const text = typeof row.text === "string" ? row.text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 240) : undefined;
  return { provider, key: id, kind: "announced", link, ...(at === undefined ? {} : { at }), ...(text ? { text } : {}) };
}

function siReset(provider: ResetProvider, value: unknown): Event | undefined {
  const row = object(value);
  const id = identifier(row?.id);
  if (id === undefined || row?.kind !== "reset" || typeof row.announced !== "boolean") return undefined;
  const type = row.reset_type;
  if (type !== "full" && type !== "partial" && type !== "banked") return undefined;
  const at = time(type === "banked" ? row.usable_until : row.announced_at);
  if (at === undefined) return undefined;
  const link = https(object(row.source)?.url);
  if (row.announced && link === undefined) return undefined;
  return { provider, key: postKey(link, `si:${id}`), kind: type === "banked" ? "banked" : "landed",
    at, unannounced: !row.announced, ...(link === undefined ? {} : { link }) };
}

function parseSi(value: unknown): Parsed | undefined {
  const rows = object(value)?.data;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 64) return undefined;
  const result: Parsed = { providers: [], events: [] };
  for (const provider of Object.keys(RESET_PROVIDER_NAMES) as ResetProvider[]) {
    const row = object(rows.find(tracker => object(tracker)?.id === provider));
    if (row === undefined || !Object.hasOwn(row, "scheduled_reset") || !Object.hasOwn(row, "active_watch")
      || !Object.hasOwn(row, "latest_reset")) continue;
    result.providers.push(provider);
    const events = [siAnnouncement(provider, row.scheduled_reset), siAnnouncement(provider, row.active_watch), siReset(provider, row.latest_reset)];
    result.events.push(...events.filter(event => event !== undefined));
  }
  return result.providers.length === 0 ? undefined : result;
}

function parseWhen(value: unknown): Parsed | undefined {
  const rows = object(object(value)?.providers);
  if (rows === undefined) return undefined;
  const providers: Record<string, ResetProvider> = { openai: "codex", anthropic: "claude", google: "gemini" };
  const result: Parsed = { providers: [], events: [] };
  for (const [slug, provider] of Object.entries(providers)) {
    const row = object(rows[slug]);
    if (row === undefined || !Object.hasOwn(row, "latest_event")) continue;
    result.providers.push(provider);
    const event = object(row.latest_event);
    if (event?.provider !== slug || event.type !== "regular") continue;
    const link = https(event.source_url);
    const at = time(event.occurred_at);
    if (link === undefined || at === undefined) continue;
    result.events.push({ provider, key: postKey(link, link), kind: "landed", at, link });
  }
  return result.providers.length === 0 ? undefined : result;
}

const SOURCES = [
  { id: "si", path: "/api/v1/trackers", minimum: RESET_NEWS_CHECK_INTERVAL_MS, parse: parseSi },
  { id: "when", path: "/api/v1/latest.json", minimum: 5 * RESET_NEWS_CHECK_INTERVAL_MS, parse: parseWhen },
] as const;

async function readJson(response: Response): Promise<unknown> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw new Error("Reset source unavailable");
  }
  const stream = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await stream.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_BYTES) throw new Error("Reset response too large");
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode()) as unknown;
  } finally {
    await stream.cancel();
  }
}

function retryTime(header: string | null, now: number, minimum: number): number {
  if (header === null) return now + HOUR;
  const time = /^\d+$/u.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isNaN(time) ? now + HOUR : Math.min(Number.MAX_SAFE_INTEGER, Math.max(now + minimum, time));
}

const formatTime = (at: number) => new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
}).format(at) + " ET";

const schema = `
  CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, due INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS baselines (key TEXT PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS weeks (key TEXT PRIMARY KEY, used REAL NOT NULL, measured INTEGER NOT NULL, refresh INTEGER NOT NULL) STRICT;
`;
type Database = ReturnType<typeof openWalStore>;

export class ResetNews {
  private database?: Database;
  private readonly stop = new AbortController();
  private pending = false;
  private readonly options: Options;
  private readonly readings = new Map<SourceId, Parsed>();

  constructor(options: Options) {
    this.options = options;
  }

  read(providers = this.options.providers()): ResetNewsStatus | undefined {
    if (!this.options.enabled() || providers.length === 0) return undefined;
    return {
      si: this.readings.has("si") ? "read" : "unread",
      when: providers.every(provider => provider === "musecode") ? "not-applicable" : this.readings.has("when") ? "read" : "unread",
      announced: providers.filter(provider => this.readings.get("si")?.events.some(event =>
        event.provider === provider && event.kind === "announced") === true),
    };
  }

  async poll(): Promise<void> {
    if (this.pending || this.stop.signal.aborted || !this.options.enabled()) return;
    this.pending = true;
    try {
      const providers = this.options.providers();
      if (providers.length === 0) return;
      const now = (this.options.now ?? Date.now)();
      const database = this.database ??= openWalStore(this.options.path, "reset news", schema);
      const results = await Promise.all(SOURCES.map(source => source.id === "when" && providers.every(provider => provider === "musecode")
        ? undefined : this.pollSource(database, source, now)));
      if (this.stop.signal.aborted) return;
      const current = this.options.providers().filter(provider => providers.includes(provider));
      this.publish(database, current, results);
      this.observeWeeks(database, current);
    } catch (error) {
      if (!this.stop.signal.aborted) this.options.onError(error);
    } finally {
      this.pending = false;
    }
  }

  private async pollSource(database: Database, source: typeof SOURCES[number], now: number) {
    try {
      const state = database.prepare("SELECT due FROM sources WHERE id = ?").get(source.id);
      if (state !== undefined && now < Number(state.due)) return undefined;
      const setDue = database.prepare("INSERT INTO sources VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET due = excluded.due");
      setDue.run(source.id, now + HOUR);
      const response = await (this.options.fetch ?? fetch)(new URL(source.path, RESET_NEWS_SOURCES[source.id].url), {
        headers: { "User-Agent": USER_AGENT }, redirect: "error",
        signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(10_000)]),
      });
      if (this.stop.signal.aborted) return undefined;
      if (response.status === 429) {
        setDue.run(source.id, retryTime(response.headers.get("Retry-After"), (this.options.now ?? Date.now)(), source.minimum));
        await response.body?.cancel();
        throw new Error("Reset source rate limited");
      }
      const parsed = source.parse(await readJson(response));
      if (parsed === undefined) throw new Error("Invalid reset response");
      if (this.stop.signal.aborted) return undefined;
      this.readings.set(source.id, parsed);
      return { id: source.id, ...parsed };
    } catch (error) {
      this.readings.delete(source.id);
      if (!this.stop.signal.aborted) this.options.onError(new Error(`${RESET_NEWS_SOURCES[source.id].name} unread`, {
        cause: error instanceof SyntaxError ? new Error("Invalid JSON") : error,
      }));
      return undefined;
    }
  }

  private publish(database: Database, providers: ResetProvider[], results: ({ id: SourceId } & Parsed | undefined)[]): void {
    const pending = new Map<string, { event: Event; sources: Set<SourceId>; newEvent: boolean }>();
    const readBaseline = database.prepare("SELECT at, event FROM baselines WHERE key = ?");
    const saveBaseline = database.prepare("INSERT INTO baselines VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at, event = excluded.event WHERE excluded.at >= at");
    for (const result of results) {
      if (result === undefined) continue;
      for (const provider of providers.filter(provider => result.providers.includes(provider))) {
        const baseline = `${result.id}:${provider}`;
        const previous = readBaseline.get(baseline);
        if (previous === undefined) {
          const last = result.events.find(event => event.provider === provider && event.kind !== "announced");
          saveBaseline.run(baseline, last?.at ?? 0, last?.key ?? "");
        }
        for (const event of result.events.filter(event => event.provider === provider)) {
          const id = `${provider}:${event.kind === "announced" ? "announced" : "reset"}:${event.key}`;
          const match = pending.get(id) ?? { event, sources: new Set<SourceId>(), newEvent: false };
          match.sources.add(result.id);
          match.newEvent ||= event.kind === "announced" || (event.kind === "banked" && (event.at ?? 0) > (this.options.now ?? Date.now)()) || (previous !== undefined && event.key !== previous.event && (event.at ?? 0) >= Number(previous.at));
          pending.set(id, match);
        }
      }
    }
    for (const [id, { event, sources, newEvent }] of pending) {
      if (event.kind === "banked" && (event.at ?? 0) <= (this.options.now ?? Date.now)()) continue;
      if (!newEvent || !this.options.post(id, this.notice(event, sources, database))) continue;
      if (event.kind === "announced" || event.at === undefined) continue;
      for (const source of sources) saveBaseline.run(`${source}:${event.provider}`, event.at, event.key);
    }
  }

  private notice(event: Event, sources: Set<SourceId>, database: Database): string {
    const name = RESET_PROVIDER_NAMES[event.provider];
    const date = event.at === undefined ? undefined : formatTime(event.at);
    const weeks = this.options.weeks(event.provider);
    const heading = event.kind === "announced" ? `${name} reset announced${date === undefined ? "" : ` for ${date}`}.`
      : event.kind === "banked" ? `Claim the ${name} reset in Settings before ${date}.`
      : `${name} reset reported.${event.unannounced ? " The provider has not posted about it." : ""}`;
    const usage = event.kind === "announced" ? weeks.map(week => `${week.label}: ${100 - Math.round(week.used)}% left`)
      : event.kind === "landed" ? [weeks.some(week => {
        if (!week.stable || event.at === undefined || week.measuredAt < event.at) return false;
        const previous = database.prepare("SELECT used, measured, refresh FROM weeks WHERE key = ?")
          .get(JSON.stringify([event.provider, week.label]));
        return previous !== undefined && Number(previous.measured) <= event.at && Number(previous.refresh) > event.at
          && Number(previous.used) - week.used >= EARLY_DROP_POINTS;
      }) ? "Our accounts show an early drop in weekly use." : "Our accounts have not confirmed the reset."] : [];
    return [heading, event.text, event.link, usage.join(" · ") || undefined, ...[...sources].map(id => {
      const source = RESET_NEWS_SOURCES[id];
      return `Data from ${source.name}: ${source.url}`;
    })].filter(line => line !== undefined).join("\n");
  }

  private observeWeeks(database: Database, providers: ResetProvider[]): void {
    const previous = database.prepare("SELECT used, measured, refresh FROM weeks WHERE key = ?");
    const save = database.prepare("INSERT OR REPLACE INTO weeks VALUES (?, ?, ?, ?)");
    for (const provider of providers) {
      const si = this.readings.get("si");
      const when = this.readings.get("when");
      if (!si?.providers.includes(provider) || !when?.providers.includes(provider)) continue;
      const reported = Math.max(0, ...[...si.events, ...when.events]
        .filter(event => event.provider === provider && event.kind === "landed").map(event => event.at ?? 0));
      for (const week of this.options.weeks(provider).filter(row => row.stable)) {
        const key = JSON.stringify([provider, week.label]);
        const before = previous.get(key);
        if (before !== undefined && week.measuredAt <= Number(before.measured)) continue;
        if (before !== undefined && week.used <= NEARLY_FULL_PERCENT_USED && Number(before.used) - week.used >= EARLY_DROP_POINTS
          && Number(before.refresh) - week.measuredAt > HOUR && reported < Number(before.measured)
          && !this.options.post(`observed:${key}:${week.measuredAt}`, `${RESET_PROVIDER_NAMES[provider]} looks like a reset, no site reports it.\n${week.label}: ${Math.round(Number(before.used))}% to ${Math.round(week.used)}% weekly use.`)) continue;
        save.run(key, week.used, week.measuredAt, week.refreshAt);
      }
    }
  }

  close(): void {
    this.stop.abort();
    this.database?.close();
  }
}
