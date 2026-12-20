import { formatQuietAge, machineUnavailableText } from "../../shared/chromeFormat.ts";
import type { MachineFeed } from "../../shared/fleet/model.js";

/** Names the feed's state the way the machine strip does: dropped, unreachable or unavailable. */
function feedStateText(feed: MachineFeed): string {
  if (feed.unavailable !== undefined) {
    return machineUnavailableText(feed, feed.unavailable);
  }
  return feed.feed === "dropped" ? "feed dropped" : "unreachable";
}

function offlineText(feed: MachineFeed, now: number): string {
  const since = feed.since === null ? Number.NaN : Date.parse(feed.since);
  const state = `${feed.machine} ${feedStateText(feed)}`;
  return Number.isFinite(since) ? `${state} · ${formatQuietAge(Math.max(0, now - since) / 1_000)}` : state;
}

/** One line naming each machine whose feed is not live, or nothing when every feed is live. It is not interactive. */
export function OfflineMachinesNotice({ feeds }: { readonly feeds: readonly MachineFeed[] }): React.JSX.Element | null {
  const offline = feeds.filter((feed) => feed.feed !== "live");
  if (offline.length === 0) {
    return null;
  }
  const now = Date.now();
  const text = offline.map((feed) => offlineText(feed, now)).join(", ");
  return (
    <p
      className="m-0 flex min-w-0 items-center gap-2 border-b border-border bg-surface px-4 py-2 text-step--1 text-caution"
      data-offline-machines=""
      role="status"
      title={text}
    >
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-caution" />
      <span className="min-w-0 truncate">{text}</span>
    </p>
  );
}
