import type { RecentClosedLane } from "@cairn/contract";
import { relativeAge } from "../pastConversations.ts";

export interface RecentlyClosedLanesProps {
  readonly lanes: readonly RecentClosedLane[] | undefined;
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly disabled?: boolean;
  readonly onSelect: (lane: RecentClosedLane) => void;
}

function RecentLaneRowContent({ lane, now }: Readonly<{ lane: RecentClosedLane; now: Date }>): React.JSX.Element {
  return (
    <>
      <span className="flex items-baseline justify-between gap-2">
        <span className="truncate font-medium text-ink">{lane.name}</span>
        <span className="shrink-0 text-step--1 text-ink-3">{lane.endedAt === null ? "-" : relativeAge(lane.endedAt, now)}</span>
      </span>
      <span className="flex items-center gap-2 text-step--1 text-ink-2">
        <span>{lane.machine}</span>
        <span className="text-ink-3">{lane.kind}</span>
      </span>
    </>
  );
}

export function RecentlyClosedLanes({ lanes, isLoading, isError, disabled = false, onSelect }: RecentlyClosedLanesProps): React.JSX.Element {
  const now = new Date();
  return (
    <aside className="grid gap-3 border border-border-strong bg-bg p-4" aria-labelledby="recently-closed-lanes-heading" data-walk="spawn-recently-closed">
      <h2 id="recently-closed-lanes-heading" className="m-0 text-step-0 font-semibold text-ink">Recently closed</h2>
      {isError ? (
        <p className="m-0 text-step--1 text-caution" role="alert">Could not load</p>
      ) : isLoading ? (
        <p className="m-0 text-step--1 text-ink-3" role="status">Loading...</p>
      ) : lanes === undefined || lanes.length === 0 ? (
        <p className="m-0 text-step--1 text-ink-3">No closed lanes yet</p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {lanes.map((lane) => (
            <li key={`${lane.machine}:${lane.kind}:${lane.sessionId ?? lane.name}:${lane.endedAt ?? ""}`}>
              {lane.kind === "muse" ? (
                <div className="grid w-full gap-1 border border-border bg-bg-sunk px-3 py-2 text-left">
                  <RecentLaneRowContent lane={lane} now={now} />
                </div>
              ) : (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onSelect(lane)}
                  className="grid w-full gap-1 border border-border bg-bg px-3 py-2 text-left hover:bg-bg-sunk disabled:opacity-50"
                >
                  <RecentLaneRowContent lane={lane} now={now} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
