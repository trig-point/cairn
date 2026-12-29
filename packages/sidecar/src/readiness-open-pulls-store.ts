import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { RequiredCheckAnswer } from "@cairn/contract";
import { writeTransaction } from "./tracked-work-store.ts";

const READINESS_SCHEMA_VERSION = 1;
const READINESS_BUSY_MS = 50;

export type OpenPullConflict = "none" | "conflict";

export type OpenPullCheck = Readonly<{
  name: string;
  app: number | null;
  run: number | null;
  attempt: number | null;
  result: RequiredCheckAnswer;
}>;

export type OpenPullStateCount = Readonly<{ state: string; count: number }>;

export type OpenPullCheckCounts = Readonly<{
  state: string;
  checkRuns: readonly OpenPullStateCount[];
  statuses: readonly OpenPullStateCount[];
}>;

export type StoredOpenPull = Readonly<{
  repository: string;
  number: number;
  branch: string;
  head: string;
  base: string;
  /** Null while GitHub has only ever answered UNKNOWN for this pull request. */
  conflict: OpenPullConflict | null;
  checks: readonly OpenPullCheck[];
  checksComplete: boolean;
  checkCounts: OpenPullCheckCounts | null;
  bundle: boolean;
  changedAt: string;
}>;

type OpenPullRepositoryStatus = Readonly<{
  repository: string;
  lastGoodAt: string | null;
  failingSince: string | null;
  failure: string | null;
}>;

type WriteOutcome = "saved" | "busy" | "unavailable";
type FailureWriteOutcome = Readonly<{ kind: "saved"; changed: boolean }> | Readonly<{ kind: "busy" | "unavailable" }>;

const SCHEMA = `CREATE TABLE IF NOT EXISTS open_pulls (
  repository TEXT NOT NULL,
  number INTEGER NOT NULL,
  branch TEXT NOT NULL,
  head TEXT NOT NULL,
  base TEXT NOT NULL,
  conflict TEXT CHECK (conflict IN ('none', 'conflict')),
  checks TEXT NOT NULL,
  checks_complete INTEGER NOT NULL CHECK (checks_complete IN (0, 1)),
  check_counts TEXT,
  bundle INTEGER NOT NULL CHECK (bundle IN (0, 1)),
  changed_at TEXT NOT NULL,
  PRIMARY KEY (repository, number)
) STRICT;
CREATE TABLE IF NOT EXISTS open_pull_repositories (
  repository TEXT PRIMARY KEY NOT NULL,
  last_good_at TEXT,
  failing_since TEXT,
  failure TEXT
) STRICT;`;

const UPSERT_PULL = `INSERT INTO open_pulls
  (repository, number, branch, head, base, conflict, checks, checks_complete, check_counts, bundle, changed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(repository, number) DO UPDATE SET
    branch = excluded.branch,
    head = excluded.head,
    base = excluded.base,
    conflict = excluded.conflict,
    checks = excluded.checks,
    checks_complete = excluded.checks_complete,
    check_counts = excluded.check_counts,
    bundle = excluded.bundle,
    changed_at = excluded.changed_at`;

const RECORD_GOOD = `INSERT INTO open_pull_repositories (repository, last_good_at, failing_since, failure)
  VALUES (?, ?, NULL, NULL)
  ON CONFLICT(repository) DO UPDATE SET
    last_good_at = excluded.last_good_at,
    failing_since = NULL,
    failure = NULL`;

const RECORD_FAILURE = `INSERT INTO open_pull_repositories (repository, last_good_at, failing_since, failure)
  VALUES (?, NULL, ?, ?)
  ON CONFLICT(repository) DO UPDATE SET
    failing_since = COALESCE(open_pull_repositories.failing_since, excluded.failing_since),
    failure = excluded.failure`;

/**
 * Shared opener for `.readiness.sqlite` so multiple readiness tables live in one file under one
 * version. The version is checked before writing so an unknown schema stays untouched.
 */
export function openReadinessDatabase(path: string, schema: string, busyMs = READINESS_BUSY_MS): DatabaseSync {
  let database: DatabaseSync | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    const opened = new DatabaseSync(path);
    database = opened;
    opened.exec(`PRAGMA busy_timeout = ${busyMs}`);
    const version = opened.prepare("PRAGMA user_version").get()?.user_version;
    if (version !== 0 && version !== READINESS_SCHEMA_VERSION) {
      throw new Error(`version ${String(version)} is not supported`);
    }
    opened.exec("PRAGMA journal_mode = WAL");
    const busy = writeTransaction(opened, () => {
      opened.exec(schema);
      if (version === 0) opened.exec(`PRAGMA user_version = ${READINESS_SCHEMA_VERSION}`);
    });
    if (busy !== undefined) throw new Error("the file is locked");
    return opened;
  } catch (error: unknown) {
    database?.close();
    throw error;
  }
}

type ReadinessOpenPullsStoreOptions = Readonly<{
  path: string;
  busyMs?: number;
  onDiagnostic?: ((message: string, error: unknown) => void) | undefined;
}>;

/** Stores each watched repository's open pull requests and last read status in `.readiness.sqlite`. */
export class ReadinessOpenPullsStore {
  readonly #options: ReadinessOpenPullsStoreOptions;
  readonly #reported = new Set<string>();
  #database: DatabaseSync | undefined;
  #closed = false;

  public constructor(options: ReadinessOpenPullsStoreOptions) {
    this.#options = options;
  }

  /** Replaces one repository's open pull requests in a single transaction after all pages succeed. */
  public saveRepository(
    repository: string,
    readAt: string,
    compute: (existing: ReadonlyMap<number, StoredOpenPull>) => readonly StoredOpenPull[],
  ): WriteOutcome {
    return this.#write((database) => {
      const existing = new Map(selectPulls(database, repository).map((row) => [row.number, row] as const));
      const keep = new Set<number>();
      const upsert = database.prepare(UPSERT_PULL);
      for (const row of compute(existing)) {
        keep.add(row.number);
        upsert.run(
          repository,
          row.number,
          row.branch,
          row.head,
          row.base,
          row.conflict,
          JSON.stringify(row.checks),
          row.checksComplete ? 1 : 0,
          row.checkCounts === null ? null : JSON.stringify(row.checkCounts),
          row.bundle ? 1 : 0,
          row.changedAt,
        );
      }
      const remove = database.prepare("DELETE FROM open_pulls WHERE repository = ? AND number = ?");
      for (const number of existing.keys()) {
        if (!keep.has(number)) remove.run(repository, number);
      }
      database.prepare(RECORD_GOOD).run(repository, readAt);
    });
  }

  /** Keeps existing pull request rows, records when the repository started failing, and reports if the reason changed. */
  public recordFailure(repository: string, failure: string, failedAt: string): FailureWriteOutcome {
    let changed = false;
    const outcome = this.#write((database) => {
      const previous = database.prepare("SELECT failure FROM open_pull_repositories WHERE repository = ?").get(repository);
      const previousFailure = previous === undefined || previous.failure === null ? null : String(previous.failure);
      changed = previousFailure !== failure;
      database.prepare(RECORD_FAILURE).run(repository, failedAt, failure);
    });
    return outcome === "saved" ? { kind: "saved", changed } : { kind: outcome };
  }

  /** Stored open pull requests, ordered by repository and number; undefined if the store is unavailable. */
  public list(repository?: string): readonly StoredOpenPull[] | undefined {
    return this.#read((database) => selectPulls(database, repository));
  }

  /** Last good read and current failure of one repository; null if never read, undefined if unavailable. */
  public repositoryStatus(repository: string): OpenPullRepositoryStatus | null | undefined {
    return this.#read((database) => {
      const row = database.prepare("SELECT * FROM open_pull_repositories WHERE repository = ?").get(repository);
      if (row === undefined) return null;
      const nullable = (column: string): string | null => row[column] === null ? null : String(row[column]);
      return {
        repository: String(row.repository),
        lastGoodAt: nullable("last_good_at"),
        failingSince: nullable("failing_since"),
        failure: nullable("failure"),
      };
    });
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database?.close();
    this.#database = undefined;
  }

  #write(operation: (database: DatabaseSync) => void): WriteOutcome {
    const database = this.#openDatabase();
    if (database === undefined) return "unavailable";
    try {
      if (writeTransaction(database, () => operation(database)) !== undefined) {
        this.#report("written", new Error("the file is locked"));
        return "busy";
      }
      this.#reported.delete("written");
      return "saved";
    } catch (error: unknown) {
      this.#report("written", error);
      return "unavailable";
    }
  }

  #read<Result>(operation: (database: DatabaseSync) => Result): Result | undefined {
    const database = this.#openDatabase();
    if (database === undefined) return undefined;
    try {
      return operation(database);
    } catch (error: unknown) {
      this.#report("read", error);
      return undefined;
    }
  }

  #openDatabase(): DatabaseSync | undefined {
    if (this.#closed) return undefined;
    if (this.#database !== undefined) return this.#database;
    try {
      this.#database = openReadinessDatabase(this.#options.path, SCHEMA, this.#options.busyMs ?? READINESS_BUSY_MS);
      this.#reported.delete("opened");
      return this.#database;
    } catch (error: unknown) {
      this.#report("opened", error);
      return undefined;
    }
  }

  #report(failure: "opened" | "read" | "written", error: unknown): void {
    if (this.#reported.has(failure)) return;
    this.#reported.add(failure);
    this.#options.onDiagnostic?.(`Readiness open pull requests at ${this.#options.path} could not be ${failure}`, error);
  }
}

function selectPulls(database: DatabaseSync, repository?: string): StoredOpenPull[] {
  const rows = repository === undefined
    ? database.prepare("SELECT * FROM open_pulls ORDER BY repository, number").all()
    : database.prepare("SELECT * FROM open_pulls WHERE repository = ? ORDER BY number").all(repository);
  return rows.map((row: Record<string, SQLOutputValue>) => ({
    repository: String(row.repository),
    number: Number(row.number),
    branch: String(row.branch),
    head: String(row.head),
    base: String(row.base),
    conflict: row.conflict === null ? null : String(row.conflict) as OpenPullConflict,
    checks: JSON.parse(String(row.checks)) as OpenPullCheck[],
    checksComplete: row.checks_complete === 1,
    checkCounts: row.check_counts === null ? null : JSON.parse(String(row.check_counts)) as OpenPullCheckCounts,
    bundle: row.bundle === 1,
    changedAt: String(row.changed_at),
  }));
}
