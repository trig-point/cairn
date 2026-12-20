import { useSyncExternalStore } from "react";

export const TERMINAL_FONT_SIZES = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20] as const;

export type TerminalFontSize = (typeof TERMINAL_FONT_SIZES)[number];

export const DEFAULT_TERMINAL_FONT_SIZE: TerminalFontSize = 15;
const TERMINAL_FONT_SIZE_STORAGE_KEY = "cairn.terminal.font-size";

export interface TerminalFontSizeStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

type TerminalFontSizeDirection = "increase" | "decrease" | "reset";

export interface TerminalFontSizeController {
  readonly getSize: () => TerminalFontSize;
  readonly increase: () => void;
  readonly decrease: () => void;
  readonly reset: () => void;
  readonly handleKeyDown: (
    event: TerminalFontSizeKeyEvent,
    terminalHasFocus: boolean,
  ) => boolean;
}

interface TerminalFontSizeKeyEvent {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly preventDefault: () => void;
}

function browserStorage(): TerminalFontSizeStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function isTerminalFontSize(value: number): value is TerminalFontSize {
  return TERMINAL_FONT_SIZES.some((fontSize) => fontSize === value);
}

function storageFontSize(storage: TerminalFontSizeStorage | undefined): TerminalFontSize {
  if (storage === undefined) {
    return DEFAULT_TERMINAL_FONT_SIZE;
  }
  try {
    const storedValue = storage.getItem(TERMINAL_FONT_SIZE_STORAGE_KEY);
    const parsedValue = Number(storedValue);
    return Number.isInteger(parsedValue) && isTerminalFontSize(parsedValue)
      ? parsedValue
      : DEFAULT_TERMINAL_FONT_SIZE;
  } catch {
    return DEFAULT_TERMINAL_FONT_SIZE;
  }
}

function saveTerminalFontSize(storage: TerminalFontSizeStorage | undefined, fontSize: TerminalFontSize): void {
  if (storage === undefined) {
    return;
  }
  try {
    storage.setItem(TERMINAL_FONT_SIZE_STORAGE_KEY, String(fontSize));
  } catch {
    return;
  }
}

function nextTerminalFontSize(currentSize: TerminalFontSize, direction: Exclude<TerminalFontSizeDirection, "reset">): TerminalFontSize {
  const currentIndex = TERMINAL_FONT_SIZES.indexOf(currentSize);
  const step = direction === "increase" ? 1 : -1;
  const nextIndex = Math.max(0, Math.min(TERMINAL_FONT_SIZES.length - 1, currentIndex + step));
  return TERMINAL_FONT_SIZES[nextIndex] ?? DEFAULT_TERMINAL_FONT_SIZE;
}

function actionForKey(event: TerminalFontSizeKeyEvent, terminalHasFocus: boolean): TerminalFontSizeDirection | undefined {
  if (!terminalHasFocus || (!event.ctrlKey && !event.metaKey)) {
    return undefined;
  }
  if (event.key === "+" || event.key === "=") {
    return "increase";
  }
  if (event.key === "-") {
    return "decrease";
  }
  if (event.key === "0") {
    return "reset";
  }
  return undefined;
}

export interface TerminalFontSizeStore {
  readonly getSize: () => TerminalFontSize;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setSize: (fontSize: TerminalFontSize) => void;
  /** Rereads the stored size without writing it, for a change another tab made. */
  readonly reload: () => void;
}

function createTerminalFontSizeStore(storage: TerminalFontSizeStorage | undefined = browserStorage()): TerminalFontSizeStore {
  let currentSize = storageFontSize(storage);
  const listeners = new Set<() => void>();
  const showSize = (nextSize: TerminalFontSize): boolean => {
    if (nextSize === currentSize) {
      return false;
    }
    currentSize = nextSize;
    for (const listener of listeners) {
      listener();
    }
    return true;
  };
  return {
    getSize: () => currentSize,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSize: (nextSize) => {
      if (showSize(nextSize)) {
        saveTerminalFontSize(storage, nextSize);
      }
    },
    reload: () => {
      showSize(storageFontSize(storage));
    },
  };
}

/**
 * Follows a size chosen in another tab, which the browser reports as a storage event on the window.
 * A null key is another tab clearing storage. Writing back would recreate a key that tab removed.
 */
function followOtherTabs(store: TerminalFontSizeStore, tabs: EventTarget): () => void {
  const onStorage = (event: Event): void => {
    const { key } = event as StorageEvent;
    if (key === null || key === TERMINAL_FONT_SIZE_STORAGE_KEY) {
      store.reload();
    }
  };
  tabs.addEventListener("storage", onStorage);
  return () => tabs.removeEventListener("storage", onStorage);
}

let browserStore: TerminalFontSizeStore | undefined;

/** One store per page, so Settings and every open terminal read the same size. */
export function browserTerminalFontSizeStore(): TerminalFontSizeStore {
  if (browserStore === undefined) {
    const store = createTerminalFontSizeStore();
    if (typeof globalThis.addEventListener === "function") {
      followOtherTabs(store, globalThis);
    }
    browserStore = store;
  }
  return browserStore;
}

export function useTerminalFontSize(store: TerminalFontSizeStore = browserTerminalFontSizeStore()): TerminalFontSize {
  return useSyncExternalStore(store.subscribe, store.getSize, () => DEFAULT_TERMINAL_FONT_SIZE);
}

/**
 * The terminal's size steps and shortcuts over a store. Given a store, the caller subscribes to it;
 * without one, the controller keeps its own and reports each change through onChange.
 */
export function createTerminalFontSizeController(
  options: { readonly onChange: (fontSize: TerminalFontSize) => void; readonly storage?: TerminalFontSizeStorage } | { readonly store: TerminalFontSizeStore },
): TerminalFontSizeController {
  let sizeStore: TerminalFontSizeStore;
  if ("store" in options) {
    sizeStore = options.store;
  } else {
    sizeStore = createTerminalFontSizeStore(options.storage ?? browserStorage());
    sizeStore.subscribe(() => options.onChange(sizeStore.getSize()));
  }

  const applyDirection = (direction: TerminalFontSizeDirection): void => {
    sizeStore.setSize(direction === "reset" ? DEFAULT_TERMINAL_FONT_SIZE : nextTerminalFontSize(sizeStore.getSize(), direction));
  };

  return {
    getSize: () => sizeStore.getSize(),
    increase: () => applyDirection("increase"),
    decrease: () => applyDirection("decrease"),
    reset: () => applyDirection("reset"),
    handleKeyDown: (event, terminalHasFocus): boolean => {
      const direction = actionForKey(event, terminalHasFocus);
      if (direction === undefined) {
        return false;
      }
      event.preventDefault();
      applyDirection(direction);
      return true;
    },
  };
}
