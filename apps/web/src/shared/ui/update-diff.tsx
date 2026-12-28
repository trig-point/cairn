import type { ReactNode } from "react";

import { cn } from "./cn.ts";

export type DiffRow = Readonly<{ type: "add" | "del" | "ctx"; text: string; unterminated?: boolean }>;

// The corpus palette defines the variables; elsewhere the app's status colours stand in.
const ADD_BG = "bg-[var(--diff-add-bg,color-mix(in_oklab,var(--color-ok)_16%,transparent))]";
const DEL_BG = "bg-[var(--diff-remove-bg,color-mix(in_oklab,var(--color-needs-human)_16%,transparent))]";

/** A line diff. `render` draws a line's text where it has to be shown exactly. */
export function UpdateDiff({ rows, render }: Readonly<{ rows: readonly DiffRow[]; render?: (text: string) => ReactNode }>) {
  return (
    // A div instead of the desktop's pre: preflight's pre rule reads mono font tokens no stylesheet defines.
    <div className="overflow-x-auto font-mono text-[12px] leading-relaxed">
      {rows.map((row, rowIndex) => (
        <div
          key={rowIndex}
          data-row={row.type}
          className={cn("whitespace-pre-wrap break-words px-2", row.type === "add" && ADD_BG, row.type === "del" && DEL_BG)}
        >
          <span
            className={cn(
              "mr-2 select-none",
              row.type === "add" && "text-[var(--diff-add-fg,var(--color-ok))]",
              row.type === "del" && "text-[var(--diff-remove-fg,var(--color-needs-human))]",
              row.type === "ctx" && "text-muted-foreground/40",
            )}
          >
            {row.type === "add" ? "+" : row.type === "del" ? "−" : " "}
          </span>
          {(render === undefined ? row.text : render(row.text)) || " "}
          {row.unterminated === true ? <span className="ml-2 select-none text-muted-foreground">(no newline at end)</span> : null}
        </div>
      ))}
    </div>
  );
}
