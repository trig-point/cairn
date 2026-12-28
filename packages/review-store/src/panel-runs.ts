import { gunzipSync, gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { ReviewCompany } from "@cairn/contract/review-panel";
import { storedFindingMarks, type PanelRunRead, type PanelRunRecord } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "./judge-owner.ts";
import { countReview, sameReviewer, uncounted, type CountRound, type CountRun, type CountSetUp, type DeclinedHold,
  type ReviewCount } from "./review-count.ts";
import type { ReviewRoundInput } from "./round/index.ts";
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

/** Why a round's runs and declined HOLDs don't match what is stored for its repository and commit. */
export function roundRunProblems(database: DatabaseSync, { repo, targetRef, runs = [], declinedHolds = [] }: ReviewRoundInput,
  commit: string): string[] {
  if (runs.length + declinedHolds.length === 0) return [];
  const exists = tableExists(database);
  const name = repo.toLowerCase();
  const stored = ({ machine, runId }: { machine: string; runId: string }) => {
    const row = exists ? database.prepare(`SELECT repository, commit_id, body_json FROM main.${table} WHERE node_id = ? AND run_id = ?`)
      .get(machine, runId) as { repository: string; commit_id: string; body_json: string } | undefined : undefined;
    const matches = row && row.commit_id === commit && (row.repository === name || row.repository.endsWith(`/${name}`));
    return matches ? JSON.parse(row.body_json) as Body : undefined;
  };
  return [
    ...runs.filter((run) => !stored(run)).map((run) => `no stored run ${run.runId} of ${run.machine} for ${targetRef}`),
    ...declinedHolds.filter((hold) => !stored(hold)?.seats.some((seat) => seat.verdict === "HOLD" && sameReviewer(seat.seatId, hold.reviewer)))
      .map((hold) => `run ${hold.runId} of ${hold.machine} has no HOLD of ${hold.reviewer} to decline`),
  ];
}

/** The rounds no later record replaced that judged runs of this commit. */
function roundsOf(database: DatabaseSync, commit: string): CountRound[] {
  const rows = database.prepare(`SELECT payload_json FROM review_round AS round WHERE instr(target_ref, ?) > 0
    AND NOT EXISTS (SELECT 1 FROM review_round AS later WHERE later.supersedes_round_key = round.round_key)`)
    .all(commit) as { payload_json: string }[];
  return rows.map(({ payload_json }) => {
    const { runs = [], declinedHolds = [], findings } = JSON.parse(payload_json) as
      { runs?: CountRound["runs"]; declinedHolds?: DeclinedHold[]; findings?: unknown };
    return { runs, declinedHolds, findings: findings === undefined ? null : storedFindingMarks.parse(findings) };
  });
}

function setUpReports(database: DatabaseSync): CountSetUp[] {
  const rows = database.prepare(`SELECT node_id, received_at, body_json -> '$.setUp' AS set_up FROM main.${table}
    WHERE set_up IS NOT NULL`).all() as { node_id: string; received_at: string; set_up: string }[];
  return rows.map((row) => ({ machine: row.node_id, at: row.received_at, reviewers: JSON.parse(row.set_up) as CountSetUp["reviewers"] }));
}

/** The result of one commit: its runs against one target branch and merge base, the newest run's unless a branch is named. */
function countCommit(database: DatabaseSync, rows: readonly Row[], commit: string, targetBranch: string | undefined,
  required: readonly ReviewCompany[]): ReviewCount {
  const runs: CountRun[] = rows.map((row) => ({ ...JSON.parse(row.body_json) as Body, machine: row.node_id, receivedAt: row.received_at }));
  const newest = runs.filter((run) => targetBranch === undefined || run.targetBranch === targetBranch).at(-1);
  if (!newest) return uncounted("not-recorded", "no stored run");
  return countReview({
    runs: runs.filter((run) => run.targetBranch === newest.targetBranch && run.mergeBase === newest.mergeBase),
    rounds: roundsOf(database, commit), setUp: setUpReports(database), required, at: newest.receivedAt,
  });
}

/** A page of the runs of one commit without their texts and the count of the commit, or one run with its texts and brief. */
export function queryPanelRuns(database: DatabaseSync, asked: PanelRunRead, required: readonly ReviewCompany[] = []) {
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
  let count: ReviewCount;
  try {
    const all = exists ? database.prepare(`SELECT * FROM main.${table} WHERE repository = ? AND commit_id = ?
      ORDER BY received_at, node_id, run_id`).all(asked.repository, asked.commit) as Row[] : [];
    count = countCommit(database, all, asked.commit, asked.targetBranch, required);
  } catch (error) {
    // A count that could not be made is never read as passed.
    count = uncounted("not-read", error instanceof Error ? error.message : String(error));
  }
  return { page, more: rows.length > pageSize, count, runs: rows.slice(0, pageSize).map((row) => {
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
