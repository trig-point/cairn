import type { OperatorAsk } from "@cairn/contract";

export type AskRunReading = NonNullable<OperatorAsk["run"]>;
export type MarkedPart = Readonly<{ text: string; code?: string }>;

export const runEnded = ({ state }: AskRunReading): boolean => state === "exited" || state === "ended" || state === "not-started";

/** A command runs again only for a click that names the run whose end the card showed. */
export const endedRunId = (run: AskRunReading | undefined): string | undefined =>
  run !== undefined && runEnded(run) ? run.id : undefined;

export function runLine({ state, exitCode }: AskRunReading): string {
  switch (state) {
    case "opening": return "Opening a terminal";
    case "sending": return "Sending";
    case "running": return "No exit code yet";
    case "exited": return exitCode === undefined ? "Ended with no exit code" : `Exited with code ${String(exitCode)}`;
    case "ended": return "Ended with no exit code";
    case "not-started": return "Not run";
  }
}

export const preparedAnswer = (machine: string, run: AskRunReading | undefined): string | undefined =>
  run?.state === "exited" && run.exitCode !== undefined ? `Ran on ${machine}: exit ${String(run.exitCode)}` : undefined;

/** Splits out each character outside printable ASCII, because a font can draw it like another or not at all. */
export function markedParts(text: string): MarkedPart[] {
  const parts: MarkedPart[] = [];
  let plain = "";
  for (const character of text) {
    if (character >= " " && character <= "~") {
      plain += character;
      continue;
    }
    if (plain !== "") parts.push({ text: plain });
    plain = "";
    parts.push({ text: character, code: `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}` });
  }
  if (plain !== "") parts.push({ text: plain });
  return parts;
}
