import type { SourceStatus } from "@cairn/contract/tracked-work-page";

import type { FeedTone } from "../../shared/components/FeedIndicator.tsx";
import { formatEasternSince, formatEasternUntil } from "../../shared/easternTime.ts";

interface SourceView {
  readonly word: string;
  readonly tone: FeedTone;
  /** Coverage and the last confirmed read, after the state word. */
  readonly detail: string | null;
}

const WORDS: Readonly<Record<SourceStatus["state"], string>> = {
  connected: "connected",
  partial: "partial",
  stale: "stale",
  "not-read-yet": "not read yet",
};

export function sourceView(status: SourceStatus | null, now: Date = new Date()): SourceView {
  if (status === null) return { word: WORDS["not-read-yet"], tone: "caution", detail: null };
  const { failedOrUnread, oldestConfirmedAt, lastReadAt } = status;
  const since = oldestConfirmedAt === null ? null : formatEasternSince(oldestConfirmedAt, now);
  const coverage = failedOrUnread > 0
    ? `${failedOrUnread} not read${since === null ? "" : ` · rest read since ${since}`}`
    : since === null ? null : `all read since ${since}`;
  const lastRead = lastReadAt == null ? null : `last read ${formatEasternUntil(lastReadAt, now)}`;
  const detail = coverage === null ? lastRead : lastRead === null ? coverage : `${coverage} · ${lastRead}`;
  return { word: WORDS[status.state], tone: status.state === "connected" ? "ok" : "caution", detail };
}
