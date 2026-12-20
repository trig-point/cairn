export type BenchErrorCode =
  | "usage" | "input_unreadable" | "set_row_invalid" | "set_duplicate_id" | "set_duplicate_label_conflict" | "set_empty" | "set_hash_mismatch" | "set_too_small_for_probe"
  | "bar_empty" | "key_path_missing" | "key_path_invalid" | "key_file_unsafe" | "key_invalid" | "endpoint_missing" | "endpoint_invalid"
  | "probe_record_invalid" | "probe_record_mismatch" | "cap_exceeded_estimate" | "cap_reached"
  | "call_timeout" | "call_failed" | "http_status" | "response_too_large" | "response_invalid" | "answer_invalid"
  | "cost_missing" | "decision_invalid";

/** An error whose message is only its fixed code, so no response or exception text can reach output. */
export class BenchError extends Error {
  readonly code: BenchErrorCode;
  constructor(code: BenchErrorCode) {
    super(code);
    this.code = code;
  }
}

export function benchErrorCode(error: unknown, fallback: BenchErrorCode): BenchErrorCode {
  return error instanceof BenchError ? error.code : fallback;
}
