import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";

import { beginLayoutMove } from "./layoutSettling.ts";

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

function lastWrittenRow(pane: HTMLElement): Element | undefined {
  return [...pane.querySelectorAll(".xterm-rows > div")].findLast((row) => (row.textContent ?? "").trim() !== "");
}

/** Where the line in use ends inside the pane: the cursor's or the last written one, whichever is lower. */
function lineInUseBottom(pane: HTMLElement): number {
  const marks = [lastWrittenRow(pane), pane.querySelector(".xterm-helper-textarea")]
    .flatMap((mark) => mark === null || mark === undefined ? [] : [mark.getBoundingClientRect().bottom]);
  const box = pane.getBoundingClientRect();
  return marks.length === 0 ? box.height : Math.max(...marks) - box.top;
}

/** Whether a row is one of Claude's rules: a line of dashes from the first column to the last. */
function fillsWidthWithRule(row: Element): boolean {
  const text = (row.textContent ?? "").trimEnd();
  const first = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT).nextNode();
  if (!/^─{8,}$/u.test(text) || first === null) {
    return false;
  }
  const cell = row.ownerDocument.createRange();
  cell.setStart(first, 0);
  cell.setEnd(first, 1);
  const width = cell.getBoundingClientRect().width;
  return row.getBoundingClientRect().width - text.length * width < 1.5 * width;
}

/** The row where Claude's question starts: the one under the last rule that does not only set a choice apart. */
function claudeQuestionRow(rows: readonly Element[]): Element | undefined {
  const rule = rows.findLastIndex((row, index) => fillsWidthWithRule(row) && !/^(?:❯\s*)?\d+\./u.test(
    rows.slice(index + 1).map((next) => (next.textContent ?? "").trim()).find((next) => next !== "") ?? ""));
  return rule < 0 ? undefined : rows[rule + 1];
}

/**
 * Where an open question's view starts and what of it is out of sight. Two boxes scroll over a held
 * pane, the view around it and the terminal's own screen inside it, so one position stands for both.
 */
function questionView(pane: HTMLElement, outer: HTMLElement, page: HTMLElement, claude: boolean, typing: boolean) {
  const inner = pane.querySelector<HTMLElement>("[data-terminal-state]") ?? outer;
  const start = claude ? claudeQuestionRow([...pane.querySelectorAll(".xterm-rows > div")]) : undefined;
  const scrolled = outer.scrollTop + (inner === outer ? 0 : inner.scrollTop);
  const outerBox = outer.getBoundingClientRect();
  const innerBox = inner.getBoundingClientRect();
  const offset = innerBox.top - outerBox.top + outer.scrollTop;
  // The page around both boxes scrolls too, and a browser can pan it to bring the answer field in.
  const pageTop = Math.max(page.getBoundingClientRect().top, window.visualViewport?.offsetTop ?? 0);
  const endBottom = pane.getBoundingClientRect().top + lineInUseBottom(pane);
  const end = endBottom - outerBox.top + scrolled - outer.clientHeight;
  // Who types into the terminal needs the line in use, however far the question's start is above it.
  const from = start === undefined || typing
    ? Infinity
    : start.getBoundingClientRect().top - outerBox.top + scrolled - offset;
  const at = Math.max(0, Math.round(Math.min(end, from)));
  return {
    // Another question, or a turn to typing, is placed afresh; the key also changes with the room.
    subject: `${page.querySelector("[data-question-id]")?.getAttribute("data-question-id") ?? ""}:${String(typing)}`,
    key: `${String(at)}:${String(outer.clientHeight)}:${String(inner.clientHeight)}`,
    scrolled,
    // Where this placing leaves the boxes, or as near to it as they can scroll now.
    atPlace: (placed: number): boolean => Math.abs(scrolled - Math.min(placed, outer.scrollHeight - outer.clientHeight
      + (inner === outer ? 0 : inner.scrollHeight - inner.clientHeight))) <= 1,
    above: start === undefined ? scrolled > 0 || outerBox.top < pageTop - 1
      : start.getBoundingClientRect().top < Math.max(outerBox.top, innerBox.top, pageTop) - 1,
    // Rows only: the hidden input at the cursor is taller than a line, and hides nothing.
    below: (lastWrittenRow(pane)?.getBoundingClientRect().bottom ?? 0) > Math.min(outerBox.bottom, innerBox.bottom) + 1,
    scroll: (): void => {
      const within = inner === outer ? 0 : Math.min(at, inner.scrollHeight - inner.clientHeight);
      if (inner !== outer) {
        inner.scrollTop = within;
      }
      outer.scrollTop = at - within;
    },
  };
}

/**
 * The height that ends `page` at the keyboard's edge, where the window itself did not shrink. Only
 * its height is set, so whatever stands beside and above the page stays in sight.
 */
function heightAboveKeyboard(page: HTMLElement | null): number | undefined {
  const viewport = window.visualViewport;
  if (page === null || viewport === null || viewport === undefined || window.innerHeight - visibleHeight() < 1) {
    return undefined;
  }
  return viewport.offsetTop + viewport.height - page.getBoundingClientRect().top;
}

/**
 * On a touch screen, holds the page's layout while the soft keyboard is open, so the terminal
 * sends no resize until it closes. The pane box keeps the region's height in pixels while the
 * keyboard is open or `holdWhile` is true, and scrolls to keep the line in use in sight.
 * Returns the style that ends the page above a keyboard that left the window's height alone.
 */
export function usePaneHeightHold(
  regionRef: RefObject<HTMLElement | null>,
  paneRef: RefObject<HTMLElement | null>,
  holdWhile: boolean,
  pageRef: RefObject<HTMLElement | null>,
): CSSProperties | undefined {
  const [pageHeight, setPageHeight] = useState<number | undefined>(undefined);
  const baselineRef = useRef<WindowBaseline | null>(null);
  // Kept across effect runs, so toggling chat with the keyboard open never ends the hold briefly.
  const endKeyboardHoldRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const region = regionRef.current;
    const pane = paneRef.current;
    if (region === null || pane === null || typeof window.matchMedia !== "function") {
      return undefined;
    }
    // The window's own height, so a page that opens under a keyboard that left it alone still reads it.
    baselineRef.current ??= { width: window.innerWidth, height: window.innerHeight };
    const baseline = baselineRef.current;
    let shownLine: number | undefined;
    let shownQuestion: { subject: string; key: string; at: number } | undefined;
    let clearedBox: string | undefined;
    // A page too short for all its parts overflows, and its sticky key bar then lies over the terminal.
    const clearKeyBar = (): void => {
      const page = pageRef.current;
      const bar = page?.querySelector("[data-terminal-key-row]")?.getBoundingClientRect();
      // A bar that gave way to a question has no box, and covers nothing.
      if (page === null || bar === undefined || bar.height === 0) {
        return;
      }
      const hidden = pane.getBoundingClientRect().top + lineInUseBottom(pane) - bar.top;
      if (hidden > 0) {
        page.scrollTop += Math.ceil(hidden);
      }
    };
    // The button stands at the pane's foot, which a keyboard can leave below the box's visible part.
    const placeBackToLive = (button = pane.querySelector<HTMLElement>("[data-terminal-back-to-live]")): void => {
      const scroller = pane.parentElement;
      if (button !== null && scroller !== null) {
        const below = pane.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
        button.style.translate = `0 ${String(-Math.max(0, below))}px`;
      }
    };
    const asking = (): boolean => region.getAttribute("data-soft-keyboard") === "open"
      && pageRef.current?.querySelector('[data-question-box]') != null
      && pageRef.current.matches('[data-agent-surface-layout="phone"]');
    const questionNow = () => {
      const scroller = pane.parentElement;
      const page = pageRef.current;
      return scroller === null || page === null || !asking() ? undefined : questionView(pane, scroller, page,
        page.getAttribute("data-agent-kind") === "claude", pane.contains(document.activeElement));
    };
    const markHidden = (question = questionNow()): void => {
      // Marked on the page, for its sign to stand by the answer, which stays in sight.
      pageRef.current?.toggleAttribute("data-more-above", question?.above === true);
      region.toggleAttribute("data-more-below", question?.below === true);
    };
    const showLineInUse = (): void => {
      const scroller = pane.parentElement;
      // A reader up in history is not at the line in use, so output must not pull them back to it.
      const backToLive = pane.querySelector<HTMLElement>("[data-terminal-back-to-live]");
      placeBackToLive(backToLive);
      if (backToLive !== null) {
        // Back at the live screen, the line in use is brought into view again.
        shownLine = undefined;
        shownQuestion = undefined;
      }
      if (scroller === null || backToLive !== null || region.getAttribute("data-soft-keyboard") !== "open") {
        markHidden();
        return;
      }
      const question = questionNow();
      if (question !== undefined) {
        // A move of the question or the room places the view again, unless a reader has moved it since.
        const another = question.subject !== shownQuestion?.subject;
        if (another || (question.key !== shownQuestion?.key && question.atPlace(shownQuestion!.at))) {
          question.scroll();
          shownQuestion = { subject: question.subject, key: question.key, at: questionNow()!.scrolled };
        }
        markHidden(questionNow());
        return;
      }
      if (shownQuestion !== undefined) {
        // The terminal's own screen was moved for the question, and follows output again from its foot.
        shownQuestion = undefined;
        shownLine = undefined;
        const screen = pane.querySelector("[data-terminal-state]");
        screen?.scrollTo({ top: screen.scrollHeight });
      }
      markHidden(undefined);
      const bottom = lineInUseBottom(pane);
      const top = Math.max(0, bottom - scroller.clientHeight);
      // Only a move of the line or the room scrolls, so a reader's own scroll is left alone.
      if (top !== shownLine) {
        shownLine = top;
        scroller.scrollTop = top;
      }
    };
    const update = (): void => {
      const measuredOpen = softKeyboardOpen(baseline, window.innerWidth, visibleHeight());
      const coarse = window.matchMedia(COARSE_POINTER_QUERY).matches;
      const keyboardOpen = coarse && measuredOpen;
      if (keyboardOpen) {
        endKeyboardHoldRef.current ??= beginLayoutMove();
      } else {
        endKeyboardHoldRef.current?.();
        endKeyboardHoldRef.current = null;
        shownLine = undefined;
        shownQuestion = undefined;
        clearedBox = undefined;
      }
      setPageHeight(keyboardOpen ? heightAboveKeyboard(pageRef.current) : undefined);
      if (!coarse) {
        region.removeAttribute("data-soft-keyboard");
        pane.style.removeProperty("height");
        return;
      }
      region.setAttribute("data-soft-keyboard", keyboardOpen ? "open" : "closed");
      const held = keyboardOpen || holdWhile;
      if (!held) {
        pane.style.height = `${String(region.clientHeight)}px`;
      } else if (pane.style.height === "") {
        pane.style.height = `${String(pane.getBoundingClientRect().height)}px`;
      }
      // A keyboard that closes leaves a reader's button raised until it is placed again.
      placeBackToLive();
      markHidden();
      if (!held) {
        return;
      }
      showLineInUse();
      // Only a changed box scrolls the page, never new output, so a reader who scrolled away stays there.
      const box = `${String(pageRef.current?.clientHeight)}:${String(pageRef.current?.scrollHeight)}`;
      if (keyboardOpen && box !== clearedBox) {
        clearedBox = box;
        clearKeyBar();
      }
    };
    update();
    const onBoxScroll = (): void => {
      placeBackToLive();
      markHidden();
    };
    // The last part the operator went to decides what gives way, so a tap on a control never moves it first.
    const onFocus = ({ target }: FocusEvent): void => {
      const page = pageRef.current;
      // The answer field only: a button that moved as it took the focus would miss its tap.
      if (target instanceof Element && target.closest("[data-question-box] textarea") !== null) {
        page?.removeAttribute("data-keys-kept");
      } else if (target instanceof Element && target.closest("[data-terminal-back-to-live]") === null
        && target.closest("[data-agent-frame-slot], [data-composer-slot]") !== null) {
        page?.setAttribute("data-keys-kept", "");
      }
      showLineInUse();
    };
    const page = pageRef.current;
    page?.addEventListener("focusin", onFocus);
    const box = pane.parentElement;
    box?.addEventListener("scroll", onBoxScroll);
    page?.addEventListener("scroll", onBoxScroll);
    // The terminal's own screen scrolls too, and its scroll does not bubble.
    pane.addEventListener("scroll", onBoxScroll, true);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(region);
    // The page's own height changes after this effect, when the style it returns is drawn.
    if (pageRef.current !== null) observer?.observe(pageRef.current);
    // Output moves the cursor while the keyboard stays open.
    const output = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(showLineInUse);
    output?.observe(pane, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      observer?.disconnect();
      output?.disconnect();
      box?.removeEventListener("scroll", onBoxScroll);
      page?.removeEventListener("scroll", onBoxScroll);
      pane.removeEventListener("scroll", onBoxScroll, true);
      page?.removeEventListener("focusin", onFocus);
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [holdWhile, pageRef, paneRef, regionRef]);

  useLayoutEffect(() => {
    const region = regionRef.current;
    const pane = paneRef.current;
    const page = pageRef.current;
    return () => {
      page?.removeAttribute("data-more-above");
      region?.removeAttribute("data-soft-keyboard");
      region?.removeAttribute("data-more-below");
      pane?.style.removeProperty("height");
    };
  }, [pageRef, paneRef, regionRef]);

  useLayoutEffect(() => () => {
    endKeyboardHoldRef.current?.();
    endKeyboardHoldRef.current = null;
  }, []);

  return useMemo(() => pageHeight === undefined ? undefined : { height: pageHeight }, [pageHeight]);
}
