import { boardNumberLines, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { formatEastern } from "../../shared/easternTime.ts";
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

/** One line for each number over every project, above them all; the reasons behind it are its tooltip. */
export function NumberLines({ numbers }: { readonly numbers: TrackedWorkPage["numbers"] }): React.JSX.Element | null {
  const lines = boardNumberLines(numbers, formatEastern);
  if (lines.length === 0) return null;
  return (
    <ul className="tracked-work__numbers" aria-label="Numbers for the last seven days">
      {lines.map(({ line, detail }) => <li key={line} title={detail}>{line}</li>)}
    </ul>
  );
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
