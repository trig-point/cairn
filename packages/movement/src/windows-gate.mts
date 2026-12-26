import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Readable } from "node:stream";

import { resolveCommandLaunch } from "./command-launch.mts";
import {
  installedTaskLedger,
  PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS,
  signalExitCode,
  startedInPlace,
} from "./ledger-workload.mts";

const STDOUT_DRAIN_MILLISECONDS = 1_000;
const START_CHECK_MILLISECONDS = 100;

/** The pre-push check on native Windows: one place in the machine's line when `task-ledger` is installed. */
export async function runWindowsGate(
  argumentsList: readonly string[],
  environment: NodeJS.ProcessEnv,
  observeStdout: (output: Readable) => void,
  ceilingMilliseconds = PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS,
): Promise<number> {
  const ledger = installedTaskLedger(environment, process.cwd());
  if (ledger === undefined) process.stderr.write("pre-push: task-ledger not installed; running without a slot\n");
  const inPlace = ledger === undefined ? undefined : startedInPlace("pnpm", argumentsList);
  const launch = inPlace === undefined
    ? resolveCommandLaunch("pnpm", argumentsList, process.platform, environment)
    : resolveCommandLaunch(ledger!, ["run", "--kind", "gate", "--label", "pre-push", "--", ...inPlace.workload], process.platform, environment);
  const child = spawn(launch.command, launch.args, {
    env: ledger === undefined ? { ...environment, CAIRN_HEAVY_NOTICED: "1" } : environment,
    shell: launch.shell,
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  observeStdout(child.stdout);
  let deadline: NodeJS.Timeout | undefined;
  let started: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  const exitCode = await new Promise<number>((resolve, reject) => {
    const expire = (): void => {
      reject(new Error("Turbo exceeded the pre-push hang ceiling"));
      // `task-ledger` sits below cmd.exe, so the whole tree ends; its job then takes the check with it.
      if (inPlace === undefined) child.kill();
      else spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
    };
    const arm = (): void => { deadline = setTimeout(expire, ceilingMilliseconds); };
    if (inPlace === undefined) arm();
    // Waiting in line is not the check hanging: the ceiling counts from the command's start.
    else started = setInterval(() => {
      if (!existsSync(inPlace.mark)) return;
      clearInterval(started);
      arm();
    }, START_CHECK_MILLISECONDS);
    child.once("error", reject);
    child.once("exit", () => {
      // A descendant can keep the pipe open after the child exits.
      drain = setTimeout(() => reject(new Error("Turbo stdout stayed open after exit")), STDOUT_DRAIN_MILLISECONDS);
    });
    child.once("close", (status, signal) => resolve(signal === null ? status ?? 1 : signalExitCode(signal)));
  }).finally(() => {
    clearTimeout(deadline);
    clearInterval(started);
    clearTimeout(drain);
    inPlace?.remove();
    child.stdout.destroy();
    child.unref();
  });
  // 75 is `run` saying the check never started; its own line above says why.
  if (exitCode !== 0) process.stderr.write(exitCode === 75 ? "pre-push gate did not start\n" : "pre-push gate failed\n");
  return exitCode;
}
