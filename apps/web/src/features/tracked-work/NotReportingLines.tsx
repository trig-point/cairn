import { BOARD_RECORD_LIMITS_TEXT, BOARD_WINDOW_DAYS, boardNumberLines, NUMBERS_WINDOW_DAYS, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import type { ReactNode } from "react";
import { formatEastern } from "../../shared/easternTime.ts";
import type { BoardReader } from "../transport/index.ts";
import { boardStopsText, useBoardList } from "./boardList.ts";
import { RetryButton } from "./NextSteps.tsx";
import { notReportingText } from "./railText.ts";

/** One line under the page header for each machine that gave no lanes, so the reason can be fixed there. */
export function NotReportingLines({ machines }: { readonly machines: TrackedWorkPage["notReporting"] }): React.JSX.Element | null {
  if (machines === undefined || machines.length === 0) return null;
  return (
    <ul className="tracked-work__silent" aria-label="Machines not reporting lanes">
      {machines.map(({ machine, reason }) => (
        <li key={machine} className="tracked-work__silent-line" data-reason={reason}>
          <span className="tracked-work__silent-machine">{machine}</span> {notReportingText(reason)}
        </li>
      ))}
    </ul>
  );
}

interface NumberLine {
  readonly line: string;
  /** Null for a line with nothing to open. */
  readonly detail: ReactNode;
  /** Stands beside the line, so it shows while the line is closed. */
  readonly action?: ReactNode;
}

/** One line for each number over every project, above them all. It opens to the reasons behind it, which a tooltip would hide on a phone. */
export function NumberLines({ numbers, stops }: { readonly numbers: TrackedWorkPage["numbers"]; readonly stops?: NumberLine | null }): React.JSX.Element | null {
  const lines: readonly NumberLine[] = [...boardNumberLines(numbers, formatEastern), ...(stops ? [stops] : [])];
  if (lines.length === 0) return null;
  return (
    <ul className="tracked-work__numbers" aria-label={`Numbers for the last ${NUMBERS_WINDOW_DAYS} days`}>
      {lines.map(({ line, detail, action }) => (
        <li key={line} className={action === undefined ? undefined : "tracked-work__numbers-action"}>
          {detail === null ? <span>{line}</span> : <details><summary>{line}</summary>{detail}</details>}
          {action}
        </li>
      ))}
    </ul>
  );
}

/** The number lines with the stops line under them, which comes from the board's list of all projects. */
export function BoardNumberLines({ numbers, readBoard, enabled }: { readonly numbers: TrackedWorkPage["numbers"]; readonly readBoard: BoardReader; readonly enabled: boolean }): React.JSX.Element | null {
  const query = useBoardList(readBoard, undefined, enabled);
  const retry = <RetryButton busy={query.isFetching} onRetry={() => { void query.refetch({ cancelRefetch: false }); }} />;
  const reading = query.data;
  const text = reading?.list ? boardStopsText(reading.list) : null;
  const notRead = { line: `Stops, ${BOARD_WINDOW_DAYS} days: not read`, detail: null, action: retry };
  const stops = reading?.failed ? notRead
    : text === null ? null : reading?.list?.unreadable.includes("projects") ? notRead
    : { line: text.line, detail: <>{text.detail.map((line) => <div key={line}>{line}</div>)}<div>{BOARD_RECORD_LIMITS_TEXT}</div></> };
  return <NumberLines numbers={numbers} stops={stops} />;
}

/** One line for each Linear connection whose webhook Linear has turned off; its tickets still refresh on the poll. */
export function LinearPausedLines({ connections }: { readonly connections: TrackedWorkPage["linearUpdatesPaused"] }): React.JSX.Element | null {
  if (connections === undefined || connections.length === 0) return null;
  return (
    <ul className="tracked-work__silent" aria-label="Paused Linear connections">
      {connections.map((connection) => (
        <li key={connection} className="tracked-work__silent-line">
          <span className="tracked-work__silent-machine">{connection}</span> Linear updates paused
        </li>
      ))}
    </ul>
  );
}
