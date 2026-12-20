import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import {
  buildBm25Index,
  IncrementalBm25Index,
  scoreBm25,
  type ParsedDoc,
} from "../src/features/corpus/core/index.ts";

const vocabulary = [
  "alpha",
  "bravo",
  "cairn",
  "delta",
  "ember",
  "forest",
  "granite",
  "harbor",
] as const;

type GeneratedDocument = {
  doc: ParsedDoc;
  body: string;
  replaceBody: boolean;
};

type GeneratedQuery = {
  text: string;
  prefixLastToken: boolean;
};

const textArbitrary = fc.array(fc.constantFrom(...vocabulary), {
  minLength: 0,
  maxLength: 12,
}).map((terms) => terms.join(" "));

const generatedDocumentArbitrary = fc.record({
  basenameTerms: fc.array(fc.constantFrom(...vocabulary), {minLength: 1, maxLength: 4}),
  heading: fc.option(textArbitrary, {nil: null}),
  body: textArbitrary,
  replaceBody: fc.boolean(),
});

const corpusArbitrary = fc.array(generatedDocumentArbitrary, {
  minLength: 2,
  maxLength: 60,
}).map((generatedDocuments): GeneratedDocument[] => generatedDocuments.map((generated, documentIndex) => ({
  doc: {
    path: `generated/document-${documentIndex}.md`,
    basename: `${generated.basenameTerms.join("-")}-${documentIndex}.md`,
    h1: generated.heading,
    suffix: "none",
    jiraKeys: [],
    mtimeMs: documentIndex,
  },
  body: generated.body,
  replaceBody: documentIndex === 0 || generated.replaceBody,
})));

const exactQueryArbitrary = fc.array(fc.constantFrom(...vocabulary), {
  minLength: 1,
  maxLength: 4,
}).map((terms): GeneratedQuery => ({
  text: terms.join(" "),
  prefixLastToken: false,
}));

const prefixQueryArbitrary = fc.tuple(
  fc.array(fc.constantFrom(...vocabulary), {minLength: 0, maxLength: 3}),
  fc.constantFrom(...vocabulary),
  fc.nat(),
).map(([leadingTerms, finalTerm, prefixOffset]): GeneratedQuery => ({
  text: [...leadingTerms, finalTerm.slice(0, (prefixOffset % finalTerm.length) + 1)].join(" "),
  prefixLastToken: true,
}));

const querySetArbitrary = fc.tuple(
  fc.array(exactQueryArbitrary, {minLength: 1, maxLength: 6}),
  fc.array(prefixQueryArbitrary, {minLength: 1, maxLength: 6}),
).map(([exactQueries, prefixQueries]) => [
  {text: "ember", prefixLastToken: false},
  ...exactQueries,
  ...prefixQueries,
]);

function assertQueriesAgree(
  incrementalIndex: IncrementalBm25Index,
  oneShotIndex: ReturnType<typeof buildBm25Index>,
  queries: readonly GeneratedQuery[],
): void {
  for (const query of queries) {
    const options = {prefixLastToken: query.prefixLastToken};
    const actual = scoreBm25(incrementalIndex, query.text, options);
    const expected = scoreBm25(oneShotIndex, query.text, options);
    assert.deepEqual(
      actual.map(({doc}) => doc.path),
      expected.map(({doc}) => doc.path),
    );
    assert.equal(actual.length, expected.length);
    for (let resultIndex = 0; resultIndex < actual.length; resultIndex++) {
      assert.ok(
        Math.abs((actual[resultIndex]?.score ?? 0) - (expected[resultIndex]?.score ?? 0)) <= 1e-9,
        `score mismatch for ${query.text} at result ${resultIndex}`,
      );
    }
  }
}

void test("incremental body updates agree with a one-shot BM25 build after every operation", () => {
  fc.assert(fc.property(
    corpusArbitrary,
    fc.array(fc.nat(), {minLength: 60, maxLength: 60}),
    querySetArbitrary,
    (generatedDocuments, arrivalPriorities, queries) => {
      const docs = generatedDocuments.map(({doc}) => doc);
      const arrivalOrder = docs.map((_, documentIndex) => documentIndex).sort(
        (leftIndex, rightIndex) => (
          (arrivalPriorities[leftIndex] ?? 0) - (arrivalPriorities[rightIndex] ?? 0)
          || leftIndex - rightIndex
        ),
      );
      const incrementalIndex = new IncrementalBm25Index(docs);
      const loadedBodies = new Map<string, string>();
      let expectedVersion = 0;
      let operationNumber = 0;

      const addAndCheck = (documentIndex: number, body: string): void => {
        const doc = docs[documentIndex];
        assert.ok(doc !== undefined);
        const previousBody = loadedBodies.get(doc.path);
        incrementalIndex.addBody(documentIndex, body);
        if (previousBody === undefined || previousBody !== body) expectedVersion += 1;
        assert.equal(incrementalIndex.version, expectedVersion);
        loadedBodies.set(doc.path, body);

        const oneShotIndex = buildBm25Index(
          docs,
          (oneShotDoc) => loadedBodies.get(oneShotDoc.path) ?? "",
        );
        const queryOffset = operationNumber % queries.length;
        const stepQueries = [
          queries[0],
          queries[queryOffset],
        ].filter((query): query is GeneratedQuery => query !== undefined);
        assertQueriesAgree(incrementalIndex, oneShotIndex, stepQueries);
        operationNumber += 1;
      };

      for (const documentIndex of arrivalOrder) {
        const generatedDocument = generatedDocuments[documentIndex];
        assert.ok(generatedDocument !== undefined);
        const initialBody = generatedDocument.replaceBody
          ? `${generatedDocument.body} ember`
          : generatedDocument.body;
        addAndCheck(documentIndex, initialBody);
      }

      for (const documentIndex of arrivalOrder) {
        const generatedDocument = generatedDocuments[documentIndex];
        assert.ok(generatedDocument !== undefined);
        if (!generatedDocument.replaceBody) continue;
        addAndCheck(documentIndex, generatedDocument.body);
        addAndCheck(documentIndex, generatedDocument.body);
      }

      const finalIndex = buildBm25Index(
        docs,
        (doc) => generatedDocuments.find(({doc: generatedDoc}) => (
          generatedDoc.path === doc.path
        ))?.body ?? "",
      );
      assertQueriesAgree(incrementalIndex, finalIndex, queries);
    },
  ), {numRuns: 100});
});
