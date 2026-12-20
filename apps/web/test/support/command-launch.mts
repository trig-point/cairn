import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";

import { resolveCommandLaunch } from "../../../../scripts/command-launch.mts";

export interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
}

/** Grace period for a timed-out command to exit on SIGTERM before SIGKILL. */
export const TIMEOUT_KILL_GRACE_MS = 5_000;

/**
 * Runs a command and resolves with its output. Rejects if the command fails, ends on a signal,
 * or reaches `timeout`. A timeout rejects immediately, even if the process ignores SIGTERM or
 * exits 0 (as pnpm does); a process still running after the grace period gets SIGKILL.
 */
export function execFileAsync(
  command: string,
  argumentsList: readonly string[],
  options: ExecFileOptionsWithStringEncoding = {},
): Promise<CommandOutput> {
  const launch = resolveCommandLaunch(
    command,
    argumentsList,
    process.platform,
    options.env ?? process.env,
  );
  const { timeout, ...launchOptions } = options;
  const commandLine = [command, ...argumentsList].join(" ");

  return new Promise<CommandOutput>((resolvePromise, rejectPromise) => {
    let stoppedAtTimeout = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const child = execFile(launch.command, launch.args, {
      ...launchOptions,
      shell: launch.shell,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      clearTimeout(timeoutTimer);
      if (stoppedAtTimeout) {
        return;
      }
      if (error !== null) {
        rejectPromise(Object.assign(new Error(error.message), error));
        return;
      }
      resolvePromise({ stdout, stderr });
    });
    // The exit clears the escalation, so an exited child is never sent SIGKILL.
    child.once("exit", () => clearTimeout(killTimer));
    if (timeout !== undefined && timeout > 0) {
      timeoutTimer = setTimeout(() => {
        stoppedAtTimeout = true;
        child.kill(options.killSignal ?? "SIGTERM");
        rejectPromise(new Error(`${commandLine} was stopped at its ${String(timeout)} ms timeout`));
        killTimer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_KILL_GRACE_MS);
      }, timeout);
    }
  });
}
