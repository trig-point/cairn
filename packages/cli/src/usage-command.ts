import { USAGE_REQUEST_DEADLINE_MS } from "@cairn/contract";
import { usageSummary, type UsageSnapshot } from "@cairn/contract/fleet";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { readPlaneUsage } from "@cairn/host-service/plane-client";

export const USAGE_COMMAND_HELP = "  cairn usage [--json]";

type UsageContext = Pick<ProgressContext, "progress" | "signal"> & Readonly<{
  environment: NodeJS.ProcessEnv;
  print: (line: string) => void;
  warn: (line: string) => void;
}>;

export async function runUsageCommand(args: readonly string[], context: UsageContext): Promise<number> {
  const started = process.hrtime.bigint();
  const exitCode = await usageResult(args, context);
  await emitCommandRun("usage-command.ts", started, exitCode, context.environment);
  return exitCode;
}

async function usageResult(args: readonly string[], context: UsageContext): Promise<number> {
  if (args.length !== 0 && (args.length !== 1 || args[0] !== "--json")) return 64;

  const deadline = AbortSignal.timeout(USAGE_REQUEST_DEADLINE_MS);
  const signal = context.signal === undefined ? deadline : AbortSignal.any([context.signal, deadline]);
  let snapshot: UsageSnapshot;
  try {
    const terminal = context.progress;
    const progress = terminal?.isTerminal === true ? {
      isTerminal: true,
      write: (text: string) => terminal.write(text === "\n" ? "\r\u001b[2K" : text),
    } : undefined;
    snapshot = await installWait({ progress, signal, elapsed: true }, "Reading account usage", admissionClock,
      () => readPlaneUsage(context.environment, signal));
  } catch {
    context.warn("cairn: Could not read account usage");
    return 1;
  }

  context.print(args.length === 1 ? JSON.stringify(snapshot) : usageSummary(snapshot, Date.now()));
  const { claude, codex } = snapshot.providers;
  return claude.status === "unavailable" || codex.status === "unavailable" ? 2 : 0;
}
