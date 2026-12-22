import type { AgentRow } from "./model.ts";

/** Stop sends an interrupt to a turn in progress; a background shell outlives the turn, so it gets none. */
export function stopsWithInterrupt(row: Pick<AgentRow, "assignment" | "background">): boolean {
  return row.assignment === "working" && row.background !== true;
}

/** Until a connection is proved, no retained screen reading is trusted. */
export function inputInferenceAvailable(negotiatedVersion: number | undefined): boolean {
  return negotiatedVersion !== undefined;
}

export function withoutScreenInference(row: AgentRow): AgentRow {
  if (
    row.isParentStub === true
    || row.sessionId === null
    || (
      row.assignment !== "waiting"
      && row.assignment !== "blocked"
      && row.assignment !== "question"
      && row.assignment !== "unknown"
    )
  ) {
    return row;
  }
  return {
    ...row,
    liveness: "unknown",
    assignment: "unknown",
    inputUnknownReason: "inference-unavailable",
    questionId: null,
  };
}
