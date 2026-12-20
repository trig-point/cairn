import { useSyncExternalStore } from "react";

const UI_ZOOM_STORAGE_KEY = "cairn.ui.zoom";
export const UI_ZOOM_PERCENTS = [80, 90, 100, 110, 125, 150] as const;
export type UiZoomPercent = typeof UI_ZOOM_PERCENTS[number];
export const DEFAULT_UI_ZOOM_PERCENT: UiZoomPercent = 100;

/** Holds the zoom multiplier; styles.css scales the type and spacing tokens and the root font size by it. */
const UI_ZOOM_PROPERTY = "--ui-zoom";

export interface UiZoomStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

interface UiZoomTarget {
  readonly style: Pick<CSSStyleDeclaration, "setProperty">;
}

interface UiZoomSnapshot {
  readonly percent: UiZoomPercent;
  readonly storageAvailable: boolean;
}

interface UiZoomControls extends UiZoomSnapshot {
  readonly setPercent: (percent: UiZoomPercent) => void;
}

const subscribers = new Set<() => void>();
let storageEventWindow: Window | undefined;
let currentSnapshot: UiZoomSnapshot | undefined;
const serverSnapshot: UiZoomSnapshot = { percent: DEFAULT_UI_ZOOM_PERCENT, storageAvailable: false };

function browserLocalStorage(): UiZoomStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function browserRoot(): UiZoomTarget | undefined {
  return typeof document === "undefined" ? undefined : document.documentElement;
}

function isUiZoomPercent(value: unknown): value is UiZoomPercent {
  return typeof value === "number" && UI_ZOOM_PERCENTS.some((percent) => percent === value);
}

function parseUiZoomPercent(stored: string | null | undefined): UiZoomPercent {
  const storedText = stored ?? "";
  return UI_ZOOM_PERCENTS.find((percent) => String(percent) === storedText) ?? DEFAULT_UI_ZOOM_PERCENT;
}

/** The stored zoom, or 100 when storage is absent, throws, or holds anything but an offered value. */
function readStoredUiZoom(storage: UiZoomStorage | undefined = browserLocalStorage()): UiZoomPercent {
  try {
    return parseUiZoomPercent(storage?.getItem(UI_ZOOM_STORAGE_KEY));
  } catch {
    return DEFAULT_UI_ZOOM_PERCENT;
  }
}

function applyUiZoom(percent: UiZoomPercent, target: UiZoomTarget | undefined = browserRoot()): void {
  target?.style.setProperty(UI_ZOOM_PROPERTY, String(percent / 100));
}

/** Called before the first render, so a stored zoom never paints the page at 100 first. */
export function applyStoredUiZoom(
  storage: UiZoomStorage | undefined = browserLocalStorage(),
  target: UiZoomTarget | undefined = browserRoot(),
): UiZoomPercent {
  const percent = readStoredUiZoom(storage);
  applyUiZoom(percent, target);
  return percent;
}

function readSnapshot(storage: UiZoomStorage | undefined): UiZoomSnapshot {
  try {
    return {
      percent: parseUiZoomPercent(storage?.getItem(UI_ZOOM_STORAGE_KEY)),
      storageAvailable: storage !== undefined,
    };
  } catch {
    return { percent: DEFAULT_UI_ZOOM_PERCENT, storageAvailable: false };
  }
}

function getSnapshot(): UiZoomSnapshot {
  currentSnapshot ??= readSnapshot(browserLocalStorage());
  return currentSnapshot;
}

function tryWriteStoredUiZoom(percent: UiZoomPercent, storage: UiZoomStorage | undefined): boolean {
  if (storage === undefined) {
    return false;
  }
  try {
    storage.setItem(UI_ZOOM_STORAGE_KEY, String(percent));
    return true;
  } catch {
    return false;
  }
}

function publish(snapshot: UiZoomSnapshot): void {
  currentSnapshot = snapshot;
  applyUiZoom(snapshot.percent);
  for (const subscriber of subscribers) {
    subscriber();
  }
}

function handleStorageEvent(storageEvent: StorageEvent): void {
  if (storageEvent.key !== null && storageEvent.key !== UI_ZOOM_STORAGE_KEY) {
    return;
  }
  const activeStorage = browserLocalStorage();
  if (storageEvent.storageArea !== null && storageEvent.storageArea !== activeStorage) {
    return;
  }
  publish(readSnapshot(activeStorage));
}

/**
 * Keeps this document's zoom in step with other tabs for the page's whole life. It is not tied to
 * a hook, because the settings page is the only reader and is rarely the route on screen.
 */
export function followUiZoomAcrossTabs(): void {
  const activeWindow = typeof window === "undefined" ? undefined : window;
  if (activeWindow === undefined || activeWindow === storageEventWindow) {
    return;
  }
  storageEventWindow?.removeEventListener("storage", handleStorageEvent);
  activeWindow.addEventListener("storage", handleStorageEvent);
  storageEventWindow = activeWindow;
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

function setUiZoom(percent: UiZoomPercent): void {
  if (!isUiZoomPercent(percent)) {
    return;
  }
  publish({ percent, storageAvailable: tryWriteStoredUiZoom(percent, browserLocalStorage()) });
}

export function useUiZoom(): UiZoomControls {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => serverSnapshot);
  return { ...snapshot, setPercent: setUiZoom };
}
