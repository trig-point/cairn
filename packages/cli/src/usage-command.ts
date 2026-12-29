import type { RetryClock } from "@cairn/contract/connect-retry";
import { usageSummary, type UsageSnapshot } from "@cairn/contract/fleet";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { readPlaneUsage } from "@cairn/host-service/plane-client";

export const USAGE_COMMAND_HELP = "  cairn usage [--json]";

type UsageContext = Pick<ProgressContext, "progress" | "signal"> & Readonly<{
  environment: NodeJS.ProcessEnv;
  print: (line: string) => void;
  warn: (line: string) => void;
  clock?: RetryClock;
  progressClock?: Pick<AdmissionClock, "now" | "schedule">;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
}>;

export async function runUsageCommand(args: readonly string[], context: UsageContext): Promise<number> {
  const started = process.hrtime.bigint();
  const exitCode = await usageResult(args, context);
  await emitCommandRun("usage-command.ts", started, exitCode, context.environment);
  return exitCode;
}

async function usageResult(args: readonly string[], context: UsageContext): Promise<number> {
  if (args.length !== 0 && (args.length !== 1 || args[0] !== "--json")) return 64;

  const signal = context.signal ?? new AbortController().signal;
  let snapshot: UsageSnapshot;
  try {
    const terminal = context.progress;
    const progress = terminal === undefined ? undefined : terminal.isTerminal ? {
      isTerminal: true,
      write: (text: string) => terminal.write(text === "\n" ? "\r\u001b[2K" : text),
    } : {
      isTerminal: false,
      // Keep fast redirected runs quiet; show step and elapsed time once the wait passes two seconds.
      write: (text: string) => { if (!text.endsWith("(0s)\n")) terminal.write(text); },
    };
    const waitContext = { progress, signal, elapsed: true, ...(terminal?.isTerminal === false ? { heartbeat: true } : {}) };
    snapshot = await installWait(waitContext, "Reading account usage", context.progressClock ?? admissionClock,
      () => readPlaneUsage(context.environment, signal, {
        limits: true,
        ...(context.clock === undefined ? {} : { clock: context.clock }),
        ...(context.timeoutSignal === undefined ? {} : { timeoutSignal: context.timeoutSignal }),
      }));
  } catch (error) {
    context.warn(error instanceof Error && error.message === "Usage reply too large"
      ? "cairn: Usage reply too large" : "cairn: Could not read account usage");
    return 1;
  }

  context.print(args.length === 1 ? JSON.stringify(snapshot) : usageSummary(snapshot, Date.now()));
  const { claude, codex } = snapshot.providers;
  return claude.status === "unavailable" || codex.status === "unavailable" ? 2 : 0;
}
