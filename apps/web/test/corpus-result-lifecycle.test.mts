import assert from "node:assert/strict";
import test from "node:test";

import {
  acceptCorpusDocumentPage,
  acceptCorpusPrefixPage,
  failCorpusPrefixTraversal,
  prepareCorpusResultGeneration,
  visibleCorpusResult,
  type CorpusResultRow,
  type RetainedCorpusResult,
} from "../src/features/corpus/result-lifecycle.ts";

const READ_AT = "2026-09-20T20:00:00.000Z";

function row(relativePath: string): CorpusResultRow {
  return {
    relativePath,
    title: relativePath,
    kind: "guide",
    modifiedAt: READ_AT,
  };
}

function retainedResult(...relativePaths: readonly string[]): RetainedCorpusResult {
  return {
    rows: new Map(relativePaths.map((relativePath) => [relativePath, row(relativePath)])),
    readAt: { first: READ_AT, last: READ_AT },
  };
}

void test("a duplicate root page fails before replacing the retained result", () => {
  const retained = retainedResult("retained.md");
  const prepared = prepareCorpusResultGeneration("generation-duplicate", "node-a", retained);
  const terminal = acceptCorpusDocumentPage(prepared, {
    root: true,
    readAt: READ_AT,
    documents: [row("duplicate.md"), row("duplicate.md")],
    nextCursor: null,
  });

  assert.equal(terminal.phase, "terminal");
  assert.equal(terminal.readAt, null);
  assert.deepEqual([...visibleCorpusResult(terminal).rows.keys()], ["retained.md"]);
  assert.deepEqual(terminal.reasons, ["duplicate document path"]);
});

void test("pages read at different times build one listing that keeps its first and last read time", () => {
  const prepared = prepareCorpusResultGeneration("generation-span", "node-a", null);
  const active = acceptCorpusDocumentPage(prepared, {
    root: true,
    readAt: "2026-09-20T20:00:01.000Z",
    documents: [row("first.md")],
    nextCursor: "c1_next",
  });
  const counted = acceptCorpusPrefixPage(active, {
    readAt: "2026-09-20T20:00:00.500Z",
    directDocumentCount: 2,
    prefixes: [],
    nextCursor: null,
    countsComplete: true,
  });
  const terminal = acceptCorpusDocumentPage(counted, {
    root: false,
    readAt: "2026-09-20T20:02:00.000Z",
    documents: [row("written-between-pages.md")],
    nextCursor: null,
  });

  assert.deepEqual(
    { phase: terminal.phase, rows: [...terminal.rows.keys()], readAt: terminal.readAt, reasons: terminal.reasons },
    {
      phase: "terminal",
      rows: ["first.md", "written-between-pages.md"],
      readAt: { first: "2026-09-20T20:00:00.500Z", last: "2026-09-20T20:02:00.000Z" },
      reasons: [],
    },
  );
});

void test("a count failure does not stop healthy document pagination", () => {
  const prepared = prepareCorpusResultGeneration("generation-count-failure", "node-a", null);
  const active = acceptCorpusDocumentPage(prepared, {
    root: true,
    readAt: READ_AT,
    documents: [row("first.md")],
    nextCursor: "c1_next",
  });
  const countFailed = failCorpusPrefixTraversal(active, "directory counts unavailable");
  assert.equal(countFailed.phase, "active");
  assert.equal(countFailed.documentCoverage, "pending");
  assert.equal(countFailed.directoryCounts, "unavailable");

  const terminal = acceptCorpusDocumentPage(countFailed, {
    root: false,
    readAt: READ_AT,
    documents: [row("second.md")],
    nextCursor: null,
  });
  assert.equal(terminal.phase, "terminal");
  assert.equal(terminal.documentCoverage, "complete");
  assert.equal(terminal.directoryCounts, "unavailable");
  assert.deepEqual([...terminal.rows.keys()], ["first.md", "second.md"]);
  assert.deepEqual(terminal.reasons, ["directory counts unavailable"]);
});

void test("prefix updates replace provisional counts by path without hiding document progress", () => {
  const prepared = prepareCorpusResultGeneration("generation-prefix-update", "node-a", null);
  const active = acceptCorpusDocumentPage(prepared, {
    root: true,
    readAt: READ_AT,
    documents: [row("root.md")],
    nextCursor: null,
  });
  const provisional = acceptCorpusPrefixPage(active, {
    readAt: READ_AT,
    directDocumentCount: 1,
    prefixes: [{ relativePath: "large", documentCount: 0, countComplete: false }],
    nextCursor: "c1_counts",
    countsComplete: false,
  });
  assert.deepEqual(provisional.prefixCounts.get("large"), {
    relativePath: "large",
    documentCount: 0,
    countComplete: false,
  });
  assert.equal(provisional.phase, "active");

  const terminal = acceptCorpusPrefixPage(provisional, {
    readAt: READ_AT,
    directDocumentCount: 1,
    prefixes: [{ relativePath: "large", documentCount: 700, countComplete: true }],
    nextCursor: null,
    countsComplete: true,
  });
  assert.deepEqual(terminal.prefixCounts.get("large"), {
    relativePath: "large",
    documentCount: 700,
    countComplete: true,
  });
  assert.equal(terminal.phase, "terminal");
  assert.equal(terminal.documentCoverage, "complete");
  assert.equal(terminal.directoryCounts, "complete");
});
