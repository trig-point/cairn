import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { credentialRouteVariables, type CredentialKind } from "./seat-credential.ts";
import { providerEndpoint, SeatRouteUnavailable, type CredentialProviderRoute } from "./seat-transport.ts";
import type { JudgeIdentity } from "./validity-judge.ts";
import { subscriptionJudgeIdentities } from "./judge-identity-node.ts";

const efforts = new Set(["default", "minimal", "low", "medium", "high", "xhigh", "max"]);
/** The judge model Google serves directly; MODEL_JUDGE naming it selects the Google route and its rate (CAI-6361). */
export const GOOGLE_JUDGE_MODEL = "gemini-helium";

const pools = new Set(["default", "dollars", "claude-cap", "codex-cap", "grok-subscription", "muse-cap", "gateway-budget"]);

export interface JudgeTier {
  readonly identity: JudgeIdentity;
  readonly requestModel: string;
  readonly budgetUsd: string;
  readonly gatewayBaseUrl: string | undefined;
  readonly route: CredentialKind;
}

function readJudgeRegistry(environment: NodeJS.ProcessEnv): ReadonlyMap<string, string> {
  let text: string;
  try {
    const path = environment.MODELS_ENV?.trim() || join(dirname(resolveConfigFilePath(environment)), "models.env");
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error("Judge model registry is unavailable");
  }
  const registry = new Map<string, string>();
  for (const [index, line] of text.split("\n").entries()) {
    const position = `Judge model registry line ${index + 1}`;
    if (line.includes("\r")) throw new Error(`${position} contains a carriage return`);
    if (/^[ \t]*(?:#.*)?$/u.test(line)) continue;
    const binding = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9._/:@+,=-]+)$/u.exec(line);
    if (!binding) throw new Error(`${position} must be a shell-safe KEY=VALUE setting`);
    const key = binding[1]!;
    const value = binding[2]!;
    if (registry.has(key)) throw new Error(`${position} repeats ${key}`);
    registry.set(key, value);
  }
  return registry;
}

function requireSetting(registry: ReadonlyMap<string, string>, key: string): string {
  const value = registry.get(key);
  if (value === undefined) throw new Error(`Judge model registry is missing ${key}`);
  return value;
}

function readRole(registry: ReadonlyMap<string, string>, role: "JUDGE" | "JUDGE_GATEWAY" | "JUDGE_SONNET" | "JUDGE_CODEX") {
  const model = requireSetting(registry, `MODEL_${role}`);
  const effort = requireSetting(registry, `EFFORT_${role}`);
  const pool = requireSetting(registry, `POOL_${role}`);
  if (model === "default" || !efforts.has(effort) || !pools.has(pool)) throw new Error(`Invalid ${role} role settings`);
  return { model, effort, pool };
}

function requireRegistryPins(registryPath: string, identity: (typeof subscriptionJudgeIdentities)[keyof typeof subscriptionJudgeIdentities]): void {
  const { model, effort, pool } = readRole(readJudgeRegistry({ MODELS_ENV: registryPath }), identity.role);
  if (model !== identity.model || effort !== identity.effort || pool !== identity.pool) {
    throw new Error("Subscription judge registry pins do not match");
  }
}

export function requireSubscriptionJudgeRegistry(registryPath: string): void {
  requireRegistryPins(registryPath, subscriptionJudgeIdentities.JUDGE_SONNET);
}

export function requireCodexJudgeRegistry(registryPath: string): void {
  requireRegistryPins(registryPath, subscriptionJudgeIdentities.JUDGE_CODEX);
}

export function resolveJudgeRoute(environment: NodeJS.ProcessEnv, tier: JudgeTier): CredentialProviderRoute {
  const variables = credentialRouteVariables[tier.route];
  const baseUrl = environment[variables.base];
  const credentialHeaderFile = environment[variables.header];
  if (!baseUrl || !credentialHeaderFile) throw new SeatRouteUnavailable("Judge credential handoff is unavailable");
  return checkJudgeRoute({ kind: tier.route, baseUrl, credentialHeaderFile }, tier);
}

/** Holds a route, from the environment or a verified handoff, to the tier: its kind, and a gateway route to the registry URL. */
export function checkJudgeRoute(route: CredentialProviderRoute, tier: JudgeTier): CredentialProviderRoute {
  if (route.kind !== tier.route) throw new SeatRouteUnavailable("Judge credential handoff does not match the judge tier");
  const configuredGateway = tier.gatewayBaseUrl;
  if (tier.route !== "gateway") return route;
  try {
    const endpoint = providerEndpoint(route);
    if (!configuredGateway || providerEndpoint({ ...route, baseUrl: configuredGateway }).href !== endpoint.href) {
      throw new Error("Gateway route differs from model registry");
    }
  } catch {
    throw new SeatRouteUnavailable("Judge credential handoff does not match the configured route");
  }
  return route;
}

export function resolveJudgeTier(environment: NodeJS.ProcessEnv): JudgeTier {
  const registry = readJudgeRegistry(environment);
  const judge = readRole(registry, "JUDGE");
  const budgetUsd = requireSetting(registry, "BUDGET_JUDGE");
  const amount = Number(budgetUsd);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("BUDGET_JUDGE must be positive and finite");
  const billing = environment.CRITIC_BILLING?.trim();
  if (billing && billing !== "work" && billing !== "personal") throw new Error("CRITIC_BILLING must be work or personal");
  if (judge.model === GOOGLE_JUDGE_MODEL) return googleJudgeTier(judge, budgetUsd);
  const personal = billing === "personal";
  const pool = personal ? "dollars" : "gateway-budget";
  if (judge.pool !== pool) throw new SeatRouteUnavailable(`Judge billing requires POOL_JUDGE=${pool}`);
  const gatewayBaseUrl = registry.get("GATEWAY_BASE_URL");
  const hasGatewayConfig = ["MODEL_JUDGE_GATEWAY", "EFFORT_JUDGE_GATEWAY", "POOL_JUDGE_GATEWAY",
    "GATEWAY_BASE_URL", "GATEWAY_TOKEN_FILE"].some(key => registry.has(key));
  const gateway = !personal || hasGatewayConfig ? readRole(registry, "JUDGE_GATEWAY") : undefined;
  if (gateway && !gatewayBaseUrl) throw new Error("Judge model registry is missing GATEWAY_BASE_URL");
  if (!personal && gateway?.pool !== "gateway-budget") throw new Error("POOL_JUDGE_GATEWAY must be gateway-budget");
  return {
    identity: Object.freeze({ model: judge.model, effort: personal ? judge.effort : gateway!.effort, pool }),
    requestModel: personal ? judge.model : gateway!.model,
    budgetUsd,
    gatewayBaseUrl,
    route: personal ? "openrouter" : "gateway",
  };
}

/** Google always bills the operator's own key, so CRITIC_BILLING neither refuses nor reroutes this judge. */
function googleJudgeTier(judge: ReturnType<typeof readRole>, budgetUsd: string): JudgeTier {
  if (judge.pool !== "dollars") throw new SeatRouteUnavailable("The Google judge requires POOL_JUDGE=dollars");
  return {
    identity: Object.freeze({ model: judge.model, effort: judge.effort, pool: "dollars" }),
    requestModel: judge.model, budgetUsd, gatewayBaseUrl: undefined, route: "direct",
  };
}
