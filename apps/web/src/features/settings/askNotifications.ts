import { useSyncExternalStore } from "react";

const ASK_NOTIFICATIONS_STORAGE_KEY = "cairn.asks.desktop-notifications";

/**
 * Whether this browser shows desktop notifications for new asks. "on" needs both the stored choice and the browser's
 * permission, so a permission taken back in the browser's own settings reads as "blocked" or "off".
 */
export type AskNotificationSetting = "on" | "off" | "blocked" | "unsupported";

const subscribers = new Set<() => void>();
/** The choice for this page when the browser's storage refuses it. */
let pageChoice: { readonly on: boolean; readonly storageError: unknown } | undefined;
/** Why this browser refused to show a notification, such as Chrome on Android, which has the API but not the constructor. */
let showFailure: { readonly error: unknown } | undefined;

function storedOn(): boolean {
  if (pageChoice !== undefined) return pageChoice.on;
  try {
    return window.localStorage.getItem(ASK_NOTIFICATIONS_STORAGE_KEY) === "on";
  } catch (error) {
    pageChoice = { on: false, storageError: error };
    return false;
  }
}

function store(on: boolean): void {
  pageChoice = undefined;
  try {
    window.localStorage.setItem(ASK_NOTIFICATIONS_STORAGE_KEY, on ? "on" : "off");
  } catch (error) {
    pageChoice = { on, storageError: error };
  }
  notifySubscribers();
}

function readSetting(): AskNotificationSetting {
  if (typeof Notification === "undefined" || showFailure !== undefined) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return Notification.permission === "granted" && storedOn() ? "on" : "off";
}

function notifySubscribers(): void {
  for (const subscriber of subscribers) subscriber();
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  // Another tab's choice arrives as a storage event; a permission changed in the browser's settings has no event here.
  window.addEventListener("storage", listener);
  window.addEventListener("focus", listener);
  return () => {
    subscribers.delete(listener);
    window.removeEventListener("storage", listener);
    window.removeEventListener("focus", listener);
  };
}

export interface DesktopNotice {
  readonly title: string;
  readonly body: string;
  /** Notices with the same tag replace each other, so two open tabs leave one on the desktop. */
  readonly tag: string;
  readonly onClick?: (() => void) | undefined;
}

export function showDesktopNotice({ title, body, tag, onClick }: DesktopNotice): void {
  try {
    const notification = new Notification(title, { body, tag, icon: "/icon-192.png" });
    notification.onclick = () => {
      window.focus();
      notification.close();
      onClick?.();
    };
  } catch (error) {
    showFailure = { error };
    notifySubscribers();
  }
}

/** Call from a click: browsers ignore a permission request not started by a person. */
async function turnOn(): Promise<void> {
  if (await Notification.requestPermission() === "granted") {
    showDesktopNotice({ title: "Notifications are on", body: "New asks will show here.", tag: "ask-notifications-on" });
    // Stored only after one showed, or a browser that can't show them would read as on again after a reload.
    if (showFailure === undefined) store(true);
    return;
  }
  notifySubscribers();
}

export function useAskNotificationSetting(): AskNotificationSetting {
  return useSyncExternalStore(subscribe, readSetting, () => "off");
}

export function setAskNotifications(on: boolean): void {
  if (on) void turnOn();
  else store(false);
}
