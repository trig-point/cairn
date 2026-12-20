import { useSyncExternalStore } from "react";

/** The window width ranges the shell lays out for: a phone, a foldable's inner screen, and a desktop. */
export type LayoutRange = "phone" | "inner" | "desktop";

/**
 * Range edges in CSS px. A phone is narrower than `innerMin`; the inner screen runs from
 * `innerMin` to `innerMax` inclusive; a desktop is wider than `innerMax`.
 */
const layoutRangeBounds = {
  innerMin: 640,
  innerMax: 1180,
} as const;

/**
 * The media queries `useLayoutRange` matches. Range syntax keeps fractional widths such as 639.5
 * in the phone range, with no gap between ranges. Styles key off `data-layout-range`, not these.
 */
const layoutRangeMediaQueries = {
  phone: `(width < ${String(layoutRangeBounds.innerMin)}px)`,
  desktop: `(width > ${String(layoutRangeBounds.innerMax)}px)`,
} as const;

function readLayoutRange(): LayoutRange {
  if (window.matchMedia(layoutRangeMediaQueries.phone).matches) {
    return "phone";
  }
  return window.matchMedia(layoutRangeMediaQueries.desktop).matches ? "desktop" : "inner";
}

function subscribeToLayoutRange(onChange: () => void): () => void {
  const queries = [
    window.matchMedia(layoutRangeMediaQueries.phone),
    window.matchMedia(layoutRangeMediaQueries.desktop),
  ];
  for (const query of queries) {
    query.addEventListener("change", onChange);
  }
  return () => {
    for (const query of queries) {
      query.removeEventListener("change", onChange);
    }
  };
}

// Server rendering has no window to measure, so it renders the desktop layout.
function serverLayoutRange(): LayoutRange {
  return "desktop";
}

/** The current window width range, updated as the window or a foldable's screen changes size. */
export function useLayoutRange(): LayoutRange {
  return useSyncExternalStore(subscribeToLayoutRange, readLayoutRange, serverLayoutRange);
}
