import { isAbsolute } from "node:path";
import { DIRECTOR_INBOX_MAX_UNREAD_BYTES, DIRECTOR_MESSAGE_MAX_BYTES } from "@cairn/contract";
import {
  RESET_NEWS_SOURCES, RESET_PROVIDER_NAMES, type ResetNewsStatus, type ResetProvider,
} from "@cairn/contract/fleet";
import { inTransaction, openWalStore } from "./director-inbox.ts";
import { readPrivateSecret } from "./private-secret.ts";

const USER_AGENT = "limit-reset-reader";
const MINUTE_MS = 60_000;
const HOUR = 60 * MINUTE_MS;
const REPORT_WAIT = HOUR;
const REPORT_SKEW = 10 * MINUTE_MS;
const POST_DROP_WINDOW = 2 * HOUR;
const DROP_GROUP_WINDOW = HOUR + REPORT_SKEW;
const DROP_EXPIRY = 48 * HOUR;
const MAX_BYTES = 128 * 1024;
const POST_LOOKBACK = 2 * HOUR;
const POST_KEY_RECHECK = 5 * MINUTE_MS;
const POST_PAGE_LIMIT = 5;
const PAGE_TIMEOUT = 10_000;
const POST_EPOCH = 1288834974657n;
const POST_AUTHORS = new Map<string, "codex" | "gemini">([
  ["thsottiaux", "codex"], ["_mohansolo", "gemini"], ["_anshulr", "gemini"],
]);
const POST_QUERY = `(${[...POST_AUTHORS.keys()].map(author => `from:${author}`).join(" OR ")})`;

type PostsStatus = NonNullable<ResetNewsStatus["posts"]>;
type PostsReading = { upTo: number | null; startedAt?: number; status: PostsStatus; events: Event[] };
type PostsPage = { kind: "data"; cursor?: string; rows: NonNullable<ReturnType<typeof readPost>>[] }
  | { kind: "unpaid" | "refused" };
type PostsKey = { kind: "ready"; key: string } | { kind: "refused"; reason: string };

type SourceId = keyof typeof RESET_NEWS_SOURCES;
type Event = {
  provider: ResetProvider;
  key: string;
  kind: "announced" | "landed" | "banked" | "posted";
  at?: number;
  observed?: number;
  link?: string;
  text?: string;
  unannounced?: boolean;
};
type Parsed = { providers: ResetProvider[]; events: Event[] };
type Reading = Parsed & { id: SourceId };
type ComparedProvider = "codex" | "gemini";
export type ResetAccountSample = { id: string; used: number; measuredAt: number; refreshAt: number | null };
type Accounts = {
  presence: Partial<Record<ResetProvider, boolean>>;
  codexWeeks: string[];
  museCatalogs?: readonly [string, boolean][];
  samples?: Partial<Record<ComparedProvider, ResetAccountSample[]>>;
};
type Options = {
  path: string;
  enabled: () => boolean;
  accounts: () => Accounts | Promise<Accounts>;
  post: (key: string, text: string, confirmation?: boolean | "announced" | "landed" | "drop") => boolean;
  onError: (error: unknown) => void;
  resetPosts?: unknown;
  readSecret?: (path: string) => ReturnType<typeof readPrivateSecret>;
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

const cleanQuote = (value: string) => value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").replace(/["“”„‟«»〝〞〟＂]/gu, "'").trim().slice(0, 240);
const postNumber = (key: string) => /^(?:post:)?(\d+)$/u.exec(key)?.[1];

function postsPageEnd(next: string | undefined, last: string | undefined, hasRows: boolean): "read" | "incomplete" | undefined {
  // Assume an empty page ends the search even if it carries a cursor.
  if (!next || !hasRows) return "read";
  return next === last ? "incomplete" : undefined;
}

function privateKeyProblem(path: string, reason: string, cause: unknown): string {
  const code = object(cause)?.code;
  return typeof code === "string" && /^E[A-Z0-9]{1,19}$/u.test(code) ? `${code}: ${path}` : reason;
}

function readPost(value: unknown): { id: string; event?: Event } | undefined {
  const row = object(value);
  const id = row?.id_str;
  const name = object(row?.user)?.screen_name;
  if (typeof id !== "string" || !/^\d{1,20}$/u.test(id) || typeof name !== "string") return undefined;
  const author = name.toLowerCase();
  const provider = POST_AUTHORS.get(author);
  if (provider === undefined || typeof row?.full_text !== "string" || row.full_text.trim() === "") return undefined;
  if (row.retweeted_status != null || !/\bresets?\b|\bresetting\b/iu.test(row.full_text)) return { id };
  return { id, event: { provider, kind: "posted", key: `post:${id}`, observed: Number((BigInt(id) >> 22n) + POST_EPOCH),
    text: cleanQuote(row.full_text), link: `https://x.com/${author}/status/${id}` } };
}

function siAnnouncement(provider: ResetProvider, value: unknown): Event | undefined {
  const row = object(value);
  const id = identifier(row?.tweet_id);
  const link = https(row?.tweet_url);
  if (id === undefined || link === undefined || (row?.reset_type !== "full" && row?.reset_type !== "banked" && row?.reset_type !== "partial")) return undefined;
  const at = time(row.scheduled_for);
  const observed = time(row.observed_at);
  if (at === undefined && observed === undefined) return undefined;
  const text = typeof row.text === "string" ? cleanQuote(row.text) : undefined;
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
    const fields = [row.scheduled_reset, row.active_watch, row.latest_reset];
    const events = [siAnnouncement(provider, row.scheduled_reset), siAnnouncement(provider, row.active_watch), siReset(provider, row.latest_reset)];
    if (fields.every((field, index) => field === null || events[index] !== undefined)) result.providers.push(provider);
    result.events.push(...events.filter(event => event !== undefined));
  }
  return result.providers.length === 0 && result.events.length === 0 ? undefined : result;
}

function parseWhen(value: unknown): Parsed | undefined {
  const rows = object(object(value)?.providers);
  if (rows === undefined) return undefined;
  const providers: Record<string, ResetProvider> = { openai: "codex", anthropic: "claude", google: "gemini" };
  const result: Parsed = { providers: [], events: [] };
  for (const [slug, provider] of Object.entries(providers)) {
    const row = object(rows[slug]);
    if (row === undefined || !Object.hasOwn(row, "latest_event")) continue;
    if (row.latest_event === null) { result.providers.push(provider); continue; }
    const event = object(row.latest_event);
    if (event?.provider !== slug || (event.type !== "regular" && event.type !== "policy")) continue;
    const link = https(event.source_url);
    const at = time(event.occurred_at);
    if (link === undefined || at === undefined) continue;
    result.providers.push(provider);
    if (event.type === "regular") result.events.push({ provider, key: postKey(link, link), kind: "landed", at, link });
  }
  return result.providers.length === 0 && result.events.length === 0 ? undefined : result;
}

const SOURCES = [
  { id: "si", path: "/api/v1/trackers", minimum: MINUTE_MS, parse: parseSi },
  { id: "when", path: "/api/v1/latest.json", minimum: 5 * MINUTE_MS, parse: parseWhen },
] as const;

class ResetResponseTooLarge extends Error {
  constructor() { super("Reset response too large"); }
}

class PostsHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("SocialData HTTP failure");
    this.status = status;
  }
}

function postsReadProblem(error: unknown): string {
  if (error instanceof PostsHttpError) return `HTTP ${error.status}`;
  if (error instanceof ResetResponseTooLarge) return "too large";
  if (error instanceof DOMException && error.name === "TimeoutError") return "timed out";
  return "unreadable answer";
}

async function readJson(response: Response, maxBytes = MAX_BYTES): Promise<unknown> {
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
      if (size > maxBytes) throw new ResetResponseTooLarge();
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

function resetHeading(event: Event, confirmed: boolean): string {
  const name = RESET_PROVIDER_NAMES[event.provider];
  const attribution = event.unannounced ? " The provider has not posted about it." : "";
  if (confirmed) return `${name} reset landed.${attribution}`;
  if (event.kind === "announced") return event.at === undefined ? `${name} reset announced.` : `${name} reset announced for ${formatTime(event.at)}.`;
  if (event.kind === "banked") return `Claim the ${name} reset in Settings before ${event.at === undefined ? undefined : formatTime(event.at)}.`;
  return `${name} reset reported.${attribution}`;
}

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
    provider TEXT NOT NULL, id TEXT NOT NULL, used REAL NOT NULL, measured INTEGER NOT NULL, refresh INTEGER,
    PRIMARY KEY (provider, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS reset_incidents (
    key TEXT PRIMARY KEY, provider TEXT NOT NULL, state TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS reset_incidents_provider ON reset_incidents(provider);
  CREATE TABLE IF NOT EXISTS muse_catalog_nodes (node TEXT PRIMARY KEY) STRICT;
  CREATE TABLE IF NOT EXISTS installed_accounts (provider TEXT PRIMARY KEY) STRICT;
`;
type Database = ReturnType<typeof openWalStore>;
type Drop = { id: string; before: number; after: number; since: number; measured: number };
type Report = { event: Event; sources: SourceId[] };
type Delivery = { text: string; confirmation: boolean; kind?: Event["kind"]; scheduled?: true; unlisted?: true; reportKey?: string };
const reportStrength = { posted: 1, announced: 2, landed: 3, banked: 0 };
type Incident = {
  key: string;
  provider: ResetProvider;
  received: number;
  drops: Drop[];
  reports: Report[];
  aliases: string[];
  delivered?: Delivery;
  strongestSent?: number;
  pending?: Delivery;
};

function samePost(incident: Incident, event: Event): boolean {
  const id = postNumber(event.key);
  if (id === undefined || event.kind === "banked" || incident.provider !== event.provider) return false;
  const kinds = event.kind === "posted" ? ["posted", "announced", "landed"] : ["posted"];
  return kinds.some(kind => [id, `post:${id}`].some(key => incident.aliases.includes(`${event.provider}:${kind}:${key}`)));
}

const reportKey = (event: Event) => `${event.provider}:${event.kind}:${event.key}`;
const dropWindowOpen = (incident: Incident, now: number) => now < incident.received + DROP_EXPIRY;
const measurementSkewMs = 30_000;

function hasSameReset(incident: Incident, { event, sources }: Report): boolean {
  return incident.aliases.includes(reportKey(event)) || (event.kind === "landed" && incident.reports.some(({ event: previous, sources: known }) =>
    previous.kind === "landed" && previous.at !== undefined && event.at !== undefined
    && sources.every(source => !known.includes(source)) && Math.abs(previous.at - event.at) <= REPORT_SKEW));
}

export class ResetNews {
  private database?: Database;
  private readonly stop = new AbortController();
  private pending = false;
  private readonly options: Options;
  private providers: ResetProvider[] = [];
  private posts: PostsReading | undefined;
  private postsKeyRetry = 0;
  private postsKeyRefusal?: string;
  private readonly readings = new Map<SourceId, { data: Parsed; readable: boolean; readAt?: number }>();

  constructor(options: Options) {
    this.options = options;
  }

  read(): ResetNewsStatus | undefined {
    if (!this.options.enabled() || this.stop.signal.aborted) return undefined;
    const providers = this.providers;
    if (providers.length === 0) return undefined;
    const si = this.readings.get("si");
    return {
      si: si?.readable === true ? "read" : "unread",
      when: this.readings.get("when")?.readable === true ? "read" : "unread",
      ...(this.postsEnabled ? { posts: this.posts?.status ?? "unread" } : {}),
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
      const { presence, codexWeeks, samples, museCatalogs } = await this.options.accounts();
      if (this.stop.signal.aborted) return;
      this.providers = this.updateInstalled(database, { ...presence, ...this.updateMuseCatalogs(database, museCatalogs) });
      if (this.providers.length === 0) return;
      const start = database.prepare("SELECT at FROM tracker_start WHERE singleton = 1").get()?.at;
      if (typeof start !== "number") throw new Error("Missing reset tracker start time");
      const fetchAt = (this.options.now ?? Date.now)();
      await Promise.all([
        ...SOURCES.map(source => this.pollSource(database, source, fetchAt)),
        this.pollPosts(database, fetchAt).catch(error => this.options.onError(error)),
      ]);
      if (this.stop.signal.aborted) return;
      const results: Reading[] = SOURCES.flatMap(source => {
        const state = this.readings.get(source.id);
        return state?.readable === true ? [{ id: source.id, ...state.data }] : [];
      });
      if (this.postsEnabled && this.posts !== undefined) {
        results.push({ id: "posts", providers: [], events: this.posts.events });
      }
      for (const provider of this.providers) {
        this.updateIncidents(database, provider, results, samples, codexWeeks, start, now);
      }
    } catch (error) {
      if (!this.stop.signal.aborted) this.options.onError(error);
    } finally {
      this.pending = false;
    }
  }

  private updateMuseCatalogs(database: Database, catalogs: Accounts["museCatalogs"]): { musecode?: boolean } {
    if (catalogs === undefined || catalogs.length === 0) return {};
    inTransaction(database, () => {
      const add = database.prepare("INSERT OR IGNORE INTO muse_catalog_nodes VALUES (?)");
      const remove = database.prepare("DELETE FROM muse_catalog_nodes WHERE node = ?");
      for (const [node, present] of catalogs) (present ? add : remove).run(node);
    });
    return { musecode: database.prepare("SELECT 1 FROM muse_catalog_nodes LIMIT 1").get() !== undefined };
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
      if (this.options.resetPosts !== undefined) {
        this.posts = this.loadPosts(database);
        this.providers = this.updateInstalled(database, {});
      }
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
        signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(PAGE_TIMEOUT)]),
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
      const readAt = (this.options.now ?? Date.now)();
      inTransaction(database, () => {
        database.prepare("INSERT OR REPLACE INTO source_status VALUES (?, ?, 1)").run(source.id, JSON.stringify(body));
        database.prepare("INSERT OR REPLACE INTO reset_source_times VALUES (?, ?)").run(source.id, readAt);
      });
      this.readings.set(source.id, { data: parsed, readable: true, readAt });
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

  private loadPosts(database: Database): PostsReading | undefined {
    const row = database.prepare("SELECT data FROM source_status WHERE id = 'posts'").get();
    if (row === undefined) return undefined;
    try {
      const reading = object(JSON.parse(String(row.data)));
      if (reading === undefined || (reading.upTo !== null && !Number.isSafeInteger(reading.upTo))
        || !["read", "incomplete", "unread", "unpaid", "refused"].includes(String(reading.status))
        || (reading.startedAt !== undefined && !Number.isSafeInteger(reading.startedAt))
        || (reading.events !== undefined && !Array.isArray(reading.events))) throw new Error("Invalid stored reset reading");
      const saved = reading as PostsReading;
      return { ...saved, events: saved.events ?? [] };
    } catch (error) {
      database.prepare("DELETE FROM source_status WHERE id = 'posts'").run();
      this.options.onError(new Error("Discarded stored SocialData reading", { cause: error }));
      return undefined;
    }
  }

  private savePosts(database: Database, reading: PostsReading): void {
    database.prepare("INSERT OR REPLACE INTO source_status VALUES ('posts', ?, ?)").run(
      JSON.stringify(reading), reading.status === "read" ? 1 : 0);
    this.posts = reading;
  }

  private get postsEnabled(): boolean {
    return this.options.resetPosts !== undefined && (this.providers.includes("codex") || this.providers.includes("gemini"));
  }

  private async readPostsKey(): Promise<PostsKey> {
    const settings = object(this.options.resetPosts);
    const path = settings?.keyPath;
    if (typeof path !== "string" || !isAbsolute(path) || Object.keys(settings ?? {}).length !== 1) return { kind: "refused", reason: "invalid settings" };
    try {
      const key = await (this.options.readSecret ?? readPrivateSecret)(path);
      if (typeof key !== "string") return { kind: "refused", reason: privateKeyProblem(path, key.refused, key.cause) };
      return /^[!-~]+$/u.test(key) ? { kind: "ready", key } : { kind: "refused", reason: `invalid key text in ${path}` };
    } catch (error) {
      return { kind: "refused", reason: privateKeyProblem(path, "could not read private file", error) };
    }
  }

  private async pollPosts(database: Database, now: number): Promise<void> {
    if (!this.postsEnabled) return;
    this.posts = this.loadPosts(database);
    if (this.posts !== undefined) this.posts.events = this.posts.events.filter(event => (event.observed ?? 0) >= now - DROP_EXPIRY);
    if (now < this.nextPostsDue(database)) return;
    const key = await this.readPostsKey();
    if (this.stop.signal.aborted) return;
    now = (this.options.now ?? Date.now)();
    if (key.kind === "refused") {
      if (this.postsKeyRefusal !== key.reason) this.options.onError(new Error(`SocialData key refused: ${key.reason}`));
      this.postsKeyRefusal = key.reason;
      this.postsKeyRetry = now + POST_KEY_RECHECK;
      inTransaction(database, () => this.savePosts(database, {
        ...(this.posts ?? { upTo: null, events: [] }), status: "refused",
      }));
      return;
    }
    const repaired = this.postsKeyRetry !== 0;
    this.postsKeyRetry = 0;
    delete this.postsKeyRefusal;
    const previous = inTransaction(database, () => {
      const claimed = database.prepare(`
        INSERT INTO sources VALUES ('posts', ?)
        ON CONFLICT(id) DO UPDATE SET due = excluded.due WHERE due <= ?
      `).run(now + HOUR, now);
      const saved = this.loadPosts(database);
      if (repaired && saved?.status === "refused") this.savePosts(database, { ...saved, status: "unread" });
      if (claimed.changes === 0) return undefined;
      if (saved?.upTo != null) return { ...saved, upTo: saved.upTo, startedAt: saved.startedAt ?? saved.upTo };
      const first = { upTo: now, startedAt: now, events: saved?.events ?? [], status: "unread" as const };
      this.savePosts(database, first);
      return first;
    });
    if (previous === undefined) return;
    const oldest = now - DROP_EXPIRY;
    const since = (BigInt(Math.max(previous.upTo - POST_LOOKBACK, oldest)) - POST_EPOCH) << 22n;
    const result = await this.fetchPosts(key.key, since);
    if (this.stop.signal.aborted) return;
    const fresh = result.events.filter(event => (event.observed ?? 0) >= previous.startedAt);
    const events = new Map([...previous.events, ...fresh].filter(event => (event.observed ?? 0) >= oldest)
      .map(event => [event.key, event]));
    const status = result.status === "read" && previous.upTo - POST_LOOKBACK < oldest ? "incomplete" : result.status;
    inTransaction(database, () => this.savePosts(database, {
      upTo: result.advance ? now : previous.upTo, startedAt: previous.startedAt, status, events: [...events.values()],
    }));
    if (result.problem !== undefined) this.options.onError(new Error(`SocialData response unread: ${result.problem}`));
  }

  private async fetchPosts(key: string, since: bigint): Promise<{
    status: PostsStatus; advance: boolean; events: Event[]; problem?: string;
  }> {
    const seen = new Set<string>();
    const events: Event[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < POST_PAGE_LIMIT; page++) {
      try {
        const result = await this.fetchPostsPage(key, since, cursor);
        if (result.kind !== "data") return { events, advance: false, status: result.kind };
        for (const { id, event } of result.rows) {
          if (seen.has(id)) continue;
          seen.add(id);
          if (event !== undefined && BigInt(id) > since) events.push(event);
        }
        const next = result.cursor;
        const end = postsPageEnd(next, cursor, result.rows.length > 0);
        if (end !== undefined) return { events, advance: end === "read", status: end };
        cursor = next;
      } catch (error) {
        return { events, advance: false, status: page === 0 ? "unread" : "incomplete", problem: postsReadProblem(error) };
      }
    }
    return { events, advance: true, status: "incomplete" };
  }

  private async fetchPostsPage(key: string, since: bigint, cursor: string | undefined): Promise<PostsPage> {
    const url = new URL("https://api.socialdata.tools/twitter/search");
    url.searchParams.set("query", `${POST_QUERY} since_id:${since}`);
    url.searchParams.set("type", "Latest");
    if (cursor !== undefined) url.searchParams.set("cursor", cursor);
    const response = await (this.options.fetch ?? fetch)(url, {
      headers: { Authorization: `Bearer ${key}` }, redirect: "error",
      signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(PAGE_TIMEOUT)]),
    });
    if (response.status === 402 || response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      return { kind: response.status === 402 ? "unpaid" : "refused" };
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new PostsHttpError(response.status);
    }
    const body = object(await readJson(response, 512 * 1024));
    if (!Array.isArray(body?.tweets) || (body.next_cursor != null && typeof body.next_cursor !== "string")) {
      throw new Error("Invalid SocialData response");
    }
    const rows = body.tweets.map(readPost).filter(row => row !== undefined);
    if (body.tweets.length > 0 && rows.length === 0) throw new Error("Unreadable SocialData rows");
    const next = typeof body.next_cursor === "string" ? body.next_cursor : undefined;
    return { kind: "data", rows, ...(next === undefined ? {} : { cursor: next }) };
  }

  private notice(event: Event, sources: Set<SourceId>, codexWeeks: string[], confirmed = false): string {
    const heading = event.kind === "posted" ? `@${new URL(event.link!).pathname.split("/")[1]} mentioned a reset. ${formatTime(event.observed!)}`
      : resetHeading(event, confirmed);
    const usage = event.kind === "announced" && event.provider === "codex" ? boundedWeeklyUsage(codexWeeks) : "";
    return [heading, event.text === undefined ? undefined : `“${event.text}”`, event.link, usage || undefined, ...(Object.keys(RESET_NEWS_SOURCES) as SourceId[]).filter(id => sources.has(id)).map(id => {
      const source = RESET_NEWS_SOURCES[id];
      return `Data from ${source.name}: ${source.url}`;
    })].filter(line => line !== undefined).join("\n");
  }

  private saveIncident(database: Database, incident: Incident): void {
    database.prepare(`
      INSERT INTO reset_incidents VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET state = excluded.state WHERE state <> excluded.state
    `).run(incident.key, incident.provider, JSON.stringify(incident));
  }

  private postOnce(database: Database, incident: Incident, delivery: Delivery): void {
    const previous = incident.delivered;
    const priorKind = previous?.kind ?? (previous?.text.startsWith(`${RESET_PROVIDER_NAMES[incident.provider]} reset announced`) ? "announced" : undefined);
    const kind = delivery.kind;
    const strength = delivery.confirmation ? reportStrength.landed : kind === undefined ? 0 : reportStrength[kind];
    const strongest = Math.max(previous?.confirmation ? reportStrength.landed : priorKind === undefined ? 0 : reportStrength[priorKind],
      typeof incident.strongestSent === "number" ? incident.strongestSent : 0);
    if (strength < strongest) return;
    if (previous?.text === delivery.text && previous.confirmation === delivery.confirmation) {
      incident.delivered = delivery;
      incident.strongestSent = strength;
      delete incident.pending;
      this.saveIncident(database, incident);
      return;
    }
    const rises = previous !== undefined && strength > strongest;
    const update = rises ? kind === "landed" ? "landed" : delivery.confirmation ? "drop" : "announced"
      : delivery.confirmation || previous !== undefined;
    incident.pending = delivery;
    this.saveIncident(database, incident);
    let posted: boolean;
    try {
      posted = this.options.post(incident.key, delivery.text, update);
    } catch (error) {
      this.options.onError(error);
      return;
    }
    if (posted) {
      incident.delivered = delivery;
      incident.strongestSent = strength;
    }
    delete incident.pending;
    this.saveIncident(database, incident);
  }

  private observe(database: Database, provider: ComparedProvider, samples: ResetAccountSample[], now: number): Drop[] {
    const drops: Drop[] = [];
    const previous = database.prepare("SELECT used, measured, refresh FROM reset_samples WHERE provider = ? AND id = ?");
    const save = database.prepare("INSERT OR REPLACE INTO reset_samples VALUES (?, ?, ?, ?, ?)");
    for (const sample of samples) {
      if (sample.measuredAt > now + measurementSkewMs || samples.filter(row => row.id === sample.id).length !== 1) continue;
      const before = previous.get(provider, sample.id);
      if (before !== undefined && sample.measuredAt <= Number(before.measured)) continue;
      if (before !== undefined && typeof before.refresh === "number" && before.refresh > sample.measuredAt
        && Number(before.used) - sample.used >= 25 && sample.used <= 10) {
        drops.push({ id: sample.id, before: Number(before.used), after: sample.used, since: Number(before.measured), measured: sample.measuredAt });
      }
      save.run(provider, sample.id, sample.used, sample.measuredAt, sample.refreshAt);
    }
    return drops;
  }

  private attachReport(incident: Incident, report: Report): void {
    const key = reportKey(report.event);
    const existing = incident.reports.find(({ event }) => reportKey(event) === key);
    if (existing === undefined) {
      incident.reports.push(report);
      incident.aliases.push(key);
    } else {
      if (report.event.kind === "announced" && report.event.at !== undefined && existing.event.at === undefined) existing.event = report.event;
      existing.sources = [...new Set([...existing.sources, ...report.sources])];
    }
  }

  private collectReports(provider: ResetProvider): Report[] {
    return [...SOURCES.map(({ id }) => id), "posts" as const].flatMap(id =>
      (id === "posts" ? (this.postsEnabled ? this.posts?.events ?? [] : []) : this.readings.get(id)?.data.events ?? [])
        .filter(event => event.provider === provider).map(event => ({ event, sources: [id] })));
  }

  /**
   * | Comes in | Joins this entry | Age limit |
   * | a report | the entry with the same report key or the same post | none |
   * | a landed report | else the entry with a drop that fits in time | none |
   * | a drop | the entry with drops of other accounts from the same reset (today's overlap rule) | none |
   * | a drop | else the entry with a landed report that fits in time | none |
   * | a drop | else the entry with a mention, no landed report and no drop yet, sent or pending, and the mention fits in time | 48 hours |
   * | anything else | a new entry | |
   */
  private matchIncidents(database: Database, incidents: Incident[], provider: ResetProvider, drops: Drop[], start: number, now: number): void {
    const fits = (event: Event, drop: Drop) => this.matchesDrop(event, drop.since, drop.measured, now);
    const mentionOnly = (incident: Incident) => incident.drops.length === 0
      && incident.reports.length === 1 && incident.reports[0]?.event.kind === "posted";
    const unsent = (incident: Incident) => incident.delivered === undefined && incident.pending === undefined;
    const merge = (source: Incident, target: Incident) => {
      if (target.pending !== undefined || !unsent(source)) return;
      for (const report of source.reports) this.attachReport(target, report);
      incidents.splice(incidents.indexOf(source), 1);
      database.prepare("DELETE FROM reset_incidents WHERE key = ?").run(source.key);
    };
    for (const report of this.collectReports(provider)) {
      const event = report.event;
      const match = incidents.find(incident => hasSameReset(incident, report))
        ?? incidents.find(incident => samePost(incident, event))
        ?? (event.kind === "landed" ? incidents.find(incident => incident.drops.some(drop => fits(event, drop))) : undefined);
      if (match !== undefined) {
        this.attachReport(match, report);
      } else if ((event.kind === "posted" || this.readings.get(report.sources[0]!)?.readable === true)
        && (event.kind !== "landed" || (event.at ?? 0) > start)) {
        const key = reportKey(event);
        incidents.push({ key, provider, received: now, drops: [], reports: [report], aliases: [key] });
      }
    }
    for (const drop of drops) {
      const group = incidents.find(incident => incident.drops.length > 0 && incident.drops.every(previous =>
        previous.id !== drop.id && previous.since <= drop.measured && drop.since <= previous.measured
        && Math.abs(previous.measured - drop.measured) <= DROP_GROUP_WINDOW));
      const landing = incidents.find(incident => !incident.drops.some(previous => previous.id === drop.id)
        && incident.reports.some(({ event }) => event.kind === "landed" && fits(event, drop)));
      const mention = incidents.find(incident => incident.drops.length === 0 && !unsent(incident)
        && dropWindowOpen(incident, now) && !incident.reports.some(({ event }) => event.kind === "landed")
        && incident.reports.some(({ event }) => event.kind === "posted" && fits(event, drop)));
      if (group !== undefined && landing !== undefined && group !== landing && landing.drops.length === 0) merge(landing, group);
      const match = group ?? landing ?? mention;
      if (match !== undefined) {
        match.drops.push(drop);
      } else {
        const key = `observed:${provider}:${now}:${drop.id}:${drop.measured}`;
        const reports = incidents.flatMap(incident => incident.reports)
          .filter(({ event }) => event.kind !== "landed" && event.kind !== "posted" && fits(event, drop));
        incidents.push({ key, provider, received: now, drops: [drop], reports, aliases: [] });
      }
    }
    for (const mention of incidents.filter(incident => mentionOnly(incident) && unsent(incident))) {
      const match = incidents.find(incident => incident.pending === undefined && incident.delivered?.confirmation !== true
        && dropWindowOpen(incident, now) && incident.drops.some(drop => fits(mention.reports[0]!.event, drop)));
      if (match !== undefined) merge(mention, match);
    }
  }

  private updateIncidents(database: Database, provider: ResetProvider, results: Reading[], samples: Accounts["samples"],
    codexWeeks: string[], start: number, now: number): void {
    const incidents = database.prepare("SELECT state FROM reset_incidents WHERE provider = ? ORDER BY key").all(provider)
      .map(row => JSON.parse(String(row.state)) as Incident);
    const compared = provider === "codex" || provider === "gemini";
    inTransaction(database, () => {
      const drops = compared ? this.observe(database, provider, samples?.[provider] ?? [], now) : [];
      this.matchIncidents(database, incidents, provider, drops, start, now);
      for (const incident of incidents) this.saveIncident(database, incident);
    });
    const comparable = compared && database.prepare("SELECT 1 FROM reset_samples WHERE provider = ? LIMIT 1").get(provider) !== undefined;
    for (const incident of incidents) this.deliverIncident(database, incident, results, codexWeeks, now, comparable);
  }

  private deliverIncident(database: Database, incident: Incident, results: Reading[], codexWeeks: string[], now: number, comparable: boolean): void {
    if (incident.drops.length > 0 && !dropWindowOpen(incident, now)) {
      this.expireDropDelivery(database, incident);
      return;
    }
    const pending = incident.pending;
    if (pending !== undefined) {
      this.postOnce(database, incident, pending);
      return;
    }
    if (incident.drops.length === 0) {
      this.deliverReport(database, incident, results, codexWeeks, now, comparable);
      return;
    }
    const previous = incident.delivered;
    const previousReport = previous?.confirmation ? incident.reports.find(({ event }) =>
      reportKey(event) === previous.reportKey) : undefined;
    const matching = previous?.unlisted ? undefined : incident.reports.find(({ event }) => event.kind === "landed")
      ?? incident.reports.find(({ event }) => event.kind !== "posted" && incident.drops.some(drop => this.matchesDrop(event, drop.since, drop.measured, now)))
      ?? incident.reports.find(({ event }) => event.kind === "posted" && incident.drops.some(drop => this.matchesDrop(event, drop.since, drop.measured, now)));
    const report = previousReport !== undefined && (matching === undefined
      || reportStrength[previousReport.event.kind] > reportStrength[matching.event.kind]) ? previousReport : matching;
    const provider = incident.provider as ComparedProvider;
    if (report === undefined && incident.delivered === undefined && !this.canReportUnlisted(provider, incident.received, now)) return;
    const link = report?.event.link ?? incident.reports.find(({ event }) => event.kind !== "posted" && event.link)?.event.link;
    const withMention = incident.reports.some(({ event }) => event.kind === "posted");
    const heading = report === undefined ? `${RESET_PROVIDER_NAMES[provider]} looks like a reset, no site reports it.`
      : report.event.kind === "posted" ? `${RESET_PROVIDER_NAMES[provider]} looks like a reset.\n${this.notice(report.event, new Set(report.sources), [])}`
      : this.notice({ ...report.event, ...(link === undefined ? {} : { link }) },
        new Set(incident.reports.filter(({ event }) => !withMention || reportStrength[event.kind] >= reportStrength[report.event.kind])
          .flatMap(({ sources }) => sources)), [], true);
    const lines = [...incident.drops].sort((left, right) => left.id.localeCompare(right.id)).map((drop, index) =>
      `Account ${index + 1}: ${Math.round(drop.before)}% to ${Math.round(drop.after)}%`);
    this.postOnce(database, incident, { text: `${heading}\n${boundedWeeklyUsage(lines)}`, confirmation: true,
      ...(report === undefined ? { unlisted: true } : { kind: report.event.kind, reportKey: reportKey(report.event) }) });
  }

  private expireDropDelivery(database: Database, incident: Incident): void {
    if (incident.delivered === undefined) {
      database.prepare("DELETE FROM reset_incidents WHERE key = ?").run(incident.key);
    } else if (incident.pending !== undefined) {
      delete incident.pending;
      this.saveIncident(database, incident);
    }
  }

  private deliverReport(database: Database, incident: Incident, results: Reading[], codexWeeks: string[], now: number, comparable: boolean): void {
    const readable = incident.reports.filter(({ event }) =>
      results.some(result => result.events.some(entry => reportKey(entry) === reportKey(event))));
    const withMention = incident.reports.some(({ event }) => event.kind === "posted");
    const report = withMention
      ? readable.find(({ event }) => event.kind === "landed")
        ?? readable.find(({ event }) => event.kind === "announced") ?? readable[0]
      : readable[0];
    if (report === undefined) return;
    const event = report.event;
    const previous = incident.delivered;
    const announcementUpdate = event.kind === "announced" && (previous?.kind === "posted"
      || (previous?.kind === "announced" && previous.scheduled !== true && event.at !== undefined));
    if (event.kind !== "landed" && previous !== undefined && !announcementUpdate) return;
    if (event.kind === "banked" && (event.at ?? 0) <= now) return;
    if (incident.delivered === undefined && event.kind === "landed" && comparable && (event.at ?? 0) + REPORT_WAIT > now) return;
    const sources = incident.reports.filter(({ event: entry }) => !withMention || reportStrength[entry.kind] >= reportStrength[event.kind])
      .flatMap(report => report.sources);
    this.postOnce(database, incident, { text: this.notice(event, new Set(sources), codexWeeks),
      confirmation: false, kind: event.kind, ...(event.kind === "announced" && event.at !== undefined ? { scheduled: true } : {}) });
  }

  private canReportUnlisted(provider: ComparedProvider, received: number, now: number): boolean {
    return now >= received + REPORT_WAIT && SOURCES.every(({ id }) => {
      const reading = this.readings.get(id);
      return reading?.readable === true && reading.data.providers.includes(provider) && (reading.readAt ?? 0) >= received;
    });
  }

  private matchesDrop(event: Event, since: number, measured: number, now: number): boolean {
    if (event.kind === "posted") return event.observed !== undefined
      && event.observed >= since - REPORT_SKEW && event.observed <= measured + POST_DROP_WINDOW;
    if (event.kind === "landed") return event.at !== undefined && event.at >= since - REPORT_SKEW && event.at <= measured + REPORT_SKEW;
    if (event.kind === "banked") return event.at !== undefined && measured <= event.at
      && (event.observed ?? event.at - DROP_EXPIRY) <= measured;
    const lower = event.at ?? event.observed;
    const upper = event.at === undefined ? (event.observed ?? 0) + DROP_EXPIRY : event.at + REPORT_SKEW;
    return lower !== undefined && lower <= now && lower <= measured && upper >= since;
  }

  private nextPostsDue(database: Database): number {
    return this.postsKeyRetry || Number(database.prepare("SELECT due FROM sources WHERE id = 'posts'").get()?.due ?? 0);
  }

  nextPollDelay(): number {
    if (this.providers.length === 0 || this.database === undefined || this.stop.signal.aborted) return HOUR;
    const freeDue = this.database.prepare("SELECT min(due) AS due FROM sources WHERE id IN ('si', 'when')").get()?.due;
    const due = Math.min(Number(freeDue ?? Infinity), this.postsEnabled ? this.nextPostsDue(this.database) : Infinity);
    if (!Number.isFinite(due)) return HOUR;
    return Math.max(1000, Math.min(HOUR, due - (this.options.now ?? Date.now)()));
  }

  close(): void {
    this.stop.abort();
    this.database?.close();
  }
}
