import type { ReactNode } from "react";

import { cn } from "./cn.ts";

export type DiffRow = Readonly<{ type: "add" | "del" | "ctx"; text: string; unterminated?: boolean }>;

// The corpus palette defines the variables; elsewhere the app's status colours stand in.
const ADD_BG = "bg-[var(--diff-add-bg,color-mix(in_oklab,var(--color-ok)_16%,transparent))]";
const DEL_BG = "bg-[var(--diff-remove-bg,color-mix(in_oklab,var(--color-needs-human)_16%,transparent))]";

/** Each row's line in its stored text: the old one for a removed row, the new one for the others. */
function lineNumbers(rows: readonly DiffRow[]): number[] {
  let before = 0;
  let after = 0;
  return rows.map((row) => {
    if (row.type !== "add") before += 1;
    if (row.type !== "del") after += 1;
    return row.type === "del" ? before : after;
  });
}

/**
 * A line diff. `render` draws a line's text where it has to be shown exactly, and numbers the
 * stored lines so that a wrapped one can't pass for two.
 */
export function UpdateDiff({ rows, render }: Readonly<{ rows: readonly DiffRow[]; render?: (text: string) => ReactNode }>) {
  const numbers = render === undefined ? undefined : lineNumbers(rows);
  return (
    // A div instead of the desktop's pre: preflight's pre rule reads mono font tokens no stylesheet defines.
    <div className="overflow-x-auto font-mono text-[12px] leading-relaxed">
      {rows.map((row, rowIndex) => (
        <div
          key={rowIndex}
          data-row={row.type}
          className={cn("flex px-2", row.type === "add" && ADD_BG, row.type === "del" && DEL_BG)}
        >
          {numbers === undefined ? null
            : <span data-line-number="" className="mr-2 w-[3ch] shrink-0 select-none text-right text-muted-foreground">{numbers[rowIndex]}</span>}
          <span
            className={cn(
              // Its own column, so no wrapped line can pass for a marker.
              "mr-2 w-[1ch] shrink-0 select-none whitespace-pre",
              row.type === "add" && "text-[var(--diff-add-fg,var(--color-ok))]",
              row.type === "del" && "text-[var(--diff-remove-fg,var(--color-needs-human))]",
              row.type === "ctx" && "text-muted-foreground/40",
            )}
          >
            {row.type === "add" ? "+" : row.type === "del" ? "−" : " "}
          </span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {(render === undefined ? row.text : render(row.text)) || " "}
            {row.unterminated === true ? <span className="ml-2 select-none text-muted-foreground">(no newline at end)</span> : null}
          </span>
        </div>
      ))}
    </div>
  );
}
