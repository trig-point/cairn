import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import {
  WATCHER_FONT_SIZE_STEP,
  WATCHER_MAX_FONT_SIZE,
  WATCHER_MIN_FONT_SIZE,
  watcherFontSize,
  type PaneGrid,
  type TerminalBox,
} from "../src/features/terminal/watcher-text-fit.ts";

const propertyRunCount = 500;
const candidateSizes = Array.from(
  { length: Math.round((WATCHER_MAX_FONT_SIZE - WATCHER_MIN_FONT_SIZE) / WATCHER_FONT_SIZE_STEP) + 1 },
  (_unused, candidateIndex) => WATCHER_MIN_FONT_SIZE + candidateIndex * WATCHER_FONT_SIZE_STEP,
);

interface GeneratedFit {
  readonly box: TerminalBox;
  readonly pane: PaneGrid;
  /** One measured cell per candidate size, never shrinking, with the pixel rounding a browser adds. */
  readonly cells: readonly TerminalBox[];
}

function cellAt(fit: GeneratedFit, fontSize: number): TerminalBox {
  const cell = fit.cells[candidateSizes.indexOf(fontSize)];
  if (cell === undefined) {
    throw new Error(`no measured cell for ${String(fontSize)}px`);
  }
  return cell;
}

// Scans every candidate from the top and keeps the first whose measured grid fits the box.
function oracleFontSize(fit: GeneratedFit): number {
  for (const fontSize of [...candidateSizes].reverse()) {
    const cell = cellAt(fit, fontSize);
    const measured = cell.width > 0 && cell.height > 0;
    if (measured && fit.pane.columns * cell.width <= fit.box.width && fit.pane.rows * cell.height <= fit.box.height) {
      return fontSize;
    }
  }
  return WATCHER_MIN_FONT_SIZE;
}

const generatedFitArbitrary: fc.Arbitrary<GeneratedFit> = fc.record({
  box: fc.record({ width: fc.integer({ min: 40, max: 4_000 }), height: fc.integer({ min: 40, max: 3_000 }) }),
  pane: fc.record({ columns: fc.integer({ min: 1, max: 400 }), rows: fc.integer({ min: 1, max: 200 }) }),
  widthRatio: fc.double({ min: 0.5, max: 0.7, noNaN: true }),
  heightRatio: fc.double({ min: 1.1, max: 1.4, noNaN: true }),
  roundingSteps: fc.array(fc.boolean(), { minLength: candidateSizes.length, maxLength: candidateSizes.length }),
  // A terminal that xterm has not yet laid out measures a zero cell at every size.
  unrendered: fc.boolean(),
}).map(({ box, pane, widthRatio, heightRatio, roundingSteps, unrendered }) => {
  let previousCell: TerminalBox = { width: 0, height: 0 };
  const cells = candidateSizes.map((fontSize, candidateIndex) => {
    // Whole device pixels, sometimes rounded up, and never smaller than the previous size's cell.
    const round = roundingSteps[candidateIndex] === true ? Math.ceil : Math.floor;
    previousCell = {
      width: Math.max(previousCell.width, round(fontSize * widthRatio * 2) / 2),
      height: Math.max(previousCell.height, round(fontSize * heightRatio)),
    };
    return unrendered ? { width: 0, height: 0 } : previousCell;
  });
  return { box, pane, cells };
});

void test("the watcher text size is the largest size whose measured cells fit the pane's grid in the box", () => {
  fc.assert(
    fc.property(generatedFitArbitrary, (fit) => {
      const fontSize = watcherFontSize({
        box: fit.box,
        pane: fit.pane,
        measureCell: (candidateSize) => cellAt(fit, candidateSize),
      });
      assert.equal(fontSize, oracleFontSize(fit));
    }),
    { numRuns: propertyRunCount },
  );
});
