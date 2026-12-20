import assert from "node:assert/strict";
import {  existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {  tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ensureCacheDir, gateEnvironment } from "./turbo-cache-dir.mts";


// Named for what it checks: the cases above pin exact absolute paths, to catch resolvers that vary
// by checkout. This one only rules out lane identity.

void test("a usable directory is reported with no warning", () => {
  const scratchDir = mkdtempSync(join(tmpdir(), "cairn-cache-ok-"));
  try {
    const target = join(scratchDir, "cairn-turbo");
    assert.deepEqual(ensureCacheDir(target), { cacheDir: target, warning: undefined });
    assert.equal(existsSync(target), true);
  } finally {
    rmSync(scratchDir, { force: true, recursive: true });
  }
});

// Against the real filesystem rather than an injected throw: a regular file sitting where the cache
// directory belongs is the failure a developer actually hits, and only a real mkdir reports ENOTDIR.
void test("a cache path blocked by a regular file degrades instead of aborting the gate", () => {
  const scratchDir = mkdtempSync(join(tmpdir(), "cairn-cache-blocked-"));
  try {
    const blocker = join(scratchDir, "blocker");
    writeFileSync(blocker, "not a directory");
    const outcome = ensureCacheDir(join(blocker, "cairn-turbo"));
    assert.equal(outcome.cacheDir, undefined);
    assert.match(outcome.warning ?? "", /shared cache unavailable/u);
    assert.match(outcome.warning ?? "", /running the gate without it/u);
  } finally {
    rmSync(scratchDir, { force: true, recursive: true });
  }
});


// The regression a unit test could not have found: the bad path usually arrives through
// TURBO_CACHE_DIR, so declining to set it still hands turbo the broken value by inheritance.
void test("an unusable cache unsets TURBO_CACHE_DIR rather than leaving the broken value inherited", () => {
  const gateEnv = gateEnvironment({ TURBO_CACHE_DIR: "/blocked/path", PATH: "/usr/bin" }, undefined);
  assert.equal("TURBO_CACHE_DIR" in gateEnv, false);
  assert.equal(gateEnv["PATH"], "/usr/bin");
});
