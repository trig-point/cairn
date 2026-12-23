import assert from "node:assert/strict";
import { test } from "node:test";

import {
  daemonCallText,
  deriveTrialHops,
  percentile,
  renderHopTable,
  summarizeHops,
  type ProbeEvent,
} from "../smoke/keystroke-probe/model.mts";

const recordedInputKey: readonly ProbeEvent[] = [
  { kind: "client-send", at: 1000, trial: 0, route: "input", text: "Q", requestId: "input-0" },
  { kind: "daemon-call", at: 1004, repliedAt: 1006, method: "pane.get", paneId: "w1:p1" },
  { kind: "daemon-call", at: 1007, repliedAt: 1012, method: "pane.read", paneId: "w1:p1" },
  { kind: "daemon-call", at: 1015, repliedAt: 1017, method: "pane.send_text", paneId: "w1:p1", text: "Q" },
  { kind: "daemon-frame", at: 1040, text: "\u001b[5;3HQ" },
  { kind: "client-frame", at: 1046, sequence: 7, text: "\u001b[5;3HQ" },
  { kind: "daemon-call", at: 1070, repliedAt: 1074, method: "pane.get", paneId: "w1:p1" },
  { kind: "client-ack", at: 1080, requestId: "input-0", outcome: "accepted" },
];

void test("an input key's hops come from its recorded daemon calls and frames", () => {
  const [trial] = deriveTrialHops(recordedInputKey, "w1:p1");
  assert.deepEqual(trial, {
    trial: 0,
    route: "input",
    text: "Q",
    hops: {
      "sidecar wait": 4,
      "baseline read": 11,
      "send call": 2,
      "pane echo": 25,
      "frame forward": 6,
      "echo confirmation": 63,
      "keystroke to echo": 46,
      "keystroke to ack": 80,
    },
  });
});

void test("a key queued behind the previous key's ack starts its work only after that ack", () => {
  const burst: ProbeEvent[] = [
    { kind: "client-send", at: 0, trial: 0, route: "input", text: "V", requestId: "input-0" },
    { kind: "client-send", at: 10, trial: 1, route: "input", text: "W", requestId: "input-1" },
    { kind: "daemon-call", at: 2, repliedAt: 3, method: "pane.read", paneId: "w1:p1" },
    { kind: "daemon-call", at: 4, repliedAt: 5, method: "pane.send_text", paneId: "w1:p1", text: "V" },
    { kind: "daemon-call", at: 30, repliedAt: 31, method: "pane.read", paneId: "w1:p1" },
    { kind: "client-ack", at: 40, requestId: "input-0", outcome: "accepted" },
    { kind: "daemon-call", at: 42, repliedAt: 43, method: "pane.read", paneId: "w1:p1" },
    { kind: "daemon-call", at: 45, repliedAt: 46, method: "pane.send_text", paneId: "w1:p1", text: "W" },
    { kind: "client-frame", at: 60, sequence: 3, text: "W" },
    { kind: "client-ack", at: 90, requestId: "input-1", outcome: "accepted" },
  ];
  const [, second] = deriveTrialHops(burst, "w1:p1");
  assert.equal(second?.hops["sidecar wait"], 32);
  assert.equal(second?.hops["baseline read"], 3);
  assert.equal(second?.hops["keystroke to echo"], 50);
});

void test("a queued write that reaches the daemon before the previous key's ack keeps its timings", () => {
  const trials = deriveTrialHops([
    { kind: "client-send", at: 0, trial: 0, route: "keystroke", text: "Q", requestId: "keystroke-0" },
    { kind: "client-send", at: 1, trial: 1, route: "keystroke", text: "V", requestId: "keystroke-1" },
    { kind: "daemon-call", at: 2, repliedAt: 3, method: "pane.send_text", paneId: "w1:p1", text: "Q" },
    { kind: "daemon-call", at: 4, repliedAt: 5, method: "pane.send_text", paneId: "w1:p1", text: "V" },
    { kind: "client-ack", at: 8, requestId: "keystroke-0", outcome: "accepted" },
    { kind: "daemon-frame", at: 9, text: "V" },
    { kind: "client-frame", at: 10, sequence: 5, text: "V" },
    { kind: "client-ack", at: 11, requestId: "keystroke-1", outcome: "accepted" },
  ], "w1:p1");
  assert.deepEqual(trials[1]?.hops, {
    "sidecar wait": 3,
    "send call": 1,
    "pane echo": 5,
    "frame forward": 1,
    "keystroke to echo": 9,
    "keystroke to ack": 10,
  });
});

void test("writes are matched to keys in dispatch order when the same text is typed twice", () => {
  const trials = deriveTrialHops([
    { kind: "client-send", at: 0, trial: 0, route: "keystroke", text: "x", requestId: "keystroke-0" },
    { kind: "client-send", at: 1, trial: 1, route: "keystroke", text: "x", requestId: "keystroke-1" },
    { kind: "daemon-call", at: 5, repliedAt: 6, method: "pane.send_text", paneId: "w1:p1", text: "x" },
    { kind: "daemon-call", at: 9, repliedAt: 12, method: "pane.send_text", paneId: "w1:p1", text: "x" },
  ], "w1:p1");
  assert.deepEqual(trials.map((trial) => trial.hops["send call"]), [1, 3]);
  assert.deepEqual(trials.map((trial) => trial.hops["sidecar wait"]), [5, 8]);
});

void test("a hop whose bounding event was never recorded is absent, not zero", () => {
  const [trial] = deriveTrialHops([
    { kind: "client-send", at: 5, trial: 0, route: "input", text: "Z", requestId: "input-0" },
    { kind: "client-frame", at: 50, sequence: 1, text: "Z" },
    { kind: "client-ack", at: 60, requestId: "input-0", outcome: "error", code: "no-lease" },
  ], "w1:p1");
  assert.deepEqual(trial?.hops, { "keystroke to echo": 45 });
});

void test("a keys-route send matches pane.send_keys and has no baseline or confirmation hop", () => {
  const [trial] = deriveTrialHops([
    { kind: "client-send", at: 0, trial: 0, route: "keys", text: "j", requestId: "keys-0" },
    { kind: "daemon-call", at: 3, repliedAt: 5, method: "pane.send_keys", paneId: "w1:p1", text: "j" },
    { kind: "daemon-frame", at: 20, text: "j" },
    { kind: "client-frame", at: 24, sequence: 2, text: "j" },
    { kind: "client-ack", at: 7, requestId: "keys-0", outcome: "accepted" },
  ], "w1:p1");
  assert.deepEqual(trial?.hops, {
    "sidecar wait": 3,
    "send call": 2,
    "pane echo": 17,
    "frame forward": 4,
    "keystroke to echo": 24,
    "keystroke to ack": 7,
  });
});

void test("a keystroke-route send matches pane.send_text and has no baseline or confirmation hop", () => {
  const [trial] = deriveTrialHops([
    { kind: "client-send", at: 0, trial: 0, route: "keystroke", text: "x", requestId: "keystroke-0" },
    { kind: "daemon-call", at: 2, repliedAt: 4, method: "pane.send_text", paneId: "w1:p1", text: "x" },
    { kind: "client-ack", at: 6, requestId: "keystroke-0", outcome: "accepted" },
    { kind: "daemon-frame", at: 15, text: "x" },
    { kind: "client-frame", at: 18, sequence: 4, text: "x" },
  ], "w1:p1");
  assert.deepEqual(trial?.hops, {
    "sidecar wait": 2,
    "send call": 2,
    "pane echo": 13,
    "frame forward": 3,
    "keystroke to echo": 18,
    "keystroke to ack": 6,
  });
});

void test("an echo that arrived before the send is not taken as the key's echo", () => {
  const [trial] = deriveTrialHops([
    { kind: "client-frame", at: 1, sequence: 1, text: "Y" },
    { kind: "client-send", at: 2, trial: 0, route: "input", text: "Y", requestId: "input-0" },
  ], "w1:p1");
  assert.deepEqual(trial?.hops, {});
});

void test("daemon calls on another pane never bound a key's hops", () => {
  const [trial] = deriveTrialHops([
    { kind: "client-send", at: 0, trial: 0, route: "input", text: "Q", requestId: "input-0" },
    { kind: "daemon-call", at: 1, repliedAt: 90, method: "pane.read", paneId: "w9:p4" },
    { kind: "daemon-call", at: 2, repliedAt: 3, method: "agent.list" },
    { kind: "daemon-call", at: 20, repliedAt: 30, method: "pane.read", paneId: "w1:p1" },
    { kind: "daemon-call", at: 31, repliedAt: 33, method: "pane.send_text", paneId: "w9:p4", text: "Q" },
    { kind: "daemon-call", at: 35, repliedAt: 37, method: "pane.send_text", paneId: "w1:p1", text: "Q" },
  ], "w1:p1");
  assert.deepEqual(trial?.hops, { "sidecar wait": 20, "baseline read": 15, "send call": 2 });
});

void test("daemon call text reads send_text text and joins send_keys keys", () => {
  assert.equal(daemonCallText("pane.send_text", { pane_id: "w1:p1", text: "Q" }), "Q");
  assert.equal(daemonCallText("pane.send_keys", { pane_id: "w1:p1", keys: ["j", "x"] }), "jx");
  assert.equal(daemonCallText("pane.send_keys", { keys: ["j", 3] }), undefined);
  assert.equal(daemonCallText("pane.read", { pane_id: "w1:p1" }), undefined);
  assert.equal(daemonCallText("pane.send_text", null), undefined);
});

void test("percentile is nearest rank and null on an empty list", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([7], 0.95), 7);
  assert.equal(percentile([1, 2, 3], 0.5), 2);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  const twenty = Array.from({ length: 20 }, (_unused, index) => index + 1);
  assert.equal(percentile(twenty, 0.95), 19);
  assert.equal(percentile(twenty, 0.5), 10);
});

void test("the summary counts only timed keys and the table names untimed hops", () => {
  const summaries = summarizeHops(deriveTrialHops(recordedInputKey, "w1:p1"));
  const echo = summaries.find((summary) => summary.hop === "keystroke to echo");
  assert.deepEqual(echo, { hop: "keystroke to echo", count: 1, median: 46, p95: 46 });
  const table = renderHopTable("Mac agent, local plane", summarizeHops([]));
  assert.match(table, /^### Mac agent, local plane/u);
  assert.match(table, /\| pane echo \| 0 \| not timed \| not timed \|/u);
});
