import { LANE_COPY_REFUSALS } from "@cairn/contract/fleet";
import { isInsideRoot } from "@cairn/herdr-client";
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
  kept?: string | undefined;
  used?: boolean;
  lastAgentEndedAt?: number | undefined;
  removal?: LaneCopyRemoval | undefined;
  removedAfterMerge?: true;
}>;

export const copyWasUsed = (copy: LaneCopy): boolean => copy.used ?? (copy.kept === undefined);

export type LaneCopyRemoval = Readonly<{
  aside: string;
  tip: string;
  identity: string;
  pull: number;
  step: "moving" | "deleting" | "unregistering" | "branch";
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

  /** Only a file that is not there means none; one that cannot be looked at throws. */
  private missing(): boolean {
    try { statSync(this.path); return false; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }

  public read(attemptId: string): LaneCopy | undefined {
    const row = this.open().prepare("SELECT state FROM lane_copies WHERE attempt = ?").get(attemptId);
    return row === undefined ? undefined : JSON.parse(String(row.state)) as LaneCopy;
  }

  public write(copy: LaneCopy): void {
    this.open().prepare("INSERT INTO lane_copies (attempt, state) VALUES (?, ?) ON CONFLICT(attempt) DO UPDATE SET state = excluded.state")
      .run(copy.attemptId, JSON.stringify(copy));
  }

  /** Every copy not removed, oldest first. A machine that never made one gets no database file. */
  public list(): readonly LaneCopy[] {
    if (this.database === undefined && this.missing()) return [];
    return this.open().prepare("SELECT state FROM lane_copies ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.state)) as LaneCopy).filter(copy => copy.phase !== "removed");
  }

  public claimSweep(now: number, interval: number): boolean {
    if (this.database === undefined && this.missing()) return false;
    const database = this.open();
    database.exec("CREATE TABLE IF NOT EXISTS lane_copy_sweep (id INTEGER PRIMARY KEY CHECK (id = 1), next INTEGER NOT NULL) STRICT");
    return database.prepare(`INSERT INTO lane_copy_sweep (id, next) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET next = excluded.next WHERE lane_copy_sweep.next <= ?`)
      .run(now + interval, now).changes === 1;
  }

  public removalAt(folder: string): string | undefined {
    return this.database === undefined ? readLaneCopyRemoval(this.path, folder) : removalAt(this.database, folder);
  }

  public close(): void {
    this.database?.close();
    this.database = undefined;
  }
}


export function readLaneCopyRemoval(path: string, folder: string): string | undefined {
  try { statSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const database = new DatabaseSync(path, { readOnly: true });
  try { return removalAt(database, folder); }
  finally { database.close(); }
}

function removalAt(database: DatabaseSync, folder: string): string | undefined {
  const rows = database.prepare("SELECT state FROM lane_copies WHERE json_type(state, '$.removal') = 'object' OR json_extract(state, '$.removedAfterMerge') = 1").all();
  for (const row of rows) {
    const copy = JSON.parse(String(row.state)) as LaneCopy;
    if (isInsideRoot(copy.root, folder) || (copy.removal !== undefined && isInsideRoot(copy.removal.aside, folder))) {
      return copy.phase === "removed" ? LANE_COPY_REFUSALS.removed : LANE_COPY_REFUSALS.removing;
    }
  }
  return undefined;
}
