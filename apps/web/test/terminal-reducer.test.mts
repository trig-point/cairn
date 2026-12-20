import assert from "node:assert/strict";
import test from "node:test";

import {
  type PaneOutputMessage,
  type PaneSnapshotMessage,
} from "@cairn/contract";
import {
  createPaneReducerState,
  reducePaneFrame,
  type PaneReducerState,
} from "../src/features/terminal/reducer.ts";

function encodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function snapshotMessage(
  requestId: string,
  epoch: number,
  data: Uint8Array,
  overrides: Partial<PaneSnapshotMessage> = {},
): PaneSnapshotMessage {
  return {
    type: "pane.snapshot",
    full: true,
    geometry: { width: 80, height: 24 },
    epochReason: "resubscribe",
    requestId,
    paneId: "pane-1",
    epoch,
    sequence: 0,
    truncated: false,
    data: encodeBytes(data),
    ...overrides,
  };
}

// A pane.output defaults to a diff here: the producer sends a full one only to re-baseline.
function outputMessage(
  epoch: number,
  sequence: number,
  data: Uint8Array,
  overrides: Partial<PaneOutputMessage> = {},
): PaneOutputMessage {
  return {
    type: "pane.output",
    full: false,
    geometry: { width: 80, height: 24 },
    epochReason: "resubscribe",
    paneId: "pane-1",
    epoch,
    sequence,
    data: encodeBytes(data),
    ...overrides,
  };
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function baselinedState(): PaneReducerState {
  return reducePaneFrame(
    createPaneReducerState("pane-1"),
    snapshotMessage("attach-1", 1, new TextEncoder().encode("baseline\n")),
  ).state;
}

void test("fences delayed output from the previous epoch after a fresh snapshot", () => {
  let state = createPaneReducerState("pane-1");
  const writes: Uint8Array[] = [];

  const firstSnapshot = reducePaneFrame(
    state,
    snapshotMessage("attach-1", 1, new TextEncoder().encode("old pane\n")),
  );
  state = firstSnapshot.state;
  writes.push(firstSnapshot.bytes);

  const firstOutput = reducePaneFrame(
    state,
    outputMessage(1, 1, new TextEncoder().encode("old output\n")),
  );
  state = firstOutput.state;
  writes.push(firstOutput.bytes);

  const secondSnapshot = reducePaneFrame(
    state,
    snapshotMessage("attach-2", 2, new TextEncoder().encode("fresh pane\n")),
  );
  state = secondSnapshot.state;
  writes.push(secondSnapshot.bytes);

  const delayedOutput = reducePaneFrame(
    state,
    outputMessage(1, 2, new TextEncoder().encode("late stale output\n")),
  );

  assert.equal(delayedOutput.outcome, "ignored");
  assert.equal(delayedOutput.state, state);
  assert.deepEqual(
    writes.map((bytes) => new TextDecoder().decode(bytes)),
    ["old pane\n", "old output\n", "fresh pane\n"],
  );
});

void test("puts a truncated snapshot marker before its raw bytes", () => {
  const state = createPaneReducerState("pane-1");
  const truncationMarker = "history omitted by the server\n";
  const reduction = reducePaneFrame(
    state,
    snapshotMessage("attach-1", 1, Uint8Array.from([0, 255]), {
      truncated: true,
      truncationMarker,
    }),
  );

  assert.deepEqual(
    reduction.bytes,
    Uint8Array.from([
      ...new TextEncoder().encode(truncationMarker),
      0,
      255,
    ]),
  );
});

void test("accepts a full pane.output that re-baselines at a bumped epoch", () => {
  const state = baselinedState();

  const reBaseline = reducePaneFrame(
    state,
    outputMessage(2, 0, new TextEncoder().encode("re-baselined\n"), {
      full: true,
      epochReason: "overflow",
    }),
  );

  assert.equal(reBaseline.outcome, "applied");
  assert.equal(reBaseline.reset, true);
  assert.equal(reBaseline.state.epoch, 2);
  assert.equal(reBaseline.state.sequence, 0);
  assert.equal(reBaseline.state.sawFullFrameThisEpoch, true);
  assert.equal(decodeText(reBaseline.bytes), "re-baselined\n");
});

void test("reports a diff that skips a sequence as a protocol error", () => {
  let state = baselinedState();
  state = reducePaneFrame(
    state,
    outputMessage(1, 1, new TextEncoder().encode("one")),
  ).state;

  const gap = reducePaneFrame(
    state,
    outputMessage(1, 5, new TextEncoder().encode("five")),
  );

  assert.equal(gap.outcome, "protocol-error");
  assert.equal(gap.bytes.byteLength, 0);
  assert.equal(gap.reset, false);
  assert.equal(gap.state.epoch, 1);
  assert.equal(gap.state.sequence, 1);
});

void test("fails a frame that reports itself too large without touching the screen", () => {
  const state = baselinedState();

  const tooLarge = reducePaneFrame(
    state,
    outputMessage(2, 0, new TextEncoder().encode("partial screen"), {
      full: true,
      epochReason: "frame-too-large",
    }),
  );

  assert.equal(tooLarge.outcome, "failed");
  assert.equal(tooLarge.reset, false);
  assert.equal(tooLarge.bytes.byteLength, 0);
  assert.equal(tooLarge.epochReason, "frame-too-large");
  assert.deepEqual(tooLarge.state, state);
});
