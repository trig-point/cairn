import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
  type TransitionEvent,
} from "react";

import { beginLayoutMove } from "../layoutSettling.ts";

export const stripMotionDurationMs = 180;
// Ends the move if the transition never reports back (a hidden tab, a style that stopped it).
const stripMotionFallbackMs = stripMotionDurationMs + 150;

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";

function subscribeToReducedMotion(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener("change", onChange);
  return () => {
    query.removeEventListener("change", onChange);
  };
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(reducedMotionQuery).matches;
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeToReducedMotion, prefersReducedMotion, () => false);
}

/** "open" and "closed" are at rest; the other two are mid-transition. */
type StripMotionState = "closed" | "opening" | "open" | "closing";

export interface StripMotion {
  readonly rendered: boolean;
  readonly expanded: boolean;
  readonly state: StripMotionState;
  readonly onTransitionEnd: (event: TransitionEvent<HTMLElement>) => void;
}

/**
 * Mounts the strip collapsed and then expands it, and collapses it before unmounting, so its
 * height and opacity ease both ways. The move is marked on the page for the terminal fit.
 */
export function useStripMotion(
  visible: boolean,
  reducedMotion: boolean,
  motionElement: RefObject<HTMLElement | null>,
  beforeMove: () => void,
): StripMotion {
  const [rendered, setRendered] = useState(visible);
  const [expanded, setExpanded] = useState(visible);
  const [moving, setMoving] = useState(false);
  const endMove = useRef<(() => void) | null>(null);

  const finishMove = useCallback(() => {
    endMove.current?.();
    endMove.current = null;
  }, []);

  const settle = useCallback((settledExpanded: boolean) => {
    finishMove();
    setMoving(false);
    if (!settledExpanded) {
      setRendered(false);
    }
  }, [finishMove]);

  useLayoutEffect(() => {
    if (reducedMotion) {
      if (rendered !== visible || expanded !== visible || moving) {
        beforeMove();
        finishMove();
        setMoving(false);
        setRendered(visible);
        setExpanded(visible);
      }
      return;
    }
    if (visible && !rendered) {
      beforeMove();
      setRendered(true);
      return;
    }
    if (visible === expanded) {
      if (!visible && rendered && !moving) {
        setRendered(false);
      }
      return;
    }
    beforeMove();
    // Reading layout commits the collapsed start, so the change below runs as a transition.
    motionElement.current?.getBoundingClientRect();
    finishMove();
    endMove.current = beginLayoutMove();
    setMoving(true);
    setExpanded(visible);
  }, [beforeMove, expanded, finishMove, motionElement, moving, reducedMotion, rendered, visible]);

  useEffect(() => {
    if (!moving) {
      return undefined;
    }
    const handle = setTimeout(() => settle(expanded), stripMotionFallbackMs);
    return () => {
      clearTimeout(handle);
    };
  }, [expanded, moving, settle]);

  useEffect(() => finishMove, [finishMove]);

  const onTransitionEnd = useCallback((event: TransitionEvent<HTMLElement>) => {
    if (event.target === event.currentTarget && event.propertyName === "grid-template-rows") {
      settle(expanded);
    }
  }, [expanded, settle]);

  const state: StripMotionState = moving
    ? (expanded ? "opening" : "closing")
    : (expanded ? "open" : "closed");
  return { rendered, expanded, state, onTransitionEnd };
}

function nearestScrollContainer(element: HTMLElement): HTMLElement | null {
  for (let ancestor = element.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
    const { overflowY } = getComputedStyle(ancestor);
    if ((overflowY === "auto" || overflowY === "scroll") && ancestor.scrollHeight > ancestor.clientHeight) {
      return ancestor;
    }
  }
  return null;
}

/**
 * Holds the focused control where it is while the strip moves the page under it: the CSS scroll
 * anchoring algorithm (drafts.csswg.org/css-scroll-anchoring) applied by hand to that control.
 * Native overflow-anchor cannot do it, because the strip moves the scroll container itself.
 */
export interface FocusAnchor {
  /** Takes the focused control's viewport top as where it should stay. */
  readonly record: () => void;
  /** Scrolls the control's container by how far the control has moved since it was recorded. */
  readonly restore: () => void;
  /** A scroll the operator makes on the control's container moves the place to hold by that scroll. */
  readonly noteScroll: (target: EventTarget | null) => void;
}

function createFocusAnchor(motionElement: RefObject<HTMLElement | null>): FocusAnchor {
  let held: { control: HTMLElement; top: number; scroller: HTMLElement | null; scrollTop: number } | null = null;
  const record = (): void => {
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement) || focused === document.body || motionElement.current?.contains(focused) === true) {
      held = null;
      return;
    }
    const scroller = nearestScrollContainer(focused);
    held = { control: focused, top: focused.getBoundingClientRect().top, scroller, scrollTop: scroller?.scrollTop ?? 0 };
  };
  return {
    record,
    // The recorded top stays the target rather than being retaken after each scroll, so the
    // rounding of one step is corrected by the next instead of adding up.
    restore: () => {
      if (held === null || held.control !== document.activeElement) {
        record();
        return;
      }
      if (held.scroller === null) {
        held.scroller = nearestScrollContainer(held.control);
        held.scrollTop = held.scroller?.scrollTop ?? 0;
      }
      const moved = held.control.getBoundingClientRect().top - held.top;
      if (moved !== 0 && held.scroller !== null) {
        held.scroller.scrollTop += moved;
        held.scrollTop = held.scroller.scrollTop;
      }
    },
    // A scroll event arrives a frame after its scroll, so the target moves by the scroll's distance
    // rather than being re-read at whatever layout the event lands on. The anchor's own scrolls
    // leave scrollTop where it last set it, so they move nothing.
    noteScroll: (target) => {
      if (held === null || held.scroller === null || target !== held.scroller) {
        return;
      }
      held.top -= held.scroller.scrollTop - held.scrollTop;
      held.scrollTop = held.scroller.scrollTop;
    },
  };
}

export function useFocusAnchor(motionElement: RefObject<HTMLElement | null>): FocusAnchor {
  const [anchor] = useState(() => createFocusAnchor(motionElement));
  return anchor;
}

/** While the strip is expanding or open, every change in its size is handed back to the focused control. */
export function useFocusedControlStaysPut(
  anchor: FocusAnchor,
  motionElement: RefObject<HTMLElement | null>,
  holding: boolean,
): void {
  useLayoutEffect(() => {
    const strip = motionElement.current;
    if (!holding || strip === null || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(() => anchor.restore());
    const onScroll = (event: Event): void => anchor.noteScroll(event.target);
    document.addEventListener("focusin", anchor.record);
    document.addEventListener("scroll", onScroll, { capture: true });
    observer.observe(strip);
    return () => {
      observer.disconnect();
      document.removeEventListener("focusin", anchor.record);
      document.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [anchor, holding, motionElement]);
}
