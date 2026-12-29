import { gatewayConnectionBroke, gatewayConnectionReason } from "./core/rate-limit-retry.ts";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { defaultCriticDependencies, main } from "./agentic-critic.ts";
import type { CriticProviderUrls } from "./core/provider-route.ts";
import type { TerminalResult } from "./core/terminal.ts";
import { servedModelIdentity, type UsageRecord } from "./core/usage.ts";
import { reviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";
import { isGatewayRefusal, openSeatTransport, providerEndpoint, SeatGatewayRejected, SeatListenerUnconfirmed, SeatReceiptLost, SeatRequestNotSent, SeatRouteUnavailable, windowsCurlDirectory,
  type CredentialProviderRoute, type SeatProviderRoute } from "./seat-transport.ts";
import { resolveWindowsReviewGit } from "./review-launcher.ts";
import { discoverSeatTools, externalToolPath, seatToolDependencies, type ReviewSeatTools, type UnavailableSeatTool } from "./seat-tools.ts";
import { within } from "./seat-repo-tools.ts";
import { checkoutGit, checkoutGitEnvironment, resolveCheckout } from "./seat-checkout.ts";
import type { PatchExclusion } from "./seat-snapshot.ts";

const DEFAULT_SEAT_TIMEOUT_MS = 20 * 60 * 1000;
const SEAT_IDLE_MS = 5 * 60 * 1000;
type SeatWait = "provider" | "tool";

const FINAL_ROUND_BUDGET_SHARE = 0.6;

export interface ReviewSeatLaunch {
  readonly repo: string;
  readonly head: string;
  readonly baseRef: string;
  readonly targetBranch?: string;
  readonly input: { readonly focus: string } | { readonly prompt: string };
  /** Prompt mode over a plain directory, such as an approach view: no git checkout is pinned. */
  readonly directory?: true;
  readonly provider: string;
  readonly model: string;
  readonly route: SeatProviderRoute;
  readonly providerUrls: CriticProviderUrls & { readonly direct?: ReadonlyMap<string, URL> };
  readonly tools?: ReviewSeatTools;
  readonly maxCompletionTokens: number;
  readonly reasoningEffort: string;
  readonly reasoningBudgetTokens?: number;
  readonly reasoningField?: "reasoning_effort" | "reasoning";
  readonly promptCacheKey?: string;
  readonly temperature?: number | "omit";
  /** Diff reviews opt in. Prompt mode always requires its requested model. */
  readonly requireServedModel?: boolean;
  readonly topP?: number;
  readonly stream?: boolean;
  readonly timeoutMs?: number;
  readonly ownerCeilingMs?: number;
  readonly signal?: AbortSignal;
  readonly processGate?: SeatProcessGate;
  readonly preparationGate?: SeatProcessGate;
  /** Runs the seat's Git off the caller's event loop, without the calibration limits a preparation gate brings. */
  readonly gitGate?: SeatProcessGate;
  /** Called as soon as a request's process cannot be verified to have ended, before the seat has a result. */
  readonly unverifiedDrain?: (words: string) => void;
  readonly gitCommand?: string;
  readonly exclusion?: PatchExclusion;
  readonly withCommitMessages?: boolean;
}

interface SeatArtifacts {
  readonly exitCode: number | null;
  readonly usage: UsageRecord | null;
  readonly providerFinishReason: string | null;
  readonly unavailableTools?: readonly UnavailableSeatTool[];
  readonly unverifiedDrain?: true;
  /** A request's job lost its receipt, so the seat is not tried again. */
  readonly receiptLost?: true;
  readonly idleStalls?: readonly SeatWait[];
}

export type ReviewSeatResult = SeatArtifacts & {
  /** The review this seat finished before a later check discarded its result. */
  readonly discardedReview?: string;
} & (
  | { readonly status: "reviewed"; readonly review: string }
  | { readonly status: "unavailable" | "harness_error" | "config_error" | "no_output" | "truncated" | "eval_void";
      readonly reason: string; readonly timedOut?: boolean }
);

function retryUsage(first: UsageRecord | null, result: ReviewSeatResult): UsageRecord | null {
  const final = result.usage;
  if (first === null) return final;
  if (final === null) return { ...first, providerFinishReason: result.providerFinishReason };
  const rateLimitRetries = (first.rateLimitRetries ?? 0) + (final.rateLimitRetries ?? 0);
  const outputTokenAccountingError = final.outputTokenAccountingError ?? first.outputTokenAccountingError;
  return {
    ...final,
    apiCalls: first.apiCalls + final.apiCalls,
    inputTokens: first.inputTokens + final.inputTokens,
    cachedInputTokens: first.cachedInputTokens + final.cachedInputTokens,
    uncachedInputTokens: first.uncachedInputTokens + final.uncachedInputTokens,
    outputTokens: first.outputTokens + final.outputTokens,
    reasoningTokens: first.reasoningTokens === null || final.reasoningTokens === null
      ? null : first.reasoningTokens + final.reasoningTokens,
    gatewayCostUsd: first.gatewayCostUsd === null && final.gatewayCostUsd === null
      ? null : (first.gatewayCostUsd ?? 0) + (final.gatewayCostUsd ?? 0),
    ...(rateLimitRetries > 0 && {
      rateLimitRetries,
      rateLimitWaitMs: (first.rateLimitWaitMs ?? 0) + (final.rateLimitWaitMs ?? 0),
    }),
    ...(outputTokenAccountingError !== undefined && { outputTokenAccountingError }),
  };
}

export function watchSeatIdle(parent: AbortSignal) {
  const idle = new AbortController();
  const signal = AbortSignal.any([parent, idle.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => clearTimeout(timer);
  return {
    signal,
    dispose,
    activity(onIdle: () => void): void {
      if (signal.aborted) return;
      dispose();
      timer = setTimeout(() => {
        if (signal.aborted) return;
        onIdle();
        idle.abort();
      }, SEAT_IDLE_MS);
    },
  };
}

export async function retryIdleSeat(
  signal: AbortSignal,
  run: (signal: AbortSignal, activity: (waitingFor: SeatWait) => void, retry: boolean) => Promise<ReviewSeatResult>,
): Promise<ReviewSeatResult> {
  const stalls: SeatWait[] = [];
  let firstUsage: UsageRecord | null = null;
  for (;;) {
    const idle = watchSeatIdle(signal);
    let stalledAt: SeatWait | undefined;
    const result = await run(idle.signal, waitingFor => idle.activity(() => { stalledAt = waitingFor; }),
      stalls.length > 0).finally(idle.dispose);
    const usage = retryUsage(firstUsage, result);
    if (stalledAt === undefined) return stalls.length ? { ...result, usage, idleStalls: stalls } : result;
    stalls.push(stalledAt);
    if (stalls.length === 2 || signal.aborted || result.unverifiedDrain || result.receiptLost) {
      return { ...result, usage, status: "no_output", reason: `Seat stalled waiting for ${stalledAt === "tool" ? "tool output" : "a provider reply"}`, idleStalls: stalls };
    }
    firstUsage = usage;
  }
}

function seatArgs(input: ReviewSeatLaunch, repo: string, timeoutMs: number, promptFile?: string): string[] {
  const args = [
    "node", "agentic-critic",
    `--provider=${input.provider}`,
    `--base-url=${input.route.baseUrl}`,
    `--model=${input.model}`,
    `--target-branch=${input.targetBranch ?? "main"}`,
    `--base-ref=${input.baseRef}`,
    `--repo=${repo}`,
    `--max-completion-tokens=${input.maxCompletionTokens}`,
    `--reasoning-effort=${input.reasoningEffort}`,
    `--deadline-ms=${Math.max(1, Math.floor(timeoutMs * FINAL_ROUND_BUDGET_SHARE))}`,
  ];
  if (input.promptCacheKey) args.push(`--prompt-cache-key=${input.promptCacheKey}`);
  if (input.temperature !== undefined) args.push(`--temperature=${input.temperature}`);
  if (input.topP !== undefined) args.push(`--top-p=${input.topP}`);
  if (input.reasoningBudgetTokens !== undefined) args.push(`--reasoning-budget-tokens=${input.reasoningBudgetTokens}`);
  if (input.reasoningField !== undefined) args.push(`--reasoning-field=${input.reasoningField}`);
  if (input.stream === true) args.push("--stream");
  if (promptFile !== undefined) args.push(`--prompt-file=${promptFile}`);
  return args;
}

async function resolveRepository(input: ReviewSeatLaunch, deadlineAt: number,
  preparation: ReturnType<typeof reviewPreparation>, gitCommand?: string): Promise<string> {
  if (!input.directory) return resolveCheckout(input, deadlineAt, undefined, gitCommand, preparation);
  if (!("prompt" in input.input) || !isAbsolute(input.repo)) throw new Error("Expected an absolute directory and a prompt");
  return realpathSync.native(input.repo);
}

function readUsage(content: string): UsageRecord {
  return JSON.parse(content) as UsageRecord;
}

function artifacts(exitCode: number | null, usage: UsageRecord | null): SeatArtifacts {
  return { exitCode, usage, providerFinishReason: usage?.providerFinishReason ?? null };
}

const routeUnavailableReason = "Seat route unavailable";
const providerErrorReason = "Seat provider returned an error";
const notSentReason = "Seat request was not sent";
const gatewayAnswered = "Gateway answered HTTP ";

/** Whether a seat ended on a provider or gateway error; a rejected request (config_error) is not one. */
export function isSeatProviderError(status: string, reason: string): boolean {
  return reason === routeUnavailableReason || reason === providerErrorReason || reason === notSentReason ||
    (status === "unavailable" && (reason.startsWith(gatewayAnswered) || reason.startsWith(gatewayConnectionReason)));
}

function mapResult(input: ReviewSeatLaunch, result: TerminalResult, usage: UsageRecord | null): ReviewSeatResult {
  const captured = artifacts(result.exitCode, usage);
  const observedModel = servedModelIdentity(usage?.servedModel);
  if (input.requireServedModel && (observedModel || result.kind === "complete") && observedModel !== input.model) {
    return { ...captured, status: "config_error", reason: "Provider did not confirm the selected model" };
  }
  const reason = result.message.trim().split("\n", 1)[0] || "Seat ended without a diagnostic";
  switch (result.kind) {
    case "complete": return { ...captured, status: "reviewed", review: result.message.trim() };
    case "unavailable": return { ...captured, status: "unavailable", reason };
    case "provider-failure": return { ...captured, status: "unavailable", reason: routeUnavailableReason };
    case "diff-failure":
    case "config-error":
    case "model-mismatch":
    case "preflight-error": return { ...captured, status: "config_error", reason };
    case "no-usable-review":
    case "iteration-cap":
    case "no-progress": return { ...captured, status: "no_output", reason };
    case "truncated": return { ...captured, status: "truncated", reason };
    case "eval-void": return { ...captured, status: "eval_void", reason };
    case "api-error": return { ...captured, status: "harness_error", reason: providerErrorReason };
  }
}

// A later check may discard a finished review; the run record still counts it.
async function confirmReview(exitCode: number | null, mapped: ReviewSeatResult, usage: UsageRecord | null,
  signal: AbortSignal, confirmCheckout: () => Promise<unknown>, deadlineAt: number): Promise<ReviewSeatResult> {
  const discarded = mapped.status === "reviewed" ? { discardedReview: mapped.review } : {};
  const stopped = { ...artifacts(exitCode, usage), ...discarded, status: "no_output" as const, reason: "Seat stopped" };
  if (signal.aborted) {
    const timedOut = Date.now() >= deadlineAt || (signal.reason instanceof DOMException && signal.reason.name === "TimeoutError");
    return { ...stopped, timedOut };
  }
  try {
    await confirmCheckout();
  } catch (error: unknown) {
    if (Date.now() >= deadlineAt) return { ...stopped, timedOut: true };
    const reason = error instanceof Error ? error.message : "Review checkout could not be verified";
    return { ...artifacts(exitCode, usage), ...discarded, status: "config_error", reason };
  }
  return Date.now() >= deadlineAt ? { ...stopped, timedOut: true } : mapped;
}

function approvedEndpoint(input: ReviewSeatLaunch): URL {
  const route: CredentialProviderRoute = input.route;
  if (route.kind === "openrouter") throw new Error("Seat route does not match the configured provider");
  const endpoint = providerEndpoint(route);
  const approved = route.kind === "gateway"
    ? input.providerUrls.gateway : input.providerUrls.direct?.get(input.provider) ?? input.providerUrls.google;
  if (!approved || providerEndpoint({ ...route, baseUrl: approved.href }).href !== endpoint.href) {
    throw new Error("Seat route does not match the configured provider");
  }
  return endpoint;
}

/** Runs `review`; when it fails after a listener or gateway refusal, gives that refusal as the reason. */
async function reportingRouteRefusal(
  fetchProvider: ReturnType<typeof openSeatTransport>,
  gatewayModel: string | undefined,
  review: (fetchProvider: ReturnType<typeof openSeatTransport>) => Promise<ReviewSeatResult>,
): Promise<ReviewSeatResult> {
  let listener: string | undefined;
  let gateway: string | undefined;
  let notSent = false;
  let lost = false;
  const answered = (status: number, code: string | undefined) =>
    `${gatewayAnswered}${status} for model ${gatewayModel}${code === undefined ? "" : `: ${code}`}`;
  const result = await review(async (url, init) => {
    gateway = undefined;
    notSent = false;
    const response = await fetchProvider(url, init).catch((error: unknown) => {
      if (error instanceof SeatListenerUnconfirmed) listener = error.message;
      else if (error instanceof SeatRequestNotSent && !(gatewayConnectionBroke in error)) notSent = true;
      else if (error instanceof SeatReceiptLost) lost = true;
      if (error instanceof SeatGatewayRejected) gateway = answered(error.status, error.code);
      throw error;
    });
    if (gatewayModel !== undefined && !response.ok) {
      const body = await response.clone().text();
      gateway = answered(response.status, isGatewayRefusal(body) ? body : undefined);
    }
    return response;
  });
  if (lost) return { ...result, receiptLost: true };
  if (listener !== undefined && result.status === "unavailable") return { ...result, reason: listener };
  if (notSent && result.status === "unavailable") return { ...result, reason: notSentReason };
  return gateway !== undefined && (result.status === "unavailable" || result.status === "config_error")
    ? { ...result, reason: gateway } : result;
}

async function runHarness(
  input: ReviewSeatLaunch,
  repo: string,
  baseCommit: string | undefined,
  timeoutMs: number,
  deadlineAt: number,
  fetchProvider: ReturnType<typeof openSeatTransport>,
  signal: AbortSignal,
  toolDiscovery: ReturnType<typeof discoverSeatTools>,
  scratchRoot: string,
  toolActivity: () => void,
  providerActivity: () => void,
  gitCommand?: string,
): Promise<ReviewSeatResult> {
  let scratch: string | undefined;
  let closeSemantic: (() => Promise<void>) | undefined;
  let usage: UsageRecord | null = null;
  const preparation = reviewPreparation(input.preparationGate ?? input.gitGate, signal);
  try {
    scratch = mkdtempSync(join(scratchRoot, "cairn-review-seat-"));
    let promptFile: string | undefined;
    if ("prompt" in input.input) {
      promptFile = join(scratch, "prompt.txt");
      writeFileSync(promptFile, input.input.prompt, { flag: "wx", mode: 0o600 });
    }
    const { closeSemantic: settleSemantic, ...toolDependencies } = seatToolDependencies(toolDiscovery, scratch, signal, scratchRoot);
    closeSemantic = settleSemantic;
    const dependencies = defaultCriticDependencies({
      providerUrls: input.providerUrls,
      fetchProvider,
      ...toolDependencies,
    }, {
      headRef: input.head, gitDeadlineAt: deadlineAt, gitEnvironment: checkoutGitEnvironment(),
      ...(gitCommand && { gitCommand }),
      ...(preparation && { preparation }),
      ...(baseCommit === undefined ? {} : { baseCommit }),
      ...(input.exclusion && { exclusion: input.exclusion }),
      ...(input.withCommitMessages && { withCommitMessages: true }),
    });
    const result = await main({
      ...dependencies,
      toolActivity,
      providerRetryDeadlineAt: deadlineAt,
      providerRetrySignal: signal,
      providerRetryActivity: providerActivity,
      argv: seatArgs(input, repo, timeoutMs, promptFile),
      cwd: repo,
      env: { CRITIC_USAGE_FILE: "usage", CRITIC_PROGRESS_FILE: "progress" },
      rateLimitSleeper: { random: Math.random, sleep: (milliseconds) => delay(milliseconds, undefined, { signal }) },
      stdin: Readable.from(["focus" in input.input ? input.input.focus : ""]),
      stdout() {},
      stderr() {},
      setExitCode() {},
      writeUsageFile: (_path, content) => { usage = readUsage(content); },
    });
    return await confirmReview(result.exitCode, mapResult(input, result, usage), usage, signal,
      () => resolveRepository(input, deadlineAt, preparation, gitCommand), deadlineAt);
  } catch {
    const abortReason: unknown = signal.reason;
    const timedOut = Date.now() >= deadlineAt || (abortReason instanceof DOMException && abortReason.name === "TimeoutError");
    return signal.aborted || timedOut
      ? { ...artifacts(null, usage), status: "no_output", reason: "Seat stopped", timedOut }
      : { ...artifacts(null, usage), status: "harness_error", reason: "Seat harness failed" };
  } finally {
    try { await closeSemantic?.(); }
    catch { process.emitWarning("Could not remove the private semantic search index."); }
    try {
      if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      process.emitWarning("Could not remove the private review prompt");
    }
  }
}

function prepareWindowsApiSeat(input: ReviewSeatLaunch, deadline: number) {
  if (!input.processGate || !input.preparationGate) throw new SeatRouteUnavailable("Windows API review requires admission");
  const cwd = windowsCurlDirectory();
  const gitCommand = input.gitCommand ?? resolveWindowsReviewGit(input.repo);
  if (!gitCommand) throw new Error("Trusted Windows Git is unavailable");
  return { cwd, deadline, gitCommand };
}

export async function launchReviewSeat(input: ReviewSeatLaunch): Promise<ReviewSeatResult> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_SEAT_TIMEOUT_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const validTimeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647;
  const timeout = AbortSignal.timeout(validTimeout ? timeoutMs : 0);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  const preparation = reviewPreparation(input.preparationGate ?? input.gitGate, signal);
  let repo: string;
  let endpoint: URL;
  let baseCommit: string | undefined;
  let toolDiscovery: ReturnType<typeof discoverSeatTools>;
  let scratchRoot: string;
  let windowsTransport: ReturnType<typeof prepareWindowsApiSeat> | undefined;
  try {
    if (!validTimeout) throw new Error("Invalid seat timeout");
    if (input.preparationGate && input.tools) throw new Error("Calibration cannot supervise optional review tools");
    if (process.platform === "win32") windowsTransport = prepareWindowsApiSeat(input, deadlineAt);
    repo = await resolveRepository(input, deadlineAt, preparation, windowsTransport?.gitCommand);
    externalToolPath(repo, input.route.credentialHeaderFile, "Seat credential file");
    toolDiscovery = discoverSeatTools(repo, input.tools);
    scratchRoot = realpathSync.native(tmpdir());
    if (within(repo, scratchRoot)) throw new Error("Tool scratch directory overlaps the review checkout");
    if ("focus" in input.input) {
      baseCommit = await checkoutGit(repo, deadlineAt, ["rev-parse", "--verify", "--end-of-options", `${input.baseRef}^{commit}`],
        undefined, windowsTransport?.gitCommand, preparation);
    }
    endpoint = approvedEndpoint(input);
  } catch (error: unknown) {
    const timedOut = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && Date.now() >= deadlineAt;
    // A stop whose cause is this seat's own failure leaves that failure as the seat's answer.
    const stoppedByOthers = input.signal?.aborted === true && (input.signal.reason as Error | undefined)?.cause !== error;
    if (timedOut || stoppedByOthers) {
      return { ...artifacts(null, null), status: "no_output", reason: "Seat stopped", ...(timedOut && { timedOut }) };
    }
    const reason = error instanceof Error ? error.message : "Seat setup failed";
    return { ...artifacts(null, null), status: "config_error", reason };
  }

  if (signal.aborted) return { ...artifacts(null, null), status: "no_output", reason: "Seat stopped" };
  return retryIdleSeat(signal, async (attemptSignal, activity, retry) => {
    let fetchProvider: ReturnType<typeof openSeatTransport>;
    let drainVerified = true;
    try {
      fetchProvider = openSeatTransport(input.route, endpoint, attemptSignal, input.processGate,
        words => { drainVerified = false; input.unverifiedDrain?.(words); }, input.preparationGate !== undefined, () => activity("provider"), windowsTransport,
        { ownerCeilingMs: input.ownerCeilingMs, deadline: deadlineAt });
    } catch (error: unknown) {
      const reason = error instanceof SeatRouteUnavailable ? error.message : "Seat credential is inaccessible";
      return { ...artifacts(null, null), status: "unavailable", reason };
    }
    const budget = retry ? deadlineAt - Date.now() : timeoutMs;
    const result = await reportingRouteRefusal(fetchProvider, input.route.kind === "gateway" ? input.model : undefined,
      guarded => runHarness(input, repo, baseCommit, budget, deadlineAt,
        guarded, attemptSignal, toolDiscovery, scratchRoot, () => {
          attemptSignal.throwIfAborted();
          activity("tool");
        }, () => activity("provider"), windowsTransport?.gitCommand));
    const { unavailableTools } = toolDiscovery;
    return { ...result, ...(unavailableTools.length ? { unavailableTools } : {}),
      ...(drainVerified ? {} : { unverifiedDrain: true }) };
  });
}
