import { PINNED_PANE_SIZE } from "@cairn/contract";
import { keepsSize, type PaneSizeState } from "../../shared/paneSize.ts";
import type { PaneGeometry } from "./state-machine.ts";

/** The grid a view of a kept pane draws: the machine's own only when the size cannot be kept. */
export function keptGrid(state: PaneSizeState, columns: number | undefined, rows: number | undefined): PaneGeometry | undefined {
  if (!keepsSize(state)) return undefined;
  // After a reverted resize only the rows are known, and showing fewer of them can cut off the input line.
  return state === "cannot-keep"
    ? { width: columns ?? PINNED_PANE_SIZE.columns, height: rows ?? PINNED_PANE_SIZE.rows }
    : { width: PINNED_PANE_SIZE.columns, height: PINNED_PANE_SIZE.rows };
}
