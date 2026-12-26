import { useQuery } from "@tanstack/react-query";
import { BOARD_RECORD_LIMITS_TEXT } from "@cairn/contract/tracked-work-page";

import { formatEastern } from "../../shared/easternTime.ts";
import type { BoardReader } from "../transport/index.ts";
import { boardQueryOptions, boardTabView, type BoardAfterView, type BoardTabView } from "./boardList.ts";
import "./NextSteps.css";

function Retry({ text, onRetry }: { readonly text: string; readonly onRetry: () => void }): React.JSX.Element {
  return (
    <p role="status" className="tracked-next__line">
      {text} <button type="button" className="cursor-pointer underline underline-offset-4" onClick={onRetry}>Retry</button>
    </p>
  );
}

function After({ after }: { readonly after: BoardAfterView }): React.JSX.Element {
  return (
    <details className="tracked-next__after">
      <summary>What happened after each step ({after.count})</summary>
      <p className="tracked-next__line">{after.note}</p>
      <ul className="tracked-next__rows">
        {after.steps.map((step) => (
          <li key={step.key} className="tracked-next__step">
            <p className="tracked-next__line"><code>{step.ticket}</code> {step.what}</p>
            <ul className="tracked-next__seen">
              {[...step.seen, ...step.notRead].map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}
            </ul>
          </li>
        ))}
      </ul>
      {after.leftOut.map((line) => <p key={line} className="tracked-next__line">{line}</p>)}
    </details>
  );
}

/** The tab's content for one answer. `onOpenTicket` opens a row's ticket; without it the key is plain text. */
export function NextStepsView({ view, onOpenTicket, onRetry }: {
  readonly view: BoardTabView;
  readonly onOpenTicket?: ((ticket: string) => void) | undefined;
  readonly onRetry: () => void;
}): React.JSX.Element {
  return (
    <div className="tracked-next">
      {view.notes.map((line) => <p key={line} className="tracked-next__line">{line}</p>)}
      {view.rows === null ? null : <p className="tracked-next__line">{BOARD_RECORD_LIMITS_TEXT}</p>}
      {view.rows?.length === 0 ? <p className="tracked-next__line">No open step or stop recorded</p> : null}
      {view.rows === null || view.rows.length === 0 ? null : (
        <ul className="tracked-next__rows" aria-label="Next steps">
          {view.rows.map((row) => (
            <li key={row.key} className="tracked-next__row">
              <span className="tracked-next__ticket">
                {row.ticket === null ? "Whole project" : onOpenTicket === undefined ? <code>{row.ticket}</code>
                  : <button type="button" className="tw-task cursor-pointer" title={`Open ${row.ticket}`} onClick={() => onOpenTicket(row.ticket!)}><code>{row.ticket}</code></button>}
              </span>
              <span className="tracked-next__what">{row.what}{row.clear === null ? null : <span className="tracked-next__muted">{row.clear}</span>}</span>
              <span className="tracked-next__muted">{row.since}</span>
            </li>
          ))}
        </ul>
      )}
      {view.after === null ? null : view.after === "not-read" ? <Retry text="Could not read what happened" onRetry={onRetry} /> : <After after={view.after} />}
    </div>
  );
}

/** Mounted only while its tab is open, so a closed tab reads nothing. */
export function NextSteps({ readBoard, itemId, enabled, onOpenTicket }: {
  readonly readBoard: BoardReader;
  readonly itemId: string;
  readonly enabled: boolean;
  readonly onOpenTicket?: ((ticket: string) => void) | undefined;
}): React.JSX.Element {
  const query = useQuery(boardQueryOptions(readBoard, itemId, enabled));
  const retry = () => { void query.refetch(); };
  // A failed read keeps the last answer on screen, under the line that says it failed.
  return (
    <>
      {query.isError ? <Retry text="Could not read next steps" onRetry={retry} /> : null}
      {query.data === undefined
        ? query.isError ? null : <p role="status" className="tracked-next__line">Loading next steps</p>
        : <NextStepsView view={boardTabView(query.data, itemId, formatEastern)} onOpenTicket={onOpenTicket} onRetry={retry} />}
    </>
  );
}
