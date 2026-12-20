import type { AgentRow } from "./model.ts";

/** Stop sends an interrupt to a turn in progress; a background shell outlives the turn, so it gets none. */
export function stopsWithInterrupt(row: Pick<AgentRow, "assignment" | "background">): boolean {
  return row.assignment === "working" && row.background !== true;
}

/**
 * The page's own guard for a sidecar too old to infer input state (below protocol 26) or a
 * connection that has not proved its version: a sessionful waiting, blocked, question or unknown
 * row reads inference-unavailable with no question id, so no retained screen reading is trusted.
 */
/** Browser protocol 26 is the first sidecar that infers input state from the screen (CAI-2040). */
const INPUT_INFERENCE_PROTOCOL_VERSION = 26;

export function inputInferenceAvailable(negotiatedVersion: number | undefined): boolean {
  return negotiatedVersion !== undefined && negotiatedVersion >= INPUT_INFERENCE_PROTOCOL_VERSION;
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
