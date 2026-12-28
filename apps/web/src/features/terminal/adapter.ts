import { pageLayoutSettling, type LayoutSettling } from "../../shared/layoutSettling.ts";
import {
  settleWatcherFontSize,
  watcherFontSize,
  type PaneGrid,
  type TerminalBox,
} from "./watcher-text-fit.ts";

interface TerminalAddonAdapter {
  dispose(): void;
}

export interface FitAddonAdapter extends TerminalAddonAdapter {
  fit(): void;
  proposeDimensions(): { readonly cols: number; readonly rows: number } | undefined;
}

export interface TerminalGeometry {
  readonly width: number;
  readonly height: number;
}

export interface TerminalDataSubscription {
  dispose(): void;
}

type TerminalDataListener = (input: string) => void;

export interface TerminalAdapterTerminal {
  readonly cols: number;
  readonly options: { fontSize?: number };
  /** xterm's hidden input, which it places at the cursor. */
  readonly textarea?: { readonly style: { left: string; top: string } } | undefined;
  open(parentElement: HTMLElement): void;
  loadAddon(addon: TerminalAddonAdapter): void;
  onData(listener: TerminalDataListener): TerminalDataSubscription;
  onRender(listener: () => void): TerminalDataSubscription;
  resize(columns: number, rows: number): void;
  reset(): void;
  write(bytes: Uint8Array, callback?: () => void): void;
  dispose(): void;
}

/** Reads the sizes xterm rendered, at whatever text size is currently set. */
export interface TerminalFitProbe {
  /** The room the grid may use: the host less the scrollbar xterm's fit also reserves. */
  box(): TerminalBox | undefined;
  cell(): TerminalBox | undefined;
  /** The cell xterm would render at this text size, worked out without setting it on the terminal. */
  cellAt(fontSize: number): TerminalBox | undefined;
  /** The grid xterm's fit would propose at this text size, worked out without setting it. */
  fitAt(fontSize: number): TerminalGeometry | undefined;
  screen(): TerminalBox | undefined;
}

export interface TerminalAdapterFactory {
  createTerminal(): TerminalAdapterTerminal;
  createFitAddon(): FitAddonAdapter;
  createAdditionalAddons?: () => readonly TerminalAddonAdapter[];
  /** Absent where nothing renders, which leaves a watcher at the operator's text size. */
  createFitProbe?: (parentElement: HTMLElement) => TerminalFitProbe;
}

export interface TerminalAdapterEnvironment {
  addResizeListener(listener: () => void): void;
  removeResizeListener(listener: () => void): void;
  reportDiagnostic?: (message: string) => void;
  /** While page chrome animates its height, the host's size is mid-motion and not yet worth a refit. */
  layoutSettling?: LayoutSettling;
}

export interface TerminalAdapter {
  onData(listener: TerminalDataListener): TerminalDataSubscription;
  setNativeRows(nativeRows?: number): void;
  /** Frames at the size herdr settled the pane on; columns only when the reply confirmed them. */
  setSettledGeometry(settledRows?: number, settledColumns?: number): void;
  setFontSize(fontSize: number): void;
  /**
   * Set while this browser watches a pane without holding it and knows the pane's own grid: the
   * text is then sized so the grid fills the host. Undefined returns to the operator's text size.
   */
  setWatcherPane(pane?: PaneGrid, awaitingWidth?: boolean): void;
  /** For a page that sizes its pane but may be drawing another page's size: the text shrinks until the frame fits. */
  shrinkToFrames(): void;
  resize(columns: number, rows: number): void;
  reset(): void;
  write(bytes: Uint8Array): void;
  dispose(): void;
}

/** The reducer decides all three; this shim only applies them. */
export interface TerminalFrameApplication {
  readonly bytes: Uint8Array;
  readonly reset: boolean;
  readonly geometry: { readonly width: number; readonly height: number } | undefined;
}

// The observer rendered these bytes at its own column and row count, so the grid has to match
// before anything lands on it: resize, then clear and write as one.
export function writeTerminalFrame(
  adapter: TerminalAdapter,
  application: TerminalFrameApplication,
): void {
  if (application.geometry !== undefined) {
    adapter.resize(application.geometry.width, application.geometry.height);
  }
  // The clear goes inside the write: xterm parses later, and an emptied screen could be painted first.
  if (application.reset) {
    adapter.write(withPrefix(RESET_TERMINAL, application.bytes));
    return;
  }
  // A frame with a size but no reset is a repaint. It skips cells xterm counts differently, so clear them.
  adapter.write(application.geometry === undefined ? application.bytes : withPrefix(CLEAR_SCREEN, application.bytes));
}

/** `ESC c`, the terminal's own full reset. */
const RESET_TERMINAL = [0x1b, 0x63];
/** Default colours, then erase the screen; the rows above it, the modes and a selection stay. */
const CLEAR_SCREEN = [0x1b, 0x5b, 0x6d, 0x1b, 0x5b, 0x32, 0x4a];

function withPrefix(prefix: readonly number[], bytes: Uint8Array): Uint8Array {
  const joined = new Uint8Array(prefix.length + bytes.byteLength);
  joined.set(prefix);
  joined.set(bytes, prefix.length);
  return joined;
}

type ResizeSource = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/**
 * The window's resize plus the visual viewport's: a soft keyboard opening or closing resizes only
 * the visual viewport in browsers that keep the layout viewport fixed.
 */
export function viewportResizeListeners(
  view: ResizeSource & { readonly visualViewport?: ResizeSource | null },
): Pick<TerminalAdapterEnvironment, "addResizeListener" | "removeResizeListener"> {
  return {
    addResizeListener: (listener) => {
      view.addEventListener("resize", listener);
      view.visualViewport?.addEventListener("resize", listener);
    },
    removeResizeListener: (listener) => {
      view.removeEventListener("resize", listener);
      view.visualViewport?.removeEventListener("resize", listener);
    },
  };
}

const browserTerminalAdapterEnvironment: TerminalAdapterEnvironment = {
  addResizeListener: (listener) => viewportResizeListeners(window).addResizeListener(listener),
  removeResizeListener: (listener) => viewportResizeListeners(window).removeResizeListener(listener),
  reportDiagnostic: (message) => console.warn(message),
  layoutSettling: pageLayoutSettling,
};

const browserResizeDebounceMs = 100;
const maxTerminalDimension = 0xffff;

function clampNativeDimension(nativeDimension: number | undefined): number | undefined {
  if (nativeDimension === undefined || !Number.isSafeInteger(nativeDimension) || nativeDimension < 1) {
    return undefined;
  }
  return Math.min(nativeDimension, maxTerminalDimension);
}

function measuredTerminalGeometry(
  fitted: TerminalGeometry | undefined,
  nativeRows: number | undefined,
  nativeColumns: number | undefined,
): Readonly<{ geometry: TerminalGeometry; resizeTarget: TerminalGeometry; fitRows: number }> | undefined {
  if (fitted === undefined) {
    return undefined;
  }
  return {
    // The frame is drawn at the pane's own rows (and columns, when a reply confirms them), since
    // herdr renders the frame at that size; the resize target carries the fit to the pane.
    geometry: {
      width: nativeColumns ?? fitted.width,
      height: nativeRows ?? fitted.height,
    },
    resizeTarget: fitted,
    fitRows: fitted.height,
  };
}

function proposedGeometry(fitAddon: FitAddonAdapter): TerminalGeometry | undefined {
  const dimensions = fitAddon.proposeDimensions();
  return dimensions === undefined ? undefined : validGeometry({ width: dimensions.cols, height: dimensions.rows });
}

function validGeometry(dimensions: TerminalGeometry | undefined): TerminalGeometry | undefined {
  if (
    dimensions === undefined
    || !Number.isInteger(dimensions.width)
    || dimensions.width < 1
    || !Number.isInteger(dimensions.height)
    || dimensions.height < 1
  ) {
    return undefined;
  }
  return { width: dimensions.width, height: Math.min(dimensions.height, maxTerminalDimension) };
}

function recordTerminalFitRows(fitRows: number): void {
  const browserWindow = globalThis as typeof globalThis & { __cairnPaneFitRows?: number[] };
  browserWindow.__cairnPaneFitRows?.push(fitRows);
}

function recordHeldReport(): void {
  const browserWindow = globalThis as typeof globalThis & { __cairnPaneHeldReports?: number };
  if (browserWindow.__cairnPaneHeldReports !== undefined) {
    browserWindow.__cairnPaneHeldReports += 1;
  }
}

function recordTerminalRender(columns: number, fontSize: number | undefined): void {
  const browserWindow = globalThis as typeof globalThis & {
    __cairnPaneXtermRenderedColumns?: number[];
    __cairnPaneXtermRenderedFontSizes?: (number | undefined)[];
  };
  browserWindow.__cairnPaneXtermRenderedColumns?.push(columns);
  browserWindow.__cairnPaneXtermRenderedFontSizes?.push(fontSize);
}

export function createTerminalAdapter(
  parentElement: HTMLElement,
  factory: TerminalAdapterFactory,
  environment: TerminalAdapterEnvironment = browserTerminalAdapterEnvironment,
  onBrowserResize: (
    geometry: TerminalGeometry | undefined,
    resizeTarget?: TerminalGeometry,
    ownFit?: TerminalGeometry,
  ) => void = () => undefined,
  nativeRows?: number,
  initialWatcherPane?: PaneGrid,
  initialAwaitingWatcherWidth = false,
): TerminalAdapter {
  const terminal = factory.createTerminal();
  // The phone scrolls a frozen pane inside a smaller viewport.
  const viewport = parentElement.closest?.<HTMLElement>("[data-terminal-view]");
  const browserWindow = globalThis as typeof globalThis & { __cairnPaneXtermRenderedColumns?: number[] };
  if (browserWindow.__cairnPaneXtermRenderedColumns !== undefined) {
    terminal.onRender(() => recordTerminalRender(terminal.cols, terminal.options.fontSize));
  }
  const fitAddon = factory.createFitAddon();
  const addons = [fitAddon, ...(factory.createAdditionalAddons?.() ?? [])];
  const dataSubscriptions = new Set<TerminalDataSubscription>();
  let browserResizeTimeout: ReturnType<typeof setTimeout> | undefined;
  let currentNativeRows = clampNativeDimension(nativeRows);
  let currentNativeColumns: number | undefined;
  let lastReportedGeometry: TerminalGeometry | undefined;
  let lastReportedResizeTarget: TerminalGeometry | undefined;
  let lastReportedOwnFit: TerminalGeometry | undefined;
  let hostResizeObserver: ResizeObserver | undefined;
  let resizeHeldForLayout = false;
  // Set when a hold ends, so the next report goes out even if the fit looks unchanged.
  let refitOwed = false;
  let stopWatchingLayout: (() => void) | undefined;
  let stopWatchingHolds: (() => void) | undefined;
  let stopWatchingQuestions: (() => void) | undefined;
  let hasReportedGeometry = false;
  let terminalRowHeight = 0;
  let shouldFollowAfterResize: boolean | undefined;
  let disposed = false;
  let operatorFontSize = terminal.options.fontSize;
  let watcherPane = initialWatcherPane;
  let awaitingWatcherWidth = initialAwaitingWatcherWidth;
  let fitProbe: TerminalFitProbe | undefined;
  let gridIsWatcherPane = false;
  const watcherFitActive = (): boolean => watcherPane !== undefined && fitProbe !== undefined;
  // The grid only matches the pane once a frame has resized it, so the rendered check waits for that.
  const settleWatcherFont = (): void => {
    if (watcherPane === undefined || fitProbe === undefined || !gridIsWatcherPane) {
      return;
    }
    const box = fitProbe.box();
    const currentSize = terminal.options.fontSize;
    if (box === undefined || currentSize === undefined) {
      return;
    }
    const probe = fitProbe;
    terminal.options.fontSize = settleWatcherFontSize({
      box,
      pane: watcherPane,
      fontSize: currentSize,
      readRender: (candidateSize) => {
        terminal.options.fontSize = candidateSize;
        const screen = probe.screen();
        const fittedColumns = fitAddon.proposeDimensions()?.cols;
        return screen === undefined || fittedColumns === undefined ? undefined : { screen, fittedColumns };
      },
      onColumnsDisagree: (message) => environment.reportDiagnostic?.(message),
    });
  };
  const fitWatcherFont = (): void => {
    if (watcherPane === undefined || fitProbe === undefined) {
      return;
    }
    const box = fitProbe.box();
    if (box === undefined) {
      return;
    }
    const probe = fitProbe;
    // Each size set on the terminal re-measures and redraws it, so candidates are judged off it.
    terminal.options.fontSize = watcherFontSize({
      box,
      pane: watcherPane,
      measureCell: (candidateSize) => probe.cellAt(candidateSize),
    });
    settleWatcherFont();
    // Left at the cursor's old place, it keeps the box scrolling over the larger text until the cursor moves.
    if (terminal.textarea !== undefined) terminal.textarea.style.left = terminal.textarea.style.top = "";
  };
  // The page's own fit at the operator's text size. A watcher's text is scaled to someone else's
  // grid, so the fit is measured at the operator's size and then the watcher's size is restored.
  const measureOwnFit = (heldFit: TerminalGeometry | undefined): TerminalGeometry | undefined => {
    if (parentElement.clientWidth === 0 || parentElement.clientHeight === 0) {
      return undefined;
    }
    if (operatorFontSize === undefined || fitProbe === undefined) {
      return heldFit;
    }
    return validGeometry(fitProbe.fitAt(operatorFontSize)) ?? heldFit;
  };
  let shrinksToFrames = false;
  // The page's own fit is still measured at the operator's size, so shrinking sends no resize.
  const shrinkToFrame = (columns: number, rows: number): void => {
    if (!shrinksToFrames) return;
    const box = fitProbe?.box();
    if (box === undefined || operatorFontSize === undefined) return;
    const probe = fitProbe!;
    terminal.options.fontSize = Math.min(operatorFontSize,
      watcherFontSize({ box, pane: { columns, rows }, measureCell: (size) => probe.cellAt(size) }));
  };
  const scrollToBottom = (): void => {
    parentElement.scrollTop = parentElement.scrollHeight;
  };
  const questionHeld = (): boolean => environment.layoutSettling?.isQuestionHeld?.() === true;
  const revealPicker = (): void => {
    // With the keyboard open on a phone, the pane hold places both boxes, at the start of a long question.
    if (viewport?.closest?.('[data-agent-surface-layout="phone"] [data-soft-keyboard="open"]') != null) return;
    scrollToBottom();
    if (viewport != null) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  };
  const isNearBottom = (): boolean => {
    const distanceFromBottom = Math.max(
      0,
      parentElement.scrollHeight - parentElement.clientHeight - parentElement.scrollTop,
    );
    return distanceFromBottom <= terminalRowHeight;
  };
  const reportBrowserGeometry = (force = false): void => {
    if (watcherFitActive()) {
      fitWatcherFont();
    }
    const fitted = proposedGeometry(fitAddon);
    const ownFit = measureOwnFit(fitted);
    const measurement = measuredTerminalGeometry(
      watcherFitActive() ? fitted : ownFit ?? fitted,
      watcherPane?.rows ?? currentNativeRows,
      watcherPane?.columns ?? currentNativeColumns,
    );
    const measuredGeometry = awaitingWatcherWidth ? undefined : measurement?.geometry;
    if (measurement !== undefined) {
      recordTerminalFitRows(measurement.fitRows);
    }
    if (measurement !== undefined && parentElement.clientHeight > 0) {
      terminalRowHeight = parentElement.clientHeight / measurement.fitRows;
    }
    const resizeTarget = ownFit ?? measurement?.resizeTarget;
    if (
      !force
      && hasReportedGeometry
      && measuredGeometry?.width === lastReportedGeometry?.width
      && measuredGeometry?.height === lastReportedGeometry?.height
      && resizeTarget?.width === lastReportedResizeTarget?.width
      && resizeTarget?.height === lastReportedResizeTarget?.height
      && ownFit?.width === lastReportedOwnFit?.width
      && ownFit?.height === lastReportedOwnFit?.height
    ) {
      return;
    }
    hasReportedGeometry = true;
    lastReportedGeometry = measuredGeometry;
    lastReportedResizeTarget = resizeTarget;
    lastReportedOwnFit = ownFit;
    onBrowserResize(measuredGeometry, resizeTarget, ownFit);
  };
  const reportUnlessLayoutMoving = (): void => {
    if (environment.layoutSettling?.isMoving() === true) {
      resizeHeldForLayout = true;
      recordHeldReport();
      return;
    }
    const force = refitOwed;
    refitOwed = false;
    reportBrowserGeometry(force);
  };
  // During a hold the grid still redraws, but nothing measured under the cover is reported. CAI-4035.
  const reportOrHold = (): void => {
    if (environment.layoutSettling?.isMoving() !== true) {
      reportBrowserGeometry();
      return;
    }
    if (watcherFitActive()) {
      fitWatcherFont();
    }
    resizeHeldForLayout = true;
    recordHeldReport();
  };
  // Mid-move, the pane's own size goes out at once but the fit stays the last settled one, so the
  // pane is never resized to the box a layout move shrank. The refit follows the move. CAI-3796.
  const reportPaneGeometry = (): void => {
    if (environment.layoutSettling?.isMoving() !== true || (watcherFitActive() && hasReportedGeometry)) {
      reportBrowserGeometry();
      return;
    }
    if (!hasReportedGeometry) {
      reportOrHold();
      return;
    }
    resizeHeldForLayout = true;
    if (awaitingWatcherWidth) return;
    const width = watcherPane?.columns ?? currentNativeColumns ?? lastReportedResizeTarget?.width;
    const height = watcherPane?.rows ?? currentNativeRows ?? lastReportedResizeTarget?.height;
    if (width === undefined || height === undefined
      || (width === lastReportedGeometry?.width && height === lastReportedGeometry.height)) {
      return;
    }
    lastReportedGeometry = { width, height };
    onBrowserResize(lastReportedGeometry, lastReportedResizeTarget, lastReportedOwnFit);
  };
  const handleBrowserResize = (): void => {
    if (browserResizeTimeout !== undefined) {
      clearTimeout(browserResizeTimeout);
    }
    browserResizeTimeout = setTimeout(() => {
      browserResizeTimeout = undefined;
      if (disposed) {
        return;
      }
      reportUnlessLayoutMoving();
    }, browserResizeDebounceMs);
  };
  // Through the debounce, so the observer's call for the final frame folds into this one report.
  const releaseHeldResize = (): void => {
    if (resizeHeldForLayout && !disposed) {
      resizeHeldForLayout = false;
      refitOwed = true;
      handleBrowserResize();
    }
  };

  try {
    for (const addon of addons) {
      terminal.loadAddon(addon);
    }
    terminal.open(parentElement);
    fitProbe = factory.createFitProbe?.(parentElement);
    // Fit once so the terminal has a grid before the first frame arrives. Frame geometry owns the
    // grid after that, and a settled browser resize reattaches with freshly measured geometry.
    fitAddon.fit();
    reportOrHold();
    if (questionHeld()) {
      revealPicker();
    } else {
      scrollToBottom();
    }
    environment.addResizeListener(handleBrowserResize);
    stopWatchingLayout = environment.layoutSettling?.onSettled(releaseHeldResize);
    stopWatchingHolds = environment.layoutSettling?.onHeld(() => {
      resizeHeldForLayout = true;
    });
    stopWatchingQuestions = environment.layoutSettling?.onQuestionHeld?.(revealPicker);
    hostResizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      // The question holds the grid size, so the picker can fall below the smaller host.
      if (questionHeld()) {
        revealPicker();
      }
      handleBrowserResize();
    });
    hostResizeObserver?.observe(parentElement);
    if (viewport != null) {
      hostResizeObserver?.observe(viewport);
    }
  } catch (error: unknown) {
    hostResizeObserver?.disconnect();
    stopWatchingQuestions?.();
    stopWatchingLayout?.();
    stopWatchingHolds?.();
    for (const addon of addons) {
      addon.dispose();
    }
    terminal.dispose();
    throw error;
  }

  return {
    onData(listener: TerminalDataListener): TerminalDataSubscription {
      if (disposed) {
        return { dispose: () => undefined };
      }
      const dataSubscription = terminal.onData(listener);
      dataSubscriptions.add(dataSubscription);
      let active = true;
      return {
        dispose(): void {
          if (!active) {
            return;
          }
          active = false;
          dataSubscriptions.delete(dataSubscription);
          dataSubscription.dispose();
        },
      };
    },
    setNativeRows(nextNativeRows?: number): void {
      if (disposed) {
        return;
      }
      const clampedNativeRows = clampNativeDimension(nextNativeRows);
      if (currentNativeRows === clampedNativeRows) {
        return;
      }
      currentNativeRows = clampedNativeRows;
      reportPaneGeometry();
    },
    setSettledGeometry(settledRows?: number, settledColumns?: number): void {
      if (disposed) {
        return;
      }
      const clampedRows = clampNativeDimension(settledRows);
      const clampedColumns = clampNativeDimension(settledColumns);
      if (currentNativeRows === clampedRows && currentNativeColumns === clampedColumns) {
        return;
      }
      currentNativeRows = clampedRows;
      currentNativeColumns = clampedColumns;
      reportPaneGeometry();
    },
    setFontSize(fontSize: number): void {
      if (disposed) {
        return;
      }
      operatorFontSize = fontSize;
      if (watcherFitActive()) {
        // The grid stays the watched pane's; only this page's own fit moved.
        reportOrHold();
        return;
      }
      terminal.options.fontSize = fontSize;
      fitAddon.fit();
      reportOrHold();
    },
    setWatcherPane(pane?: PaneGrid, awaitingWidth = false): void {
      if (disposed || (pane?.columns === watcherPane?.columns && pane?.rows === watcherPane?.rows
        && awaitingWidth === awaitingWatcherWidth)) {
        return;
      }
      const wasFitting = watcherFitActive();
      watcherPane = pane;
      awaitingWatcherWidth = awaitingWidth;
      gridIsWatcherPane = false;
      if (wasFitting && !watcherFitActive() && operatorFontSize !== undefined) {
        terminal.options.fontSize = operatorFontSize;
        fitAddon.fit();
      }
      reportOrHold();
    },
    shrinkToFrames(): void {
      shrinksToFrames = true;
    },
    resize(columns: number, rows: number): void {
      if (disposed) {
        return;
      }
      shouldFollowAfterResize = isNearBottom();
      terminal.resize(columns, rows);
      shrinkToFrame(columns, rows);
      gridIsWatcherPane = columns === watcherPane?.columns && rows === watcherPane.rows;
      settleWatcherFont();
    },
    reset(): void {
      if (disposed) {
        return;
      }
      terminal.reset();
    },
    write(bytes: Uint8Array): void {
      if (disposed) {
        return;
      }
      const shouldFollowOutput = shouldFollowAfterResize ?? isNearBottom();
      shouldFollowAfterResize = undefined;
      terminal.write(bytes, () => {
        if (disposed) {
          return;
        }
        if (questionHeld()) {
          revealPicker();
        } else if (shouldFollowOutput) {
          scrollToBottom();
        }
      });
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (browserResizeTimeout !== undefined) {
        clearTimeout(browserResizeTimeout);
        browserResizeTimeout = undefined;
      }
      environment.removeResizeListener(handleBrowserResize);
      stopWatchingLayout?.();
      stopWatchingHolds?.();
      stopWatchingQuestions?.();
      hostResizeObserver?.disconnect();
      for (const dataSubscription of dataSubscriptions) {
        dataSubscription.dispose();
      }
      dataSubscriptions.clear();
      for (const addon of addons) {
        addon.dispose();
      }
      terminal.dispose();
    },
  };
}
