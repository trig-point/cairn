import assert from "node:assert/strict";
import test from "node:test";

import {
  createTerminalAdapter,
  type FitAddonAdapter,
  type TerminalAdapterEnvironment,
  type TerminalAdapterFactory,
  type TerminalAdapterTerminal,
  type TerminalFitProbe,
} from "../src/features/terminal/adapter.ts";
import { watcherFontSize, type PaneGrid, type TerminalBox } from "../src/features/terminal/watcher-text-fit.ts";

/**
 * Every text size set on xterm re-measures its character and redraws every row. A watcher refit
 * that tried each candidate size on the live terminal held the main thread for up to a second on a
 * loaded machine (CAI-2527), so a refit may set the size once.
 */
const HOST: TerminalBox = { width: 900, height: 500 };
const OPERATOR_FONT_SIZE = 15;

function modelCell(fontSize: number): TerminalBox {
  return { width: Math.round(fontSize * 0.6 * 2) / 2, height: Math.ceil(fontSize * 1.2) };
}

class SizedTerminal implements TerminalAdapterTerminal {
  public cols = 80;
  public rows = 24;
  public readonly sizeChanges: number[] = [];
  private currentFontSize = OPERATOR_FONT_SIZE;
  public readonly options = ((terminal: SizedTerminal) => ({
    get fontSize(): number {
      return terminal.currentFontSize;
    },
    set fontSize(nextSize: number) {
      // xterm ignores a set to the size it already has.
      if (nextSize !== terminal.currentFontSize) {
        terminal.currentFontSize = nextSize;
        terminal.sizeChanges.push(nextSize);
      }
    },
  }))(this);

  public readonly textarea = { style: { left: "1075px", top: "702px" } };

  public open(): void {}
  public loadAddon(): void {}
  public onData(): { dispose(): void } {
    return { dispose: () => undefined };
  }
  public onRender(): { dispose(): void } {
    return { dispose: () => undefined };
  }
  public resize(columns: number, rows: number): void {
    this.cols = columns;
    this.rows = rows;
  }
  public reset(): void {}
  public write(): void {}
  public dispose(): void {}
}

function fitOf(cell: TerminalBox): { cols: number; rows: number } {
  return { cols: Math.floor(HOST.width / cell.width), rows: Math.floor(HOST.height / cell.height) };
}

function createRefitHarness(): { terminal: SizedTerminal; adapter: ReturnType<typeof createTerminalAdapter>; probeCellReads: () => number } {
  const terminal = new SizedTerminal();
  let cellReads = 0;
  const probe: TerminalFitProbe = {
    box: () => HOST,
    cell: () => {
      cellReads += 1;
      return modelCell(terminal.options.fontSize);
    },
    cellAt: (fontSize) => modelCell(fontSize),
    fitAt: (fontSize) => {
      const fit = fitOf(modelCell(fontSize));
      return { width: fit.cols, height: fit.rows };
    },
    screen: () => {
      const cell = modelCell(terminal.options.fontSize);
      return { width: terminal.cols * cell.width, height: terminal.rows * cell.height };
    },
  };
  const fitAddon: FitAddonAdapter = {
    fit: () => undefined,
    proposeDimensions: () => fitOf(modelCell(terminal.options.fontSize)),
    dispose: () => undefined,
  };
  const factory: TerminalAdapterFactory = {
    createTerminal: () => terminal,
    createFitAddon: () => fitAddon,
    createFitProbe: () => probe,
  };
  const environment: TerminalAdapterEnvironment = { addResizeListener: () => undefined, removeResizeListener: () => undefined };
  const host = { clientWidth: HOST.width, clientHeight: HOST.height, scrollTop: 0, scrollHeight: HOST.height } as unknown as HTMLElement;
  const adapter = createTerminalAdapter(host, factory, environment);
  return { terminal, adapter, probeCellReads: () => cellReads };
}

const WATCHED_PANES: readonly PaneGrid[] = [
  { columns: 100, rows: 30 },
  { columns: 220, rows: 60 },
  { columns: 60, rows: 20 },
];

for (const pane of WATCHED_PANES) {
  void test(`a watcher refit to a ${String(pane.columns)}x${String(pane.rows)} pane sets the text size once, to the size that fits`, () => {
    const { terminal, adapter, probeCellReads } = createRefitHarness();
    terminal.sizeChanges.length = 0;
    adapter.setWatcherPane(pane);
    const expectedSize = watcherFontSize({ box: HOST, pane, measureCell: modelCell });
    assert.deepEqual(terminal.sizeChanges, [expectedSize], `live text size changes: ${terminal.sizeChanges.join(", ")}`);
    assert.equal(probeCellReads(), 0);

    // The frame at the pane's grid confirms the size without trying another.
    terminal.sizeChanges.length = 0;
    adapter.resize(pane.columns, pane.rows);
    assert.deepEqual(terminal.sizeChanges, []);
    assert.equal(terminal.options.fontSize, expectedSize);
  });
}

void test("a refit takes the hidden input off the place it had at the larger text size", () => {
  const { terminal, adapter } = createRefitHarness();
  adapter.setWatcherPane({ columns: 220, rows: 60 });
  assert.deepEqual(terminal.textarea.style, { left: "", top: "" });
});
