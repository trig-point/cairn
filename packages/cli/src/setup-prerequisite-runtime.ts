import { runToolPowerShell } from "./setup-tool-platform.ts";
import { createDockerBackendSelector, runResolvedAgentCli, windowsPathRefreshSource } from "@cairn/host-service";
import { ConfigResolutionError, loadConfig, resolveFleetStatePath } from "@cairn/contract/config";
import { claudeVersionRefusalLine } from "@cairn/contract/fleet";
import { GITHUB_CLI_NOT_FOUND, requireWindowsGitLongPaths, resolvePosixGitHubCli } from "@cairn/connector";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createSetupCliResolver, createSetupCommandRunner } from "./setup-command-runner.ts";
import { missingPrerequisites, requirePrerequisites } from "./setup-prerequisites.ts";
import { hasClaudeRegistration } from "./setup-selection.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import { checkOlderCorpusInstall, requireLegacySelection, type LegacySetup } from "./corpus-older-install.ts";
import { preflightLegacyCorpus } from "./corpus-preflight.ts";
import { admissionClock } from "./admission-probe.ts";
import { outsideCommandLogReason, withOutsideCommandStepFallback } from "./outside-command.ts";
import { bindInstallProgress, installStep, installWait, type InstallProgress } from "./install-progress.ts";
import type { SetupToolContext } from "./setup-tool-spec.ts";
import { installHome } from "./install-receipt-writes.ts";
import { publicSetupFailureReason, SetupStepFailed } from "./setup-types.ts";

export async function checkSetupPrerequisites(answers: SetupAnswers, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv, signal: AbortSignal, progress = bindInstallProgress(), legacySetup?: LegacySetup, retiring = false): Promise<void> {
  const proof = legacySetup ?? { expected: await checkOlderCorpusInstall(environment) };
  requireLegacySelection(proof.expected, answers);
  await preflightLegacyCorpus({ platform, environment }, proof);
  const checked = await installWait({ progress, signal }, "checking prerequisites", admissionClock,
    endLine => checkPrerequisites(answers, platform, environment, signal, line => { endLine(); installStep({ progress }, line); }, retiring));
  if (platform === "darwin" || platform === "linux") {
    await checkSetupGitHubCli(checked.context, progress, checked.resolveLogin);
  }
  if (platform === "win32" && answers.agents.length > 0) {
    const context = checked.context;
    const run = createSetupCommandRunner(context);
    const home = installHome(context.environment, platform);
    await installWait({ progress, signal, heartbeat: true }, "checking Git long paths", admissionClock, () =>
      requireWindowsGitLongPaths(async args => {
        const result = await run("git", ["-C", home, ...args]).catch((cause: unknown) => {
          throw new SetupStepFailed("Could not check Git config.", { cause });
        });
        signal.throwIfAborted();
        if (result.exitCode === 0) return result.stdout;
        if (result.exitCode === 1) return undefined;
        throw new Error("Could not check Git config.");
      })).catch((error: unknown) => {
      signal.throwIfAborted();
      throw new SetupStepFailed(error instanceof Error ? error.message : "Could not check Git config.", { cause: error });
    });
    installStep({ progress }, "Git long paths set");
  }
}

async function checkSetupGitHubCli(context: SetupToolContext, progress: InstallProgress,
  resolveLogin: ReturnType<typeof createSetupCliResolver>): Promise<void> {
  const { environment, signal } = context;
  try {
    const config = await loadConfig({ environment }).catch((error: unknown) => {
      if (error instanceof ConfigResolutionError && error.failure === "missing") return undefined;
      throw error;
    });
    const stateRoot = config?.connector?.paths.stateRoot ?? join(dirname(resolveFleetStatePath(undefined, environment)), "connector");
    const { executable, lookupFailed } = await resolvePosixGitHubCli(join(stateRoot, "lane-bin"), environment, loginEnvironment =>
      installWait({ progress, signal, heartbeat: true }, "checking GitHub CLI", admissionClock, () => resolveLogin("gh", loginEnvironment)));
    signal.throwIfAborted();
    if (executable === undefined) {
      installStep({ progress }, lookupFailed === true ? outsideCommandLogReason("Could not check GitHub CLI") : GITHUB_CLI_NOT_FOUND);
    }
  } catch (error) {
    signal.throwIfAborted();
    installStep({ progress }, publicSetupFailureReason(error, "Could not check GitHub CLI"));
  }
}

async function checkPrerequisites(answers: SetupAnswers, platform: NodeJS.Platform, environment: NodeJS.ProcessEnv, signal: AbortSignal, warn: (line: string) => void, retiring: boolean) {
  const selection = { agents: answers.agents, gateway: !retiring && answers.nodeId === answers.destination.modelGatewayMachine };
  const alreadyChecked = environment.CAIRN_CHECKED_PREREQUISITES === JSON.stringify(selection);
  if (platform === "win32" && !alreadyChecked) {
    const refreshed = await runToolPowerShell({ platform, architecture: process.arch, environment, signal }, `${windowsPathRefreshSource()} [Console]::Write($env:Path)`);
    if (refreshed.trim().length === 0) throw new Error("Cannot read Windows PATH.");
    environment = { ...environment, PATH: refreshed.trim() };
  }
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  const context = { platform, environment, signal, architecture: process.arch };
  const resolveLogin = createSetupCliResolver(context);
  const run = async (command: string, args: readonly string[], runEnvironment = environment) => {
    const result = await createSetupCommandRunner({ ...context, environment: runEnvironment })(command, args);
    return { code: result.exitCode, output: `${result.stdout}${result.stderr}`, missing: result.exitCode === 127 };
  };
  if (!alreadyChecked) requirePrerequisites(await missingPrerequisites({ platform, selection, selectDockerBackend: createDockerBackendSelector,
    claudeRefusal: claudeVersionRefusalLine,
    updating: await hasClaudeRegistration(answers.role, platform, environment) ? { warn } : undefined,
    resolveAgentCli: resolveLogin,
    run,
    note: warn,
    runAgent: (lookup, args, timeout) => withOutsideCommandStepFallback(timeout,
      () => runResolvedAgentCli(lookup, args, platform, run)),
    visualCppPresent: () => root !== undefined && isAbsolute(root) && existsSync(join(root, "System32", "vcruntime140.dll")),
  }));
  return { context, resolveLogin };
}
