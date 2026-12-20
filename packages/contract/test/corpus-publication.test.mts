import assert from "node:assert/strict";
import test from "node:test";
import { parseConnectorFrame } from "../src/fleet/uplink-wire.ts";
import { corpusPublicationStateSchema } from "../src/index.ts";

const cleanSample = {
  sampleId: 3,
  sampleAgeMilliseconds: 1_500,
  result: { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 },
};

void test("the evidence reply carries a sample or a named absence, never a derived state", () => {
  const sample = { type: "corpus.publication.state", requestId: "r", canonicalNodeId: "node-canonical", evidence: { kind: "sample", ...cleanSample } };
  assert.equal(corpusPublicationStateSchema.safeParse(sample).success, true);
  const noSample = { type: "corpus.publication.state", requestId: "r", canonicalNodeId: "node-canonical", evidence: { kind: "no-sample", reason: "awaiting-first-report" } };
  assert.equal(corpusPublicationStateSchema.safeParse(noSample).success, true);
  const derived = { type: "corpus.publication.state", requestId: "r", canonicalNodeId: "node-canonical", evidence: { kind: "sample", ...cleanSample, result: { kind: "current" } } };
  assert.equal(corpusPublicationStateSchema.safeParse(derived).success, false);
  const unnamedFailure = { type: "corpus.publication.state", requestId: "r", canonicalNodeId: "node-canonical", evidence: { kind: "sample", ...cleanSample, result: { kind: "failed", reason: "it broke" } } };
  assert.equal(corpusPublicationStateSchema.safeParse(unnamedFailure).success, false);
  const unlabelled = { type: "corpus.publication.state", requestId: "r", evidence: { kind: "sample", ...cleanSample } };
  assert.equal(corpusPublicationStateSchema.safeParse(unlabelled).success, false, "a reply must name the node its evidence is about");
});

void test("a heartbeat carries a valid sample through", () => {
  const frame = parseConnectorFrame(JSON.stringify({
    type: "connector.heartbeat",
    nonce: "8",
    sentAtMilliseconds: 20,
    corpusPublication: cleanSample,
  }));
  assert.deepEqual(frame, {
    type: "connector.heartbeat",
    nonce: "8",
    sentAtMilliseconds: 20,
    corpusPublication: { kind: "sample", sample: cleanSample },
  });
});
