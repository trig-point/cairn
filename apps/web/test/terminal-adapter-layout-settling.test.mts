import assert from "node:assert/strict";
import test from "node:test";

import {
  createTerminalAdapter,
  type FitAddonAdapter,
  type TerminalAdapterEnvironment,
  type TerminalAdapterTerminal,
  type TerminalGeometry,
} from "../src/features/terminal/adapter.ts";
import { beginLayoutMove, pageLayoutSettling, type LayoutSettling } from "../src/shared/layoutSettling.ts";

const RESIZE_DEBOUNCE_MS = 100;

class SizedFitAddon implements FitAddonAdapter {
  public dimensions = { cols: 120, rows: 40 };

  public fit(): void {}

  public proposeDimensions(): { readonly cols: number; readonly rows: number } {
    return this.dimensions;
  }

  public dispose(): void {}
}

function quietTerminal(): TerminalAdapterTerminal {
  const subscription = { dispose: () => undefined };
  return {
    cols: 120,
    options: { fontSize: 15 },
    open: () => undefined,
    loadAddon: () => undefined,
    onData: () => subscription,
    onRender: () => subscription,
    resize: () => undefined,
    reset: () => undefined,
    write: () => undefined,
    dispose: () => undefined,
  };
}

class ControlledLayout implements LayoutSettling {
  public moving = false;
  public readonly listeners = new Set<() => void>();
  public readonly heldListeners = new Set<() => void>();

  public isMoving(): boolean {
    return this.moving;
  }

  public onHeld(listener: () => void): () => void {
    this.heldListeners.add(listener);
    return () => {
      this.heldListeners.delete(listener);
    };
  }

  public hold(): void {
    this.moving = true;
    for (const listener of this.heldListeners) {
      listener();
    }
  }

  public onSettled(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public settle(): void {
    this.moving = false;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function mountAdapter(layout: LayoutSettling | undefined): {
  readonly fitAddon: SizedFitAddon;
  readonly reports: TerminalGeometry[];
  readonly targets: (TerminalGeometry | undefined)[];
  readonly browserResize: () => void;
  readonly settleGeometry: (rows: number) => void;
  readonly dispose: () => void;
} {
  const fitAddon = new SizedFitAddon();
  const reports: TerminalGeometry[] = [];
  const targets: (TerminalGeometry | undefined)[] = [];
  let resizeListener: (() => void) | undefined;
  const environment: TerminalAdapterEnvironment = {
    addResizeListener: (listener) => {
      resizeListener = listener;
    },
    removeResizeListener: () => undefined,
    ...(layout === undefined ? {} : { layoutSettling: layout }),
  };
  const adapter = createTerminalAdapter(
    {} as HTMLElement,
    { createTerminal: quietTerminal, createFitAddon: () => fitAddon },
    environment,
    (geometry, resizeTarget) => {
      if (geometry !== undefined) {
        reports.push(geometry);
        targets.push(resizeTarget);
      }
    },
  );
  reports.length = 0;
  targets.length = 0;
  return {
    fitAddon,
    reports,
    targets,
    browserResize: () => resizeListener?.(),
    settleGeometry: (rows) => adapter.setSettledGeometry(rows),
    dispose: () => adapter.dispose(),
  };
}

void test("a pane's settled geometry during a layout move refits only after the move ends", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const layout = new ControlledLayout();
  const mounted = mountAdapter(layout);
  layout.moving = true;
  mounted.fitAddon.dimensions = { cols: 120, rows: 6 };
  mounted.settleGeometry(16);
  assert.deepEqual(mounted.reports, [{ width: 120, height: 16 }], "the pane's own rows go out at once");
  assert.deepEqual(mounted.targets, [{ width: 120, height: 40 }], "the fit measured under the question box is not sent mid-move");
  mounted.fitAddon.dimensions = { cols: 120, rows: 16 };
  layout.settle();
  context.mock.timers.tick(RESIZE_DEBOUNCE_MS);
  assert.deepEqual(mounted.targets.at(-1), { width: 120, height: 16 });
  mounted.dispose();
});

void test("a resize during a layout move is reported once, after the move ends", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const layout = new ControlledLayout();
  const mounted = mountAdapter(layout);
  layout.moving = true;
  for (const rows of [39, 37, 35, 33]) {
    mounted.fitAddon.dimensions = { cols: 120, rows };
    mounted.browserResize();
    context.mock.timers.tick(RESIZE_DEBOUNCE_MS + 20);
  }
  assert.deepEqual(mounted.reports, [], "nothing is reported while the layout moves");
  layout.settle();
  context.mock.timers.tick(RESIZE_DEBOUNCE_MS - 1);
  assert.deepEqual(mounted.reports, []);
  context.mock.timers.tick(1);
  assert.deepEqual(mounted.reports, [{ width: 120, height: 33 }]);
  mounted.dispose();
});

void test("an adapter created under a hold reports nothing until it ends, then reports its fit once", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const layout = new ControlledLayout();
  layout.moving = true;
  const fitAddon = new SizedFitAddon();
  const reports: TerminalGeometry[] = [];
  const adapter = createTerminalAdapter(
    {} as HTMLElement,
    { createTerminal: quietTerminal, createFitAddon: () => fitAddon },
    { addResizeListener: () => undefined, removeResizeListener: () => undefined, layoutSettling: layout },
    (geometry) => {
      if (geometry !== undefined) {
        reports.push(geometry);
      }
    },
  );
  adapter.setSettledGeometry(40, 120);
  adapter.setFontSize(14);
  assert.deepEqual(reports, [], "a fit measured under the cover was reported");
  layout.settle();
  context.mock.timers.tick(RESIZE_DEBOUNCE_MS);
  assert.deepEqual(reports, [{ width: 120, height: 40 }]);
  adapter.dispose();
});

// One question replacing another ends a hold and begins the next at once; the last end's report
// releases the pane machine, so it goes out even when nothing was measured. CAI-4035.
void test("a hold reports nothing until the last one ends, then reports the fit once even if unchanged", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const layout = new ControlledLayout();
  const mounted = mountAdapter(layout);
  layout.hold();
  layout.settle();
  layout.hold();
  context.mock.timers.tick(RESIZE_DEBOUNCE_MS);
  assert.deepEqual(mounted.reports, [], "a passing end of the hold reported a fit");
  layout.settle();
  context.mock.timers.tick(RESIZE_DEBOUNCE_MS);
  assert.deepEqual(mounted.reports, [{ width: 120, height: 40 }]);
  mounted.dispose();
});

void test("with no layout moving a resize is reported after the debounce", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const mounted = mountAdapter(new ControlledLayout());
  mounted.fitAddon.dimensions = { cols: 100, rows: 30 };
  mounted.browserResize();
  context.mock.timers.tick(RESIZE_DEBOUNCE_MS);
  assert.deepEqual(mounted.reports, [{ width: 100, height: 30 }]);
  mounted.dispose();
});

void test("a held question follows the visible terminal viewport without resizing the pane", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let viewportScrollTop = 0;
  const viewport = {
    clientHeight: 400,
    scrollHeight: 600,
    get scrollTop(): number {
      return viewportScrollTop;
    },
    set scrollTop(value: number) {
      viewportScrollTop = Math.min(value, this.scrollHeight - this.clientHeight);
    },
  };
  const host = { clientWidth: 360, clientHeight: 600, scrollHeight: 600, scrollTop: 0, closest: () => viewport };
  const observations = new Map<unknown, () => void>();
  const originalObserver = globalThis.ResizeObserver;
  class TestResizeObserver {
    private readonly notify: () => void;

    public constructor(notify: () => void) {
      this.notify = notify;
    }

    public observe(target: unknown): void {
      observations.set(target, this.notify);
    }

    public unobserve(target: unknown): void {
      observations.delete(target);
    }

    public disconnect(): void {
      observations.clear();
    }
  }
  globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
  context.after(() => {
    globalThis.ResizeObserver = originalObserver;
  });

  const fitAddon = new SizedFitAddon();
  const fit = context.mock.method(fitAddon, "fit");
  const terminal = quietTerminal();
  const resize = context.mock.method(terminal, "resize");
  let finishWrite: (() => void) | undefined;
  terminal.write = (_bytes, onWritten) => { finishWrite = onWritten; };
  const onBrowserResize = context.mock.fn();
  const adapter = createTerminalAdapter(
    host as unknown as HTMLElement,
    { createTerminal: () => terminal, createFitAddon: () => fitAddon },
    {
      addResizeListener: () => undefined,
      removeResizeListener: () => undefined,
      layoutSettling: pageLayoutSettling,
    },
    onBrowserResize,
  );
  const endKeyboardHold = beginLayoutMove();
  const endQuestionHold = beginLayoutMove("question");
  try {
    const scrollWhenQuestionAppears = viewport.scrollTop;
    viewport.scrollTop = 0;
    viewport.clientHeight = 300;
    observations.get(viewport)?.();
    const scrollWhenViewportShrinks = viewport.scrollTop;
    viewport.scrollTop = 0;
    adapter.write(Uint8Array.of(65));
    assert.equal(viewport.scrollTop, 0);
    assert.ok(finishWrite);
    finishWrite();
    context.mock.timers.tick(RESIZE_DEBOUNCE_MS);
    assert.deepEqual(
      [scrollWhenQuestionAppears, scrollWhenViewportShrinks, viewport.scrollTop],
      [200, 300, 300],
    );
    assert.equal(host.clientHeight, 600);
    assert.equal(fit.mock.callCount(), 1);
    assert.equal(resize.mock.callCount(), 0);
    assert.equal(onBrowserResize.mock.callCount(), 1);
  } finally {
    adapter.dispose();
    endQuestionHold();
    endKeyboardHold();
  }
});
