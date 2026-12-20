import {
  requestProvider,
  type ChatMessage,
  type ProviderChoice,
} from "./provider.ts";
import {
  describeRepeatedCalls,
  ProgressGuard,
  type NoProgressReport,
  type ObservedCall,
} from "./progress-guard.ts";
import type { CriticProviderRoute } from "./provider-route.ts";
import type { ReasoningField } from "./options.ts";
import type { RateLimitRetry } from "./rate-limit-retry.ts";
import { providerFinishDisposition } from "./finish-reason.ts";
import { FINAL_ROUND_INSTRUCTION } from "./prompts.ts";
import { asString, errorMessage } from "./tool-text.ts";
import { HarnessExit, type TerminalResult, type UsageOutcome } from "./terminal.ts";
import type { ToolSchema } from "./tool-schema.ts";
import type { CriticToolRuntime } from "./tool-runtime.ts";
import type { UsageRecorder } from "./usage.ts";

export interface ReviewLoopInput {
  baseUrl: string;
  /** Once a round starts this many ms after the loop began, it becomes the forced final round. */
  deadlineMs?: number | undefined;
  debug: boolean;
  debugLog: (message: string) => void;
  fetchProvider: (url: string, init: RequestInit) => Promise<Response>;
  /** Replaces the review wording of the last-round instruction; prompt mode asks for an answer. */
  finalRoundInstruction?: string | undefined;
  maxCompletionTokens: number;
  maxIters: number;
  messages: ChatMessage[];
  model: string;
  now?: (() => number) | undefined;
  promptCacheKey?: string | undefined;
  provider: string;
  rateLimitRetry?: RateLimitRetry | undefined;
  /** When set, a clean final turn from any other served model ends the run as `model-mismatch`. */
  requiredServedModel?: string | undefined;
  reasoningBudgetTokens?: number | undefined;
  reasoningEffort: string;
  reasoningField: ReasoningField;
  stream: boolean;
  temperature: number | null;
  toolActivity?: (() => void) | undefined;
  toolRuntime: CriticToolRuntime;
  tools: ToolSchema[];
  topP?: number | undefined;
  usageRecorder: UsageRecorder;
  route: CriticProviderRoute;
}

interface ToolExecutionResult {
  /** What each call asked for and got, for the progress guard. The whole turn is always executed before
   *  anything is judged: stopping mid-turn makes the round's fate depend on the order the model happened
   *  to list its calls in. */
  observed: ObservedCall[];
  terminal?: TerminalResult;
  toolMessages: ChatMessage[];
}

function reviewFailureReason(
  finishReason: string | undefined,
  review: string,
  maxCompletionTokens: number,
  verifiedStop: boolean,
): string | null {
  const finishDisposition = providerFinishDisposition(finishReason, verifiedStop);
  if (finishDisposition === "truncated") {
    return review
      ? `the completion was TRUNCATED mid-review \u2014 it ran out of the ${maxCompletionTokens}-token budget. A cut-off review is NOT a clean bill of health; raise --max-completion-tokens.`
      : `the completion was TRUNCATED while reasoning \u2014 the thinking consumed the whole ${maxCompletionTokens}-token budget, leaving no review. Raise --max-completion-tokens.`;
  }
  if (finishDisposition === "incomplete") {
    return `the provider stopped with '${finishReason ?? "unknown"}', not a recognized clean final turn. Its content is not a completed review.`;
  }
  if (!review) {
    return "the model returned an empty final turn: no content, and no tools requested.";
  }
  return null;
}

async function executeToolCalls(
  input: Pick<
    ReviewLoopInput,
    "debug" | "debugLog" | "provider" | "tools" | "toolRuntime" | "toolActivity"
  >,
  toolCalls: NonNullable<ChatMessage["tool_calls"]>,
  finalRound: boolean,
): Promise<ToolExecutionResult> {
  const toolMessages: ChatMessage[] = [];
  const observed: ObservedCall[] = [];
  for (const toolCall of toolCalls) {
    // The name alone proves contamination, so consult the runtime gate before parsing possibly bad JSON.
    if (input.toolRuntime.isEvalContamination(toolCall.function.name)) {
      if (input.debug) {
        input.debugLog(
          `[critic-dbg] ${input.provider} tool: ${toolCall.function.name} (VOID \u2014 eval contamination)`,
        );
      }
      return {
        terminal: {
          channel: "stdout",
          exitCode: HarnessExit.EvalVoid,
          kind: "eval-void",
          message: `[${input.provider}] EVAL VOID \u2014 the seat called ${toolCall.function.name} in evaluation mode. A replay/ablation round that touches the AIDB knowledge base is reading its own answer key (the scorecard records which bugs were real and who found them). This round is a harness failure, not a data point. (CAI-420)`,
        },
        observed,
        toolMessages,
      };
    }
    let result: string;
    try {
      const argumentsValue = JSON.parse(
        toolCall.function.arguments || "{}",
      ) as Record<string, unknown>;
      if (input.debug) {
        input.debugLog(
          `[critic-dbg] ${input.provider} tool: ${toolCall.function.name}(${JSON.stringify(argumentsValue).slice(0, 120)})`,
        );
      }
      const offered = !finalRound && input.tools.some(({ function: tool }) => tool.name === toolCall.function.name);
      result = offered
        ? await input.toolRuntime.run(toolCall.function.name, argumentsValue)
        : "ERROR: tool is unavailable in this round";
    } catch (error: unknown) {
      result = `ERROR: ${toolCall.function.name} failed: ${errorMessage(error)}. Re-issue with valid JSON arguments or a different tool.`;
    }
    input.toolActivity?.();
    toolMessages.push({
      role: "tool",
      tool_call_id: toolCall.id,
      name: toolCall.function.name,
      content: result,
    });
    // Failed calls are recorded too: a seat re-issuing the same malformed arguments gets the same error
    // string back forever, which is thrashing that happens to be the seat's own fault.
    observed.push({
      name: toolCall.function.name,
      arguments: toolCall.function.arguments,
      result,
    });
  }
  return { observed, toolMessages };
}

function finish(
  usageRecorder: UsageRecorder,
  result: TerminalResult,
  usageOutcome: UsageOutcome,
): TerminalResult {
  usageRecorder.finalize(usageOutcome);
  return { ...result, usageOutcome };
}

function finishAssistantTurn(
  input: ReviewLoopInput,
  choice: ProviderChoice,
  message: ChatMessage,
): TerminalResult {
  const review = message.content?.trim() ?? "";
  const unusable = reviewFailureReason(
    choice.finish_reason,
    review,
    input.maxCompletionTokens,
    input.route.verifiedStop,
  );
  const servedModel = input.usageRecorder.servedModel;
  if (!unusable && input.requiredServedModel !== undefined && servedModel !== input.requiredServedModel) {
    return finish(input.usageRecorder, {
      channel: "stdout",
      exitCode: HarnessExit.EndedEarly,
      kind: "model-mismatch",
      message: `[${input.provider}] NO USABLE ANSWER: served model ${servedModel} does not match requested ${input.requiredServedModel}.`,
    }, "failed");
  }
  if (!unusable) {
    return finish(input.usageRecorder, {
      channel: "stdout",
      exitCode: HarnessExit.Clean,
      kind: "complete",
      message: review,
    }, "complete");
  }

  const thinking = asString(
    (message as {
      reasoning?: unknown;
      reasoning_content?: unknown;
    }).reasoning ??
      (message as { reasoning_content?: unknown }).reasoning_content,
  ).trim();
  const truncated = choice.finish_reason === "length";
  return finish(input.usageRecorder, {
    channel: "stdout",
    exitCode: HarnessExit.EndedEarly,
    kind: truncated ? "truncated" : "no-usable-review",
    message:
      `[${input.provider}] NO USABLE REVIEW \u2014 ${unusable} ` +
      `(finish_reason: ${choice.finish_reason ?? "unknown"}, completion tokens: ${input.usageRecorder.outputTokens}, content: ${review.length} chars)` +
      (review
        ? `\nPartial review (DISCARDED, incomplete): …${review.slice(-400)}`
        : "") +
      (thinking
        ? `\nLast reasoning: …${thinking.slice(-300)}`
        : ""),
  }, truncated ? "truncated" : "failed");
}

function noProgressTerminal(
  input: Pick<ReviewLoopInput, "maxIters" | "provider">,
  round: number,
  report: NoProgressReport,
): TerminalResult {
  return {
    channel: "stdout",
    exitCode: HarnessExit.EndedEarly,
    kind: "no-progress",
    message:
      `[${input.provider}] NO PROGRESS. The seat spun on ${describeRepeatedCalls(report)}: ` +
      `${report.turnsWithoutNewInformation} consecutive turns returned nothing it did not already have. ` +
      `Ended at round ${round} of ${input.maxIters} instead of billing the remaining budget for the same answer. ` +
      "This is NOT the iteration cap: more rounds buy more of the same call, so raise nothing; " +
      "look at why the seat could not move on from that call. (CAI-430)",
  };
}

export async function runReviewLoop(
  input: ReviewLoopInput,
): Promise<TerminalResult> {
  const messages = [...input.messages];
  const progressGuard = new ProgressGuard();
  const now = input.now ?? Date.now;
  const loopStartedAtMs = now();
  let deadlineForced = false;
  for (let iteration = 0; iteration < input.maxIters; iteration++) {
    const atRoundLimit = iteration === input.maxIters - 1;
    deadlineForced = !atRoundLimit && input.deadlineMs !== undefined && now() - loopStartedAtMs >= input.deadlineMs;
    const finalRound = deadlineForced || atRoundLimit;
    if (finalRound) {
      if (deadlineForced) input.usageRecorder.markDeadlineReached();
      messages.push({ role: "user", content: input.finalRoundInstruction ?? FINAL_ROUND_INSTRUCTION });
    }
    const callStartedAtMs = now();
    const providerResult = await requestProvider({
      baseUrl: input.baseUrl,
      route: input.route,
      finalRound,
      maxCompletionTokens: input.maxCompletionTokens,
      messages,
      model: input.model,
      promptCacheKey: input.promptCacheKey,
      provider: input.provider,
      reasoningBudgetTokens: input.reasoningBudgetTokens,
      reasoningEffort: input.reasoningEffort,
      reasoningField: input.reasoningField,
      stream: input.stream,
      temperature: input.temperature,
      tools: input.tools,
      topP: input.topP,
    }, (url, init) => input.fetchProvider(url, init), input.rateLimitRetry);
    if (!providerResult.ok) {
      return finish(
        input.usageRecorder,
        providerResult.terminal,
        providerResult.terminal.kind === "config-error"
          ? "config-error"
          : "failed",
      );
    }

    const choice = providerResult.response.choices?.[0] ?? {};
    const callEndedAtMs = now();
    input.usageRecorder.add(providerResult.response.usage, {
      model: providerResult.response.model,
      provider: providerResult.response.provider,
    }, choice.finish_reason, {
      durationMs: callEndedAtMs - callStartedAtMs,
      elapsedMs: callEndedAtMs - loopStartedAtMs,
    });
    const message: ChatMessage = choice.message ?? { role: "assistant" };
    messages.push(message);
    const toolCalls = message.tool_calls ?? [];
    if (!toolCalls.length) {
      return finishAssistantTurn(input, choice, message);
    }

    input.toolActivity?.();
    const toolResult = await executeToolCalls(input, toolCalls, finalRound);
    if (toolResult.terminal) {
      return finish(
        input.usageRecorder,
        toolResult.terminal,
        "eval-void",
      );
    }
    const noProgress = progressGuard.observeTurn(toolResult.observed);
    if (noProgress) {
      return finish(
        input.usageRecorder,
        noProgressTerminal(input, iteration + 1, noProgress),
        "no-progress",
      );
    }
    messages.push(...toolResult.toolMessages);
    if (deadlineForced) break;
  }
  return finish(input.usageRecorder, iterationCapTerminal(input, deadlineForced), "iteration-cap");
}

function iterationCapTerminal(input: ReviewLoopInput, deadlineForced: boolean): TerminalResult {
  const budget = deadlineForced
    ? `passed its ${input.deadlineMs}ms deadline`
    : `exhausted the ${input.maxIters}-round tool budget`;
  return {
    channel: "stdout",
    exitCode: HarnessExit.EndedEarly,
    kind: "iteration-cap",
    message:
      `[${input.provider}] NO REVIEW: ${budget} and still would not answer, ` +
      "even with the final round's tool guard in force. The provider appears to be ignoring it. " +
      "Its exploration was paid for and discarded.",
  };
}
