export type UsageOutcome =
  | "complete"
  | "failed"
  | "truncated"
  | "config-error"
  | "eval-void"
  | "iteration-cap"
  /** Ended early on repeated calls that returned nothing new. Deliberately NOT `iteration-cap`: a seat
   *  that went in circles and a seat that explored widely and ran out of rounds want different fixes
   *  (CAI-430). */
  | "no-progress"
  | "error"
  /** Written after each provider call, so a seat killed mid-run still leaves its calls on disk. */
  | "running";

export const HarnessExit = {
  Clean: 0,
  ConfigError: 2,
  EndedEarly: 3, // ran but did not finish clean; refine via sidecar.outcome
  EvalVoid: 4,
} as const;
export type HarnessExitCode = (typeof HarnessExit)[keyof typeof HarnessExit];

type TerminalKind =
  | "complete"
  | "preflight-error"
  | "unavailable"
  | "diff-failure"
  | "config-error"
  | "provider-failure"
  | "api-error"
  | "no-usable-review"
  | "model-mismatch"
  | "truncated"
  | "iteration-cap"
  | "no-progress"
  | "eval-void";

export interface TerminalResult {
  channel: "stdout" | "stderr";
  exitCode: HarnessExitCode;
  kind: TerminalKind;
  message: string;
  usageOutcome?: UsageOutcome;
}
