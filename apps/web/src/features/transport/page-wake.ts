import { PROVIDER_USAGE_VERSION, USAGE_REQUEST_DEADLINE_MS, type UsageGetMessage } from "@cairn/contract";

const wakeBurstMs = 250;
const probeRetryMs = 3_000;
const probeDeadlineMs = USAGE_REQUEST_DEADLINE_MS + 1_000;

export function listenForPageWake(
  onWake: () => void,
  page: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState"> = document,
  browser: Pick<Window, "addEventListener" | "removeEventListener"> = window,
  now: () => number = Date.now,
): () => void {
  let lastWake = -Infinity;
  const wake = (): void => {
    if (page.visibilityState !== "visible") return;
    const time = now();
    if (time >= lastWake && time - lastWake < wakeBurstMs) return;
    lastWake = time;
    onWake();
  };
  const visibilityChanged = (): void => {
    if (page.visibilityState === "visible") wake();
    else lastWake = -Infinity;
  };
  const pageShown = (event: PageTransitionEvent): void => {
    if (event.persisted) wake();
  };
  page.addEventListener("visibilitychange", visibilityChanged);
  browser.addEventListener("focus", wake);
  browser.addEventListener("pageshow", pageShown);
  browser.addEventListener("online", wake);
  return () => {
    page.removeEventListener("visibilitychange", visibilityChanged);
    browser.removeEventListener("focus", wake);
    browser.removeEventListener("pageshow", pageShown);
    browser.removeEventListener("online", wake);
  };
}

export function createFleetWakeProbe(
  send: (payload: string, request: UsageGetMessage) => boolean,
  requestNamespace: string,
) {
  const requestPrefix = requestNamespace + "-";
  let nextRequestNumber = 0;
  const requestIds = new Set<string>();
  let retrySent = false;
  let pending: { retry: ReturnType<typeof setTimeout>; deadline: ReturnType<typeof setTimeout> } | undefined;

  const cancel = (): void => {
    if (pending === undefined) return;
    clearTimeout(pending.retry);
    clearTimeout(pending.deadline);
    pending = undefined;
    retrySent = false;
  };

  const sendProbe = (): void => {
    const requestId = requestPrefix + nextRequestNumber++;
    requestIds.add(requestId);
    // Usage reads bypass the sidecar queue that can hold a long agent or corpus request.
    const request: UsageGetMessage = { type: "usage.get", version: PROVIDER_USAGE_VERSION, requestId };
    try {
      send(JSON.stringify(request), request);
    } catch {
      // The socket can close between the readiness check and send. The deadline still applies.
    }
  };

  return {
    reset(): void {
      cancel();
      requestIds.clear();
    },
    start(reconnect: () => void): boolean {
      if (pending !== undefined) return false;
      requestIds.clear();
      pending = {
        retry: setTimeout(() => {
          sendProbe();
          retrySent = pending !== undefined;
        }, probeRetryMs),
        deadline: setTimeout(() => {
          cancel();
          reconnect();
        }, probeDeadlineMs),
      };
      sendProbe();
      return true;
    },
    noteLiveFrame(): void {
      if (retrySent) cancel();
    },
    receive(frame: unknown): boolean {
      if (typeof frame !== "object" || frame === null || !("type" in frame)
        || (frame.type !== "usage.snapshot" && frame.type !== "error")
        || !("requestId" in frame) || typeof frame.requestId !== "string" || !frame.requestId.startsWith(requestPrefix)) return false;
      if (requestIds.has(frame.requestId)) cancel();
      return true;
    },
  };
}
