import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { dispatchReviewHistoryTool, dispatchScorecardMarkdown, dispatchScorecardVerify, openReviewHistory, readScorecardSnapshot, resolveReviewStorePath } from "../src/index.ts";
import type { CanonicalDocumentRead, LiveScorecard, ReconciledScorecard, ScorecardFilters } from "../src/index.ts";
import type { ReviewHistory } from "../src/types.ts";
import { loadSql } from "./support.mts";
import { historySchema } from "../src/schema.ts";

function fixture(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "review-history-"));
  const history = join(directory, "history.db");
  const writer = new DatabaseSync(history);
  const readers: ReviewHistory[] = [];
  context.after(() => {
    for (const reader of readers) reader.close();
    if (writer.isOpen) writer.close();
    rmSync(directory, { recursive: true, force: true });
  });
  loadSql(writer, readFileSync(new URL("./revision-2.sql", import.meta.url), "utf8"),
    "INSERT INTO store_meta VALUES ('schema_revision', '2')");
  const open = (databasePath = history) => {
    const reader = openReviewHistory({ databasePath, environment: {} });
    readers.push(reader);
    return reader;
  };
  return { directory, history, writer, open };
}

function addRound(writer: DatabaseSync, key: string) {
  writer.prepare(`INSERT INTO review_round (round_key, correlation_id, repo, target_ref, recorded_at,
    adjudicator, comparable, comparability_reason, changed_files_json, payload_json)
    VALUES (?, 'correlation', 'owner/repo', 'sha', 'time', 'judge', 1, '', '[]', '{}')`).run(key);
}

void test("matches the pinned live scorecard metrics and round projection", (context) => {
  const { writer, open } = fixture(context);
  loadSql(writer, readFileSync(new URL("./fixtures/scorecard.sql", import.meta.url), "utf8"));
  const reader = open();
  const { cases } = JSON.parse(readFileSync(new URL("./fixtures/scorecard-oracle.json", import.meta.url), "utf8")) as {
    cases: { filters: ScorecardFilters; expected: LiveScorecard }[];
  };
  const orderSeats = (scorecard: LiveScorecard) => ({
    ...scorecard,
    seats: scorecard.seats.toSorted((left, right) => Buffer.compare(Buffer.from(left.seat), Buffer.from(right.seat))),
  });
  assert.equal(cases.length, 6);
  for (const { filters, expected } of cases) {
    assert.deepEqual(orderSeats(reader.queryLiveScorecard(filters)), orderSeats(expected), JSON.stringify(filters));
  }
});

void test("folds retired and renamed legacy seats into the scorecard as the pinned oracle does", (context) => {
  const { writer, open } = fixture(context);
  loadSql(writer, ...["./fixtures/scorecard.sql", "./fixtures/scorecard-legacy.sql"]
    .map((sql) => readFileSync(new URL(sql, import.meta.url), "utf8")));
  const reader = open();
  const { cases } = JSON.parse(readFileSync(new URL("./fixtures/scorecard-legacy-oracle.json", import.meta.url), "utf8")) as {
    cases: { filters: ScorecardFilters; expected: ReconciledScorecard }[];
  };
  assert.equal(cases.length, 5);
  for (const { filters, expected } of cases) {
    const actual = reader.queryReconciledScorecard(filters);
    const bySeat = (scorecard: ReconciledScorecard) => scorecard.seats.toSorted((left, right) => Buffer.compare(Buffer.from(left.seat), Buffer.from(right.seat)));
    assert.deepEqual({ ...actual, seats: bySeat(actual) }, { ...expected, seats: bySeat(expected) }, JSON.stringify(filters));
  }
  const beforeSuccessor = { seat: "codex", to: "2026-01-01" };
  assert.deepEqual(reader.queryLiveScorecard(beforeSuccessor).seats, []);
  const { seats } = reader.queryReconciledScorecard(beforeSuccessor);
  assert.equal(seats.length, 1);
  const [seat] = seats;
  assert.ok(seat);
  assert.equal(seat.seat, "codex");
  assert.equal(seat.knownCostUsd, 4);
  assert.equal(seat.totalRounds, 2);
  assert.equal(seat.billedCostUsd, 54);
  assert.equal(seat.billedRounds, 3);
  assert.equal(seat.billedUnmeteredRounds, 1);
  writer.exec("UPDATE review_seat SET seat_id = 'superseded-only' WHERE round_key = 'old'");
  assert.deepEqual(reader.queryReconciledScorecard({ to: beforeSuccessor.to }).seats
    .filter(({ seat: seatId }) => seatId === "superseded-only"), []);
});

void test("bills both rounds while counting only the active round in the scorecard", (context) => {
  const { writer, open } = fixture(context);
  loadSql(writer, readFileSync(new URL("./fixtures/scorecard.sql", import.meta.url), "utf8"));
  const { seats } = open().queryReconciledScorecard({
    repo: "Owner/Repo", seat: "codex", from: "2026-01-01", to: "2026-01-02",
  });
  assert.equal(seats.length, 1);
  const [seat] = seats;
  assert.ok(seat);
  assert.equal(seat.knownCostUsd, 2.5);
  assert.equal(seat.totalRounds, 1);
  assert.equal(seat.unmeteredCostRounds, 0);
  assert.equal(seat.billedCostUsd, 52.5);
  assert.equal(seat.billedRounds, 2);
  assert.equal(seat.billedUnmeteredRounds, 0);
});

void test("counts an unpriced superseded round for an active seat", (context) => {
  const { writer, open } = fixture(context);
  loadSql(writer, readFileSync(new URL("./fixtures/scorecard.sql", import.meta.url), "utf8"));
  writer.exec("UPDATE review_seat SET cost_usd = NULL WHERE round_key = 'old' AND seat_id = 'codex'");
  const { seats } = open().queryReconciledScorecard({
    repo: "Owner/Repo", seat: "codex", from: "2026-01-01", to: "2026-01-02",
  });
  assert.equal(seats.length, 1);
  const [seat] = seats;
  assert.ok(seat);
  assert.equal(seat.knownCostUsd, 2.5);
  assert.equal(seat.totalRounds, 1);
  assert.equal(seat.unmeteredCostRounds, 0);
  assert.equal(seat.billedCostUsd, 2.5);
  assert.equal(seat.billedRounds, 2);
  assert.equal(seat.billedUnmeteredRounds, 1);
});

void test("matches the pinned MCP scorecard envelope across empty, populated and clustered history", (context) => {
  const { writer, open } = fixture(context);
  const store = { ...open(), write: () => assert.fail("Scorecard attempted a write") };
  const { cases } = JSON.parse(readFileSync(new URL("./fixtures/scorecard-envelope-oracle.json", import.meta.url), "utf8")) as {
    cases: { dataset: string; args: Record<string, string>;
      result: { content: { type: string; text: unknown }[] } }[];
  };
  assert.equal(cases.length, 9);
  for (const [dataset, sqlFiles] of [
    ["empty", []], ["invalid", []], ["populated", ["scorecard.sql", "scorecard-legacy.sql"]],
    ["clustered", ["scorecard-overlap.sql"]],
  ] as const) {
    loadSql(writer, ...sqlFiles.map((sql) => readFileSync(new URL(`./fixtures/${sql}`, import.meta.url), "utf8")));
    for (const entry of cases.filter((item) => item.dataset === dataset)) {
      const reply = dispatchReviewHistoryTool({ name: "review_scorecard", arguments: entry.args }, store);
      assert.equal(reply.outcome, "tool-result");
      const content = entry.result.content.map((item) => ({ ...item, text: JSON.stringify(item.text, null, 2) }));
      assert.deepEqual(reply.result, { ...entry.result, content }, JSON.stringify(entry.args));
    }
  }
});

void test("matches pinned Markdown plan replies and protects a retired row collision", async (context) => {
  const { writer, history } = fixture(context);
  loadSql(writer, readFileSync(new URL("./fixtures/scorecard.sql", import.meta.url), "utf8"));
  const { baselineTable, cases } = JSON.parse(readFileSync(
    new URL("./fixtures/scorecard-markdown-plan-oracle.json", import.meta.url), "utf8")) as {
    baselineTable: string;
    cases: { name: string; args: { targetPath?: string }; document: string; count?: number; isError: boolean; sha256: string[] }[];
  };
  const provenance = { review: { state: "unknown", basis: "fixture" }, agentWritten: { value: "unknown", basis: "fixture" },
    author: { value: null, reason: "no author field" }, source: { value: null, reason: "no provenance stamp" } } as const;
  const row = (label: string, notes = "") => `| ${label} | 0 | 0 | 0 | 0 | 0 | 0 | ${notes} |`;
  const documents = (count: number) => new Map([
    ["baseline", baselineTable], ["missing", "# No table\n"], ["malformed", baselineTable + "| unreadable | nope |"],
    ["notes", baselineTable + row("Long note", 'é"'.repeat(count))],
    ["label", baselineTable.replace("| Codex", `${row("界".repeat(count))}\n| Codex`)],
  ]);
  assert.equal(cases.length, 10);
  for (const entry of cases) {
    const content = documents(entry.count ?? 0).get(entry.document);
    assert.ok(content, entry.name);
    const readDocument = (content: string): CanonicalDocumentRead => (path) => Promise.resolve({
      outcome: "answered", isError: false, text: "Document read", structuredContent: {
        path: path.replace(/^\.\//u, ""), content, redactions: 0, provenance,
      },
    });
    const outcome = await dispatchScorecardMarkdown(entry.args, readDocument(content),
      (filters) => readScorecardSnapshot({ databasePath: history, environment: {} }, filters));
    assert.equal(outcome.outcome, "tool-result", entry.name);
    const { result } = outcome;
    assert.equal(result.content.length, 2, entry.name);
    const blocks = result.content.map(({ type, text }) => {
      assert.equal(type, "text");
      assert.equal(typeof text, "string");
      return text as string;
    });
    const hashes = blocks.map((text) => createHash("sha256").update(text).digest("hex"));
    if (entry.name === "exact-label retirement collision") {
      assert.equal(entry.isError, false);
      assert.notDeepEqual(hashes, entry.sha256);
      assert.equal(result.isError, true);
      assert.match(blocks[0]!, /"code": "RETIRED_ROW_COLLISION"/u);
      const plan = JSON.parse(blocks[1]!) as { contract: { totals: Record<string, unknown> }; markdown: string };
      assert.deepEqual(plan.contract.totals["Codex (gpt-5.6-sol, since 2026-07-11)"],
        { reviews: 0, hits: 0, misses: 0, falsePositives: 0, hallucinations: 0, unreachable: 0 });
      assert.ok(plan.markdown.includes("| retired | Synthetic \\| operator note. |"));
      continue;
    }
    assert.deepEqual([result.isError, hashes], [entry.isError || undefined, entry.sha256], entry.name);
    assert.deepEqual(Object.keys(result).sort(), entry.isError ? ["content", "isError"] : ["content"]);
    if (entry.name === "normalized path") {
      const { contract, markdown } = JSON.parse(blocks[1]!) as { contract: unknown; markdown: string };
      const liveDocument = baselineTable.slice(0, baselineTable.indexOf("| Source")) + markdown;
      const verified = await dispatchScorecardVerify({ contract }, readDocument(liveDocument));
      assert.equal(verified.outcome, "tool-result");
      assert.equal(verified.result.isError, undefined, JSON.stringify(verified.result.content[0]));
    }
  }
});

void test("reads uncheckpointed scorecard data without changing database or WAL bytes", (context) => {
  const { directory, history, writer, open } = fixture(context);
  loadSql(writer, readFileSync(new URL("./fixtures/scorecard.sql", import.meta.url), "utf8"));
  const rollback = join(directory, "rollback.db");
  copyFileSync(history, rollback);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  writer.exec("UPDATE review_seat SET cost_usd = 3.5 WHERE round_key = 'main' AND seat_id = 'codex'");

  const files = readdirSync(directory).sort();
  assert.deepEqual(files, ["history.db", "history.db-shm", "history.db-wal", "rollback.db"]);
  const preservedFiles = [history, `${history}-wal`, rollback];
  const before = preservedFiles.map((file) => readFileSync(file));
  for (const [path, expectedCost] of [[rollback, 13.5], [history, 14.5]] as const) {
    const reader = open(path);
    assert.equal(reader.queryLiveScorecard({ seat: "codex" }).seats[0]?.knownCostUsd, expectedCost);
    reader.close();
  }
  assert.deepEqual(readdirSync(directory).sort(), files);
  assert.deepEqual(preservedFiles.map((file) => readFileSync(file)), before);
});

void test("preserves the configured path and refuses conflicting history files", (context) => {
  const { directory, history, writer } = fixture(context);
  writer.close();
  const decoy = join(directory, "decoy.db");
  copyFileSync(history, decoy);
  assert.equal(resolveReviewStorePath({}, directory), join(directory, ".cache", "cairn", "reviews.db"));
  assert.equal(resolveReviewStorePath({ CAIRN_REVIEW_DB: "relative.db" }, directory), "relative.db");
  assert.throws(() => openReviewHistory({ databasePath: decoy, environment: { CAIRN_REVIEW_DB: history } }), { code: "conflicting-path" });
  const alias = join(directory, "hardlink.db");
  linkSync(history, alias);
  assert.throws(() => openReviewHistory({ databasePath: alias, environment: { CAIRN_REVIEW_DB: history } }), { code: "conflicting-path" });
  const fallback = resolveReviewStorePath({}, directory);
  mkdirSync(dirname(fallback), { recursive: true });
  copyFileSync(history, fallback);
  for (const [options, expected] of [
    [{ databasePath: history, environment: { CAIRN_REVIEW_DB: history } }, history],
    [{ environment: { CAIRN_REVIEW_DB: history } }, history],
    [{ environment: {}, homeDirectory: directory }, fallback],
  ] as const) {
    const configured = openReviewHistory(options);
    try { assert.equal(configured.databasePath, realpathSync(expected)); }
    finally { configured.close(); }
  }
});

void test("refuses absent or incompatible files without changing them", (context) => {
  const { directory, history, writer, open } = fixture(context);
  writer.close();
  const missing = join(directory, "missing.db");
  const empty = join(directory, "empty.db");
  const foreign = join(directory, "foreign.db");
  writeFileSync(empty, "");
  writeFileSync(foreign, "unrelated");
  for (const path of ["", missing, directory]) assert.throws(() => open(path), { code: "invalid-path" });
  assert.equal(existsSync(missing), false);
  for (const path of [empty, foreign]) assert.throws(() => open(path), { code: "incompatible" });

  for (const [name, edit] of [
    ["old", "UPDATE store_meta SET value = '1'"],
    ["future", "UPDATE store_meta SET value = '3'"],
    ["wrong-column", "ALTER TABLE review_seat DROP COLUMN verdict"],
    ["nullable-column", "ALTER TABLE review_seat DROP COLUMN verdict; ALTER TABLE review_seat ADD COLUMN verdict TEXT"],
    ["wrong-key", "DROP TABLE store_meta; CREATE TABLE store_meta (key TEXT, value TEXT PRIMARY KEY); INSERT INTO store_meta VALUES ('schema_revision', '2')"],
  ]) {
    const path = join(directory, `${name}.db`);
    copyFileSync(history, path);
    const changed = new DatabaseSync(path);
    changed.exec(edit!);
    changed.close();
    const before = readFileSync(path);
    assert.throws(() => open(path), { code: "incompatible" });
    assert.deepEqual(readFileSync(path), before);
  }
  assert.deepEqual(readdirSync(directory).sort(), ["empty.db", "foreign.db", "future.db", "history.db", "nullable-column.db", "old.db", "wrong-column.db", "wrong-key.db"]);

  context.mock.method(DatabaseSync.prototype, "exec", (sql: string) => {
    if (sql === "BEGIN DEFERRED") throw new Error(`SQLite failed at ${history}`);
    assert.equal(sql, "PRAGMA query_only = ON");
  });
  assert.throws(() => readScorecardSnapshot({ databasePath: history, environment: {} }, {}),
    { code: "unreadable", message: "Review history cannot be opened read-only" });
});

void test("reads keyed records with exact integers and null values", (context) => {
  const { writer, open } = fixture(context);
  const tables = writer.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'review_*' ORDER BY name").all();
  const columns = writer.prepare("SELECT name, lower(type) AS type, pk, [notnull] AS required FROM pragma_table_info(?)");
  assert.deepEqual(historySchema, Object.fromEntries(tables.map(({ name }) => {
    const fields = columns.all(String(name));
    const key = fields.filter(({ pk }) => Number(pk) > 0).sort((left, right) => Number(left.pk) - Number(right.pk)).map((column) => column.name);
    const storage = fields.map((column): [string, string] =>
      [String(column.name), column.pk || column.required ? String(column.type) : `nullable ${String(column.type)}`]);
    return [String(name), { key, columns: Object.fromEntries(storage) }];
  })));
  addRound(writer, "round");
  writer.exec(`INSERT INTO review_event VALUES ('round', 9007199254740993, 'seat', NULL, 'ship', '{}');
    INSERT INTO review_finding VALUES ('round', 'finding', 'valid', 'low', 'summary', 'seat', '[]', NULL);
    INSERT INTO review_finding_judgment VALUES ('round', 'finding', 'judge', 'rules', 'text', 0.5, 1, 'show', 'valid', '[]', 'time');
    INSERT INTO review_finding_pair VALUES ('round', 'finding', 'second', 'exact-same', NULL, 'matcher', 'time');
    INSERT INTO review_finding_identity_run VALUES ('round', 'matcher', 'time', 1);
    INSERT INTO review_legacy_batch VALUES (2, 'later', NULL, NULL, NULL), (1, 'time', NULL, 2, 'later');
    ALTER TABLE review_event ADD COLUMN additive TEXT`);
  const history = open();
  assert.equal(history.readRound("missing"), null);
  const view = history.readRound("round");
  assert.equal(view?.events[0]?.ordinal, 9007199254740993n);
  assert.equal(view?.events[0]?.seat_id, null);
  const event = view?.events[0];
  assert.ok(event);
  assert.equal(Object.hasOwn(event, "additive"), false);
  assert.equal(view?.findings[0]?.finding_id, "finding");
  assert.equal(view?.judgments[0]?.confidence, 0.5);
  assert.equal(view?.pairs[0]?.finding_high, "second");
  assert.equal(view?.identity?.candidate_pair_count, 1n);
  const prefix = ["round"] as const;
  assert.deepEqual(history.readRows("review_finding", prefix).map(({ finding_id }) => finding_id), ["finding"]);
  assert.deepEqual(history.readRows("review_legacy_batch", [1n]).map(({ batch_id }) => batch_id), [1n]);
  writer.exec("UPDATE review_event SET ordinal = 'unexpected'");
  assert.throws(() => history.readRound("round"), { code: "invalid-row" });
});

void test("captures committed WAL and refuses a cold backup without creating sidecars", async (context) => {
  const { directory, history, writer, open } = fixture(context);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  addRound(writer, "in-wal");
  const mainOnly = join(directory, "main-only.db");
  copyFileSync(history, mainOnly);
  const cold = join(directory, "cold.db");
  await backup(writer, cold);
  const before = readFileSync(cold);
  const files = readdirSync(directory);
  assert.throws(() => open(cold), { code: "cold-wal" });
  assert.deepEqual(readdirSync(directory), files);
  assert.deepEqual(readFileSync(cold), before);
  const warm = join(directory, "warm.db");
  copyFileSync(cold, warm);
  for (const [path, expected] of [[warm, "in-wal"], [mainOnly, undefined]] as const) {
    const keeper = new DatabaseSync(path);
    try {
      keeper.prepare("SELECT value FROM store_meta").get();
      const reader = open(path);
      try { assert.equal(reader.readRound("in-wal")?.round.round_key, expected); }
      finally { reader.close(); }
    } finally { keeper.close(); }
  }
});

void test("keeps a single transaction across table reads and closes abandoned iterators", (context) => {
  const { writer, open } = fixture(context);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  addRound(writer, "before");
  addRound(writer, "before-second");
  const history = open();
  const iterator = history.readTransaction((read) => {
    assert.equal(read.readRows("review_round")[0]?.round_key, "before");
    addRound(writer, "after");
    writer.exec("INSERT INTO review_event VALUES ('before', 1, 'seat', NULL, 'ship', '{}')");
    assert.equal(read.readRows("review_event", ["before"]).length, 0);
    const rounds = read.iterateRows("review_round");
    const first = rounds.next();
    assert.ok(!first.done);
    assert.equal(first.value.round_key, "before");
    return rounds;
  });
  assert.equal(writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy, 0);
  assert.throws(() => iterator.next(), { code: "invalid-use" });
  const thenable = { then: (_resolve: unknown, reject: (error: Error) => void) => reject(new Error("late rejection")) };
  assert.throws(() => history.readTransaction(() => thenable), { code: "invalid-use" });
  assert.throws(() => history.readTransaction(() => history.close()), { code: "invalid-use" });
  assert.equal(history.readRound("after")?.round.round_key, "after");
});

void test("a locked history answers busy to a query and to an open", (context) => {
  const { history, writer, open } = fixture(context);
  const exec = Reflect.get(DatabaseSync.prototype, "exec");
  // The opener's timeout is fixed, so shorten it once the connection exists.
  context.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "PRAGMA query_only = ON") exec.call(this, "PRAGMA busy_timeout = 5");
  });
  const reader = open();
  writer.exec("BEGIN EXCLUSIVE");
  const busy = { code: "busy", message: "Review history lock is busy" };
  assert.throws(() => reader.queryRounds({}, "2026-01-01T00:00:00.000Z"), busy);
  assert.throws(() => open(), busy);
  assert.throws(() => readScorecardSnapshot({ databasePath: history, environment: {} }, {}), busy);
  writer.exec("ROLLBACK");
});

void test("review_report returns data with its Markdown and refuses a bad date or an unreadable store", (context) => {
  const { open } = fixture(context);
  const reader = open();
  const store = Object.assign(reader, { write: () => assert.fail("a report never writes") });
  const call = (date: string) => {
    const reply = dispatchReviewHistoryTool({ name: "review_report", arguments: { date } }, store, "2026-12-23T12:00:00.000Z");
    assert.ok(reply.outcome === "tool-result");
    const value = JSON.parse(reply.result.content[0]?.text as string) as { code?: string; date?: string; markdown?: string };
    return { isError: reply.result.isError ?? false, value };
  };
  const { value } = call("2026-12-22");
  assert.equal(value.date, "2026-12-22");
  assert.match(value.markdown ?? "", /^# Review report, 2026-12-22\n/u);
  assert.equal(call("2026-02-30").value.code, "BAD_INPUT");
  reader.close();
  const unreadable = call("2026-12-22");
  assert.deepEqual([unreadable.isError, unreadable.value.code], [true, "STORE_ERROR"]);
});

void test("review_query says when more rounds match than its limit returned", (context) => {
  const { writer, open } = fixture(context);
  loadSql(writer, readFileSync(new URL("./fixtures/scorecard.sql", import.meta.url), "utf8"));
  const store = Object.assign(open(), { write: () => assert.fail("a query never writes") });
  const query = (limit: number) => {
    const reply = dispatchReviewHistoryTool({ name: "review_query", arguments: { limit } }, store);
    assert.ok(reply.outcome === "tool-result");
    const rows = JSON.parse(reply.result.content[0]?.text as string) as { roundKey: string }[];
    return { rounds: new Set(rows.map((row) => row.roundKey)).size, meta: reply.result._meta };
  };
  const { rounds } = query(500);
  assert.ok(rounds > 1);
  assert.deepEqual(query(rounds), { rounds, meta: undefined });
  assert.deepEqual(query(rounds - 1), { rounds: rounds - 1, meta: { moreRoundsMatch: true } });
});

void test("openReviewHistory rejects a file replaced with an id differing only past MAX_SAFE_INTEGER", (context) => {
  const firstId = 6917529027654773621n;
  const secondId = 6917529027654773622n;
  const { history, open } = fixture(context);
  const realHistory = realpathSync(history);
  const nativeStatSync = fs.statSync;
  const nativeFstatSync = fs.fstatSync;
  context.mock.method(fs, "statSync", (...args: Parameters<typeof nativeStatSync>) => {
    const info = nativeStatSync(...args);
    if (args[0] !== realHistory || info === undefined) return info;
    return Object.assign(info, { ino: typeof info.ino === "bigint" ? firstId : Number(firstId) });
  });
  context.mock.method(fs, "fstatSync", (...args: Parameters<typeof nativeFstatSync>) => {
    const info = nativeFstatSync(...args);
    return Object.assign(info, { ino: typeof info.ino === "bigint" ? secondId : Number(secondId) });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => open(history), /Review history file changed during open/u);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
