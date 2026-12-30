import { DIRECTOR_INBOX_MAX_UNREAD_BYTES, DIRECTOR_MESSAGE_MAX_BYTES } from "@cairn/contract";
import {
  RESET_NEWS_SOURCES, RESET_PROVIDER_NAMES, type ResetNewsStatus, type ResetProvider,
} from "@cairn/contract/fleet";
import { inTransaction, openWalStore } from "./director-inbox.ts";

const USER_AGENT = "limit-reset-reader";
const MINUTE_MS = 60_000;
const HOUR = 60 * MINUTE_MS;
const MAX_BYTES = 128 * 1024;

type SourceId = keyof typeof RESET_NEWS_SOURCES;
type Event = {
  provider: ResetProvider;
  key: string;
  kind: "announced" | "landed" | "banked";
  at?: number;
  observed?: number;
  link?: string;
  text?: string;
  unannounced?: boolean;
};
type Parsed = { providers: ResetProvider[]; events: Event[] };
type Reading = Parsed & { id: SourceId };
type Joined = { event: Event; sources: Set<SourceId>; newEvent: boolean };
type ComparedProvider = "codex" | "gemini";
const comparedProviders: readonly ComparedProvider[] = ["codex", "gemini"];
export type ResetAccountSample = { id: string; used: number; measuredAt: number; refreshAt: number };
type Accounts = {
  presence: Partial<Record<ResetProvider, boolean>>;
  codexWeeks: string[];
  samples?: Partial<Record<ComparedProvider, ResetAccountSample[]>>;
};
type Options = {
  path: string;
  enabled: () => boolean;
  accounts: () => Accounts | Promise<Accounts>;
  post: (key: string, text: string) => boolean;
  onError: (error: unknown) => void;
  now?: () => number;
  fetch?: (url: URL, options: RequestInit) => Promise<Response>;
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const identifier = (value: unknown) => typeof value === "string" && /^[\w-]{1,100}$/u.test(value) ? value : undefined;
function time(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 32 || !/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/u.test(value)) return undefined;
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
  if (id === undefined || link === undefined || (row?.reset_type !== "full" && row?.reset_type !== "banked" && row?.reset_type !== "partial")) return undefined;
  const at = time(row.scheduled_for);
  const observed = time(row.observed_at);
  const text = typeof row.text === "string" ? row.text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 240) : undefined;
  return { provider, key: id, kind: "announced", link, ...(observed === undefined ? {} : { observed }), ...(at === undefined ? {} : { at }), ...(text ? { text } : {}) };
}

function siReset(provider: ResetProvider, value: unknown): Event | undefined {
  const row = object(value);
  const id = identifier(row?.id);
  if (id === undefined || row?.kind !== "reset" || typeof row.announced !== "boolean") return undefined;
  const type = row.reset_type;
  if (type !== "full" && type !== "partial" && type !== "banked") return undefined;
  const observed = time(row.announced_at);
  const at = type === "banked" ? time(row.usable_until) : observed;
  if (at === undefined) return undefined;
  const link = https(object(row.source)?.url);
  if (row.announced && link === undefined) return undefined;
  return { provider, key: postKey(link, `si:${id}`), kind: type === "banked" ? "banked" : "landed",
    at, ...(observed === undefined ? {} : { observed }), unannounced: !row.announced, ...(link === undefined ? {} : { link }) };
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
  { id: "si", path: "/api/v1/trackers", minimum: MINUTE_MS, parse: parseSi },
  { id: "when", path: "/api/v1/latest.json", minimum: 5 * MINUTE_MS, parse: parseWhen },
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

function boundedWeeklyUsage(weeks: string[]): string {
  const budget = Math.min(DIRECTOR_MESSAGE_MAX_BYTES, DIRECTOR_INBOX_MAX_UNREAD_BYTES) / 3;
  const lines: string[] = [];
  let bytes = 0;
  for (const week of weeks) {
    bytes += Buffer.byteLength(JSON.stringify(week)) + Buffer.byteLength(" · ");
    if (bytes > budget) break;
    lines.push(week);
  }
  if (lines.length < weeks.length) lines.push(`and ${weeks.length - lines.length} more`);
  return lines.join(" · ");
}

const schema = `
  CREATE TABLE IF NOT EXISTS tracker_start (singleton INTEGER PRIMARY KEY, at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS source_status (id TEXT PRIMARY KEY, data TEXT NOT NULL, readable INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, due INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS reset_source_times (id TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS reset_samples (
    provider TEXT NOT NULL, id TEXT NOT NULL, used REAL NOT NULL, measured INTEGER NOT NULL, refresh INTEGER NOT NULL,
    PRIMARY KEY (provider, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS reset_drops (
    provider TEXT NOT NULL, id TEXT NOT NULL, before_use REAL NOT NULL, after_use REAL NOT NULL,
    since INTEGER NOT NULL, measured INTEGER NOT NULL, PRIMARY KEY (provider, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS installed_accounts (provider TEXT PRIMARY KEY) STRICT;
`;
type Database = ReturnType<typeof openWalStore>;

export class ResetNews {
  private database?: Database;
  private readonly stop = new AbortController();
  private pending = false;
  private readonly options: Options;
  private providers: ResetProvider[] = [];
  private readonly readings = new Map<SourceId, { data: Parsed; readable: boolean; readAt?: number }>();

  constructor(options: Options) {
    this.options = options;
  }

  read(): ResetNewsStatus | undefined {
    const providers = this.providers;
    if (!this.options.enabled() || providers.length === 0) return undefined;
    const si = this.readings.get("si");
    return {
      si: si?.readable === true ? "read" : "unread",
      when: this.readings.get("when")?.readable === true ? "read" : "unread",
      announced: si?.readable === true ? providers.filter(provider => si.data.events.some(event =>
        event.provider === provider && event.kind === "announced")) : [],
    };
  }

  async poll(): Promise<void> {
    if (this.pending || this.stop.signal.aborted || !this.options.enabled()) return;
    this.pending = true;
    try {
      const now = (this.options.now ?? Date.now)();
      const database = this.database ??= this.openDatabase();
      database.prepare("INSERT OR IGNORE INTO tracker_start VALUES (1, ?)").run(now);
      const { presence, codexWeeks, samples } = await this.options.accounts();
      if (this.stop.signal.aborted) return;
      this.providers = this.updateInstalled(database, presence);
      if (this.providers.length === 0) return;
      const start = database.prepare("SELECT at FROM tracker_start WHERE singleton = 1").get()?.at;
      if (typeof start !== "number") throw new Error("Missing reset tracker start time");
      const fetchAt = (this.options.now ?? Date.now)();
      await Promise.all(SOURCES.map(source => this.pollSource(database, source, fetchAt)));
      if (this.stop.signal.aborted) return;
      const results = SOURCES.flatMap(source => {
        const state = this.readings.get(source.id);
        return state?.readable === true ? [{ id: source.id, ...state.data }] : [];
      });
      this.publish(this.providers, results, codexWeeks, start, now);
      for (const provider of comparedProviders) {
        if (!this.providers.includes(provider)) continue;
        this.compare(database, provider, samples?.[provider] ?? []);
      }
    } catch (error) {
      if (!this.stop.signal.aborted) this.options.onError(error);
    } finally {
      this.pending = false;
    }
  }

  private updateInstalled(database: Database, presence: Partial<Record<ResetProvider, boolean>>): ResetProvider[] {
    const providers = Object.keys(RESET_PROVIDER_NAMES) as ResetProvider[];
    for (const provider of providers) {
      if (presence[provider] === true) database.prepare("INSERT OR IGNORE INTO installed_accounts VALUES (?)").run(provider);
      if (presence[provider] === false) database.prepare("DELETE FROM installed_accounts WHERE provider = ?").run(provider);
    }
    return providers.filter(provider => database.prepare("SELECT 1 FROM installed_accounts WHERE provider = ?").get(provider) !== undefined);
  }

  private openDatabase(): Database {
    const database = openWalStore(this.options.path, "reset news", schema);
    try {
      for (const source of SOURCES) {
        const stored = database.prepare("SELECT data, readable FROM source_status WHERE id = ?").get(source.id);
        if (stored === undefined) continue;
        try {
          const data = source.parse(JSON.parse(String(stored.data)));
          if (data === undefined) throw new Error("Invalid stored reset reading");
          const readAt = database.prepare("SELECT at FROM reset_source_times WHERE id = ?").get(source.id)?.at;
          this.readings.set(source.id, { data, readable: stored.readable === 1, ...(typeof readAt === "number" ? { readAt } : {}) });
        } catch (error) {
          database.prepare("DELETE FROM source_status WHERE id = ?").run(source.id);
          this.options.onError(new Error(`Discarded stored ${RESET_NEWS_SOURCES[source.id].name} reading`, { cause: error }));
        }
      }
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private async pollSource(database: Database, source: typeof SOURCES[number], now: number): Promise<void> {
    try {
      const state = database.prepare("SELECT due FROM sources WHERE id = ?").get(source.id);
      if (state !== undefined && now < Number(state.due)) return;
      const setDue = database.prepare("INSERT INTO sources VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET due = excluded.due");
      setDue.run(source.id, now + HOUR);
      const response = await (this.options.fetch ?? fetch)(new URL(source.path, RESET_NEWS_SOURCES[source.id].url), {
        headers: { "User-Agent": USER_AGENT }, redirect: "error",
        signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(10_000)]),
      });
      if (this.stop.signal.aborted) return;
      if (response.status === 429) {
        setDue.run(source.id, retryTime(response.headers.get("Retry-After"), (this.options.now ?? Date.now)(), source.minimum));
        await response.body?.cancel();
        throw new Error("Reset source rate limited");
      }
      const body = await readJson(response);
      const parsed = source.parse(body);
      if (parsed === undefined) throw new Error("Invalid reset response");
      if (this.stop.signal.aborted) return;
      inTransaction(database, () => {
        database.prepare("INSERT OR REPLACE INTO source_status VALUES (?, ?, 1)").run(source.id, JSON.stringify(body));
        database.prepare("INSERT OR REPLACE INTO reset_source_times VALUES (?, ?)").run(source.id, now);
      });
      this.readings.set(source.id, { data: parsed, readable: true, readAt: now });
    } catch (error) {
      const previous = this.readings.get(source.id);
      if (previous !== undefined && !this.stop.signal.aborted) {
        database.prepare("UPDATE source_status SET readable = 0 WHERE id = ?").run(source.id);
        this.readings.set(source.id, { ...previous, readable: false });
      }
      if (!this.stop.signal.aborted) this.options.onError(new Error(`${RESET_NEWS_SOURCES[source.id].name} unread`, {
        cause: error,
      }));
    }
  }

  private joinReading(result: Reading, provider: ResetProvider, pending: Map<string, Joined>, start: number): void {
    const events = result.events.filter(event => event.provider === provider);
    for (const event of events) {
      const kind = event.kind;
      const id = `${provider}:${kind}:${event.key}`;
      const match = pending.get(id) ?? { event, sources: new Set<SourceId>(), newEvent: false };
      match.sources.add(result.id);
      match.newEvent ||= event.kind !== "landed" || (event.at ?? 0) > start;
      pending.set(id, match);
    }
  }

  private publish(providers: ResetProvider[], results: Reading[], codexWeeks: string[], start: number, now: number): void {
    const pending = new Map<string, Joined>();
    for (const result of results) {
      for (const provider of providers.filter(provider => result.providers.includes(provider))) {
        this.joinReading(result, provider, pending, start);
      }
    }
    for (const [id, { event, sources, newEvent }] of pending) {
      if (!newEvent || (event.kind === "banked" && (event.at ?? 0) <= now)) continue;
      this.options.post(id, this.notice(event, sources, codexWeeks));
    }
  }

  private notice(event: Event, sources: Set<SourceId>, codexWeeks: string[]): string {
    const name = RESET_PROVIDER_NAMES[event.provider];
    const date = event.at === undefined ? undefined : formatTime(event.at);
    const heading = event.kind === "announced" ? `${name} reset announced${date === undefined ? "" : ` for ${date}`}.`
      : event.kind === "banked" ? `Claim the ${name} reset in Settings before ${date}.`
      : `${name} reset reported.${event.unannounced ? " The provider has not posted about it." : ""}`;
    const usage = event.kind === "announced" && event.provider === "codex" ? boundedWeeklyUsage(codexWeeks) : "";
    return [heading, event.text === undefined ? undefined : `“${event.text}”`, event.link, usage || undefined, ...[...sources].map(id => {
      const source = RESET_NEWS_SOURCES[id];
      return `Data from ${source.name}: ${source.url}`;
    })].filter(line => line !== undefined).join("\n");
  }

  private compare(database: Database, provider: ComparedProvider, samples: ResetAccountSample[]): void {
    const previous = database.prepare("SELECT used, measured, refresh FROM reset_samples WHERE provider = ? AND id = ?");
    const saveSample = database.prepare("INSERT OR REPLACE INTO reset_samples VALUES (?, ?, ?, ?, ?)");
    const saveDrop = database.prepare("INSERT OR IGNORE INTO reset_drops VALUES (?, ?, ?, ?, ?, ?)");
    inTransaction(database, () => {
      for (const sample of samples) {
        if (samples.filter(row => row.id === sample.id).length !== 1) continue;
        const before = previous.get(provider, sample.id);
        if (before !== undefined && sample.measuredAt <= Number(before.measured)) continue;
        if (before !== undefined && Number(before.refresh) > sample.measuredAt
          && Number(before.used) - sample.used >= 25 && sample.used <= 10) {
          saveDrop.run(provider, sample.id, Number(before.used), sample.used, Number(before.measured), sample.measuredAt);
        }
        saveSample.run(provider, sample.id, sample.used, sample.measuredAt, sample.refreshAt);
      }
    });
    const drops = database.prepare("SELECT * FROM reset_drops WHERE provider = ? ORDER BY id").all(provider);
    if (drops.length === 0) return;
    const measured = Math.max(...drops.map(drop => Number(drop.measured)));
    const since = Math.min(...drops.map(drop => Number(drop.since)));
    const reports = [...this.readings.values()].flatMap(reading => reading.data.events)
      .filter(event => event.provider === provider && this.matchesDrop(event, since, measured));
    const report = reports.find(event => event.kind === "landed") ?? reports[0];
    if (report === undefined && !SOURCES.every(({ id }) => {
      const reading = this.readings.get(id);
      return reading?.readable === true && reading.data.providers.includes(provider) && (reading.readAt ?? 0) >= measured;
    })) return;
    const name = RESET_PROVIDER_NAMES[provider];
    const heading = report === undefined ? `${name} looks like a reset, no site reports it.` : `${name} reset landed.`;
    const lines = drops.map((drop, index) => `Account ${index + 1}: ${Math.round(Number(drop.before_use))}% to ${Math.round(Number(drop.after_use))}%`);
    const key = report === undefined ? String(measured) : `${report.kind}:${report.key}`;
    if (this.options.post(`observed:${provider}:${key}`, `${heading}\n${boundedWeeklyUsage(lines)}`)) {
      database.prepare("DELETE FROM reset_drops WHERE provider = ?").run(provider);
    }
  }

  private matchesDrop(event: Event, since: number, measured: number): boolean {
    if (event.kind === "landed") return event.at !== undefined && event.at >= since && event.at <= measured;
    if (event.kind === "banked") return event.observed !== undefined && event.observed <= measured && (event.at ?? 0) >= measured;
    return (event.observed ?? event.at ?? Infinity) <= measured && (event.at ?? (event.observed ?? 0) + 48 * HOUR) >= since;
  }

  nextPollDelay(): number {
    if (this.providers.length === 0 || this.database === undefined || this.stop.signal.aborted) return HOUR;
    const due = this.database.prepare("SELECT min(due) AS due FROM sources").get()?.due;
    if (typeof due !== "number") return HOUR;
    return Math.max(1000, Math.min(HOUR, due - (this.options.now ?? Date.now)()));
  }

  close(): void {
    this.stop.abort();
    this.database?.close();
  }
}
