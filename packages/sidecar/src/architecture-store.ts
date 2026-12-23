import { readFile } from "node:fs/promises";
import { normalizeRepositoryKey, type RepositoryLayout } from "@cairn/contract";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { StartReply } from "./connector-uplink/machine-authority.ts";
import { REPOSITORY_SOURCES, type TrackedWorkStore } from "./tracked-work-store.ts";

/** `movedTo` is not checked on load: an unusable one is ignored rather than making the file unreadable. */
type Sighting = Readonly<{ firstSeenAt: string; lastSeenAt: string; movedTo?: unknown }>;
/** Other keys, such as stored maps, are carried through every write as they were read. */
type ArchitectureDocument = Readonly<{ version: 1; repositories: Readonly<Record<string, Sighting>>; [key: string]: unknown }>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSighting(value: unknown): value is Sighting {
  return isRecord(value) && [value.firstSeenAt, value.lastSeenAt].every(at => typeof at === "string" && !Number.isNaN(Date.parse(at)));
}

function parseDocument(text: string): ArchitectureDocument | undefined {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.repositories)) return undefined;
  const readable = Object.entries(value.repositories).every(([key, sighting]) => normalizeRepositoryKey(key) === key && isSighting(sighting));
  return readable ? value as ArchitectureDocument : undefined;
}

function withSighting(document: ArchitectureDocument, repository: string, at: string): ArchitectureDocument | undefined {
  const held = document.repositories[repository];
  const firstSeenAt = held !== undefined && Date.parse(held.firstSeenAt) <= Date.parse(at) ? held.firstSeenAt : at;
  const lastSeenAt = held !== undefined && Date.parse(held.lastSeenAt) >= Date.parse(at) ? held.lastSeenAt : at;
  if (held?.firstSeenAt === firstSeenAt && held.lastSeenAt === lastSeenAt) return undefined;
  return { ...document, repositories: { ...document.repositories, [repository]: { ...held, firstSeenAt, lastSeenAt } } };
}

/** The last name of a repository's chain of moves. A chain that loops is no move. */
function presentName(document: ArchitectureDocument, repository: string): string {
  const passed = new Set([repository]);
  let name = repository;
  for (;;) {
    const next = document.repositories[name]?.movedTo;
    if (typeof next !== "string" || next === name || normalizeRepositoryKey(next) !== next) return name;
    if (passed.has(next)) return repository;
    passed.add(next);
    name = next;
  }
}

/** False when nothing changed, an unknown name included. */
function setMove(repositories: Record<string, Sighting>, name: string, movedTo: string | undefined): boolean {
  const held = repositories[name];
  if (held === undefined || held.movedTo === movedTo) return false;
  const next: { -readonly [Field in keyof Sighting]: Sighting[Field] } = { ...held, movedTo };
  if (movedTo === undefined) delete next.movedTo;
  repositories[name] = next;
  return true;
}

/** What is kept of one repository's map. The accepted model is unchecked here: its reader runs the current check. */
export type StoredMap = Readonly<{
  checkedAt: string;
  /** Set while the latest read could not finish. */
  failure?: Readonly<{ reason: string; count: number }>;
  /** What the latest finished read found, at which commit. */
  decided?: Readonly<{ commit: string; outcome: "no-map" | "accepted" } | { commit: string; outcome: "invalid"; reason: string }>;
  accepted?: Readonly<{ model: unknown; commit: string; readAt: string }>;
}>;

function isStoredMap(value: unknown): value is StoredMap {
  return isRecord(value) && typeof value.checkedAt === "string" && !Number.isNaN(Date.parse(value.checkedAt))
    && [value.failure, value.decided, value.accepted].every(part => part === undefined || isRecord(part));
}

export type RepositoryListing =
  /** `repositories` holds present names only; `moved` leads each old name to its present one. */
  | Readonly<{ kind: "read"; repositories: readonly Readonly<{ repository: string; lastSeenAt: string }>[]; moved: ReadonlyMap<string, string> }>
  | Readonly<{ kind: "unreadable" }>;

/** Takes a repository in any accepted form; one that names no repository changes nothing. */
function sighted(document: ArchitectureDocument, input: string, at: string): ArchitectureDocument | undefined {
  const repository = normalizeRepositoryKey(input);
  return repository === undefined ? undefined : withSighting(document, repository, at);
}

/** The one owner of the architecture store: writes queue here, off the start path, and never reject. */
export class ArchitectureStore {
  readonly #path: string;
  readonly #diagnostics: (message: string) => void;
  #loaded: Promise<ArchitectureDocument | undefined> | undefined;
  #document: ArchitectureDocument | undefined;
  #queue: Promise<void> = Promise.resolve();

  public constructor(path: string, diagnostics: (message: string) => void) {
    this.#path = path;
    this.#diagnostics = diagnostics;
  }

  public record(repository: string, at: string): void {
    this.#update(document => sighted(document, repository, at));
  }

  /** Adds one source's sightings and its marker in a single write; a marked source is not read again. */
  public seed(source: string, read: () => readonly Readonly<{ repository: string; at: string }>[]): void {
    this.#update(document => {
      const seeds = isRecord(document.seeds) ? document.seeds : {};
      if (seeds[source] !== undefined) return undefined;
      const next = read().reduce((held, { repository, at }) => sighted(held, repository, at) ?? held, document);
      return { ...next, seeds: { ...seeds, [source]: true } };
    });
  }

  public async list(): Promise<RepositoryListing> {
    await this.#queue;
    const document = await this.#current();
    if (document === undefined) return { kind: "unreadable" };
    const moved = new Map<string, string>();
    const used = new Map<string, number>();
    for (const [repository, { lastSeenAt }] of Object.entries(document.repositories)) {
      const name = presentName(document, repository);
      if (name !== repository) moved.set(repository, name);
      used.set(name, Math.max(used.get(name) ?? 0, Date.parse(lastSeenAt)));
    }
    return { kind: "read", repositories: [...used].map(([repository, at]) => ({ repository, lastSeenAt: new Date(at).toISOString() })), moved };
  }

  /** Remembers a repository's new name; `undefined` drops the move of its own entry. */
  // A new name can have no entry, so older names that led to this one are pointed onward. The new name is the
  // present one, so its own move goes in the same write and learned moves cannot loop.
  public saveMove(repository: string, movedTo: string | undefined): void {
    this.#update(document => {
      const repositories = { ...document.repositories };
      let changed = false;
      for (const [name, held] of Object.entries(document.repositories)) {
        if (name === repository || movedTo !== undefined && held.movedTo === repository) changed = setMove(repositories, name, movedTo) || changed;
      }
      if (movedTo !== undefined && movedTo !== repository) changed = setMove(repositories, movedTo, undefined) || changed;
      return changed ? { ...document, repositories } : undefined;
    });
  }

  /** A repository whose stored map has an unknown form has none. Undefined when the store cannot be read. */
  public async maps(): Promise<ReadonlyMap<string, StoredMap> | undefined> {
    await this.#queue;
    const document = await this.#current();
    if (document === undefined) return undefined;
    const maps = isRecord(document.maps) ? Object.entries(document.maps) : [];
    return new Map(maps.filter((entry): entry is [string, StoredMap] => isStoredMap(entry[1])));
  }

  public saveMap(repository: string, map: StoredMap): void {
    this.#update(document => ({ ...document, maps: { ...(isRecord(document.maps) ? document.maps : {}), [repository]: map } }));
  }

  /** A repository whose stored setting is missing or unknown has none. Undefined when the store cannot be read. */
  public async layouts(): Promise<ReadonlyMap<string, RepositoryLayout> | undefined> {
    await this.#queue;
    const document = await this.#current();
    if (document === undefined) return undefined;
    const layouts = isRecord(document.layouts) ? Object.entries(document.layouts) : [];
    return new Map(layouts.filter((entry): entry is [string, RepositoryLayout] => entry[1] === "layered" || entry[1] === "force"));
  }

  /** False when the setting did not reach disk; it is not held for a later write either. */
  public saveLayout(repository: string, layout: RepositoryLayout): Promise<boolean> {
    const saved = this.#queue.then(async () => {
      const current = await this.#current();
      if (current === undefined) return false;
      const next = { ...current, layouts: { ...(isRecord(current.layouts) ? current.layouts : {}), [repository]: layout } };
      await this.#write(next);
      this.#document = next;
      return true;
    }).catch((error: unknown) => {
      this.#diagnostics(`Architecture store write failed: ${String(error)}`);
      return false;
    });
    this.#queue = saved.then(() => undefined);
    return saved;
  }

  /** Resolves once every change recorded so far is on disk or given up. */
  public written(): Promise<void> { return this.#queue; }

  #update(change: (document: ArchitectureDocument) => ArchitectureDocument | undefined): void {
    this.#queue = this.#queue.then(() => this.#apply(change)).catch((error: unknown) => {
      this.#diagnostics(`Architecture store write failed: ${String(error)}`);
    });
  }

  async #current(): Promise<ArchitectureDocument | undefined> {
    this.#loaded ??= this.#load();
    const loaded = await this.#loaded;
    return loaded === undefined ? undefined : this.#document ?? loaded;
  }

  async #apply(change: (document: ArchitectureDocument) => ArchitectureDocument | undefined): Promise<void> {
    const current = await this.#current();
    if (current === undefined) return;
    const next = change(current);
    if (next === undefined) return;
    // Held before the write: a failed one then goes out with the next, keeping its first time.
    this.#document = next;
    await this.#write(next);
  }

  async #write(document: ArchitectureDocument): Promise<void> {
    await writeConfigFileAtomically(this.#path, `${JSON.stringify(document)}\n`, { replaceExisting: true });
  }

  // Undefined keeps the file as it is: overwriting one this version cannot read would lose it.
  async #load(): Promise<ArchitectureDocument | undefined> {
    let reason = "unknown format";
    try {
      const document = parseDocument(await readFile(this.#path, "utf8"));
      if (document !== undefined) return document;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, repositories: {} };
      reason = String(error);
    }
    this.#diagnostics(`Architecture store left unchanged at ${this.#path}: ${reason}`);
    return undefined;
  }
}

/** A tracked-work store that did not open seeds nothing and marks nothing, so a later start seeds. */
export function seedRepositories(record: ArchitectureStore | undefined, tracked: Pick<TrackedWorkStore, "repositoryReads"> | undefined): void {
  if (tracked === undefined) return;
  for (const source of REPOSITORY_SOURCES) record?.seed(source, () => tracked.repositoryReads(source));
}

/** Turns start replies into sightings at the time the start was made. */
export function startSightings(options: Readonly<{
  store: ArchitectureStore;
  startedAt(attemptId: string): string | undefined;
  diagnostics: (message: string) => void;
  now?: () => Date;
}>): (reply: StartReply) => void {
  const { store, startedAt, diagnostics, now = () => new Date() } = options;
  // One attempt answers many reads, and its saved time can change as the lane goes live.
  const seen = new Set<string>();
  return reply => {
    let attemptId: string | undefined;
    let repository: string | undefined;
    let at: string | undefined;
    if (reply.action === "agent.start") {
      attemptId = reply.payload.attempt?.id;
      repository = reply.result.repository;
    } else if (reply.result.kind === "bound" && reply.result.start === "consumed") {
      attemptId = reply.payload.attemptId;
      repository = reply.result.receipt?.result.repository;
    }
    if (repository === undefined || attemptId !== undefined && seen.has(attemptId)) return;
    if (attemptId !== undefined) {
      seen.add(attemptId);
      at = startedAt(attemptId);
    }
    // Only a direct reply is live; a recovered start with no saved time would be dated wrong.
    if (at === undefined && reply.action === "agent.start.attempt") {
      diagnostics(`Repository sighting dropped: start ${reply.payload.attemptId} has no saved time`);
      return;
    }
    store.record(repository, at ?? now().toISOString());
  };
}
