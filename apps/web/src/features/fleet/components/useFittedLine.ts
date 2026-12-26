import { useLayoutEffect, useRef } from "react";

import { fitParts } from "../railCardWords.ts";

/** Cuts a line's `data-drop` parts to what the rail's width holds, again on every resize. */
export function useFittedLine(): React.RefObject<HTMLSpanElement | null> {
  const line = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = line.current;
    if (element === null) return undefined;
    // A name that gives way would hide the overflow, so a cut name counts as one too.
    const name = element.querySelector<HTMLElement>(".fleet-rail__row-name:not(.fleet-rail__hidden-text)");
    // scrollWidth is rounded, so a part past the edge by a fraction of a pixel is measured by its box.
    const cut = (part: HTMLElement): boolean => {
      const last = [...part.children].findLast((child) => child instanceof HTMLElement && !child.hidden
        && !child.classList.contains("fleet-rail__hidden-text"));
      return part.scrollWidth > part.clientWidth
        || (last !== undefined && last.getBoundingClientRect().right > part.getBoundingClientRect().right + 0.1);
    };
    const fit = (): void => fitParts(
      [...element.querySelectorAll<HTMLElement>("[data-drop]")],
      () => cut(element) || (name !== null && cut(name)),
    );
    fit();
    // Absent in a static render and in old browsers, where the first fit stands.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : undefined;
    observer?.observe(element);
    void document.fonts?.ready.then(fit);
    return () => observer?.disconnect();
  });
  return line;
}
