import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import { parseCriticOptions, type CriticOptions } from "./options.ts";
import type { ChatMessage } from "./provider.ts";
import { resolveProviderRoute, type CriticProviderUrls } from "./provider-route.ts";
import {
  buildPromptModeSystem,
  buildPrompts,
  PROMPT_MODE_FINAL_ROUND_INSTRUCTION,
  readFocus,
} from "./prompts.ts";
import { ProviderRetryLedger, realSleeper, type Sleeper } from "./rate-limit-retry.ts";
import { errorMessage } from "./tool-text.ts";
import { runReviewLoop } from "./review-loop.ts";
import { HarnessExit, type TerminalResult } from "./terminal.ts";
import type { ToolSchema } from "./tool-schema.ts";
import type { CriticToolRuntime } from "./tool-runtime.ts";
import { UsageRecorder } from "./usage.ts";

interface CriticDiff {
  changed: string;
  diff: string;
  /** The change's commit messages, labelled as material. */
  messages?: readonly string[];
}

export class DiffUnavailableError extends Error {
  readonly outputKind: string;
  readonly observedBytes: number;
  readonly maxBufferBytes: number;

  constructor(outputKind: string, observedBytes: number, maxBufferBytes: number) {
    super(`git diff ${outputKind} exceeded ${observedBytes} bytes (maxBuffer ${maxBufferBytes} bytes)`);
    this.name = "DiffUnavailableError";
    this.outputKind = outputKind;
    this.observedBytes = observedBytes;
    this.maxBufferBytes = maxBufferBytes;
  }
}

export interface CriticCoreDependencies {
  argv: readonly string[];
  buildToolRuntime(repoRoot: string, evalMode: boolean): CriticToolRuntime;
  buildTools(repoRoot: string, evalMode: boolean): ToolSchema[];
  cwd: string;
  debugLog: (message: string) => void;
  env: Partial<Pick<NodeJS.ProcessEnv, "CRITIC_DEBUG" | "CRITIC_EVAL" | "CRITIC_PROGRESS_FILE" | "CRITIC_USAGE_FILE">>;
  fetchProvider: (url: string, init: RequestInit) => Promise<Response>;
  providerUrls: CriticProviderUrls;
  /** Test seam for the retry wait; production uses real timers. */
  rateLimitSleeper?: Sleeper;
  providerRetryDeadlineAt?: number;
  providerRetrySignal?: AbortSignal;
  providerRetryActivity?: () => void;
  /** `baseRef` is the fully resolved ref (`origin/main`, `personal/main`), including its remote.
   * The implementation diffs against that ref verbatim. */
  readDiff(repoRoot: string, baseRef: string): CriticDiff | Promise<CriticDiff>;
  stdin: Readable & { isTTY?: boolean };
  toolActivity?: (() => void) | undefined;
  writeUsageFile(path: string, content: string): void;
}

export async function runCritic(
  dependencies: CriticCoreDependencies,
): Promise<TerminalResult> {
  const optionsResult = parseCriticOptions(
    dependencies.argv,
    dependencies.env,
    dependencies.cwd,
  );
  if (!optionsResult.ok) {
    return {
      channel: "stderr",
      exitCode: HarnessExit.ConfigError,
      kind: "preflight-error",
      message: optionsResult.message,
    };
  }
  const options = optionsResult.options;
  if (options.promptFile !== undefined) return runPromptMode(dependencies, options, options.promptFile);
  const repoRoot = realpathSync(options.repoPath);
  const focus = await readFocus(dependencies.stdin);
  let criticDiff: CriticDiff;
  try {
    criticDiff = await dependencies.readDiff(repoRoot, options.baseRef);
  } catch (error: unknown) {
    if (error instanceof DiffUnavailableError) {
      return {
        channel: "stdout",
        exitCode: HarnessExit.EndedEarly,
        kind: "unavailable",
        message: `[${options.provider}] UNAVAILABLE: ${error.message}`,
      };
    }
    return {
      channel: "stdout",
      exitCode: HarnessExit.EndedEarly,
      kind: "diff-failure",
      // Name the ref actually attempted. This is the message someone reads WHILE debugging a base
      // problem, so hardcoding `origin/` here would misdirect exactly when it costs most (CAI-528).
      message: `[${options.provider}] could not compute diff vs ${options.baseRef}: ${errorMessage(error)}`,
    };
  }

  const tools = dependencies.buildTools(repoRoot, options.evalMode);
  const prompts = buildPrompts({
    ...criticDiff,
    baseRef: options.baseRef,
    focus,
    tools,
  });
  return runToolLoop(dependencies, options, repoRoot, tools, [
    { role: "system", content: prompts.system },
    { role: "user", content: prompts.user },
  ]);
}

function promptModeConfigError(provider: string, reason: string): TerminalResult {
  return {
    channel: "stderr",
    exitCode: HarnessExit.ConfigError,
    kind: "preflight-error",
    message: `[${provider}] prompt mode: ${reason}`,
  };
}

/** Prompt mode (CAI-3893): the same tool loop and checks as a review, over a prompt instead of a diff. */
async function runPromptMode(
  dependencies: CriticCoreDependencies,
  options: CriticOptions,
  promptFile: string,
): Promise<TerminalResult> {
  let repoRoot: string;
  try {
    repoRoot = realpathSync(options.repoPath);
    if (!statSync(repoRoot).isDirectory()) throw new Error("not a directory");
    // An unlistable root would still run a paid model that answers "I cannot read it" with exit 0.
    accessSync(repoRoot, constants.R_OK | constants.X_OK);
  } catch (error: unknown) {
    return promptModeConfigError(options.provider, `--repo=${options.repoPath} is not a readable directory: ${errorMessage(error)}`);
  }
  let prompt: string;
  try {
    prompt = readFileSync(promptFile, "utf8").trim();
  } catch (error: unknown) {
    return promptModeConfigError(options.provider, `cannot read --prompt-file=${promptFile}: ${errorMessage(error)}`);
  }
  if (prompt === "") return promptModeConfigError(options.provider, `--prompt-file=${promptFile} is empty`);
  const tools = dependencies.buildTools(repoRoot, options.evalMode);
  return runToolLoop(dependencies, options, repoRoot, tools, [
    { role: "system", content: buildPromptModeSystem(tools) },
    { role: "user", content: prompt },
  ], {
    finalRoundInstruction: PROMPT_MODE_FINAL_ROUND_INSTRUCTION,
    requiredServedModel: options.model,
  });
}

async function runToolLoop(
  dependencies: CriticCoreDependencies,
  options: CriticOptions,
  repoRoot: string,
  tools: ToolSchema[],
  messages: ChatMessage[],
  promptMode: { finalRoundInstruction: string; requiredServedModel: string } | undefined = undefined,
): Promise<TerminalResult> {
  const toolRuntime = dependencies.buildToolRuntime(repoRoot, options.evalMode);
  const route = resolveProviderRoute(
    options.baseUrl, options.reasoningEffort, dependencies.providerUrls,
  );
  const rateLimitLedger = new ProviderRetryLedger();
  const usageRecorder = new UsageRecorder({
    route,
    evalMode: options.evalMode,
    model: options.model,
    progressFile: dependencies.env.CRITIC_PROGRESS_FILE,
    provider: options.provider,
    rateLimitLedger,
    reasoningBudgetTokens: options.reasoningBudgetTokens,
    reasoningEffort: options.reasoningEffort,
    usageFile: dependencies.env.CRITIC_USAGE_FILE,
    writeFile: (path, content) =>
      dependencies.writeUsageFile(path, content),
  });

  try {
    return await runReviewLoop({
      baseUrl: options.baseUrl,
      deadlineMs: options.deadlineMs,
      debug: Boolean(dependencies.env.CRITIC_DEBUG),
      debugLog: dependencies.debugLog,
      fetchProvider: dependencies.fetchProvider,
      finalRoundInstruction: promptMode?.finalRoundInstruction,
      maxCompletionTokens: options.maxCompletionTokens,
      maxIters: options.maxIters,
      messages,
      model: options.model,
      promptCacheKey: options.promptCacheKey,
      provider: options.provider,
      requiredServedModel: promptMode?.requiredServedModel,
      rateLimitRetry: {
        deadlineAt: dependencies.providerRetryDeadlineAt,
        signal: dependencies.providerRetrySignal,
        activity: dependencies.providerRetryActivity,
        ledger: rateLimitLedger,
        now: () => Date.now(),
        sleeper: dependencies.rateLimitSleeper ?? realSleeper,
      },
      reasoningBudgetTokens: options.reasoningBudgetTokens,
      reasoningEffort: options.reasoningEffort,
      reasoningField: options.reasoningField,
      stream: options.stream,
      temperature: options.temperature,
      toolActivity: dependencies.toolActivity,
      toolRuntime,
      tools,
      topP: options.topP,
      usageRecorder,
      route,
    });
  } catch (error: unknown) {
    usageRecorder.finalize("error");
    throw error;
  } finally {
    toolRuntime.close();
  }
}
