import { createHash } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pendingNotificationSchema } from "@cairn/contract/notification-event";
import { renderNotification, type NotificationEvent, type NotificationPublish, type NotificationSource } from "./event.ts";
import { NOTIFICATION_LIMITS as limits } from "./limits.ts";

export type PendingDelivery = Readonly<{ key: string; source: NotificationSource; payload: NotificationPublish; attempt: number }>;
export type QueueDecision = "queued" | "duplicate" | "thread-folded" | "queue-full" | "duplicate-capacity";

export function acquireNotificationLock(path: string): () => void {
  preparePrivateFile(path);
  const database = new DatabaseSync(path);
  try { database.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE"); }
  catch { database.close(); throw new Error("notification-already-running"); }
  return () => { database.exec("ROLLBACK"); database.close(); };
}

export class NotificationStore {
  readonly #database: DatabaseSync;

  public constructor(path: string) {
    preparePrivateFile(path);
    this.#database = new DatabaseSync(path);
    this.#database.exec(`
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL;
      PRAGMA max_page_count=4096;
      CREATE TABLE IF NOT EXISTS queue (
        key TEXT PRIMARY KEY, source TEXT NOT NULL, payload TEXT NOT NULL,
        bytes INTEGER NOT NULL, attempts INTEGER NOT NULL, nextAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS duplicates (key TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS threads (key TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, status INTEGER NOT NULL, messageId TEXT, acceptedAt INTEGER NOT NULL);
    `);
  }

  public enqueue(event: NotificationEvent, now: number): QueueDecision {
    const key = hashKey([event.source, event.account, event.sourceId]);
    const thread = event.threadId === undefined ? undefined : hashKey([event.source, event.account, event.threadId]);
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.prune(now);
      let result: QueueDecision;
      if (this.#database.prepare("SELECT key FROM duplicates WHERE key=?").get(key) !== undefined
        || this.#database.prepare("SELECT key FROM queue WHERE key=?").get(key) !== undefined) result = "duplicate";
      else if (thread !== undefined && this.#database.prepare("SELECT key FROM threads WHERE key=?").get(thread) !== undefined) {
        if (this.duplicateCount() >= limits.duplicateEntries) result = "duplicate-capacity";
        else { this.remember(key, now); result = "thread-folded"; }
      } else {
        const payload = JSON.stringify(renderNotification(event));
        const bytes = Buffer.byteLength(payload);
        const usage = this.usage();
        if (usage.entries >= limits.queueEntries || usage.bytes + bytes > limits.queueBytes) result = "queue-full";
        else if (this.duplicateCount() >= limits.duplicateEntries) result = "duplicate-capacity";
        else {
          this.#database.prepare("INSERT INTO queue VALUES (?, ?, ?, ?, 0, ?)").run(key, event.source, payload, bytes, now);
          this.remember(key, now);
          if (thread !== undefined) this.#database.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)").run(thread, now + limits.threadMilliseconds);
          result = "queued";
        }
      }
      this.#database.exec("COMMIT");
      return result;
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }

  public due(now: number, active: ReadonlySet<string>): readonly PendingDelivery[] {
    const rows = this.#database.prepare("SELECT key, source, payload, attempts, nextAt FROM queue WHERE nextAt<=? ORDER BY nextAt LIMIT ?")
      .all(now, limits.queueEntries).map((row) => pendingNotificationSchema.parse(row));
    const selected: PendingDelivery[] = [];
    for (const row of rows) {
      if (active.has(row.key)) continue;
      const attempt = row.attempts + 1;
      this.#database.prepare("UPDATE queue SET nextAt=? WHERE key=?").run(now + limits.deliveryMilliseconds, row.key);
      selected.push({ key: row.key, source: row.source, payload: JSON.parse(row.payload) as NotificationPublish, attempt });
      if (selected.length >= limits.concurrency - active.size) break;
    }
    return selected;
  }

  public remove(key: string): void { this.#database.prepare("DELETE FROM queue WHERE key=?").run(key); }
  public ntfyAccepted(key: string, status: number, messageId: string | undefined, now: number): void {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      this.#database.prepare("INSERT OR REPLACE INTO receipts VALUES (?, ?, ?, ?)").run(key, status, messageId ?? null, now);
      this.#database.prepare("DELETE FROM receipts WHERE key NOT IN (SELECT key FROM receipts ORDER BY acceptedAt DESC LIMIT ?)").run(limits.queueEntries);
      this.remove(key);
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); throw error; }
  }
  public retry(key: string, nextAt: number): void { this.#database.prepare("UPDATE queue SET nextAt=? WHERE key=?").run(nextAt, key); }
  public startedAttempt(key: string, attempt: number): void { this.#database.prepare("UPDATE queue SET attempts=? WHERE key=?").run(attempt, key); }
  public close(): void { this.#database.close(); }
  public usage(): Readonly<{ entries: number; bytes: number }> {
    const row = this.#database.prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(bytes),0) AS bytes FROM queue").get();
    return { entries: Number(row?.entries), bytes: Number(row?.bytes) };
  }

  private duplicateCount(): number {
    return Number(this.#database.prepare("SELECT COUNT(*) AS total FROM duplicates").get()?.total);
  }
  private remember(key: string, now: number): void {
    this.#database.prepare("INSERT INTO duplicates VALUES (?, ?)").run(key, now + limits.duplicateMilliseconds);
  }
  private prune(now: number): void {
    this.#database.prepare("DELETE FROM duplicates WHERE expires<=?").run(now);
    this.#database.prepare("DELETE FROM threads WHERE expires<=?").run(now);
    this.#database.prepare("DELETE FROM receipts WHERE acceptedAt<=?").run(now - limits.duplicateMilliseconds);
  }
}

function hashKey(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function preparePrivateFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let descriptor: number;
  try { descriptor = openSync(path, "wx", 0o600); closeSync(descriptor); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!statSync(path).isFile()) throw new Error("notification-state-unavailable");
  chmodSync(path, 0o600);
}
