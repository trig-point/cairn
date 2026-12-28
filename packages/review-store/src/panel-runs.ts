import { gunzipSync, gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { PanelRunRead, PanelRunRecord } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "./judge-owner.ts";
import { changeOneReviewRow } from "./write-round.ts";

const table = "review_panel_run";
const definition = `CREATE TABLE ${table} (
  node_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  body_json TEXT NOT NULL,
  brief_gzip BLOB NOT NULL,
  PRIMARY KEY (node_id, run_id)
) STRICT, WITHOUT ROWID`;
const tableExists = (database: DatabaseSync) => exactTableExists(database, table, definition, "Panel run table is incompatible");
const pageSize = 20;

type Row = { node_id: string; run_id: string; received_at: string; body_json: string; brief_gzip: Uint8Array };
type Body = Omit<PanelRunRecord, "brief"> & { brief: Omit<PanelRunRecord["brief"], "text"> };
export type PanelRunWriteResult = { readonly ok: true; readonly status: "recorded" | "already_recorded"; readonly runId: string }
  | { readonly ok: false; readonly code: "RUN_CONFLICT"; readonly problems: string[] };

/** The first write adds the table. A stored run is never replaced: the same content again is only confirmed. */
export function recordPanelRunWithin(database: DatabaseSync, nodeId: string, { brief, ...run }: PanelRunRecord,
  receivedAt: string): PanelRunWriteResult {
  if (!tableExists(database)) {
    database.exec(definition);
    database.exec(`CREATE INDEX ${table}_commit ON ${table} (repository, commit_id)`);
  }
  const body = JSON.stringify({ ...run, brief: { bytes: brief.bytes, sha256: brief.sha256 } });
  const stored = database.prepare(`SELECT body_json, brief_gzip FROM main.${table} WHERE node_id = ? AND run_id = ?`)
    .get(nodeId, run.runId) as Pick<Row, "body_json" | "brief_gzip"> | undefined;
  if (stored !== undefined) {
    return stored.body_json === body && gunzipSync(stored.brief_gzip).toString("utf8") === brief.text
      ? { ok: true, status: "already_recorded", runId: run.runId }
      : { ok: false, code: "RUN_CONFLICT", problems: [`run ${run.runId} is already recorded with different content`] };
  }
  changeOneReviewRow(database.prepare(`INSERT INTO main.${table} VALUES (?, ?, ?, ?, ?, ?, ?)`),
    nodeId, run.runId, run.repository, run.commit, receivedAt, body, gzipSync(brief.text));
  return { ok: true, status: "recorded", runId: run.runId };
}

/** A page of the runs of one commit without their texts, or one run with its texts and brief. */
export function queryPanelRuns(database: DatabaseSync, asked: PanelRunRead) {
  const exists = tableExists(database);
  if ("runId" in asked) {
    const row = exists ? database.prepare(`SELECT * FROM main.${table} WHERE node_id = ? AND run_id = ?`)
      .get(asked.machine, asked.runId) as Row | undefined : undefined;
    if (row === undefined) return { run: null };
    const { brief, ...body } = JSON.parse(row.body_json) as Body;
    return { run: { machine: row.node_id, receivedAt: row.received_at, ...body,
      brief: { ...brief, text: gunzipSync(row.brief_gzip).toString("utf8") } } };
  }
  const page = asked.page ?? 1;
  const rows = exists ? database.prepare(`SELECT * FROM main.${table} WHERE repository = ? AND commit_id = ?
    ORDER BY received_at, node_id, run_id LIMIT ? OFFSET ?`)
    .all(asked.repository, asked.commit, pageSize + 1, (page - 1) * pageSize) as Row[] : [];
  return { page, more: rows.length > pageSize, runs: rows.slice(0, pageSize).map((row) => {
    const { seats, brief, changedFiles, filesNotInPatch, ...body } = JSON.parse(row.body_json) as Body;
    return { machine: row.node_id, receivedAt: row.received_at, ...body, brief, changedFiles: changedFiles.length, filesNotInPatch,
      seats: seats.map(seat => ({ ...seat, text: undefined })) };
  }) };
}

/** Which commits have a stored run, for counting the recorded rounds that have none. */
export function storedRunCommits(database: DatabaseSync): { repository: string; commit: string }[] {
  if (!tableExists(database)) return [];
  return database.prepare(`SELECT DISTINCT repository, commit_id AS "commit" FROM main.${table}`).all() as { repository: string; commit: string }[];
}

/** Stored runs received in the window that started without knowing who works on the pull request, and those that say nothing. */
export function unknownWorkerRuns(database: DatabaseSync, from: number, to: number) {
  const reasons = new Map<string, number>();
  let noAnswer = 0;
  const rows = tableExists(database) ? database.prepare(`SELECT body_json FROM main.${table} WHERE received_at >= ? AND received_at < ? GROUP BY run_id`)
    .all(new Date(from).toISOString(), new Date(to).toISOString()) as Pick<Row, "body_json">[] : [];
  for (const { body_json } of rows) {
    const answer = (JSON.parse(body_json) as Body).pullRequestAgent;
    if (answer === undefined) noAnswer += 1;
    else if (answer.state === "not-known" || answer.state === "not-open") {
      const reason = answer.reason ?? "no reason given";
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  return { reasons: [...reasons].map(([reason, runs]) => ({ reason, runs })).sort((left, right) => right.runs - left.runs), noAnswer };
}
