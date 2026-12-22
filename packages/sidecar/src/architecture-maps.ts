import { architectureModelSchema, type RepositoryLayout, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";
import { architecturePointerPaths, checkArchitectureModel } from "@cairn/contract/architecture";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";
import type { ArchitectureStore, StoredMap } from "./architecture-store.ts";

export const REPOSITORY_MAP_FILE = ".cairn/architecture.json";

/** The most one repository's read may take. Cairn's own map is 61 KB over 89 files of 2.7 MB, the largest 347 KB. */
export const MAP_READ_CAPS = {
  /** One stored copy can hold no more than this either. */
  mapBytes: 256 * 1024,
  pointerFiles: 200,
  fileBytes: 512 * 1024,
  totalBytes: 8 * 1024 * 1024,
  problems: 5,
  problemLength: 300,
} as const;

/** A stored map older than this is read again when the repository is opened. */
export const MAP_STALE_MS = 15 * 60_000;
/** Doubled for each further failed read, up to the maximum. */
export const MAP_RETRY_MS = 60_000;
const MAP_RETRY_MAX_MS = 60 * 60_000;

type CouldNotRead = Readonly<{ kind: "could-not-check"; reason: string }>;

/** A repository's files at one commit. A path with no file is left out; a file that cannot be read in full fails the read. */
export type RepositoryMapSource = Readonly<{
  head(repository: string, signal: AbortSignal): Promise<Readonly<{ kind: "commit"; commit: string }> | CouldNotRead>;
  files(repository: string, commit: string, paths: readonly string[], signal: AbortSignal): Promise<Readonly<{ kind: "read"; files: ReadonlyMap<string, string> }> | CouldNotRead>;
}>;

type View = Readonly<{
  row: Pick<RepositoryRow, "onboarding" | "map" | "lastReadAt">;
  copy: Readonly<{ model: NonNullable<RepositoryMapResponse["model"]>; commit: string }> | typeof NO_COPY;
  refreshable: boolean;
}>;

export type OpenedMap =
  | Readonly<{ kind: "map"; response: RepositoryMapResponse }>
  | Readonly<{ kind: "unknown" | "unreadable" }>;

const NO_COPY = { model: null, commit: null } as const;

/** The host holds only a marker for its bundled map; the page draws its own copy. */
const BUNDLED_VIEW: View = {
  row: { onboarding: { state: "onboarded" }, map: { state: "accepted" }, lastReadAt: null },
  copy: NO_COPY,
  refreshable: false,
};

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

function reasonFrom(problems: readonly string[]): string {
  return problems.slice(0, MAP_READ_CAPS.problems).map(line => line.slice(0, MAP_READ_CAPS.problemLength)).join("; ");
}

/** Pointers were checked against their files when the copy was accepted, so each file is answered with its own symbols. */
function storedCopy(model: unknown): Readonly<{ model: RepositoryMapResponse["model"]; problem?: string }> {
  const parsed = architectureModelSchema.safeParse(model);
  if (!parsed.success) return { model: null, problem: "the stored copy has an unknown shape" };
  const pointers = [...parsed.data.boxes, ...parsed.data.connections].flatMap(item => item.pointers);
  const problems = checkArchitectureModel(parsed.data,
    path => pointers.filter(pointer => pointer.path === path).map(pointer => pointer.symbol).join("\n"));
  return problems.length === 0 ? { model: parsed.data } : { model: null, problem: reasonFrom(problems) };
}

function mapStatus(problem: string | undefined, { decided, failure }: StoredMap): RepositoryRow["map"] {
  // A later decision says more than the fault in the copy it replaced.
  if (problem !== undefined && decided?.outcome === "accepted") return { state: "invalid", reason: problem };
  if (failure !== undefined) return { state: "could-not-check" };
  if (decided === undefined) return { state: "unread" };
  return decided.outcome === "invalid" ? { state: "invalid", reason: decided.reason } : { state: decided.outcome };
}

function storedView(stored: StoredMap | undefined): View {
  if (stored === undefined) return { row: { onboarding: { state: "unread" }, map: { state: "unread" }, lastReadAt: null }, copy: NO_COPY, refreshable: true };
  const { accepted, decided } = stored;
  const held = accepted === undefined ? undefined : storedCopy(accepted.model);
  const usable = accepted !== undefined && held?.model != null ? { model: held.model, commit: accepted.commit, readAt: accepted.readAt } : undefined;
  const map = mapStatus(held?.problem, stored);
  const onboarding: RepositoryRow["onboarding"] = decided?.outcome === "no-map" ? { state: "not-onboarded" }
    : usable !== undefined ? { state: "onboarded" }
      : decided === undefined ? { state: "unread" } : { state: "not-onboarded" };
  return {
    row: { onboarding, map, lastReadAt: usable?.readAt ?? null },
    copy: usable === undefined ? NO_COPY : { model: usable.model, commit: usable.commit },
    refreshable: true,
  };
}

function isDue(stored: StoredMap | undefined, now: number): boolean {
  if (stored === undefined) return true;
  const wait = stored.failure === undefined ? MAP_STALE_MS : Math.min(MAP_RETRY_MS * 2 ** (stored.failure.count - 1), MAP_RETRY_MAX_MS);
  return now - Date.parse(stored.checkedAt) >= wait;
}

/** What one finished read of a commit found; a read that cannot finish returns the reason. */
async function readAt(source: RepositoryMapSource, repository: string, commit: string, signal: AbortSignal): Promise<
  Readonly<{ kind: "no-map" }> | Readonly<{ kind: "invalid"; reason: string }> | Readonly<{ kind: "accepted"; model: unknown }> | CouldNotRead
> {
  const unreadable = (reason: string): CouldNotRead => ({ kind: "could-not-check", reason });
  const mapRead = await source.files(repository, commit, [REPOSITORY_MAP_FILE], signal);
  if (mapRead.kind !== "read") return mapRead;
  const text = mapRead.files.get(REPOSITORY_MAP_FILE);
  if (text === undefined) return { kind: "no-map" };
  if (byteLength(text) > MAP_READ_CAPS.mapBytes) return unreadable("the map is over the byte limit");
  let model: unknown;
  try {
    model = JSON.parse(text);
  } catch (error: unknown) {
    return { kind: "invalid", reason: reasonFrom([`the map is not JSON: ${String(error)}`]) };
  }
  const paths = architecturePointerPaths(model);
  if (paths.length > MAP_READ_CAPS.pointerFiles) return unreadable("the map points at too many files");
  const pointed = paths.length === 0 ? { kind: "read" as const, files: new Map<string, string>() } : await source.files(repository, commit, paths, signal);
  if (pointed.kind !== "read") return pointed;
  const sizes = [...pointed.files.values()].map(byteLength);
  if (sizes.some(size => size > MAP_READ_CAPS.fileBytes) || sizes.reduce((sum, size) => sum + size, 0) > MAP_READ_CAPS.totalBytes) {
    return unreadable("the pointed-to files are over the byte limit");
  }
  const problems = checkArchitectureModel(model, path => pointed.files.get(path));
  if (problems.length > 0) return { kind: "invalid", reason: reasonFrom(problems) };
  return { kind: "accepted", model: architectureModelSchema.parse(model) };
}

/** The stored map of every recorded repository, and the one background refresh each may have running. */
export class RepositoryMaps {
  readonly #options: RepositoryMapsOptions;
  readonly #running = new Map<string, Promise<void>>();
  readonly #stop = new AbortController();

  public constructor(options: RepositoryMapsOptions) {
    this.#options = options;
  }

  /** Rows as stored; never starts a read. */
  public async list(): Promise<Readonly<{ kind: "read"; repositories: RepositoryRow[] }> | Readonly<{ kind: "unreadable" }>> {
    const listing = await this.#options.store.list();
    const maps = await this.#options.store.maps();
    if (listing.kind !== "read" || maps === undefined) return { kind: "unreadable" };
    return { kind: "read", repositories: listing.repositories.map(({ repository, lastSeenAt }) =>
      ({ repository, lastSeenAt, ...this.#load(repository, maps.get(repository)).row })) };
  }

  /** Answers from the stored copy and leaves any refresh running in the background. */
  public async open(repository: string): Promise<OpenedMap> {
    const known = await this.#known(repository);
    const maps = await this.#options.store.maps();
    const layouts = await this.#options.store.layouts();
    if (known === undefined || maps === undefined || layouts === undefined) return { kind: "unreadable" };
    if (!known) return { kind: "unknown" };
    const stored = maps.get(repository);
    const view = this.#load(repository, stored);
    const { source } = this.#options;
    if (source !== undefined && view.refreshable && !this.#stop.signal.aborted && !this.#running.has(repository) && isDue(stored, this.#now().getTime())) {
      this.#running.set(repository, this.#refresh(source, repository)
        .catch((error: unknown) => this.#options.diagnostics(`Repository map refresh failed for ${repository}: ${String(error)}`))
        .finally(() => this.#running.delete(repository)));
    }
    return { kind: "map", response: { ...view.copy, refreshing: this.#running.has(repository), layout: layouts.get(repository) ?? "layered" } };
  }

  public async setLayout(repository: string, layout: RepositoryLayout): Promise<"saved" | "unknown" | "unreadable" | "unwritten"> {
    const known = await this.#known(repository);
    if (known === undefined) return "unreadable";
    if (!known) return "unknown";
    return await this.#options.store.saveLayout(repository, layout) ? "saved" : "unwritten";
  }

  /** Resolves once no refresh is running. */
  public async settled(): Promise<void> {
    await Promise.all(this.#running.values());
  }

  public async stop(): Promise<void> {
    this.#stop.abort();
    await this.settled();
  }

  /** The bundled repository is known even without a sighting. Undefined when the store cannot be read. */
  async #known(repository: string): Promise<boolean | undefined> {
    const listing = await this.#options.store.list();
    if (listing.kind !== "read") return undefined;
    return repository === this.#bundled() || listing.repositories.some(row => row.repository === repository);
  }

  #bundled(): string | undefined {
    return "bundled" in this.#options ? this.#options.bundled : CAIRN_SOURCE_REPOSITORY;
  }

  /** The one place that decides which repository is served from the bundle instead of read from GitHub. */
  #load(repository: string, stored: StoredMap | undefined): View {
    return repository === this.#bundled() ? BUNDLED_VIEW : storedView(stored);
  }

  #now(): Date { return this.#options.now?.() ?? new Date(); }

  async #refresh(source: RepositoryMapSource, repository: string): Promise<void> {
    const { store } = this.#options;
    const before = (await store.maps())?.get(repository);
    const signal = this.#stop.signal;
    // A source that throws is a read that could not finish, so it backs off like any other.
    const thrown = (error: unknown): CouldNotRead => {
      if (!signal.aborted) this.#options.diagnostics(`Repository map refresh failed for ${repository}: ${String(error)}`);
      return { kind: "could-not-check", reason: String(error) };
    };
    const head = await source.head(repository, signal).catch(thrown);
    // A commit decided as accepted is read again when the current check refuses its stored copy.
    const unchanged = head.kind === "commit" && before?.decided?.commit === head.commit
      && (before.decided.outcome !== "accepted" || before.accepted === undefined || storedCopy(before.accepted.model).problem === undefined);
    const found = head.kind !== "commit" ? head : unchanged ? undefined : await readAt(source, repository, head.commit, signal).catch(thrown);
    if (signal.aborted) return;
    const at = this.#now().toISOString();
    const { failure, ...kept } = before ?? { checkedAt: at };
    if (found?.kind === "could-not-check") {
      store.saveMap(repository, { ...kept, checkedAt: at, failure: { reason: reasonFrom([found.reason]), count: (failure?.count ?? 0) + 1 } });
    } else if (found === undefined) {
      const confirmed = kept.decided?.outcome === "accepted" && kept.accepted !== undefined ? { accepted: { ...kept.accepted, readAt: at } } : {};
      store.saveMap(repository, { ...kept, ...confirmed, checkedAt: at });
    } else if (head.kind === "commit") {
      const { commit } = head;
      store.saveMap(repository, {
        ...kept,
        checkedAt: at,
        decided: found.kind === "invalid" ? { commit, outcome: found.kind, reason: found.reason } : { commit, outcome: found.kind },
        ...(found.kind === "accepted" ? { accepted: { model: found.model, commit, readAt: at } } : {}),
      });
    }
    await store.written();
  }
}

export type RepositoryMapsOptions = Readonly<{
  store: ArchitectureStore;
  /** Without one, stored copies are served and nothing is read. */
  source?: RepositoryMapSource | undefined;
  /** The repository served from the bundle; when it is set to undefined, every repository is read. */
  bundled?: string | undefined;
  diagnostics: (message: string) => void;
  now?: () => Date;
}>;
