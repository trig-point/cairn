import { formatAsOf } from "../chromeFormat.ts";
import type { FleetTransport } from "./model.js";

export type { FleetTransport } from "./model.js";

/** One-line notice while the host updates itself; null once the host answers or sign-in failed. */
export function formatHostUpdateNotice(transport: FleetTransport): string | null {
  if (transport.state === "unauthenticated" || transport.update === undefined) return null;
  if (transport.update.late) return "Updating, taking longer than usual";
  if (transport.update.usualSeconds === undefined) return "Updating";
  const minutes = Math.max(1, Math.round(transport.update.usualSeconds / 60));
  return `Updating, back in about ${String(minutes)} ${minutes === 1 ? "minute" : "minutes"}`;
}

export function formatTransportNotice(transport: FleetTransport): string | null {
  const update = formatHostUpdateNotice(transport);
  if (update !== null) return update;
  if (transport.state === "live") return null;

  const sinceText = formatAsOf(transport.since).replace("as of ", "");
  const reasonText = transport.reason === null ? "" : `: ${transport.reason}`;
  return `transport ${transport.state} since ${sinceText}${reasonText}`;
}

export function visibleTransportNotice(transport: FleetTransport): string | null {
  if (transport.noticeDelay === "waiting" && formatHostUpdateNotice(transport) === null) return null;
  return formatTransportNotice(transport);
}
