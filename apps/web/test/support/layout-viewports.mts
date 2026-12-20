import type { LayoutRange } from "../../src/shared/layoutRange.ts";

/** A browser viewport that layout tests and screenshots run at, with the range the shell reads there. */
export interface LayoutViewport {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly range: LayoutRange;
}

/**
 * The published viewports: a Fold cover screen (a regular phone), the Fold inner screen held
 * portrait and landscape, and a desktop window. Layout tests and PR screenshots use these.
 */
export const LAYOUT_VIEWPORTS: readonly LayoutViewport[] = [
  { name: "phone-412x915", width: 412, height: 915, range: "phone" },
  { name: "inner-portrait-984x1092", width: 984, height: 1092, range: "inner" },
  { name: "inner-landscape-1092x984", width: 1092, height: 984, range: "inner" },
  { name: "desktop-1280x900", width: 1280, height: 900, range: "desktop" },
];
