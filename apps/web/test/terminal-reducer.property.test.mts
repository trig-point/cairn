import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";

import {
  createPaneReducerState,
  reducePaneFrame,
  type PaneTerminalFrame,
} from "../src/features/terminal/reducer.ts";

function encodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function concatenateBytes(byteArrays: readonly Uint8Array[]): Uint8Array {
  const totalLength = byteArrays.reduce(
    (currentLength, byteArray) => currentLength + byteArray.byteLength,
    0,
  );
  const combinedBytes = new Uint8Array(totalLength);
  let writeOffset = 0;
  for (const byteArray of byteArrays) {
    combinedBytes.set(byteArray, writeOffset);
    writeOffset += byteArray.byteLength;
  }
  return combinedBytes;
}

function bytesArbitrary(): fc.Arbitrary<Uint8Array> {
  return fc
    .array(fc.integer({ min: 0, max: 255 }), { maxLength: 10 })
    .map((values) => Uint8Array.from(values));
}

function snapshotFrame(epoch: number, bytes: Uint8Array): PaneTerminalFrame {
  return {
    type: "pane.snapshot",
    full: true,
    geometry: { width: 80, height: 24 },
    epochReason: "resubscribe",
    requestId: `attach-${epoch}`,
    paneId: "property-pane",
    epoch,
    sequence: 0,
    truncated: false,
    data: encodeBytes(bytes),
  };
}

function outputFrame(
  epoch: number,
  sequence: number,
  bytes: Uint8Array,
): PaneTerminalFrame {
  return {
    type: "pane.output",
    full: false,
    geometry: { width: 80, height: 24 },
    epochReason: "resubscribe",
    paneId: "property-pane",
    epoch,
    sequence,
    data: encodeBytes(bytes),
  };
}

const propertyCaseArbitrary = fc.record({
  firstSnapshotBytes: bytesArbitrary(),
  firstOutputs: fc.array(bytesArbitrary(), { maxLength: 8 }),
  secondSnapshotBytes: bytesArbitrary(),
  secondOutputs: fc.array(bytesArbitrary(), { maxLength: 8 }),
});

void test("property: replay fences preserve each epoch's authoritative bytes exactly once and in order", () => {
  fc.assert(
    fc.property(propertyCaseArbitrary, (propertyCase) => {
      const firstEpochFrames = [
        snapshotFrame(1, propertyCase.firstSnapshotBytes),
        ...propertyCase.firstOutputs.map((bytes, outputIndex) =>
          outputFrame(1, outputIndex + 1, bytes)),
      ];
      const secondEpochFrames = [
        snapshotFrame(2, propertyCase.secondSnapshotBytes),
        ...propertyCase.secondOutputs.map((bytes, outputIndex) =>
          outputFrame(2, outputIndex + 1, bytes)),
      ];
      const interleavedFrames: PaneTerminalFrame[] = [...firstEpochFrames];
      const unseenEpochOutput = outputFrame(2, 1, Uint8Array.from([240, 241]));
      interleavedFrames.push(unseenEpochOutput);
      interleavedFrames.push(secondEpochFrames[0]!);
      for (const [outputIndex, secondEpochFrame] of secondEpochFrames.slice(1).entries()) {
        const delayedFirstEpochFrame = firstEpochFrames[outputIndex + 1];
        if (delayedFirstEpochFrame !== undefined) {
          interleavedFrames.push(delayedFirstEpochFrame);
        }
        interleavedFrames.push(secondEpochFrame);
        interleavedFrames.push(secondEpochFrame);
      }
      for (const delayedFirstEpochFrame of firstEpochFrames.slice(propertyCase.secondOutputs.length + 1)) {
        interleavedFrames.push(delayedFirstEpochFrame);
      }

      let state = createPaneReducerState("property-pane");
      const writes: Uint8Array[] = [];
      let visibleBytes = new Uint8Array();
      let secondEpochSnapshotAccepted = false;
      for (const frame of interleavedFrames) {
        const previousState = state;
        const reduction = reducePaneFrame(state, frame);
        state = reduction.state;
        if (frame === unseenEpochOutput) {
          assert.equal(reduction.outcome, "protocol-error");
          assert.equal(reduction.state.epoch, previousState.epoch);
          assert.equal(reduction.state.sequence, previousState.sequence);
          assert.equal(reduction.state.sawFullFrameThisEpoch, false);
        }
        if (reduction.outcome === "applied") {
          writes.push(reduction.bytes);
          if (frame.type === "pane.snapshot" && frame.epoch === 2) {
            visibleBytes = new Uint8Array();
            secondEpochSnapshotAccepted = true;
          }
          const combinedBytes = new Uint8Array(visibleBytes.byteLength + reduction.bytes.byteLength);
          combinedBytes.set(visibleBytes, 0);
          combinedBytes.set(reduction.bytes, visibleBytes.byteLength);
          visibleBytes = combinedBytes;
        } else if (reduction.outcome === "protocol-error") {
          assert.equal(reduction.state.epoch, previousState.epoch);
          assert.equal(reduction.state.sequence, previousState.sequence);
        } else {
          assert.equal(reduction.state, previousState);
        }
      }

      assert.equal(secondEpochSnapshotAccepted, true);
      assert.deepEqual(
        visibleBytes,
        concatenateBytes([
          propertyCase.secondSnapshotBytes,
          ...propertyCase.secondOutputs,
        ]),
      );
      assert.equal(
        writes.length,
        firstEpochFrames.length + secondEpochFrames.length,
      );
    }),
    { numRuns: 100 },
  );
});

const frameSequenceArbitrary = fc.array(
  fc.record({
    epoch: fc.integer({ min: 1, max: 4 }),
    sequence: fc.integer({ min: 0, max: 6 }),
    kind: fc.constantFrom("snapshot", "full-output", "diff"),
    bytes: bytesArbitrary(),
  }),
  { minLength: 1, maxLength: 24 },
);

function frameForSpecification(specification: {
  readonly epoch: number;
  readonly sequence: number;
  readonly kind: string;
  readonly bytes: Uint8Array;
}): PaneTerminalFrame {
  if (specification.kind === "snapshot") {
    return snapshotFrame(specification.epoch, specification.bytes);
  }
  const outputFrameForKind = outputFrame(
    specification.epoch,
    specification.sequence,
    specification.bytes,
  );
  return specification.kind === "full-output"
    ? { ...outputFrameForKind, full: true }
    : outputFrameForKind;
}

interface AppliedFrameRecord {
  readonly epoch: number;
  readonly sequence: number;
  readonly full: boolean;
}

// The law is stated over the frames the reducer applied, independently of how it decided to
// apply them: one unbroken chain, each diff on its immediate predecessor inside a baselined epoch.
function assertOneUnbrokenBaselineChain(appliedFrames: readonly AppliedFrameRecord[]): void {
  let chainEpoch: number | undefined;
  let chainSequence = 0;
  for (const appliedFrame of appliedFrames) {
    if (appliedFrame.full) {
      chainEpoch = appliedFrame.epoch;
      chainSequence = appliedFrame.sequence;
      continue;
    }
    assert.equal(
      appliedFrame.epoch,
      chainEpoch,
      "a diff was applied in an epoch that never received a full frame",
    );
    assert.equal(
      appliedFrame.sequence,
      chainSequence + 1,
      "a diff was applied without its immediate predecessor",
    );
    chainSequence = appliedFrame.sequence;
  }
}

void test("property: applied bytes are one unbroken baseline chain over any frame sequence", () => {
  fc.assert(
    fc.property(frameSequenceArbitrary, (frameSpecifications) => {
      let state = createPaneReducerState("property-pane");
      const appliedFrames: AppliedFrameRecord[] = [];

      for (const specification of frameSpecifications) {
        const frame = frameForSpecification(specification);
        const reduction = reducePaneFrame(state, frame);
        if (reduction.outcome === "applied") {
          appliedFrames.push({
            epoch: frame.epoch,
            sequence: frame.sequence,
            full: frame.full,
          });
          assert.equal(reduction.reset, frame.full);
          assert.equal(reduction.state.epoch, frame.epoch);
          assert.equal(reduction.state.sequence, frame.sequence);
        }
        state = reduction.state;
      }

      assertOneUnbrokenBaselineChain(appliedFrames);

      // Without this, the law passes vacuously on a reducer that applies nothing: a full frame is
      // always admissible from a fresh position, and no diff is admissible without one.
      const carriesFullFrame = frameSpecifications.some(
        (specification) => specification.kind !== "diff",
      );
      assert.equal(appliedFrames.length > 0, carriesFullFrame);
    }),
    { numRuns: 300 },
  );
});
