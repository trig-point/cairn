import { useLayoutEffect, useRef, type RefObject } from "react";

import { beginLayoutMove } from "../../../shared/layoutSettling.ts";

/**
 * A window this much shorter than the tallest it has been at the same width reads as a soft
 * keyboard. A phone keyboard takes well over this; a browser's address bar collapsing takes less.
 */
const SOFT_KEYBOARD_MIN_HEIGHT_PX = 150;

const COARSE_POINTER_QUERY = "(pointer: coarse)";

/** The window's tallest height at its current width, reset whenever the width changes. */
interface WindowBaseline {
  width: number;
  height: number;
}

function softKeyboardOpen(baseline: WindowBaseline, width: number, height: number): boolean {
  if (width !== baseline.width) {
    baseline.width = width;
    baseline.height = height;
    return false;
  }
  baseline.height = Math.max(baseline.height, height);
  return height < baseline.height - SOFT_KEYBOARD_MIN_HEIGHT_PX;
}

/**
 * The height the page can show. Safari keeps the window's height when its keyboard opens and
 * shrinks only the visual viewport; the scale keeps a pinch zoom from reading as a keyboard.
 */
function visibleHeight(): number {
  const viewport = window.visualViewport;
  return viewport === null || viewport === undefined
    ? window.innerHeight
    : Math.min(window.innerHeight, viewport.height * viewport.scale);
}

/**
 * On a touch screen, holds the page's layout while the soft keyboard is open, so the terminal
 * sends no resize until it closes, in every width range. Where `enabled` (the phone), also gives
 * the pane box the region's height in pixels and keeps it while the keyboard is open or
 * `holdWhile` is true, so the terminal scrolls within the region instead of refitting.
 */
export function usePaneHeightHold(
  regionRef: RefObject<HTMLElement | null>,
  paneRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  holdWhile: boolean,
): void {
  const baselineRef = useRef<WindowBaseline | null>(null);
  // Kept across effect runs, so toggling chat with the keyboard open never ends the hold briefly.
  const endKeyboardHoldRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const region = regionRef.current;
    const pane = paneRef.current;
    if (region === null || pane === null || typeof window.matchMedia !== "function") {
      return undefined;
    }
    baselineRef.current ??= { width: window.innerWidth, height: visibleHeight() };
    const baseline = baselineRef.current;
    const update = (): void => {
      const measuredOpen = softKeyboardOpen(baseline, window.innerWidth, visibleHeight());
      const coarse = window.matchMedia(COARSE_POINTER_QUERY).matches;
      const keyboardOpen = coarse && measuredOpen;
      if (keyboardOpen) {
        endKeyboardHoldRef.current ??= beginLayoutMove();
      } else {
        endKeyboardHoldRef.current?.();
        endKeyboardHoldRef.current = null;
      }
      if (!coarse) {
        region.removeAttribute("data-soft-keyboard");
        pane.style.removeProperty("height");
        return;
      }
      const keyboardOpened = keyboardOpen && region.getAttribute("data-soft-keyboard") !== "open";
      region.setAttribute("data-soft-keyboard", keyboardOpen ? "open" : "closed");
      if (!enabled) {
        pane.style.removeProperty("height");
        return;
      }
      if (!keyboardOpen && !holdWhile) {
        pane.style.height = `${String(region.clientHeight)}px`;
        return;
      }
      if (pane.style.height === "") {
        pane.style.height = `${String(pane.getBoundingClientRect().height)}px`;
      }
      // The newest lines sit at the pane's foot, so they stay above the keyboard.
      const scroller = pane.parentElement;
      if (keyboardOpened && scroller !== null) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(region);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [enabled, holdWhile, paneRef, regionRef]);

  useLayoutEffect(() => {
    const region = regionRef.current;
    const pane = paneRef.current;
    return () => {
      region?.removeAttribute("data-soft-keyboard");
      pane?.style.removeProperty("height");
    };
  }, [enabled, paneRef, regionRef]);

  useLayoutEffect(() => () => {
    endKeyboardHoldRef.current?.();
    endKeyboardHoldRef.current = null;
  }, []);
}
