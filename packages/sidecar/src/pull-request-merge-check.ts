import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { READINESS_CHECK_NAMES, type MergeCheckAnswer } from "@cairn/contract";
import { record, type GitHubMergeReader } from "./tracked-work-github.ts";
import type { BranchChecks } from "./tracked-work-store.ts";
type Source = ReturnType<GitHubMergeReader["freshSource"]>;
type Checks = Extract<BranchChecks, { checks: unknown }>["checks"];
const MERGE_RULE_DIAGNOSTIC = `Require "${READINESS_CHECK_NAMES[0]}" in an active ruleset pinned to the ${PRODUCT_NAME} GitHub App.`;
export const mergeRepositoryFields = "nameWithOwner databaseId isPrivate owner { ... on User { databaseId } ... on Organization { databaseId } }";
export function mergeRepository(value: unknown, expected: string) {
  const { nameWithOwner, databaseId, isPrivate, owner } = record(value) ?? {};
  if (typeof nameWithOwner !== "string" || nameWithOwner.toLowerCase() !== expected ||
      typeof databaseId !== "number" || !Number.isSafeInteger(databaseId) || databaseId < 1 || typeof isPrivate !== "boolean") return undefined;
  return { repository: nameWithOwner.toLowerCase(), repositoryId: databaseId, isPrivate, accountId: record(owner)?.databaseId };
}
export async function mergePlan(source: Source, repository: NonNullable<ReturnType<typeof mergeRepository>>, checks: Checks): Promise<"supported" | "limited" | "not-read"> {
  if (!repository.isPrivate || checks.length > 0) return "supported";
  const reply = await source.readRulesets(repository.repository);
  return "failure" in reply && reply.failure === "plan-limited" ? "limited" : "body" in reply && Array.isArray(reply.body) ? "supported" : "not-read";
}
export async function mergeSwitchTarget(github: GitHubMergeReader, repository: string, enabled: boolean, signal: AbortSignal) {
  const [owner, name] = repository.toLowerCase().split("/") as [string, string];
  const source = github.freshSource(owner, signal), reply = await source.query({ variables: { owner, name }, query: `query MergeSwitchRepository($owner: String!, $name: String!) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) { ${mergeRepositoryFields} }
  }` });
  const target = "failure" in reply || reply.errors.length > 0 ? undefined : mergeRepository(reply.data.repository, `${owner}/${name}`);
  if (target === undefined || !enabled) return target ?? { error: "GitHub repository could not be read" };
  const plan = await mergePlan(source, target, []);
  return plan === "limited" ? target : { error: plan === "supported" ? MERGE_RULE_DIAGNOSTIC : "GitHub plan could not be read" };
}
type Reading = Extract<MergeCheckAnswer, { kind: "reading" }>;
export function mergeEnforcement(plan: Awaited<ReturnType<typeof mergePlan>>, checks: Checks, ownApp: number | null, enabled: boolean):
  Pick<Reading, "stops" | "enforcementSource" | "diagnostic"> {
  const rules = checks.filter(({ name }) => name === READINESS_CHECK_NAMES[0]);
  const unread = (diagnostic: string) => ({ stops: "not-read", enforcementSource: "not-read", diagnostic } as const);
  if (rules.length > 0) {
    if (ownApp === null) return unread(`No ${PRODUCT_NAME} GitHub App is configured. ${MERGE_RULE_DIAGNOSTIC}`);
    return rules.length === 1 && rules[0]?.app === ownApp && rules[0].sources.includes("rule")
      ? { stops: "on", enforcementSource: "github-rule" } : unread(MERGE_RULE_DIAGNOSTIC);
  }
  if (plan === "not-read" || enabled && plan === "supported") return unread(plan === "not-read"
    ? "GitHub plan could not be read" : `${MERGE_RULE_DIAGNOSTIC} Or switch merge stops off in ${PRODUCT_NAME}.`);
  return enabled ? { stops: "on", enforcementSource: "cairn-switch" } : { stops: "off", enforcementSource: "off" };
}
