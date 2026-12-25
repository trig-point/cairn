/** How long a round may wait for a slot, on top of the time its seats get once it has one. */
export const reviewSlotWaitMs = 60 * 60_000;
/** The longest a round with API seats may run once it has its slot. */
export const apiStageBudgetMs = 20 * 60_000;

/** One check of a CLI before its review, such as `--version`. It runs while a full round's other reviewers unpack the repository, so it leaves room for a busy disk. */
export const cliCheckLimitMs = 30_000;
/** Added to the wait or budget a reservation is written with, so the owner's own timers always come first. */
export const reviewReservationMarginMs = 5 * 60_000;
