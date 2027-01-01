import type { ReactNode } from "react";
import type { PageMember, ProjectDetail } from "@cairn/contract/tracked-work-page";

import { MAP_STYLE } from "../../../shared/keel-map/mapStyle.ts";
import { GroupBox, GroupLanes } from "../../fleet/index.ts";
import { hasOtherOpen } from "../issuesBottomModel.ts";
import {
  issuesByLane, keelLine, nextStepView, UNKEELED_LABEL,
  type FleetAgent, type IssueRow, type KeelCell, type LaneGroup, type LaneView, type TaskOpenRequest,
} from "./issuesModel.ts";
import { ExternalLink, LaneLink } from "./links.tsx";
import { RowState } from "./RowStateChip.tsx";
import "./IssuesView.css";

/** The sections other parts of the page fill. Each renders only when given, in the order listed. */
interface IssuesViewSlots {
  /** Main column, under Issues by lane. */
  readonly otherOpen?: ReactNode;
  readonly completed?: ReactNode;
  /** Side column. */
  readonly blockedBy?: ReactNode;
  readonly pullRequests?: ReactNode;
  /** The task detail panel, rendered after both columns. */
  readonly taskPanel?: ReactNode;
}

interface IssuesViewProps extends IssuesViewSlots {
  readonly detail: ProjectDetail;
  /** The name the operator stored for the project; a lane led by anyone else then says who leads it. */
  readonly namedOrchestrator?: string | undefined;
  /** The live fleet's agents, or null before the fleet is read; a lane links to Fleet only when exactly one agent matches it. */
  readonly fleetAgents: readonly FleetAgent[] | null;
  /** The one way a task or ticket opens; every task number and title on the view calls it. */
  readonly onOpenTask: (request: TaskOpenRequest) => void;
  /** False while lane assignments are not set up, so nothing reads as No lane. */
  readonly lanesSetUp?: boolean;
  /** The tickets missing from the keel when the detail came from a summary, which carries only the count. */
  readonly notInKeel?: number;
}

type OpenTask = IssuesViewProps["onOpenTask"];

interface ViewInput {
  readonly detail: ProjectDetail;
  readonly fleetAgents: readonly FleetAgent[] | null;
  readonly onOpenTask: OpenTask;
  readonly lanesSetUp: boolean;
  readonly namedOrchestrator?: string | undefined;
}

function LaneName({ view }: { readonly view: LaneView }): React.JSX.Element {
  const name = <code>{view.lane.name}</code>;
  if (view.target === null) return name;
  return <LaneLink className="tracked-issues__ticket" target={view.target} title={`Open ${view.lane.name} in Fleet`}>{name}</LaneLink>;
}

function KeelCellView({ keel, onOpenTask }: { readonly keel: KeelCell; readonly onOpenTask: OpenTask }): React.JSX.Element | null {
  if (keel.kind === "none") return null;
  if (keel.kind === "outside") return <span className="tracked-issues__muted">{UNKEELED_LABEL}</span>;
  const open = () => onOpenTask({ kind: "task", task: keel.task });
  const button = <button className="tracked-issues__task" title={`Open task ${keel.task}`} type="button" onClick={open}><code>{keel.task}</code></button>;
  if (keel.warning === undefined) return button;
  return <>{button} <span className="tracked-issues__stalled" title={MAP_STYLE.stalledReason(keel.warning)}>{MAP_STYLE.stalled.label}</span></>;
}

function TitleButton({ title, request, onOpenTask }: { readonly title: string | null; readonly request: TaskOpenRequest | null; readonly onOpenTask: OpenTask }): React.JSX.Element {
  if (title === null || request === null) return <span className="tracked-issues__title">{title ?? "Unknown"}</span>;
  return <button className="tracked-issues__title" title={title} type="button" onClick={() => onOpenTask(request)}><span>{title}</span></button>;
}

function TicketLink({ identifier, url }: { readonly identifier: string; readonly url: string }): React.JSX.Element {
  return <ExternalLink className="tracked-issues__ticket" title={`Open ${identifier} in Linear`} url={url}><code>{identifier}</code></ExternalLink>;
}

function NextStep({ detail, fleetAgents, onOpenTask, lanesSetUp }: ViewInput): React.JSX.Element {
  const view = nextStepView(detail, fleetAgents);
  return (
    <section aria-label="Next step" className="tracked-issues__next" data-next-step={view.kind}>
      <strong>Next step</strong>
      {view.kind === "none" && <span title={view.why}>{view.text ?? (detail.members === null ? "Not read yet" : "No next step")}</span>}
      {view.kind === "step" && (
        <>
          <KeelCellView keel={view.keel} onOpenTask={onOpenTask} />
          {view.url === null ? <code>{view.identifier}</code> : <TicketLink identifier={view.identifier} url={view.url} />}
          {view.title !== null && <TitleButton request={view.request} title={view.title} onOpenTask={onOpenTask} />}
          {view.why !== undefined && <span className="tracked-issues__muted">{view.why}</span>}
          {view.lane === null ? lanesSetUp && <span className="tracked-issues__muted">No lane</span> : <LaneName view={view.lane} />}
        </>
      )}
    </section>
  );
}

/** One open pull request's last review round, wrapped so a phone can read all of it; nothing for a closed one. */
function ReviewLine({ pull }: { readonly pull: NonNullable<PageMember["pullRequests"]>[number] }): React.JSX.Element | null {
  if (pull.reviewRound === undefined) return null;
  const text = `${pull.shortName ?? pull.name} ${pull.reviewRound}`;
  return (
    <span className="tracked-issues__review tracked-issues__muted" title={text}>
      {pull.url === null ? text : <ExternalLink url={pull.url} title={text}>{text}</ExternalLink>}
    </span>
  );
}

function Row({ row, onOpenTask }: { readonly row: IssueRow; readonly onOpenTask: OpenTask }): React.JSX.Element {
  return (
    <li className="tracked-issues__row" data-row={row.key}>
      <span className="tracked-issues__keel-cell"><KeelCellView keel={row.keel} onOpenTask={onOpenTask} /></span>
      {row.member === null ? <span className="tracked-issues__ticket tracked-issues__muted">Unknown</span> : <TicketLink identifier={row.member.identifier} url={row.member.url} />}
      <TitleButton request={row.request} title={row.title} onOpenTask={onOpenTask} />
      <span className="tracked-issues__state">
        <RowState row={row} />
      </span>
      {row.member?.pullRequests?.map((pull) => <ReviewLine key={`${pull.prRef.connectionId}/${pull.prRef.externalId}`} pull={pull} />)}
      {row.keel.kind === "task" && row.keel.waitsFor !== undefined && <span className="tracked-issues__waits tracked-issues__muted">{MAP_STYLE.waitsFor(row.keel.waitsFor)}</span>}
      {row.keel.kind === "task" && row.keel.afterUnread !== undefined && <span className="tracked-issues__waits tracked-issues__muted">{MAP_STYLE.afterUnread(row.keel.afterUnread)}</span>}
    </li>
  );
}

function LaneGroupBox({ group, namedOrchestrator, onOpenTask, lanesSetUp }: { readonly group: LaneGroup; readonly namedOrchestrator: string | undefined; readonly onOpenTask: OpenTask; readonly lanesSetUp: boolean }): React.JSX.Element {
  const { lane } = group;
  const count = group.rows.length;
  const otherCrew = namedOrchestrator !== undefined && group.orchestrator !== undefined && group.orchestrator.name !== namedOrchestrator ? group.orchestrator.name : null;
  return (
    <GroupBox className="tracked-issues__lane" label={lane?.lane.name ?? group.postMergeStatus ?? (lanesSetUp ? "No lane" : "Tickets")}>
      <div className="tracked-issues__lane-head">
        {lane === null ? (group.postMergeStatus !== undefined ? <span>{group.postMergeStatus}</span> : lanesSetUp && <span>No lane</span>) : <LaneName view={lane} />}
        {lane !== null && <span className="tracked-issues__muted">{lane.lane.node}</span>}
        {otherCrew !== null && <span className="tracked-issues__muted" data-other-crew="">Orchestrator: {otherCrew}</span>}
        <span className="tracked-issues__muted">{count} {count === 1 ? "ticket" : "tickets"}</span>
      </div>
      <GroupLanes>
        <ul className="tracked-issues__rows">
          {group.rows.map((row) => <Row key={row.key} row={row} onOpenTask={onOpenTask} />)}
        </ul>
      </GroupLanes>
    </GroupBox>
  );
}

function IssuesByLane({ detail, fleetAgents, onOpenTask, lanesSetUp, namedOrchestrator }: ViewInput): React.JSX.Element {
  const groups = issuesByLane(detail, fleetAgents);
  const total = groups.reduce((sum, group) => sum + group.rows.length, 0);
  // A fleet missing one machine still reports lanes not set up while the other machines' claims fill lane groups.
  const heading = lanesSetUp || groups.some((group) => group.lane !== null) ? "Issues by lane" : "In progress in Linear";
  return (
    <section aria-label={heading} className="tracked-issues__section" data-issues-section="lanes">
      <h3 className="tracked-issues__heading">
        {heading} <span className="tracked-issues__muted">{total}</span>
      </h3>
      {total === 0 && detail.members !== null && !hasOtherOpen(detail) && <p className="tracked-issues__muted">No open tickets</p>}
      {groups.map((group) => (
        <LaneGroupBox key={group.lane === null ? `unclaimed/${group.postMergeStatus ?? ""}` : `${group.lane.lane.node}/${group.lane.lane.agentId}`} group={group} namedOrchestrator={namedOrchestrator} onOpenTask={onOpenTask} lanesSetUp={lanesSetUp} />
      ))}
    </section>
  );
}

/** The selected project's Issues view: the keel line, the next step, tickets by lane, and the slots the rest of the page fills. */
export function IssuesView({ detail, namedOrchestrator, fleetAgents, onOpenTask, lanesSetUp = true, notInKeel, otherOpen, completed, blockedBy, pullRequests, taskPanel }: IssuesViewProps): React.JSX.Element {
  const keel = keelLine(notInKeel ?? detail.keelNotes.notInKeel.length);
  const side = [blockedBy, pullRequests].some((slot) => slot !== undefined && slot !== null && slot !== false);
  return (
    <div className="tracked-issues" data-project={detail.itemId}>
      {keel !== null && <p className="tracked-issues__keel-line" data-keel-line="">{keel}</p>}
      <NextStep detail={detail} fleetAgents={fleetAgents} onOpenTask={onOpenTask} lanesSetUp={lanesSetUp} />
      <div className="tracked-issues__columns" data-side={side ? "" : undefined}>
        <div className="tracked-issues__column">
          <IssuesByLane namedOrchestrator={namedOrchestrator} detail={detail} fleetAgents={fleetAgents} onOpenTask={onOpenTask} lanesSetUp={lanesSetUp} />
          {otherOpen}
          {completed}
        </div>
        {side && (
          <div className="tracked-issues__column">
            {blockedBy}
            {pullRequests}
          </div>
        )}
      </div>
      {taskPanel}
    </div>
  );
}
