/** The lasting record of each press, in the workflow changes' own database. No secret goes in it. */
import type { DatabaseSync } from "node:sqlite";
import type { WorkflowSendResult } from "./workflow-change-send.ts";

export type PressRecord = Readonly<{
  id: string; kind: "send" | "hand-back";
  changeId: string; version: number; digest: string;
  repository: string; branch: string; ticket?: string | undefined; reason?: string | undefined; handedInBy?: string | undefined;
  /** The operator at GitHub, read at begin; only this account's approval counts. */
  accountId: number; login: string;
  /** The app the approval was asked of; its client ID is public. */
  clientId: string;
  /** The press whose access a hand-back run is for. */
  targetId?: string | undefined;
  by: string; startedAt: string; endedAt?: string | undefined;
  /** "begun" waits for the operator at GitHub; no right has been asked for. */
  state: "begun" | "running" | "done";
  result?: WorkflowSendResult | undefined;
  clearedBy?: string | undefined; clearedAt?: string | undefined;
  /** Whether the operator's ask about the result is saved. */
  noticed: boolean;
}>;

export const PRESS_SCHEMA = "CREATE TABLE IF NOT EXISTS presses (id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;";

export function savePress(db: DatabaseSync, press: PressRecord): void {
  db.prepare("INSERT INTO presses VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record").run(press.id, JSON.stringify(press));
}

/** Oldest first. */
export const readPresses = (db: DatabaseSync): PressRecord[] =>
  db.prepare("SELECT record FROM presses ORDER BY rowid").all().map(row => JSON.parse(String(row.record)) as PressRecord);

export const isSending = (db: DatabaseSync, changeId: string): boolean => db.prepare(
  "SELECT 1 FROM presses WHERE json_extract(record, '$.state') = 'running' AND json_extract(record, '$.changeId') = ?").get(changeId) !== undefined;

/** A right may still be at GitHub. A hand-back's own right is its target's, unless another account gave it. */
export const isUnproven = ({ kind, state, result, clearedAt }: PressRecord): boolean =>
  state === "done" && result?.handedBack === false && clearedAt === undefined && (kind === "send" || result.otherAccount === true);
