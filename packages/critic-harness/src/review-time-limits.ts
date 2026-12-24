/** How long a round may wait for a slot, on top of the time its seats get once it has one. */
export const reviewSlotWaitMs = 60 * 60_000;
/** The longest a round with API seats may run once it has its slot. */
export const apiStageBudgetMs = 20 * 60_000;
