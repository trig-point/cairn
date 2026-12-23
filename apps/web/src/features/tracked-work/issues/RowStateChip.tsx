import type { RowState } from "@cairn/contract/tracked-work-page";

import type { ChipTarget } from "./issuesModel.ts";
import { AskLink, ExternalLink, LaneLink } from "./links.tsx";

/** The row state's word and dot. Only these seven words appear; a fleet status word never does. */
function rowStateLook(rowState: RowState): { readonly word: string; readonly dot: string } {
  switch (rowState) {
    case "needs-you": return { word: "Needs you", dot: "overview-dot overview-dot--needs-you" };
    case "blocked": return { word: "Blocked", dot: "overview-dot tracked-issues__dot--blocked" };
    case "unknown": return { word: "Unknown", dot: "overview-dot overview-dot--unknown" };
    case "in-review": return { word: "In review", dot: "overview-dot tracked-issues__dot--in-review" };
    case "working": return { word: "Working", dot: "overview-dot overview-dot--working" };
    case "waiting-on-run": return { word: "Waiting on run", dot: "overview-dot overview-dot--working" };
    case "idle": return { word: "Idle", dot: "overview-dot overview-dot--idle" };
  }
}

/** A ticket's row state, linked to its ask, blocker, review or lane when the input names one. */
export function RowStateChip({ rowState, target }: { readonly rowState: RowState; readonly target: ChipTarget }): React.JSX.Element {
  const look = rowStateLook(rowState);
  const chip = (
    <span className="tracked-issues__chip" data-row-state={rowState}>
      <span aria-hidden="true" className={look.dot} />
      {look.word}
    </span>
  );
  const linkClass = "tracked-issues__chip-link";
  switch (target.kind) {
    case "ask": return <AskLink askId={target.askId} className={linkClass} title="Open the ask">{chip}</AskLink>;
    case "lane": return <LaneLink className={linkClass} target={target.target} title={`Open ${target.lane.name} in Fleet`}>{chip}</LaneLink>;
    case "external": return <ExternalLink className={linkClass} title={target.label} url={target.url}>{chip}</ExternalLink>;
    case "none": return chip;
  }
}
