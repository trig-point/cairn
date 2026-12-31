import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { panelRunInput } from "@cairn/contract/review-history-tools";
import { createReviewHistory, openReviewHistory, openReviewRoundWriter, REVIEW_SERVICE_VERSION } from "../src/index.ts";
import { queryPanelRuns, readStoredRun, recordPanelRunWithin } from "../src/panel-runs.ts";
import { REVISION_FIVE_SCHEMA } from "../src/revision-five-schema.ts";
import type { ReviewRoundInput } from "../src/round/index.ts";
import { loadSql } from "./support.mts";

const capture = JSON.parse(readFileSync(new URL("./fixtures/old-round-writer.json", import.meta.url), "utf8")) as {
  fixtures: { input: ReviewRoundInput; context: { timestamp: string; repo: string } }[];
};
const recorded = capture.fixtures[0]!;
const roundInput = (more: object = {}): ReviewRoundInput => ({ ...recorded.input, repo: recorded.context.repo, ...more });

function storePath(context: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "review-service-version-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "test.db");
}

void test("the service version is semver and the release notes have its heading", () => {
  assert.match(REVIEW_SERVICE_VERSION, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
  const notes = readFileSync(new URL("../../../docs/review-service-release-notes.md", import.meta.url), "utf8");
  assert.ok(notes.includes(`## v${REVIEW_SERVICE_VERSION}`), "release notes heading");
});

void test("a recorded round persists the service version and queries and the report surface it", (context) => {
  const databasePath = storePath(context);
  createReviewHistory(databasePath);
  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  try {
    const result = writer.recordRound(roundInput(), recorded.context.timestamp);
    assert.equal(result.ok && result.status, "recorded");
  } finally {
    writer.close();
  }
  const sql = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = sql.prepare("SELECT review_service_version FROM review_round").get() as { review_service_version: string };
    assert.equal(row.review_service_version, REVIEW_SERVICE_VERSION);
  } finally {
    sql.close();
  }
  const history = openReviewHistory({ databasePath, environment: {} });
  try {
    const rows = history.queryRounds({}, recorded.context.timestamp) as { reviewServiceVersion?: string }[];
    assert.equal(rows[0]?.reviewServiceVersion, REVIEW_SERVICE_VERSION);
    const report = history.queryReport("2026-11-01", recorded.context.timestamp);
    assert.equal(report.reviewServiceVersion, REVIEW_SERVICE_VERSION);
    assert.ok(report.markdown.includes(`Review service version: ${REVIEW_SERVICE_VERSION}.`));
  } finally {
    history.close();
  }
});

void test("a store from before the version column reads legacy rows without one and upgrades on write", (context) => {
  const databasePath = storePath(context);
  const legacyDdl = REVISION_FIVE_SCHEMA.replace(", review_service_version TEXT)", ")");
  assert.notEqual(legacyDdl, REVISION_FIVE_SCHEMA);
  const seeded = new DatabaseSync(databasePath);
  try {
    loadSql(seeded, legacyDdl);
    seeded.prepare(`INSERT INTO review_round
      (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable, comparability_reason,
        changed_files_json, payload_json)
      VALUES ('legacy-round', 'pr:1', 'owner/repo', 'main@${"a".repeat(40)}', '2026-01-01T00:00:00.000Z', 'claude-code', 0, 'legacy', '[]', '{}')`).run();
    seeded.prepare(`INSERT INTO review_seat
      (round_key, seat_id, outcome_status, verdict, inspected_json, has_inspected_scope, charges_model_quality,
        in_model_hit_rate, excluded_from_integrity, charges_harness)
      VALUES ('legacy-round', 'codex', 'reviewed', 'pass', '[]', 0, 0, 0, 0, 0)`).run();
  } finally {
    seeded.close();
  }
  const readLegacy = (expectColumn: boolean) => {
    const history = openReviewHistory({ databasePath, environment: {} });
    try {
      const stored = history.readTransaction((read) => read.readRows("review_round"));
      const legacy = stored.find((row) => row.round_key === "legacy-round")!;
      assert.equal("review_service_version" in legacy, expectColumn);
      if (expectColumn) assert.equal(legacy.review_service_version, null);
      return history.queryRounds({}, recorded.context.timestamp) as { roundKey: string; reviewServiceVersion?: string }[];
    } finally {
      history.close();
    }
  };
  assert.equal(readLegacy(false).find((row) => row.roundKey === "legacy-round")?.reviewServiceVersion, undefined);

  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  try {
    const result = writer.recordRound(roundInput({ correlationId: "pr:28" }), recorded.context.timestamp);
    assert.equal(result.ok && result.status, "recorded");
  } finally {
    writer.close();
  }
  const rows = readLegacy(true);
  assert.equal(rows.find((row) => row.roundKey === "legacy-round")?.reviewServiceVersion, undefined);
  assert.equal(rows.find((row) => row.roundKey !== "legacy-round")?.reviewServiceVersion, REVIEW_SERVICE_VERSION);
  const sql = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const column = sql.prepare("SELECT review_service_version FROM review_round WHERE round_key = 'legacy-round'").get() as
      { review_service_version: string | null };
    assert.equal(column.review_service_version, null);
  } finally {
    sql.close();
  }
});

void test("a stored panel run carries the service version and a legacy body still matches a resend", () => {
  const run = panelRunInput.parse({
    version: 1, runId: "version-run-1", repository: "owner/repo", commit: "a".repeat(40), tree: "b".repeat(40),
    targetBranch: "main", targetCommit: "c".repeat(40), mergeBase: "c".repeat(40), changedFiles: ["a.ts"],
    filesNotInPatch: [], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null,
    brief: { text: "Review it", bytes: 9, sha256: "d".repeat(64) },
    seats: [{ seatId: "codex", askedModel: "model-x", cannotRunHere: false, votes: true, status: "reviewed",
      text: "VERDICT: SHIP", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 5 }],
  });
  const database = new DatabaseSync(":memory:");
  try {
    loadSql(database, REVISION_FIVE_SCHEMA);
    const receivedAt = "2026-01-01T00:01:00.000Z";
    assert.deepEqual(recordPanelRunWithin(database, "machine-1", run, receivedAt),
      { ok: true, status: "recorded", runId: "version-run-1" });
    assert.equal(readStoredRun(database, "machine-1", "version-run-1")?.reviewServiceVersion, REVIEW_SERVICE_VERSION);
    const queried = queryPanelRuns(database, { machine: "machine-1", runId: "version-run-1" }) as unknown as
      { run: { reviewServiceVersion?: string } | null };
    assert.equal(queried.run?.reviewServiceVersion, REVIEW_SERVICE_VERSION);
    assert.deepEqual(recordPanelRunWithin(database, "machine-1", run, receivedAt),
      { ok: true, status: "already_recorded", runId: "version-run-1" });
    database.prepare("UPDATE review_panel_run SET body_json = json_remove(body_json, '$.reviewServiceVersion')").run();
    assert.equal(readStoredRun(database, "machine-1", "version-run-1")?.reviewServiceVersion, undefined);
    assert.deepEqual(recordPanelRunWithin(database, "machine-1", run, receivedAt),
      { ok: true, status: "already_recorded", runId: "version-run-1" });
  } finally {
    database.close();
  }
});
