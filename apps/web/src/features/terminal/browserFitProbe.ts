import type * as xtermModule from "@xterm/xterm";

import type { TerminalFitProbe } from "./adapter.ts";
import { renderedCell, type CharacterSize, type TerminalBox } from "./watcher-text-fit.ts";

// xterm's fit reserves this much of the host's width for its scrollbar, so the watcher fit does too.
const XTERM_FIT_SCROLLBAR_WIDTH = 14;
// The smallest grid xterm's fit addon proposes.
const FIT_MIN_COLUMNS = 2;
const FIT_MIN_ROWS = 1;
const LAYOUT_UNITS_PER_PIXEL = 64;

function positiveBox(width: number | undefined, height: number | undefined): TerminalBox | undefined {
  return width === undefined || height === undefined || width <= 0 || height <= 0 ? undefined : { width, height };
}

export function measuredScreenCellWidth(
  hostElement: HTMLElement,
  terminal: xtermModule.Terminal | undefined,
): number | undefined {
  if (terminal === undefined || terminal.cols <= 0) {
    return undefined;
  }
  const screenElement = hostElement.querySelector<HTMLElement>(".xterm-screen");
  const screenWidth = screenElement?.getBoundingClientRect().width;
  if (screenWidth === undefined) {
    return undefined;
  }
  const cellWidth = screenWidth / terminal.cols;
  return Number.isFinite(cellWidth) && cellWidth > 0 ? cellWidth : undefined;
}

/** The columns the host's content box holds at a cell width, which can be fewer than xterm's fit allows. */
export function paneContentColumns(hostElement: HTMLElement, cellWidth: number): number {
  const hostStyles = getComputedStyle(hostElement);
  const paddingWidth = Number.parseFloat(hostStyles.paddingLeft) + Number.parseFloat(hostStyles.paddingRight);
  return Math.max(FIT_MIN_COLUMNS, Math.floor((hostElement.clientWidth - paddingWidth) / cellWidth));
}

type CharacterMeasure = (fontSize: number, fontFamily: string) => CharacterSize | undefined;

/**
 * Measures a character the way xterm 6.0.0's CharSizeService does: canvas text metrics where the
 * browser has them, otherwise a span of 32 "W"s. Neither touches the terminal, so no redraw follows.
 */
function createCharacterMeasure(hostElement: HTMLElement): CharacterMeasure {
  const canvasContext = typeof OffscreenCanvas === "undefined" ? null : new OffscreenCanvas(100, 100).getContext("2d");
  const probeMetrics = canvasContext?.measureText("W");
  if (canvasContext !== null && canvasContext !== undefined && probeMetrics !== undefined
    && "fontBoundingBoxAscent" in probeMetrics && "fontBoundingBoxDescent" in probeMetrics) {
    return (fontSize, fontFamily) => {
      canvasContext.font = `${String(fontSize)}px ${fontFamily}`;
      const metrics = canvasContext.measureText("W");
      return { width: metrics.width, height: metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent };
    };
  }
  return (fontSize, fontFamily) => {
    // xterm's own measuring span: its class carries xterm's measure styles (line-height normal among
    // them), and its parent is xterm's helper container, so it inherits what xterm's span inherits.
    const span = hostElement.ownerDocument.createElement("span");
    span.classList.add("xterm-char-measure-element");
    span.setAttribute("aria-hidden", "true");
    span.style.whiteSpace = "pre";
    span.style.fontKerning = "none";
    span.style.fontFamily = fontFamily;
    span.style.fontSize = `${String(fontSize)}px`;
    span.textContent = "W".repeat(32);
    (hostElement.querySelector(".xterm-helpers") ?? hostElement).append(span);
    try {
      return { width: span.offsetWidth / 32, height: span.offsetHeight };
    } finally {
      span.remove();
    }
  };
}

/** Reads what xterm rendered, and works out what it would render at another text size without setting it. */
export function createBrowserFitProbe(hostElement: HTMLElement, terminal: xtermModule.Terminal | undefined): TerminalFitProbe {
  const screenElement = (): HTMLElement | null => hostElement.querySelector<HTMLElement>(".xterm-screen");
  const measureCharacter = createCharacterMeasure(hostElement);
  // The cell xterm's renderer works with, which its fit addon divides by.
  const renderedCellAt = (fontSize: number, roundToGrid = true): TerminalBox | undefined => {
    if (terminal === undefined) {
      return undefined;
    }
    const character = measureCharacter(fontSize, terminal.options.fontFamily ?? "monospace");
    return character === undefined ? undefined : renderedCell(character, {
      devicePixelRatio: hostElement.ownerDocument.defaultView?.devicePixelRatio ?? 1,
      columns: terminal.cols,
      rows: terminal.rows,
      letterSpacing: terminal.options.letterSpacing ?? 0,
      lineHeight: terminal.options.lineHeight ?? 1,
    }, roundToGrid);
  };
  return {
    box: () => positiveBox(hostElement.clientWidth - XTERM_FIT_SCROLLBAR_WIDTH, hostElement.clientHeight),
    cell: () => {
      const rowHeight = screenElement()?.querySelector<HTMLElement>(".xterm-rows > div")?.getBoundingClientRect().height;
      return positiveBox(measuredScreenCellWidth(hostElement, terminal), rowHeight);
    },
    // The page reads a row's height back in Chromium's 1/64 px layout unit, rounded down.
    cellAt: (fontSize) => {
      const cell = renderedCellAt(fontSize);
      return cell === undefined ? undefined : positiveBox(cell.width, Math.floor(cell.height * LAYOUT_UNITS_PER_PIXEL) / LAYOUT_UNITS_PER_PIXEL);
    },
    // xterm's fit addon arithmetic (0.11.0 proposeDimensions) with the cell at that size, then the pane's content clamp.
    fitAt: (fontSize) => {
      // Rounding across the current grid can make two adjacent widths request each other.
      const cell = renderedCellAt(fontSize, false);
      const terminalElement = terminal?.element;
      const fitParent = terminalElement?.parentElement;
      if (cell === undefined || terminal === undefined || terminalElement === undefined || fitParent === null || fitParent === undefined) {
        return undefined;
      }
      const rulerWidth = terminal.options.overviewRuler?.width;
      const scrollbarWidth = terminal.options.scrollback === 0
        ? 0
        : rulerWidth === undefined || rulerWidth === 0 ? XTERM_FIT_SCROLLBAR_WIDTH : rulerWidth;
      const parentStyles = getComputedStyle(fitParent);
      const terminalStyles = getComputedStyle(terminalElement);
      const paddingHeight = Number.parseInt(terminalStyles.paddingTop) + Number.parseInt(terminalStyles.paddingBottom);
      const paddingWidth = Number.parseInt(terminalStyles.paddingLeft) + Number.parseInt(terminalStyles.paddingRight);
      const availableHeight = Number.parseInt(parentStyles.height) - paddingHeight;
      const availableWidth = Math.max(0, Number.parseInt(parentStyles.width)) - paddingWidth - scrollbarWidth;
      return {
        width: Math.min(
          Math.max(FIT_MIN_COLUMNS, Math.floor(availableWidth / cell.width)),
          paneContentColumns(hostElement, cell.width),
        ),
        height: Math.max(FIT_MIN_ROWS, Math.floor(availableHeight / cell.height)),
      };
    },
    screen: () => {
      const bounds = screenElement()?.getBoundingClientRect();
      return positiveBox(bounds?.width, bounds?.height);
    },
  };
}
