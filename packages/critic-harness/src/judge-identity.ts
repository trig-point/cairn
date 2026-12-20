export const RULESET_VERSION = "validity-rules:v2";
const promptTemplateVersion = "validity-prompt:v1:evidence-first";
const outputSchemaVersion = "validity-output:v1:reasoning-before-confidence";
const compositeMappingVersion = "validity-rank:v1";

export function serializeJudgeIdentity(identity: {model: string; effort: string; pool: string}, rulesetVersion: string): string {
  // The field order is part of the persisted judge version.
  return JSON.stringify({
    compositeMapping: compositeMappingVersion,
    effort: identity.effort,
    model: identity.model,
    ordering: "evidence-first",
    outputSchema: outputSchemaVersion,
    pool: identity.pool,
    promptTemplate: promptTemplateVersion,
    rulesetVersion,
  });
}
