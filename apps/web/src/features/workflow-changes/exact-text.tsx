/** Text shown so that nothing in it can hide, reorder itself or pass for something else. */
import { diffLines } from "diff";
import type { ReactNode } from "react";

import type { DiffRow } from "../../shared/ui/update-diff.tsx";

// Controls, format characters, unassigned code points, other spaces, default-ignorables, combining marks, the
// blank symbols, and spaces before a line end. The lookbehind keeps the search linear.
const HIDDEN = /((?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\p{M}\u{2800}\u{FFFC}\u{13441}\u{13442}\u{1D159}]|(?<! ) +(?=\r?$))/u;
const NAMES: ReadonlyMap<string, string> = new Map([["\t", "tab"], ["\r", "CR"], ["\n", "LF"]]);

const codeName = (character: string): string =>
  NAMES.get(character) ?? `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

// What is left outside printable ASCII keeps its letter, marked so a look-alike stands out.
const marked = (text: string): ReactNode => text.split(/([^ -~]+)/u).map((piece, index) =>
  index % 2 === 0 ? piece : <span key={index} data-non-ascii="" className="text-caution">{piece}</span>);

/** One line. Its letters keep their stored order, whatever direction their script has. */
export function exactLine(text: string): ReactNode {
  // Every odd piece is a match of the captured pattern.
  const pieces = text.split(HIDDEN).map((piece, index) => {
    if (index % 2 === 0) return <span key={index}>{marked(piece)}</span>;
    return (
      <span key={index} data-hidden-character="" className="rounded border border-caution px-0.5 text-caution">
        {piece.startsWith(" ") ? "·".repeat(piece.length) : codeName(piece)}
      </span>
    );
  });
  return <span style={{ direction: "ltr", unicodeBidi: "bidi-override", whiteSpace: "pre-wrap" }}>{pieces}</span>;
}

/** A value of one or more lines, such as a title or a commit message. */
export function ExactText({ text }: Readonly<{ text: string }>): React.JSX.Element {
  const lines = text.split("\n");
  return <>{lines.map((line, index) => <span key={index}>{index > 0 && <br />}{exactLine(line)}</span>)}</>;
}

// Past this many changed lines a comparison holds the page for seconds.
const MOST_CHANGED_LINES = 4_000;

const rowsOf = (type: DiffRow["type"], value: string): DiffRow[] => value.split(/(?<=\n)/u).filter((line) => line !== "")
  .map((line): DiffRow => line.endsWith("\n") ? { type, text: line.slice(0, -1) } : { type, text: line, unterminated: true });

/**
 * The rows from the exact text: a changed line end is a changed line.
 * Texts too different to compare come whole, all removed and then all added.
 */
export function textRows(before: string, after: string): Readonly<{ compared: boolean; rows: DiffRow[] }> {
  const parts = diffLines(before, after, { maxEditLength: MOST_CHANGED_LINES });
  if (parts === undefined) return { compared: false, rows: [...rowsOf("del", before), ...rowsOf("add", after)] };
  return { compared: true, rows: parts.flatMap((part) => rowsOf(part.added ? "add" : part.removed ? "del" : "ctx", part.value)) };
}
