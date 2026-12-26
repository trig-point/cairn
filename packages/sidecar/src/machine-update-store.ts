import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { runEnded, type CommandRun } from "./ask-run-store.ts";

/** One click on a machine's update. `reportedBuild` is what the machine's newest hello since that click named. */
export type UpdateRun = CommandRun & Readonly<{ wantedBuild: string; reportedBuild?: string | undefined }>;

// The reported build has a column of its own: a hello can come while the runner holds a copy of the record.
export const UPDATE_RUNS_SCHEMA = "CREATE TABLE IF NOT EXISTS update_runs (node_id TEXT NOT NULL, run_id TEXT NOT NULL,"
  + " terminal_id TEXT NOT NULL UNIQUE, record TEXT NOT NULL, reported_build TEXT, PRIMARY KEY (node_id, run_id));";
/** In the output file, because an installer's output can hold secrets. */
export const UPDATE_OUTPUTS_SCHEMA = "CREATE TABLE IF NOT EXISTS update_outputs"
  + " (node_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, output TEXT NOT NULL);";

const SELECT = "SELECT record, reported_build AS reported FROM update_runs";
type Row = Record<string, SQLOutputValue>;

const parse = (row: Row | undefined): UpdateRun | undefined => row === undefined ? undefined
  : { ...JSON.parse(String(row.record)) as UpdateRun, ...(row.reported === null ? {} : { reportedBuild: String(row.reported) }) };
const parseAll = (rows: Row[]): UpdateRun[] => rows.flatMap(row => parse(row) ?? []);

export const findUpdate = (db: DatabaseSync, nodeId: string, runId: string): UpdateRun | undefined =>
  parse(db.prepare(`${SELECT} WHERE node_id = ? AND run_id = ?`).get(nodeId, runId));

export const terminalUpdate = (db: DatabaseSync, terminalId: string): UpdateRun | undefined =>
  parse(db.prepare(`${SELECT} WHERE terminal_id = ?`).get(terminalId));

export const latestUpdate = (db: DatabaseSync, nodeId: string): UpdateRun | undefined =>
  parse(db.prepare(`${SELECT} WHERE node_id = ? ORDER BY rowid DESC LIMIT 1`).get(nodeId));

/** The latest run of each machine. */
export const latestUpdates = (db: DatabaseSync): UpdateRun[] =>
  parseAll(db.prepare(`${SELECT} WHERE rowid IN (SELECT max(rowid) FROM update_runs GROUP BY node_id) ORDER BY node_id`).all());

export const unfinishedUpdates = (db: DatabaseSync): UpdateRun[] =>
  parseAll(db.prepare(`${SELECT} ORDER BY rowid`).all()).filter(run => !runEnded(run) || run.close === "due");

/** Replaces the machine's earlier runs, except one whose terminal is still to be closed. */
export function insertUpdate(db: DatabaseSync, run: UpdateRun): void {
  db.prepare("DELETE FROM update_runs WHERE node_id = ? AND json_extract(record, '$.close') = 'done'").run(run.nodeId);
  db.prepare("INSERT INTO update_runs VALUES (?, ?, ?, ?, NULL)").run(run.nodeId, run.runId, run.terminalId, JSON.stringify(run));
}

/** Never an insert: the runner may still hold a run that went with its machine. */
export function saveUpdate(db: DatabaseSync, run: UpdateRun): void {
  db.prepare("UPDATE update_runs SET record = ? WHERE node_id = ? AND run_id = ?")
    .run(JSON.stringify({ ...run, reportedBuild: undefined }), run.nodeId, run.runId);
}

export function saveReportedBuild(db: DatabaseSync, { nodeId, runId }: UpdateRun, build: string): void {
  db.prepare("UPDATE update_runs SET reported_build = ? WHERE node_id = ? AND run_id = ?").run(build, nodeId, runId);
}

export function removeUpdates(db: DatabaseSync, nodeId: string): void {
  db.prepare("DELETE FROM update_runs WHERE node_id = ?").run(nodeId);
}

export function saveUpdateOutput(outputs: DatabaseSync, { nodeId, runId }: UpdateRun, output: string): void {
  outputs.prepare("INSERT OR REPLACE INTO update_outputs VALUES (?, ?, ?)").run(nodeId, runId, output);
}

/** Only the output of that run: a crash can leave an earlier one's. */
export function readUpdateOutput(outputs: DatabaseSync, { nodeId, runId }: UpdateRun): string | undefined {
  const row = outputs.prepare("SELECT output FROM update_outputs WHERE node_id = ? AND run_id = ?").get(nodeId, runId);
  return row === undefined ? undefined : String(row.output);
}

export function removeUpdateOutput(outputs: DatabaseSync, nodeId: string): void {
  outputs.prepare("DELETE FROM update_outputs WHERE node_id = ?").run(nodeId);
}

export const updateOutputNodes = (outputs: DatabaseSync): string[] =>
  outputs.prepare("SELECT node_id AS nodeId FROM update_outputs").all().map(row => String(row.nodeId));
