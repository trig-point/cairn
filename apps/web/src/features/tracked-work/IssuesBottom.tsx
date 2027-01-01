import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { readyTicketText, taskReleasesDependents, type PageMember, type ProjectDetail, type ReadyTicket, type TrackedWorkSection } from "@cairn/contract/tracked-work-page";

import { Panel } from "../../shared/components/Panel.tsx";
import { formatEastern } from "../../shared/easternTime.ts";
import { MAP_STYLE } from "../../shared/keel-map/mapStyle.ts";
import {
  blockedMembers, inFlightElsewhere, latestCompletion, listedGroups, MERGE_WORDS, outsideKeel, readyTicketOf, readyWithoutRow, refKey, sectionGroups, stagesByTask, STAGE_WORDS, ticketElsewhere, ticketNames, type KeelTask, type TaskGroup,
} from "./issuesBottomModel.ts";
import { askOn, type TaskOpenRequest } from "./issues/issuesModel.ts";
import { AskLink, ExternalLink } from "./issues/links.tsx";
import { RowStateChip } from "./issues/RowStateChip.tsx";
import { OtherProjectTicket, type OpenProjectTicket } from "./OtherProjectTicket.tsx";
import type { ListControl, Paging, PullRequestRow as PagedPullRequest } from "./pagedLists.ts";
import "./IssuesBottom.css";

/** With `paging`, the detail came from a summary: Completed rows and PRs load when asked, and the counts come from the summary. */
export type IssuesSectionProps = Readonly<{
  detail: ProjectDetail; onOpenTask?: (request: TaskOpenRequest) => void; notSetUp?: ReadonlySet<TrackedWorkSection>; paging?: Paging | undefined;
  /** Opens a task's ticket in the project that holds it; without it the key is plain text. */
  onOpenProjectTicket?: OpenProjectTicket | undefined;
}>;
type PullRequest = ProjectDetail["pullRequests"][number];

/** Shown where a list is built from members and no membership read has been confirmed. */
const NOT_READ = "Not read yet";

function TaskRef({ task, onOpenTask }: { task: KeelTask; onOpenTask: IssuesSectionProps["onOpenTask"] }): React.JSX.Element {
  const number = <code>{task.task}</code>;
  return onOpenTask === undefined ? number : (
    <button className="tw-task" type="button" title={task.title} onClick={() => onOpenTask({ kind: "task", task: task.task })}>{number}</button>
  );
}

function Title({ title, request, onOpenTask }: { title: string; request: TaskOpenRequest; onOpenTask: IssuesSectionProps["onOpenTask"] }): React.JSX.Element {
  return onOpenTask === undefined ? <span className="tw-title">{title}</span> : (
    <button className="tw-title tw-title-button" type="button" title={title} onClick={() => onOpenTask(request)}>{title}</button>
  );
}

function TicketLink({ member }: { member: Pick<PageMember, "identifier" | "url" | "title"> }): React.JSX.Element {
  return <a href={member.url} target="_blank" rel="noopener noreferrer" title={member.title}><code>{member.identifier}</code></a>;
}

function Fold({ summary, count, extra, open, boxed, onToggle, children }: {
  summary: string; count?: number | string | undefined; extra?: string | undefined; open?: boolean | undefined; boxed?: boolean;
  onToggle?: (open: boolean) => void; children: ReactNode;
}): React.JSX.Element {
  return (
    <details className={boxed ? "tw-fold tw-box" : "tw-fold"} open={open} onToggle={onToggle && ((event) => { if (event.target === event.currentTarget) onToggle(event.currentTarget.open); })}>
      <summary>
        {summary}
        {count !== undefined && <span className="tw-count">{count}</span>}
        {extra !== undefined && <span className="tw-muted tw-extra">{extra}</span>}
      </summary>
      {children}
    </details>
  );
}

/** The open ask a row's ticket has, if any. */
type AskOf<Row> = (row: Row) => string | undefined;

function AskChip({ askId }: { askId: string | undefined }): React.JSX.Element | null {
  return askId === undefined ? null : <RowStateChip rowState="needs-you" target={{ kind: "ask", askId }} />;
}

/** A finished ticket's delivery stage in plain words; nothing for an unfinished or unloaded ticket. */
function Stage({ stage }: { stage: PageMember["stage"] | undefined }): React.JSX.Element | null {
  return stage === undefined || stage === "not-done" ? null : <span className="tw-stage" data-stage={stage}>{STAGE_WORDS[stage]}</span>;
}

/** The outside event a task waits for, on its own line; omitted when there is none. */
function WaitsFor({ task }: { task: KeelTask }): React.JSX.Element | null {
  return task.waitsFor === undefined ? null : <span className="tw-muted tw-waits">{MAP_STYLE.waitsFor(task.waitsFor)}</span>;
}

/** Why the task's ticket was not read, and the unread or missing tickets before it. */
function Unread({ task: { notRead, afterUnread } }: { task: KeelTask }): React.JSX.Element {
  return <>
    {notRead !== undefined && <span className="tw-muted">{MAP_STYLE.notReadReason(notRead)}</span>}
    {afterUnread !== undefined && <span className="tw-muted tw-waits">{MAP_STYLE.afterUnread(afterUnread)}</span>}
  </>;
}

/** Only for a task the page says has no ticket; one whose ticket has not been read yet shows nothing. */
function NoTicket({ task }: { task: KeelTask }): React.JSX.Element | null {
  return task.ticket === null ? <span className="tw-muted">{MAP_STYLE.noTicket}</span> : null;
}

/** The task's ticket when it is outside this project; nothing otherwise. */
function TaskTicket({ task, onOpenProjectTicket }: { task: KeelTask } & Pick<IssuesSectionProps, "onOpenProjectTicket">): React.JSX.Element | null {
  const ticket = ticketElsewhere(task);
  return ticket === null ? null : <OtherProjectTicket ticket={ticket} onOpenProjectTicket={onOpenProjectTicket} />;
}

/** A row's lane text: how long its ready ticket waits or why that is not known, with the ticket's key unless the row shows it, or that no lane is on it. */
function NoLane({ ready, shownKey, lane }: { ready: ReadyTicket | undefined; shownKey?: string | undefined; lane: boolean }): React.JSX.Element | null {
  if (ready === undefined) return lane ? <span className="tw-muted">No lane</span> : null;
  return <>{ready.identifier !== shownKey && <code>{ready.identifier}</code>}<span className="tw-muted">{readyTicketText(ready, formatEastern)}</span></>;
}

function TaskGroups({ groups, onOpenTask, onOpenProjectTicket, lane, askOf, stages, readyOf }: {
  groups: readonly TaskGroup[]; onOpenTask: IssuesSectionProps["onOpenTask"]; onOpenProjectTicket: OpenProjectTicket | undefined; lane: boolean; askOf?: AskOf<KeelTask>; stages?: ReadonlyMap<string, PageMember["stage"]>;
  readyOf?: (task: KeelTask) => ReadyTicket | undefined;
}) {
  return groups.map((group) => (
    <Fold key={group.label} summary={group.label} count={group.tasks.length}>
      <ul className="tw-rows">
        {group.tasks.map((task) => (
          <li key={task.task}>
            <TaskRef task={task} onOpenTask={onOpenTask} />
            <Title title={task.title} request={{ kind: "task", task: task.task }} onOpenTask={onOpenTask} />
            <TaskTicket task={task} onOpenProjectTicket={onOpenProjectTicket} />
            <NoTicket task={task} />
            <NoLane ready={readyOf?.(task)} shownKey={ticketElsewhere(task)?.identifier} lane={lane && ticketElsewhere(task)?.where !== "tracked"} />
            <Stage stage={stages?.get(task.task)} />
            <AskChip askId={askOf?.(task)} />
            <WaitsFor task={task} />
            <Unread task={task} />
          </li>
        ))}
      </ul>
    </Fold>
  ));
}

function MemberRows({ members, lane, onOpenTask, askOf, readyOf }: { members: readonly PageMember[]; lane: boolean; onOpenTask: IssuesSectionProps["onOpenTask"]; askOf?: AskOf<PageMember>; readyOf?: (member: PageMember) => ReadyTicket | undefined }): React.JSX.Element {
  return (
    <ul className="tw-rows">
      {members.map((member) => (
        <li key={member.identifier}>
          <TicketLink member={member} />
          <Title title={member.title} request={{ kind: "ticket", issueRef: member.issueRef }} onOpenTask={onOpenTask} />
          <NoLane ready={readyOf?.(member)} shownKey={member.identifier} lane={lane} />
          <Stage stage={member.stage} />
          <AskChip askId={askOf?.(member)} />
        </li>
      ))}
    </ul>
  );
}

const taskCount = (groups: readonly TaskGroup[]) => groups.reduce((sum, group) => sum + group.tasks.length, 0);

export function OtherOpenIssues({ detail, onOpenTask, onOpenProjectTicket, notSetUp }: IssuesSectionProps): React.JSX.Element {
  const { openUnassigned, otherUnassigned } = outsideKeel(detail);
  const lane = notSetUp?.has("assignments") !== true;
  const inFlight = detail.keel === null ? [] : inFlightElsewhere(detail.keel);
  const listed = listedGroups(detail.keel);
  const { ready, waiting } = listed;
  const unread = (["not-read", "not-found"] as const).flatMap((state) => (listed[state].length === 0 ? [] : [{ groups: listed[state], label: MAP_STYLE.states[state].label }]));
  const members = new Map((detail.members ?? []).map((member) => [refKey(member.issueRef), member]));
  const memberAsk: AskOf<PageMember> = (member) => askOn(detail.asks, member)?.askId;
  const taskMembers = new Map(detail.taskMapping.map(({ task, issueRef }) => [task, members.get(refKey(issueRef)) ?? null]));
  const taskAsk: AskOf<KeelTask> = (task) => askOn(detail.asks, taskMembers.get(task.task) ?? null)?.askId;
  const readyOf = ({ task }: KeelTask) => readyTicketOf(detail, task, null);
  const withoutRow = readyWithoutRow(detail);
  const parts = [
    ...(detail.keel === null ? ["No keel"] : [...(inFlight.length > 0 ? [`${taskCount(inFlight)} in flight`] : []), `${taskCount(ready)} ready`, `${taskCount(waiting)} waiting`, ...unread.map(({ groups, label }) => `${taskCount(groups)} ${label.toLowerCase()}`)]),
    ...(detail.members === null ? [NOT_READ] : openUnassigned.length > 0 ? [`${openUnassigned.length} outside`] : []),
  ];
  const outside = <MemberRows members={openUnassigned} lane={lane} onOpenTask={onOpenTask} askOf={memberAsk} readyOf={({ issueRef }) => readyTicketOf(detail, null, issueRef)} />;
  const other = <MemberRows members={otherUnassigned} lane={lane} onOpenTask={onOpenTask} askOf={memberAsk} readyOf={({ issueRef }) => readyTicketOf(detail, null, issueRef)} />;
  return (
    <Fold boxed summary="Other open issues" count={taskCount(inFlight) + taskCount(ready) + taskCount(waiting) + taskCount(unread.flatMap(({ groups }) => groups)) + openUnassigned.length + otherUnassigned.length + withoutRow.length} extra={parts.join(" · ")}>
      {detail.keel !== null && <>
        {inFlight.length > 0 && <Fold summary="In flight" count={taskCount(inFlight)}><TaskGroups groups={inFlight} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} lane={false} readyOf={readyOf} /></Fold>}
        <Fold summary="Ready" count={taskCount(ready)}><TaskGroups groups={ready} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} lane={lane} askOf={taskAsk} readyOf={readyOf} /></Fold>
        <Fold summary="Waiting" count={taskCount(waiting)}><TaskGroups groups={waiting} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} lane={lane} askOf={taskAsk} readyOf={readyOf} /></Fold>
        {unread.map(({ groups, label }) => <Fold key={label} summary={label} count={taskCount(groups)}><TaskGroups groups={groups} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} lane={false} readyOf={readyOf} /></Fold>)}
      </>}
      {openUnassigned.length > 0 && (detail.keel === null ? outside : <Fold summary="Outside the keel" count={openUnassigned.length}>{outside}</Fold>)}
      {otherUnassigned.length > 0 && <Fold summary="Other tickets" count={otherUnassigned.length}>{other}</Fold>}
      {withoutRow.length > 0 && <Fold summary="Other ready tickets" count={withoutRow.length}>
        <ul className="tw-rows">{withoutRow.map((ticket) => <li key={refKey(ticket.issueRef)}><NoLane ready={ticket} lane={false} /></li>)}</ul>
      </Fold>}
    </Fold>
  );
}

/** Reads the next slice, or says why there is none; a failure keeps the rows above it. Focus returns to the pressed control. */
function ListFooter({ control, empty }: { control: ListControl<unknown>; empty: string }): React.JSX.Element | null {
  const { load, fetching } = control;
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (fetching || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  });
  const press = () => { refocus.current = true; load(); };
  if (!control.ready) return null;
  if (fetching) return <p className="tw-muted" role="status">Loading</p>;
  if (control.failed) return <p className="tw-muted" role="status">Could not load <button ref={button} className="tw-more" type="button" onClick={press}>Retry</button></p>;
  if (control.more) return <button ref={button} className="tw-more" type="button" onClick={press}>More</button>;
  return control.loaded && control.rows.length === 0 ? <p className="tw-muted">{empty}</p> : null;
}

/** Done keel tasks by section and completed tickets outside the keel; the summary names the latest completion. */
export function CompletedIssues({ detail, onOpenTask, onOpenProjectTicket, paging }: IssuesSectionProps): React.JSX.Element {
  const header = paging?.summary.completed;
  const latest = header === undefined ? latestCompletion(detail.members ?? []) : header?.latest;
  const extra = detail.members === null ? NOT_READ : latest?.completedAt ? `Latest ${latest.identifier}, ${formatEastern(latest.completedAt)}` : undefined;
  const done = detail.keel === null ? [] : sectionGroups(detail.keel, "done");
  const { completed } = outsideKeel(detail);
  const rows = <MemberRows members={completed} lane={false} onOpenTask={onOpenTask} />;
  const control = paging?.completed;
  return (
    <Fold boxed summary="Completed issues" count={header ? header.count : taskCount(done) + completed.length} extra={extra}
      {...(control === undefined ? {} : { open: control.open, onToggle: (open: boolean) => (open ? control.show() : control.hide()) })}>
      <TaskGroups groups={done} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} lane={false} stages={stagesByTask(detail)} />
      {completed.length > 0 && (detail.keel === null ? rows : <Fold summary="Other completed tickets" count={completed.length} open={control?.loaded}>{rows}</Fold>)}
      {control !== undefined && <ListFooter control={control} empty={detail.keel === null ? "No completed issues" : "No other completed tickets"} />}
    </Fold>
  );
}

function SectionHeading({ title, count }: { title: string; count?: string | undefined }): React.JSX.Element {
  return <div className="tw-heading"><h3>{title}</h3>{count !== undefined && <span className="tw-count">{count}</span>}</div>;
}

type Blocker = PageMember["blockedBy"][number];

/** A blocker's other project: a tracked one opens in place, an untracked Linear one opens in Linear, else plain words. A same-project blocker shows nothing. */
function BlockerProject({ blocker, onOpenProjectTicket }: { blocker: Blocker; onOpenProjectTicket: OpenProjectTicket | undefined }): React.JSX.Element | null {
  const name = blocker.projectName ?? "Other project";
  if (blocker.projectItemId !== undefined && onOpenProjectTicket !== undefined) {
    const { projectItemId, identifier } = blocker;
    return <button className="tw-task max-w-full wrap-anywhere" type="button" title={`Open ${identifier} in ${name}`} aria-label={`Open ${identifier} in ${name}`} onClick={() => onOpenProjectTicket(projectItemId, identifier)}>{name}</button>;
  }
  if (blocker.projectUrl !== undefined) {
    return <ExternalLink title={`Open ${name} in Linear`} url={blocker.projectUrl}>{name}</ExternalLink>;
  }
  return blocker.projectItemId !== undefined || blocker.title === null ? <span className="tw-muted">{name}</span> : null;
}

/** Project asks, open tickets with open blockers or open earlier tasks, and keel tasks waiting on prerequisites or an outside event. */
export function BlockedBy({ detail, onOpenTask, onOpenProjectTicket, notSetUp }: IssuesSectionProps): React.JSX.Element {
  const { asks, assignments } = detail;
  const asksSetUp = notSetUp?.has("asks") !== true;
  const names = ticketNames(detail);
  const laneOf = new Map(assignments.flatMap((entry) => (entry.issueRef ? [[refKey(entry.issueRef), entry.lane.name] as const] : [])));
  const blocked = detail.members === null ? null : blockedMembers(detail.members);
  const tasks = new Map(detail.keel?.tasks.map((task) => [task.task, task]));
  const members = new Map((detail.members ?? []).map((member) => [member.identifier, member]));
  const membersByRef = new Map((detail.members ?? []).map((member) => [refKey(member.issueRef), member]));
  const membersByTask = new Map(detail.taskMapping.map(({ task, issueRef }) => [task, membersByRef.get(refKey(issueRef))]));
  const ticket = (identifier: string, task: KeelTask | undefined) => {
    const member = task?.ticket?.where === "here" ? membersByTask.get(task.task) : task?.ticket == null ? members.get(identifier) : undefined;
    const taskTicket = task?.ticket;
    const url = member?.url ?? (taskTicket?.where !== "here" ? taskTicket?.url : undefined);
    return url === undefined ? <code>{identifier}</code> : <TicketLink member={{ identifier, url, title: member?.title ?? identifier }} />;
  };
  const done = new Set(detail.keel?.tasks.filter(taskReleasesDependents).map((task) => task.task));
  const openPrerequisites = (task: KeelTask) => task.dependsOn.filter((prerequisite) => !done.has(prerequisite));
  // A task whose ticket is unread or missing is listed only when something else holds it too.
  const waiting = detail.keel?.tasks.filter((task) => task.state === "waiting"
    || ((task.state === "not-read" || task.state === "not-found") && (openPrerequisites(task).length > 0 || task.waitsFor !== undefined))) ?? [];
  return (
    <div className="tw-section"><Panel>
      <SectionHeading title="Blocked by" />
      <h4 className="tw-subhead">Asks{asksSetUp && <span className="tw-count">{asks.length}</span>}</h4>
      {!asksSetUp ? <p className="tw-muted">Asks not set up</p> : asks.length === 0 ? <p className="tw-muted">No asks</p> : (
        <ul className="tw-rows tw-asks">
          {asks.map((ask) => {
            const name = ask.issueRef === null ? null : names(ask.issueRef);
            const member = ask.issueRef === null ? undefined : membersByRef.get(refKey(ask.issueRef));
            const taskNumber = name?.task;
            return <li key={ask.askId}>
              <AskLink askId={ask.askId} title="Open the ask"><strong>{ask.title}</strong></AskLink>
              <span className="tw-muted">
                {name !== null && <>{member === undefined ? name.identifier : <TicketLink member={member} />}{taskNumber != null && <> · Task {onOpenTask === undefined ? taskNumber : <button className="tw-task" type="button" onClick={() => onOpenTask({ kind: "task", task: taskNumber })}>{taskNumber}</button>}</>} · </>}
                {ask.issueRef !== null && laneOf.get(refKey(ask.issueRef)) !== undefined && <>{laneOf.get(refKey(ask.issueRef))} · </>}{formatEastern(ask.createdAt)}
              </span>
            </li>;
          })}
        </ul>
      )}
      <h4 className="tw-subhead">Blocked tickets{blocked && <span className="tw-count">{blocked.length}</span>}</h4>
      {blocked === null ? <p className="tw-muted">{NOT_READ}</p> : blocked.length === 0 ? <p className="tw-muted">No blocked tickets</p> : (
        <ul className="tw-rows">
          {blocked.map((member) => {
            const taskNumber = names(member.issueRef).task;
            return <li key={member.identifier}>
              <TicketLink member={member} />
              {taskNumber !== null && <span className="tw-muted">Task {onOpenTask === undefined ? taskNumber : <button className="tw-task" type="button" onClick={() => onOpenTask({ kind: "task", task: taskNumber })}>{taskNumber}</button>}</span>}
              {laneOf.get(refKey(member.issueRef)) !== undefined && <span>· {laneOf.get(refKey(member.issueRef))}</span>}
              <span className="tw-muted">waits for</span>
              {member.blockedBy.map((blocker) => (
                <Fragment key={refKey(blocker.issueRef)}>
                  {blocker.url === null ? <code>{blocker.identifier}</code> : <TicketLink member={{ ...blocker, url: blocker.url, title: blocker.title ?? blocker.identifier }} />}
                  <BlockerProject blocker={blocker} onOpenProjectTicket={onOpenProjectTicket} />
                </Fragment>
              ))}
              {member.earlierTasks?.map(({ task: number, ticket: planned }) => {
                const task = tasks.get(number);
                const identifier = (task?.ticket?.where === "here" ? membersByTask.get(number)?.identifier : undefined) ?? task?.ticket?.identifier ?? planned;
                if (member.blockedBy.some((blocker) => blocker.identifier === identifier)) return null;
                const taskNumber = task === undefined ? number : <TaskRef task={task} onOpenTask={onOpenTask} />;
                return <span key={number}>{identifier === undefined ? <>Task {taskNumber}</> : <>{ticket(identifier, task)} <span className="tw-muted">· Task {taskNumber}</span></>}</span>;
              })}
            </li>;
          })}
        </ul>
      )}
      {waiting.length > 0 && (
        <Fold summary={`${waiting.length} ${waiting.length === 1 ? "task" : "tasks"} waiting`}>
          <ul className="tw-rows">
            {waiting.map((task) => (
              <li key={task.task}>
                <TaskRef task={task} onOpenTask={onOpenTask} />
                <Title title={task.title} request={{ kind: "task", task: task.task }} onOpenTask={onOpenTask} />
                <TaskTicket task={task} onOpenProjectTicket={onOpenProjectTicket} />
                <NoTicket task={task} />
                {task.state !== "waiting" && <span className="tw-muted">{MAP_STYLE.states[task.state].label}</span>}
                {openPrerequisites(task).length > 0 && <span className="tw-muted min-w-0 wrap-anywhere">waits for {openPrerequisites(task).map((number, index) => {
                  const prerequisite = tasks.get(number);
                  const identifier = (prerequisite?.ticket?.where === "here" ? membersByTask.get(number)?.identifier : undefined) ?? prerequisite?.ticket?.identifier;
                  return <Fragment key={number}>{index > 0 && ", "}{identifier === undefined ? `Task ${number}` : <>{ticket(identifier, prerequisite)} · Task {prerequisite === undefined ? number : <TaskRef task={prerequisite} onOpenTask={onOpenTask} />}</>}</Fragment>;
                })}</span>}
                <WaitsFor task={task} />
                <Unread task={task} />
              </li>
            ))}
          </ul>
        </Fold>
      )}
    </Panel></div>
  );
}

type PullRequestName = { task: string | null; identifier: string };

function PullRequestRow({ pullRequest, name, mergeSetUp }: { pullRequest: PullRequest; name: PullRequestName; mergeSetUp: boolean }): React.JSX.Element {
  const { merge } = pullRequest;
  return (
    <tr>
      <td>
        {pullRequest.url === null ? <><code>{pullRequest.name}</code> <span className="tw-muted">No link</span></> : (
          <a href={pullRequest.url} target="_blank" rel="noopener noreferrer"><code>{pullRequest.name}</code></a>
        )}
        {pullRequest.title !== undefined && <span className="tw-muted"> {pullRequest.title}</span>}
      </td>
      <td>{name.task ?? name.identifier}</td>
      {mergeSetUp && <td>{merge === null ? NOT_READ : MERGE_WORDS[merge.state]}</td>}
      <td>{pullRequest.reviewRound}</td>
    </tr>
  );
}

/** Each linked PR with its review round, and its merge state once a merge reader is set up. */
export function PullRequests({ detail, notSetUp, paging }: IssuesSectionProps): React.JSX.Element {
  const names = ticketNames(detail);
  const mergeSetUp = notSetUp?.has("merge") !== true;
  const control = paging?.pullRequests;
  const rows: readonly (PullRequest | PagedPullRequest)[] = control === undefined ? detail.pullRequests : control.rows;
  const associations = paging === undefined ? detail.pullRequests.length : paging.summary.pullRequests?.list.rows ?? 0;
  const distinct = paging === undefined ? new Set(detail.pullRequests.map((row) => refKey(row.prRef))).size : paging.summary.pullRequests?.distinct;
  const nameOf = (row: PullRequest | PagedPullRequest): PullRequestName => "identifier" in row ? { task: row.task, identifier: row.identifier } : names(row.issueRef);
  return (
    <div className="tw-section"><Panel>
      <SectionHeading title="Pull requests" count={detail.members === null || distinct === undefined ? undefined : `${distinct} PRs`} />
      {detail.members === null ? <p className="tw-muted">{NOT_READ}</p> : associations === 0 ? <p className="tw-muted">No pull requests</p> : (
        <>
          {rows.length > 0 && (
            <div className="tw-scroll"><table className="tw-table">
              <thead><tr><th>Pull request</th><th>Task or ticket</th>{mergeSetUp && <th>Merge</th>}<th>Review</th></tr></thead>
              <tbody>
                {rows.map((pullRequest) => (
                  <PullRequestRow key={refKey(pullRequest.prRef) + refKey(pullRequest.issueRef)} pullRequest={pullRequest} name={nameOf(pullRequest)} mergeSetUp={mergeSetUp} />
                ))}
              </tbody>
            </table></div>
          )}
          {control === undefined ? null : control.open
            ? <ListFooter control={control} empty="No pull requests" />
            : <button className="tw-more" type="button" onClick={control.show}>Show completed PRs</button>}
        </>
      )}
    </Panel></div>
  );
}
