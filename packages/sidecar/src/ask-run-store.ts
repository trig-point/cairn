import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { OperatorAsk } from "@cairn/contract";

type RunView = NonNullable<OperatorAsk["run"]>;

/** One click. The row holds no command and no output: it lies in the ask database, which is backed up. */
export type CommandRun = Readonly<{
  runId: string;
  /** The terminal record's ID, made here before the open. */
  terminalId: string;
  nodeId: string; state: RunView["state"];
  /** `due` is the run's permission to close its terminal. */
  close: "later" | "due" | "done";
  nonce?: string | undefined; exitCode?: number | undefined; note?: string | undefined;
}>;
export type AskRun = CommandRun & Readonly<{ askId: string }>;

export const ASK_RUNS_SCHEMA = "CREATE TABLE IF NOT EXISTS ask_runs (ask_id TEXT NOT NULL, run_id TEXT NOT NULL,"
  + " terminal_id TEXT NOT NULL UNIQUE, record TEXT NOT NULL, PRIMARY KEY (ask_id, run_id));";

export const runEnded = ({ state }: CommandRun): boolean => state === "exited" || state === "ended" || state === "not-started";

const parse = (record: SQLOutputValue | undefined): AskRun | undefined =>
  record === undefined ? undefined : JSON.parse(String(record)) as AskRun;

export const findRun = (db: DatabaseSync, askId: string, runId: string): AskRun | undefined =>
  parse(db.prepare("SELECT record FROM ask_runs WHERE ask_id = ? AND run_id = ?").get(askId, runId)?.record);

export const terminalRun = (db: DatabaseSync, terminalId: string): AskRun | undefined =>
  parse(db.prepare("SELECT record FROM ask_runs WHERE terminal_id = ?").get(terminalId)?.record);

export const latestRun = (db: DatabaseSync, askId: string): AskRun | undefined =>
  parse(db.prepare("SELECT record FROM ask_runs WHERE ask_id = ? ORDER BY rowid DESC LIMIT 1").get(askId)?.record);

/** Runs that still have a command to watch or a terminal to close. */
export const unfinishedRuns = (db: DatabaseSync): AskRun[] =>
  db.prepare("SELECT record FROM ask_runs ORDER BY rowid").all()
    .flatMap(row => parse(row.record) ?? []).filter(run => !runEnded(run) || run.close === "due");

export function saveRun(db: DatabaseSync, run: AskRun): void {
  db.prepare("INSERT INTO ask_runs VALUES (?, ?, ?, ?) ON CONFLICT(ask_id, run_id) DO UPDATE SET record = excluded.record")
    .run(run.askId, run.runId, run.terminalId, JSON.stringify(run));
}

export const runView = ({ runId, state, exitCode, note, terminalId }: CommandRun): RunView =>
  ({ id: runId, state, terminalId, ...(exitCode === undefined ? {} : { exitCode }), ...(note === undefined ? {} : { note }) });
