import type { PaneRecentState } from "../recent-history/index.ts";
import type { TerminalFrameApplication } from "./adapter.ts";

/**
 * Lines xterm keeps above the screen. It matches the most rows one recent read returns, and at
 * xterm's 12 bytes a cell it costs about 2.4 MB for a 200-column terminal.
 */
export const SCROLLBACK_LINES = 1_000;

export const OLDER_ROWS_NOT_SHOWN = "Older rows not shown";
export const EARLIER_ROWS_UNAVAILABLE = "Earlier rows unavailable";
export const ROWS_MAY_BE_MISSING = "Some rows may be missing";

// A partial overlap needs this many matching rows before the seam trusts it.
const MINIMUM_PARTIAL_SEAM_ROWS = 3;
const READ_CAPTURE_TIMEOUT_MS = 20_000;
const MAX_READ_CAPTURE_BYTES = 2 * 1024 * 1024;
// herdr reads by scrolling the live screen, so an agent with no history is not asked at every step of the wheel.
const SCREEN_ONLY_RETRY_MS = 1_000;
const DIM = "\u001b[2m";
const PLAIN = "\u001b[0m";

interface ScrollbackBufferLine {
  translateToString(trimRight?: boolean): string;
}

interface ScrollbackBuffer {
  readonly type: string;
  readonly baseY: number;
  readonly viewportY: number;
  readonly length: number;
  getLine(lineIndex: number): ScrollbackBufferLine | undefined;
}

/** The parts of an xterm terminal the scrollback reads and rewrites. */
export interface ScrollbackTerminal {
  readonly rows: number;
  readonly options: { readonly scrollback?: number };
  readonly buffer: { readonly active: ScrollbackBuffer };
  write(data: string, callback?: () => void): void;
  reset(): void;
  scrollToLine(line: number): void;
  scrollToBottom(): void;
  onScroll(listener: () => void): { dispose(): void };
  onResize(listener: () => void): { dispose(): void };
}

interface ScreenSerializer {
  serialize(options: { readonly scrollback: number; readonly excludeModes: boolean; readonly excludeAltBuffer: boolean }): string;
}

/** The rows of the last settled read, and the line that says what the read could not cover. */
export interface HeldHistory {
  readonly rows: readonly string[];
  readonly headline: string | undefined;
}

/** What a settled read gives the scrollback; undefined while it is still pending. */
export function historyFromRead(state: PaneRecentState): HeldHistory | undefined {
  if (state.kind === "pending") {
    return undefined;
  }
  if (state.kind !== "rows") {
    return { rows: [], headline: EARLIER_ROWS_UNAVAILABLE };
  }
  switch (state.coverage) {
    case "complete":
      return { rows: state.rows, headline: undefined };
    case "screen-only":
      return { rows: state.rows, headline: EARLIER_ROWS_UNAVAILABLE };
    case "limit-reached":
    case "unconfirmed":
      return { rows: state.rows, headline: OLDER_ROWS_NOT_SHOWN };
    default:
      return { rows: state.rows, headline: state.truncated ? OLDER_ROWS_NOT_SHOWN : undefined };
  }
}

function overlapLength(history: readonly string[], screen: readonly string[], start: number): number {
  let length = 0;
  while (
    start + length < history.length
    && length < screen.length
    && history[start + length] === screen[length]
  ) {
    length += 1;
  }
  return length;
}

/**
 * The history rows that sit above the current screen. A read ends with the screen as it was then,
 * so the rows from where today's screen begins are dropped; with no overlap, every row is kept.
 */
export function rowsAboveScreen(
  history: readonly string[],
  screen: readonly string[],
): { readonly rows: readonly string[]; readonly seamFound: boolean } {
  const trimmedHistory = history.map((row) => row.trimEnd());
  const trimmedScreen = screen.map((row) => row.trimEnd());
  const firstCandidate = Math.max(0, trimmedHistory.length - trimmedScreen.length);
  for (let start = firstCandidate; start < trimmedHistory.length; start += 1) {
    const length = overlapLength(trimmedHistory, trimmedScreen, start);
    const reachesEnd = length === trimmedHistory.length - start;
    const matched = trimmedHistory.slice(start, start + length);
    const hasText = matched.some((row) => row.length > 0);
    if ((reachesEnd && length > 0) || (length >= MINIMUM_PARTIAL_SEAM_ROWS && hasText)) {
      return { rows: history.slice(0, start), seamFound: true };
    }
  }
  return { rows: history, seamFound: trimmedHistory.length === 0 };
}

/**
 * Every line written above the screen, oldest first. The coverage headline is not among them: it
 * is drawn over the terminal, since xterm wraps and drops lines in ways only xterm can measure.
 * A read with a headline leaves the first line blank as its place. The gap marker stays in the
 * buffer, where xterm's oldest-first eviction cannot reach it.
 */
export function scrollbackLines(held: HeldHistory, screen: readonly string[]): readonly string[] {
  const { rows, seamFound } = rowsAboveScreen(held.rows, screen);
  const lines = [...rows, ...(seamFound ? [] : [`${DIM}${ROWS_MAY_BE_MISSING}${PLAIN}`])];
  return held.headline === undefined ? lines : ["", ...lines];
}

export interface PaneScrollbackOptions {
  readonly terminal: ScrollbackTerminal;
  readonly serializer: ScreenSerializer;
  readonly writeFrame: (application: TerminalFrameApplication) => void;
  /** Sends one recent read of the pane; false when none was begun. */
  readonly requestRead: () => boolean;
  readonly readState: () => PaneRecentState | undefined;
  readonly onScrolledUpChange: (scrolledUp: boolean) => void;
  /** The coverage headline to draw at the top of the scrollback; undefined unless scrolled there. */
  readonly onTopLabelChange?: (label: string | undefined) => void;
  /** After each rewrite has landed, with the number of lines now above the screen. */
  readonly onRebuilt?: (linesAboveScreen: number) => void;
}

export interface PaneScrollback {
  writeFrame(application: TerminalFrameApplication): void;
  /** Takes the store's state for the pane; only the answer to this scrollback's own read applies. */
  applyRead(state: PaneRecentState | undefined): void;
  /** Signed wheel distance, or zero to begin a history read without moving the viewport. */
  scrollIntent(lines?: number): void;
  scrollToLive(): void;
  /** The terminal now shows another pane, so nothing held belongs to it. */
  clear(): void;
  dispose(): void;
}

export function createPaneScrollback(options: PaneScrollbackOptions): PaneScrollback {
  const { terminal, serializer } = options;
  let held: HeldHistory | undefined;
  // False while the held rows are at most a screen-only answer's own screen.
  let holdsHistory = false;
  let retryPause: ReturnType<typeof setTimeout> | undefined;
  let attached = false;
  let awaitingRead = false;
  let framesSinceRead = 0;
  let rebuilding = false;
  let rebuildAgain = false;
  let heldFrames: TerminalFrameApplication[] = [];
  let readFrames: TerminalFrameApplication[] = [];
  let readFrameBytes = 0;
  let framesAfterCapture = 0;
  let readTimeout: ReturnType<typeof setTimeout> | undefined;
  let stayLiveAfterRebuild = false;
  let preservedDistance: number | undefined;
  let rebuildDistance: number | undefined;
  let generation = 0;
  let scrolledUp = false;
  let topLabel: string | undefined;
  let disposed = false;

  const isScrolledUp = (): boolean => {
    const buffer = terminal.buffer.active;
    return buffer.viewportY < buffer.baseY;
  };
  // Measured from xterm's buffer: once it holds its limit, it has dropped the oldest lines.
  const coverageLabel = (): string | undefined => {
    if (held === undefined || held.headline === EARLIER_ROWS_UNAVAILABLE) {
      return held?.headline;
    }
    const buffer = terminal.buffer.active;
    const lineLimit = terminal.rows + (terminal.options.scrollback ?? SCROLLBACK_LINES);
    return buffer.length >= lineLimit ? OLDER_ROWS_NOT_SHOWN : held.headline;
  };
  const reportScroll = (): void => {
    const buffer = terminal.buffer.active;
    const nextTopLabel = buffer.baseY > 0 && buffer.viewportY === 0 ? coverageLabel() : undefined;
    if (nextTopLabel !== topLabel) {
      topLabel = nextTopLabel;
      options.onTopLabelChange?.(topLabel);
    }
    const nextScrolledUp = isScrolledUp();
    if (nextScrolledUp === scrolledUp) {
      return;
    }
    scrolledUp = nextScrolledUp;
    options.onScrolledUpChange(scrolledUp);
  };
  const scrollSubscription = terminal.onScroll(() => {
    if (disposed || rebuilding) {
      return;
    }
    const wasLive = !scrolledUp;
    reportScroll();
    if (wasLive && scrolledUp) {
      requestReadIfStale();
    }
  });
  // A resize reflows the buffer without a frame, which can drop lines and move the viewer.
  const resizeSubscription = terminal.onResize(() => {
    if (!disposed && !rebuilding) {
      reportScroll();
    }
  });

  const readScreen = (): string[] => {
    const buffer = terminal.buffer.active;
    return Array.from(
      { length: terminal.rows },
      (_unused, rowIndex) => buffer.getLine(buffer.baseY + rowIndex)?.translateToString(true) ?? "",
    );
  };

  const flushHeldFrames = (): void => {
    while (!rebuilding && !awaitingRead && heldFrames.length > 0) {
      const frame = heldFrames.shift();
      if (frame !== undefined) {
        drawFrame(frame);
      }
    }
  };

  // Frames that arrive while the rebuild waits for xterm are held, so the rewrite lands between them.
  const rebuild = (distance?: number): void => {
    if (held === undefined) {
      return;
    }
    if (rebuilding) {
      rebuildAgain = true;
      rebuildDistance = distance ?? rebuildDistance;
      return;
    }
    const requestedDistance = distance ?? rebuildDistance;
    rebuildDistance = undefined;
    const rebuildGeneration = generation;
    rebuilding = true;
    terminal.write("", () => {
      if (disposed || rebuildGeneration !== generation) {
        return;
      }
      const buffer = terminal.buffer.active;
      if (held === undefined || buffer.type !== "normal") {
        finishRebuild();
        return;
      }
      const distanceFromBottom = requestedDistance ?? buffer.baseY - buffer.viewportY;
      const lines = scrollbackLines(held, readScreen());
      const screen = serializer.serialize({ scrollback: 0, excludeModes: true, excludeAltBuffer: true });
      const history = lines.map((line) => `${line}\r\n`).join("");
      const pushAboveScreen = "\n".repeat(Math.max(0, terminal.rows - 1));
      // Scroll events stay ignored until the rewrite is parsed, so putting the viewer back is not a scroll up.
      // `ESC c` clears inside the write, so no emptied screen is painted while the rewrite waits.
      terminal.write(`\u001bc${history}${pushAboveScreen}\u001b[H${screen}`, () => {
        if (disposed || rebuildGeneration !== generation) {
          return;
        }
        if (!stayLiveAfterRebuild && distanceFromBottom > 0) {
          terminal.scrollToLine(terminal.buffer.active.baseY - distanceFromBottom);
        }
        finishRebuild();
        options.onRebuilt?.(lines.length);
      });
    });
  };

  function finishRebuild(): void {
    rebuilding = false;
    flushHeldFrames();
    if (rebuildAgain && !rebuilding) {
      rebuildAgain = false;
      rebuild();
    }
    if (stayLiveAfterRebuild) {
      terminal.scrollToBottom();
      stayLiveAfterRebuild = rebuilding;
    }
    if (!rebuilding) {
      rebuildDistance = undefined;
      reportScroll();
    }
  }

  const holdsOnlyPlaceholder = (): boolean => held?.headline === EARLIER_ROWS_UNAVAILABLE && !holdsHistory;
  const endRetryPause = (): void => {
    clearTimeout(retryPause);
    retryPause = undefined;
  };

  const cancelReadTimeout = (): void => {
    if (readTimeout !== undefined) {
      clearTimeout(readTimeout);
      readTimeout = undefined;
    }
  };

  function holdAnswer(state: Extract<PaneRecentState, { kind: "rows" | "refused" }>, newerFrames: number, capturedFrames: number): void {
    const screenOnly = state.kind === "rows" && state.coverage === "screen-only";
    const full = state.kind === "rows" && !screenOnly;
    // Neither a refused nor a screen-only answer may take away rows the reader already has.
    if (full || held === undefined || held.rows.length === 0 || (screenOnly && !holdsHistory)) {
      held = historyFromRead(state);
      holdsHistory = full && state.rows.length > 0;
    }
    framesSinceRead = full ? newerFrames : Math.max(1, framesSinceRead + capturedFrames);
    if (screenOnly) {
      retryPause = setTimeout(endRetryPause, SCREEN_ONLY_RETRY_MS);
    }
  }

  // Every exit clears capture state; releases retain history and allow the next gesture to retry.
  function endRead(state: Extract<PaneRecentState, { kind: "rows" | "refused" }> | "not-sent" | "release" | "discard" = "release"): void {
    if (!awaitingRead) {
      return;
    }
    const distance = state === "release" || state === "discard" || state === "not-sent" || preservedDistance === undefined
      ? undefined
      : Math.min(SCROLLBACK_LINES, Math.max(preservedDistance > 0 ? 1 : 0, Math.round(preservedDistance)));
    awaitingRead = false;
    cancelReadTimeout();
    preservedDistance = undefined;
    const frames = readFrames;
    readFrames = [];
    readFrameBytes = 0;
    const newerFrames = framesAfterCapture;
    framesAfterCapture = 0;
    if (state === "discard") {
      return;
    }
    const hasAnswer = state !== "release" && state !== "not-sent";
    if (state === "not-sent") {
      // No capture occurred, so the native wheel keeps its own viewport.
      held = { rows: held?.rows ?? [], headline: EARLIER_ROWS_UNAVAILABLE };
      framesSinceRead = 0;
    } else if (hasAnswer) {
      holdAnswer(state, newerFrames, frames.length);
      rebuildDistance = distance;
      stayLiveAfterRebuild = false;
    } else {
      framesSinceRead = Math.max(1, framesSinceRead + frames.length);
      rebuildDistance = undefined;
      stayLiveAfterRebuild = true;
    }
    heldFrames = [...frames, ...heldFrames];
    flushHeldFrames();
    if (state === "not-sent") {
      reportScroll();
      return;
    }
    if (state !== "release") {
      rebuild(distance);
    } else {
      rebuild();
      if (!rebuilding) {
        terminal.scrollToBottom();
        stayLiveAfterRebuild = false;
        reportScroll();
      }
    }
  }

  const sendRead = (lines: number): void => {
    awaitingRead = true;
    const buffer = terminal.buffer.active;
    preservedDistance = lines !== 0 || buffer.baseY === 0 ? buffer.baseY - buffer.viewportY + lines : undefined;
    readFrames = heldFrames;
    heldFrames = [];
    readFrameBytes = readFrames.reduce((bytes, frame) => bytes + frame.bytes.byteLength, 0);
    framesAfterCapture = 0;
    readTimeout = setTimeout(() => endRead(), READ_CAPTURE_TIMEOUT_MS);
    if (!options.requestRead()) {
      endRead("not-sent");
      return;
    }
    applyRead(options.readState());
    if (awaitingRead && readFrameBytes > MAX_READ_CAPTURE_BYTES) {
      endRead();
    }
  };

  // herdr captures an agent's history by scrolling its live pane, so the first read waits for a scroll up.
  function requestReadIfStale(lines = 0, fromGesture = false): void {
    if (attached && !awaitingRead && retryPause === undefined && (held === undefined || framesSinceRead > 0 || (fromGesture && holdsOnlyPlaceholder()))) {
      sendRead(lines);
    }
  }

  function applyRead(state: PaneRecentState | undefined): void {
    if (disposed || !awaitingRead || state === undefined) {
      return;
    }
    const settled = historyFromRead(state);
    if (settled === undefined) {
      return;
    }
    endRead(state.kind === "rows" || state.kind === "refused" ? state : state.kind === "not-sent" ? "not-sent" : "release");
  }

  function writeFrame(application: TerminalFrameApplication): void {
    if (disposed) {
      return;
    }
    if (awaitingRead) {
      // A recent read scrolls the native pane; keep its capture screens out of the viewer's terminal.
      if (application.reset) {
        readFrames = [];
        readFrameBytes = 0;
        framesAfterCapture = 0;
      } else {
        framesAfterCapture += 1;
      }
      readFrames.push({ ...application, bytes: application.bytes.slice() });
      readFrameBytes += application.bytes.byteLength;
      if (readFrameBytes > MAX_READ_CAPTURE_BYTES) {
        endRead();
      }
      return;
    }
    framesSinceRead += 1;
    if (rebuilding) {
      heldFrames.push({ ...application, bytes: application.bytes.slice() });
      return;
    }
    drawFrame(application);
  }

  function drawFrame(application: TerminalFrameApplication): void {
    const buffer = terminal.buffer.active;
    const distance = rebuildDistance ?? buffer.baseY - buffer.viewportY;
    options.writeFrame(application);
    if (!application.reset) {
      return;
    }
    attached = true;
    rebuild(distance);
  }

  return {
    writeFrame,
    applyRead,
    scrollIntent(lines = 0): void {
      if (disposed) {
        return;
      }
      if (awaitingRead) {
        if (preservedDistance !== undefined) {
          preservedDistance += lines;
        } else if (lines !== 0) {
          const buffer = terminal.buffer.active;
          preservedDistance = buffer.baseY - buffer.viewportY + lines;
        }
      } else if ((!scrolledUp || holdsOnlyPlaceholder()) && lines >= 0) {
        // A screen-only or failed read leaves one blank line above, and standing on it must not stop the retry.
        requestReadIfStale(lines, true);
      }
    },
    scrollToLive(): void {
      if (!disposed) {
        if (awaitingRead) preservedDistance = 0;
        if (rebuilding) stayLiveAfterRebuild = true;
        rebuildDistance = undefined;
        terminal.scrollToBottom();
        reportScroll();
      }
    },
    clear(): void {
      endRead("discard");
      const drainRebuild = rebuilding && !disposed;
      generation += 1;
      rebuilding = false;
      rebuildAgain = false;
      rebuildDistance = undefined;
      held = undefined;
      holdsHistory = false;
      endRetryPause();
      preservedDistance = undefined;
      attached = false;
      heldFrames = [];
      readFrames = [];
      readFrameBytes = 0;
      framesAfterCapture = 0;
      stayLiveAfterRebuild = false;
      framesSinceRead = 0;
      if (drainRebuild) {
        const clearGeneration = generation;
        rebuilding = true;
        terminal.write("", () => {
          if (disposed || clearGeneration !== generation) return;
          terminal.reset();
          finishRebuild();
        });
      }
      if (!disposed) reportScroll();
    },
    dispose(): void {
      disposed = true;
      this.clear();
      scrollSubscription.dispose();
      resizeSubscription.dispose();
    },
  };
}
