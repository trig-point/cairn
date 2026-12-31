import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { checkReviewHistory, createReviewHistory, openReviewHistory, openReviewRoundWriter, provisionReviewReceipts, readScorecardSnapshot, REVIEW_HISTORY_CHANGED_FROM } from "../src/index.ts";
import { choiceDefinition } from "../src/judge-owner.ts";
import { checkParity, type LegacyReader } from "../src/parity.mts";
import type { ReviewRoundInput } from "../src/round/index.ts";
import { REVISION_FIVE_SCHEMA } from "../src/revision-five-schema.ts";
import { revision5Schema } from "../src/schema.ts";
import { loadSql } from "./support.mts";

const pinnedDdl = REVISION_FIVE_SCHEMA;
const upgradedDdl = readFileSync(new URL("./fixtures/revision-5-upgraded-objects.sql", import.meta.url), "utf8");
const revisionTwoDdl = readFileSync(new URL("./revision-2.sql", import.meta.url), "utf8");
const capture = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
  fixtures: { input: ReviewRoundInput; context: { timestamp: string; repo: string };
    expected: { roundKey: string; payloadJson: string } }[];
};
const recorded = capture.fixtures[0]!;

function fixture(context: TestContext, ddl = pinnedDdl, upgrade = "") {
  const root = mkdtempSync(join(tmpdir(), "review-revision-five-"));
  const databasePath = join(root, "test.db");
  const handles: { close(): void }[] = [];
  const track = <Handle extends { close(): void }>(handle: Handle) => {
    handles.push(handle);
    return handle;
  };
  context.after(() => {
    for (const database of handles) database.close();
    rmSync(root, { recursive: true, force: true });
  });
  const openSql = (readOnly = false) => track(new DatabaseSync(databasePath, { readOnly }));
  const seeded = openSql();
  loadSql(seeded, ddl);
  // Upgrade scripts keep their own statement order, and their foreign_keys pragma needs autocommit.
  seeded.exec(upgrade);
  return { databasePath, environment: {}, root, openSql, track };
}

function record(options: ReturnType<typeof fixture>, timestamp = recorded.context.timestamp) {
  const writer = openReviewRoundWriter(options);
  try {
    const input = { ...recorded.input, repo: recorded.context.repo };
    const result = writer.recordRound(input, timestamp);
    assert.equal(result.ok && result.status, "recorded");
    assert.deepEqual(writer.recordRound(input, timestamp), { ...result, status: "already_recorded" });
  } finally {
    writer.close();
  }
}

async function protectedCopy(options: ReturnType<typeof fixture>, name: string) {
  const copy = join(options.root, name);
  const database = options.openSql(true);
  await backup(database, copy);
  chmodSync(copy, 0o400);
  return copy;
}

function opens(options: ReturnType<typeof fixture>) {
  openReviewHistory(options).close();
  openReviewRoundWriter(options).close();
}

void test("matches every pinned revision-five table and refuses each missing explicit index", async (context) => {
  const options = fixture(context);
  opens(options);
  const database = options.openSql();
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  assert.deepEqual(Object.keys(revision5Schema).sort(), tables.map(({ name }) => name).sort());
  const fields = database.prepare("SELECT name, lower(type) AS storage, pk, [notnull] AS required FROM pragma_table_info(?)");
  for (const [name, spec] of Object.entries(revision5Schema)) {
    const columns = fields.all(name);
    const key = columns.filter(({ pk }) => Number(pk) > 0).sort((left, right) => Number(left.pk) - Number(right.pk)).map(({ name: column }) => column);
    const storage = Object.fromEntries(columns.map(({ name: column, storage: kind, pk, required }) =>
      [String(column), pk || required ? kind : `nullable ${String(kind)}`]));
    assert.deepEqual(spec, { key, columns: storage }, name);
  }
  const indexes = database.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL").all();
  assert.ok(indexes.length > 0);
  for (const { name, sql } of indexes) {
    assert.ok(typeof name === "string" && typeof sql === "string");
    database.exec(`DROP INDEX "${name}"`);
    assert.throws(() => openReviewHistory(options), { code: "incompatible" }, name);
    assert.throws(() => openReviewRoundWriter(options), { code: "incompatible" }, name);
    database.exec(sql);
  }
  opens(options);
  const upgraded = fixture(context, pinnedDdl, upgradedDdl);
  opens(upgraded);
  const copy = await protectedCopy(upgraded, "upgraded-copy.db");
  const result = await checkParity(copy, () => assert.fail("No rows to compare"));
  assert.equal(result.stage, "keyed-tool-reads");
});

void test("refuses loss of the publication rowid or verdict run uniqueness", (context) => {
  const schemas = [
    ["review_publication_intent", ") WITHOUT ROWID"],
    ["review_final_verdict", "no unique key"],
  ] as const;
  for (const [table, shape] of schemas) {
    const options = fixture(context, pinnedDdl.replace(new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?\\n\\s*\\);`, "u"), (sql) =>
      shape === "no unique key" ? sql.replace("NOT NULL UNIQUE REFERENCES", "NOT NULL REFERENCES") : sql.replace(/\);$/u, `${shape};`)));
    assert.throws(() => openReviewHistory(options), { code: "incompatible" }, table);
    assert.throws(() => openReviewRoundWriter(options), { code: "incompatible" }, table);
  }
});

void test("opens the pinned partial risk migration with risk_tier first", (context) => {
  const repaired = readFileSync(new URL("./fixtures/revision-5-risk-repair.sql", import.meta.url), "utf8");
  const options = fixture(context, pinnedDdl, repaired);
  const columns = options.openSql().prepare("SELECT name FROM pragma_table_xinfo('review_round') ORDER BY cid").all();
  assert.deepEqual(columns.slice(-3).map(({ name }) => name), ["risk_tier", "risk_score", "risk_context_json"]);
  opens(options);
  record(options);
  const relaxed = repaired.replace("CHECK (comparable IN (0, 1))", "CHECK (comparable IN (0, 1, 2))");
  assert.notEqual(relaxed, repaired);
  const incompatible = fixture(context, pinnedDdl, relaxed);
  assert.throws(() => openReviewRoundWriter(incompatible).close(), { name: "ReviewHistoryError", code: "incompatible" });
});

void test("refuses an unexpected trigger or view with a typed writer error", (context) => {
  for (const schema of [
    `DROP INDEX review_round_by_date;
      CREATE TRIGGER review_round_by_date BEFORE INSERT ON review_round BEGIN SELECT 1; END;
      CREATE INDEX review_round_by_date ON review_round (recorded_at DESC);`,
    "CREATE VIEW additional_rounds AS SELECT round_key FROM review_round;",
  ]) {
    const options = fixture(context, pinnedDdl + schema);
    assert.throws(() => openReviewRoundWriter(options).close(), { name: "ReviewHistoryError", code: "incompatible" });
    assert.throws(() => openReviewHistory(options).close(), { name: "ReviewHistoryError", code: "incompatible" });
  }
});

void test("keeps revision two writable and round-trips revision five through the pinned seat join", (context) => {
  const versionTwo = fixture(context, revisionTwoDdl + "\nINSERT INTO store_meta VALUES ('schema_revision', '2');");
  const versionFive = fixture(context);
  for (const options of [versionTwo, versionFive]) {
    record(options);
    const legacy = options.openSql(true);
    const joined = legacy.prepare(`SELECT rr.payload_json, rs.seat_id FROM review_round rr
      JOIN review_seat rs ON rs.round_key = rr.round_key WHERE rr.round_key = ? ORDER BY rs.seat_id`).all(recorded.expected.roundKey);
    const expected = JSON.parse(recorded.expected.payloadJson) as ReviewRoundInput;
    assert.deepEqual(joined.map(({ seat_id }) => seat_id), expected.census.map(({ seatId }) => seatId).sort());
    assert.ok(joined.every(({ payload_json }) => payload_json === recorded.expected.payloadJson));
  }
});

function legacyWithoutOptionalRows(path: string, change?: (reader: LegacyReader) => LegacyReader) {
  const cairn = openReviewHistory({ databasePath: path, environment: {} });
  const legacy: LegacyReader = {
    query: (filters) => {
      const result = cairn.queryRounds(filters, recorded.context.timestamp);
      assert.ok(Array.isArray(result));
      return result;
    },
    queryClusterDispositions: () => [],
    clusterDispositionFamilyLabels: () => [],
    queryRecurrence: (filters) => cairn.queryRecurrence(filters, recorded.context.timestamp),
    listLegacyBatches: () => ({ ok: true, status: "listed", batches: [] }),
    judgeRuns: () => [],
    presentationRoutingBucketCounts: () => assert.fail("No routing was recorded"),
    scorecard: () => {
      const scorecard = cairn.queryScorecard({});
      const seats = scorecard.seats.map((seat) => {
        const legacySeat = { ...seat };
        Reflect.deleteProperty(legacySeat, "billedCostUsd");
        Reflect.deleteProperty(legacySeat, "billedRounds");
        Reflect.deleteProperty(legacySeat, "billedUnmeteredRounds");
        return legacySeat;
      });
      return { ...scorecard, seats };
    },
  };
  return { legacy: change?.(legacy) ?? legacy, close: () => cairn.close() };
}

void test("an existing store of either revision keeps its rounds and opens again after its first approach check", (context) => {
  for (const [revision, ddl] of [["5", pinnedDdl], ["2", `${revisionTwoDdl}; INSERT INTO store_meta VALUES ('schema_revision', '2')`]] as const) {
    const options = fixture(context, ddl);
    record(options);
    provisionReviewReceipts(options);
    const read = () => {
      const reader = openReviewHistory(options);
      try {
        return { round: reader.readRound(recorded.expected.roundKey), tickets: reader.queryLastReviews({ pullRequests: [], tickets: ["CAI-1"] }).tickets };
      } finally { reader.close(); }
    };
    const before = read();
    assert.deepEqual(before.tickets, [{ ticket: "CAI-1", check: null }], revision);
    const writer = openReviewRoundWriter(options);
    const written = writer.writeWithReceipt({ callerNodeId: "caller", operationId: "approach" }, { operation: "approach-check", timestamp: recorded.context.timestamp, input: {
      tickets: ["CAI-1"], runId: "approach-run", round: "R2", complete: true, endedAt: "2026-12-24T11:00:00.000Z", seats: [{ seatId: "codex", word: "APPROVE" }] } });
    writer.close();
    assert.equal(written.ok, true);
    opens(options);
    const after = read();
    assert.ok(after.round !== null);
    assert.deepEqual(after.round, before.round);
    assert.equal(after.tickets[0]?.check?.result, "approved");
  }
});

void test("includes the latest round with either spelling of a whole-second timestamp", async (context) => {
  const cutoff = "2026-11-01T15:14:13.000Z";
  const observed = [];
  for (const timestamp of ["2026-11-01T15:14:13Z", cutoff]) {
    const options = fixture(context);
    record(options, timestamp);
    const copy = await protectedCopy(options, "copy.db");
    const reader = openReviewHistory(options);
    const peer = legacyWithoutOptionalRows(copy);
    try {
      const atCutoff = reader.queryRecurrence({ from: cutoff, to: cutoff }, cutoff);
      const result = await checkParity(copy, () => peer.legacy);
      observed.push([timestamp, atCutoff.coverage.roundsRecordedInWindow, result.ok, result.keyedReads?.recurrence?.compared]);
    } finally {
      reader.close();
      peer.close();
    }
  }
  assert.deepEqual(observed, [["2026-11-01T15:14:13Z", 1, true, 1], [cutoff, 1, true, 1]]);
});

void test("reads stored risk metadata on revision five and keeps revision two readable", (context) => {
  const versionTwo = fixture(context, revisionTwoDdl + "\nINSERT INTO store_meta VALUES ('schema_revision', '2');");
  const versionFive = fixture(context);
  const roundKey = recorded.expected.roundKey;
  const riskContext = '{"paths":2}';
  record(versionTwo);
  record(versionFive);
  versionFive.openSql().prepare("UPDATE review_round SET risk_score = ?, risk_tier = ?, risk_context_json = ?")
    .run(0.75, 2, riskContext);
  for (const options of [versionTwo, versionFive]) {
    const reader = options.track(openReviewHistory(options));
    const [row] = reader.readRows("review_round", [roundKey]);
    assert.ok(row);
    assert.deepEqual(reader.readRound(roundKey)?.round, row);
    assert.deepEqual(
      [row.risk_score, row.risk_tier, row.risk_context_json],
      options === versionFive ? [0.75, 2n, riskContext] : [undefined, undefined, undefined],
    );
  }
});

void test("records the exception that stops parity at a keyed read", async (context) => {
  const options = fixture(context);
  record(options);
  const copy = await protectedCopy(options, "exception-copy.db");
  const result = await checkParity(copy, () => { throw new Error("Pinned reader failed to load"); });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "keyed-tool-reads");
  assert.equal(result.error, "Pinned reader failed to load");
});

void test("compares judge runs independently of each host's staleness decision", async (context) => {
  const options = fixture(context);
  record(options);
  options.openSql().prepare(`INSERT INTO review_judge_run
    (judge_run_id, round_key, model, effort, cost_usd, status, message, recorded_at, updated_at)
    VALUES ('fixture-run', ?, 'fixture-model', 'low', 0, 'claimed', 'Claimed', ?, ?)`)
    .run(recorded.expected.roundKey, recorded.context.timestamp, recorded.context.timestamp);
  const seeded = options.openSql();
  seeded.exec(choiceDefinition);
  // Codex could not be measured, so its room is stored as NULL.
  seeded.exec("INSERT INTO review_judge_choice VALUES ('fixture-run', 4, NULL)");
  const copy = await protectedCopy(options, "judge-copy.db");
  const peer = options.track(legacyWithoutOptionalRows(copy));
  const reader = options.track(openReviewHistory({ databasePath: copy, environment: {} }));
  const judgeRuns: LegacyReader["judgeRuns"] = (roundKey) => reader.queryJudgeRuns(roundKey, recorded.context.timestamp)
    .map((run) => ({ ...run, stale: !run.stale }));
  const result = await checkParity(copy, () => ({ ...peer.legacy, judgeRuns }));
  assert.deepEqual(result.keyedReads?.["judge-runs"], { required: 1, compared: 1, noEvidence: 0, mismatches: 0, skipped: 0 });
  assert.equal(result.ok, true);

  const mismatch = await checkParity(copy, () => ({
    ...peer.legacy, judgeRuns: (roundKey) => judgeRuns(roundKey).map((run) => ({ ...run, model: "different" })),
  }));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.keyedReads?.["judge-runs"]?.mismatches, 1);
});

void test("fails parity on empty core tables and a round without seat evidence", async (context) => {
  const empty = fixture(context);
  const emptyCopy = await protectedCopy(empty, "empty-copy.db");
  const emptyResult = await checkParity(emptyCopy, () => assert.fail("No rows to compare"));
  assert.equal(emptyResult.ok, false);
  assert.deepEqual(emptyResult.requiredEmptyTables, ["review_round", "review_seat", "review_event"]);
  assert.equal(emptyResult.keyedReads?.round?.noEvidence, 1);

  const populated = fixture(context);
  record(populated);
  const database = empty.openSql();
  database.prepare("ATTACH DATABASE ? AS populated").run(populated.databasePath);
  database.exec("INSERT INTO review_round SELECT * FROM populated.review_round");
  const seatless = await protectedCopy(empty, "seatless-copy.db");
  const legacy = legacyWithoutOptionalRows(seatless);
  try {
    const result = await checkParity(seatless, () => legacy.legacy);
    assert.equal(result.ok, false);
    assert.deepEqual(result.requiredEmptyTables, ["review_seat", "review_event"]);
    assert.deepEqual(result.keyedReads?.round, { required: 1, compared: 0, noEvidence: 1, mismatches: 0, skipped: 0 });
  } finally {
    legacy.close();
  }

  populated.openSql().exec("DELETE FROM review_event");
  const eventless = await protectedCopy(populated, "eventless-copy.db");
  const eventlessLegacy = legacyWithoutOptionalRows(eventless);
  try {
    const result = await checkParity(eventless, () => eventlessLegacy.legacy);
    assert.equal(result.ok, false);
    assert.deepEqual(result.requiredEmptyTables, ["review_event"]);
    assert.deepEqual(result.counts?.review_event, { legacy: 0, cairn: 0 });
    assert.equal(result.keyedReads?.round?.compared, 1);
  } finally {
    eventlessLegacy.close();
  }
});

void test("fails parity when a required keyed read is empty or a scorecard seat total differs", async (context) => {
  const options = fixture(context);
  record(options);
  const copy = await protectedCopy(options, "populated-copy.db");
  const world = legacyWithoutOptionalRows(copy);
  try {
    const matching = await checkParity(copy, () => world.legacy);
    assert.deepEqual(matching.scorecardMismatches, []);
    assert.equal(matching.ok, true);
    assert.equal(matching.keyedReads?.["judge-runs"]?.skipped, 1);
    const skipped = await checkParity(copy, () => ({ ...world.legacy, query: () => [] }));
    assert.equal(skipped.ok, false);
    assert.equal(skipped.keyedReads?.round?.noEvidence, 1);
    const scorecard = world.legacy.scorecard({});
    const changed = { ...scorecard, seats: scorecard.seats.map((seat) => ({ ...seat, totalRounds: seat.totalRounds + 1 })) };
    const mismatch = await checkParity(copy, () => ({ ...world.legacy, scorecard: () => changed }));
    assert.equal(mismatch.ok, false);
    assert.deepEqual(mismatch.scorecardMismatches, ["seats"]);
    assert.equal(mismatch.keyedReads?.scorecard?.mismatches, 1);
  } finally {
    world.close();
  }
});

void test("matches the pinned revision-five timeout totals and seat metadata", (context) => {
  const options = fixture(context);
  const readiness = { status: "unavailable" as const, reason: "Timed out", phase: "readiness" };
  const execution = { status: "no_output" as const, reason: "Timed out", usage: null };
  const writer = openReviewRoundWriter(options);
  try {
    const census = [
      { seatId: "gemini-4-neon", outcome: readiness },
      { seatId: "ergo-1.0-gw", outcome: execution },
    ].map((seat) => ({ ...seat, inspected: [], startedAt: recorded.context.timestamp,
      durationMs: 30_000, durationSource: "measured" as const, timedOut: true }));
    const result = writer.recordRound({
      repo: recorded.context.repo, correlationId: "pr:27", targetRef: "fixture-head",
      changedFiles: [], census, findings: [],
    }, recorded.context.timestamp);
    assert.equal(result.ok && result.status, "recorded");
  } finally {
    writer.close();
  }
  const scorecard = readScorecardSnapshot(options, {});
  assert.deepEqual(scorecard.seats.map(({ seat, reviewMode, pool, timedOutRounds }) => [seat, reviewMode, pool, timedOutRounds]), [
    ["ergo-1.0-gw", "agentic-repo", "gateway-budget", 1],
    ["gemini-4-neon", "agentic-repo", "dollars", 0],
  ]);
  const emptySelection = readScorecardSnapshot(options, { repo: "different/repo" });
  assert.deepEqual(emptySelection.seats, []);
  assert.ok(emptySelection.driftSeatIds.includes("ergo-1.0-gw"));
  assert.ok(emptySelection.driftSeatIds.includes("gemini-4-neon"));
});

void test("creates fresh review_seat with nullable asked_effort and migrates pre-migration stores idempotently", (context) => {
  assert.deepEqual([...REVIEW_HISTORY_CHANGED_FROM].sort(), ["2", "5"]);
  const root = mkdtempSync(join(tmpdir(), "review-asked-effort-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));

  const freshPath = join(root, "fresh.db");
  createReviewHistory(freshPath);
  const freshSql = new DatabaseSync(freshPath, { readOnly: true });
  try {
    const column = freshSql.prepare("SELECT name, upper(type) AS type, [notnull] AS required FROM pragma_table_info('review_seat') WHERE name = 'asked_effort'").get();
    assert.deepEqual(column === undefined ? undefined : { ...column }, { name: "asked_effort", type: "TEXT", required: 0 });
  } finally {
    freshSql.close();
  }
  checkReviewHistory(freshPath);
  openReviewHistory({ databasePath: freshPath, environment: {} }).close();
  openReviewRoundWriter({ databasePath: freshPath, environment: {} }).close();

  const preMigrationRevFive = pinnedDdl.replace("        asked_effort TEXT,\n", "");
  assert.notEqual(preMigrationRevFive, pinnedDdl);
  for (const [label, ddl] of [
    ["revision-5", preMigrationRevFive],
    ["revision-2", `${revisionTwoDdl}\nINSERT INTO store_meta VALUES ('schema_revision', '2');`],
  ] as const) {
    const options = fixture(context, ddl);
    const seed = options.openSql();
    seed.exec(`INSERT INTO review_round
      (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable, comparability_reason, changed_files_json, payload_json)
      VALUES ('legacy-round', 'pr:1', 'owner/repo', 'head', '2026-12-01T00:00:00.000Z', 'judge', 1, '', '[]', '{}');
      INSERT INTO review_seat
      (round_key, seat_id, outcome_status, verdict, inspected_json, has_inspected_scope, charges_model_quality, in_model_hit_rate, excluded_from_integrity, charges_harness)
      VALUES ('legacy-round', 'codex', 'reviewed', 'pass', '[]', 1, 1, 1, 0, 0);`);

    const beforeBytes = readFileSync(options.databasePath);
    const beforeReader = openReviewHistory(options);
    try {
      const round = beforeReader.readRound("legacy-round");
      assert.ok(round !== null, label);
      assert.equal(round.seats.length, 1, label);
      assert.equal(round.seats[0]?.seat_id, "codex", label);
      assert.equal(round.seats[0]?.asked_effort, undefined, label);
    } finally {
      beforeReader.close();
    }
    assert.deepEqual(readFileSync(options.databasePath), beforeBytes, `${label}: read-only open must not modify file`);

    // First writable open migrates review_seat.asked_effort without losing existing rows.
    openReviewRoundWriter(options).close();
    // Reopening is idempotent.
    openReviewRoundWriter(options).close();

    const afterSql = options.openSql(true);
    const migratedColumn = afterSql.prepare("SELECT name, upper(type) AS type, [notnull] AS required FROM pragma_table_info('review_seat') WHERE name = 'asked_effort'").get();
    assert.deepEqual(migratedColumn === undefined ? undefined : { ...migratedColumn }, { name: "asked_effort", type: "TEXT", required: 0 }, label);
    const seatRow = afterSql.prepare("SELECT round_key, seat_id, outcome_status, verdict, asked_effort FROM review_seat WHERE round_key = 'legacy-round'").get();
    assert.deepEqual(seatRow === undefined ? undefined : { ...seatRow }, { round_key: "legacy-round", seat_id: "codex", outcome_status: "reviewed", verdict: "pass", asked_effort: null }, label);

    const afterReader = openReviewHistory(options);
    try {
      const round = afterReader.readRound("legacy-round");
      assert.ok(round !== null, label);
      assert.equal(round.seats[0]?.asked_effort, null, label);
    } finally {
      afterReader.close();
    }
  }
});

void test("checks parity on a read-only pre-migration revision-five backup without asked_effort", async (context) => {
  const preMigrationRevFive = pinnedDdl.replace("        asked_effort TEXT,\n", "");
  assert.notEqual(preMigrationRevFive, pinnedDdl);
  const options = fixture(context, preMigrationRevFive);
  const seed = options.openSql();
  seed.exec(`INSERT INTO review_round
    (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable, comparability_reason, changed_files_json, payload_json)
    VALUES ('pre-mig-round', 'pr:9', 'owner/repo', 'head', '2026-12-01T00:00:00.000Z', 'judge', 1, '', '[]', '{}');
    INSERT INTO review_seat
    (round_key, seat_id, outcome_status, verdict, inspected_json, has_inspected_scope, charges_model_quality, in_model_hit_rate, excluded_from_integrity, charges_harness)
    VALUES ('pre-mig-round', 'codex', 'reviewed', 'pass', '[]', 1, 1, 1, 0, 0);
    INSERT INTO review_event
    (round_key, ordinal, component, seat_id, verdict, event_json)
    VALUES ('pre-mig-round', 0, 'critic:codex', 'codex', 'pass', '{}');`);
  const copy = await protectedCopy(options, "pre-migration-copy.db");
  const world = legacyWithoutOptionalRows(copy);
  try {
    const result = await checkParity(copy, () => world.legacy);
    assert.deepEqual(result.tableMismatches, []);
    assert.deepEqual(result.counts?.review_seat, { legacy: 1, cairn: 1 });
    assert.equal(result.ok, true);
    assert.equal(result.stage, "complete");
  } finally {
    world.close();
  }
});

void test("checks parity on a read-only pre-version-stamping revision-five backup", async (context) => {
  const preVersionRevFive = pinnedDdl.replace(", review_service_version TEXT)", ")");
  assert.notEqual(preVersionRevFive, pinnedDdl);
  const options = fixture(context, preVersionRevFive);
  const seed = options.openSql();
  seed.exec(`INSERT INTO review_round
    (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable, comparability_reason, changed_files_json, payload_json)
    VALUES ('pre-version-round', 'pr:9', 'owner/repo', 'head', '2026-12-01T00:00:00.000Z', 'judge', 1, '', '[]', '{}');
    INSERT INTO review_seat
    (round_key, seat_id, outcome_status, verdict, inspected_json, has_inspected_scope, charges_model_quality, in_model_hit_rate, excluded_from_integrity, charges_harness)
    VALUES ('pre-version-round', 'codex', 'reviewed', 'pass', '[]', 1, 1, 1, 0, 0);
    INSERT INTO review_event
    (round_key, ordinal, component, seat_id, verdict, event_json)
    VALUES ('pre-version-round', 0, 'critic:codex', 'codex', 'pass', '{}');`);
  const copy = await protectedCopy(options, "pre-version-copy.db");
  const world = legacyWithoutOptionalRows(copy);
  try {
    const result = await checkParity(copy, () => world.legacy);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.tableMismatches, []);
    assert.deepEqual(result.counts?.review_round, { legacy: 1, cairn: 1 });
    assert.equal(result.ok, true);
    assert.equal(result.stage, "complete");
  } finally {
    world.close();
  }
});
