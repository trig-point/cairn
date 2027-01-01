import { gunzipSync, gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import type { ReviewCompany } from "@cairn/contract/review-panel";
import { runDecisionsInput, storedFindingMarks, type CompaniesNow, type PanelRunRead, type PanelRunRecord, type PanelSetUpRecord } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "./judge-owner.ts";
import { activeReviewRoundClause } from "./query-review.ts";
import { repoLinkOf, resolveRepoSpellings, storedRepoCounts } from "./repo-key.ts";
import { readRepoLinks } from "./repository-links.ts";
import { companiesNowOf, countReview, gaveReview, sameReviewer, uncounted, unrecordedRunsOf, type CountRound, type CountRun, type CountSetUp, type ReviewAnswer,
  type ReviewCount } from "./review-count.ts";
import type { ReviewRoundInput } from "./round/index.ts";
import { sentName, type StampedHold } from "./round/payload.ts";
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

export function reviewedRepositories(database: DatabaseSync): string[] {
  if (!tableExists(database)) return [];
  const names = database.prepare(`SELECT DISTINCT repository FROM main.${table}`).all().map(({ repository }) => String(repository));
  const links = readRepoLinks(database);
  return [...new Set(names.map((name) => (repoLinkOf(name, names, links)?.present ?? name).toLowerCase()).filter((name) => name.includes("/")))];
}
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
export function runRepositories(database: DatabaseSync, repo: string): string[] {
  const stored = tableExists(database)
    ? database.prepare(`SELECT DISTINCT repository FROM main.${table}
        UNION SELECT DISTINCT json_extract(body_json, '$.pullRequest.repository') FROM main.${table}
          WHERE json_valid(body_json) AND typeof(json_extract(body_json, '$.pullRequest.repository')) = 'text'`)
      .all() as { repository: string }[] : [];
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
  // The sender's version stands; a run sent without one stays unversioned rather than taking this host's.
  const body = JSON.stringify({ ...run, brief: { bytes: brief.bytes, sha256: brief.sha256 } });
  const stored = database.prepare(`SELECT body_json, brief_gzip FROM main.${table} WHERE node_id = ? AND run_id = ?`)
    .get(nodeId, run.runId) as Pick<Row, "body_json" | "brief_gzip"> | undefined;
  if (stored !== undefined) {
    // A run stored before the version stamp matches the same run sent again; two different stamps conflict.
    const storedVersion = (JSON.parse(stored.body_json) as Record<string, unknown>).reviewServiceVersion;
    const incomingVersion = (JSON.parse(body) as Record<string, unknown>).reviewServiceVersion;
    const versionsAgree = storedVersion === undefined || incomingVersion === undefined || storedVersion === incomingVersion;
    const withoutVersion = (json: string) => {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      delete parsed.reviewServiceVersion;
      return JSON.stringify(parsed);
    };
    return versionsAgree && withoutVersion(stored.body_json) === withoutVersion(body) && gunzipSync(stored.brief_gzip).toString("utf8") === brief.text
      ? { ok: true, status: "already_recorded", runId: run.runId }
      : { ok: false, code: "RUN_CONFLICT", problems: [`run ${run.runId} is already recorded with different content`] };
  }
  changeOneReviewRow(database.prepare(`INSERT INTO main.${table} VALUES (?, ?, ?, ?, ?, ?, ?)`),
    nodeId, run.runId, run.repository, run.commit, receivedAt, body, gzipSync(brief.text));
  if (run.setUp !== undefined && run.seats.length > 0) {
    insertSetUp(database, nodeId, run.runId, run.setUpAt === undefined ? ranAt(run.seats) : new Date(run.setUpAt).toISOString(), receivedAt, run.setUp, run.enabledOnly);
  }
  return { ok: true, status: "recorded", runId: run.runId };
}

/** Why a round's runs and declined HOLDs don't match what is stored for its repository and commit. */
export function roundRunProblems(database: DatabaseSync, { repo, targetRef, runs = [], declinedHolds = [] }: ReviewRoundInput,
  commit: string): string[] {
  if (runs.length + declinedHolds.length === 0) return [];
  const exists = tableExists(database);
  const names = runRepositories(database, repo);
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

export type StoredRun = Body & { readonly machine: string };
export function readStoredRun(database: DatabaseSync, machine: string, runId: string): StoredRun | undefined {
  const row = tableExists(database) ? database.prepare(`SELECT body_json FROM main.${table} WHERE node_id = ? AND run_id = ?`)
    .get(machine, runId) as { body_json: string } | undefined : undefined;
  return row && { ...JSON.parse(row.body_json) as Body, machine };
}

export type StoredRunSlice = Readonly<{
  machine: string;
  runId: string;
  commit: string;
  changedFiles: readonly string[];
  filesNotInPatch: readonly string[];
  targetBranch: string;
  mergeBase: string;
  seats?: readonly ReviewAnswer[];
}>;

export function readStoredRunSlices(database: DatabaseSync, keys: readonly Readonly<{ machine: string; runId: string }>[]): Map<string, StoredRunSlice> {
  const found = new Map<string, StoredRunSlice>();
  if (keys.length === 0 || !tableExists(database)) return found;
  const lookup = database.prepare(`SELECT commit_id,
      CASE WHEN json_valid(body_json) AND json_type(body_json, '$.changedFiles') = 'array' THEN json_extract(body_json, '$.changedFiles') ELSE NULL END AS changed_files_json,
      CASE WHEN json_valid(body_json) AND json_type(body_json, '$.filesNotInPatch') = 'array' THEN json_extract(body_json, '$.filesNotInPatch') ELSE NULL END AS files_not_in_patch_json,
      CASE WHEN json_valid(body_json) AND json_type(body_json, '$.targetBranch') = 'text' THEN json_extract(body_json, '$.targetBranch') ELSE NULL END AS target_branch,
      CASE WHEN json_valid(body_json) AND json_type(body_json, '$.mergeBase') = 'text' THEN json_extract(body_json, '$.mergeBase') ELSE NULL END AS merge_base,
      CASE WHEN json_valid(body_json) AND json_type(body_json, '$.seats') = 'array' THEN json_extract(body_json, '$.seats') ELSE NULL END AS seats_json
    FROM main.${table} WHERE node_id = ? AND run_id = ?`);
  for (const { machine, runId } of keys) {
    const mapKey = JSON.stringify([machine, runId]);
    if (found.has(mapKey)) continue;
    const row = lookup.get(machine, runId) as { commit_id: string; changed_files_json: string | null; files_not_in_patch_json: string | null; target_branch: string | null; merge_base: string | null; seats_json: string | null } | undefined;
    if (row === undefined || row.seats_json === null || row.changed_files_json === null || row.files_not_in_patch_json === null || row.target_branch === null || row.merge_base === null) continue;
    const seats = JSON.parse(row.seats_json) as (ReviewAnswer | null)[];
    if (!gaveReview({ seats: seats.filter((seat): seat is ReviewAnswer => seat !== null && typeof seat.status === "string") })) continue;
    found.set(mapKey, {
      machine, runId, commit: row.commit_id, targetBranch: row.target_branch, mergeBase: row.merge_base,
      changedFiles: JSON.parse(row.changed_files_json) as readonly string[],
      filesNotInPatch: JSON.parse(row.files_not_in_patch_json) as readonly string[],
    });
  }
  return found;
}

type RoundRow = { round_key: string; recorded_at: string; payload_json: string };
/** The rounds of this commit no later record replaced, under every name the repository has had. */
const activeRounds = (database: DatabaseSync, repository: string, commit: string) =>
  database.prepare(`SELECT round_key, recorded_at, payload_json FROM review_round AS round WHERE instr(target_ref, ?) > 0
    AND repo IN (SELECT value FROM json_each(?)) AND ${activeReviewRoundClause("round")}`)
    .all(commit, JSON.stringify(runRepositories(database, repository))) as RoundRow[];

/** Target branches of stored runs for these commits, keyed by [machine, runId] and by commit. */
export function runTargetBranches(database: DatabaseSync, repository: string, commits: readonly string[]) {
  const byRun = new Map<string, string>();
  const byCommit = new Map<string, Set<string>>();
  if (!tableExists(database) || commits.length === 0) return { byRun, byCommit };
  const rows = database.prepare(`SELECT node_id, run_id, commit_id, json_extract(body_json, '$.targetBranch') AS target_branch
      FROM main.${table} WHERE repository IN (SELECT value FROM json_each(?)) AND commit_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(runRepositories(database, repository)), JSON.stringify(commits)) as
    { node_id: string; run_id: string; commit_id: string; target_branch: string | null }[];
  for (const row of rows) {
    if (typeof row.target_branch !== "string") continue;
    byRun.set(JSON.stringify([row.node_id, row.run_id]), row.target_branch);
    const branches = byCommit.get(row.commit_id) ?? new Set<string>();
    branches.add(row.target_branch);
    byCommit.set(row.commit_id, branches);
  }
  return { byRun, byCommit };
}

/** Pull request numbers stored directly on runs of this commit for the repository (or its renamed names). */
export function commitRunPullRequests(database: DatabaseSync, repository: string, commit: string): number[] {
  const spellings = new Set(runRepositories(database, repository));
  const numbers = new Set<number>();
  for (const row of commitRows(database, { repository, commit })) {
    const body = JSON.parse(row.body_json) as Body;
    if (body.pullRequest !== undefined && spellings.has(body.pullRequest.repository)) numbers.add(body.pullRequest.number);
  }
  return [...numbers];
}

/** Stored run keys ("[machine,runId]") whose stored pullRequest matches (repository, pr) across renames. */
export function pullRequestRunKeys(database: DatabaseSync, repository: string, numbers: readonly number[]): ReadonlySet<string> {
  if (!tableExists(database)) return new Set();
  const spellings = new Set(runRepositories(database, repository));
  if (spellings.size === 0) return new Set();
  const rows = database.prepare(`SELECT node_id, run_id, json_extract(body_json, '$.pullRequest.repository') AS pr_repo
    FROM main.${table} WHERE json_valid(body_json) AND json_extract(body_json, '$.pullRequest.number') IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(numbers)) as { node_id: string; run_id: string; pr_repo: string | null }[];
  return new Set(rows.filter((row) => typeof row.pr_repo === "string" && spellings.has(row.pr_repo))
    .map((row) => JSON.stringify([row.node_id, row.run_id])));
}

/** Pull request numbers stored on runs of this commit for the repository, keyed by "[machine,runId]". */
export function commitRunPullRequestsByKey(database: DatabaseSync, repository: string, commit: string): ReadonlyMap<string, number> {
  const spellings = new Set(runRepositories(database, repository));
  const byRun = new Map<string, number>();
  for (const row of commitRows(database, { repository, commit })) {
    const body = JSON.parse(row.body_json) as Body;
    if (body.pullRequest !== undefined && spellings.has(body.pullRequest.repository)) {
      byRun.set(JSON.stringify([row.node_id, row.run_id]), body.pullRequest.number);
    }
  }
  return byRun;
}

type RecordedRound = Readonly<{ key: string; at: string; payloadJson: string;
  payload: ReviewRoundInput & { readonly declinedHolds?: readonly StampedHold[] } }>;
/** The one active round of a run, or why its decisions can't be told apart from another round's or run's. */
export function readRunRound(database: DatabaseSync, { machine, runId, repository, commit }: StoredRun):
  { readonly round: RecordedRound | undefined; readonly problem?: undefined } | { readonly round?: undefined; readonly problem: string } {
  const rounds = activeRounds(database, repository, commit)
    .map((row): RecordedRound => ({ key: row.round_key, at: row.recorded_at, payloadJson: row.payload_json, payload: JSON.parse(row.payload_json) as RecordedRound["payload"] }))
    .filter(({ payload }) => payload.runs?.some((run) => run.machine === machine && run.runId === runId));
  const [round] = rounds;
  if (rounds.length > 1) return { problem: `more than one recorded round names run ${runId} of ${machine}: ${rounds.map(({ key }) => key).join(", ")}` };
  if (round && round.payload.runs!.length > 1) return { problem: `round ${round.key} names other runs beside ${runId} of ${machine}` };
  return { round };
}

/** What is recorded about a run, in the shape a correction is sent in; a round made another way may not fit it. */
function runDecisions(database: DatabaseSync, run: StoredRun) {
  const { round, problem } = readRunRound(database, run);
  if (problem !== undefined) return { decisions: null, problem };
  if (round === undefined) return { decisions: null };
  const { findings, declinedHolds = [], pr, adjudicator } = round.payload;
  const recorded = { roundKey: round.key, at: round.at, by: adjudicator };
  const sent = runDecisionsInput.safeParse({
    findings: findings.map((finding) => Object.fromEntries(Object.entries({ ...finding,
      foundBy: sentName(finding.foundBy), corroboratedBy: finding.corroboratedBy.map(sentName) }).filter(([field]) => field !== "id"))),
    declinedHolds: declinedHolds.map(({ reviewer, reason }) => ({ reviewer, reason })), ...(pr !== undefined && { pr }) });
  return sent.success ? { recorded, decisions: sent.data } : { recorded, decisions: null,
    problem: `the decisions of round ${round.key} can't be sent back, so its file must be written anew; missing or not allowed: ${sent.error.issues.map(({ path }) => path.join(".")).join(", ")}` };
}

function roundsOf(database: DatabaseSync, repository: string, commit: string, instead?: Instead): CountRound[] {
  const stored = activeRounds(database, repository, commit).filter((row) => row.round_key !== instead?.of);
  return [...stored.map(({ payload_json }) => countedRoundPayload(JSON.parse(payload_json) as Record<string, unknown>)), ...(instead ? [instead.round] : [])];
}

export function countedRoundPayload(payload: Record<string, unknown>): CountRound {
  const { runs = [], declinedHolds = [], findings } = payload as
    { runs?: CountRound["runs"]; declinedHolds?: readonly StampedHold[]; findings?: unknown };
  return { runs, declinedHolds, findings: findings === undefined ? null : storedFindingMarks.parse(findings) };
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

function insertSetUp(database: DatabaseSync, nodeId: string, runId: string, at: string, receivedAt: string, reviewers: unknown, enabledOnly?: true): void {
  if (!setUpExists(database)) {
    database.exec(setUpDefinition);
    database.exec(`CREATE INDEX ${setUpTable}_ran ON ${setUpTable} (ran_at)`);
  }
  changeOneReviewRow(database.prepare(`INSERT INTO main.${setUpTable} VALUES (?, ?, ?, ?, ?)`),
    nodeId, runId, at, receivedAt, JSON.stringify(enabledOnly === undefined ? reviewers : { reviewers, enabledOnly }));
}

export type PanelSetUpWriteResult = { readonly ok: true; readonly companies: CompaniesNow };

export function recordPanelSetUpWithin(database: DatabaseSync, nodeId: string, { runId, at, setUp, enabledOnly }: PanelSetUpRecord,
  receivedAt: string): PanelSetUpWriteResult {
  const stored = setUpExists(database)
    && database.prepare(`SELECT 1 FROM main.${setUpTable} WHERE node_id = ? AND run_id = ?`).get(nodeId, runId) !== undefined;
  if (!stored) insertSetUp(database, nodeId, runId, new Date(at).toISOString(), receivedAt, setUp, enabledOnly);
  return { ok: true, companies: companiesNow(database) };
}

/** The reports of the 30 days up to a run's time. */
function setUpReports(database: DatabaseSync, at: string, until = at): CountSetUp[] {
  if (!setUpExists(database)) return [];
  const from = new Date(Date.parse(at) - 30 * 86_400_000).toISOString();
  const rows = database.prepare(`SELECT node_id, ran_at, received_at, set_up_json FROM main.${setUpTable} WHERE ran_at BETWEEN ? AND ?`)
    .all(from, until) as { node_id: string; ran_at: string; received_at: string; set_up_json: string }[];
  return rows.map((row) => {
    const stored = JSON.parse(row.set_up_json) as CountSetUp["reviewers"] | Pick<CountSetUp, "reviewers" | "enabledOnly">;
    return { machine: row.node_id, at: row.ran_at, receivedAt: row.received_at,
      ...(Array.isArray(stored) ? { reviewers: stored } : stored as Pick<CountSetUp, "reviewers" | "enabledOnly">) };
  });
}

/** A round counted as if it were recorded already, in the place of the one it replaces. */
type Instead = Readonly<{ of: string | undefined; round: CountRound }>;
type Group = Readonly<{ targetBranch?: string | undefined; mergeBase?: string | undefined }>;
type Counted = Group & Readonly<{ repository: string; commit: string }>;
const commitRows = (database: DatabaseSync, { repository, commit }: Counted): Row[] => tableExists(database)
  ? database.prepare(`SELECT node_id, run_id, received_at, body_json FROM main.${table}
      WHERE repository IN (SELECT value FROM json_each(?)) AND commit_id = ? ORDER BY received_at, node_id, run_id`)
    .all(JSON.stringify(runRepositories(database, repository)), commit) as Row[] : [];

/**
 * The result of one commit: its runs against one target branch and merge base, the newest run's unless the caller names them.
 * `at` is the newest run's time, and `unjudged` says that a review of the commit is in no recorded round.
 */
function countCommit(database: DatabaseSync, rows: readonly Row[], asked: Counted, required: readonly ReviewCompany[], instead?: Instead) {
  return countStoredRuns(rows.map(timedRun), roundsOf(database, asked.repository, asked.commit, instead), asked, required,
    (at) => setUpReports(database, at));
}

function timedRun(row: Row) {
  const body = JSON.parse(row.body_json) as Body;
  return { ...body, machine: row.node_id, receivedAt: row.received_at, at: ranAt(body.seats) };
}

export function readRepositoryRuns(database: DatabaseSync, repository: string, commits: readonly string[], numbers: readonly number[]) {
  const spellings = runRepositories(database, repository);
  const rows = tableExists(database) ? database.prepare(`WITH names AS (SELECT value FROM json_each(?)),
      commits AS (SELECT value FROM json_each(?) UNION SELECT commit_id FROM main.${table}
        WHERE repository IN names AND json_valid(body_json)
          AND json_extract(body_json, '$.pullRequest.repository') IN names
          AND json_extract(body_json, '$.pullRequest.number') IN (SELECT value FROM json_each(?)))
      SELECT node_id, run_id, received_at, body_json FROM main.${table} WHERE repository IN names AND commit_id IN commits`)
    .all(JSON.stringify(spellings), JSON.stringify(commits), JSON.stringify(numbers)) as Row[] : [];
  const times = new Map<string, CountSetUp[]>();
  return { spellings, runs: rows.map(timedRun), setUp: (at: string) => {
    const found = times.get(at) ?? setUpReports(database, at);
    times.set(at, found);
    return found;
  } };
}

export function countStoredRuns(runs: readonly ReturnType<typeof timedRun>[], rounds: CountRound[], asked: Group,
  required: readonly ReviewCompany[], setUp: (at: string) => CountSetUp[]) {
  const ordered = [...runs].sort((left, right) => left.at.localeCompare(right.at) || left.receivedAt.localeCompare(right.receivedAt)
    || left.machine.localeCompare(right.machine) || left.runId.localeCompare(right.runId));
  const newest = ordered.filter((run) => (asked.targetBranch === undefined || run.targetBranch === asked.targetBranch)
    && (asked.mergeBase === undefined || run.mergeBase === asked.mergeBase)).at(-1);
  const setUpAt = ordered.at(-1)?.at;
  if (!newest || setUpAt === undefined) return { count: asked.mergeBase === undefined ? uncounted("not-recorded", "no stored run")
    : countReview({ runs: [], others: runs, rounds, setUp: setUpAt ? setUp(setUpAt) : [], required, at: setUpAt ?? "" }),
  at: undefined, reviewAt: undefined, unjudged: false, unjudgedRuns: [] as readonly ReturnType<typeof timedRun>[], rounds };
  // What is set up is asked for the commit's newest run, whichever branch is read.
  const at = asked.targetBranch === undefined ? setUpAt : newest.at;
  const runKey = ({ machine, runId }: { machine: string; runId: string }) => JSON.stringify([machine, runId]);
  const branchByRun = new Map(runs.map((run) => [runKey(run), run.targetBranch]));
  const branchRuns = asked.mergeBase === undefined ? runs.filter((run) => run.targetBranch === newest.targetBranch) : runs;
  const branchRounds = rounds.filter((round) =>
    asked.mergeBase !== undefined || round.runs.length === 0 || round.runs.some((run) => branchByRun.get(runKey(run)) === newest.targetBranch));
  const group = (run: CountRun) => run.mergeBase === newest.mergeBase && run.targetBranch === newest.targetBranch;
  const counted = branchRuns.filter(group);
  const reviewAt = ordered.findLast((run) => run.targetBranch === newest.targetBranch && group(run) && gaveReview(run))?.at;
  const named = new Set(branchRounds.flatMap((round) => round.runs.map(runKey)));
  const unjudgedRuns = ordered.filter((run) => (asked.mergeBase !== undefined || run.targetBranch === newest.targetBranch)
    && gaveReview(run) && !named.has(runKey(run)));
  return { at, reviewAt, rounds: branchRounds, unjudged: unjudgedRuns.length > 0, unjudgedRuns,
    count: countReview({ runs: counted, others: branchRuns.filter((run) => !group(run)), rounds: branchRounds,
      setUp: setUp(setUpAt), required, at: setUpAt }) };
}

/** The count of one head commit, for the board's read. */
export function countHead(database: DatabaseSync, { head, ...at }: Group & Readonly<{ repository: string; head: string }>,
  required: readonly ReviewCompany[]) {
  const asked = { ...at, commit: head };
  const rows = commitRows(database, asked);
  return { ...countCommit(database, rows, asked, required), stored: rows.length > 0 };
}

type UnrecordedPullRequestRun = Readonly<{ machine: string; runId: string; commit: string; at: string }>;

/** Runs of one pull request that gave a review and have no active recorded round. Runs without a stored pull request are never guessed. */
export function unrecordedPullRequestRuns(
  database: DatabaseSync, asked: Readonly<{ repository: string; number: number }>,
  loaded?: Readonly<{ runs: readonly ReturnType<typeof timedRun>[]; rounds: (commit: string) => CountRound[];
    targetBranch: string; after: string; spellings: ReadonlySet<string> }>,
): UnrecordedPullRequestRun[] {
  if (loaded !== undefined) {
    const { runs, rounds, targetBranch, after, spellings } = loaded;
    return unrecordedFor(runs.filter((run) => run.pullRequest?.number === asked.number
      && spellings.has(run.pullRequest.repository) && run.targetBranch === targetBranch && run.at > after), (run) => rounds(run.commit));
  }
  if (!tableExists(database)) return [];
  const rows = database.prepare(`SELECT node_id, run_id, received_at, body_json FROM main.${table}
      WHERE json_valid(body_json) AND json_extract(body_json, '$.pullRequest.number') = ?
      ORDER BY received_at, node_id, run_id`)
    .all(asked.number) as Row[];
  if (rows.length === 0) return [];
  const candidates = rows.map(timedRun);
  const known = [...new Set([...candidates.flatMap(({ pullRequest }) => pullRequest === undefined ? [] : [pullRequest.repository]), ...storedRepoCounts(database).keys()])];
  const resolution = resolveRepoSpellings(asked.repository, known, readRepoLinks(database));
  if (!resolution.ok) return [];
  const spellings = new Set(resolution.spellings);
  const matching = candidates.filter(({ pullRequest }) => pullRequest !== undefined && spellings.has(pullRequest.repository));
  const roundsByCommit = new Map<string, CountRound[]>();
  const commitRounds = (repository: string, commit: string) => {
    const key = JSON.stringify([repository, commit]);
    let rounds = roundsByCommit.get(key);
    if (rounds === undefined) {
      rounds = roundsOf(database, repository, commit);
      roundsByCommit.set(key, rounds);
    }
    return rounds;
  };
  return unrecordedFor(matching, (run) => commitRounds(run.repository, run.commit));
}

function unrecordedFor(runs: readonly ReturnType<typeof timedRun>[], rounds: (run: ReturnType<typeof timedRun>) => CountRound[]) {
  return runs.filter((run) => unrecordedRunsOf([run], rounds(run)).length > 0)
    .sort((left, right) => left.at.localeCompare(right.at) || left.receivedAt.localeCompare(right.receivedAt)
      || left.machine.localeCompare(right.machine) || left.runId.localeCompare(right.runId))
    .map(({ machine, runId, commit, at }) => ({ machine, runId, commit, at }));
}

/** A count that could not be made is never read as passed. */
export function countOrNotRead(database: DatabaseSync, asked: Counted, required: readonly ReviewCompany[], instead?: Instead,
  rows = commitRows(database, asked)): ReviewCount {
  try {
    return countCommit(database, rows, asked, required, instead).count;
  } catch (error) {
    return uncounted("not-read", error instanceof Error ? error.message : String(error));
  }
}

function withAskedEffort<Seat extends { askedEffort?: string | undefined }>(seat: Seat) {
  return { ...seat, askedEffort: seat.askedEffort ?? "not recorded" };
}

/** A page of the runs of one commit without their texts and the count of the commit, or one run with its texts and brief. */
export function queryPanelRuns(database: DatabaseSync, asked: PanelRunRead, required: readonly ReviewCompany[] = []) {
  const exists = tableExists(database);
  if ("runId" in asked) {
    const row = exists ? database.prepare(`SELECT * FROM main.${table} WHERE node_id = ? AND run_id = ?`)
      .get(asked.machine, asked.runId) as Row | undefined : undefined;
    if (row === undefined) return { run: null, companies: companiesNow(database) };
    const { brief, ...body } = JSON.parse(row.body_json) as Body;
    return { companies: companiesNow(database), run: { machine: row.node_id, receivedAt: row.received_at, ...body, seats: body.seats.map(withAskedEffort),
      brief: { ...brief, text: gunzipSync(row.brief_gzip).toString("utf8") } },
      ...runDecisions(database, { brief, ...body, machine: row.node_id }) };
  }
  const page = asked.page ?? 1;
  const rows = commitRows(database, asked);
  const count = countOrNotRead(database, asked, required, undefined, rows);
  return { page, more: rows.length > page * pageSize, count, companies: companiesNow(database), runs: rows.slice((page - 1) * pageSize, page * pageSize).map((row) => {
    const { seats, brief, changedFiles, filesNotInPatch, ...body } = JSON.parse(row.body_json) as Body;
    return { machine: row.node_id, receivedAt: row.received_at, ...body, brief, changedFiles: changedFiles.length, filesNotInPatch,
      seats: seats.map(seat => ({ ...withAskedEffort(seat), text: undefined })) };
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
  const rows = tableExists(database) ? database.prepare(`SELECT body_json FROM main.${table} WHERE received_at >= ? AND received_at < ?`)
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
