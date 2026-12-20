import assert from "node:assert/strict";
import test from "node:test";

import {
  createTerminalAdapter,
  type FitAddonAdapter,
  type TerminalAdapterEnvironment,
  type TerminalAdapterFactory,
  type TerminalAdapterTerminal,
  type TerminalGeometry,
} from "../src/features/terminal/adapter.ts";
import {
  createTerminalFontSizeController,
  DEFAULT_TERMINAL_FONT_SIZE,
} from "../src/features/terminal/terminal-text-size.ts";

class RecordingFitAddon implements FitAddonAdapter {
  public fitCallCount = 0;
  public currentDimensions: { readonly cols: number; readonly rows: number };

  public constructor(initialDimensions: { readonly cols: number; readonly rows: number }) {
    this.currentDimensions = initialDimensions;
  }

  public fit(): void {
    this.fitCallCount += 1;
  }

  public proposeDimensions(): { readonly cols: number; readonly rows: number } {
    return this.currentDimensions;
  }

  public dispose(): void {}
}

class RecordingTerminal implements TerminalAdapterTerminal {
  public readonly cols = 80;
  public readonly options = { fontSize: 15 };

  public open(): void {}

  public loadAddon(): void {}

  public onData(): { dispose(): void } {
    return { dispose: () => undefined };
  }

  public onRender(): { dispose(): void } {
    return { dispose: () => undefined };
  }

  public resize(): void {}

  public reset(): void {}

  public write(_bytes: Uint8Array, callback?: () => void): void {
    callback?.();
  }

  public dispose(): void {}
}

function createTextSizeAdapter(options: {
  readonly terminal: RecordingTerminal;
  readonly fitAddon: RecordingFitAddon;
  readonly geometryReports?: TerminalGeometry[];
}): ReturnType<typeof createTerminalAdapter> {
  const geometryReports = options.geometryReports ?? [];
  const environment: TerminalAdapterEnvironment = {
    addResizeListener: () => undefined,
    removeResizeListener: () => undefined,
  };
  const factory: TerminalAdapterFactory = {
    createTerminal: () => options.terminal,
    createFitAddon: () => options.fitAddon,
  };
  return createTerminalAdapter(
    { clientHeight: 400, scrollHeight: 400, scrollTop: 0 } as HTMLElement,
    factory,
    environment,
    (geometry) => {
      if (geometry !== undefined) {
        geometryReports.push(geometry);
      }
    },
  );
}

void test("pressing larger twice sets xterm fontSize two steps up and requests a refit", () => {
  const terminal = new RecordingTerminal();
  const fitAddon = new RecordingFitAddon({ cols: 80, rows: 24 });
  const adapter = createTextSizeAdapter({ terminal, fitAddon });
  const controller = createTerminalFontSizeController({
    onChange: (fontSize) => adapter.setFontSize(fontSize),
  });

  controller.increase();
  controller.increase();

  assert.equal(terminal.options.fontSize, DEFAULT_TERMINAL_FONT_SIZE + 2);
  assert.equal(fitAddon.fitCallCount, 3);
  adapter.dispose();
});

void test("a stored size is restored on the next mount and a throwing read keeps the default", () => {
  const storedValues = new Map<string, string>();
  const storage = {
    getItem: (key: string): string | null => storedValues.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      storedValues.set(key, value);
    },
  };
  const firstMount = createTerminalFontSizeController({
    storage,
    onChange: () => undefined,
  });
  firstMount.increase();
  const nextMount = createTerminalFontSizeController({
    storage,
    onChange: () => undefined,
  });
  const throwingStorage = {
    getItem: (): string => {
      throw new Error("storage blocked");
    },
    setItem: (): void => undefined,
  };

  assert.equal(nextMount.getSize(), DEFAULT_TERMINAL_FONT_SIZE + 1);
  assert.doesNotThrow(() => createTerminalFontSizeController({
    storage: throwingStorage,
    onChange: () => undefined,
  }));
  assert.equal(
    createTerminalFontSizeController({
      storage: throwingStorage,
      onChange: () => undefined,
    }).getSize(),
    DEFAULT_TERMINAL_FONT_SIZE,
  );
});

void test("Ctrl or Cmd plus, minus, and zero work only while the terminal has focus", () => {
  const controller = createTerminalFontSizeController({
    onChange: () => undefined,
  });
  const preventedKeys: string[] = [];
  const pressKey = (key: string, modifiers: { readonly ctrlKey?: boolean; readonly metaKey?: boolean }, terminalHasFocus: boolean): boolean => {
    return controller.handleKeyDown({
      key,
      ctrlKey: modifiers.ctrlKey ?? false,
      metaKey: modifiers.metaKey ?? false,
      preventDefault: () => preventedKeys.push(key),
    }, terminalHasFocus);
  };

  assert.equal(pressKey("+", { ctrlKey: true }, true), true);
  assert.equal(pressKey("-", { metaKey: true }, true), true);
  assert.equal(pressKey("0", { ctrlKey: true }, true), true);
  const sizeAfterFocusedKeys = controller.getSize();
  assert.equal(pressKey("+", { ctrlKey: true }, false), false);
  assert.equal(pressKey("-", { metaKey: true }, false), false);
  assert.equal(pressKey("0", { ctrlKey: true }, false), false);

  assert.equal(sizeAfterFocusedKeys, DEFAULT_TERMINAL_FONT_SIZE);
  assert.deepEqual(preventedKeys, ["+", "-", "0"]);
});
