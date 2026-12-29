import { useState, type ReactNode } from "react";
import type { ProjectDetail } from "@cairn/contract/tracked-work-page";

import { MarkdownView } from "../corpus/index.tsx";
import { Dialog, DialogContent, DialogTitle } from "../../shared/ui/dialog.tsx";
import type { TaskOpenRequest } from "./issues/issuesModel.ts";
import { ExternalLink } from "./issues/links.tsx";
import { RowState } from "./issues/RowStateChip.tsx";
import { OtherProjectTicket, type OpenProjectTicket } from "./OtherProjectTicket.tsx";
import { taskDetail, type TaskDetail, type TaskHistory } from "./taskDetail.ts";
import { TASK_TEXT_CLAMP_CHARACTERS, taskTextLength } from "./taskText.ts";

type OpenRequest = (request: TaskOpenRequest) => void;

function TaskList({ tasks, onOpen }: { tasks: readonly string[]; onOpen: OpenRequest | undefined }): ReactNode {
  if (tasks.length === 0) return "None";
  return (
    <span className="flex flex-wrap gap-x-2 gap-y-1">
      {tasks.map((task) => onOpen
        ? <button key={task} type="button" className="cursor-pointer font-mono text-accent hover:underline" onClick={() => onOpen({ kind: "task", task })}>{task}</button>
        : <code key={task} className="font-mono">{task}</code>)}
    </span>
  );
}

function Field({ name, children }: { name: string; children: ReactNode }): ReactNode {
  if (children === null) return null;
  return (
    <>
      <dt className="text-ink-3">{name}</dt>
      <dd className="min-w-0 wrap-anywhere text-ink">{children}</dd>
    </>
  );
}

/** Class changes oldest first, each with its time, the change, and who and why, or why there is none. */
function History({ history }: { history: TaskHistory }): ReactNode {
  return (
    <section className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="text-step--1 font-semibold text-ink-3">History</h3>
      <ol className="flex flex-col gap-2">
        {history.lines.map((line) => (
          <li key={line.key} className="flex flex-col">
            <span className="text-step--1 text-ink-3">{line.when}</span>
            <span className="text-ink">{line.change}</span>
            {line.reason !== null && <span className="text-ink-2">{line.actor === null ? line.reason : `${line.actor}: ${line.reason}`}</span>}
          </li>
        ))}
      </ol>
      {history.notes.map((note) => <p key={note} className="text-step--1 text-ink-3">{note}</p>)}
    </section>
  );
}

export type TaskDetailBodyProps = Readonly<{
  view: TaskDetail;
  onOpen?: OpenRequest | undefined;
  onOpenProjectTicket?: OpenProjectTicket | undefined;
  /** Wraps the title; the panel passes its dialog title so the dialog is named by the task. */
  renderTitle?: ((title: ReactNode) => ReactNode) | undefined;
}>;

/** Title and flag chip, then the fields, then the task text as labelled Markdown that clamps when long. */
export function TaskDetailBody({ view, onOpen, onOpenProjectTicket, renderTitle = (title) => <h2>{title}</h2> }: TaskDetailBodyProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const clamps = taskTextLength(view.parts) > TASK_TEXT_CLAMP_CHARACTERS;
  const tasks = (list: readonly string[] | null) => list && <TaskList tasks={list} onOpen={onOpen} />;
  return (
    <div className="flex min-w-0 flex-col gap-4 text-step-0">
      <header className="flex flex-col gap-1 pr-6">
        <span className="flex items-center gap-2 text-step--1 text-ink-3">
          {view.task && <code className="font-mono">{view.task}</code>}
          {view.flag && <span className="rounded-[var(--radius)] border border-border-strong px-1.5 font-semibold text-ink-2">{view.flag.toUpperCase()}</span>}
        </span>
        <div className="text-step-1 font-semibold leading-snug text-ink">{renderTitle(view.title)}</div>
      </header>
      <dl className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        <Field name="Keel task">{view.keel}</Field>
        <Field name="Section">{view.section}</Field>
        <Field name="Wave">{view.wave}</Field>
        <Field name="State">{view.state}</Field>
        <Field name="Waits for">{view.waitsFor}</Field>
        <Field name="Order">{view.afterUnread}</Field>
        <Field name="Complexity">{view.complexity}</Field>
        <Field name="Lane">{view.lane}</Field>
        <Field name="On board">{view.rows.length === 0 ? null : <span className="flex flex-wrap gap-2">{view.rows.map((row) => <RowState key={row.key} row={row} />)}</span>}</Field>
        <Field name="Prerequisites">{tasks(view.prerequisites)}</Field>
        <Field name="Blocks">{tasks(view.blocks)}</Field>
        <Field name="Ticket">
          {view.elsewhere ? <OtherProjectTicket ticket={view.elsewhere} onOpenProjectTicket={onOpenProjectTicket} /> : view.ticket
            ? <ExternalLink className="inline-flex items-center font-mono text-accent underline underline-offset-2" title={`Open ${view.ticket.identifier} in Linear`} url={view.ticket.url}>{view.ticket.identifier}</ExternalLink>
            : "Unknown"}
        </Field>
      </dl>
      {view.history && <History history={view.history} />}
      {view.parts.length > 0 && (
        <section className="flex flex-col gap-2 border-t border-border pt-3">
          <div className={clamps && !expanded ? "max-h-40 overflow-hidden" : undefined} data-clamped={clamps && !expanded}>
            {view.parts.map((part) => (
              <div key={part.label ?? "text"} className="flex flex-col">
                {part.label && <h3 className="text-step--1 font-semibold text-ink-3">{part.label}</h3>}
                <MarkdownView markdown={part.markdown} compact />
              </div>
            ))}
          </div>
          {clamps && (
            <button type="button" className="cursor-pointer self-start text-step--1 text-accent hover:underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </section>
      )}
    </div>
  );
}

export type TaskDetailPanelProps = Readonly<{
  detail: ProjectDetail;
  /** What the Issues view asked to open; null, or a task or ticket the detail does not hold, closes the panel. */
  request: TaskOpenRequest | null;
  onClose: () => void;
  /** Opens a prerequisite or blocked task in the same panel. */
  onOpen?: OpenRequest | undefined;
  /** Opens the task's ticket in the project that holds it; without it the key is plain text. */
  onOpenProjectTicket?: OpenProjectTicket | undefined;
  lanesSetUp?: boolean;
}>;

/** A side panel over the page for one keel task, or for a ticket with no proven keel task. */
export function TaskDetailPanel({ detail, request, onClose, onOpen, onOpenProjectTicket, lanesSetUp = true }: TaskDetailPanelProps): React.JSX.Element {
  const view = request && taskDetail(detail, request, lanesSetUp);
  const title = (text: ReactNode) => <DialogTitle className="text-step-1 leading-snug">{text}</DialogTitle>;
  return (
    <Dialog open={view !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        aria-describedby={undefined}
        data-side-drawer=""
        className="top-0 right-0 left-auto h-full max-h-none w-full max-w-[min(36rem,100%)] translate-x-0 translate-y-0 content-start overflow-y-auto rounded-none border-y-0 border-r-0 bg-surface p-5 sm:max-w-[36rem]"
      >
        {view && <TaskDetailBody key={view.key} view={view} onOpen={onOpen} onOpenProjectTicket={onOpenProjectTicket} renderTitle={title} />}
      </DialogContent>
    </Dialog>
  );
}
