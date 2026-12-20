/**
 * How far an action that launches work on a machine has been observed to get. A spawn reports
 * these stages, and a prompt reuses them. For a spawn, delivered means the machine accepted the
 * request and started means the state feed showed the agent itself; for a prompt, delivered means
 * its bytes were written to the pane and started means the agent was seen acting on it (its state
 * changed to working, or the text appeared in the pane). Stages only ever move forward, and no
 * stage is ever inferred from an earlier one.
 */
export const ACTION_STAGES = ["sent", "delivered", "started"] as const;

export type ActionStage = (typeof ACTION_STAGES)[number];

/** The later of the two stages, so a late or repeated report can never move an action back. */
export function advanceActionStage(current: ActionStage, observed: ActionStage): ActionStage {
  return ACTION_STAGES.indexOf(observed) > ACTION_STAGES.indexOf(current) ? observed : current;
}
