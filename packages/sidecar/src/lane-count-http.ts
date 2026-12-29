import type { IncomingMessage, ServerResponse } from "node:http";

export const LANE_COUNT_PATH = "/lane-counts";
export const FLEET_OCCUPANCY_PATH = "/fleet-occupancy";

function isLoopbackPeer(address: string | undefined): boolean {
  return address === "::1" || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/iu.test(address ?? "");
}

export function directLoopbackRequest(request: IncomingMessage, options: Readonly<{
  originCheckedSeparately?: boolean;
  pageNavigation?: boolean;
  exactAuthority?: boolean;
}> = {}): boolean {
  if (!isLoopbackPeer(request.socket.remoteAddress)) return false;

  const headers = request.headersDistinct;
  const hosts = headers.host ?? [];
  const authority = hosts.length === 1 ? hosts[0] : undefined;
  const host = /^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/iu.exec(authority ?? "");
  if (host === null || Number(host[2] ?? 80) !== request.socket.localPort) return false;
  if (options.exactAuthority === true && (host[2] === undefined || host[1] !== host[1]?.toLowerCase())) return false;

  // The installed tunnel connects to the browser HTTP listener from the same machine.
  if (Object.keys(headers).some((name) => name.startsWith("cf-") || name.startsWith("x-forwarded-")
    || ["forwarded", "x-real-ip", "true-client-ip", "via", "cdn-loop"].includes(name))) return false;

  const origins = headers.origin ?? [];
  if (origins.length > 1 || (options.originCheckedSeparately !== true && origins.length === 1 && origins[0] !== new URL(`http://${authority}`).origin)) return false;
  const sites = headers["sec-fetch-site"] ?? [];
  return sites.length === 0 || (sites.length === 1 && (sites[0] === "same-origin" || sites[0] === "none"
    || (options.pageNavigation === true && (sites[0] === "same-site" || sites[0] === "cross-site"))));
}

export function loopbackPageNavigation(request: IncomingMessage): boolean {
  const { "sec-fetch-mode": modes, "sec-fetch-dest": destinations } = request.headersDistinct;
  return request.method === "GET" && modes?.length === 1 && modes[0] === "navigate"
    && destinations?.length === 1 && destinations[0] === "document";
}

export function serveLoopbackReading(
  request: IncomingMessage,
  response: ServerResponse,
  read: () => unknown,
): void {
  response.setHeader("cache-control", "no-store");
  response.setHeader("content-type", "application/json");
  response.setHeader("x-content-type-options", "nosniff");
  if (!directLoopbackRequest(request)) {
    response.writeHead(403).end(JSON.stringify({ error: "Loopback only" }));
  } else if (request.method !== "GET") {
    response.writeHead(405, { allow: "GET" }).end(JSON.stringify({ error: "GET required" }));
  } else {
    response.writeHead(200).end(JSON.stringify(read()));
  }
}
