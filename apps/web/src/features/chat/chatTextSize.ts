import { CHAT_TEXT_SIZES, DEFAULT_CHAT_TEXT_SIZE, type ChatTextSize } from "@cairn/chat-view/chatTextSize";
import { useSyncExternalStore } from "react";

export { CHAT_TEXT_SIZES, DEFAULT_CHAT_TEXT_SIZE, type ChatTextSize };

/** Its own key: the terminal's text size is a separate choice and never moves with this one. */
const CHAT_TEXT_SIZE_STORAGE_KEY = "cairn.chat.text-size";

interface ChatTextSizeStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

export interface ChatTextSizeStore {
  readonly getSize: () => ChatTextSize;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setSize: (size: ChatTextSize) => void;
  /** Rereads the stored size without writing it, for a change another tab made. */
  readonly reload: () => void;
  readonly increase: () => void;
  readonly decrease: () => void;
  readonly reset: () => void;
}

function browserStorage(): ChatTextSizeStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function isChatTextSize(value: number): value is ChatTextSize {
  return CHAT_TEXT_SIZES.some((size) => size === value);
}

/** The stored size, or the default when storage is absent, throws, or holds anything else. */
function readChatTextSize(storage: ChatTextSizeStorage | undefined = browserStorage()): ChatTextSize {
  if (storage === undefined) {
    return DEFAULT_CHAT_TEXT_SIZE;
  }
  try {
    const stored = storage.getItem(CHAT_TEXT_SIZE_STORAGE_KEY);
    const parsed = stored === null || stored.trim() === "" ? Number.NaN : Number(stored);
    return Number.isInteger(parsed) && isChatTextSize(parsed) ? parsed : DEFAULT_CHAT_TEXT_SIZE;
  } catch {
    return DEFAULT_CHAT_TEXT_SIZE;
  }
}

function saveChatTextSize(storage: ChatTextSizeStorage | undefined, size: ChatTextSize): void {
  try {
    storage?.setItem(CHAT_TEXT_SIZE_STORAGE_KEY, String(size));
  } catch {
    // A browser that refuses storage keeps the size for this page only.
  }
}

function steppedSize(current: ChatTextSize, step: 1 | -1): ChatTextSize {
  const index = Math.max(0, Math.min(CHAT_TEXT_SIZES.length - 1, CHAT_TEXT_SIZES.indexOf(current) + step));
  return CHAT_TEXT_SIZES[index] ?? DEFAULT_CHAT_TEXT_SIZE;
}

function createChatTextSizeStore(storage: ChatTextSizeStorage | undefined = browserStorage()): ChatTextSizeStore {
  let currentSize = readChatTextSize(storage);
  const listeners = new Set<() => void>();
  const showSize = (nextSize: ChatTextSize): boolean => {
    if (nextSize === currentSize) {
      return false;
    }
    currentSize = nextSize;
    for (const listener of listeners) {
      listener();
    }
    return true;
  };
  const setSize = (nextSize: ChatTextSize): void => {
    if (showSize(nextSize)) {
      saveChatTextSize(storage, nextSize);
    }
  };
  return {
    getSize: () => currentSize,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSize,
    reload: () => {
      showSize(readChatTextSize(storage));
    },
    increase: () => setSize(steppedSize(currentSize, 1)),
    decrease: () => setSize(steppedSize(currentSize, -1)),
    reset: () => setSize(DEFAULT_CHAT_TEXT_SIZE),
  };
}

/**
 * Follows a size chosen in another tab, which the browser reports as a storage event on the window.
 * A null key is another tab clearing storage. Writing back would recreate a key that tab removed.
 */
function followOtherTabs(store: ChatTextSizeStore, tabs: EventTarget): () => void {
  const onStorage = (event: Event): void => {
    const { key } = event as StorageEvent;
    if (key === null || key === CHAT_TEXT_SIZE_STORAGE_KEY) {
      store.reload();
    }
  };
  tabs.addEventListener("storage", onStorage);
  return () => tabs.removeEventListener("storage", onStorage);
}

let browserStore: ChatTextSizeStore | undefined;

/** One store per page, made on first use, so Settings and the chat read the same size. */
export function browserChatTextSizeStore(): ChatTextSizeStore {
  if (browserStore === undefined) {
    const store = createChatTextSizeStore();
    if (typeof globalThis.addEventListener === "function") {
      followOtherTabs(store, globalThis);
    }
    browserStore = store;
  }
  return browserStore;
}

export function useChatTextSize(store: ChatTextSizeStore = browserChatTextSizeStore()): ChatTextSize {
  return useSyncExternalStore(store.subscribe, store.getSize, () => DEFAULT_CHAT_TEXT_SIZE);
}
