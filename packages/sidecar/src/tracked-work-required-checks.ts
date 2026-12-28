import type { GitHubMergeReader, SingleCall, SingleReply } from "./tracked-work-github.ts";

/** Which checks each target branch requires, and from which app: the list GitHub does not show on a commit until a check exists there. */

export type RequiredCheckSource = "rule" | "protection";
/** `app` is the GitHub App the check must come from; null means any app. */
export type RequiredCheck = Readonly<{ name: string; app: number | null; sources: readonly RequiredCheckSource[] }>;
export type BranchChecks = Readonly<{ checks: readonly RequiredCheck[] }> | Readonly<{ failure: string }>;
/** `failure` stands for the branches the read could not name; an empty `checks` is GitHub saying nothing is required. */
export type RequiredChecksRead = Readonly<{ failure?: string; branches: ReadonlyMap<string, BranchChecks> }>;

const PULLS_PER_CALL = 25;
const RULES_PER_BRANCH = 50;

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : undefined;

/**
 * Reads the target branches of the given open pull requests of one repository, and what each branch requires.
 * Null when nothing was asked of GitHub, such as over budget, so there is nothing to record.
 */
export async function readRequiredChecks(reader: Pick<GitHubMergeReader, "sendCall">, repository: string, numbers: readonly number[], signal: AbortSignal): Promise<RequiredChecksRead | null> {
  const [owner, name] = repository.split("/") as [string, string];
  const branches = new Map<string, BranchChecks>();
  let failure: string | undefined;
  for (let start = 0; start < numbers.length; start += PULLS_PER_CALL) {
    const chunk = numbers.slice(start, start + PULLS_PER_CALL);
    const reply = await reader.sendCall(owner, requiredChecksCall(owner, name, chunk), signal);
    if ("failure" in reply) {
      // Nothing was asked and nothing came before, so there is nothing to record. Answers that did come are kept.
      if (!reply.record && start === 0) return null;
      return { failure: failure ?? reply.failure, branches };
    }
    const unnamed = interpret(repository, reply, chunk.length, branches);
    failure ??= unnamed;
  }
  return { ...failure === undefined ? {} : { failure }, branches };
}

function requiredChecksCall(owner: string, name: string, numbers: readonly number[]): SingleCall {
  const parameters = numbers.map((_number, index) => `, $number${index}: Int!`).join("");
  const pulls = numbers.map((_number, index) => `pr${index}: pullRequest(number: $number${index}) { state baseRefName baseRef { ...Required } }`);
  return {
    query: `query RequiredChecks($owner: String!, $name: String!${parameters}) {
    rateLimit { cost limit remaining resetAt }
    repository(owner: $owner, name: $name) {
      nameWithOwner
      ${pulls.join("\n      ")}
    }
  }
  fragment Required on Ref {
    rules(first: ${RULES_PER_BRANCH}) { totalCount nodes { type repositoryRuleset { enforcement }
      parameters { __typename ... on RequiredStatusChecksParameters { requiredStatusChecks { context integrationId } } } } }
    branchProtectionRule { requiresStatusChecks requiredStatusChecks { context app { databaseId } } }
    refUpdateRule { requiredStatusCheckContexts }
  }`,
    variables: { owner, name, ...Object.fromEntries(numbers.map((number, index) => [`number${index}`, number])) },
  };
}

/** Adds each open pull request's target branch; returns why a branch could not be named, if one could not. */
function interpret(repository: string, reply: Extract<SingleReply, { data: Fields }>, count: number, branches: Map<string, BranchChecks>): string | undefined {
  const reason = (errors: readonly Fields[]): string => errors.some((error) => error.type === "FORBIDDEN" || /not accessible/iu.test(String(error.message))) ? "forbidden" : "read-error";
  const found = object(reply.data.repository);
  if (found === undefined) return reply.errors.length > 0 ? reason(reply.errors) : "repository-unreadable";
  if (String(found.nameWithOwner).toLowerCase() !== repository) return "repository-mismatch";
  const aliasOf = (error: Fields): unknown => Array.isArray(error.path) ? error.path[1] : undefined;
  const general = reply.errors.filter((error) => aliasOf(error) === undefined);
  if (general.length > 0) return reason(general);
  let unnamed: string | undefined;
  for (let index = 0; index < count; index++) {
    const errors = reply.errors.filter((error) => aliasOf(error) === `pr${index}`);
    const pull = object(found[`pr${index}`]);
    if (pull === undefined || typeof pull.baseRefName !== "string") {
      unnamed ??= errors.length > 0 ? reason(errors) : "malformed-response";
      continue;
    }
    if (pull.state !== "OPEN") continue;
    // The reason names the part GitHub refused, such as `forbidden:branchProtectionRule`.
    const field: unknown = (errors[0]?.path as unknown[] | undefined)?.[3];
    const answer: BranchChecks = errors.length > 0 ? { failure: `${reason(errors)}:${typeof field === "string" ? field : "baseRef"}` } : judge(object(pull.baseRef));
    const earlier = branches.get(pull.baseRefName);
    // One failed answer for a branch wins: a second pull request's list cannot vouch for what was refused.
    if (earlier === undefined || "failure" in answer) branches.set(pull.baseRefName, answer);
  }
  return unnamed;
}

type Found = Readonly<{ name: string; app: number | null; source: RequiredCheckSource }>;
type Part = readonly Found[] | Readonly<{ failure: string }>;

function judge(ref: Fields | undefined): BranchChecks {
  if (ref === undefined) return { failure: "branch-not-found" };
  const rules = fromRules(ref);
  if ("failure" in rules) return rules;
  const older = fromProtection(ref, rules);
  return "failure" in older ? older : { checks: combined([...rules, ...older]) };
}

/** The entries as checks of one source, or null if one lacks a name or an app. */
function entries(list: unknown, source: RequiredCheckSource, appOf: (check: Fields) => unknown): Found[] | null {
  if (!Array.isArray(list)) return null;
  const found = list.map((entry) => {
    const check = object(entry) ?? {};
    return { name: check.context, app: appOf(check), source };
  });
  return found.every((check): check is Found => typeof check.name === "string" && (check.app === null || typeof check.app === "number")) ? found : null;
}

function fromRules(ref: Fields): Part {
  const rules = object(ref.rules);
  const nodes = rules?.nodes;
  if (typeof rules?.totalCount !== "number" || !Array.isArray(nodes) || rules.totalCount > nodes.length) return { failure: "rules-incomplete" };
  const found: Found[] = [];
  for (const entry of nodes) {
    const rule = object(entry);
    if (rule === undefined) return { failure: "malformed-response:rules" };
    if (rule.type !== "REQUIRED_STATUS_CHECKS") continue;
    const enforcement = object(rule.repositoryRuleset)?.enforcement;
    if (typeof enforcement !== "string") return { failure: "malformed-response:rules" };
    if (enforcement !== "ACTIVE") continue;
    const checks = entries(object(rule.parameters)?.requiredStatusChecks, "rule", (check) => check.integrationId);
    if (checks === null) return { failure: "malformed-response:rules" };
    found.push(...checks);
  }
  return found;
}

function fromProtection(ref: Fields, rules: readonly Found[]): Part {
  if (ref.branchProtectionRule === null) {
    // A key that may not see the older protection can also get null, but it still sees the contexts here.
    const contexts = ref.refUpdateRule === null ? [] : object(ref.refUpdateRule)?.requiredStatusCheckContexts;
    if (!Array.isArray(contexts)) return { failure: "malformed-response:refUpdateRule" };
    return contexts.every((context) => rules.some((check) => check.name === context)) ? [] : { failure: "protection-unreadable" };
  }
  const older = object(ref.branchProtectionRule);
  if (typeof older?.requiresStatusChecks !== "boolean") return { failure: "malformed-response:branchProtectionRule" };
  if (!older.requiresStatusChecks) return [];
  const checks = entries(older.requiredStatusChecks, "protection", (check) => check.app === null ? null : object(check.app)?.databaseId);
  return checks ?? { failure: "malformed-response:branchProtectionRule" };
}

/** One entry per name and app, in a fixed order so an unchanged list compares equal. */
function combined(found: readonly Found[]): RequiredCheck[] {
  const entries = Map.groupBy(found, ({ name, app }) => JSON.stringify([name, app]));
  return [...entries.keys()].sort().map((key) => {
    const same = entries.get(key)!;
    return { name: same[0]!.name, app: same[0]!.app, sources: [...new Set(same.map(({ source }) => source))].sort().reverse() };
  });
}
