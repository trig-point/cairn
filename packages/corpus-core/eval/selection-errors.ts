/*
 * Named refusals for the provisional per-tier choice (task 2.5): the paired comparison, the
 * selection walk and the reranker arm. Each refuses by name rather than comparing runs that do
 * not pair or scoring an unverified list (design D1, D12).
 */
export type SelectionErrorCode =
	| "INVALID_ARGUMENTS"
	| "QUERY_IDS_DIFFER"
	| "DUPLICATE_QUERY"
	| "NOT_DEV_SPLIT"
	| "CORPUS_PIN_MISMATCH"
	| "QUERY_DIGEST_MISMATCH"
	| "LABEL_DIGEST_MISMATCH"
	| "UNJUDGED_IN_TOP10"
	| "NOTHING_TO_COMPARE"
	| "COST_ORDER_UNREGISTERED"
	| "COST_ORDER_MISMATCH"
	| "GATE_INPUT_MISSING"
	| "RERANKER_HTTP_ERROR"
	| "RERANKER_RESPONSE_INVALID"
	| "RERANKER_RESPONSE_MISMATCH"
	| "CHUNK_TEXT_MISMATCH"
	| "FRESH_RUN_DIFFERS"
	| "PARITY_OVER_TOLERANCE";

export class SelectionError extends Error {
	readonly code: SelectionErrorCode;

	constructor(code: SelectionErrorCode, message: string) {
		super(`${code}: ${message}`);
		this.name = "SelectionError";
		this.code = code;
	}
}
