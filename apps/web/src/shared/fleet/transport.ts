import { formatAsOf } from "../chromeFormat.ts";
import type { FleetTransport } from "./model.js";

export type { FleetTransport } from "./model.js";

export function formatTransportNotice(transport: FleetTransport): string | null {
  if (transport.state === "live") {
    return null;
  }

  const sinceText = formatAsOf(transport.since).replace("as of ", "");
  const reasonText = transport.reason === null ? "" : `: ${transport.reason}`;
  return `transport ${transport.state} since ${sinceText}${reasonText}`;
}
