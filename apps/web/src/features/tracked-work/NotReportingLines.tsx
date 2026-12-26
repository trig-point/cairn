import { useQuery } from "@tanstack/react-query";
import { BOARD_RECORD_LIMITS_TEXT, BOARD_WINDOW_DAYS, boardNumberLines, NUMBERS_WINDOW_DAYS, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import type { ReactNode } from "react";
import { formatEastern } from "../../shared/easternTime.ts";
import type { BoardReader } from "../transport/index.ts";
import { boardQueryOptions, boardStopsText } from "./boardList.ts";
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

/** One line for each number over every project, above them all. It opens to the reasons behind it, which a tooltip would hide on a phone. */
export function NumberLines({ numbers, stops }: { readonly numbers: TrackedWorkPage["numbers"]; readonly stops?: { readonly line: string; readonly detail: ReactNode } | null }): React.JSX.Element | null {
  const lines: readonly { line: string; detail: ReactNode }[] = [...boardNumberLines(numbers, formatEastern), ...(stops ? [stops] : [])];
  if (lines.length === 0) return null;
  return (
    <ul className="tracked-work__numbers" aria-label={`Numbers for the last ${NUMBERS_WINDOW_DAYS} days`}>
      {lines.map(({ line, detail }) => <li key={line}><details><summary>{line}</summary>{detail}</details></li>)}
    </ul>
  );
}

/** The number lines with the stops line under them, which comes from the board's list of all projects. */
export function BoardNumberLines({ numbers, readBoard, enabled }: { readonly numbers: TrackedWorkPage["numbers"]; readonly readBoard: BoardReader; readonly enabled: boolean }): React.JSX.Element | null {
  const query = useQuery(boardQueryOptions(readBoard, undefined, enabled));
  const retry = <button type="button" className="cursor-pointer underline underline-offset-4" onClick={() => { void query.refetch(); }}>Retry</button>;
  const text = query.data === undefined ? null : boardStopsText(query.data);
  const stops = query.isError ? { line: `Stops, ${BOARD_WINDOW_DAYS} days: not read`, detail: retry }
    : text === null ? null : { line: text.line, detail: <>{text.detail.map((group) => <div key={group}>{group}</div>)}<div>{BOARD_RECORD_LIMITS_TEXT}</div></> };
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
