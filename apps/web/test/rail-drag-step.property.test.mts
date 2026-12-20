import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { railDragStep, type RailDragAxis, type RailDragStart, type RailDragStep } from "../src/shared/railWidth.ts";

// The law is written out here, independently of railWidth.ts: an 8 px slop, a 180 to 560 px rail.
const narrowest = 180;
const widest = 560;
const propertyRunCount = 300;

function expectedWidth(startWidth: number, across: number): number {
  return Math.min(widest, Math.max(narrowest, Math.round(startWidth + across)));
}

/** Distances cluster on the slop boundary, where an off-by-one would show. */
const distance = fc.oneof(
  { arbitrary: fc.integer({ min: -9, max: 9 }), weight: 3 },
  { arbitrary: fc.integer({ min: -400, max: 400 }), weight: 1 },
);
const move = fc.record({ across: distance, along: distance });
const moves = fc.array(move, { minLength: 1, maxLength: 12 });
const dragStart = fc.record({
  width: fc.integer({ min: narrowest, max: widest }),
  scrollTop: fc.option(fc.integer({ min: 0, max: 2_000 }), { nil: null }),
});

interface Move {
  readonly across: number;
  readonly along: number;
}

/** Each move of the path paired with the step the drag took for it. */
function runDrag(start: RailDragStart, firstAxis: RailDragAxis, path: readonly Move[]): { move: Move; step: RailDragStep }[] {
  let axis = firstAxis;
  return path.map((move) => {
    const step = railDragStep(start, axis, move.across, move.along);
    axis = step.axis;
    return { move, step };
  });
}

void test("the first move decides the axis by the written table", () => {
  const scrollable = { width: 300, scrollTop: 100 };
  const table: readonly (readonly [number, number, RailDragAxis])[] = [
    [7, 0, "pending"],
    [8, 0, "across"],
    [9, 0, "across"],
    [0, 7, "pending"],
    [0, 8, "along"],
    [7, 7, "pending"],
    [8, 8, "across"],
    [9, 9, "across"],
    [3, 9, "along"],
    [20, -20, "across"],
    [-8, 0, "across"],
    [0, -8, "along"],
  ];
  const observed = table.map(([across, along]) => [across, along, railDragStep(scrollable, "pending", across, along).axis]);
  assert.deepEqual(observed, table);
  assert.equal(railDragStep({ width: 300, scrollTop: null }, "pending", 0, 8).axis, "across", "a rail that cannot scroll resizes");
});

void test("once across, the width follows the clamped distance and the scroll never moves; once along, the scroll follows and the width never moves", () => {
  fc.assert(fc.property(dragStart, moves, (start, path) => {
    for (const { move, step } of runDrag(start, "pending", path)) {
      if (step.axis === "across") {
        assert.deepEqual(step, { axis: "across", width: expectedWidth(start.width, move.across), scrollTop: null });
      }
      if (step.axis === "along") {
        assert.ok(start.scrollTop !== null, "a drag resolves along only on a rail that can scroll");
        assert.deepEqual(step, { axis: "along", width: null, scrollTop: start.scrollTop - move.along });
      }
    }
  }), { numRuns: propertyRunCount });
});
