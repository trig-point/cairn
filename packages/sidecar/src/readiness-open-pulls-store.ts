import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { mergeCheckJudgmentSchema, type MayMergeAnswer, type MergeCheckAnswer, type OpenPullRequests, type RequiredCheckAnswer } from "@cairn/contract";
import type { MergeStopSubject } from "@cairn/contract/lifted-stops";
import { MERGE_READINESS_ANSWERS_TABLE } from "@cairn/contract/host-state-list";
import { MAY_MERGE_RULE_VERSION, readinessWait } from "./may-merge.ts";
import { PR_STATUS_INTERVAL_MS, REQUIRED_CHECKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { writeTransaction } from "./tracked-work-store.ts";

const READINESS_SCHEMA_VERSION = 1;
const READINESS_BUSY_MS = 50;
const ANSWER_MAX_AGE_MS = 10 * 60_000;
const REPOSITORY_MISMATCH = "repository-mismatch";
const expired = (at: number, now: number): boolean => !(now - at < ANSWER_MAX_AGE_MS);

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
  baseTip?: string;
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
  base_tip TEXT,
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
) STRICT;
CREATE TABLE IF NOT EXISTS ${MERGE_READINESS_ANSWERS_TABLE} (
  repository TEXT NOT NULL,
  number INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  review TEXT,
  review_at INTEGER NOT NULL DEFAULT 0,
  answer TEXT,
  retry_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repository, number)
) STRICT;`;

const INVALIDATE = `INSERT INTO ${MERGE_READINESS_ANSWERS_TABLE} (repository, number) VALUES (?, ?)
  ON CONFLICT(repository, number) DO UPDATE SET generation = generation + 1, answer = NULL, retry_at = 0, failures = 0`;

const UPSERT_PULL = `INSERT INTO open_pulls
  (repository, number, branch, head, base, base_tip, conflict, checks, checks_complete, check_counts, bundle, changed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(repository, number) DO UPDATE SET
    branch = excluded.branch,
    head = excluded.head,
    base = excluded.base,
    base_tip = excluded.base_tip,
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
export function openReadinessDatabase(path: string, schema: string, busyMs = READINESS_BUSY_MS, migrate?: (database: DatabaseSync) => void): DatabaseSync {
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
      migrate?.(opened);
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

export function openReadinessOpenPullsDatabase(path: string, busyMs = READINESS_BUSY_MS): DatabaseSync {
  return openReadinessDatabase(path, SCHEMA, busyMs, (database) => {
    if (!database.prepare("SELECT name FROM pragma_table_info('open_pulls') WHERE name = 'base_tip'").get()) {
      database.exec("ALTER TABLE open_pulls ADD COLUMN base_tip TEXT");
    }
  });
}

/** Stores each watched repository's open pull requests and last read status in `.readiness.sqlite`. */
export class ReadinessOpenPullsStore {
  readonly #options: ReadinessOpenPullsStoreOptions;
  readonly #reported = new Set<string>();
  #database: DatabaseSync | undefined;
  #closed = false;
  #lastGeneration = 0;
  #decisionVersion: string | undefined;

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
      const invalidate = database.prepare(INVALIDATE);
      const lastGood = database.prepare("SELECT last_good_at FROM open_pull_repositories WHERE repository = ?").get(repository);
      const listExpired = expired(Date.parse(String(lastGood?.last_good_at)), Date.parse(readAt));
      for (const row of compute(existing)) {
        keep.add(row.number);
        if (!row.bundle && (existing.get(row.number)?.changedAt !== row.changedAt || listExpired)) invalidate.run(repository, row.number);
        upsert.run(
          repository,
          row.number,
          row.branch,
          row.head,
          row.base,
          row.baseTip ?? null,
          row.conflict,
          JSON.stringify(row.checks),
          row.checksComplete ? 1 : 0,
          row.checkCounts === null ? null : JSON.stringify(row.checkCounts),
          row.bundle ? 1 : 0,
          row.changedAt,
        );
      }
      const remove = database.prepare("DELETE FROM open_pulls WHERE repository = ? AND number = ?");
      const removeAnswer = database.prepare(`DELETE FROM ${MERGE_READINESS_ANSWERS_TABLE} WHERE repository = ? AND number = ?`);
      for (const number of existing.keys()) {
        if (!keep.has(number)) {
          remove.run(repository, number);
          removeAnswer.run(repository, number);
        }
      }
      database.prepare(RECORD_GOOD).run(repository, readAt);
    });
  }

  /** Keeps existing pull request rows, records when the repository started failing, and reports if the reason changed. */
  public recordFailure(repository: string, failure: string, failedAt: string): FailureWriteOutcome {
    let changed = false;
    const outcome = this.#write((database) => {
      const previous = database.prepare("SELECT failure FROM open_pull_repositories WHERE repository = ?").get(repository);
      if (previous?.failure === REPOSITORY_MISMATCH) return;
      changed = (previous?.failure ?? null) !== failure;
      database.prepare(RECORD_FAILURE).run(repository, failedAt, failure);
      if (failure === REPOSITORY_MISMATCH) {
        database.prepare(`UPDATE ${MERGE_READINESS_ANSWERS_TABLE}
          SET generation = generation + 1, answer = NULL, retry_at = 0, failures = 0 WHERE repository = ?`).run(repository);
      }
    });
    return outcome === "saved" ? { kind: "saved", changed } : { kind: outcome };
  }

  /** Stored open pull requests, ordered by repository and number; undefined if the store is unavailable. */
  public list(repository?: string): readonly StoredOpenPull[] | undefined {
    return this.#read((database) => selectPulls(database, repository));
  }

  public observeReviews(repository: string, reviews: readonly { number: number; fingerprint: string }[], now: number): WriteOutcome {
    return this.#write((database) => {
      const observe = database.prepare(`INSERT INTO ${MERGE_READINESS_ANSWERS_TABLE} (repository, number, review, review_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(repository, number) DO UPDATE SET review = excluded.review, review_at = excluded.review_at,
        generation = generation + (review IS NOT excluded.review OR review_at <= ?),
        answer = CASE WHEN review IS NOT excluded.review OR (review_at <= ? AND answer IS NOT NULL) THEN NULL ELSE answer END,
        retry_at = CASE WHEN review IS NOT excluded.review OR review_at <= ? THEN 0 ELSE retry_at END,
        failures = CASE WHEN review IS NOT excluded.review THEN 0 ELSE failures END`);
      const cutoff = now - ANSWER_MAX_AGE_MS;
      for (const { number, fingerprint } of reviews) observe.run(repository, number, fingerprint, now, cutoff, cutoff, cutoff);
    });
  }

  public invalidate(repository: string, number: number): WriteOutcome {
    return this.#write((database) => { database.prepare(INVALIDATE).run(repository, number); });
  }

  public observeDecisions(hash: string): WriteOutcome {
    const version = JSON.stringify([MAY_MERGE_RULE_VERSION, hash]);
    if (version === this.#decisionVersion) return "saved";
    const outcome = this.#write(database => database.exec(`UPDATE ${MERGE_READINESS_ANSWERS_TABLE}
      SET generation = generation + 1, answer = NULL, retry_at = 0, failures = 0`));
    if (outcome === "saved") this.#decisionVersion = version;
    return outcome;
  }

  public due(repository: string, number: number, now: number): boolean {
    return this.#read((database) => {
      const row = database.prepare(`SELECT retry_at FROM ${MERGE_READINESS_ANSWERS_TABLE} WHERE repository = ? AND number = ?`).get(repository, number);
      return row === undefined || Number(row.retry_at) <= now;
    }) === true;
  }

  public beginAnswer(repository: string, number: number): number | undefined {
    let generation: number | undefined;
    const result = this.#write((database) => {
      const row = database.prepare(`UPDATE ${MERGE_READINESS_ANSWERS_TABLE} SET generation = MAX(generation + 1, ?), answer = NULL
        WHERE repository = ? AND number = ? RETURNING generation`).get(this.#lastGeneration + 1, repository, number);
      if (row !== undefined) this.#lastGeneration = generation = Number(row.generation);
    });
    return result === "saved" ? generation : undefined;
  }

  public saveAnswer(repository: string, number: number, generation: number, answer: MayMergeAnswer, retry: boolean, now: number,
    expected?: Readonly<{ baseTip: string | undefined }>): void {
    this.#write((database) => {
      if (expected !== undefined && !database.prepare("SELECT 1 FROM open_pulls WHERE repository = ? AND number = ? AND base_tip IS ?")
        .get(repository, number, expected.baseTip ?? null)) return;
      const row = database.prepare(`SELECT failures FROM ${MERGE_READINESS_ANSWERS_TABLE} WHERE repository = ? AND number = ? AND generation = ?`)
        .get(repository, number, generation);
      if (row === undefined) return;
      const failures = retry ? Number(row.failures) + 1 : 0;
      const delay = retry ? Math.min(REQUIRED_CHECKS_INTERVAL_MS, PR_STATUS_INTERVAL_MS * 2 ** (failures - 1))
        : answer.answer === "may-merge" ? REQUIRED_CHECKS_INTERVAL_MS : undefined;
      database.prepare(`UPDATE ${MERGE_READINESS_ANSWERS_TABLE} SET answer = ?, retry_at = ?, failures = ?
        WHERE repository = ? AND number = ?`).run(JSON.stringify(answer), delay === undefined ? Number.MAX_SAFE_INTEGER : now + delay, failures, repository, number);
    });
  }

  public keptAnswer({ repository, number, commit, targetBranch }: MergeStopSubject): Extract<MergeCheckAnswer, { kind: "reading" }>["keptAnswer"] {
    const answer = this.#read((database) => database.prepare(`SELECT answer FROM ${MERGE_READINESS_ANSWERS_TABLE}
      JOIN open_pulls USING (repository, number) WHERE repository = ? AND number = ? AND head = ? AND base = ?`)
      .get(repository, number, commit, targetBranch)?.answer ?? null);
    if (answer === undefined) throw new Error("Kept readiness answers could not be read");
    if (answer === null) return undefined;
    const checked = mergeCheckJudgmentSchema.safeParse(JSON.parse(String(answer)));
    if (!checked.success) throw checked.error;
    return checked.data;
  }

  public answers(repository: string, now: number): OpenPullRequests | undefined {
    return this.#read((database) => {
      const status = this.repositoryStatus(repository);
      if (status == null || status.failure === REPOSITORY_MISMATCH) return undefined;
      const rows = new Map(database.prepare(`SELECT number, answer, review_at FROM ${MERGE_READINESS_ANSWERS_TABLE} WHERE repository = ?`)
        .all(repository).map((row) => [Number(row.number), row]));
      return { lastGoodAt: status.lastGoodAt, failure: status.failure,
        pulls: selectPulls(database, repository).map(({ number, head, base, changedAt, bundle }) => {
          const pull = { number, head, base, changedAt, bundle };
          if (bundle) return pull;
          const row = rows.get(number);
          const answer = typeof row?.answer === "string" ? JSON.parse(row.answer) as MayMergeAnswer : undefined;
          const stale = expired(Date.parse(status.lastGoodAt ?? ""), now) || expired(Number(row?.review_at), now);
          const mayMerge = answer === undefined || answer.ruleVersion < MAY_MERGE_RULE_VERSION ? readinessWait("Being read again", changedAt)
            : answer.answer === "may-merge" && stale ? readinessWait("Readiness facts expired", answer.factsAt) : answer;
          return { ...pull, mayMerge };
        }) };
    });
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
      this.#database = openReadinessOpenPullsDatabase(this.#options.path, this.#options.busyMs);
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
    ...(typeof row.base_tip === "string" && { baseTip: row.base_tip }),
    conflict: row.conflict === null ? null : String(row.conflict) as OpenPullConflict,
    checks: JSON.parse(String(row.checks)) as OpenPullCheck[],
    checksComplete: row.checks_complete === 1,
    checkCounts: row.check_counts === null ? null : JSON.parse(String(row.check_counts)) as OpenPullCheckCounts,
    bundle: row.bundle === 1,
    changedAt: String(row.changed_at),
  }));
}
