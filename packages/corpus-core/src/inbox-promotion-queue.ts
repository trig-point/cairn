let promotionTail: Promise<void> = Promise.resolve();

/** Serialize whole promotions because document and topic writes share one process-wide lock. */
export function runInboxPromotion<Result>(turn: () => Result | PromiseLike<Result>): Promise<Result> {
	const result = promotionTail.then(turn);
	// Keep the refusal on the caller's promise without blocking the next promotion.
	promotionTail = result.then(() => undefined, () => undefined);
	return result;
}
