import assert from "node:assert/strict";
import test from "node:test";
import type { CorpusPublicationResult } from "@cairn/contract";
import type { HeartbeatCorpusPublication } from "@cairn/contract/fleet";
import { derivePublication } from "@cairn/corpus-core/publication";
import { CorpusPublicationStore } from "../src/corpus-publication/store.ts";

const CANONICAL = "canonical";
const CLEAN: CorpusPublicationResult = { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 };
const LAG: CorpusPublicationResult = {
  kind: "lag",
  lagMilliseconds: 90_000,
  basis: "commit-time",
  clockSkew: false,
  pendingPaths: 1,
  uncommittedPaths: 0,
  committedPaths: 1,
  unpublishedCommits: 1,
  remoteOnlyCommits: 0,
  commitCheck: "ahead",
};

function sample(sampleId: number, sampleAgeMilliseconds: number, result: CorpusPublicationResult = CLEAN): HeartbeatCorpusPublication {
  return { kind: "sample", sample: { sampleId, sampleAgeMilliseconds, result } };
}

function storeWithClock() {
  const clock = { now: 1_000_000 };
  const store = new CorpusPublicationStore({ canonicalNodeId: CANONICAL, monotonicNowMilliseconds: () => clock.now });
  return { store, clock };
}

void test("names each absence of a sample", () => {
  assert.deepEqual(new CorpusPublicationStore({ canonicalNodeId: undefined }).publication(), { state: "unknown", reason: "no-canonical-machine-configured" });
  const { store } = storeWithClock();
  assert.deepEqual(store.publication(), { state: "unknown", reason: "canonical-not-connected" });
  const leg = {};
  store.controlLegPromoted(CANONICAL, leg);
  assert.deepEqual(store.publication(), { state: "unknown", reason: "awaiting-first-report" });
  store.heartbeat(CANONICAL, leg, undefined);
  assert.deepEqual(store.publication(), { state: "unknown", reason: "canonical-does-not-report" });
  store.heartbeat(CANONICAL, leg, { kind: "malformed", detail: "bad" });
  assert.deepEqual(store.publication(), { state: "unknown", reason: "report-malformed" });
  store.heartbeat(CANONICAL, leg, sample(1, 0, { kind: "none-yet" }));
  assert.deepEqual(store.publication(), { state: "unknown", reason: "awaiting-first-report" });
});

void test("a sample resent every 2 s for 200 s keeps its first sample time and expires at 180 s", () => {
  const { store, clock } = storeWithClock();
  const leg = {};
  store.controlLegPromoted(CANONICAL, leg);
  const firstAge = 500;
  const sampledAt = clock.now - firstAge;
  for (let elapsed = 0; elapsed <= 200_000; elapsed += 2_000) {
    clock.now = sampledAt + firstAge + elapsed;
    store.heartbeat(CANONICAL, leg, sample(7, clock.now - sampledAt));
    const age = clock.now - sampledAt;
    const state = store.publication();
    assert.deepEqual(state, derivePublication({ kind: "sample", result: CLEAN, ageMilliseconds: age }), `at ${String(age)} ms`);
    assert.equal(state.state === "current", age <= 180_000, `at ${String(age)} ms`);
  }
});

void test("a connector restart deletes the old sample before the new leg's first receipt", () => {
  const { store } = storeWithClock();
  const oldLeg = {};
  store.controlLegPromoted(CANONICAL, oldLeg);
  store.heartbeat(CANONICAL, oldLeg, sample(40, 0, LAG));
  const newLeg = {};
  store.controlLegPromoted(CANONICAL, newLeg);
  assert.deepEqual(store.publication(), { state: "unknown", reason: "awaiting-first-report" });
  store.heartbeat(CANONICAL, newLeg, sample(1, 0));
  assert.deepEqual(store.evidence(), { kind: "sample", sampleId: 1, sampleAgeMilliseconds: 0, result: CLEAN });
  store.legClosed(CANONICAL, oldLeg);
  assert.deepEqual(store.evidence(), { kind: "sample", sampleId: 1, sampleAgeMilliseconds: 0, result: CLEAN });
});
