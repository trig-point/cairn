import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { prepareCli, qualifyCli, reviewCodexStore, reviewMachinePolicy, SeatUnavailable } from "../src/seat-cli-profile.ts";
import type { SeatProcessGate } from "../src/seat-cli-process.ts";
import { readReviewCredentials } from "../src/review-credentials.ts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";

void test("Windows credential readings mark Muse unavailable and keep the CLI roster supported", () => {
  const rows = readReviewCredentials("fixture", "win32", 100, { home: "fixture" });
  assert.deepEqual(Object.fromEntries(rows.map(({ seat, platform, policy }) => [seat, [platform, policy]])), {
    "codex-gpt-6.2-sol": ["supported", "unknown"],
    sonnet: ["supported", "unknown"],
    conventions: ["supported", "unknown"],
    "musewonder-1.0": ["isolation-unqualified", "unavailable"],
  });
});

function codexProfileFixture(context: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-profile-fixture-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"), scratch = join(home, "scratch"), workspace = join(scratch, "workspace");
  const repo = join(root, "checkout"), codex = join(home, ".codex");
  for (const directory of [workspace, repo, codex]) mkdirSync(directory, { recursive: true });
  const auth = join(codex, "auth.json"), lock = join(codex, "auth.lock");
  writeFileSync(auth, "fake authentication");
  writeFileSync(lock, "");
  return { home, scratch, workspace, repo, codex, auth, lock };
}

void test("Windows Codex profile links the live auth and lock outside the checkout", {
  skip: process.platform !== "win32" || fileSymlinkSkip,
}, context => {
  const { home, scratch, workspace, repo, codex, auth, lock } = codexProfileFixture(context);
  const store = reviewCodexStore(home, codex);
  assert.equal(store?.path, auth);
  const profile = prepareCli("codex", process.execPath, "", repo, home, scratch, workspace);
  const config = join(scratch, "codex");
  assert.deepEqual(profile.codexStore, store);
  assert.equal(readlinkSync(join(config, "auth.json")), auth);
  assert.equal(readlinkSync(join(config, "auth.lock")), lock);
  assert.equal(profile.env.TEMP, scratch);
  assert.equal(profile.env.USERPROFILE, join(scratch, "home"));
  assert.equal(reviewMachinePolicy("muse", home), "unavailable");
});

void test("Windows Codex reports missing file symlink permission", { skip: process.platform !== "win32" }, context => {
  const { home, scratch, workspace, repo } = codexProfileFixture(context);
  const denied = context.mock.method(fs, "symlinkSync", () => { throw Object.assign(new Error("Permission denied"), { code: "EPERM" }); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => prepareCli("codex", process.execPath, "", repo, home, scratch, workspace),
      { name: "Error", message: "Codex login requires Windows file symlink permission", axis: "login" });
  } finally {
    denied.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("Windows admitted sign-out refuses the seat without rejecting the preparation gate", {
  skip: process.platform !== "win32",
}, async context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-signed-out-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const command = join(root, "codex.js");
  writeFileSync(command, `
    if (process.argv.includes("--version")) console.log("codex-cli 0.169.1");
    else { console.log("Not logged in"); process.exitCode = 1; }
  `);
  const panel = new AbortController();
  const pids: Array<number | undefined> = [];
  const start: SeatProcessGate = action => Promise.resolve(action(pid => pids.push(pid))).catch(error => {
    panel.abort(error);
    throw error;
  });
  const deadline = Date.now() + 15_000;
  const gate = Object.assign(start, { windowsPreparation: { deadline, unverifiedDrain: () => assert.fail("Job did not drain") } });
  const login: string[] = [];
  const profile = { binary: "codex" as const, command, cwd: root, env: process.env, scratch: root, toolSurface: [],
    review: () => assert.fail("Qualification launched a review") };
  await assert.rejects(qualifyCli(profile, "fixture", deadline, panel.signal, gate, undefined, undefined, reading => login.push(reading.login)), SeatUnavailable);
  assert.deepEqual(login, ["unknown", "unqualified"]);
  assert.equal(panel.signal.aborted, false);
  assert.equal(pids.length, 2);
  assert.ok(pids.every(pid => pid && pid !== process.pid));
});
