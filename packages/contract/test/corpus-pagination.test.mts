import assert from "node:assert/strict";
import test from "node:test";

import {
  clientMessageSchema,
  serverMessageSchema,
} from "../src/index.ts";

const folderRead = { source: "host-folder", readAt: "2026-09-20T20:00:00.000Z" };

function parsedRecord(result: { success: boolean; data?: unknown }): Record<string, unknown> {
  assert.equal(result.success, true);
  assert.ok(typeof result.data === "object" && result.data !== null);
  return result.data as Record<string, unknown>;
}

void test("generated validators accept correlated cursor pages and reject oversized limits", () => {
  const listPage = clientMessageSchema.safeParse({
    type: "corpus.list",
    requestId: "list-page-2",
    nodeId: "node-a",
    prefix: "guides",
    cursor: "c1_valid-cursor",
    limit: 500,
  });
  const parsedListPage = parsedRecord(listPage);
  assert.equal(parsedListPage.cursor, "c1_valid-cursor");
  assert.equal(parsedListPage.limit, 500);

  const listingPage = serverMessageSchema.safeParse({
    type: "corpus.listing",
    requestId: "list-page-2",
    prefix: "guides",
    cursor: "c1_valid-cursor",
    nextCursor: null,
    documents: [],
    truncated: false,
    ...folderRead,
  });
  const parsedListingPage = parsedRecord(listingPage);
  assert.equal(parsedListingPage.cursor, "c1_valid-cursor");
  assert.equal(parsedListingPage.nextCursor, null);

  const prefixPage = serverMessageSchema.safeParse({
    type: "corpus.prefixListing",
    requestId: "prefix-page-2",
    prefix: "guides",
    cursor: "c1_prefix-cursor",
    nextCursor: null,
    directDocumentCount: 3,
    prefixes: [],
    countsComplete: true,
    truncated: false,
    ...folderRead,
  });
  const parsedPrefixPage = parsedRecord(prefixPage);
  assert.equal(parsedPrefixPage.cursor, "c1_prefix-cursor");
  assert.equal(parsedPrefixPage.nextCursor, null);
  assert.equal(parsedPrefixPage.countsComplete, true);

  assert.equal(clientMessageSchema.safeParse({
    type: "corpus.list",
    requestId: "oversized",
    nodeId: "node-a",
    limit: 501,
  }).success, false);
});
