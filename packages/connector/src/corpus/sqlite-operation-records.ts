import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { configureDurability, syncDirectory } from "../sqlite-durability.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { ambiguousCorpusWrite, isNodeScope, PLANE_OWNER_SCOPE, type BeginRoutedWrite, type RoutedWriteRecord, type RoutedWriteResults, type RoutedWriteSettlement } from "./operation-records.ts";

type OperationDatabase = Pick<DatabaseSync, "exec" | "close"> & {
  prepare(sql: string): Pick<StatementSync, "get" | "run" | "all">;
};

export type SqliteOperationOptions = Readonly<{
  capacity?: number;
  platform?: NodeJS.Platform;
  databaseFactory?: (path: string) => OperationDatabase;
}>;

const OPERATION_COLUMNS = `
  operation_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL,
  settlement TEXT,
  settlement_order INTEGER,
  ambiguous INTEGER NOT NULL DEFAULT 0,
  legacy INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (operation_id, scope)`;

type OperationRow = Readonly<{
  operation_id: string;
  scope: string;
  fingerprint: string;
  source: string;
  settlement: string | null;
}>;

/** Reservations and their first terminal results survive connector restarts. */
export class SqliteRoutedWriteResults implements RoutedWriteResults {
  readonly #database: OperationDatabase;
  #closed = false;
  readonly #capacity: number;
  readonly #pending = new Map<string, RoutedWriteRecord & {resolve(outcome: RoutedWriteSettlement): void}>();

  public constructor(stateRoot: string, options: SqliteOperationOptions = {}) {
    this.#capacity = options.capacity ?? 10_000;
    if (!Number.isSafeInteger(this.#capacity) || this.#capacity < 1) throw new RangeError("operation capacity must be a positive integer");
    const platform = options.platform ?? process.platform;
    mkdirSync(stateRoot, {recursive: true});
    const database = (options.databaseFactory ?? ((path) => new DatabaseSync(path)))(join(stateRoot, "corpus-operations.db"));
    try {
      configureDurability(database, platform);
      this.#database = database;
      this.#database.exec(`CREATE TABLE IF NOT EXISTS corpus_operations (${OPERATION_COLUMNS})`);
      this.keyByScope();
      syncDirectory(stateRoot, platform);
      this.recoverReservations();
    } catch (error: unknown) {
      database.close();
      throw error;
    }
  }

  public async begin(operationId: string, fingerprint: string, scope: string): Promise<BeginRoutedWrite> {
    return await Promise.resolve(this.commit<BeginRoutedWrite>(() => {
      const existing = this.row(operationId, scope);
      if (existing !== undefined) return existing.fingerprint === fingerprint
        ? {kind: "replay", record: this.record(existing)} : {kind: "conflict"};
      const count = this.#database.prepare("SELECT COUNT(*) AS count FROM corpus_operations").get()?.count;
      if (typeof count !== "number") throw new Error("operation record count is unreadable");
      if (count >= this.#capacity && !this.evictOldest()) return {kind: "capacity"};
      this.#database.prepare("INSERT INTO corpus_operations (operation_id, scope, fingerprint, source) VALUES (?, ?, ?, ?)").run(operationId, scope, fingerprint, scope);
      return {kind: "winner", record: this.record({operation_id: operationId, scope, fingerprint, source: scope, settlement: null})};
    }));
  }

  public async settle(operationId: string, scope: string, outcome: RoutedWriteSettlement): Promise<RoutedWriteSettlement> {
    const settled = this.commit(() => {
      const row = this.row(operationId, scope);
      if (row === undefined) throw new Error("cannot settle an operation that was not reserved");
      if (row.settlement !== null) return readSettlement(row.settlement);
      const stored = readSettlement(JSON.stringify(outcome));
      this.#database.prepare(`UPDATE corpus_operations SET settlement = ?, ambiguous = ?,
        settlement_order = (SELECT COALESCE(MAX(settlement_order), 0) + 1 FROM corpus_operations)
        WHERE operation_id = ? AND scope = ?`).run(serializeSettlement(stored, operationId), isAmbiguous(stored) ? 1 : 0, row.operation_id, row.scope);
      return stored;
    });
    const key = pendingKey(operationId, scope);
    this.#pending.get(key)?.resolve(settled);
    this.#pending.delete(key);
    return await Promise.resolve(settled);
  }

  public async lookup(operationId: string, scope: string): Promise<RoutedWriteRecord | undefined> {
    const row = this.row(operationId, scope);
    return await Promise.resolve(row === undefined ? undefined : this.record(row));
  }

  /** Safe to call more than once: the owner closes the store on shutdown. */
  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }

  /**
   * A node scope that has no row of its own falls back to a legacy row with the same ID: a write
   * journaled before scopes existed was the same machine's, and its retry must replay, not publish.
   */
  private row(operationId: string, scope: string): OperationRow | undefined {
    const select = "SELECT operation_id, scope, fingerprint, source, settlement FROM corpus_operations WHERE operation_id = ?";
    const own = this.#database.prepare(`${select} AND scope = ?`).get(operationId, scope) as OperationRow | undefined;
    if (own !== undefined || !isNodeScope(scope)) return own;
    return this.#database.prepare(`${select} AND scope = ? AND legacy = 1`).get(operationId, PLANE_OWNER_SCOPE) as OperationRow | undefined;
  }

  /** A journal keyed by operation ID alone is copied once into the scoped table as legacy browser-scope rows. */
  private keyByScope(): void {
    this.commit(() => {
      const columns = this.#database.prepare("PRAGMA table_info(corpus_operations)").all().map((column) => column.name);
      if (columns.includes("scope")) return;
      this.#database.exec(`CREATE TABLE corpus_operations_scoped (${OPERATION_COLUMNS})`);
      const insert = this.#database.prepare(`INSERT INTO corpus_operations_scoped
        (operation_id, scope, fingerprint, source, settlement, settlement_order, ambiguous, legacy) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`);
      for (const stored of this.#database.prepare("SELECT operation_id, fingerprint, source, settlement, settlement_order, ambiguous FROM corpus_operations").all()) {
        const row = stored as Readonly<{operation_id: string; fingerprint: string; source: string; settlement: string | null; settlement_order: number | null; ambiguous: number}>;
        if (typeof row.source !== "string") throw new Error("stored operation source is unreadable");
        insert.run(row.operation_id, PLANE_OWNER_SCOPE, row.fingerprint, row.source, row.settlement, row.settlement_order, row.ambiguous);
      }
      this.#database.exec("DROP TABLE corpus_operations");
      this.#database.exec("ALTER TABLE corpus_operations_scoped RENAME TO corpus_operations");
    });
  }

  private record(row: OperationRow): RoutedWriteRecord {
    if (row.settlement !== null) return Object.freeze({operationId: row.operation_id, fingerprint: row.fingerprint, source: row.source, result: Promise.resolve(readSettlement(row.settlement))});
    const key = pendingKey(row.operation_id, row.scope);
    const existing = this.#pending.get(key);
    if (existing !== undefined) return existing;
    const result = Promise.withResolvers<RoutedWriteSettlement>();
    const record = Object.freeze({operationId: row.operation_id, fingerprint: row.fingerprint, source: row.source, result: result.promise, resolve: result.resolve});
    this.#pending.set(key, record);
    return record;
  }

  private recoverReservations(): void {
    this.commit(() => {
      const reserved = this.#database.prepare("SELECT operation_id, scope FROM corpus_operations WHERE settlement IS NULL").all();
      const update = this.#database.prepare("UPDATE corpus_operations SET settlement = ?, ambiguous = 1 WHERE operation_id = ? AND scope = ?");
      for (const row of reserved) {
        if (typeof row.operation_id !== "string" || typeof row.scope !== "string") throw new Error("reserved operation is unreadable");
        update.run(JSON.stringify({outcome: "ok", result: ambiguousCorpusWrite(row.operation_id)}), row.operation_id, row.scope);
      }
    });
  }

  private evictOldest(): boolean {
    const oldest = this.#database.prepare("SELECT operation_id, scope FROM corpus_operations WHERE settlement IS NOT NULL AND ambiguous = 0 ORDER BY settlement_order LIMIT 1").get();
    if (oldest === undefined) return false;
    if (typeof oldest.operation_id !== "string" || typeof oldest.scope !== "string") throw new Error("settled operation is unreadable");
    this.#database.prepare("DELETE FROM corpus_operations WHERE operation_id = ? AND scope = ?").run(oldest.operation_id, oldest.scope);
    return true;
  }

  private commit<Result>(operation: () => Result): Result {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error: unknown) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }
}

function pendingKey(operationId: string, scope: string): string {
  return JSON.stringify([scope, operationId]);
}

function isAmbiguous(settlement: RoutedWriteSettlement): boolean {
  return settlement.outcome === "ok" && settlement.result.outcome === "delivery-unconfirmed";
}

function serializeSettlement(settlement: RoutedWriteSettlement, operationId: string): string {
  const result = settlement.outcome === "ok" ? settlement.result : undefined;
  if (result?.outcome !== "written" || result.written.kind !== "write"
    || result.written.stagedRelativePath !== result.written.promotesTo) return JSON.stringify(settlement);
  return JSON.stringify({outcome: "ok", result: ambiguousCorpusWrite(operationId), directReceipt: settlement});
}

function readSettlement(text: string): RoutedWriteSettlement {
  const stored = JSON.parse(text) as RoutedWriteSettlement & {directReceipt?: RoutedWriteSettlement};
  const settlement = stored.directReceipt ?? stored;
  freezeSettlement(settlement);
  return settlement;
}

function freezeSettlement(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) freezeSettlement(child);
  Object.freeze(value);
}
