import { BOARD_AFTER_NOT_READ_WORDS, BOARD_RECORD_LIMITS_TEXT, BOARD_WHOLE_PROJECT_WORDS } from "@cairn/contract/tracked-work-page";

import { formatEastern } from "../../shared/easternTime.ts";
import type { BoardReader } from "../transport/index.ts";
import { boardTabView, useBoardList, type BoardAfterView, type BoardTabView } from "./boardList.ts";
import "./NextSteps.css";

/** The Retry button; while its read runs, "Loading" stands in its place. */
export function RetryButton({ busy, onRetry }: { readonly busy: boolean; readonly onRetry: () => void }): React.JSX.Element {
  return busy ? <span>Loading</span> : <button type="button" className="cursor-pointer underline underline-offset-4" onClick={onRetry}>Retry</button>;
}

function Retry({ text, busy, onRetry }: { readonly text: string; readonly busy: boolean; readonly onRetry: () => void }): React.JSX.Element {
  return <p role="status" className="tracked-next__line">{text} <RetryButton busy={busy} onRetry={onRetry} /></p>;
}

function After({ after }: { readonly after: BoardAfterView }): React.JSX.Element {
  return (
    <details className="tracked-next__after">
      <summary>What happened after each step</summary>
      <p className="tracked-next__line">{after.note}</p>
      {after.summary === null ? null : <p className="tracked-next__line">{after.summary}</p>}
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
function NextStepsView({ view, busy, onOpenTicket, onRetry }: {
  readonly view: BoardTabView;
  readonly busy: boolean;
  readonly onOpenTicket?: ((ticket: string) => void) | undefined;
  readonly onRetry: () => void;
}): React.JSX.Element {
  return (
    <div className="tracked-next">
      {view.notes.map((line, index) => view.retry && index === view.notes.length - 1
        ? <Retry key={line} text={line} busy={busy} onRetry={onRetry} />
        : <p key={line} className="tracked-next__line">{line}</p>)}
      {view.rows === null ? null : <p className="tracked-next__line">{BOARD_RECORD_LIMITS_TEXT}</p>}
      {view.empty === null ? null : <p className="tracked-next__line">{view.empty}</p>}
      {view.rows === null || view.rows.length === 0 ? null : (
        <ul className="tracked-next__rows" aria-label="Next steps">
          {view.rows.map((row) => (
            <li key={row.key} className="tracked-next__row">
              <span className="tracked-next__ticket">
                {row.ticket === null ? BOARD_WHOLE_PROJECT_WORDS : onOpenTicket === undefined ? <code>{row.ticket}</code>
                  : <button type="button" className="tw-task cursor-pointer" title={`Open ${row.ticket}`} onClick={() => onOpenTicket(row.ticket!)}><code>{row.ticket}</code></button>}
              </span>
              <span className="tracked-next__what">{row.what}{row.clear === null ? null : <span className="tracked-next__muted">{row.clear}</span>}{row.workers.map((line, index) => <span key={`${index}:${line}`}>{line}</span>)}</span>
              <span className="tracked-next__muted">{row.since}</span>
            </li>
          ))}
        </ul>
      )}
      {view.after === null ? null : view.after === "not-read" ? <Retry text={BOARD_AFTER_NOT_READ_WORDS} busy={busy} onRetry={onRetry} /> : <After after={view.after} />}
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
  const query = useBoardList(readBoard, itemId, enabled);
  // A second press must not drop the read that runs.
  const retry = () => { void query.refetch({ cancelRefetch: false }); };
  const reading = query.data;
  // A failed read keeps the last answer on screen, under the line that says it failed.
  return (
    <>
      {reading?.failed ? <Retry text="Could not read next steps" busy={query.isFetching} onRetry={retry} /> : null}
      {reading?.list
        ? <NextStepsView view={boardTabView(reading.list, itemId, formatEastern, reading.failed)} busy={query.isFetching} onOpenTicket={onOpenTicket} onRetry={retry} />
        : reading === undefined ? <p role="status" className="tracked-next__line">{query.isFetching ? "Loading next steps" : "Next steps not read yet"}</p> : null}
    </>
  );
}
