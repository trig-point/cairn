import { formatAsOf, machineRemedyInstruction, machineUnavailableText } from "../chromeFormat.ts";
import { hasDuplicateMachineName, machineNamesFromFeeds } from "../fleet/derive.ts";
import type { MachineFeed } from "../fleet/model.js";
import { useLayoutRange } from "../layoutRange.ts";
import { FeedIndicator } from "./FeedIndicator.tsx";

export type { MachineFeed } from "../fleet/model.js";

export interface MachineFeedsStripProps {
  feeds: readonly MachineFeed[];
  renderMemberLink?: (machine: string, name: string) => React.ReactNode;
  collapsible?: boolean;
  /** How many agents each machine runs; a machine missing from it shows no count. */
  agentCounts?: ReadonlyMap<string, number>;
}

function agentCountText(count: number): string {
  return `${String(count)} agent${count === 1 ? "" : "s"}`;
}

/** The state word and, unless the feed is live or never connected, the time it changed. */
function feedStatus(feed: MachineFeed, liveText: string): { word: string; since: string | null } {
  if (feed.feed === "live") {
    return { word: liveText, since: null };
  }

  const since = formatAsOf(feed.since).replace(/^as of /u, "");
  if (feed.unavailable !== undefined) {
    const word = machineUnavailableText(feed, feed.unavailable);
    return { word, since: feed.unavailable === "never-connected" ? null : since };
  }
  return { word: feed.feed === "dropped" ? "feed dropped" : "unreachable", since };
}

function feedName(feed: MachineFeed, machineNames: ReadonlyMap<string, string>): string {
  const name = machineNames.get(feed.machine) ?? feed.machine;
  const duplicate = hasDuplicateMachineName(feed.machine, machineNames);
  return duplicate && name.toLowerCase() !== feed.machine.toLowerCase() ? `${name} (${feed.machine})` : name;
}

function feedRowClassName(collapsible: boolean, inner: boolean, firstNotLive: boolean): string {
  if (collapsible) return "flex min-w-0 flex-wrap items-center gap-x-2";
  if (inner) return `flex min-w-0 flex-wrap items-center gap-1.5${firstNotLive ? " ml-auto" : ""}`;
  return "flex min-w-0 flex-wrap items-baseline gap-2";
}

export function MachineFeedsStrip({
  feeds,
  agentCounts,
  renderMemberLink,
  collapsible = false,
}: MachineFeedsStripProps): React.JSX.Element {
  const range = useLayoutRange();
  const inner = range === "inner";
  const collapseOnPhone = collapsible && range === "phone";
  const compact = inner || range === "phone" && renderMemberLink !== undefined;
  const host = feeds.find((feed) => feed.isHost === true);
  const members = feeds.filter((feed) => feed !== host);
  const orderedMembers = inner
    ? [...members.filter((feed) => feed.feed === "live"), ...members.filter((feed) => feed.feed !== "live")]
    : members;
  const ordered = host === undefined ? orderedMembers : [host, ...orderedMembers];
  const firstNotLive = orderedMembers.find((feed) => feed.feed !== "live");
  const corpusWarnings = new Set<string>();
  const machineNames = machineNamesFromFeeds(feeds);
  const rows = ordered.map((feed) => {
    const remedy = compact && !inner ? null : machineRemedyInstruction(feed);
    const live = feed.feed === "live";
    const agentCount = agentCounts?.get(feed.machine);
    const name = feedName(feed, machineNames);
    const hostWarning = feed.corpusHost === undefined ? null : `host-unreachable · ${feed.corpusHost.nodeId}`;
    const readerState = feed.corpusHelper?.state;
    const readerWarning = readerState === undefined || readerState === "ready" ? null : `Corpus reader ${readerState}`;
    if (hostWarning !== null) corpusWarnings.add(hostWarning);
    if (readerWarning !== null) corpusWarnings.add(readerWarning);
    return (
      <div
        className={feedRowClassName(collapseOnPhone, inner, feed === firstNotLive)}
        data-machine-feed={feed.machine}
        key={feed.machine}
      >
        <FeedIndicator
          label={name}
          {...feedStatus(feed, inner ? "live" : "feed live")}
          tone={live ? "ok" : "caution"}
          detail={remedy}
          title={feed.reason}
          dotted={inner}
        >
          {renderMemberLink?.(feed.machine, name)}
          {feed === host ? <span className="text-ink-3">host</span> : null}
        </FeedIndicator>
        {agentCount === undefined ? null : (
          <span className="font-mono text-ink-3" data-machine-agent-count="">{agentCountText(agentCount)}</span>
        )}
        {hostWarning === null ? null : (
          <span className="text-caution" data-testid="corpus-host-status">{hostWarning}</span>
        )}
        {readerWarning === null ? null : (
          <span className="text-caution" data-testid="corpus-helper-status">{readerWarning}</span>
        )}
      </div>
    );
  });
  if (collapseOnPhone) {
    const unavailable = ordered.filter((feed) => feed.feed !== "live").map((feed) => feedName(feed, machineNames));
    const warnings = [...corpusWarnings];
    if (unavailable.length > 0) warnings.push(`offline: ${unavailable.join(", ")}`);
    const count = `${String(ordered.length)} machine${ordered.length === 1 ? "" : "s"}`;
    const summary = ordered.length === 0 ? "No machines"
      : `${count} · ${warnings.length === 0 ? "all feeds live" : warnings.join(" · ")}`;
    return (
      <section aria-label="Machine feeds" className="min-w-0 border-t border-border text-step--1">
        <details>
          <summary className={`cursor-pointer px-4 py-1 content-center ${corpusWarnings.size === 0 ? "truncate" : "wrap-anywhere text-caution"}`} title={summary}>{summary}</summary>
          <div className="grid max-h-[25dvh] gap-1 overflow-y-auto px-4 pb-1">
            {rows}
          </div>
        </details>
      </section>
    );
  }
  return (
    <section
      aria-label="Machine feeds"
      className={compact
        ? "flex min-h-12 min-w-0 flex-wrap items-center gap-x-5 gap-y-1 border-t border-border px-5 py-2 text-step--1"
        : "flex min-w-0 flex-wrap items-baseline gap-x-5 gap-y-1 border-t border-border px-5 py-2"}
    >
      {rows}
    </section>
  );
}
