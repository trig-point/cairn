import { webConfig } from "../../app/config.ts";
import { readStoredInteger, writeStoredInteger, type IntegerStorage } from "../../shared/storedInteger.ts";

// The minimum and default are the text box's height before it could be resized,
// so an operator who never drags the handle keeps the composer as it was.
export const composerHeightBounds = {
  minimum: 40,
  default: 40,
  storedMaximum: 2000,
} as const;

/** The text box may take at most this share of the viewport's height. */
const composerViewportShare = 0.5;

const composerHeightSteps = {
  step: 8,
  largeStep: 32,
} as const;

/** The terminal or chat above the composer keeps at least this much height. */
const minimumTerminalHeight = 160;

export interface ComposerColumnLayout {
  /** The main column's height: everything above it (identity row, question panel) is already outside. */
  readonly columnHeight: number;
  readonly rowGap: number;
  readonly composerHeight: number;
  readonly textBoxHeight: number;
}

/** The tallest text box that leaves the terminal its minimum, given the composer's other rows. */
export function composerLayoutRoom(layout: ComposerColumnLayout): number {
  const composerChrome = layout.composerHeight - layout.textBoxHeight;
  return Math.floor(layout.columnHeight - layout.rowGap - minimumTerminalHeight - composerChrome);
}

export function composerHeightMaximum(
  viewportHeight: number | undefined,
  layoutRoom: number | undefined = undefined,
): number {
  const viewportMaximum = viewportHeight === undefined || !Number.isFinite(viewportHeight)
    ? composerHeightBounds.storedMaximum
    : Math.floor(viewportHeight * composerViewportShare);
  const roomMaximum = layoutRoom === undefined || !Number.isFinite(layoutRoom)
    ? composerHeightBounds.storedMaximum
    : layoutRoom;
  return Math.max(
    composerHeightBounds.minimum,
    Math.min(composerHeightBounds.storedMaximum, viewportMaximum, roomMaximum),
  );
}

export function clampComposerHeight(height: number, maximum: number): number {
  if (!Number.isFinite(height)) {
    return composerHeightBounds.default;
  }
  return Math.min(maximum, Math.max(composerHeightBounds.minimum, Math.round(height)));
}

export function composerHeightKeyDelta(key: string, hasLargeStepModifier: boolean): number | null {
  const stepSize = hasLargeStepModifier ? composerHeightSteps.largeStep : composerHeightSteps.step;
  if (key === "ArrowUp") {
    return stepSize;
  }
  if (key === "ArrowDown") {
    return -stepSize;
  }
  return null;
}

// The handle sits on the composer's top edge, so an upward drag makes the box taller.
export function composerHeightFromDrag(
  startHeight: number,
  startClientY: number,
  currentClientY: number,
  maximum: number,
): number {
  return clampComposerHeight(startHeight + (startClientY - currentClientY), maximum);
}

export function readStoredComposerHeight(storage?: IntegerStorage): number {
  return readStoredInteger(
    webConfig.composerHeightStorageKey,
    { minimum: composerHeightBounds.minimum, maximum: composerHeightBounds.storedMaximum },
    composerHeightBounds.default,
    storage,
  );
}

export function writeComposerHeight(height: number, storage?: IntegerStorage): void {
  writeStoredInteger(webConfig.composerHeightStorageKey, height, storage);
}
