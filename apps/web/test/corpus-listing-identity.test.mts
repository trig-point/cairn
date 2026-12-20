#!/usr/bin/env node

import assert from "node:assert/strict";
import test from "node:test";

import { mapCorpusListingEntry, sameParsedDocuments } from "../src/features/corpus/adapters/store-mapping.ts";
import type { ParsedDoc } from "../src/features/corpus/core/index.ts";

const listing = [
  { relativePath: "plans/alpha.md", title: "Alpha", kind: "plan", modifiedAt: "2026-09-21T12:00:00.000Z" },
  { relativePath: "notes/bravo.md", title: "", kind: "notes", modifiedAt: "not a date" },
];

void test("one changed field in any document makes the listing different", () => {
  const base = listing.map(mapCorpusListingEntry);
  // Written out by hand, one row per ParsedDoc field, rather than derived from the type.
  const changes: Array<[string, (doc: ParsedDoc) => ParsedDoc]> = [
    ["path", (doc) => ({ ...doc, path: `${doc.path}.moved` })],
    ["basename", (doc) => ({ ...doc, basename: "renamed.md" })],
    ["h1", (doc) => ({ ...doc, h1: "Retitled" })],
    ["suffix", (doc) => ({ ...doc, suffix: doc.suffix === "plan" ? "notes" : "plan" })],
    ["jiraKeys", (doc) => ({ ...doc, jiraKeys: ["CAI-2137"] })],
    ["mtimeMs", (doc) => ({ ...doc, mtimeMs: doc.mtimeMs + 1 })],
  ];
  assert.deepEqual(
    changes.map(([field]) => field).sort(),
    Object.keys(base[0] ?? {}).sort(),
    "every ParsedDoc field has a change row",
  );
  for (const [field, change] of changes) {
    for (let documentIndex = 0; documentIndex < base.length; documentIndex++) {
      const changed = base.map((doc, changedIndex) => (changedIndex === documentIndex ? change(doc) : doc));
      assert.equal(sameParsedDocuments(base, changed), false, `${field} changed on document ${String(documentIndex)}`);
    }
  }
});

void test("a reordered, shortened or extra-field listing is different", () => {
  const base = listing.map(mapCorpusListingEntry);
  assert.equal(sameParsedDocuments(base, [...base].reverse()), false);
  assert.equal(sameParsedDocuments(base, base.slice(1)), false);
  const withExtraField = base.map((doc) => ({ ...doc, reviewState: "draft" }));
  assert.equal(sameParsedDocuments(base, withExtraField), false);
  assert.equal(sameParsedDocuments(withExtraField, base), false);
});
