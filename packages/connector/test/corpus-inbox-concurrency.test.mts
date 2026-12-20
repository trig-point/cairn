import assert from "node:assert/strict";
import {access, readFile} from "node:fs/promises";
import {join} from "node:path";
import test from "node:test";
import type {CorpusPromoteActionResult} from "@cairn/contract/fleet";
import {promoteInbox} from "@cairn/corpus-core/inbox-publisher";
import {InProcessCorpusInbox} from "../src/corpus/inbox.ts";
import {canonicalCorpus, sha256} from "./support/canonical-corpus.mts";

void test("(c) a reachable double submit promotes once and returns a typed entry-not-found refusal", async () => {
  const corpus = await canonicalCorpus();
  const previousLockPath = process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
  process.env.CAIRN_CORPUS_WRITE_LOCK_DB = join(corpus.scratch, "lock.db");
  try {
    const relative = "_global/personal/proj/notes.md";
    const original = "# Notes\n\noriginal body\n";
    const proposed = "# Notes\n\nproposed body\n";
    await corpus.putLive(relative, original);
    const stagedPath = await corpus.stage(relative, `---\ninbox_op: update\nupdates_path: ${relative}\nbase_sha256: ${sha256(original)}\n---\n${proposed}`);
    await access(stagedPath);
    const requireStagedGone = () => assert.rejects(access(stagedPath), {code: "ENOENT"});
    await assert.rejects(requireStagedGone(), {code: "ERR_ASSERTION"});
    let releaseEnqueued!: () => void;
    const bothEnqueued = new Promise<void>((resolve) => { releaseEnqueued = resolve; });
    let enqueued = 0;
    const events: string[] = [];
    const inbox = new InProcessCorpusInbox({
      root: corpus.root,
      async promoteEntry(authoringRoot, path, options) {
        enqueued += 1;
        events.push(`enqueued:${enqueued}`);
        if (enqueued === 2) releaseEnqueued();
        await bothEnqueued;
        return promoteInbox(authoringRoot, path, options);
      },
    });
    const payload = {stagedRelativePath: `_inbox/${relative}`, allowWipe: false, researchOverride: null};
    const outcomes = await Promise.allSettled([inbox.promote(payload), inbox.promote(payload)]);
    const results: CorpusPromoteActionResult[] = [];
    for (const outcome of outcomes) {
      if (outcome.status !== "fulfilled") assert.fail(`promotion rejected: ${String(outcome.reason)}`);
      results.push(outcome.value);
    }
    assert.equal(results.filter((result) => result.outcome === "promoted").length, 1);
    const refusal = results.find((result) => result.outcome === "inbox-refused");
    assert.equal(refusal?.refusal, "entry-not-found");
    assert.deepEqual(events, ["enqueued:1", "enqueued:2"]);
    assert.equal(await readFile(join(corpus.root, relative), "utf8"), `---\n\n---\n${proposed}`);
    await requireStagedGone();
  } finally {
    if (previousLockPath === undefined) delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
    else process.env.CAIRN_CORPUS_WRITE_LOCK_DB = previousLockPath;
    await corpus.dispose();
  }
});
