/*
 * Named refusals for the bake-off rig (task 2.2). A rig that ranks candidate models must stop by
 * name rather than score vectors that do less than the manifest claims (design D12).
 */
export type BakeoffErrorCode =
	| "INVALID_ARGUMENTS"
	| "UNKNOWN_ADAPTER"
	| "UNKNOWN_CONFIGURATION"
	| "VECTORS_ROOT_UNSET"
	| "TEI_UNREACHABLE"
	| "TEI_HTTP_ERROR"
	| "TEI_RESPONSE_INVALID"
	| "RUNTIME_MISMATCH"
	| "VECTOR_COUNT_MISMATCH"
	| "VECTOR_DIMENSION_MISMATCH"
	| "VECTOR_NOT_FINITE"
	| "VECTOR_NOT_UNIT"
	| "ZERO_VECTOR"
	| "INVALID_DIMENSION"
	| "CORPUS_PIN_MISMATCH"
	| "CORPUS_INCOMPLETE"
	| "CHUNKING_UNSETTLED"
	| "INPUT_OVER_CONTEXT"
	| "REPEAT_COSINE_LOW"
	| "VECTOR_FILE_INVALID"
	| "MANIFEST_MISMATCH"
	| "QUERY_VECTOR_MISSING"
	| "OUTPUT_EXISTS"
	| "LABEL_REGRADED"
	| "SPEND_OVER_CAP"
	| "ARTIFACT_MISSING"
	| "ARTIFACT_MISMATCH"
	| "SAMPLE_MISMATCH"
	| "SAMPLE_EMPTY";

export class BakeoffError extends Error {
	readonly code: BakeoffErrorCode;

	constructor(code: BakeoffErrorCode, message: string) {
		super(`${code}: ${message}`);
		this.name = "BakeoffError";
		this.code = code;
	}
}
