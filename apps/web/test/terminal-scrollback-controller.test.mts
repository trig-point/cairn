import { shareSwipe } from "../src/features/terminal/swipeScroll.ts";
import assert from "node:assert/strict";
import test from "node:test";

import type { PaneRecentState } from "../src/features/recent-history/state.ts";
import type { TerminalFrameApplication } from "../src/features/terminal/adapter.ts";
import { createPaneScrollback, type ScrollbackTerminal } from "../src/features/terminal/scrollback.ts";

interface QueuedWrite {
  readonly data: string;
  readonly callback: (() => void) | undefined;
}

/**
 * Enough of xterm for the scrollback: writes wait in a queue until `parse`, as xterm parses them
 * later, and the viewport follows the bottom unless the viewer scrolled away from it.
 */
class FakeTerminal implements ScrollbackTerminal {
  public readonly rows = 5;
  public readonly options = { scrollback: 1_000 };
  public baseY = 0;
  public viewportY = 0;
  public readonly queue: QueuedWrite[] = [];
  public bufferType = "normal";
  readonly #scrollListeners = new Set<() => void>();

  public readonly buffer = {
    active: {
      get type(): string {
        return terminalOf(this).bufferType;
      },
      get baseY(): number {
        return terminalOf(this).baseY;
      },
      get viewportY(): number {
        return terminalOf(this).viewportY;
      },
      get length(): number {
        return terminalOf(this).baseY + terminalOf(this).rows;
      },
      getLine: (): { translateToString(): string } => ({ translateToString: () => "" }),
    },
  };

  public constructor() {
    activeOwners.set(this.buffer.active, this);
  }

  public write(data: string, callback?: () => void): void {
    this.queue.push({ data, callback });
  }

  /** Parses every queued write, as xterm does after the current task. */
  public parse(): void {
    while (this.queue.length > 0) {
      this.parseNext();
    }
  }

  public parseNext(): void {
    const next = this.queue.shift();
    if (next === undefined) {
      return;
    }
    if (next.data.startsWith("\u001bc")) this.reset();
    const lineFeeds = next.data.split("\n").length - 1;
    if (lineFeeds > 0) {
      const following = this.viewportY === this.baseY;
      this.baseY += lineFeeds;
      if (following) {
        this.viewportY = this.baseY;
      }
      this.#fireScroll();
    }
    next.callback?.();
  }

  public reset(): void {
    this.baseY = 0;
    this.viewportY = 0;
    this.#fireScroll();
  }

  public scrollToLine(line: number): void {
    this.viewportY = Math.max(0, Math.min(line, this.baseY));
    this.#fireScroll();
  }

  public scrollToBottom(): void {
    this.scrollToLine(this.baseY);
  }

  public onResize(): { dispose(): void } {
    return { dispose: () => undefined };
  }

  public onScroll(listener: () => void): { dispose(): void } {
    this.#scrollListeners.add(listener);
    return { dispose: () => this.#scrollListeners.delete(listener) };
  }

  #fireScroll(): void {
    for (const listener of this.#scrollListeners) listener();
  }
}

const activeOwners = new WeakMap<object, FakeTerminal>();

function terminalOf(active: object): FakeTerminal {
  const owner = activeOwners.get(active);
  assert.ok(owner !== undefined);
  return owner;
}

const historyRows = Array.from({ length: 100 }, (_unused, rowIndex) => `line ${String(rowIndex + 1)}`);
const settledRead: PaneRecentState = { kind: "rows", rows: historyRows, truncated: false, coverage: "complete" };
const fullFrame: TerminalFrameApplication = { bytes: new Uint8Array([65]), reset: true, geometry: undefined };
const diffFrame: TerminalFrameApplication = { bytes: new Uint8Array([66]), reset: false, geometry: undefined };

for (const release of ["deadline", "cap", "request-failure", "no-answer"] as const) {
  void test(`${release} keeps a quiet pane eligible for the next history gesture`, (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const terminal = new FakeTerminal();
    let reads = 0;
    const scrollback = createPaneScrollback({
      terminal,
      serializer: { serialize: () => "SCREEN" },
      writeFrame: () => undefined,
      requestRead: () => { reads += 1; return release !== "request-failure" || reads > 1; },
      readState: () => ({ kind: "pending" }),
      onScrolledUpChange: () => undefined,
    });
    try {
      scrollback.writeFrame(fullFrame);
      scrollback.scrollIntent(3);
      if (release === "deadline") context.mock.timers.tick(20_000);
      if (release === "cap") scrollback.writeFrame({ ...diffFrame, bytes: new Uint8Array(2 * 1024 * 1024 + 1) });
      if (release === "no-answer") scrollback.applyRead({ kind: "no-answer", reason: "connection lost" });
      terminal.parse();
      scrollback.scrollIntent(3);
      assert.equal(reads, 2, "ending the read prevented a later gesture from retrying");
    } finally {
      scrollback.dispose();
      context.mock.timers.reset();
    }
  });
}

const screenOnlyRead: PaneRecentState = { kind: "rows", rows: ["SCREEN"], truncated: true, coverage: "screen-only" };

/** An attached scrollback whose every read is answered at once with what `answer` holds. */
function answeredScrollback(answer: () => PaneRecentState, sends: () => boolean = () => true) {
  const terminal = new FakeTerminal();
  let reads = 0;
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "SCREEN" },
    writeFrame: () => undefined,
    requestRead: () => { reads += 1; return sends(); },
    readState: answer,
    onScrolledUpChange: () => undefined,
  });
  scrollback.writeFrame(fullFrame);
  const turn = (): void => {
    scrollback.scrollIntent(3);
    terminal.parse();
  };
  return { terminal, scrollback, turn, reads: () => reads };
}

void test("an agent with no history is read again only after a pause, not at every step of the wheel", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { scrollback, turn, reads } = answeredScrollback(() => screenOnlyRead);
  turn();
  turn();
  context.mock.timers.tick(999);
  turn();
  assert.equal(reads(), 1);
  context.mock.timers.tick(1);
  turn();
  assert.equal(reads(), 2);
  scrollback.dispose();
  context.mock.timers.reset();
});

void test("redrawing held history never empties the terminal before the redraw is parsed", () => {
  const { terminal, scrollback, turn } = answeredScrollback(() => settledRead);
  turn();
  const held = terminal.baseY;
  assert.ok(held > 0);
  scrollback.writeFrame(fullFrame);
  // One parse runs the rewrite's own step; the rewrite itself still waits, and the screen may be painted now.
  terminal.parseNext();
  assert.equal(terminal.baseY, held);
  terminal.parse();
  assert.equal(terminal.baseY, held);
  scrollback.dispose();
});

void test("a screen-only answer keeps the history already held", () => {
  let answer = settledRead;
  const { terminal, scrollback, turn, reads } = answeredScrollback(() => answer);
  turn();
  const held = terminal.baseY;
  scrollback.scrollToLive();
  scrollback.writeFrame(diffFrame);
  answer = screenOnlyRead;
  turn();
  assert.equal(reads(), 2);
  assert.ok(terminal.baseY >= held, `history fell from ${String(held)} to ${String(terminal.baseY)} rows`);
  scrollback.dispose();
});

void test("a failed read over held history does not read again from a scrolled-up view", () => {
  let sent = true;
  const { terminal, scrollback, turn, reads } = answeredScrollback(() => settledRead, () => sent);
  turn();
  scrollback.scrollToLive();
  scrollback.writeFrame(diffFrame);
  sent = false;
  turn();
  terminal.scrollToLine(terminal.baseY - 3);
  turn();
  assert.equal(reads(), 2);
  scrollback.dispose();
});

void test("Back to live cancels distance while the read is pending", () => {
  const terminal = new FakeTerminal();
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "SCREEN" },
    writeFrame: () => undefined,
    requestRead: () => true,
    readState: () => ({ kind: "pending" }),
    onScrolledUpChange: () => undefined,
  });
  scrollback.writeFrame(fullFrame);
  scrollback.scrollIntent(3);
  scrollback.scrollToLive();
  scrollback.applyRead(settledRead);
  terminal.parse();
  assert.equal(terminal.viewportY, terminal.baseY, "settle restored a gesture cancelled by Back to live");
  scrollback.dispose();
});

void test("a pending refresh on existing history uses net distance despite xterm clamping at live", () => {
  const terminal = new FakeTerminal();
  let readState: PaneRecentState = settledRead;
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "SCREEN" },
    writeFrame: () => undefined,
    requestRead: () => true,
    readState: () => readState,
    onScrolledUpChange: () => undefined,
  });
  scrollback.writeFrame(fullFrame);
  scrollback.scrollIntent();
  terminal.parse();
  scrollback.writeFrame(diffFrame);
  readState = { kind: "pending" };
  for (const lines of [3, -6, 3]) {
    scrollback.scrollIntent(lines);
    terminal.scrollToLine(terminal.viewportY - lines);
  }
  scrollback.applyRead(settledRead);
  terminal.parse();
  assert.equal(terminal.viewportY, terminal.baseY, "xterm's clamp replaced the pending gesture's signed sum");
  scrollback.dispose();
});

void test("an unanswered read releases held frames at its deadline and ignores a late reply", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const terminal = new FakeTerminal();
  const written: string[] = [];
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "SCREEN" },
    writeFrame: (frame) => written.push(new TextDecoder().decode(frame.bytes)),
    requestRead: () => true,
    readState: () => ({ kind: "pending" }),
    onScrolledUpChange: () => undefined,
  });
  try {
    scrollback.writeFrame(fullFrame);
    scrollback.scrollIntent(3);
    scrollback.writeFrame({ ...diffFrame, bytes: new TextEncoder().encode("diff A") });
    scrollback.writeFrame({ ...diffFrame, bytes: new TextEncoder().encode("diff B") });
    context.mock.timers.tick(19_999);
    assert.deepEqual(written, ["A"]);
    context.mock.timers.tick(1);
    terminal.parse();
    assert.deepEqual(written, ["A", "diff A", "diff B"]);
    scrollback.applyRead(settledRead);
    terminal.parse();
    assert.equal(terminal.baseY, 0, "the late reply loaded history after capture was abandoned");
    scrollback.writeFrame(diffFrame);
    assert.equal(written.at(-1), "B", "live output stayed frozen after the deadline");
  } finally {
    scrollback.dispose();
    context.mock.timers.reset();
  }
});

void test("a capture exceeding two MiB releases its frames early and ignores a late reply", () => {
  const terminal = new FakeTerminal();
  const written: Uint8Array[] = [];
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "SCREEN" },
    writeFrame: (frame) => written.push(frame.bytes),
    requestRead: () => true,
    readState: () => ({ kind: "pending" }),
    onScrolledUpChange: () => undefined,
  });
  try {
    scrollback.writeFrame(fullFrame);
    scrollback.scrollIntent(3);
    const heldBytes = new Uint8Array(2 * 1024 * 1024).fill(67);
    scrollback.writeFrame({ ...diffFrame, bytes: heldBytes });
    assert.equal(written.length, 1, "the cap released frames before it was exceeded");
    scrollback.writeFrame(diffFrame);
    assert.equal(written.length, 3, "the cap left the terminal frozen");
    assert.deepEqual(written[1], heldBytes);
    assert.deepEqual(written[2], diffFrame.bytes);
    scrollback.applyRead(settledRead);
    terminal.parse();
    assert.equal(terminal.baseY, 0, "the late reply loaded history after the cap released output");
  } finally {
    scrollback.dispose();
  }
});

void test("live diffs after the captured screen make the next scroll read fresh history", () => {
  const terminal = new FakeTerminal();
  let reads = 0;
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "SCREEN" },
    writeFrame: () => undefined,
    requestRead: () => { reads += 1; return true; },
    readState: () => ({ kind: "pending" }),
    onScrolledUpChange: () => undefined,
  });
  scrollback.writeFrame(fullFrame);
  scrollback.scrollIntent();
  scrollback.writeFrame(fullFrame);
  scrollback.writeFrame(diffFrame);
  scrollback.applyRead(settledRead);
  terminal.parse();
  scrollback.scrollToLive();
  scrollback.scrollIntent();
  assert.equal(reads, 2, "output after capture was treated as part of the old history read");
  scrollback.dispose();
});

const readOutcomes: readonly PaneRecentState[] = [
  { kind: "rows", rows: [], truncated: false, coverage: "complete" },
  { kind: "refused", code: "malformed-response", message: "invalid recent rows" },
  { kind: "not-sent", reason: "socket closed" },
  { kind: "no-answer", reason: "connection lost" },
];

for (const outcome of readOutcomes) {
  void test(`a ${outcome.kind} read releases the final full screen and its following diffs`, () => {
    const terminal = new FakeTerminal();
    const written: string[] = [];
    const scrollback = createPaneScrollback({
      terminal,
      serializer: { serialize: () => "SCREEN" },
      writeFrame: (application) => written.push(new TextDecoder().decode(application.bytes)),
      requestRead: () => true,
      readState: () => ({ kind: "pending" }),
      onScrolledUpChange: () => undefined,
    });
    scrollback.writeFrame(fullFrame);
    scrollback.scrollIntent(3);
    scrollback.writeFrame(diffFrame);
    scrollback.writeFrame({ ...fullFrame, bytes: new Uint8Array([67]) });
    const mutableBytes = new Uint8Array([68]);
    scrollback.writeFrame({ ...diffFrame, bytes: mutableBytes });
    mutableBytes[0] = 69;
    scrollback.applyRead(undefined);
    assert.deepEqual(written, ["A"], "a missing answer released the capture");
    scrollback.applyRead(outcome);
    terminal.parse();
    assert.deepEqual(written, ["A", "C", "D"]);
    scrollback.writeFrame(diffFrame);
    assert.deepEqual(written, ["A", "C", "D", "B"], "output remained held after the read settled");
    scrollback.dispose();
  });
}

void test("clearing or disposing a pending capture discards the old pane's frames", () => {
  for (const action of ["clear", "dispose"] as const) {
    const terminal = new FakeTerminal();
    const written: string[] = [];
    const scrollback = createPaneScrollback({
      terminal,
      serializer: { serialize: () => "SCREEN" },
      writeFrame: (application) => written.push(new TextDecoder().decode(application.bytes)),
      requestRead: () => true,
      readState: () => ({ kind: "pending" }),
      onScrolledUpChange: () => undefined,
    });
    scrollback.writeFrame(fullFrame);
    scrollback.scrollIntent(3);
    scrollback.writeFrame(diffFrame);
    scrollback[action]();
    scrollback.applyRead(settledRead);
    terminal.parse();
    assert.deepEqual(written, ["A"]);
    assert.equal(terminal.baseY, 0, "the old pane's history landed after reset");
    scrollback.dispose();
  }
});

void test("a rebuild that restores a scrolled-up view does not count as a new scroll up and read again", () => {
  const terminal = new FakeTerminal();
  let readsSent = 0;
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "" },
    writeFrame: () => undefined,
    requestRead: () => {
      readsSent += 1;
      return true;
    },
    readState: () => settledRead,
    onScrolledUpChange: () => undefined,
  });

  scrollback.writeFrame(fullFrame);
  scrollback.scrollIntent();
  assert.equal(readsSent, 1, "the first scroll up did not read the pane");
  terminal.parse();
  assert.ok(terminal.baseY > 0, "the first read wrote nothing above the screen");

  scrollback.writeFrame(diffFrame);
  scrollback.scrollIntent();
  assert.equal(readsSent, 2, "starting to scroll up after output did not read again");
  terminal.scrollToLine(terminal.baseY - 10);
  // Output keeps arriving while the rebuild waits for xterm.
  scrollback.writeFrame(diffFrame);
  terminal.parse();
  scrollback.writeFrame(diffFrame);
  terminal.parse();

  assert.ok(terminal.viewportY < terminal.baseY, "the rebuild did not keep the viewer scrolled up");
  assert.equal(readsSent, 2, "restoring the viewer's place read the pane again");
  scrollback.dispose();
});

void test("frames that arrive during a rebuild land after it, in order", () => {
  const terminal = new FakeTerminal();
  const written: string[] = [];
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "SCREEN" },
    writeFrame: (application) => {
      written.push(String.fromCharCode(...application.bytes));
      terminal.write(String.fromCharCode(...application.bytes));
    },
    requestRead: () => true,
    readState: () => settledRead,
    onScrolledUpChange: () => undefined,
  });

  scrollback.writeFrame(fullFrame);
  scrollback.scrollIntent();
  scrollback.writeFrame({ ...diffFrame, bytes: new Uint8Array([67]) });
  scrollback.writeFrame({ ...diffFrame, bytes: new Uint8Array([68]) });
  assert.deepEqual(written, ["A"], "a frame was drawn before the rebuild rewrote the screen");
  terminal.parse();
  assert.deepEqual(written, ["A", "C", "D"]);
  scrollback.dispose();
});

void test("attaching and reattaching read nothing and rewrite nothing, and the first scroll up reads once", () => {
  const terminal = new FakeTerminal();
  let readsSent = 0;
  const scrolledUpChanges: boolean[] = [];
  const scrollback = createPaneScrollback({
    terminal,
    serializer: { serialize: () => "" },
    writeFrame: () => undefined,
    requestRead: () => {
      readsSent += 1;
      return true;
    },
    readState: () => settledRead,
    onScrolledUpChange: (scrolledUp) => scrolledUpChanges.push(scrolledUp),
  });

  scrollback.writeFrame(fullFrame);
  scrollback.writeFrame(diffFrame);
  // Returning to the agent, or a resize, delivers the whole screen again.
  scrollback.writeFrame(fullFrame);
  scrollback.clear();
  scrollback.writeFrame(fullFrame);
  terminal.parse();
  assert.equal(readsSent, 0, "opening the agent read its history");
  assert.equal(terminal.baseY, 0, "opening the agent wrote rows above the screen");
  assert.deepEqual(scrolledUpChanges, [], "opening the agent moved the view");

  scrollback.scrollIntent();
  assert.equal(readsSent, 1, "the first scroll up did not read the pane");
  terminal.parse();
  assert.ok(terminal.baseY >= historyRows.length, "the read's rows did not land above the screen");
  scrollback.scrollIntent();
  assert.equal(readsSent, 1, "a second scroll up with no new output read again");
  scrollback.dispose();
});

void test("a swipe is spent on the screen, then history, the pane box and the page, and never twice", () => {
  const rooms = { screen: 10, box: 20, history: 30, page: 40 };
  const none = { screen: 0, box: 0, history: 0, page: 0, unspent: 0 };
  const table = [
    [0, rooms, none],
    [5, rooms, { ...none, screen: 5 }],
    [45, rooms, { ...none, screen: 10, history: 30, box: 5 }],
    [120, rooms, { screen: 10, history: 30, box: 20, page: 40, unspent: 20 }],
    // Nothing read yet: the box and page take the distance, so none is left to scroll history by later.
    [50, { ...rooms, history: 0 }, { screen: 10, history: 0, box: 20, page: 20, unspent: 0 }],
    [-25, rooms, { ...none, screen: -10, history: -15 }],
    [-95, rooms, { screen: -10, history: -30, box: -20, page: -35, unspent: 0 }],
  ] as const;
  for (const [distance, room, expected] of table) {
    assert.deepEqual(shareSwipe(distance, room), expected, String(distance));
  }
});
