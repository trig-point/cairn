import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import xtermModule from "@xterm/xterm";

import {
  createTerminalAdapter,
  writeTerminalFrame,
  type FitAddonAdapter,
  type TerminalAdapterTerminal,
} from "../src/features/terminal/adapter.ts";
import {
  createPaneReducerState,
  reducePaneFrame,
} from "../src/features/terminal/reducer.ts";

function encodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

class RecordingFitAddon implements FitAddonAdapter {
  public readonly calls: string[];
  private proposedDimensions: { readonly cols: number; readonly rows: number } | undefined;

  public constructor(
    calls: string[],
    proposedDimensions: { readonly cols: number; readonly rows: number } | undefined,
  ) {
    this.calls = calls;
    this.proposedDimensions = proposedDimensions;
  }

  public fit(): void {
    this.calls.push("fit");
  }

  public proposeDimensions(): { readonly cols: number; readonly rows: number } | undefined {
    this.calls.push("fit.propose");
    return this.proposedDimensions;
  }

  public setProposedDimensions(
    proposedDimensions: { readonly cols: number; readonly rows: number },
  ): void {
    this.proposedDimensions = proposedDimensions;
  }

  public dispose(): void {
    this.calls.push("fit.dispose");
  }
}


class RecordingTerminal implements TerminalAdapterTerminal {
  public readonly calls: string[];
  public readonly cols = 80;
  public readonly options = { fontSize: 15 };
  private readonly dataListeners = new Set<(input: string) => void>();
  private readonly renderListeners = new Set<() => void>();

  public constructor(calls: string[]) {
    this.calls = calls;
  }

  public open(): void {
    this.calls.push("terminal.open");
  }

  public loadAddon(): void {
    this.calls.push("terminal.loadAddon");
  }

  public onData(listener: (input: string) => void): { dispose(): void } {
    this.calls.push("terminal.onData");
    this.dataListeners.add(listener);
    let active = true;
    return {
      dispose: (): void => {
        if (!active) {
          return;
        }
        active = false;
        this.dataListeners.delete(listener);
        this.calls.push("terminal.onData.dispose");
      },
    };
  }

  public onRender(listener: () => void): { dispose(): void } {
    this.renderListeners.add(listener);
    return {
      dispose: (): void => {
        this.renderListeners.delete(listener);
      },
    };
  }

  public emitData(input: string): void {
    for (const listener of this.dataListeners) {
      listener(input);
    }
  }

  public resize(columns: number, rows: number): void {
    this.calls.push(`terminal.resize:${columns}x${rows}`);
  }

  public reset(): void {
    this.calls.push("terminal.reset");
  }

  public write(bytes: Uint8Array, callback?: () => void): void {
    this.calls.push(`terminal.write:${bytes.byteLength}`);
    callback?.();
  }

  public dispose(): void {
    this.renderListeners.clear();
    this.calls.push("terminal.dispose");
  }
}

void test("forwards terminal data to subscribed listeners and disposes the input seam", () => {
  const calls: string[] = [];
  const terminal = new RecordingTerminal(calls);
  const adapter = createTerminalAdapter(
    {} as HTMLElement,
    {
      createTerminal: () => terminal,
      createFitAddon: () => new RecordingFitAddon(calls, undefined),
    },
    {
      addResizeListener: () => undefined,
      removeResizeListener: () => undefined,
    },
  );
  const receivedInputs: string[] = [];
  const subscription = adapter.onData((input) => receivedInputs.push(input));

  terminal.emitData("\r");
  terminal.emitData("\x1b[B");
  subscription.dispose();
  terminal.emitData("\x03");
  adapter.dispose();

  assert.deepEqual(receivedInputs, ["\r", "\x1b[B"]);
  assert.deepEqual(calls, [
    "terminal.loadAddon",
    "terminal.open",
    "fit",
    "fit.propose",
    "terminal.onData",
    "terminal.onData.dispose",
    "fit.dispose",
    "terminal.dispose",
  ]);
});

void test("requests the native row count when it exceeds the rows that fit", () => {
  const calls: string[] = [];
  const observedGeometries: unknown[] = [];
  const adapter = createTerminalAdapter(
    {} as HTMLElement,
    {
      createTerminal: () => new RecordingTerminal(calls),
      createFitAddon: () => new RecordingFitAddon(calls, { cols: 97, rows: 30 }),
    },
    {
      addResizeListener: () => undefined,
      removeResizeListener: () => undefined,
    },
    (reportedGeometry?: unknown) => observedGeometries.push(reportedGeometry),
    61,
  );

  assert.deepEqual(observedGeometries, [{ width: 97, height: 61 }]);
  adapter.dispose();
});

void test("opening scrolls once and writes preserve a reader unless already near the bottom", () => {
  const scrollHost = {
    clientHeight: 400,
    scrollHeight: 1_000,
    scrollTop: 0,
  };
  const host = scrollHost as HTMLElement;
  const adapter = createTerminalAdapter(
    host,
    {
      createTerminal: () => new RecordingTerminal([]),
      createFitAddon: () => new RecordingFitAddon([], { cols: 80, rows: 24 }),
    },
    {
      addResizeListener: () => undefined,
      removeResizeListener: () => undefined,
    },
  );

  assert.equal(host.scrollTop, 1_000);
  adapter.resize(80, 61);
  scrollHost.scrollHeight = 1_400;
  adapter.write(Uint8Array.from([0]));
  assert.equal(host.scrollTop, 1_400);
  host.scrollTop = 300;
  adapter.resize(80, 61);
  assert.equal(host.scrollTop, 300);
  adapter.write(Uint8Array.from([1]));
  assert.equal(host.scrollTop, 300);
  host.scrollTop = 985;
  adapter.write(Uint8Array.from([2]));
  assert.equal(host.scrollTop, 1_400);
  adapter.dispose();
});

function xtermAdapter() {
  const xterm = new xtermModule.Terminal({ allowProposedApi: true });
  const adapter = createTerminalAdapter(
    {} as HTMLElement,
    {
      createTerminal: () => ({
        get cols() { return xterm.cols; },
        options: {},
        open: () => undefined,
        loadAddon: () => undefined,
        onData: (listener) => xterm.onData(listener),
        onRender: (listener) => xterm.onRender(listener),
        resize: (columns, rows) => xterm.resize(columns, rows),
        reset: () => xterm.reset(),
        write: (bytes, callback) => xterm.write(bytes, callback),
        dispose: () => xterm.dispose(),
      }),
      createFitAddon: () => new RecordingFitAddon([], undefined),
    },
    { addResizeListener: () => undefined, removeResizeListener: () => undefined },
  );
  return { xterm, adapter };
}

void test("a replacement frame never leaves the screen empty before its bytes are drawn", async () => {
  // Two full frames a busy Codex pane sent: its first, and the one that replaced a full frame history.
  const recorded = JSON.parse(
    readFileSync(new URL("./fixtures/terminal-flash-frames.json", import.meta.url), "utf8"),
  ) as { readonly geometry: { readonly width: number; readonly height: number }; readonly data: string }[];
  const { xterm, adapter } = xtermAdapter();
  const screen = (): string => Array.from(
    { length: xterm.rows },
    (_unused, row) => xterm.buffer.active.getLine(xterm.buffer.active.baseY + row)?.translateToString(true) ?? "",
  ).join("\n").trim();
  const drawn = (): Promise<void> => new Promise((resolve) => xterm.write("", resolve));
  const [first, replacement] = recorded.map((frame) => ({
    bytes: new Uint8Array(Buffer.from(frame.data, "base64")),
    reset: true,
    geometry: frame.geometry,
  }));

  writeTerminalFrame(adapter, first!);
  writeTerminalFrame(adapter, { bytes: new TextEncoder().encode("\r\n".repeat(100) + "kept"), reset: false, geometry: undefined });
  await drawn();
  writeTerminalFrame(adapter, replacement!);
  assert.notEqual(screen(), "", "the old picture must stay until the new one is drawn");
  await drawn();

  assert.notEqual(screen(), "");
  assert.equal(xterm.buffer.active.length, xterm.rows, "the replacement must still clear what was above the screen");
  adapter.dispose();
});

type XtermTerminal = ReturnType<typeof xtermAdapter>["xterm"];

/** Everything a reader can see of the screen: cells, the cursor and whether it shows, modes and the buffer. */
async function xtermPicture(xterm: XtermTerminal) {
  await new Promise<void>((resolve) => xterm.write("", resolve));
  const buffer = xterm.buffer.active;
  const cells = Array.from({ length: xterm.rows * xterm.cols }, (_unused, index) => {
    const cell = buffer.getLine(buffer.baseY + Math.floor(index / xterm.cols))!.getCell(index % xterm.cols)!;
    return [
      cell.getChars() || " ", cell.getWidth(), cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(),
      cell.isBold(), cell.isDim(), cell.isItalic(), cell.isUnderline(), cell.isInverse(), cell.isInvisible(),
    ].join(" ");
  });
  const core = xterm as unknown as { readonly _core: { readonly coreService: { readonly isCursorHidden: boolean } } };
  return {
    cells, cursor: [buffer.cursorX, buffer.cursorY], cursorHidden: core._core.coreService.isCursorHidden,
    buffer: buffer.type, modes: { ...xterm.modes },
  };
}

/** A row of old text on every line of the screen, down to the last. */
function filledRows(rows: number): Uint8Array {
  return new TextEncoder().encode(Array.from({ length: rows }, (_unused, row) => `\u001b[${row + 1};1H\u001b[31mold text on row ${row + 1}\u001b[0m`).join(""));
}

void test("a repaint drawn over the screen gives the reset's picture and keeps the rows above it", async () => {
  // Three frames a busy Codex pane sent in a row: a full one, a diff, and a repaint of the whole screen.
  const recorded = JSON.parse(
    readFileSync(new URL("./fixtures/terminal-repaint-frames.json", import.meta.url), "utf8"),
  ) as { readonly geometry: { readonly width: number; readonly height: number }; readonly full: boolean; readonly data: string }[];
  const play = async (repaintIsFull: boolean) => {
    const { xterm, adapter } = xtermAdapter();
    let state = createPaneReducerState("pane-1");
    const pictures = [];
    for (const [index, frame] of recorded.entries()) {
      const full = index === 0 || (frame.full && repaintIsFull);
      const reduction = reducePaneFrame(state, {
        type: "pane.output", paneId: "pane-1", epoch: 1, sequence: index + 1, full,
        ...(!full && frame.full ? { redraw: true as const } : {}),
        geometry: frame.geometry, epochReason: "resubscribe", data: frame.data,
      });
      assert.equal(reduction.outcome, "applied");
      state = reduction.state;
      writeTerminalFrame(adapter, reduction);
      if (frame.full) pictures.push(await xtermPicture(xterm));
      if (index === 0) {
        // Rows above the screen, then old text down to the last row for the repaint to cover.
        writeTerminalFrame(adapter, { bytes: new TextEncoder().encode("\u001b[32;1H" + "\r\n".repeat(5)), reset: false, geometry: undefined });
        writeTerminalFrame(adapter, { bytes: filledRows(frame.geometry.height), reset: false, geometry: undefined });
      }
    }
    await xtermPicture(xterm);
    const rowsAbove = xterm.buffer.active.baseY;
    adapter.dispose();
    return { pictures, rowsAbove };
  };

  const [drawnOver, afterReset] = [await play(false), await play(true)];

  assert.equal(drawnOver.pictures.length, 2);
  for (const [index, picture] of drawnOver.pictures.entries()) assert.deepEqual(picture, afterReset.pictures[index], `full frame ${index + 1}`);
  assert.deepEqual([drawnOver.rowsAbove, afterReset.rowsAbove], [5, 0]);
});

void test("a repaint leaves no old cell beside a character xterm draws narrower", async () => {
  // Herdr counts a check mark with the emoji selector as two columns and places what follows after both.
  // Like a real repaint, it writes every other cell of the screen.
  const rest = Array.from({ length: 7 }, (_unused, row) => `\u001b[${row + 2};1H${" ".repeat(40)}`).join("");
  const repaint = encodeBytes(new TextEncoder().encode(`\u001b[1;1H\u2714\ufe0f\u001b[1;3H${"done".padEnd(38)}${rest}`));
  const picture = async (full: boolean) => {
    const { xterm, adapter } = xtermAdapter();
    const state = reducePaneFrame(createPaneReducerState("pane-1"), {
      type: "pane.output", paneId: "pane-1", epoch: 1, sequence: 1, full: true,
      geometry: { width: 40, height: 8 }, epochReason: "resubscribe", data: encodeBytes(filledRows(8)),
    });
    writeTerminalFrame(adapter, state);
    writeTerminalFrame(adapter, reducePaneFrame(state.state, {
      type: "pane.output", paneId: "pane-1", epoch: 1, sequence: 2, full, ...(full ? {} : { redraw: true as const }),
      geometry: { width: 40, height: 8 }, epochReason: "resubscribe", data: repaint,
    }));
    const drawn = await xtermPicture(xterm);
    adapter.dispose();
    return drawn;
  };

  assert.deepEqual(await picture(false), await picture(true));
});

void test("a redraw on another grid is drawn at its own size, and ordinary output never resizes", () => {
  const first = reducePaneFrame(createPaneReducerState("pane-1"), {
    type: "pane.output", paneId: "pane-1", epoch: 1, sequence: 1, full: true,
    geometry: { width: 80, height: 24 }, epochReason: "resubscribe", data: encodeBytes(new TextEncoder().encode("a")),
  });
  const next = (redraw: boolean) => reducePaneFrame(first.state, {
    type: "pane.output", paneId: "pane-1", epoch: 1, sequence: 2, full: false, ...(redraw ? { redraw: true as const } : {}),
    geometry: { width: 100, height: 30 }, epochReason: "resubscribe", data: encodeBytes(new TextEncoder().encode("b")),
  });

  assert.deepEqual([next(true).geometry, next(true).reset], [{ width: 100, height: 30 }, false]);
  assert.deepEqual([next(false).geometry, next(false).reset], [undefined, false]);
});

void test("resets the terminal before writing a replacement snapshot", () => {
  const calls: string[] = [];
  const terminal = new RecordingTerminal(calls);
  const adapter = createTerminalAdapter(
    {} as HTMLElement,
    {
      createTerminal: () => terminal,
      createFitAddon: () => new RecordingFitAddon(calls, undefined),
    },
    {
      addResizeListener: () => undefined,
      removeResizeListener: () => undefined,
    },
  );
  let state = createPaneReducerState("pane-1");
  const firstSnapshot = {
    type: "pane.snapshot" as const,
    requestId: "attach-1",
    paneId: "pane-1",
    epoch: 1,
    sequence: 0,
    truncated: false,
    full: true as const,
    geometry: { width: 80, height: 24 },
    epochReason: "resubscribe" as const,
    data: encodeBytes(new TextEncoder().encode("old pane\n")),
  };
  const firstReduction = reducePaneFrame(state, firstSnapshot);
  state = firstReduction.state;
  writeTerminalFrame(adapter, firstReduction);

  const firstOutput = reducePaneFrame(state, {
    type: "pane.output",
    full: false,
    geometry: { width: 80, height: 24 },
    epochReason: "resubscribe",
    paneId: "pane-1",
    epoch: 1,
    sequence: 1,
    data: encodeBytes(new TextEncoder().encode("old output\n")),
  });
  state = firstOutput.state;
  writeTerminalFrame(adapter, firstOutput);

  const secondSnapshot = reducePaneFrame(state, {
    ...firstSnapshot,
    requestId: "attach-2",
    epoch: 2,
    sequence: 0,
    data: encodeBytes(new TextEncoder().encode("fresh pane\n")),
  });
  assert.equal(secondSnapshot.outcome, "applied");
  writeTerminalFrame(adapter, secondSnapshot);

  assert.deepEqual(
    calls.filter((call) => (
      call === "terminal.reset"
      || call.startsWith("terminal.write")
      || call.startsWith("terminal.resize")
    )),
    [
      "terminal.resize:80x24",
      "terminal.write:11",
      "terminal.write:11",
      "terminal.resize:80x24",
      "terminal.write:13",
    ],
  );
  adapter.dispose();
});

type ReportedGeometry = { readonly width: number; readonly height: number };

/** `reported` holds each frame request and `resizeTargets` the pty size sent with it. */
function geometryReporter(): Readonly<{
  reported: Array<{ width: number; height: number } | undefined>;
  resizeTargets: Array<{ width: number; height: number } | undefined>;
  onResize: (geometry?: ReportedGeometry, resizeTarget?: ReportedGeometry) => void;
}> {
  const reported: Array<{ width: number; height: number } | undefined> = [];
  const resizeTargets: Array<{ width: number; height: number } | undefined> = [];
  return {
    reported,
    resizeTargets,
    onResize: (geometry, resizeTarget) => {
      reported.push(geometry === undefined ? undefined : { ...geometry });
      resizeTargets.push(resizeTarget === undefined ? undefined : { ...resizeTarget });
    },
  };
}

void test("asks the resize for each injected fit count while the frame keeps the pane's rows", () => {
  const calls: string[] = [];
  const fitAddon = new RecordingFitAddon(calls, { cols: 120, rows: 61 });
  const reporter = geometryReporter();
  const fitRows: number[] = [];
  const diagnosticsWindow = globalThis as typeof globalThis & { __cairnPaneFitRows?: number[] };
  const previousFitRows = diagnosticsWindow.__cairnPaneFitRows;
  diagnosticsWindow.__cairnPaneFitRows = fitRows;
  const adapter = createTerminalAdapter(
    {} as HTMLElement,
    {
      createTerminal: () => new RecordingTerminal(calls),
      createFitAddon: () => fitAddon,
    },
    { addResizeListener: () => undefined, removeResizeListener: () => undefined },
    reporter.onResize,
    61,
  );

  adapter.setFontSize(14);
  fitAddon.setProposedDimensions({ cols: 120, rows: 65 });
  adapter.setFontSize(13);
  fitAddon.setProposedDimensions({ cols: 120, rows: 70 });
  adapter.setFontSize(12);
  fitAddon.setProposedDimensions({ cols: 120, rows: 65 });
  adapter.setFontSize(13);

  assert.deepEqual(fitRows, [61, 61, 65, 70, 65]);
  assert.deepEqual(reporter.reported, [
    { width: 120, height: 61 },
    { width: 120, height: 61 },
    { width: 120, height: 61 },
    { width: 120, height: 61 },
  ]);
  assert.deepEqual(reporter.resizeTargets, [
    { width: 120, height: 61 },
    { width: 120, height: 65 },
    { width: 120, height: 70 },
    { width: 120, height: 65 },
  ]);
  adapter.dispose();
  if (previousFitRows === undefined) {
    delete diagnosticsWindow.__cairnPaneFitRows;
  } else {
    diagnosticsWindow.__cairnPaneFitRows = previousFitRows;
  }
});
