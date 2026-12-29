#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile, writeFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "../support/fixtures.mts";
import type { JourneyHarness } from "../support/harness.mts";
import { journeyCorpusClient } from "../support/corpus-client.mts";

test.use({ corpus: true });

async function promote(harness: JourneyHarness, relativePath: string, requestId: string) {
  const client = harness.client!;
  client.send({ type: "corpus.promote", requestId, nodeId: harness.plane!.members[0]!, stagedRelativePath: `_inbox/${relativePath}` });
  return await client.wait(message => "requestId" in message && message.requestId === requestId, "Promotion did not settle");
}

void test("journey 8: MCP write survives a fresh client and is searchable with explicit empty results @smoke", async ({ harness }) => {
  const writer = journeyCorpusClient(harness);
  await writer.connect();
  const relativePath = "journey-search.md";
  const phrase = "tangerine observatory notebook";
  await writer.call("aidb_write", { relative_path: relativePath, content: `# Journey search\n\n${phrase}\n` });
  assert.match(await readFile(join(harness.corpusRoot, "_inbox", relativePath), "utf8"), /tangerine observatory notebook/u);
  const promoted = await promote(harness, relativePath, "search-promote");
  assert.equal(promoted.type, "corpus.promoted", JSON.stringify(promoted));
  const reader = journeyCorpusClient(harness);
  await reader.connect();
  assert.match(await reader.call("aidb_get", { relative_path: relativePath }), /tangerine observatory notebook/u);
  const hits = await reader.call("aidb_search", { query: phrase });
  assert.ok(hits.includes(relativePath), hits);
  const missing = await reader.call("aidb_search", { query: "xyzunfindable983427" });
  assert.match(missing, /No matches for "xyzunfindable983427"/u);
});

void test("journey 9: inbox promotion removes staging and refuses a conflicting destination without data loss @smoke", async ({ harness }) => {
  const writer = journeyCorpusClient(harness);
  await writer.connect();
  const relativePath = "journey-promote.md";
  await writer.call("aidb_write", { relative_path: relativePath, content: "# Promotion\n\nOriginal staged content.\n" });
  const stagedPath = join(harness.corpusRoot, "_inbox", relativePath);
  const promoted = await promote(harness, relativePath, "promote-clean");
  assert.equal(promoted.type, "corpus.promoted", JSON.stringify(promoted));
  if (promoted.type !== "corpus.promoted") throw new Error("Promotion failed");
  assert.equal(promoted.stagedCleanupFailed, false);
  assert.match(await readFile(join(harness.corpusRoot, relativePath), "utf8"), /Original staged content/u);
  await assert.rejects(access(stagedPath), { code: "ENOENT" });
  harness.client!.send({ type: "corpus.inbox", requestId: "after-promote", nodeId: harness.plane!.members[0]! });
  const listing = await harness.client!.wait(message => "requestId" in message && message.requestId === "after-promote", "Inbox listing missing");
  assert.equal(listing.type, "corpus.inbox.listing", JSON.stringify(listing));
  if (listing.type !== "corpus.inbox.listing") throw new Error("Inbox listing failed");
  assert.equal(listing.entries.some(entry => entry.stagedRelativePath === `_inbox/${relativePath}`), false);
  const conflict = "journey-conflict.md";
  await writer.call("aidb_write", { relative_path: conflict, content: "# Staged contender\n\nKeep staged contender.\n" });
  const stagedConflict = join(harness.corpusRoot, "_inbox", conflict);
  const before = await readFile(stagedConflict, "utf8");
  const liveConflict = join(harness.corpusRoot, conflict);
  const winner = "# Existing winner\n\nKeep existing winner.\n";
  await writeFile(liveConflict, winner);
  const refused = await promote(harness, conflict, "promote-conflict");
  assert.equal(refused.type, "error", JSON.stringify(refused));
  if (refused.type !== "error") throw new Error("Conflicting promotion was not refused");
  assert.equal(refused.corpusInboxRefusal, "collision");
  assert.equal(await readFile(liveConflict, "utf8"), winner);
  assert.equal(await readFile(stagedConflict, "utf8"), before);
});

test.describe("local operator", () => {
  test.use({ passphrase: randomUUID() });

  void test("a local code sign-in promotes and discards staged documents @regression", async ({ harness }) => {
    const writer = journeyCorpusClient(harness);
    await writer.connect();
    const promoted = "local-promote.md", discarded = "local-discard.md";
    for (const relativePath of [promoted, discarded]) {
      await writer.call("aidb_write", { relative_path: relativePath, content: "# Local review\n\nStaged text.\n" });
    }
    assert.equal((await promote(harness, promoted, "local-promote")).type, "corpus.promoted");
    assert.match(await readFile(join(harness.corpusRoot, promoted), "utf8"), /Staged text/u);
    await assert.rejects(access(join(harness.corpusRoot, "_inbox", promoted)), { code: "ENOENT" });
    const client = harness.client!;
    client.send({ type: "corpus.discard", requestId: "local-discard", nodeId: harness.plane!.members[0]!,
      stagedRelativePath: `_inbox/${discarded}` });
    const reply = await client.wait(message => "requestId" in message && message.requestId === "local-discard", "Discard did not settle");
    assert.equal(reply.type, "corpus.discarded", JSON.stringify(reply));
    await assert.rejects(access(join(harness.corpusRoot, "_inbox", discarded)), { code: "ENOENT" });
    await assert.rejects(access(join(harness.corpusRoot, discarded)), { code: "ENOENT" });

    const nodeId = harness.plane!.members[0]!;
    const offered = await client.wait(message => message.type === "agent.feed.status" && message.nodeId === nodeId
      && message.status === "feed-available" && message.corpusApprovalEpoch !== undefined, "Local approval was not offered");
    assert.ok(offered.type === "agent.feed.status" && offered.corpusApprovalEpoch !== undefined);
    const controlEpoch = offered.corpusApprovalEpoch;
    const approval = async (requestId: string, request: Extract<Parameters<typeof client.send>[0], { type: "corpus.approval" }>["request"]) => {
      client.send({ type: "corpus.approval", nodeId, controlEpoch, requestId, request });
      const reply = await client.wait(message => message.type === "corpus.approval.result" && message.requestId === requestId, "Approval did not settle");
      assert.equal(reply.type, "corpus.approval.result");
      assert.equal(reply.result.outcome, "state", JSON.stringify(reply.result));
      return reply.result;
    };
    const { rootId } = await approval("read-approval", { op: "read" });
    const saveOff = randomUUID();
    const saveOn = randomUUID();
    assert.equal((await approval("turn-approval-off", { op: "save", saveId: saveOff, rootId, approvalRequired: false })).approvalRequired, false);
    const direct = "local-direct.md";
    await writer.call("aidb_write", { relative_path: direct, content: "# Local publish\n\nLive text.\n" });
    assert.match(await readFile(join(harness.corpusRoot, direct), "utf8"), /Live text/u);
    assert.equal((await approval("turn-approval-on", { op: "save", saveId: saveOn, rootId, approvalRequired: true })).approvalRequired, true);
    const policyDirectory = dirname(harness.corpusEnvironment!.AIDB_CORPUS_CONFIG!);
    for (const saveId of [saveOff, saveOn]) {
      const audit = JSON.parse(await readFile(join(policyDirectory, `approval-${saveId}.outcome.json`), "utf8")) as { accessIdentity: string };
      assert.equal(audit.accessIdentity, "local operator");
    }
  });
});
