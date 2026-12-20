import { useLayoutEffect, useState, type RefObject } from "react";

import { composerLayoutRoom } from "../composerHeight.ts";

/** A display:contents wrapper has no box of its own, so the column is the first ancestor that does. */
function laidOutAncestor(element: HTMLElement | null): HTMLElement | null {
  let current = element;
  while (current !== null && getComputedStyle(current).display === "contents") {
    current = current.parentElement;
  }
  return current;
}

/**
 * Measures the text box's room from the main column it shares with the terminal,
 * re-measuring when the column (window, question panel) or the composer's other
 * rows (thumbnails, notices) change size. A new `layout` re-resolves the column, because the
 * composer's wrapper changes display between the phone row and the wide ranges.
 */
export function useComposerLayoutRoom(formRef: RefObject<HTMLFormElement | null>, layout: string): number | undefined {
  const [layoutRoom, setLayoutRoom] = useState<number | undefined>(undefined);

  useLayoutEffect(() => {
    const formElement = formRef.current;
    const columnElement = laidOutAncestor(formElement?.parentElement ?? null);
    const textBoxElement = formElement?.querySelector("textarea");
    if (formElement == null || columnElement == null || textBoxElement == null) {
      return;
    }
    const measure = (): void => {
      const rowGap = Number.parseFloat(getComputedStyle(columnElement).rowGap);
      setLayoutRoom(composerLayoutRoom({
        columnHeight: columnElement.getBoundingClientRect().height,
        rowGap: Number.isFinite(rowGap) ? rowGap : 0,
        composerHeight: formElement.getBoundingClientRect().height,
        textBoxHeight: textBoxElement.getBoundingClientRect().height,
      }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(columnElement);
    resizeObserver.observe(formElement);
    return () => resizeObserver.disconnect();
  }, [formRef, layout]);

  return layoutRoom;
}
