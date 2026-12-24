import { createHash } from "node:crypto";
import { RULESET_VERSION, serializeJudgeIdentity } from "./judge-identity.ts";

export function hashJudgeIdentity(identity: Parameters<typeof serializeJudgeIdentity>[0], rulesetVersion: string): string {
  return `judge:sha256:${createHash("sha256").update(serializeJudgeIdentity(identity, rulesetVersion)).digest("hex")}`;
}

const sonnet = { role: "JUDGE_SONNET", model: "claude-sonnet-5-6", effort: "high", pool: "claude-cap" } as const;

const codex = { role: "JUDGE_CODEX", model: "gpt-6.2-sol", effort: "high", pool: "codex-cap" } as const;

type Pinned<Judge> = Readonly<Judge & { rulesetVersion: string; judgeVersion: string }>;

function pinned<Judge extends typeof sonnet | typeof codex>(judge: Judge): Pinned<Judge> {
  const identity = { ...judge, rulesetVersion: RULESET_VERSION, judgeVersion: hashJudgeIdentity(judge, RULESET_VERSION) };
  Object.freeze(identity);
  return identity;
}

/** Every identity a subscription grant may carry, keyed by role. */
export const subscriptionJudgeIdentities = Object.freeze({ JUDGE_SONNET: pinned(sonnet), JUDGE_CODEX: pinned(codex) });
export type PinnedJudgeIdentity = (typeof subscriptionJudgeIdentities)[keyof typeof subscriptionJudgeIdentities];
export const subscriptionJudgeIdentity = subscriptionJudgeIdentities.JUDGE_SONNET;
