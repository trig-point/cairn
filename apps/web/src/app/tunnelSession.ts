import { webConfig } from "./config.ts";

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Same-origin, so the page offers the operator a way back to Cloudflare without knowing the team. */
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

export type ServedLocation = Pick<Location, "hostname" | "origin" | "protocol">;

/**
 * How the tunnel decision was reached alongside the outcome. `structural` is a guess from the
 * origin's shape, and any non-loopback https host matches it, so the caller must preserve a way in
 * when that guess is wrong.
 */
export type TunnelOriginReading = "pinned" | "structural" | "not-tunnel";

/**
 * Whether this page was served through the Cloudflare tunnel, and so whether the sidecar will see
 * an Access assertion on the socket. Read from the served origin: the browser cannot see the
 * assertion header, and probing for it is not an option.
 */
export function readTunnelServedOrigin(
  servedLocation: ServedLocation,
  configuredTunnelOrigin: string | undefined = webConfig.tunnelOrigin,
): TunnelOriginReading {
  const pinnedOrigin = configuredTunnelOrigin?.trim() ?? "";
  if (pinnedOrigin.length > 0) {
    return servedLocation.origin === pinnedOrigin ? "pinned" : "not-tunnel";
  }
  // Without a pinned origin the shape of the origin decides, so a deployed build made without the
  // variable still reaches the Access path rather than failing shut on a passphrase nobody has.
  return servedLocation.protocol === "https:" && !LOOPBACK_HOSTNAMES.has(servedLocation.hostname)
    ? "structural"
    : "not-tunnel";
}

export function isTunnelServedOrigin(
  servedLocation: ServedLocation,
  configuredTunnelOrigin: string | undefined = webConfig.tunnelOrigin,
): boolean {
  return readTunnelServedOrigin(servedLocation, configuredTunnelOrigin) !== "not-tunnel";
}

export function browserServedLocation(): ServedLocation | undefined {
  return typeof window === "undefined" ? undefined : window.location;
}
