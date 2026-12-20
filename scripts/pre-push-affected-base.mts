import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { resolveCommandLaunch } from "./command-launch.mts";
import { isRefDeletion, parsePushRefUpdates } from "./push-ref-updates.mts";

export type PrePushAffectedBase =
  | Readonly<{
      kind: "affected";
      baseSha: string;
      headSha: string;
      comparandRef: string;
      comparandSha: string;
    }>
  | Readonly<{
      kind: "full";
      reason: string;
      comparandRef: string;
      comparandSha: string;
    }>;

export type TurboInvocation = Readonly<{
  arguments: readonly string[];
  environment: NodeJS.ProcessEnv;
}>;

export type PrePushTurboPlan =
  | Readonly<{
      kind: "ready";
      base: PrePushAffectedBase;
      packageNames: readonly string[];
      arguments: readonly string[];
      environment: NodeJS.ProcessEnv;
      fallbackReason: string | undefined;
    }>
  | Readonly<{ kind: "error"; reason: string }>;

const GATE_TASKS = ["build", "typecheck"] as const;

type TurboDryRunRuntime = Readonly<{
  platform?: NodeJS.Platform;
  spawnSync?: typeof spawnSync;
  workingDirectory?: string;
}>;

function fullRun(
  reason: string,
  comparandRef: string = "none",
  comparandSha: string = "none",
): PrePushAffectedBase {
  return { kind: "full", reason, comparandRef, comparandSha };
}

function gitOutput(argumentsList: readonly string[], cwd: string): string | undefined {
  try {
    return execFileSync("git", [...argumentsList], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

export function resolvePrePushAffectedBase(
  refList: string | null,
  cwd: string = process.cwd(),
): PrePushAffectedBase {
  if (refList === null) {
    return fullRun("the pushed refs could not be read");
  }

  const updates = parsePushRefUpdates(refList);
  if (updates === null) {
    return fullRun("the pushed refs could not be parsed");
  }

  const pushedHeadShas = [...new Set(
    updates.filter((update) => !isRefDeletion(update)).map((update) => update.localSha),
  )];
  if (pushedHeadShas.length === 0) {
    return fullRun("no pushed commit was available for affected-package selection");
  }
  if (pushedHeadShas.length > 1) {
    return fullRun("the push updates refs at several distinct commits");
  }

  const headSha = pushedHeadShas[0];
  if (headSha === undefined) {
    return fullRun("the pushed commit could not be resolved");
  }

  const remoteDefaultSha = gitOutput(
    ["rev-parse", "--verify", "refs/remotes/origin/HEAD^{commit}"],
    cwd,
  );
  if (remoteDefaultSha === undefined || remoteDefaultSha.length === 0) {
    return fullRun(
      "refs/remotes/origin/HEAD could not be resolved",
      "refs/remotes/origin/HEAD",
    );
  }

  const baseSha = gitOutput(["merge-base", remoteDefaultSha, headSha], cwd);
  if (baseSha === undefined || baseSha.length === 0) {
    return fullRun(
      `git merge-base could not resolve a base for pushed commit ${headSha}`,
      "refs/remotes/origin/HEAD",
      remoteDefaultSha,
    );
  }

  return {
    kind: "affected",
    baseSha,
    headSha,
    comparandRef: "refs/remotes/origin/HEAD",
    comparandSha: remoteDefaultSha,
  };
}

export function turboInvocationForBase(
  base: PrePushAffectedBase,
  baseEnvironment: NodeJS.ProcessEnv,
  dryRun: boolean = false,
): TurboInvocation {
  const taskArguments = ["run", ...GATE_TASKS];
  if (base.kind === "affected") {
    taskArguments.push("--affected");
  }
  if (dryRun) {
    taskArguments.push("--dry=json");
  }

  const environment = { ...baseEnvironment };
  if (base.kind === "affected") {
    environment["TURBO_SCM_BASE"] = base.baseSha;
    environment["TURBO_SCM_HEAD"] = base.headSha;
  } else {
    delete environment["TURBO_SCM_BASE"];
    delete environment["TURBO_SCM_HEAD"];
  }

  return { arguments: taskArguments, environment };
}

// pnpm can print warnings before Turbo's JSON, and an engine warning itself contains braces.
function parseTurboDryRunJson(output: string): unknown {
  const lines = output.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if (!lines[lineIndex]?.startsWith("{")) continue;
    try {
      return JSON.parse(lines.slice(lineIndex).join("\n"));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error("Turbo dry run did not return valid JSON");
}

function packageNamesFromTurboDryRun(output: string): readonly string[] {
  const parsed = parseTurboDryRunJson(output);

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("packages" in parsed) ||
    !Array.isArray(parsed.packages) ||
    !("tasks" in parsed) ||
    !Array.isArray(parsed.tasks)
  ) {
    throw new Error("Turbo dry run did not include its package selection");
  }

  const packageNames = parsed.tasks.map((taskEntry: unknown) => {
    if (
      typeof taskEntry !== "object" ||
      taskEntry === null ||
      !("package" in taskEntry) ||
      typeof taskEntry.package !== "string" ||
      taskEntry.package.length === 0
    ) {
      throw new Error("Turbo dry run returned a task without a package name");
    }
    return taskEntry.package;
  });

  return [...new Set(packageNames)].sort();
}

// Without a finished install, pnpm installs before Turbo runs; in a sandbox it puts the error on stdout.
// Only .modules.yaml proves an install finished (a failed one still leaves node_modules/.pnpm).
// pnpm's stdout can hold registry URLs with credentials, so only its error code leaves this function.
function dryRunFailure(
  dryRun: Readonly<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>,
  workingDirectory: string,
): string {
  const pnpmCode = /ERR_PNPM_[A-Z0-9_]+/u.exec(`${dryRun.stdout}\n${dryRun.stderr}`)?.[0];
  const exit = dryRun.status === null
    ? `Turbo dry run was stopped by ${String(dryRun.signal)}`
    : `Turbo dry run exited ${String(dryRun.status)}`;
  if (!existsSync(join(workingDirectory, "node_modules", ".modules.yaml"))) {
    const fix = pnpmCode === "ERR_PNPM_OUTDATED_LOCKFILE"
      ? "update pnpm-lock.yaml to match package.json (run `pnpm install`), commit it, then push again"
      : "run `pnpm install --frozen-lockfile` here with network access, then push again";
    return `${pnpmCode ?? exit}: this worktree has no finished pnpm install and pnpm could not make one; ${fix}`;
  }
  return pnpmCode ?? (dryRun.stderr.trim() || exit);
}

function runTurboDryRun(
  base: PrePushAffectedBase,
  baseEnvironment: NodeJS.ProcessEnv,
  runtime: TurboDryRunRuntime,
): Readonly<{ packageNames: readonly string[] }> | Readonly<{ error: string }> {
  const workingDirectory = runtime.workingDirectory ?? process.cwd();
  const invocation = turboInvocationForBase(base, baseEnvironment, true);
  // Windows package-manager shims need the same launch handling as the gate workload.
  const launch = resolveCommandLaunch("pnpm", ["turbo", ...invocation.arguments], runtime.platform ?? process.platform, invocation.environment);
  const dryRun = (runtime.spawnSync ?? spawnSync)(launch.command, launch.args, {
    cwd: workingDirectory,
    encoding: "utf8",
    env: invocation.environment,
    shell: launch.shell,
    maxBuffer: 10 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  if (dryRun.error !== undefined) {
    return { error: dryRun.error.message };
  }
  if (dryRun.status !== 0) return { error: dryRunFailure(dryRun, workingDirectory) };

  try {
    return { packageNames: packageNamesFromTurboDryRun(dryRun.stdout) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function preparePrePushTurboPlan(
  initialBase: PrePushAffectedBase,
  baseEnvironment: NodeJS.ProcessEnv,
  runtime: TurboDryRunRuntime = {},
): PrePushTurboPlan {
  let base = initialBase;
  let fallbackReason: string | undefined;
  let dryRun = runTurboDryRun(base, baseEnvironment, runtime);

  if ("error" in dryRun && base.kind === "affected") {
    fallbackReason = dryRun.error;
    base = fullRun(
      `Turbo's affected selection failed: ${dryRun.error}`,
      base.comparandRef,
      base.comparandSha,
    );
    dryRun = runTurboDryRun(base, baseEnvironment, runtime);
  }
  if ("error" in dryRun) {
    return { kind: "error", reason: dryRun.error };
  }

  const workload = turboInvocationForBase(base, baseEnvironment);
  return {
    kind: "ready",
    base,
    packageNames: dryRun.packageNames,
    arguments: workload.arguments,
    environment: workload.environment,
    fallbackReason,
  };
}
