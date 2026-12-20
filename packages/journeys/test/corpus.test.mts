#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { test } from "../support/fixtures.mts";
import type { JourneyHarness } from "../support/harness.mts";
import { CorpusClient } from "../support/corpus-client.mts";

test.use({ corpus: true });

async function promote(harness: JourneyHarness, relativePath: string, requestId: string) {
  const client = harness.client!;
  client.send({ type: "corpus.promote", requestId, nodeId: harness.plane!.members[0]!, stagedRelativePath: `_inbox/${relativePath}` });
  return await client.wait(message => "requestId" in message && message.requestId === requestId, "Promotion did not settle");
}

void test("journey 8: MCP write survives a fresh client and is searchable with explicit empty results @smoke", async ({ harness }) => {
  const writer = new CorpusClient(harness, harness.signal);
  await writer.connect();
  const relativePath = "journey-search.md";
  const phrase = "tangerine observatory notebook";
  await writer.call("aidb_write", { relative_path: relativePath, content: `# Journey search\n\n${phrase}\n` });
  assert.match(await readFile(join(harness.corpusRoot, "_inbox", relativePath), "utf8"), /tangerine observatory notebook/u);
  const promoted = await promote(harness, relativePath, "search-promote");
  assert.equal(promoted.type, "corpus.promoted", JSON.stringify(promoted));
  const reader = new CorpusClient(harness, harness.signal);
  await reader.connect();
  assert.match(await reader.call("aidb_get", { relative_path: relativePath }), /tangerine observatory notebook/u);
  const hits = await reader.call("aidb_search", { query: phrase });
  assert.ok(hits.includes(relativePath), hits);
  const missing = await reader.call("aidb_search", { query: "xyzunfindable983427" });
  assert.match(missing, /No matches for "xyzunfindable983427"/u);
});

void test("journey 9: inbox promotion removes staging and refuses a conflicting destination without data loss @smoke", async ({ harness }) => {
  const writer = new CorpusClient(harness, harness.signal);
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
