import { emitCommandRun } from "../command-telemetry.ts";
import { installProgressClock, installWait, type InstallProgress } from "../install-progress.ts";
import { configuredHistory } from "../review-panel/ship-review.ts";
import { sweepGh } from "./gh-access.ts";
import { GithubClient } from "./github.ts";
import { installSweepJob } from "./install.ts";
import { parseArgs, runDeadline, runSweep } from "./sweep.ts";
import { ReviewStore, routeCall } from "./store.ts";

type SweepContext = Readonly<{
  environment: NodeJS.ProcessEnv;
  print: (line: string) => void;
  warn: (line: string) => void;
  progress?: InstallProgress;
  source?: Parameters<typeof runSweep>[1];
  store?: Parameters<typeof runSweep>[2];
}>;

async function sweepResult(args: readonly string[], context: SweepContext): Promise<number> {
  if (args[0] === "install") { await installSweepJob(args.slice(1), context.print); return 0; }
  const options = parseArgs([...args]);
  const store = context.store ?? new ReviewStore(routeCall(await configuredHistory()));
  const unreached: Record<string, number> = {};
  const cancelDeadline = runDeadline(() => { context.warn(`Sweep exceeded the 30-minute run limit; pull requests not reached: ${JSON.stringify(unreached)}`); process.exit(1); });
  try {
    const result = await installWait({ progress: context.progress, elapsed: true }, "Sweeping bot review rounds", installProgressClock,
      endLine => runSweep(options, context.source ?? new GithubClient({ runGh: sweepGh(context.environment) }), store, value => { endLine(); context.print(JSON.stringify(value)); }, unreached));
    if (result.checksUnread) context.warn(`Check results could not be read for ${result.checksUnread} pull requests; a bot that left only a check result is missing there.`);
    if (!result.unreachable.length) return 0;
    context.warn(`Unreachable repos: ${result.unreachable.map(entry => entry.repo).join(", ")}`);
    return 1;
  } finally { cancelDeadline(); }
}

/** Runs the daily bot-round sweep, or installs its launchd job, and returns the exit code; any unreachable repo exits 1. */
export async function runBotRoundSweepCommand(args: readonly string[], context: SweepContext): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 0;
  try { exitCode = await sweepResult(args, context); }
  catch (error: unknown) {
    context.warn(error instanceof Error ? error.message : String(error));
    exitCode = 1;
  }
  await emitCommandRun("bot-round-sweep", started, exitCode, context.environment);
  return exitCode;
}
