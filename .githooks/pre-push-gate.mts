import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

import { resolveCommandLaunch } from "../packages/movement/src/command-launch.mts";
import {
  PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS,
  runLedgerWorkload,
  signalExitCode,
} from "../packages/movement/src/ledger-workload.mts";
import {
  preparePrePushTurboPlan,
  resolvePrePushAffectedBase,
} from "../scripts/pre-push-affected-base.mts";
import { decidePushGate, readPushRefUpdates } from "../scripts/push-ref-updates.mts";
import { ensureCacheDir, gateEnvironment, resolveCacheDir } from "../scripts/turbo-cache-dir.mts";

const WINDOWS_STDOUT_DRAIN_MILLISECONDS = 1_000;

async function runWindowsGate(
  argumentsList: string[],
  environment: NodeJS.ProcessEnv,
  observeStdout: (output: Readable) => void,
): Promise<number> {
  // The ledger supervisor relies on POSIX process groups, which native Windows lacks.
  const launch = resolveCommandLaunch("pnpm", argumentsList, process.platform, environment);
  const child = spawn(launch.command, launch.args, {
    env: environment,
    shell: launch.shell,
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  observeStdout(child.stdout);
  let deadline: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  const exitCode = await new Promise<number>((resolve, reject) => {
    deadline = setTimeout(() => {
      reject(new Error("Turbo exceeded the pre-push hang ceiling"));
      child.kill();
    }, PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS);
    child.once("error", reject);
    child.once("exit", () => {
      // A descendant can keep the pipe open after the child exits.
      drain = setTimeout(() => reject(new Error("Turbo stdout stayed open after exit")), WINDOWS_STDOUT_DRAIN_MILLISECONDS);
    });
    child.once("close", (status, signal) => resolve(signal === null ? status ?? 1 : signalExitCode(signal)));
  }).finally(() => {
    clearTimeout(deadline);
    clearTimeout(drain);
    child.stdout.destroy();
    child.unref();
  });
  if (exitCode !== 0) process.stderr.write("pre-push gate failed\n");
  return exitCode;
}

function readTurboResult() {
  let counts: RegExpExecArray | null = null;
  let shutDown = false;
  return {
    observeStdout(this: void, output: Readable): void {
      output.pipe(process.stdout, { end: false });
      createInterface({ input: output }).on("line", (line: string) => {
        if (line.trim() === "Shutting down Turborepo tasks...") shutDown = true;
        if (line.trimStart().startsWith("Tasks:")) {
          counts = /^\s*Tasks:\s+(\d+) successful, ([1-9]\d*) total\s*$/u.exec(line);
        }
      });
    },
    verify(exitCode: number): number {
      if (counts === null) {
        if (exitCode === 0) process.stderr.write("pre-push: could not verify Turbo task counts\n");
        return exitCode || 1;
      }
      const [, successful, total] = counts;
      if (shutDown || successful !== total) {
        const reason = shutDown ? "Turbo shut down" : "Turbo did not finish every task";
        process.stderr.write(`pre-push: ${reason} (${successful} successful, ${total} total)\n`);
        return exitCode || 1;
      }
      return exitCode;
    },
  };
}

async function runGate(refList: string | null): Promise<void> {
  const { cacheDir, warning } = ensureCacheDir(resolveCacheDir());
  if (warning !== undefined) {
    process.stderr.write(`pre-push: ${warning}\n`);
  }

  // Unsetting TURBO_CACHE_DIR restores turbo's default cache; reporting "no cache" would
  // misreport what the hook is about to do.
  const cacheLabel = cacheDir === undefined ? "shared cache unavailable" : `cache ${cacheDir}`;
  const base = resolvePrePushAffectedBase(refList);
  const gateEnv = gateEnvironment(process.env, cacheDir);
  const plan = preparePrePushTurboPlan(base, gateEnv);
  if (plan.kind === "error") {
    process.stderr.write(`pre-push: cannot verify Turbo package selection (${plan.reason})\n`);
    process.exitCode = 1;
    return;
  }
  const selectedBase = plan.base;

  if (plan.fallbackReason !== undefined) {
    process.stderr.write(
      `pre-push: affected package selection failed (${plan.fallbackReason}); using the full suite\n`,
    );
  }
  if (selectedBase.kind === "full") {
    process.stderr.write(`pre-push: running the full suite because ${selectedBase.reason}\n`);
  } else {
    process.stdout.write(
      `pre-push: affected base ${selectedBase.baseSha}, pushed head ${selectedBase.headSha}\n`,
    );
  }

  if (plan.packageNames.length === 0) {
    if (selectedBase.kind === "full") {
      process.stderr.write("pre-push: full Turbo dry run selected no packages; refusing to continue\n");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      "pre-push: no package is affected; build and typecheck were skipped\n",
    );
    return;
  }

  process.stdout.write(`pre-push: Turbo will run packages: ${plan.packageNames.join(", ")}\n`);
  process.stdout.write(`pre-push: build, typecheck (Turbo, ${cacheLabel})\n`);
  try {
    const argumentsList = ["turbo", ...plan.arguments, "--ui=stream", "--no-color"];
    const turboResult = readTurboResult();
    const exitCode = process.platform === "win32"
      ? await runWindowsGate(argumentsList, plan.environment, turboResult.observeStdout)
      : (await runLedgerWorkload(
        "gate", "pre-push", "pnpm", argumentsList, process.cwd(), plan.environment, undefined, turboResult.observeStdout,
      )).exitCode;
    process.exitCode = turboResult.verify(exitCode);
  } catch (error) {
    process.stderr.write(`pre-push: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
  if (process.exitCode === 0) process.stdout.write("pre-push: all checks passed\n");
}

// Read the refs before touching the cache, so a deletion neither creates a cache directory nor
// announces a gate it is about to skip.
const refList = readPushRefUpdates();
const decision = decidePushGate(refList);
if (decision.runGate) {
  if (decision.degraded) {
    process.stderr.write(`pre-push: running the gate because ${decision.reason}\n`);
  }
  await runGate(refList);
} else {
  process.stdout.write(`pre-push: skipping the gate, ${decision.reason}\n`);
}
