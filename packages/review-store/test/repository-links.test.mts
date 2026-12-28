import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openReviewHistory, openReviewRoundWriter } from "../src/index.ts";
import type { ReviewRoundInput } from "../src/round/index.ts";
import { loadSql } from "./support.mts";

const captured = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
  fixtures: { input: ReviewRoundInput; context: { timestamp: string } }[];
};
const { input, context: { timestamp } } = captured.fixtures[0]!;
const old = "owner/old";
const renamed = "owner/new";
const roundAt = (repo: string, more: Partial<ReviewRoundInput> = {}): ReviewRoundInput => ({ ...input, repo, ...more });
const keyOf = (repo: string, label = input.correlationId) => JSON.stringify([repo, label, input.targetRef]);
const link = (from: string, to: string, githubId = 7) => ({ action: "link" as const, githubId, from, to });

/** A database from before this update, with its reviews already in it. */
function world(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "review-links-"));
  const databasePath = join(directory, "history.db");
  const sql = new DatabaseSync(databasePath);
  loadSql(sql, readFileSync(new URL("./revision-2.sql", import.meta.url), "utf8"), "INSERT INTO store_meta VALUES ('schema_revision', '2')");
  sql.exec("PRAGMA journal_mode = WAL");
  sql.prepare('SELECT COUNT(*) FROM store_meta').get();
  const options = { databasePath, environment: {} };
  const writer = openReviewRoundWriter(options);
  const reader = openReviewHistory(options);
  context.after(() => {
    reader.close();
    writer.close();
    sql.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const record = (round: ReviewRoundInput) => writer.recordRound(round, timestamp);
  const found = (repo: string) => [...new Set(reader.queryRounds({ repo }, timestamp) instanceof Array
    ? (reader.queryRounds({ repo }, timestamp) as { roundKey: string }[]).map((row) => row.roundKey) : [])].sort();
  const stored = () => (sql.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'review_repository_link' ORDER BY name`)
    .all() as { name: string }[]).map(({ name }) => [name, sql.prepare(`SELECT * FROM "${name}"`).all()]);
  return { sql, writer, reader, record, found, stored };
}

void test("a database with reviews reads the same under both names after a link, and forget gives the old answers back", (context) => {
  const { writer, reader, record, found, stored } = world(context);
  assert.equal(record(roundAt(old)).ok, true);
  assert.equal(record(roundAt(old, { correlationId: "second" })).ok, true);
  assert.equal(writer.recordClusterDisposition({ repo: old, clusterKey: "exact:v1:a", action: "campaign" }, timestamp).ok, true);
  const before = stored();
  const oldAnswer = found(old);
  assert.equal(oldAnswer.length, 2);
  assert.deepEqual(found(renamed), []);

  assert.equal(writer.changeRepositoryLink(link(old, renamed)).ok, true);
  assert.deepEqual(found(renamed), oldAnswer);
  assert.deepEqual(found(old), oldAnswer);
  assert.equal(reader.queryDispositions({ repo: renamed }, timestamp).length, 1);
  assert.match(JSON.stringify(reader.queryScorecard({ repo: renamed })), /"rounds"/u);
  assert.deepEqual(stored(), before);

  assert.equal(writer.changeRepositoryLink({ action: "forget", name: old }).ok, true);
  assert.deepEqual(found(renamed), []);
  assert.deepEqual(found(old), oldAnswer);
  assert.deepEqual(stored(), before);
});

for (const [first, second] of [[old, renamed], [renamed, old], ["old", "new"]] as const) {
  void test(`a round filed as ${first} and sent again as ${second} is already recorded`, (context) => {
    const { writer, record, found } = world(context);
    assert.equal(record(roundAt(first)).ok, true);
    writer.changeRepositoryLink(link(old, renamed));
    const again = record(roundAt(second));
    assert.deepEqual(again.ok && [again.status, again.roundKey], ["already_recorded", keyOf(first)]);
    const different = record(roundAt(second, { changedFiles: ["other.ts"] }));
    assert.equal(!different.ok && different.code, "ROUND_CONFLICT");
    assert.deepEqual(found(second), [keyOf(first)]);
  });
}

void test("a correction whose parent has the other name finds it", (context) => {
  const { writer, record, found } = world(context);
  record(roundAt(old));
  writer.changeRepositoryLink(link(old, renamed));
  const correction = roundAt(renamed, { correlationId: "correction", supersedesRoundKey: keyOf(renamed) });
  const written = record(correction);
  assert.deepEqual(written.ok && [written.status, written.supersedesRoundKey], ["recorded", keyOf(old)]);
  assert.deepEqual(found(old), [keyOf(renamed, "correction")]);
  const again = record(correction);
  assert.equal(again.ok && again.status, "already_recorded");
  writer.changeRepositoryLink({ action: "forget", name: old });
  assert.deepEqual(found(old), []);
});

void test("two renames and a rename back read as one history, and forget takes out only the named one", (context) => {
  const { writer, record, found, reader } = world(context);
  record(roundAt("owner/a", { correlationId: "a" }));
  writer.changeRepositoryLink(link("owner/a", "owner/b"));
  record(roundAt("owner/b", { correlationId: "b" }));
  writer.changeRepositoryLink(link("owner/b", "other/c"));
  record(roundAt("other/c", { correlationId: "c" }));
  writer.changeRepositoryLink(link("other/c", "owner/a"));
  for (const name of ["owner/a", "owner/b", "other/c"]) assert.equal(found(name).length, 3, name);
  assert.doesNotMatch(JSON.stringify(reader.queryReport(timestamp.slice(0, 10), timestamp)), /owner\/b|other\/c/u);
  assert.match(JSON.stringify(reader.queryReport(timestamp.slice(0, 10), timestamp)), /owner\/a/u);

  writer.changeRepositoryLink({ action: "forget", name: "owner/b" });
  assert.equal(found("owner/a").length, 2);
  assert.deepEqual(found("owner/b"), [keyOf("owner/b", "b")]);
});

void test("a short name reads every linked name and files under the present full name", (context) => {
  const { writer, record, found, sql } = world(context);
  record(roundAt("owner/old", { correlationId: "a" }));
  record(roundAt("moved/old", { correlationId: "unrelated" }));
  assert.throws(() => found("old"), /ambiguous/u);
  writer.changeRepositoryLink(link("owner/old", "moved/old"));
  writer.changeRepositoryLink(link("moved/old", "moved/new"));
  assert.equal(found("old").length, 2);
  assert.equal(found("new").length, 2);
  const short = record(roundAt("old", { correlationId: "short" }));
  assert.equal(short.ok && sql.prepare("SELECT repo FROM review_round WHERE round_key = ?").get(short.roundKey)?.repo, "moved/new");
});

void test("a name that belongs to another number and a present name are refused with nothing written", (context) => {
  const { writer, sql } = world(context);
  writer.changeRepositoryLink(link(old, renamed));
  const rows = () => sql.prepare("SELECT * FROM review_repository_link").all();
  const before = rows();
  const taken = writer.changeRepositoryLink(link("Owner/NEW", "owner/third", 8));
  assert.equal(!taken.ok && taken.code, "NAME_TAKEN");
  const present = writer.changeRepositoryLink({ action: "forget", name: renamed });
  assert.equal(!present.ok && present.code, "PRESENT_NAME");
  assert.match(taken.ok ? "" : taken.problems.join(), /Owner\/NEW is the present name.*record that repository's rename first/u);
  const former = writer.changeRepositoryLink(link("owner/third", old, 8));
  assert.match(former.ok ? "" : former.problems.join(), /forget owner\/old first/u);
  assert.deepEqual(rows(), before);
});

void test("the host's read carries every link with its number, and an empty list when there is none", (context) => {
  const { writer, reader } = world(context);
  const links = () => reader.queryLastReviews({ pullRequests: [], tickets: [] }).links;
  assert.deepEqual(links(), []);
  assert.equal(writer.changeRepositoryLink(link(old, renamed)).ok, true);
  assert.deepEqual(links(), [{ githubId: 7, present: renamed, first: old, names: [old, renamed] }]);
  assert.equal(writer.changeRepositoryLink({ action: "forget", name: old }).ok, true);
  assert.deepEqual(links(), []);
});
