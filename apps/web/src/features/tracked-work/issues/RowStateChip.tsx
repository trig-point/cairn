import { ROW_STATE_WORDS, type ChipTarget, type IssueRow, type IssueRowState } from "./issuesModel.ts";
import { AskLink, ExternalLink, LaneLink } from "./links.tsx";

function rowStateDot(rowState: IssueRowState): string {
  switch (rowState) {
    case "needs-you": return "overview-dot overview-dot--needs-you";
    case "blocked": return "overview-dot tracked-issues__dot--blocked";
    case "unknown": return "overview-dot overview-dot--unknown";
    case "ci-failed": return "overview-dot tracked-issues__dot--ci-failed";
    case "in-ci": return "overview-dot tracked-issues__dot--in-ci";
    case "in-review": return "overview-dot tracked-issues__dot--in-review";
    case "working": return "overview-dot overview-dot--working";
    case "waiting-on-run": return "overview-dot overview-dot--working";
    case "idle": return "overview-dot overview-dot--idle";
  }
}

/** A ticket's row state, linked to its ask, blocker, checks, review or lane when the input names one. */
export function RowStateChip({ rowState, target }: { readonly rowState: IssueRowState; readonly target: ChipTarget }): React.JSX.Element {
  const chip = (
    <span className="tracked-issues__chip" data-row-state={rowState}>
      <span aria-hidden="true" className={rowStateDot(rowState)} />
      {ROW_STATE_WORDS[rowState]}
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

/** What a row says in its state column: its chip, or its Linear state when it has no row state. */
export function RowState({ row }: { readonly row: IssueRow }): React.ReactNode {
  return row.rowState === null ? row.member?.workflowStateName : <RowStateChip rowState={row.rowState} target={row.target} />;
}
