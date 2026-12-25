import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  classifyReviewRunWithIdentity, finishReviewRunManifest, parseReviewRunManifest, readReviewRunManifest,
  resolveReviewRunsRoot, writeReviewRunManifest,
} from "../src/review-panel/run-state.ts";

void test("keeps the review run identity through status reads and completion", (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-state-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const runId = "b22f446a-af26-4c20-9d37-21cc6e46046b";
  const directory = join(resolveReviewRunsRoot({ XDG_STATE_HOME: scratch }), runId);
  const path = join(directory, "run.json");
  const startedAt = new Date().toISOString();
  const manifest = {
    runId, repo: "relative-repo", targetBranch: "main", baseRemote: "origin",
    selectedSeatIds: ["qwen3.8-gw"], expectedSeats: 1, startedAt, pid: process.pid,
  };
  assert.equal(readReviewRunManifest(directory).kind, "missing");
  writeReviewRunManifest(directory, manifest);
  const originalBytes = readFileSync(path, "utf8");
  const live = readReviewRunManifest(directory);
  assert.equal(live.kind, "ok");
  assert.deepEqual(live.manifest, manifest);
  const liveStatus = classifyReviewRunWithIdentity(live.manifest);
  assert.equal(liveStatus.displayState, "RUNNING");
  if (process.platform !== "win32") assert.equal(liveStatus.identityUnverified, false);
  assert.deepEqual(
    classifyReviewRunWithIdentity(live.manifest, () => ({ alive: true, startedAt: "unreadable" })),
    { displayState: "RUNNING", identityUnverified: true },
  );
  assert.deepEqual(
    classifyReviewRunWithIdentity(live.manifest, () => ({ alive: true, startedAt: "2099-01-01T00:00:00Z" })),
    { displayState: "CRASHED", identityUnverified: false },
  );
  assert.equal(readFileSync(path, "utf8"), originalBytes);

  finishReviewRunManifest(directory, manifest, "completed", startedAt);
  const terminal = readReviewRunManifest(directory);
  assert.equal(terminal.kind, "ok");
  assert.deepEqual(terminal.manifest, { ...manifest, status: "completed", endedAt: startedAt });
  assert.equal(classifyReviewRunWithIdentity(terminal.manifest).displayState, "COMPLETED");

  writeFileSync(path, "{");
  assert.equal(readReviewRunManifest(directory).kind, "malformed");
  writeReviewRunManifest(directory, manifest);
  assert.deepEqual(readReviewRunManifest(directory), live);
});

void test("an approach run stored with one ticket as text reads as a list of one", () => {
  const stored = { mode: "approach", runId: "approach-old", round: "R2", ticket: "CAI-1", selectedSeatIds: ["codex"], expectedSeats: 1, startedAt: "2026-12-24T11:00:00.000Z", pid: 1 };
  const read = parseReviewRunManifest(JSON.stringify(stored));
  assert.ok(read.kind === "ok" && read.manifest.mode === "approach");
  assert.deepEqual(read.manifest.tickets, ["CAI-1"]);
});

void test("a finished run records its count of complete reviews and leaves an unknown count out", (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "cairn-review-count-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const startedAt = new Date().toISOString();
  const records = ([0, 1, undefined] as const).map((completedReviews, index) => {
    const directory = join(resolveReviewRunsRoot({ XDG_STATE_HOME: scratch }), `run-${index}`);
    const manifest = { runId: `run-${index}`, repo: "relative-repo", targetBranch: "main", baseRemote: "origin",
      selectedSeatIds: ["qwen3.8-gw"], expectedSeats: 1, startedAt, pid: process.pid };
    writeReviewRunManifest(directory, manifest);
    finishReviewRunManifest(directory, manifest, "completed", startedAt, completedReviews);
    const read = readReviewRunManifest(directory);
    assert.equal(read.kind, "ok");
    return [read.manifest.status, read.manifest.completedReviews, "completedReviews" in read.manifest];
  });
  assert.deepEqual(records, [["completed", 0, true], ["completed", 1, true], ["completed", undefined, false]]);
});
