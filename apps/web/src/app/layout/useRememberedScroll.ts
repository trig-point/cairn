import { useLayoutEffect, useRef, type RefObject } from "react";

const rememberedScrollTops = new Map<string, number>();

/**
 * Keeps a scroll box's position under `key` and puts it back when a box with the same key mounts,
 * so leaving a page and coming back finds the list where it was. A null key remembers nothing, and the
 * same key returning to the same still-mounted box after a null one keeps the box where the person left it.
 * Content that arrives after mount is waited for, unless the person scrolls first, by wheel, touch,
 * keyboard or a press on the box or its scrollbar. A target the content never reaches would
 * otherwise keep every later scroll from being recorded.
 */
export function useRememberedScroll(scrollBoxRef: RefObject<HTMLElement | null>, key: string | null): void {
  const recordOnUnmount = useRef<(() => void) | undefined>(undefined);
  const lastHeldKey = useRef<{ readonly scrollBox: HTMLElement; readonly key: string } | undefined>(undefined);
  const unkeyedSinceHeld = useRef(false);
  useLayoutEffect(() => () => {
    // Unmount runs before child removal; key cleanup can run after the new content clamps the box.
    recordOnUnmount.current?.();
  }, []);
  useLayoutEffect(() => {
    const scrollBox = scrollBoxRef.current;
    if (key === null) {
      unkeyedSinceHeld.current = true;
    }
    if (scrollBox === null || key === null) {
      return undefined;
    }
    // The same key back on the same box after an unkeyed spell: scrolls in that spell went unrecorded, so the stored place is stale.
    const held = lastHeldKey.current;
    const resumed = unkeyedSinceHeld.current && held?.key === key && held.scrollBox === scrollBox;
    unkeyedSinceHeld.current = false;
    lastHeldKey.current = { scrollBox, key };
    const target = rememberedScrollTops.get(key);
    let restoring = !resumed && target !== undefined && target > 0;
    const sizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => tryRestore());
    const contentObserver = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(() => {
      watchContent();
      tryRestore();
    });
    function watchContent(): void {
      for (const child of Array.from(scrollBox?.children ?? [])) {
        sizeObserver?.observe(child);
      }
    }
    function stopRestoring(): void {
      restoring = false;
      sizeObserver?.disconnect();
      contentObserver?.disconnect();
    }
    function tryRestore(): void {
      if (!restoring || target === undefined || scrollBox === null) {
        return;
      }
      if (scrollBox.scrollHeight - scrollBox.clientHeight >= target) {
        scrollBox.scrollTop = target;
        stopRestoring();
      }
    }
    const record = (): void => {
      if (!restoring) {
        rememberedScrollTops.set(key, scrollBox.scrollTop);
      }
    };
    recordOnUnmount.current = record;
    // Kept place is recorded a frame later: reading it here forces a layout mid-relayout that shifts scroll anchoring.
    const resumeFrame = resumed ? requestAnimationFrame(record) : undefined;
    if (restoring) {
      watchContent();
      // The list can arrive as new elements after mount, which a size watch on the old ones misses.
      contentObserver?.observe(scrollBox, { childList: true, subtree: true });
      tryRestore();
    }
    scrollBox.addEventListener("scroll", record, { passive: true });
    scrollBox.addEventListener("wheel", stopRestoring, { passive: true });
    scrollBox.addEventListener("touchstart", stopRestoring, { passive: true });
    scrollBox.addEventListener("keydown", stopRestoring);
    scrollBox.addEventListener("pointerdown", stopRestoring);
    return () => {
      recordOnUnmount.current = undefined;
      if (resumeFrame !== undefined) {
        cancelAnimationFrame(resumeFrame);
      }
      sizeObserver?.disconnect();
      contentObserver?.disconnect();
      scrollBox.removeEventListener("scroll", record);
      scrollBox.removeEventListener("wheel", stopRestoring);
      scrollBox.removeEventListener("touchstart", stopRestoring);
      scrollBox.removeEventListener("keydown", stopRestoring);
      scrollBox.removeEventListener("pointerdown", stopRestoring);
    };
  }, [key, scrollBoxRef]);
}
