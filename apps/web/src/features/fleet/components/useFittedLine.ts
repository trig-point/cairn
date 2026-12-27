import { useLayoutEffect, useRef } from "react";

import { fitParts } from "../railCardWords.ts";

/** True when something on the line reaches past its edge, or the name has given way. */
function isCut(element: HTMLElement): boolean {
  const last = [...element.children].findLast((child) => child instanceof HTMLElement
    && !child.matches(".fleet-rail__hidden-text, .fleet-rail__card-dot, .role-mark"));
  // scrollWidth is rounded, so a part past the edge by a fraction of a pixel is measured by its box.
  return element.scrollWidth > element.clientWidth
    || (last !== undefined && last.getBoundingClientRect().right > element.getBoundingClientRect().right + 0.1);
}

/** Parts leave first; only if what stays still does not fit does the line go on in another row. */
function fitLine(element: HTMLElement): void {
  element.removeAttribute("data-wrap");
  // A name that gives way would hide the overflow, so a cut name counts as one too.
  const name = element.querySelector<HTMLElement>(".fleet-rail__row-name:not(.fleet-rail__hidden-text)");
  fitParts(
    [...element.querySelectorAll<HTMLElement>("[data-drop], [data-fit-hidden]")],
    () => isCut(element) || (name !== null && name.scrollWidth > name.clientWidth),
  );
  // A card's first line holds the name, which may end in dots once its other parts are gone.
  if (name === null && isCut(element)) element.setAttribute("data-wrap", "");
}

/** Fits a line after each render, on every change of its size, and once the fonts are in. */
export function useFittedLine(): React.RefObject<HTMLSpanElement | null> {
  const line = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (line.current !== null) fitLine(line.current);
  });
  useLayoutEffect(() => {
    const element = line.current;
    if (element === null) return undefined;
    // Absent in a static render and in old browsers, where the fit after a render stands.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => fitLine(element)) : undefined;
    observer?.observe(element);
    void document.fonts?.ready.then(() => fitLine(element));
    return () => observer?.disconnect();
  }, []);
  return line;
}
