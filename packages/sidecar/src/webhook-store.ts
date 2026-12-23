import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configureDurability, syncDirectory } from "@cairn/connector";
import type { ExternalRef } from "@cairn/contract/tracked-work";
import { isBusy, STORE_BUSY_TIMEOUT_MS, writeTransaction, type TrackedWorkDatabase } from "./tracked-work-store.ts";

export const WEBHOOK_STORE_LIMITS = Object.freeze({
  // Sized for this store's 48-hour window below; defined here rather than shared with notify's 24-hour duplicate bound.
  receipts: 10_000,
  // A receipt is kept 48 hours, past Linear's retries at 1 minute, 1 hour and 6 hours; an event seen again within that time is a duplicate.
  receiptMilliseconds: 48 * 60 * 60_000,
  timestampMilliseconds: 60_000,
  pendingProjects: 1_000,
  forcedIssuesPerProject: 500,
});

/** A tracked project to read, and the issues whose scopes that read must refresh even at the same issue version. */
export type ProjectHint = Readonly<{ projectRef: ExternalRef; forcedIssueIds: readonly string[] }>;
export type PendingProject = ProjectHint & Readonly<{ generation: number }>;
/** `eventKey` comes from signed fields; `deliveryId` is the sender's unsigned header, bound to that key once accepted. */
export type Delivery = Readonly<{ sender: string; eventKey: string; deliveryId: string; sentAt: number; hints: readonly ProjectHint[] }>;
export type AcceptResult = "accepted" | "duplicate" | "stale" | "delivery-mismatch" | "full" | "busy";

const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE receipts (
    sender TEXT NOT NULL, event_key TEXT NOT NULL, delivery_id TEXT NOT NULL, accepted_at INTEGER NOT NULL,
    PRIMARY KEY (sender, event_key), UNIQUE (sender, delivery_id)
  ) STRICT;
  CREATE TABLE pending (
    connection_id TEXT NOT NULL, project_id TEXT NOT NULL, generation INTEGER NOT NULL, forced TEXT NOT NULL,
    PRIMARY KEY (connection_id, project_id)
  ) STRICT;
  PRAGMA user_version = ${SCHEMA_VERSION};
`;

/**
 * Accepted webhook deliveries and the project reads they request, in a separate file so the tracked-work store's
 * schema and rollback never change. A receipt and its pending work commit in one transaction before any reply.
 */
export class WebhookStore {
  readonly #database: TrackedWorkDatabase;

  private constructor(database: TrackedWorkDatabase) {
    this.#database = database;
  }

  public static open(path: string, options: Readonly<{
    databaseFactory?: (path: string) => TrackedWorkDatabase; busyTimeoutMs?: number; platform?: NodeJS.Platform;
  }> = {}): WebhookStore {
    const platform = options.platform ?? process.platform;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const database = (options.databaseFactory ?? ((file) => new DatabaseSync(file)))(path);
    try {
      database.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? STORE_BUSY_TIMEOUT_MS}`);
      configureDurability(database, platform);
      const version = () => Number(database.prepare("PRAGMA user_version").get()?.user_version);
      if (version() === 0) {
        const created = writeTransaction(database, () => { if (version() === 0) database.exec(SCHEMA); });
        if (created !== undefined) throw new Error("Webhook store is busy");
        syncDirectory(dirname(path), platform);
      }
      if (version() !== SCHEMA_VERSION) throw new Error("Webhook store version unsupported");
      return new WebhookStore(database);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  public close(): void {
    this.#database.close();
  }

  /**
   * A signed event accepted in the last 48 hours is a duplicate; an unseen one must be inside the timestamp window. Every
   * call first deletes receipts older than 48 hours, and that deletion commits whatever the result, refusals included.
   * When over capacity, nothing else is written, and the periodic read covers what the sender gives up on.
   */
  public accept(delivery: Delivery, now: number): AcceptResult {
    try {
      const result = writeTransaction(this.#database, () => this.#accept(delivery, now));
      return typeof result === "string" ? result : "busy";
    } catch (error) {
      if (isBusy(error)) return "busy";
      throw error;
    }
  }

  /** The projects waiting for a read, the one that has waited longest first. */
  public pending(): readonly PendingProject[] {
    return this.#database.prepare("SELECT * FROM pending ORDER BY rowid").all().map((row) => ({
      projectRef: { connectionId: String(row.connection_id), externalId: String(row.project_id) },
      generation: Number(row.generation),
      forcedIssueIds: JSON.parse(String(row.forced)) as string[],
    }));
  }

  /**
   * Ends one read of a project. A `served` read removes the row unless a later signal raised its generation; a row that
   * stays goes behind every other, so a busy or failing project never holds them up. False when the store was busy.
   */
  public settle({ projectRef: { connectionId, externalId }, generation }: PendingProject, served: boolean): boolean {
    const settled = writeTransaction(this.#database, () => {
      if (served) this.#database.prepare("DELETE FROM pending WHERE connection_id = ? AND project_id = ? AND generation = ?").run(connectionId, externalId, generation);
      this.#database.prepare("UPDATE pending SET rowid = (SELECT MAX(rowid) + 1 FROM pending) WHERE connection_id = ? AND project_id = ?").run(connectionId, externalId);
      return true;
    });
    return settled === true;
  }

  #accept(delivery: Delivery, now: number): AcceptResult {
    const database = this.#database;
    database.prepare("DELETE FROM receipts WHERE accepted_at <= ?").run(now - WEBHOOK_STORE_LIMITS.receiptMilliseconds);
    if (database.prepare("SELECT 1 FROM receipts WHERE sender = ? AND event_key = ?").get(delivery.sender, delivery.eventKey) !== undefined) return "duplicate";
    if (database.prepare("SELECT 1 FROM receipts WHERE sender = ? AND delivery_id = ?").get(delivery.sender, delivery.deliveryId) !== undefined) return "delivery-mismatch";
    if (Math.abs(now - delivery.sentAt) > WEBHOOK_STORE_LIMITS.timestampMilliseconds) return "stale";
    const updates = delivery.hints.map(({ projectRef, forcedIssueIds }) => {
      const row = database.prepare("SELECT forced FROM pending WHERE connection_id = ? AND project_id = ?").get(projectRef.connectionId, projectRef.externalId);
      const earlier = row === undefined ? [] : JSON.parse(String(row.forced)) as string[];
      return { projectRef, added: row === undefined, forced: [...new Set([...earlier, ...forcedIssueIds])].sort() };
    });
    const count = (table: string) => Number(database.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.total);
    if (count("receipts") >= WEBHOOK_STORE_LIMITS.receipts
      || count("pending") + updates.filter((update) => update.added).length > WEBHOOK_STORE_LIMITS.pendingProjects
      || updates.some((update) => update.forced.length > WEBHOOK_STORE_LIMITS.forcedIssuesPerProject)) return "full";
    database.prepare("INSERT INTO receipts VALUES (?, ?, ?, ?)").run(delivery.sender, delivery.eventKey, delivery.deliveryId, now);
    for (const { projectRef, forced } of updates) {
      database.prepare(`INSERT INTO pending VALUES (?, ?, 1, ?)
        ON CONFLICT (connection_id, project_id) DO UPDATE SET generation = generation + 1, forced = excluded.forced`)
        .run(projectRef.connectionId, projectRef.externalId, JSON.stringify(forced));
    }
    return "accepted";
  }
}
