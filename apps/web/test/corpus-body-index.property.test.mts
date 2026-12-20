#!/usr/bin/env node

import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import {
  bodyIndexCoverage,
  bodyIndexFor,
  indexBodySlice,
} from "../src/features/corpus/body-index.ts";
import {
  buildBm25Index,
  scoreBm25,
  tokenize,
  type ParsedDoc,
} from "../src/features/corpus/core/index.ts";



function generatedDoc(documentIndex: number): ParsedDoc {
  return {
    path: `generated/document-${String(documentIndex)}.md`,
    basename: `document-${String(documentIndex)}.md`,
    h1: null,
    suffix: "none",
    jiraKeys: [],
    mtimeMs: documentIndex,
  };
}



// Repeated terms come from a small vocabulary; a body may be replaced, repeated or emptied.

type SliceEvent = { postingUpdates: number; bodies: number };

function observeSlices(run: (slices: SliceEvent[]) => void): void {
  const slices: SliceEvent[] = [];
  const testGlobal = globalThis as typeof globalThis & {
    __CAIRN_BODY_INDEX_TEST_OBSERVER__?: (slice: SliceEvent) => void;
  };
  testGlobal.__CAIRN_BODY_INDEX_TEST_OBSERVER__ = (slice) => {
    slices.push({ ...slice });
  };
  try {
    run(slices);
  } finally {
    delete testGlobal.__CAIRN_BODY_INDEX_TEST_OBSERVER__;
  }
}

const sliceCorpusArbitrary = fc.record({
  bodies: fc.array(
    fc.array(fc.stringMatching(/^[a-z]{1,6}$/u), { minLength: 0, maxLength: 60 }).map((terms) => terms.join(" ")),
    { minLength: 1, maxLength: 60 },
  ),
  budget: fc.integer({ min: 1, max: 120 }),
});

void test("no slice makes more posting updates than its budget unless it holds a single body", () => {
  fc.assert(fc.property(sliceCorpusArbitrary, ({ bodies, budget }) => {
    const docs = bodies.map((_body, documentIndex) => generatedDoc(documentIndex));
    const loadedBodies = new Map(docs.map((doc, documentIndex) => [`/${doc.path}`, bodies[documentIndex] ?? ""]));
    observeSlices((slices) => {
      const bodyIndex = bodyIndexFor(docs, "");
      let remaining = true;
      while (remaining) remaining = indexBodySlice(bodyIndex, loadedBodies, budget);
      for (const slice of slices) {
        assert.ok(
          slice.postingUpdates <= budget || slice.bodies === 1,
          `a slice of ${String(slice.bodies)} bodies made ${String(slice.postingUpdates)} updates over a budget of ${String(budget)}`,
        );
      }
      assert.equal(bodyIndex.indexedBodies.size, docs.length, "every loaded body is indexed once the slices finish");
      const oneShot = buildBm25Index(docs, (doc) => loadedBodies.get(`/${doc.path}`) ?? "");
      for (const query of new Set(bodies.flatMap((body) => tokenize(body)).slice(0, 5))) {
        assert.deepEqual(
          scoreBm25(bodyIndex.index, query).map(({ doc, score }) => [doc.path, score.toFixed(9)]),
          scoreBm25(oneShot, query).map(({ doc, score }) => [doc.path, score.toFixed(9)]),
        );
      }
    });
  }), { numRuns: 150 });
});

void test("a body that changed since indexing is not covered, and its old text still matches until its slice runs", () => {
  const docs = [generatedDoc(0), generatedDoc(1), generatedDoc(2)];
  const bodies = new Map(docs.map((doc) => [`/${doc.path}`, "alpha"]));
  const bodyIndex = bodyIndexFor(docs, "");
  while (indexBodySlice(bodyIndex, bodies));
  assert.deepEqual(bodyIndexCoverage(bodyIndex.getSnapshot(), bodies), { covered: 3, outdated: 0 });

  const changed = new Map(bodies);
  changed.set(`/${docs[0]?.path ?? ""}`, "bravo");
  changed.set(`/${docs[1]?.path ?? ""}`, "bravo");
  assert.deepEqual(bodyIndexCoverage(bodyIndex.getSnapshot(), changed), { covered: 1, outdated: 2 });
  assert.equal(scoreBm25(bodyIndex.index, "alpha").length, 3, "the stale index still matches the old text");

  while (indexBodySlice(bodyIndex, changed));
  assert.deepEqual(bodyIndexCoverage(bodyIndex.getSnapshot(), changed), { covered: 3, outdated: 0 });
  assert.deepEqual(scoreBm25(bodyIndex.index, "alpha").map(({ doc }) => doc.path), [docs[2]?.path]);
  assert.equal(scoreBm25(bodyIndex.index, "bravo").length, 2);
});
