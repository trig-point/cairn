import assert from "node:assert/strict";
import test from "node:test";

import {
  FORGET_KIND_WORDS,
  ForgetStateStore,
  forgetRecordForOccurrence,
  machineOffersForget,
  renderedForgetState,
} from "../src/features/forget/state.ts";

// Each kind's operator wording written out by hand, so a wrong or missing row in the table is red.
const expectedWords = [
  ["pane_closed", "pane closed"],
  ["record_dropped", "record dropped"],
  ["unknown_agent", "unknown agent"],
  ["no_leg", "machine not connected"],
  ["live_agent", "agent is running, use Kill"],
  ["record_kept", "pane closed, record kept"],
] as const;

const target = {
  nodeId: "office-mac",
  agentId: "term_65c2ae3553e3fb4",
  occurrenceId: "occurrence-1",
  paneId: "w1TT:p1",
  agentName: "cai1872-strand-droid",
} as const;

void test("the forget words table covers every result kind and nothing else", () => {
  assert.deepEqual(Object.entries(FORGET_KIND_WORDS), expectedWords);
});

void test("an advertising machine enables Forget until a request is in flight", () => {
  const store = new ForgetStateStore();
  assert.deepEqual(renderedForgetState(store.get(target.agentId), true), {
    canForget: true,
    busy: false,
    notice: null,
  });

  assert.equal(store.begin({ ...target, requestId: "forget-1" }), true);
  assert.equal(store.begin({ ...target, requestId: "forget-2" }), false, "one forget at a time");
  assert.deepEqual(renderedForgetState(store.get(target.agentId), true), {
    canForget: false,
    busy: true,
    notice: null,
  });
});

void test("a machine that was not connected may be tried again; a closed pane may not", () => {
  const retryable = new ForgetStateStore();
  retryable.begin({ ...target, requestId: "forget-1" });
  retryable.receive({ type: "agent.forget.result", requestId: "forget-1", nodeId: target.nodeId, agentId: target.agentId, occurrenceId: target.occurrenceId, kind: "no_leg" });
  assert.equal(renderedForgetState(retryable.get(target.agentId), true).canForget, true);

  const settled = new ForgetStateStore();
  settled.begin({ ...target, requestId: "forget-1" });
  settled.receive({ type: "agent.forget.result", requestId: "forget-1", nodeId: target.nodeId, agentId: target.agentId, occurrenceId: target.occurrenceId, kind: "pane_closed" });
  assert.equal(renderedForgetState(settled.get(target.agentId), true).canForget, false);
});

void test("an error for the forget's request fails it with the sidecar's message and allows a retry", () => {
  const store = new ForgetStateStore();
  store.begin({ ...target, requestId: "forget-1" });
  assert.equal(store.receive({
    type: "error",
    requestId: "forget-1",
    code: "internal",
    message: "Forget of agent term_65c2ae3553e3fb4 was refused: stale-fence",
  }), true);
  const rendered = renderedForgetState(store.get(target.agentId), true);
  assert.equal(rendered.canForget, true);
  assert.match(rendered.notice ?? "", /^Forget failed: /u);
});

void test("a lost connection fails an in-flight forget rather than leaving it busy", () => {
  const store = new ForgetStateStore();
  store.begin({ ...target, requestId: "forget-1" });
  store.markConnectionLost();
  const rendered = renderedForgetState(store.get(target.agentId), true);
  assert.equal(rendered.busy, false);
  assert.equal(rendered.canForget, true);
});

void test("Forget is offered only by a machine whose snapshot advertises agent.forget", () => {
  const olderSidecar = { actionCapabilities: ["pane.close", "pane.keys", "pane.resize"] };
  const noCapabilityList = {};
  const currentSidecar = { actionCapabilities: ["pane.close", "agent.forget"] };
  assert.equal(machineOffersForget(olderSidecar), false);
  assert.equal(machineOffersForget(noCapabilityList), false);
  assert.equal(machineOffersForget(undefined), false);
  assert.equal(machineOffersForget(currentSidecar), true);
});

void test("a settled forget for an earlier launch does not reach the stuck row of a newer one", () => {
  const store = new ForgetStateStore();
  store.begin({ ...target, requestId: "forget-1" });
  store.receive({
    type: "agent.forget.result",
    requestId: "forget-1",
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    kind: "pane_closed",
  });
  const record = store.get(target.agentId);

  assert.deepEqual(
    renderedForgetState(forgetRecordForOccurrence(record, "occurrence-2"), true),
    { canForget: true, busy: false, notice: null },
  );
  assert.equal(renderedForgetState(forgetRecordForOccurrence(record, "occurrence-1"), true).notice, "pane closed");
});
