import type { StartReason, StartStopSubject } from "@cairn/contract/lifted-stops";

export const DESIGN_START_WAIT_MS = 60_000;
export type DecisionStop = Extract<StartReason, { kind: "design-decision" }>;
export type StartReading = Readonly<{ kind: "read"; issue: Omit<StartStopSubject, "kind">; current(): DecisionStop[] }
  | { kind: "not-read"; cause: string } | { kind: "clear" }>;
export type ReadDecisionStart = (key: string, signal: AbortSignal) => Promise<StartReading>;
