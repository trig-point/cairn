import type { ToolClock } from "./herdr-signing/mac-tools.ts";

export type ToolProcessResult = {
  exitCode: number; stdout: string; stderr: string;
  outputLimitExceeded?: boolean; stdinCancelSent?: boolean; outputIncomplete?: boolean;
  terminationDiagnostics?: readonly string[];
  containment?: "job" | "taskkill";
};
export type ToolProcessOptions = {
  clock?: ToolClock; timeoutMs?: number; maxOutputBytes?: number; killGraceMs?: number;
  outsideLimit?: boolean;
  limitMs?: number;
  kind?: "local" | "network";
  retry?: (result: ToolProcessResult) => boolean;
  input?: string;
  closeStdin?: boolean;
  detached?: boolean;
  identity?: readonly string[];
  reading?: (result: ToolProcessResult) => { exitCode: number; stderr: string };
  stderr?: "bytes";
  /** Close stdin on cancellation, then force after grace. Windows uses a job or immediate taskkill fallback. */
  cancelViaStdin?: boolean;
  onResult?: (result: ToolProcessResult) => void;
  /** With `cancelViaStdin` only: hears standard output as it arrives. */
  onStdout?: (text: string) => void;
};
