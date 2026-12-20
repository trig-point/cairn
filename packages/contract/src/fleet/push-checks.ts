export type PushCheckUnavailable =
  | "tooling-missing"
  | "ledger-missing"
  | "ledger-unreadable"
  | "launch-failed"
  | "invalid-output"
  | "invalid-sample";

export type PushCheckCount = Readonly<
  { count: number; unavailable: null } | { count: null; unavailable: PushCheckUnavailable }
>;
export type PushCheckSample = PushCheckCount & Readonly<{ sequence: number }>;
export type PushCheckObservation = Readonly<{ sample: PushCheckSample; receivedAt: number; sessionId: string }>;

export function parsePushCheckSample(raw: unknown): PushCheckSample | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { sequence, count, unavailable } = raw as Record<string, unknown>;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1) return undefined;
  if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && unavailable === null) {
    return { sequence, count, unavailable };
  }
  if (count === null && (unavailable === "tooling-missing" || unavailable === "ledger-missing"
    || unavailable === "ledger-unreadable" || unavailable === "launch-failed" || unavailable === "invalid-output")) {
    return { sequence, count, unavailable };
  }
  return { sequence, count: null, unavailable: "invalid-sample" };
}
