import { formatAsOf } from "../chromeFormat.ts";
import type { FleetTransport } from "./model.js";

export type { FleetTransport } from "./model.js";

export function formatTransportNotice(transport: FleetTransport): string | null {
  if (transport.update !== undefined) {
    if (transport.update.late) return "Updating, taking longer than usual";
    if (transport.update.usualSeconds === undefined) return "Updating";
    const minutes = Math.max(1, Math.round(transport.update.usualSeconds / 60));
    return `Updating, back in about ${String(minutes)} ${minutes === 1 ? "minute" : "minutes"}`;
  }

  if (transport.state === "live") {
    return null;
  }

  const sinceText = formatAsOf(transport.since).replace("as of ", "");
  const reasonText = transport.reason === null ? "" : `: ${transport.reason}`;
  return `transport ${transport.state} since ${sinceText}${reasonText}`;
}
