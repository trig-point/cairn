import type WebSocket from "ws";

/**
 * How often to ping a browser socket. Set well under the tunnel's idle cutoff (about 100 s,
 * assumed, not measured) so the origin leg carries traffic while idle and a socket whose peer
 * stops answering is dropped. Through Cloudflare, the edge may answer instead of the browser,
 * so end-to-end liveness remains the client's check.
 */
export const BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS = 25_000;

export type KeepaliveTimers = Readonly<{
  setInterval: (callback: () => void, milliseconds: number) => unknown;
  clearInterval: (handle: unknown) => void;
}>;

const SYSTEM_TIMERS: KeepaliveTimers = {
  setInterval: (callback, milliseconds) => setInterval(callback, milliseconds).unref(),
  clearInterval: (handle) => { clearInterval(handle as ReturnType<typeof setInterval>); },
};

export type KeepaliveSocket = Pick<WebSocket, "ping" | "terminate" | "on" | "once">;

/**
 * Pings a browser socket every interval and terminates it when no pong arrived since the previous
 * ping. Browsers answer pings on their own, so no client change is needed. The timer stops on close.
 */
export function keepBrowserSocketAlive(webSocket: KeepaliveSocket, timers: KeepaliveTimers = SYSTEM_TIMERS): void {
  let answeredSinceLastPing = true;
  webSocket.on("pong", () => { answeredSinceLastPing = true; });
  const pingTimer = timers.setInterval(() => {
    if (!answeredSinceLastPing) {
      webSocket.terminate();
      return;
    }
    answeredSinceLastPing = false;
    try {
      webSocket.ping();
    } catch {
      webSocket.terminate();
    }
  }, BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
  webSocket.once("close", () => { timers.clearInterval(pingTimer); });
}
