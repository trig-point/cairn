import { createHash } from "node:crypto";
import { RULESET_VERSION, serializeJudgeIdentity } from "./judge-identity.ts";

export function hashJudgeIdentity(identity: Parameters<typeof serializeJudgeIdentity>[0], rulesetVersion: string): string {
  return `judge:sha256:${createHash("sha256").update(serializeJudgeIdentity(identity, rulesetVersion)).digest("hex")}`;
}

const sonnet = { role: "JUDGE_SONNET", model: "claude-sonnet-5-5", effort: "high", pool: "claude-cap" } as const;

export const subscriptionJudgeIdentity = Object.freeze({
  ...sonnet, rulesetVersion: RULESET_VERSION, judgeVersion: hashJudgeIdentity(sonnet, RULESET_VERSION),
});
