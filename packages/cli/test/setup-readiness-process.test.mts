import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureReadinessProgram } from "../src/setup-readiness-runtime.ts";
import { checkSetupReadiness } from "../src/setup-readiness.ts";
import type { ReadinessResult, ReadinessRuntime } from "../src/setup-readiness-spec.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const toolContext = (signal: AbortSignal) => ({ platform: process.platform, architecture: process.arch, environment: process.env, signal });
const captureRuntime = (capture: () => Promise<ReadinessResult>): ReadinessRuntime => ({
  openSsh: () => assert.fail("No OpenSSH check"),
  docker: async () => { await capture(); return assert.fail("Capture must throw"); }, holder: () => assert.fail("No holder check"), installHolder: () => assert.fail("No holder install"),
});

await test("readiness capture non-ENOENT spawn error reads unknown, never absent", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform === "win32" }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-readiness-spawn-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const local = toolContext(new AbortController().signal);
  const capture = () => captureReadinessProgram(local, directory, []);
  await assert.rejects(capture);
  assert.equal((await checkSetupReadiness("docker", local, captureRuntime(capture))).state, "unknown");
});
