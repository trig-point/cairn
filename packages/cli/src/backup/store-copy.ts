import { lstat, realpath, rm } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { scanForSecrets } from "@cairn/corpus-core/backup-inputs";
import { scanBytesForSecrets } from "./secret-readings.ts";

type Sqlite = typeof import("node:sqlite");

export type StoreCopyRequest = Readonly<{
  /** The member name in the branch, e.g. `aidb-hub.db`. */
  name: string;
  sourcePath: string;
  destinationPath: string;
  /** Scratch file for the app store's first copy, before Litestream's tables are dropped. */
  intermediatePath: string;
  /** The desktop app's store carries Litestream's own position tables; the copy leaves them out. */
  dropLitestreamTables: boolean;
  readMigrationVersion: boolean;
}>;

export type StoreCopyResult = Readonly<{ misses: readonly string[]; migrationVersion: number | null }>;

const SOURCE_BUSY_TIMEOUT_MILLISECONDS = 5000;
const LITESTREAM_TABLES = ["_litestream_lock", "_litestream_seq"] as const;

/**
 * `VACUUM INTO` from a read-only connection: it copies rows that exist only in the WAL, leaves out
 * deleted rows (free pages are not copied), cannot checkpoint or otherwise disturb a live writer,
 * and gives byte-identical copies of an unchanged source. Nothing is written to the destination
 * unless the copy passes `integrity_check` and every value passes the credential scan.
 */
export async function copyStore(sqlite: Sqlite, request: StoreCopyRequest): Promise<StoreCopyResult> {
  const rootProblem = await checkStoreRoot(request.name, request.sourcePath);
  if (rootProblem !== undefined) return { misses: [rootProblem], migrationVersion: null };
  const snapshotTarget = request.dropLitestreamTables ? request.intermediatePath : request.destinationPath;
  try {
    const source = new sqlite.DatabaseSync(request.sourcePath, { readOnly: true });
    try {
      source.exec(`PRAGMA busy_timeout = ${String(SOURCE_BUSY_TIMEOUT_MILLISECONDS)}`);
      source.prepare("VACUUM INTO ?").run(snapshotTarget);
    } finally {
      source.close();
    }
    if (request.dropLitestreamTables) {
      const copy = new sqlite.DatabaseSync(request.intermediatePath);
      try {
        for (const table of LITESTREAM_TABLES) copy.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(table)}`);
        copy.prepare("VACUUM INTO ?").run(request.destinationPath);
      } finally {
        copy.close();
      }
    }
  } catch (error) {
    await discard(request);
    return { misses: [`store-snapshot-failed ${request.name} ${firstLineOf(error)}`], migrationVersion: null };
  } finally {
    await rm(request.intermediatePath, { force: true });
  }
  let copy: DatabaseSync;
  try {
    copy = new sqlite.DatabaseSync(request.destinationPath, { readOnly: true });
  } catch (error) {
    await discard(request);
    return { misses: [`store-snapshot-failed ${request.name} ${firstLineOf(error)}`], migrationVersion: null };
  }
  let rejected = false;
  try {
    const integrity = copy.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const verdict = integrity.map((row) => String(Object.values(row)[0]));
    if (verdict.length !== 1 || verdict[0] !== "ok") {
      rejected = true;
      return { misses: [`store-integrity-failed ${request.name}`], migrationVersion: null };
    }
    const secrets = scanStoreValues(copy, request.name);
    if (secrets.length > 0) {
      rejected = true;
      return { misses: secrets, migrationVersion: null };
    }
    return { misses: [], migrationVersion: request.readMigrationVersion ? readMigrationVersion(copy) : null };
  } finally {
    copy.close();
    if (rejected) await discard(request);
  }
}

async function checkStoreRoot(name: string, sourcePath: string): Promise<string | undefined> {
  try {
    const stats = await lstat(sourcePath);
    if (stats.isSymbolicLink() || !stats.isFile()) return `store-root-not-regular ${name}`;
    if ((await realpath(sourcePath)) !== sourcePath) return `store-root-not-regular ${name}`;
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? `store-missing ${name}` : `store-snapshot-failed ${name} ${firstLineOf(error)}`;
  }
}

/**
 * Every column of every row of every table, none removed. A row is named by the reader's own count,
 * so no cell (not even a user column called `rowid`) can shape the location a miss prints.
 */
function scanStoreValues(database: DatabaseSync, storeName: string): string[] {
  const hits: string[] = [];
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
  for (const { name: table } of tables) {
    let ordinal = 0;
    for (const row of database.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).iterate() as Iterable<Record<string, unknown>>) {
      ordinal += 1;
      for (const [column, value] of Object.entries(row)) {
        for (const kind of secretKindsIn(value)) hits.push(`store-secret ${storeName} ${table}.${column} row ${String(ordinal)} ${kind}`);
      }
    }
  }
  return hits;
}

/** TEXT is scanned as stored and a BLOB through every byte reading; numbers and NULL carry no text. */
function secretKindsIn(value: unknown): Set<string> {
  const matches = typeof value === "string" ? scanForSecrets(value) : value instanceof Uint8Array ? scanBytesForSecrets(value) : [];
  return new Set(matches.map((match) => match.kind));
}

function readMigrationVersion(database: DatabaseSync): number | null {
  try {
    const row = database.prepare("SELECT MAX(version) AS version FROM _sqlx_migrations WHERE success = 1").get() as
      | { version: number | bigint | null }
      | undefined;
    return row?.version === undefined || row.version === null ? null : Number(row.version);
  } catch {
    return null;
  }
}

async function discard(request: StoreCopyRequest): Promise<void> {
  await rm(request.destinationPath, { force: true });
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll("\"", "\"\"")}"`;
}

function firstLineOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim().split("\n")[0] ?? "";
}
