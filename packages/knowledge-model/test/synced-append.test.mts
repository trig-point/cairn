import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";

import {appendSynced} from "../src/synced-append.ts";

void test("every append flushes the directory entry, so an earlier failed flush is not skipped", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-synced-append-"));
  const filePath = join(temporaryDirectory, "log.jsonl");
  const syncedDirectories: string[] = [];
  let syncCalls = 0;
  const syncDirectory = (directory: string): Promise<void> => {
    syncCalls += 1;
    if (syncCalls === 1) return Promise.reject(new Error("directory flush failed"));
    syncedDirectories.push(directory);
    return Promise.resolve();
  };

  try {
    await assert.rejects(() => appendSynced(filePath, "first\n", syncDirectory), /directory flush failed/u);
    await appendSynced(filePath, "second\n", syncDirectory);

    assert.equal(syncCalls, 2);
    assert.deepEqual(syncedDirectories, [dirname(filePath)]);
    assert.equal(await readFile(filePath, "utf8"), "first\nsecond\n");
  } finally {
    await rm(temporaryDirectory, {recursive: true, force: true});
  }
});
