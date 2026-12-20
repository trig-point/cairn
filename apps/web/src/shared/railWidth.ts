import { webConfig } from "../app/config.ts";
import { readStoredInteger, writeStoredInteger, type IntegerStorage } from "./storedInteger.ts";

export type RailWidthBand = "narrow" | "middle" | "full";

// The default is the pre-resize rail width, so an operator who never drags the
// handle keeps the layout the fleet rows were designed for.
export const railWidthBounds = {
  minimum: 180,
  default: 300,
  maximum: 560,
} as const;

export const railBandThresholds = {
  middleFrom: 220,
  fullFrom: 280,
} as const;

const railWidthSteps = {
  step: 8,
  largeStep: 32,
} as const;

export type RailWidthStorage = IntegerStorage;

export function clampRailWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return railWidthBounds.default;
  }
  const roundedWidth = Math.round(width);
  if (roundedWidth < railWidthBounds.minimum) {
    return railWidthBounds.minimum;
  }
  if (roundedWidth > railWidthBounds.maximum) {
    return railWidthBounds.maximum;
  }
  return roundedWidth;
}

export function railWidthBand(width: number): RailWidthBand {
  const clampedWidth = clampRailWidth(width);
  if (clampedWidth < railBandThresholds.middleFrom) {
    return "narrow";
  }
  if (clampedWidth < railBandThresholds.fullFrom) {
    return "middle";
  }
  return "full";
}

export function railWidthKeyDelta(key: string, hasLargeStepModifier: boolean): number | null {
  const stepSize = hasLargeStepModifier ? railWidthSteps.largeStep : railWidthSteps.step;
  if (key === "ArrowRight") {
    return stepSize;
  }
  if (key === "ArrowLeft") {
    return -stepSize;
  }
  return null;
}

// The handle sits on the rail's inner edge, so a rightward drag widens the rail.
export function railWidthFromDrag(
  startWidth: number,
  startClientX: number,
  currentClientX: number,
): number {
  return clampRailWidth(startWidth + (currentClientX - startClientX));
}

/** Which way a drag on the resize handle went: undecided, across (resize) or along (scroll the rail). */
export type RailDragAxis = "pending" | "across" | "along";

/** How far a finger moves, in CSS px, before its drag counts as a resize or a scroll. */
const railTouchAxisSlop = 8;

export interface RailDragStart {
  readonly width: number;
  /** The rail's scroll offset at the start; null when the rail cannot scroll, so the drag only resizes. */
  readonly scrollTop: number | null;
}

export interface RailDragStep {
  readonly axis: RailDragAxis;
  /** The rail width to set, or null to leave it. */
  readonly width: number | null;
  /** The rail scroll offset to set, or null to leave it. */
  readonly scrollTop: number | null;
}

/**
 * One move of a drag on the resize handle, measured from where it started. A pending drag resolves
 * once, at the first move at least the slop away: along when the vertical distance is larger,
 * across otherwise, so an exact diagonal resizes. Nothing changes until it resolves.
 */
export function railDragStep(
  start: RailDragStart,
  axis: RailDragAxis,
  acrossDistance: number,
  alongDistance: number,
): RailDragStep {
  let resolvedAxis = axis;
  if (resolvedAxis === "pending") {
    if (Math.max(Math.abs(acrossDistance), Math.abs(alongDistance)) < railTouchAxisSlop) {
      return { axis: "pending", width: null, scrollTop: null };
    }
    resolvedAxis = Math.abs(alongDistance) > Math.abs(acrossDistance) && start.scrollTop !== null ? "along" : "across";
  }
  if (resolvedAxis === "along" && start.scrollTop !== null) {
    return { axis: "along", width: null, scrollTop: start.scrollTop - alongDistance };
  }
  return { axis: "across", width: railWidthFromDrag(start.width, 0, acrossDistance), scrollTop: null };
}

export function readStoredRailWidth(storage?: RailWidthStorage): number {
  return readStoredInteger(webConfig.railWidthStorageKey, railWidthBounds, railWidthBounds.default, storage);
}

export function writeRailWidth(width: number, storage?: RailWidthStorage): void {
  writeStoredInteger(webConfig.railWidthStorageKey, clampRailWidth(width), storage);
}
