import { execFileSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import {
  DiffUnavailableError,
  runCritic,
  type CriticCoreDependencies,
} from "./core/critic.ts";
import type { TerminalResult } from "./core/terminal.ts";
import { runReviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";

export interface CriticDependencies extends CriticCoreDependencies {
  setExitCode(exitCode: number): void;
  stderr(message: string): void;
  stdout(message: string): void;
}

export type CriticAdapters = Pick<
  CriticCoreDependencies,
  "buildToolRuntime" | "buildTools" | "fetchProvider" | "providerUrls"
>;

const MAX_DIFF_BUFFER_BYTES = 64 * 1024 * 1024;

export interface CriticDependencyOptions {
  readonly diffMaxBufferBytes?: number;
  readonly headRef?: string;
  readonly gitDeadlineAt?: number;
  readonly gitEnvironment?: NodeJS.ProcessEnv;
  readonly gitCommand?: string;
  readonly baseCommit?: string;
  readonly preparation?: { readonly signal: AbortSignal; readonly gate: SeatProcessGate };
}

async function readDiffOutput(
  repoRoot: string,
  commandArguments: string[],
  outputKind: string,
  maxBufferBytes: number,
  options: CriticDependencyOptions,
): Promise<string> {
  try {
    const command = options.gitCommand ?? "git";
    if (options.preparation) {
      const deadline = options.gitDeadlineAt ?? Date.now();
      const signal = AbortSignal.any([options.preparation.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
      return (await runReviewPreparation({ command, args: commandArguments, cwd: repoRoot,
        env: options.gitEnvironment ?? process.env, limit: maxBufferBytes,
        ...(process.platform === "win32" && { windowsDeadline: deadline }) }, signal, options.preparation.gate)).toString("utf8");
    }
    return execFileSync(command, commandArguments, {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: maxBufferBytes,
      env: options.gitEnvironment,
      ...(options.gitDeadlineAt === undefined ? {} : { timeout: Math.max(1, options.gitDeadlineAt - Date.now()) }),
      windowsHide: true,
    });
  } catch (error: unknown) {
    const errorRecord = typeof error === "object" && error !== null ? error as Record<string, unknown> : {};
    if (errorRecord.code === "ENOBUFS") {
      const capturedOutput = errorRecord.stdout;
      const capturedBytes = typeof capturedOutput === "string"
        ? Buffer.byteLength(capturedOutput, "utf8")
        : Buffer.isBuffer(capturedOutput)
          ? capturedOutput.byteLength
          : 0;
      throw new DiffUnavailableError(
        outputKind,
        Math.max(capturedBytes, maxBufferBytes),
        maxBufferBytes,
      );
    }
    throw error;
  }
}

export function defaultCriticDependencies(
  adapters: CriticAdapters,
  dependencyOptions: CriticDependencyOptions = {},
): CriticDependencies {
  const diffMaxBufferBytes = dependencyOptions.diffMaxBufferBytes ?? MAX_DIFF_BUFFER_BYTES;
  const headRef = dependencyOptions.headRef ?? "HEAD";
  const baseCommit = dependencyOptions.baseCommit;
  return {
    argv: process.argv,
    ...adapters,
    cwd: process.cwd(),
    debugLog: (message) => console.error(message),
    env: {
      CRITIC_DEBUG: process.env.CRITIC_DEBUG,
      CRITIC_EVAL: process.env.CRITIC_EVAL,
      CRITIC_PROGRESS_FILE: process.env.CRITIC_PROGRESS_FILE,
      CRITIC_USAGE_FILE: process.env.CRITIC_USAGE_FILE,
    },
    // `baseRef` arrives fully resolved (see core/options.ts). Diff against it verbatim. Prepending
    // a remote here is what let a run silently review the wrong repo's diff (CAI-528).
    readDiff: async (repoRoot, baseRef) => ({
      changed: (await readDiffOutput(
        repoRoot,
        ["diff", "--name-only", "--end-of-options", `${baseCommit ?? baseRef}...${headRef}`, "--"],
        "changed-file list",
        diffMaxBufferBytes,
        dependencyOptions,
      )).trim(),
      diff: await readDiffOutput(repoRoot, ["diff", "--end-of-options", `${baseCommit ?? baseRef}...${headRef}`, "--"], "patch", diffMaxBufferBytes, dependencyOptions),
    }),
    setExitCode: (exitCode) => {
      process.exitCode = exitCode;
    },
    stderr: (message) => console.error(message),
    stdin: process.stdin,
    stdout: (message) => console.log(message),
    // Atomic, because the panel may kill the seat and read the progress file mid-write.
    writeUsageFile: (path, content) => {
      writeFileSync(`${path}.tmp`, content);
      renameSync(`${path}.tmp`, path);
    },
  };
}

export async function main(
  dependencies: CriticDependencies,
): Promise<TerminalResult> {
  if (dependencies.argv.includes("--preflight")) {
    const result: TerminalResult = {
      channel: "stdout",
      exitCode: 0,
      kind: "complete",
      message: "",
    };
    dependencies.setExitCode(result.exitCode);
    return result;
  }
  const result = await runCritic(dependencies);
  if (result.message !== "") dependencies[result.channel](result.message);
  dependencies.setExitCode(result.exitCode);
  return result;
}
