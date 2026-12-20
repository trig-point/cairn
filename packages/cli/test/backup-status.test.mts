import assert from "node:assert/strict";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { runBackupCommand } from "../src/backup/commands.ts";
import { join } from "node:path";
import test from "node:test";
import { roleLayout } from "../src/backup/format.ts";
import { describeBackupStatus } from "../src/backup/status.ts";
import { writeStatus, type BackupStatus } from "../src/backup/status-file.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS, jobFor, makeSandbox, roleDirectory, writeJob } from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

function statusWith(overrides: Partial<BackupStatus>): BackupStatus {
  return {
    role: "canonical",
    intervalSeconds: 3600,
    lastAttempt: { startedAt: "2026-09-28T10:00:00.000Z", finishedAt: "2026-09-28T10:00:01.000Z", outcome: "pushed", misses: [], commit: "a".repeat(40), excluded: [] },
    lastSuccess: { at: "2026-09-28T10:00:01.000Z", commit: "a".repeat(40), outcome: "pushed" },
    ...overrides,
  };
}

void test("status is healthy only after a verified run within two intervals", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const statusPath = join(roleDirectory(sandbox, "canonical"), "status.json");
  const withinTwoIntervals = new Date("2026-09-28T11:59:00.000Z");

  assert.equal((await describeBackupStatus(jobPath, withinTwoIntervals)).exitCode, 1, "no run yet");
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const lines: string[] = [];
  const exits: string[] = [];
  const pending = runBackupCommand(["status", "--job", jobPath], { environment: {}, platform: process.platform,
    wiring: { nodeProgram: process.execPath, nodeArguments: [], cliEntry: "unused" }, now: () => withinTwoIntervals, clock,
    print: line => lines.push(line), progress: { isTerminal: true, write: text => progress.push(text) },
    phases: { mark: (_label, exit) => { if (exit !== undefined) exits.push(exit); }, end: exit => exits.push(exit) } });
  clock.step(2_100);
  assert.match(progress.join(""), /reading backup status \(2s\)/u);
  assert.equal(await pending, 1);
  assert.deepEqual(lines, (await describeBackupStatus(jobPath, withinTwoIntervals)).lines);
  assert.deepEqual(exits, ["failed"]);
  assert.equal(clock.pendingTimers(), 0);
  await writeStatus(statusPath, statusWith({}));
  assert.equal((await describeBackupStatus(jobPath, withinTwoIntervals)).exitCode, 0);
  assert.equal((await describeBackupStatus(jobPath, new Date("2026-09-28T12:00:02.000Z"))).exitCode, 1, "older than two intervals");
  await writeStatus(statusPath, statusWith({ lastSuccess: null }));
  assert.equal((await describeBackupStatus(jobPath, withinTwoIntervals)).exitCode, 1, "init alone proves no write access");
});

void test("status stays failing while the last attempt missed something, and names each miss", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const failedAttempt = { ...statusWith({}).lastAttempt, outcome: "failed" as const, misses: ["inbox-secret leak.md GitHub personal access token line 3"], commit: null };
  await writeStatus(join(roleDirectory(sandbox, "canonical"), "status.json"), statusWith({ lastAttempt: failedAttempt }));

  const report = await describeBackupStatus(jobPath, new Date("2026-09-28T10:30:00.000Z"));

  assert.equal(report.exitCode, 1);
  assert.ok(report.lines.includes("  missed: inbox-secret leak.md GitHub personal access token line 3"));
});

void test("each role's layout is written out here, independently of the table", () => {
  assert.deepEqual(roleLayout("canonical"), { stores: ["corpus-write-lock.db"], inbox: true });
  assert.deepEqual(roleLayout("app-store"), { stores: ["aidb-hub.db"], inbox: false });
});
