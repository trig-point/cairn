import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TurnCompletionIdentity } from "@cairn/contract";

/** How a machine's lists show finished turns: by `completion_seq` (Herdr 0.9.5) or by status transitions (0.9.1). */
export type TurnMode = "unknown" | "sequence" | "transition";
export type CheckpointAgent = Readonly<{ key: string; completionSeq: number | undefined; stateSeq: number | undefined; sawWorking: boolean;
  completionIdentity: TurnCompletionIdentity | undefined }>;
type CheckpointMachine = Readonly<{ mode: TurnMode; highWater: number | undefined; lastSeenMs: number; generation: number }>;
export type StoredMachine = CheckpointMachine & Readonly<{ nodeId: string; agents: readonly CheckpointAgent[] }>;
/** One machine's changes from one list; `replace` rewrites every agent row the machine has. */
export type MachineWrite = Readonly<{
  nodeId: string; machine: CheckpointMachine | undefined; upserts: readonly CheckpointAgent[]; deletes: readonly string[]; replace: boolean;
}>;
export type WriteOutcome = "written" | "failed" | "off";
export type TurnCheckpointOptions = Readonly<{ path: string; nowMs?: (() => number) | undefined; onDiagnostic?: ((message: string, error?: unknown) => void) | undefined }>;

/** The latest checkpoint schema. Version one is migrated in place when possible. */
const SCHEMA_VERSION = 2;
const MODES: ReadonlySet<string> = new Set<TurnMode>(["unknown", "sequence", "transition"]);
const TABLES = "CREATE TABLE IF NOT EXISTS machine (node_id TEXT PRIMARY KEY, mode TEXT NOT NULL, high_water INTEGER, last_seen_ms INTEGER NOT NULL, generation INTEGER NOT NULL);"
  + "CREATE TABLE IF NOT EXISTS agent (node_id TEXT NOT NULL, agent_key TEXT NOT NULL, completion_seq INTEGER, state_change_seq INTEGER,"
  + " saw_working INTEGER NOT NULL, completion_generation INTEGER, completion_sequence INTEGER, PRIMARY KEY (node_id, agent_key));";

/** A failed ROLLBACK, or one after SQLite already rolled back, must not replace the error that caused it. */
function rollbackQuietly(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
  } catch { /* The original error is the one reported. */ }
}

function deleteMachine(db: DatabaseSync, nodeId: string): void {
  db.prepare("DELETE FROM agent WHERE node_id = ?").run(nodeId);
  db.prepare("DELETE FROM machine WHERE node_id = ?").run(nodeId);
}

const optionalSeq = (value: unknown): number | undefined | null =>
  value === null ? undefined : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * Stores the last completion identity for session-keyed agents and the counters used to recover finishes during a sidecar restart.
 *
 * Residuals: a Herdr restart while the sidecar is down whose counter already passes the stored high-water, with no lane
 * going backwards, cannot be told apart from new finishes and costs at most one extra notice per lane. Rolling back to a build
 * without this file and upgrading again within 24 hours can repeat one notice per lane that finished in between; the
 * rollback runbook deletes the file.
 *
 * Open and load errors turn the store off for the process. A failed write keeps it on and reports `failed`, so the
 * caller rewrites that machine in full on the next success. Each kind of error is logged once, and a write error is logged
 * again after a successful write; a closed store writes nothing.
 */
export class TurnCheckpointStore {
  readonly #path: string;
  readonly #onDiagnostic: ((message: string, error?: unknown) => void) | undefined;
  public readonly nowMs: () => number;
  #db: DatabaseSync | undefined;
  #off = false;
  #closed = false;
  readonly #logged = new Set<string>();
  /** Machines whose delete failed; the next successful write deletes them first, so a readmitted machine restores nothing stale. */
  readonly #pendingForgets = new Set<string>();

  public constructor(options: TurnCheckpointOptions) {
    this.#path = options.path;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.#onDiagnostic = options.onDiagnostic;
  }

  /** Logs `message` the first time `kind` is seen in this process. */
  public logOnce(kind: string, message: string, error?: unknown): void {
    if (this.#logged.has(kind)) return;
    this.#logged.add(kind);
    this.#onDiagnostic?.(message, error);
  }

  /** Every stored machine with its agent rows; an unreadable file turns the store off and loads nothing. */
  public load(): readonly StoredMachine[] {
    const db = this.#open();
    if (db === undefined) return [];
    try {
      const agents = new Map<string, CheckpointAgent[]>();
      for (const row of db.prepare("SELECT node_id, agent_key, completion_seq, state_change_seq, saw_working, completion_generation, completion_sequence FROM agent").all()) {
        const completionSeq = optionalSeq(row.completion_seq);
        const stateSeq = optionalSeq(row.state_change_seq);
        const generation = optionalSeq(row.completion_generation);
        const sequence = optionalSeq(row.completion_sequence);
        if (typeof row.node_id !== "string" || typeof row.agent_key !== "string" || completionSeq === null || stateSeq === null
          || generation === null || sequence === null || (generation === undefined) !== (sequence === undefined)
          || (row.saw_working !== 0 && row.saw_working !== 1)) {
          this.logOnce("invalid-agent", "Lane turn checkpoint contains an invalid agent row");
          continue;
        }
        const completionIdentity = generation === undefined || sequence === undefined ? undefined : { generation, sequence };
        const list = agents.get(row.node_id) ?? [];
        list.push({ key: row.agent_key, completionSeq, stateSeq, sawWorking: row.saw_working === 1, completionIdentity });
        agents.set(row.node_id, list);
      }
      return db.prepare("SELECT node_id, mode, high_water, last_seen_ms, generation FROM machine").all().flatMap((row): StoredMachine[] => {
        const highWater = optionalSeq(row.high_water);
        const generation = optionalSeq(row.generation);
        if (typeof row.node_id !== "string" || typeof row.mode !== "string" || !MODES.has(row.mode) || highWater === null
          || generation == null || typeof row.last_seen_ms !== "number" || !Number.isSafeInteger(row.last_seen_ms)) {
          this.logOnce("invalid-machine", "Lane turn checkpoint contains an invalid machine row");
          return [];
        }
        return [{ nodeId: row.node_id, mode: row.mode as TurnMode, highWater, generation, lastSeenMs: row.last_seen_ms, agents: agents.get(row.node_id) ?? [] }];
      });
    } catch (error: unknown) {
      this.#turnOff("be read", error);
      return [];
    }
  }

  /** Applies every write in one transaction, committed before this returns. */
  public write(writes: readonly MachineWrite[]): WriteOutcome {
    const db = this.#open();
    if (db === undefined) return "off";
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const upsertMachine = db.prepare("INSERT INTO machine (node_id, mode, high_water, last_seen_ms, generation) VALUES (?, ?, ?, ?, ?)"
          + " ON CONFLICT (node_id) DO UPDATE SET mode = excluded.mode, high_water = excluded.high_water, last_seen_ms = excluded.last_seen_ms, generation = excluded.generation");
        const upsertAgent = db.prepare("INSERT INTO agent (node_id, agent_key, completion_seq, state_change_seq, saw_working, completion_generation, completion_sequence)"
          + " VALUES (?, ?, ?, ?, ?, ?, ?)"
          + " ON CONFLICT (node_id, agent_key) DO UPDATE SET completion_seq = excluded.completion_seq,"
          + " state_change_seq = excluded.state_change_seq, saw_working = excluded.saw_working,"
          + " completion_generation = excluded.completion_generation, completion_sequence = excluded.completion_sequence");
        const deleteAgent = db.prepare("DELETE FROM agent WHERE node_id = ? AND agent_key = ?");
        for (const nodeId of this.#pendingForgets) deleteMachine(db, nodeId);
        for (const { nodeId, machine, upserts, deletes, replace } of writes) {
          if (machine !== undefined) upsertMachine.run(nodeId, machine.mode, machine.highWater ?? null, machine.lastSeenMs, machine.generation);
          if (replace) db.prepare("DELETE FROM agent WHERE node_id = ?").run(nodeId);
          for (const key of deletes) deleteAgent.run(nodeId, key);
          for (const agent of upserts) upsertAgent.run(nodeId, agent.key, agent.completionSeq ?? null, agent.stateSeq ?? null, agent.sawWorking ? 1 : 0,
            agent.completionIdentity?.generation ?? null, agent.completionIdentity?.sequence ?? null);
        }
        db.exec("COMMIT");
      } catch (error: unknown) {
        rollbackQuietly(db);
        throw error;
      }
      this.#pendingForgets.clear();
      this.#logged.delete("write");
      return "written";
    } catch (error: unknown) {
      this.#release();
      this.logOnce("write", `Lane turn checkpoint at ${this.#path} could not be written; finishes during a restart may be missed`, error);
      return "failed";
    }
  }

  /** Reserves a generation independently of agent writes, leaving recovery counters untouched. */
  public reserveGeneration(nodeId: string, generation: number): boolean {
    const db = this.#open();
    if (db === undefined) return false;
    try {
      return db.prepare("UPDATE machine SET generation = ? WHERE node_id = ? AND generation < ?").run(generation, nodeId, generation).changes === 1;
    } catch (error: unknown) {
      this.#release();
      this.logOnce("generation", `Lane turn checkpoint at ${this.#path} could not reserve a completion generation`, error);
      return false;
    }
  }

  /** Deletes a machine and its agent rows. */
  public forgetMachine(nodeId: string): WriteOutcome {
    const db = this.#open();
    if (db === undefined) return "off";
    try {
      db.exec("BEGIN IMMEDIATE");
      deleteMachine(db, nodeId);
      db.exec("COMMIT");
      this.#pendingForgets.delete(nodeId);
      this.#logged.delete("write");
      return "written";
    } catch (error: unknown) {
      rollbackQuietly(db);
      this.#release();
      this.#pendingForgets.add(nodeId);
      this.logOnce("write", `Lane turn checkpoint at ${this.#path} could not be written; finishes during a restart may be missed`, error);
      return "failed";
    }
  }

  public close(): void {
    this.#closed = true;
    this.#release();
  }

  #release(): void {
    this.#db?.close();
    this.#db = undefined;
  }

  #open(): DatabaseSync | undefined {
    if (this.#closed || this.#off) return undefined;
    if (this.#db !== undefined) return this.#db;
    let db: DatabaseSync | undefined;
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      closeSync(openSync(this.#path, "a", 0o600));
      db = new DatabaseSync(this.#path);
      db.exec("PRAGMA journal_mode = WAL;");
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== SCHEMA_VERSION && !(version === 1 && this.#migrate(db))) {
        if (version !== 0 && version !== 1) this.logOnce("version", `Lane turn checkpoint at ${this.#path} has version ${String(version)}; starting it again`);
        db.exec(`BEGIN IMMEDIATE; DROP TABLE IF EXISTS agent; DROP TABLE IF EXISTS machine; ${TABLES} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
      }
      this.#db = db;
      return db;
    } catch (error: unknown) {
      if (db !== undefined) {
        rollbackQuietly(db);
        db.close();
      }
      this.#turnOff("be opened", error);
      return undefined;
    }
  }

  #migrate(db: DatabaseSync): boolean {
    try {
      db.exec("BEGIN IMMEDIATE;"
        + " ALTER TABLE machine ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;"
        + " ALTER TABLE agent ADD COLUMN completion_generation INTEGER;"
        + " ALTER TABLE agent ADD COLUMN completion_sequence INTEGER;"
        + " UPDATE agent SET completion_generation = 0, completion_sequence = completion_seq WHERE completion_seq IS NOT NULL;"
        + ` PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
      return true;
    } catch (error: unknown) {
      rollbackQuietly(db);
      this.logOnce("migration", `Lane turn checkpoint at ${this.#path} could not be migrated; starting it again`, error);
      return false;
    }
  }

  #turnOff(failure: "be opened" | "be read", error: unknown): void {
    this.#off = true;
    this.#release();
    this.logOnce(failure, `Lane turn checkpoint at ${this.#path} could not ${failure}; lane turns are kept in memory only`, error);
  }
}
