import { useSyncExternalStore } from "react";

const CHAT_REFRESH_INTERVAL_STORAGE_KEY = "cairn.chat.refresh-interval";
export const CHAT_REFRESH_INTERVALS_MS = [500, 1_000, 2_000, 5_000] as const;
export type ChatRefreshInterval = typeof CHAT_REFRESH_INTERVALS_MS[number];
export const DEFAULT_CHAT_REFRESH_INTERVAL_MS: ChatRefreshInterval = 1_000;

interface ChatRefreshIntervalStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

interface ChatRefreshIntervalControls {
  readonly interval: ChatRefreshInterval;
  readonly storageAvailable: boolean;
  readonly setInterval: (interval: ChatRefreshInterval) => void;
}

interface ChatRefreshIntervalSnapshot {
  readonly interval: ChatRefreshInterval;
  readonly storageAvailable: boolean;
}

const subscribers = new Set<() => void>();
let storageEventWindow: Window | undefined;
let currentSnapshot: ChatRefreshIntervalSnapshot | undefined;
const serverSnapshot: ChatRefreshIntervalSnapshot = {
  interval: DEFAULT_CHAT_REFRESH_INTERVAL_MS,
  storageAvailable: false,
};

function isChatRefreshInterval(value: unknown): value is ChatRefreshInterval {
  return typeof value === "number"
    && CHAT_REFRESH_INTERVALS_MS.some((interval) => interval === value);
}

function browserLocalStorage(): ChatRefreshIntervalStorage | undefined {
  try {
    if (typeof window === "undefined") {
      return undefined;
    }
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function parseChatRefreshInterval(storedInterval: string | null | undefined): ChatRefreshInterval {
  const storedValue = storedInterval ?? "";
  const matchingInterval = CHAT_REFRESH_INTERVALS_MS.find(
    (interval) => String(interval) === storedValue,
  );
  return matchingInterval ?? DEFAULT_CHAT_REFRESH_INTERVAL_MS;
}

function readSnapshot(
  storage: ChatRefreshIntervalStorage | undefined,
): ChatRefreshIntervalSnapshot {
  try {
    const storedInterval = storage?.getItem(CHAT_REFRESH_INTERVAL_STORAGE_KEY);
    return {
      interval: parseChatRefreshInterval(storedInterval),
      storageAvailable: storage !== undefined,
    };
  } catch {
    return {
      interval: DEFAULT_CHAT_REFRESH_INTERVAL_MS,
      storageAvailable: false,
    };
  }
}

function getSnapshot(): ChatRefreshIntervalSnapshot {
  currentSnapshot ??= readSnapshot(browserLocalStorage());
  return currentSnapshot;
}

function tryWriteStoredChatRefreshInterval(
  interval: ChatRefreshInterval,
  storage: ChatRefreshIntervalStorage | undefined,
): boolean {
  if (!isChatRefreshInterval(interval) || storage === undefined) {
    return false;
  }
  try {
    storage.setItem(CHAT_REFRESH_INTERVAL_STORAGE_KEY, String(interval));
    return true;
  } catch {
    return false;
  }
}

function notifySubscribers(): void {
  for (const subscriber of subscribers) {
    subscriber();
  }
}

function handleStorageEvent(storageEvent: StorageEvent): void {
  if (
    storageEvent.key !== null
    && storageEvent.key !== CHAT_REFRESH_INTERVAL_STORAGE_KEY
  ) {
    return;
  }
  const activeStorage = browserLocalStorage();
  if (storageEvent.storageArea !== null && storageEvent.storageArea !== activeStorage) {
    return;
  }
  currentSnapshot = readSnapshot(activeStorage);
  notifySubscribers();
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  const activeWindow = typeof window === "undefined" ? undefined : window;
  if (activeWindow !== undefined && activeWindow !== storageEventWindow) {
    storageEventWindow?.removeEventListener("storage", handleStorageEvent);
    activeWindow.addEventListener("storage", handleStorageEvent);
    storageEventWindow = activeWindow;
  }
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0 && storageEventWindow !== undefined) {
      storageEventWindow.removeEventListener("storage", handleStorageEvent);
      storageEventWindow = undefined;
    }
  };
}

function setChatRefreshInterval(interval: ChatRefreshInterval): void {
  if (!isChatRefreshInterval(interval)) {
    return;
  }
  currentSnapshot = {
    interval,
    storageAvailable: tryWriteStoredChatRefreshInterval(interval, browserLocalStorage()),
  };
  notifySubscribers();
}

export function useChatRefreshInterval(): ChatRefreshIntervalControls {
  const snapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => serverSnapshot,
  );
  return { ...snapshot, setInterval: setChatRefreshInterval };
}
