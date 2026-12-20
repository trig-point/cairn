#!/usr/bin/env node
import { ABSENT_DOCKER } from "../test/support/fake-docker.mts";
import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runSetupCommand } from "../src/setup-command.ts";
import { emitHelperRun } from "../src/command-telemetry.ts";

if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) throw new Error("Run on a TTY.");
const repositoryRoot = process.argv[2];
if (repositoryRoot === undefined) throw new Error("Pass the repository root.");
const started = process.hrtime.bigint();
const scratch = await mkdtemp(join(tmpdir(), "cairn-questions-smoke-"));
const environment = { HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config"), XDG_STATE_HOME: join(scratch, "state") };
async function inventory() {
  return Promise.all([".config/cairn", ".local/state/cairn", ".local/share/cairn", "cairn"].map(async (name) => {
    try { await lstat(join(homedir(), name)); return { name, present: true }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { name, present: false }; throw error; }
  }));
}
try {
  const before = await inventory();
  process.stdout.write(`Before: ${JSON.stringify(before)}\nNode: ${process.versions.node}\nTTY: yes\n`);
  const options = { environment, repositoryRoot, steps: [], docker: ABSENT_DOCKER, platform: process.platform, nodeId: "setup-test-host", print: (line: string) => { process.stdout.write(`${line}\n`); } };
  assert.equal(await runSetupCommand([], options), 0);
  assert.equal(await runSetupCommand(["--print-join"], options), 0);
  assert.deepEqual(await inventory(), before);
  process.stdout.write(`After: ${JSON.stringify(await inventory())}\n`);
  process.exitCode = 0;
} finally {
  await rm(scratch, { recursive: true, force: true });
  process.stdout.write("Smoke state removed.\n");
  await emitHelperRun("setup-questions.mts", started, typeof process.exitCode === "number" ? process.exitCode : 1, environment);
}
