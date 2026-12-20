import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePrivateFixtureDirectory, setFixturePrivacy } from "../../../test-support/fixture-privacy.mts";
import test from "node:test";
import { createBootstrapTemplate } from "@cairn/corpus-core";
import { parseCorpusPending, parseLocalCorpusPending, readCorpusPending, writeCorpusPending, type CorpusPending } from "../src/corpus-pending.ts";

const template = createBootstrapTemplate();
void test("local ownership records require version 3 and complete identity and lock state", () => {
  const local = { version: 3, completed: true, phase: "complete", nodeId: "local-host", root: join(tmpdir(), "local-corpus"), temporary: join(tmpdir(), ".cairn-corpus-local"), device: "1", inode: "2", template, writeLockInitialized: true };
  assert.deepEqual(parseLocalCorpusPending(JSON.stringify(local), template), local);
  const older = { ...record(), version: 2, writeLockInitialized: false };
  assert.throws(() => parseLocalCorpusPending(JSON.stringify(older), template), /CORPUS_OLDER_INSTALL/u);
  for (const invalid of [{ ...older, template: { ...template, files: [] } }, { ...local, version: 2 },{ ...local, remote: "unexpected" }, { ...local, nodeId: undefined }, { ...local, writeLockInitialized: false }, { ...local, phase: "push" }]) assert.throws(() => parseLocalCorpusPending(JSON.stringify(invalid), template), /CORPUS_PENDING_INVALID/u);
});
function record(): CorpusPending {
  return { version: 1, completed: false, phase: "preparation", nodeId: "test-host", remote: "fixture-remote", root: join(tmpdir(), "corpus-final"), temporary: join(tmpdir(), ".cairn-corpus-pending"), device: "1", inode: "2", template, commit: null, tree: null };
}

void test("pending reads distinguish absence, malformed bytes and unsafe files from a valid durable record", async () => {
  const root = await makePrivateFixtureDirectory("cairn-corpus-pending-");
  const path = join(root, "pending.json");
  try {
    assert.equal(await readCorpusPending(path, template), undefined);
    await writeCorpusPending(path, record(), false);
    assert.deepEqual(await readCorpusPending(path, template), record());
    await setFixturePrivacy(path, "file", false);
    await assert.rejects(readCorpusPending(path, template), /CORPUS_PENDING_UNSAFE/u);
    await setFixturePrivacy(path, "file", true);
    await writeFile(path, "{");
    await assert.rejects(readCorpusPending(path, template), SyntaxError);
    await rm(path);
    await mkdir(path);
    await assert.rejects(readCorpusPending(path, template), /CORPUS_PENDING_UNSAFE/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("CAI-2736 A1: versioned initialization markers distinguish legacy, interrupted and completed state", () => {
  const legacy = record();
  const interrupted = { ...legacy, version: 2, writeLockInitialized: false };
  const initialized = { ...legacy, version: 2, writeLockInitialized: true, phase: "config", commit: "a".repeat(40), tree: "b".repeat(40) };
  const completed = { ...initialized, completed: true, phase: "complete" };
  for (const valid of [legacy, interrupted, initialized, completed]) assert.deepEqual(parseCorpusPending(JSON.stringify(valid), template), valid);
  for (const invalid of [
    { ...legacy, writeLockInitialized: false }, { ...legacy, version: 2 },
    { ...interrupted, writeLockInitialized: null }, { ...interrupted, writeLockInitialized: "false" },
    { ...interrupted, writeLockInitialized: true }, { ...completed, writeLockInitialized: false },
  ]) assert.throws(() => parseCorpusPending(JSON.stringify(invalid), template), /CORPUS_PENDING_INVALID/u);
});
