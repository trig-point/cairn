import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { configureDurability, syncDirectory } from "../sqlite-durability.ts";

export type LaneCopy = Readonly<{
  id: string;
  attemptId: string;
  phase: "adding" | "ready" | "removed";
  root: string;
  startFolder: string;
  mainCheckout: string;
  repository: string;
  branch: string;
  base: string;
  commit: string;
  createdAt: string;
  lane: string;
  ticket: string;
  /** Why a copy that should have gone is still there. */
  kept?: string;
}>;

export const laneCopiesPath = (stateRoot: string, nodeId: string): string =>
  join(stateRoot, `lane-copies-${encodeURIComponent(nodeId)}.sqlite`);

export class LaneCopyStore {
  private database: DatabaseSync | undefined;

  private readonly path: string;

  public constructor(path: string) {
    this.path = path;
  }

  private open(): DatabaseSync {
    if (this.database !== undefined) return this.database;
    const sqlite = process.getBuiltinModule("node:sqlite");
    const database = new sqlite.DatabaseSync(this.path);
    configureDurability(database, process.platform);
    database.exec("CREATE TABLE IF NOT EXISTS lane_copies (attempt TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL) STRICT");
    syncDirectory(dirname(this.path), process.platform);
    this.database = database;
    return database;
  }

  public read(attemptId: string): LaneCopy | undefined {
    const row = this.open().prepare("SELECT state FROM lane_copies WHERE attempt = ?").get(attemptId);
    return row === undefined ? undefined : JSON.parse(String(row.state)) as LaneCopy;
  }

  /** Every copy that is not removed, oldest first. A machine that has none gets no file from asking. */
  public list(): readonly LaneCopy[] {
    if (this.database === undefined) {
      // Only a file that is not there is an empty list; one that cannot be looked at is an error.
      try { statSync(this.path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    }
    return this.open().prepare("SELECT state FROM lane_copies").all()
      .map(row => JSON.parse(String(row.state)) as LaneCopy)
      .filter(copy => copy.phase !== "removed")
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  public write(copy: LaneCopy): void {
    this.open().prepare("INSERT INTO lane_copies (attempt, state) VALUES (?, ?) ON CONFLICT(attempt) DO UPDATE SET state = excluded.state")
      .run(copy.attemptId, JSON.stringify(copy));
  }

  public close(): void {
    this.database?.close();
    this.database = undefined;
  }
}
