import { TRANSPORT_DROP_CLOSE_REASONS } from "@cairn/contract/protocol";
import type WebSocket from "ws";

const BROWSERS = [
  [/Edg(?:e|A|iOS)?\//u, "Edge"], [/OPR\//u, "Opera"], [/(?:Firefox|FxiOS)\//u, "Firefox"],
  [/(?:Chrome|CriOS)\//u, "Chrome"], [/Version\/.*Safari\//u, "Safari"],
] as const;
const SYSTEMS = [
  [/Android/u, "Android"], [/iPhone|iPad|iPod/u, "iOS"], [/Windows/u, "Windows"],
  [/Mac OS X/u, "macOS"], [/CrOS/u, "ChromeOS"], [/Linux/u, "Linux"],
] as const;

function shortBrowser(userAgent: string): string {
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const name = browser ?? "unknown browser";
  return system === undefined ? name : `${name} on ${system}`;
}

export type PageConnectionKind = "access" | "token" | "local" | "automation" | "refused sign-in";

/** Writes one line to the host's log when a browser's connection ends. */
export function logPageConnectionEnd(webSocket: WebSocket, userAgent: string | undefined, kind: PageConnectionKind): void {
  // Chromium sends no Sec-Fetch header on a WebSocket, and connectors and command-line clients send no Mozilla agent.
  if (userAgent?.startsWith("Mozilla/") !== true) return;
  const openedAt = performance.now();
  let hostClose: Readonly<{ code: number | undefined; reason: string }> | "terminated" | undefined;
  // ws answers a peer's close frame by calling close() itself, which is not the host closing.
  const noteHostClose = (close: NonNullable<typeof hostClose>): void => {
    if (webSocket.readyState === webSocket.OPEN && !(webSocket as unknown as { _closeFrameReceived: boolean })._closeFrameReceived) {
      hostClose = close;
    }
  };
  const close = webSocket.close.bind(webSocket);
  webSocket.close = (code, data) => { noteHostClose({ code, reason: String(data ?? "") }); close(code, data); };
  const terminate = webSocket.terminate.bind(webSocket);
  webSocket.terminate = () => { noteHostClose("terminated"); terminate(); };
  webSocket.once("close", (code: number, data: Buffer) => {
    // A page that never answers leaves ws reporting 1006, so a close the host started prints what the host sent.
    const sent = typeof hostClose === "object" ? hostClose : undefined;
    const reason = sent?.reason ?? data.toString("utf8");
    const printed = (TRANSPORT_DROP_CLOSE_REASONS as readonly string[]).includes(reason) ? reason : "other";
    const signedIn = kind === "local" || kind === "refused sign-in" ? "not signed in" : "signed in";
    process.stderr.write(`cairn-sidecar: ${new Date().toISOString()} page connection ended: code ${sent === undefined ? code : sent.code ?? 1005}, reason "${printed}", `
      + `closed by ${hostClose === undefined ? "other side" : "host"}, open ${((performance.now() - openedAt) / 1_000).toFixed(1)}s, `
      + `${shortBrowser(userAgent)}, ${signedIn}, ${kind}\n`);
  });
}
