import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { panelRunInput } from "@cairn/contract/review-history-tools";
import { REVIEW_SERVICE_VERSION } from "../src/index.ts";
import { queryPanelRuns, readStoredRun, recordPanelRunWithin } from "../src/panel-runs.ts";
import { REVISION_FIVE_SCHEMA } from "../src/revision-five-schema.ts";
import { loadSql } from "./support.mts";

void test("the service version is semver and the release notes have its heading", () => {
  assert.match(REVIEW_SERVICE_VERSION, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
  const notes = readFileSync(new URL("../../../docs/review-service-release-notes.md", import.meta.url), "utf8");
  assert.ok(notes.includes(`## v${REVIEW_SERVICE_VERSION}`), "release notes heading");
});

void test("a stored panel run keeps the sender's service version and stays unversioned without one", () => {
  const run = (runId: string, reviewServiceVersion?: string) => panelRunInput.parse({
    version: 1, ...(reviewServiceVersion === undefined ? {} : { reviewServiceVersion }), runId, repository: "owner/repo",
    commit: "a".repeat(40), tree: "b".repeat(40), targetBranch: "main", targetCommit: "c".repeat(40), mergeBase: "c".repeat(40),
    changedFiles: ["a.ts"], filesNotInPatch: [], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null,
    brief: { text: "Review it", bytes: 9, sha256: "d".repeat(64) },
    seats: [{ seatId: "codex", askedModel: "model-x", cannotRunHere: false, votes: true, status: "reviewed",
      text: "VERDICT: SHIP", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 5 }],
  });
  assert.throws(() => run("bad-version-run", "v1"));
  const database = new DatabaseSync(":memory:");
  try {
    loadSql(database, REVISION_FIVE_SCHEMA);
    const receivedAt = "2026-01-01T00:01:00.000Z";
    const versioned = run("versioned-run-1", "0.0.9");
    assert.deepEqual(recordPanelRunWithin(database, "machine-1", versioned, receivedAt),
      { ok: true, status: "recorded", runId: "versioned-run-1" });
    assert.equal(readStoredRun(database, "machine-1", "versioned-run-1")?.reviewServiceVersion, "0.0.9");
    const queried = queryPanelRuns(database, { machine: "machine-1", runId: "versioned-run-1" }) as unknown as
      { run: { reviewServiceVersion?: string } | null };
    assert.equal(queried.run?.reviewServiceVersion, "0.0.9");
    assert.deepEqual(recordPanelRunWithin(database, "machine-1", versioned, receivedAt),
      { ok: true, status: "already_recorded", runId: "versioned-run-1" });
    assert.deepEqual(recordPanelRunWithin(database, "machine-1", run("legacy-run-1"), receivedAt),
      { ok: true, status: "recorded", runId: "legacy-run-1" });
    assert.equal(readStoredRun(database, "machine-1", "legacy-run-1")?.reviewServiceVersion, undefined);
    // Resending the legacy run stamped with a version still matches the copy already stored.
    assert.deepEqual(recordPanelRunWithin(database, "machine-1", run("legacy-run-1", "0.0.9"), receivedAt),
      { ok: true, status: "already_recorded", runId: "legacy-run-1" });
    assert.equal(readStoredRun(database, "machine-1", "legacy-run-1")?.reviewServiceVersion, undefined);
  } finally {
    database.close();
  }
});
