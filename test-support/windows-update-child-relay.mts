import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import * as runner from "../scripts/host-deploy-runner.mts";
import { readTestTimeout } from "../scripts/run-package-tests.mts";

export async function assertWindowsUpdateChildRelay(context: TestContext): Promise<void> {
  const paths = { owned: await mkdtemp(join(tmpdir(), "cairn-update-child-")) };
  context.after(() => rm(paths.owned, { recursive: true, force: true }));
  const digest = runner.sha256(Buffer.from("child relay fixture"));
  await mkdir(runner.runDir(paths, digest), { recursive: true });

  const json = { skipped: ["cairn.tunnel"] }, stderr = "child diagnostic\n", code = 7;
  const script = `process.stdout.write(${JSON.stringify(JSON.stringify(json) + "\n")}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${String(code)};`;
  const result = await runner.runUpdateChild({ paths, digest }, undefined, process.execPath, ["-e", script], readTestTimeout(undefined, "hangCeilingMs"), {});

  assert.equal(result.timedOut, false);
  assert.equal(result.code, code);
  assert.equal(result.stderr, stderr);
  assert.deepEqual(JSON.parse(result.stdout) as unknown, json);
}
