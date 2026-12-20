export const RECORD_UNKNOWN_REASONS = ["record-unreadable", "record-unrecognized", "record-gap"] as const;
export const AGENT_REPORT_DIAGNOSTIC_BUCKETS = ["receipt-failure", "unknown-shape"] as const;
export const AGENT_REPORT_MODEL_PATTERN = "^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,127}$";
export const MAX_AGENT_REPORT_DIAGNOSTIC_COUNT = 2_147_483_647;
