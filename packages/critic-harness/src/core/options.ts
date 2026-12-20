import { resolve } from "node:path";

const DEFAULT_MAX_ITERS = 25;
const DEFAULT_MAX_COMPLETION_TOKENS = 16000;

export interface CriticOptions {
  /** The FULLY RESOLVED ref the diff is computed against, e.g. `origin/main` or `personal/main`.
   * Every consumer (the diff, prompt and failure message) reads this value.
   * See {@link parseCriticOptions} for why the derivation has exactly
   * one home (CAI-528). */
  baseRef: string;
  baseUrl: string;
  /** `--deadline-ms`: once a round starts this long after the loop began, it is the forced final round. */
  deadlineMs?: number;
  evalMode: boolean;
  maxCompletionTokens: number;
  maxIters: number;
  model: string;
  /** `--prompt-cache-key`, forwarded as `prompt_cache_key`. Undefined when the flag is absent. */
  promptCacheKey: string | undefined;
  /** `--prompt-file`: answer this prompt with repository tools and compute no diff (CAI-3893). */
  promptFile?: string;
  provider: string;
  /** `--reasoning-budget-tokens`: a hard per-call cap on reasoning, sent as `thinking.budget_tokens`. Undefined when absent. */
  reasoningBudgetTokens?: number;
  reasoningEffort: string;
  /** `--reasoning-field`: the request field that carries the effort. See {@link REASONING_FIELDS}. */
  reasoningField: ReasoningField;
  repoPath: string;
  /** `--stream`: request an SSE response. Bare flag only; see {@link parseStreamFlag}. */
  stream: boolean;
  targetBranch: string;
  /** `--temperature`; null for `--temperature=omit`, which sends no temperature field. */
  temperature: number | null;
  /** `--top-p`, forwarded as `top_p`. Undefined when the flag is absent, so the provider default applies. */
  topP?: number;
}

export type CriticOptionsResult =
  | { ok: true; options: CriticOptions }
  | { ok: false; message: string; provider: string };

/** The gateway's Fireworks route answers HTTP 400 to `thinking.budget_tokens` below this (measured 2026-09-30). */
const MIN_REASONING_BUDGET_TOKENS = 1024;

/** `default` deliberately means that no reasoning field is sent. */
const REASONING_EFFORTS = new Set([
  "default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/** `reasoning_effort` is the flat chat field; `reasoning` sends `{effort}`. The gateway validates and then
 * drops `reasoning_effort` for grok-4.7 on Bedrock, which only honours `reasoning` (measured 2026-10-20). */
const REASONING_FIELDS =["reasoning_effort", "reasoning"] as const;
export type ReasoningField = (typeof REASONING_FIELDS)[number];

function argumentValue(
  argv: readonly string[],
  name: string,
  fallback?: string,
): string | undefined {
  const hit = argv.find((argument) => argument.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const parseEvalMode = (
  argv: readonly string[],
  env: Record<string, string | undefined>,
): boolean => {
  const envValue = env.CRITIC_EVAL;
  if (envValue !== undefined && envValue !== "1" && envValue !== "0") {
    throw new Error(
      `CRITIC_EVAL=${envValue} is not recognized \u2014 use CRITIC_EVAL=1 to enable eval mode (unset or 0 to disable)`,
    );
  }
  let flagOn = false;
  for (const flag of argv.filter((token) => token === "--eval" || token.startsWith("--eval="))) {
    if (flag === "--eval") {
      flagOn = true;
      continue;
    }
    const value = flag.slice("--eval=".length);
    if (value === "true" || value === "1") flagOn = true;
    else if (value !== "false" && value !== "0") {
      throw new Error(
        `${flag} is not recognized \u2014 use bare --eval or --eval=true to enable eval mode (--eval=false to disable)`,
      );
    }
  }
  return envValue === "1" || flagOn;
};

/** Only the bare flag turns streaming on. A valued form is rejected rather than ignored, because a
 * seat that wrote `--stream=true` and silently ran buffered would die at undici's 300s headers timeout. */
function parseStreamFlag(argv: readonly string[]): boolean {
  const valued = argv.find((token) => token.startsWith("--stream="));
  if (valued !== undefined) {
    throw new Error(`${valued} is not recognized: pass bare --stream to request a streamed response`);
  }
  return argv.includes("--stream");
}

/** A bare flag would silently run a diff review, and a missing root would hand the model whatever
 * directory the caller happened to run in, so both throw. */
function parsePromptFile(argv: readonly string[], cwd: string): { promptFile?: string } {
  const raw = argumentValue(argv, "prompt-file");
  if (raw === undefined && !argv.includes("--prompt-file")) return {};
  if (!raw?.trim() || !argumentValue(argv, "repo")?.trim()) {
    throw new Error("prompt mode needs both --prompt-file=PATH and --repo=PATH, each non-empty.");
  }
  return { promptFile: resolve(cwd, raw) };
}

/** A bare or non-positive value would silently run without the deadline the panel asked for. */
function parseDeadlineMs(argv: readonly string[]): { deadlineMs?: number } {
  const raw = argumentValue(argv, "deadline-ms");
  if (raw === undefined && !argv.includes("--deadline-ms")) return {};
  const deadlineMs = Number(raw);
  if (!(Number.isSafeInteger(deadlineMs) && deadlineMs > 0)) {
    throw new Error(`bad --deadline-ms=${raw ?? ""}. Expected a positive whole number of milliseconds.`);
  }
  return { deadlineMs };
}

export const resolveCairnAvailable = (
  evalMode: boolean,
  serverPresent: boolean,
): boolean => !evalMode && serverPresent;

/** null means omit the field; undefined means refuse. A non-finite number serializes as
 * `"temperature": null`, which is still a field on the wire, and a bare flag would send the default. */
function parseTemperature(argv: readonly string[], raw: string | undefined): number | null | undefined {
  if (argv.includes("--temperature")) return undefined;
  if (raw === "omit") return null;
  const value = Number(raw);
  return raw === "" || !Number.isFinite(value) ? undefined : value;
}

/** Throws on a bare flag, which would otherwise fall back to the flat field the gateway drops. */
function parseReasoningField(argv: readonly string[]): ReasoningField {
  if (argv.includes("--reasoning-field")) {
    throw new Error(`--reasoning-field needs a value as --reasoning-field=${REASONING_FIELDS.join("|")}; a bare flag would send reasoning_effort.`);
  }
  const raw = argumentValue(argv, "reasoning-field", "reasoning_effort")!;
  const field = REASONING_FIELDS.find((candidate) => candidate === raw);
  if (field === undefined) throw new Error(`bad --reasoning-field=${raw}. Allowed: ${REASONING_FIELDS.join(" | ")}.`);
  return field;
}

function errorMessage(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return String(message ?? error);
}

export function parseCriticOptions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): CriticOptionsResult {
  const provider = argumentValue(argv, "provider", "openai-compatible")!;
  let evalMode: boolean;
  try {
    evalMode = parseEvalMode(argv, env);
  } catch (error: unknown) {
    return { ok: false, message: `[${provider}] ${errorMessage(error)}`, provider };
  }

  let stream: boolean;
  let promptFileOption: { promptFile?: string };
  let deadlineOption: { deadlineMs?: number };
  try {
    stream = parseStreamFlag(argv);
    promptFileOption = parsePromptFile(argv, cwd);
    deadlineOption = parseDeadlineMs(argv);
  } catch (error: unknown) {
    return { ok: false, message: `[${provider}] ${errorMessage(error)}`, provider };
  }

  const reasoningEffort = argumentValue(argv, "reasoning-effort", "default")!;
  const temperatureArgument = argumentValue(argv, "temperature", "0");
  if (!REASONING_EFFORTS.has(reasoningEffort)) {
    return {
      ok: false,
      message: `[${provider}] bad --reasoning-effort=${reasoningEffort}. Allowed: ${[...REASONING_EFFORTS].join(" | ")}.
  NOTE the provider enums DIFFER and this harness does not police them \u2014 the API will 400 on a value it
  does not take, which is the honest failure. Verified 2026-07-14 (Meta row re-verified 2026-08-06
  against muse-spark-1.2, unchanged from 1.1):
    DeepSeek (direct): low medium high max xhigh        (NO none/minimal)
    OpenRouter (GLM-5.2):         none minimal low medium high xhigh max
    Meta      (muse-spark-1.2):   none minimal low medium high xhigh  (but "none" is REJECTED: always-on reasoning)`,
      provider,
    };
  }

  let reasoningField: ReasoningField;
  try {
    reasoningField = parseReasoningField(argv);
  } catch (error: unknown) {
    return { ok: false, message: `[${provider}] ${errorMessage(error)}`, provider };
  }

  const bareBudgetFlag = argv.some((argument) => argument === "--reasoning-budget-tokens");
  if (bareBudgetFlag) {
    return {
      ok: false,
      message: `[${provider}] --reasoning-budget-tokens needs a value as --reasoning-budget-tokens=N; a bare flag would run uncapped.`,
      provider,
    };
  }
  const budgetRaw = argumentValue(argv, "reasoning-budget-tokens");
  const reasoningBudgetTokens = budgetRaw === undefined ? undefined : Number(budgetRaw);
  if (reasoningBudgetTokens !== undefined && !(Number.isSafeInteger(reasoningBudgetTokens) && reasoningBudgetTokens >= MIN_REASONING_BUDGET_TOKENS)) {
    return {
      ok: false,
      message: `[${provider}] bad --reasoning-budget-tokens=${budgetRaw}. Expected a safe integer of at least ${MIN_REASONING_BUDGET_TOKENS}, the smallest budget the gateway accepts.`,
      provider,
    };
  }

  if (reasoningBudgetTokens !== undefined && reasoningEffort !== "default") {
    return {
      ok: false,
      message: `[${provider}] --reasoning-budget-tokens cannot be combined with --reasoning-effort=${reasoningEffort}: the request would send only the budget and the record would claim the effort. Use --reasoning-effort=default.`,
      provider,
    };
  }

  if (argv.some((argument) => argument === "--top-p")) {
    return {
      ok: false,
      message: `[${provider}] --top-p needs a value as --top-p=P; a bare flag would send no top_p.`,
      provider,
    };
  }
  const temperature = parseTemperature(argv, temperatureArgument);
  if (temperature === undefined) {
    return {
      ok: false,
      message: `[${provider}] bad --temperature=${temperatureArgument ?? ""}. Expected --temperature=<number> or --temperature=omit.`,
      provider,
    };
  }
  const topPRaw = argumentValue(argv, "top-p");
  const topP = topPRaw === undefined ? undefined : Number(topPRaw);
  // `Number("")` is 0, so an empty value lands in the same refusal as an explicit 0.
  if (topP !== undefined && !(topP > 0 && topP <= 1)) {
    return {
      ok: false,
      message: `[${provider}] bad --top-p=${topPRaw}. Expected a number above 0 and at most 1.`,
      provider,
    };
  }

  const baseUrl = argumentValue(argv, "base-url");
  const model = argumentValue(argv, "model");
  if (!baseUrl || !model) {
    return {
      ok: false,
      message: "usage: agentic-critic --base-url=URL --model=M [--provider=] [--target-branch=main] [--base-ref=origin/main] [--repo=PATH] [--max-iters=25] [--deadline-ms=N] [--max-completion-tokens=16000] [--temperature=0|omit] [--top-p=P] [--reasoning-effort=default|none|minimal|low|medium|high|xhigh|max] [--reasoning-field=reasoning_effort|reasoning] [--reasoning-budget-tokens=N] [--prompt-cache-key=KEY] [--prompt-file=PATH] [--stream] [--eval]",
      provider,
    };
  }

  const targetBranch = argumentValue(argv, "target-branch", "main")!;

  return {
    ok: true,
    options: {
      baseUrl,
      ...deadlineOption,
      evalMode,
      maxCompletionTokens: Number(
        argumentValue(argv, "max-completion-tokens", String(DEFAULT_MAX_COMPLETION_TOKENS)),
      ),
      maxIters: Number(argumentValue(argv, "max-iters", String(DEFAULT_MAX_ITERS))),
      model,
      // No default. An invented key would silently group unrelated callers onto one cache route, and an
      // empty `--prompt-cache-key=` means "not supplied" for the same reason `--base-ref` treats it so.
      promptCacheKey: argumentValue(argv, "prompt-cache-key")?.trim() || undefined,
      ...promptFileOption,
      provider,
      ...(reasoningBudgetTokens === undefined ? {} : { reasoningBudgetTokens }),
      reasoningEffort,
      reasoningField,
      repoPath: resolve(cwd, argumentValue(argv, "repo", cwd)!),
      stream,
      targetBranch,
      // A caller-supplied ref can name a different remote, especially in a fork.
      // The origin fallback covers standalone callers with only a branch or an empty ref.
      baseRef: argumentValue(argv, "base-ref")?.trim() || `origin/${targetBranch}`,
      temperature,
      ...(topP === undefined ? {} : { topP }),
    },
  };
}
