import { gunzipSync, gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { ReviewCompany } from "@cairn/contract/review-panel";
import { storedFindingMarks, type CompaniesNow, type PanelRunRead, type PanelRunRecord, type PanelSetUpRecord } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "./judge-owner.ts";
import { activeReviewRoundClause } from "./query-review.ts";
import { resolveRepoSpellings, storedRepoCounts } from "./repo-key.ts";
import { readRepoLinks } from "./repository-links.ts";
import { companiesNowOf, countReview, gaveReview, sameReviewer, uncounted, type CountRound, type CountRun, type CountSetUp, type DeclinedHold,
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
/** What each run's computer said was set up, apart from the runs so that reading it touches no answer of another commit. */
const setUpTable = "review_panel_set_up";
const setUpDefinition = `CREATE TABLE ${setUpTable} (
  node_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  ran_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  set_up_json TEXT NOT NULL,
  PRIMARY KEY (node_id, run_id)
) STRICT, WITHOUT ROWID`;
const setUpExists = (database: DatabaseSync) => exactTableExists(database, setUpTable, setUpDefinition, "Panel set-up table is incompatible");
const pageSize = 20;

/** A run's own time: when its last seat started. The time the host received it can be much later. */
const ranAt = (seats: readonly { startedAt: string }[]) => new Date(Math.max(...seats.map((seat) => Date.parse(seat.startedAt)))).toISOString();

/** The names a repository's runs are stored under, as the writer resolves them; a rename leaves runs under the old one. */
function runRepositories(database: DatabaseSync, repo: string): string[] {
  const stored = database.prepare(`SELECT DISTINCT repository FROM main.${table}`).all() as { repository: string }[];
  const known = [...new Set([...stored.map((row) => row.repository), ...storedRepoCounts(database).keys()])];
  const resolution = resolveRepoSpellings(repo, known, readRepoLinks(database));
  return resolution.ok ? [...resolution.spellings] : [];
}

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
  if (run.setUp !== undefined && run.seats.length > 0) {
    insertSetUp(database, nodeId, run.runId, ranAt(run.seats), receivedAt, run.setUp);
  }
  return { ok: true, status: "recorded", runId: run.runId };
}

/** Why a round's runs and declined HOLDs don't match what is stored for its repository and commit. */
export function roundRunProblems(database: DatabaseSync, { repo, targetRef, runs = [], declinedHolds = [] }: ReviewRoundInput,
  commit: string): string[] {
  if (runs.length + declinedHolds.length === 0) return [];
  const exists = tableExists(database);
  const names = exists ? runRepositories(database, repo) : [];
  const unnamed = declinedHolds.filter((hold) => !runs.some((run) => run.machine === hold.machine && run.runId === hold.runId));
  const stored = ({ machine, runId }: { machine: string; runId: string }) => {
    const row = exists ? database.prepare(`SELECT repository, commit_id, body_json FROM main.${table} WHERE node_id = ? AND run_id = ?`)
      .get(machine, runId) as { repository: string; commit_id: string; body_json: string } | undefined : undefined;
    const matches = row && row.commit_id === commit && names.includes(row.repository);
    return matches ? JSON.parse(row.body_json) as Body : undefined;
  };
  return [
    ...runs.filter((run) => !stored(run)).map((run) => `no stored run ${run.runId} of ${run.machine} for ${targetRef}`),
    ...unnamed.map((hold) => `the decline for run ${hold.runId} of ${hold.machine} needs that run among this round's runs`),
    ...declinedHolds.filter((hold) => !stored(hold)?.seats.some((seat) => seat.verdict === "HOLD" && sameReviewer(seat.seatId, hold.reviewer)))
      .map((hold) => `run ${hold.runId} of ${hold.machine} has no HOLD of ${hold.reviewer} to decline`),
  ];
}

/** The rounds no later record replaced that judged runs of this commit. */
function roundsOf(database: DatabaseSync, commit: string): CountRound[] {
  const rows = database.prepare(`SELECT payload_json FROM review_round AS round WHERE instr(target_ref, ?) > 0
    AND ${activeReviewRoundClause("round")}`)
    .all(commit) as { payload_json: string }[];
  return rows.map(({ payload_json }) => {
    const { runs = [], declinedHolds = [], findings } = JSON.parse(payload_json) as
      { runs?: CountRound["runs"]; declinedHolds?: DeclinedHold[]; findings?: unknown };
    return { runs, declinedHolds, findings: findings === undefined ? null : storedFindingMarks.parse(findings) };
  });
}

/** Asked for now, unlike a count, so a company set up since a run shows beside that run too. */
function companiesNow(database: DatabaseSync): CompaniesNow {
  try {
    // A computer whose clock runs ahead still counts.
    return companiesNowOf(setUpReports(database, new Date().toISOString(), "9999"));
  } catch (error) {
    console.error("Reviewer companies could not be read:", error instanceof Error ? error.message : error);
    return { state: "not-read" };
  }
}

function insertSetUp(database: DatabaseSync, nodeId: string, runId: string, at: string, receivedAt: string, reviewers: unknown): void {
  if (!setUpExists(database)) {
    database.exec(setUpDefinition);
    database.exec(`CREATE INDEX ${setUpTable}_ran ON ${setUpTable} (ran_at)`);
  }
  changeOneReviewRow(database.prepare(`INSERT INTO main.${setUpTable} VALUES (?, ?, ?, ?, ?)`),
    nodeId, runId, at, receivedAt, JSON.stringify(reviewers));
}

export type PanelSetUpWriteResult = { readonly ok: true; readonly companies: CompaniesNow };

export function recordPanelSetUpWithin(database: DatabaseSync, nodeId: string, { runId, at, setUp }: PanelSetUpRecord,
  receivedAt: string): PanelSetUpWriteResult {
  const stored = setUpExists(database)
    && database.prepare(`SELECT 1 FROM main.${setUpTable} WHERE node_id = ? AND run_id = ?`).get(nodeId, runId) !== undefined;
  if (!stored) insertSetUp(database, nodeId, runId, new Date(at).toISOString(), receivedAt, setUp);
  return { ok: true, companies: companiesNow(database) };
}

/** The reports of the 30 days up to a run's time. */
function setUpReports(database: DatabaseSync, at: string, until = at): CountSetUp[] {
  if (!setUpExists(database)) return [];
  const from = new Date(Date.parse(at) - 30 * 86_400_000).toISOString();
  const rows = database.prepare(`SELECT node_id, ran_at, received_at, set_up_json FROM main.${setUpTable} WHERE ran_at BETWEEN ? AND ?`)
    .all(from, until) as { node_id: string; ran_at: string; received_at: string; set_up_json: string }[];
  return rows.map((row) => ({ machine: row.node_id, at: row.ran_at, receivedAt: row.received_at,
    reviewers: JSON.parse(row.set_up_json) as CountSetUp["reviewers"] }));
}

type Group = Readonly<{ targetBranch?: string | undefined; mergeBase?: string | undefined }>;
const commitRows = (database: DatabaseSync, repository: string, commit: string): Row[] => tableExists(database)
  ? database.prepare(`SELECT node_id, run_id, received_at, body_json FROM main.${table}
      WHERE repository IN (SELECT value FROM json_each(?)) AND commit_id = ? ORDER BY received_at, node_id, run_id`)
    .all(JSON.stringify(runRepositories(database, repository)), commit) as Row[] : [];

/**
 * The result of one commit: its runs against one target branch and merge base, the newest run's unless the caller names them.
 * `at` is the newest run's time, and `unjudged` says that a review of the commit is in no recorded round.
 */
function countCommit(database: DatabaseSync, rows: readonly Row[], commit: string, asked: Group, required: readonly ReviewCompany[]) {
  const runs = rows.map((row) => {
    const body = JSON.parse(row.body_json) as Body;
    return { ...body, machine: row.node_id, receivedAt: row.received_at, at: ranAt(body.seats) };
  });
  const ordered = [...runs].sort((left, right) => left.at.localeCompare(right.at) || left.receivedAt.localeCompare(right.receivedAt));
  const rounds = roundsOf(database, commit);
  const newest = ordered.filter((run) => (asked.targetBranch === undefined || run.targetBranch === asked.targetBranch)
    && (asked.mergeBase === undefined || run.mergeBase === asked.mergeBase)).at(-1);
  if (!newest) return { count: uncounted("not-recorded", "no stored run"), at: undefined, unjudged: false, rounds };
  // What is set up is asked for the commit's newest run, whichever branch is read.
  const { at } = ordered.at(-1)!;
  const group = (run: CountRun) => run.targetBranch === newest.targetBranch && run.mergeBase === newest.mergeBase;
  const named = new Set(rounds.flatMap((round) => round.runs.map((run) => JSON.stringify([run.machine, run.runId]))));
  return { at, rounds, unjudged: runs.some((run) => gaveReview(run) && !named.has(JSON.stringify([run.machine, run.runId]))),
    count: countReview({ runs: runs.filter(group), others: runs.filter((run) => !group(run)), rounds,
      setUp: setUpReports(database, at), required, at }) };
}

/** The count of one head commit, for the board's read. */
export function countHead(database: DatabaseSync, { repository, head, ...group }: Group & Readonly<{ repository: string; head: string }>,
  required: readonly ReviewCompany[]) {
  const rows = commitRows(database, repository, head);
  return { ...countCommit(database, rows, head, group, required), stored: rows.length > 0 };
}

/** A page of the runs of one commit without their texts and the count of the commit, or one run with its texts and brief. */
export function queryPanelRuns(database: DatabaseSync, asked: PanelRunRead, required: readonly ReviewCompany[] = []) {
  const exists = tableExists(database);
  if ("runId" in asked) {
    const row = exists ? database.prepare(`SELECT * FROM main.${table} WHERE node_id = ? AND run_id = ?`)
      .get(asked.machine, asked.runId) as Row | undefined : undefined;
    if (row === undefined) return { run: null, companies: companiesNow(database) };
    const { brief, ...body } = JSON.parse(row.body_json) as Body;
    return { companies: companiesNow(database), run: { machine: row.node_id, receivedAt: row.received_at, ...body,
      brief: { ...brief, text: gunzipSync(row.brief_gzip).toString("utf8") } } };
  }
  const page = asked.page ?? 1;
  const rows = commitRows(database, asked.repository, asked.commit);
  let count: ReviewCount;
  try {
    ({ count } = countCommit(database, rows, asked.commit, asked, required));
  } catch (error) {
    // A count that could not be made is never read as passed.
    count = uncounted("not-read", error instanceof Error ? error.message : String(error));
  }
  return { page, more: rows.length > page * pageSize, count, companies: companiesNow(database), runs: rows.slice((page - 1) * pageSize, page * pageSize).map((row) => {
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
