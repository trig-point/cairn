export const WATCHER_FONT_SIZE_STEP = 0.5;
export const WATCHER_MIN_FONT_SIZE = 6;
export const WATCHER_MAX_FONT_SIZE = 64;

export interface TerminalBox {
  readonly width: number;
  readonly height: number;
}

/** The pane's own grid as the machine reports it. */
export interface PaneGrid {
  readonly columns: number;
  readonly rows: number;
}

export interface WatcherTextFitInput {
  /** The terminal host's inner size in CSS pixels. */
  readonly box: TerminalBox;
  readonly pane: PaneGrid;
  /**
   * The cell xterm measures at a text size, in CSS pixels, or undefined when it cannot measure. A
   * zero, negative or non-finite size counts as unmeasured. Assumed not to shrink as size grows.
   */
  readonly measureCell: (fontSize: number) => TerminalBox | undefined;
}

interface WatcherRenderReading {
  /** The rendered `.xterm-screen` box at the pane's grid. */
  readonly screen: TerminalBox;
  /** The columns xterm's own fit arithmetic places in the host at this size. */
  readonly fittedColumns: number;
}

export interface WatcherSettleInput {
  readonly box: TerminalBox;
  readonly pane: PaneGrid;
  readonly fontSize: number;
  readonly readRender: (fontSize: number) => WatcherRenderReading | undefined;
  readonly onColumnsDisagree: (message: string) => void;
}

const candidateCount = Math.round((WATCHER_MAX_FONT_SIZE - WATCHER_MIN_FONT_SIZE) / WATCHER_FONT_SIZE_STEP) + 1;

function candidateSize(candidateIndex: number): number {
  return WATCHER_MIN_FONT_SIZE + candidateIndex * WATCHER_FONT_SIZE_STEP;
}

function candidateIndexAtOrBelow(fontSize: number): number {
  const rawIndex = Math.floor((fontSize - WATCHER_MIN_FONT_SIZE) / WATCHER_FONT_SIZE_STEP + 1e-9);
  return Math.max(0, Math.min(candidateCount - 1, rawIndex));
}

function isMeasured(cell: TerminalBox | undefined): cell is TerminalBox {
  return cell !== undefined
    && Number.isFinite(cell.width) && cell.width > 0
    && Number.isFinite(cell.height) && cell.height > 0;
}

function gridFits(box: TerminalBox, pane: PaneGrid, cell: TerminalBox | undefined): boolean {
  return isMeasured(cell)
    && pane.columns * cell.width <= box.width
    && pane.rows * cell.height <= box.height;
}

/**
 * The largest text size on the step grid at which the pane's own columns and rows, at the cell
 * size xterm measures there, fit the box. Returns the minimum size when none fits, so a tiny box
 * scrolls rather than rendering nothing.
 */
export function watcherFontSize(input: WatcherTextFitInput): number {
  let lowIndex = 0;
  let highIndex = candidateCount - 1;
  let bestIndex = 0;
  while (lowIndex <= highIndex) {
    const middleIndex = Math.floor((lowIndex + highIndex) / 2);
    if (gridFits(input.box, input.pane, input.measureCell(candidateSize(middleIndex)))) {
      bestIndex = middleIndex;
      lowIndex = middleIndex + 1;
    } else {
      highIndex = middleIndex - 1;
    }
  }
  return candidateSize(bestIndex);
}

/**
 * Steps the size down until what xterm rendered fits the box and xterm's own fit places at
 * least the pane's columns in the host; the measured estimate can still be a row or column over.
 */
export function settleWatcherFontSize(input: WatcherSettleInput): number {
  let candidateIndex = candidateIndexAtOrBelow(input.fontSize);
  let reportedDisagreement = false;
  while (candidateIndex > 0) {
    const reading = input.readRender(candidateSize(candidateIndex));
    if (reading === undefined) {
      return candidateSize(candidateIndex);
    }
    const screenFits = reading.screen.width <= input.box.width && reading.screen.height <= input.box.height;
    const columnsFit = reading.fittedColumns >= input.pane.columns;
    if (screenFits && columnsFit) {
      return candidateSize(candidateIndex);
    }
    if (screenFits && !reportedDisagreement) {
      reportedDisagreement = true;
      input.onColumnsDisagree(
        `terminal fit: the browser fits ${String(reading.fittedColumns)} columns at ${String(candidateSize(candidateIndex))}px but the pane has ${String(input.pane.columns)}; using a smaller size`,
      );
    }
    candidateIndex -= 1;
  }
  return candidateSize(0);
}

/** What xterm measures for one character at a text size: the advance of "W" and the font's line box. */
export interface CharacterSize {
  readonly width: number;
  readonly height: number;
}

/** The terminal settings and display the renderer sizes its cells with. */
export interface RenderedGridSettings {
  readonly devicePixelRatio: number;
  readonly columns: number;
  readonly rows: number;
  readonly letterSpacing: number;
  readonly lineHeight: number;
}

/**
 * The cell xterm's DOM renderer draws for a character size, in CSS pixels, by the arithmetic of
 * xterm 6.0.0's `DomRenderer._updateDimensions`, so a size can be judged without setting it on the
 * terminal. Undefined when the character or the grid cannot be measured.
 */
export function renderedCell(
  character: CharacterSize,
  settings: RenderedGridSettings,
  roundToGrid = true,
): TerminalBox | undefined {
  const { devicePixelRatio, columns, rows } = settings;
  if (!(character.width > 0) || !(character.height > 0) || !(devicePixelRatio > 0) || columns < 1 || rows < 1) {
    return undefined;
  }
  const deviceCellWidth = character.width * devicePixelRatio + Math.round(settings.letterSpacing);
  const deviceCellHeight = Math.floor(Math.ceil(character.height * devicePixelRatio) * settings.lineHeight);
  const cell = roundToGrid ? {
    width: Math.round((deviceCellWidth * columns) / devicePixelRatio) / columns,
    height: Math.round((deviceCellHeight * rows) / devicePixelRatio) / rows,
  } : {
    width: deviceCellWidth / devicePixelRatio,
    height: deviceCellHeight / devicePixelRatio,
  };
  return isMeasured(cell) ? cell : undefined;
}
