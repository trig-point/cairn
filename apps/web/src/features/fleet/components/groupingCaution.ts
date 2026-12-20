import { createElement, type JSX } from "react";

import type { AgentRow } from "../types.js";

export function renderGroupingCaution(row: AgentRow): JSX.Element | null {
  if (row.groupingStatus !== "ungrouped" || row.groupingReason === undefined) {
    return null;
  }
  return createElement(
    "span",
    { className: "caution" },
    `started, not grouped: ${row.groupingReason}`,
  );
}
