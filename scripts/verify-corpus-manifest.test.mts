import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_DIFFERENCES, EXIT_VERIFIED } from "./corpus-manifest.mts";
import {

  EXIT_UNOBSERVED,
} from "./verify-corpus-manifest.mts";

type FixtureRun = Readonly<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}>;

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = dirname(scriptsDirectory);
const verifierPath = join(scriptsDirectory, "verify-corpus-manifest.mts");
const fixtureDirectory = join(scriptsDirectory, "__corpus_verify_fixtures__");

async function runFixture(fixtureName: string): Promise<FixtureRun> {
  const fixturePath = join(fixtureDirectory, fixtureName);
  const childProcess = spawn(process.execPath, [verifierPath, "--fixture", fixturePath], {
    cwd: repositoryRoot,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  childProcess.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  childProcess.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  return await new Promise<FixtureRun>((resolveRun, rejectRun) => {
    childProcess.on("error", rejectRun);
    childProcess.on("close", (status, signal) => {
      resolveRun({
        status,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

void test("valid fixture verifies with the engine's success output", async () => {
  const run = await runFixture("valid");

  assert.equal(run.status, EXIT_VERIFIED, run.stderr);
  assert.equal(run.signal, null);
  assert.match(
    run.stdout,
    /^counts missing=0 changed=0 orphan=0 unexpected=0 skipped=0 manifestFiles=1 checkoutFiles=1 declaredFileCount=1\n$/u,
  );
  assert.equal(run.stderr, "");
});

void test("changed-byte fixture names the changed file and preserves the manifest", async () => {
  const manifestPath = join(fixtureDirectory, "changed-byte", "manifest.json");
  const manifestBefore = await readFile(manifestPath, "utf8");
  const run = await runFixture("changed-byte");
  const manifestAfter = await readFile(manifestPath, "utf8");

  assert.equal(run.status, EXIT_DIFFERENCES, run.stderr);
  assert.equal(run.signal, null);
  assert.match(run.stdout, /^CHANGED alpha\.md$/mu);
  assert.match(run.stdout, /counts missing=0 changed=1 orphan=0 /u);
  assert.equal(run.stderr, "");
  assert.equal(manifestAfter, manifestBefore);
});

void test("orphan fixture names the unregistered file", async () => {
  const run = await runFixture("orphan");

  assert.equal(run.status, EXIT_DIFFERENCES, run.stderr);
  assert.equal(run.signal, null);
  assert.match(run.stdout, /^ORPHAN orphan\.md$/mu);
  assert.match(run.stdout, /counts missing=0 changed=0 orphan=1 /u);
  assert.equal(run.stderr, "");
});

void test("unreachable fixture is unobserved with its own result", async () => {
  const run = await runFixture("unreachable");

  assert.equal(run.status, EXIT_UNOBSERVED, run.stdout);
  assert.equal(run.signal, null);
  assert.match(run.stderr, /^UNOBSERVED UNREACHABLE /u);
  assert.doesNotMatch(run.stderr, /verified/u);
  assert.equal(run.stdout, "");
});
