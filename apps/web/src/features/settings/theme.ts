import { useSyncExternalStore } from "react";

import { subscribeToResolvedTheme } from "../../shared/resolvedTheme.ts";

/** The inline script in index.html reads this same key before first paint. */
const THEME_STORAGE_KEY = "cairn.ui.theme";
export const THEME_CHOICES = ["system", "light", "dark"] as const;
export type ThemeChoice = typeof THEME_CHOICES[number];
export const DEFAULT_THEME_CHOICE: ThemeChoice = "system";

interface ThemeStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function browserStorage(): ThemeStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The stored choice, or System when storage is absent, throws, or holds anything but an offered value. */
function readStoredTheme(storage: ThemeStorage | undefined = browserStorage()): ThemeChoice {
  try {
    return THEME_CHOICES.find((choice) => choice === storage?.getItem(THEME_STORAGE_KEY)) ?? DEFAULT_THEME_CHOICE;
  } catch {
    return DEFAULT_THEME_CHOICE;
  }
}

/** System leaves the attribute off, so every stylesheet falls back to the OS media query. */
function showTheme(choice: ThemeChoice, root: { readonly dataset: DOMStringMap } = document.documentElement): void {
  if (choice === "system") {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = choice;
  }
}

/** The browser's theme-color is the page background, read from the token so the two cannot drift. */
function syncThemeColor(): void {
  const background = getComputedStyle(document.documentElement).getPropertyValue("--color-bg").trim();
  if (background !== "") {
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background);
  }
}

interface ThemeSnapshot {
  readonly choice: ThemeChoice;
  readonly storageAvailable: boolean;
}

let current: ThemeSnapshot | undefined;
const listeners = new Set<() => void>();

function storageReadable(): boolean {
  try {
    return browserStorage()?.getItem(THEME_STORAGE_KEY) !== undefined;
  } catch {
    return false;
  }
}

function publish(snapshot: ThemeSnapshot): void {
  current = snapshot;
  showTheme(snapshot.choice);
  for (const listener of listeners) {
    listener();
  }
}

/** Called before the first render; the inline script in index.html has already set the attribute for first paint. */
export function applyStoredTheme(
  storage: ThemeStorage | undefined = browserStorage(),
  root?: { readonly dataset: DOMStringMap },
): ThemeChoice {
  const choice = readStoredTheme(storage);
  showTheme(choice, root);
  return choice;
}

let following = false;

/** Keeps the theme in step with other tabs, and the browser's theme-color with the resolved theme, for the page's life. */
export function followTheme(): void {
  if (following) {
    return;
  }
  following = true;
  window.addEventListener("storage", (storageEvent) => {
    if (storageEvent.key === null || storageEvent.key === THEME_STORAGE_KEY) {
      publish({ choice: readStoredTheme(), storageAvailable: storageReadable() });
    }
  });
  subscribeToResolvedTheme(syncThemeColor);
  syncThemeColor();
}

function setChoice(choice: ThemeChoice): void {
  const storage = browserStorage();
  let storageAvailable = storage !== undefined;
  try {
    storage?.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // A browser that refuses storage keeps the choice for this page only.
    storageAvailable = false;
  }
  publish({ choice, storageAvailable });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ThemeSnapshot {
  current ??= { choice: readStoredTheme(), storageAvailable: storageReadable() };
  return current;
}

const serverSnapshot: ThemeSnapshot = { choice: DEFAULT_THEME_CHOICE, storageAvailable: false };

export function useThemeChoice(): ThemeSnapshot & { readonly setChoice: (choice: ThemeChoice) => void } {
  return { ...useSyncExternalStore(subscribe, getSnapshot, () => serverSnapshot), setChoice };
}
