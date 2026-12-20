import { formatAsOf, Panel } from "../../shared/index.ts";
import { machineRemedyInstruction, machineUnavailablePredicate } from "../../shared/chromeFormat.ts";
import type { MachineFeed } from "../../shared/fleet/model.js";

export type { MachineFeed } from "../../shared/fleet/model.js";

export interface CenterEmptyProps {
  feeds: readonly MachineFeed[];
}

function feedCaveat(feed: MachineFeed): React.JSX.Element | null {
  if (feed.feed === "live") {
    return null;
  }

  const remedy = machineRemedyInstruction(feed);
  const remedyText = remedy === null ? "" : ` ${remedy}`;
  if (feed.unavailable !== undefined) {
    const predicate = machineUnavailablePredicate(feed, feed.unavailable);
    const sinceText = feed.unavailable === "never-connected"
      ? ""
      : ` since ${formatAsOf(feed.since).replace(/^as of /u, "")}`;
    return (
      <p className="m-0 text-step--1">
        <span className="text-caution">{feed.machine} {predicate}{sinceText}.</span>
        <br />
        <span className="text-ink-2">
          Its agents are not listed anywhere, so nothing on this page accounts for them.
          {remedyText}
        </span>
      </p>
    );
  }

  const sinceText = formatAsOf(feed.since).replace(/^as of /u, "");
  if (feed.feed === "dropped") {
    return (
      <p className="m-0 text-step--1">
        <span className="text-caution">{feed.machine} has not reported since {sinceText}.</span>
        <br />
        <span className="text-ink-2">
          Its agents show last-known states, and a question there may already be answered.
        </span>
      </p>
    );
  }

  return (
    <p className="m-0 text-step--1">
      <span className="text-caution">{feed.machine} is unreachable since {sinceText}.</span>
      <br />
      <span className="text-ink-2">
        Its agents are not listed anywhere, so nothing on this page accounts for them.
        {remedyText}
      </span>
    </p>
  );
}

export function CenterEmpty({ feeds }: CenterEmptyProps): React.JSX.Element {
  const unavailableFeeds = feeds.filter((feed) => feed.feed !== "live");

  return (
    <section
      aria-label="No agent selected"
      className="flex min-h-full min-w-0 overflow-auto p-5"
    >
      <div className="m-auto flex w-full max-w-[35rem] flex-col gap-4 p-8">
        <h1 className="m-0 text-step-3 font-semibold tracking-tight text-ink">No agent selected.</h1>
        <p className="m-0 text-step-1 leading-relaxed text-ink-2">
          Pick an orchestrator or lane in the rail.
        </p>
        {unavailableFeeds.length > 0 ? (
          <Panel>
            <div className="flex flex-col gap-3" aria-label="What the quiet page does not know">
              {unavailableFeeds.map((feed) => (
                <div key={feed.machine}>{feedCaveat(feed)}</div>
              ))}
            </div>
          </Panel>
        ) : null}
      </div>
    </section>
  );
}
