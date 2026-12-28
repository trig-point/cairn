import assert from "node:assert/strict";
import { test } from "node:test";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "@cairn/contract/config";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { readRequiredChecks, type BranchChecks } from "../src/tracked-work-required-checks.ts";

type Fields = Record<string, unknown>;
const rulesOf = (...checks: readonly (readonly [string, number | null])[]) => ({ totalCount: 1, nodes: [{ type: "REQUIRED_STATUS_CHECKS", repositoryRuleset: { enforcement: "ACTIVE" },
  parameters: { __typename: "RequiredStatusChecksParameters", requiredStatusChecks: checks.map(([context, integrationId]) => ({ context, integrationId })) } }] });
const NO_RULES = { totalCount: 0, nodes: [] };
const olderOf = (...checks: readonly (readonly [string, number | null])[]) => ({ requiresStatusChecks: true,
  requiredStatusChecks: checks.map(([context, databaseId]) => ({ context, app: databaseId === null ? null : { databaseId } })) });
const branch = (fields: Fields = {}) => ({ rules: NO_RULES, branchProtectionRule: null, refUpdateRule: null, ...fields });
const pull = (baseRef: Fields, baseRefName = "main", state = "OPEN") => ({ state, baseRefName, baseRef });

function read(respond: () => Response | Promise<Response>, numbers: readonly number[] = [1]) {
  const reader = new GitHubMergeReader({
    access: () => Promise.resolve({ kind: "ready", token: GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5), generation: "1" }),
    refreshIntervalMs: 3_600_000, fetchRequest: async () => respond(),
  });
  return readRequiredChecks(reader, "trig-point/cairn", numbers, new AbortController().signal);
}
const reply = (pulls: Fields, errors: readonly Fields[] = []) => () => Response.json({ data: { repository: { nameWithOwner: "trig-point/cairn", ...pulls } }, errors });
const main = async (baseRef: Fields, errors: readonly Fields[] = []): Promise<BranchChecks | undefined> => (await read(reply({ pr0: pull(baseRef) }, errors)))!.branches.get("main");

const lists: readonly (readonly [string, Fields, BranchChecks])[] = [
  ["rules alone", branch({ rules: rulesOf(["ci-result", 15368], ["guardrails", null]) }),
    { checks: [{ name: "ci-result", app: 15368, sources: ["rule"] }, { name: "guardrails", app: null, sources: ["rule"] }] }],
  ["the older protection alone", branch({ branchProtectionRule: olderOf(["build", 15368], ["lint", null]), refUpdateRule: { requiredStatusCheckContexts: ["build", "lint"] } }),
    { checks: [{ name: "build", app: 15368, sources: ["protection"] }, { name: "lint", app: null, sources: ["protection"] }] }],
  ["both, one entry for one name and app and two for two apps", branch({ rules: rulesOf(["build", 15368], ["scan", 1]), branchProtectionRule: olderOf(["build", 15368], ["scan", 2]) }),
    { checks: [{ name: "build", app: 15368, sources: ["rule", "protection"] }, { name: "scan", app: 1, sources: ["rule"] }, { name: "scan", app: 2, sources: ["protection"] }] }],
  ["nothing required", branch(), { checks: [] }],
  ["a rule that is only evaluated requires nothing", branch({ rules: { totalCount: 1, nodes: [{ ...rulesOf(["ci", 1]).nodes[0], repositoryRuleset: { enforcement: "EVALUATE" } }] } }), { checks: [] }],
  ["a protection the key sees only as contexts the rules lack", branch({ refUpdateRule: { requiredStatusCheckContexts: ["build"] } }), { failure: "protection-unreadable" }],
  ["more rules than one read holds", branch({ rules: { totalCount: 51, nodes: [] } }), { failure: "rules-incomplete" }],
  ["rules without their count", branch({ rules: { nodes: [] } }), { failure: "rules-incomplete" }],
  ["no answer for the contexts", { rules: NO_RULES, branchProtectionRule: null }, { failure: "malformed-response:refUpdateRule" }],
];
for (const [name, baseRef, expected] of lists) {
  void test(`CAI-7434: required checks from ${name}`, async () => assert.deepEqual(await main(baseRef), expected));
}

void test("CAI-7434: a refused protection field is not read and is named", async () => {
  const error = { type: "FORBIDDEN", path: ["repository", "pr0", "baseRef", "branchProtectionRule"], message: "Resource not accessible" };
  assert.deepEqual(await main(branch(), [error]), { failure: "forbidden:branchProtectionRule" });
});

void test("CAI-7434: a refused or timed out call is a failure, never an empty list", async () => {
  const refused = await read(() => new Response("{}", { status: 403 }));
  const late = await read(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
  assert.deepEqual([refused!.failure, refused!.branches.size, late!.failure, late!.branches.size], ["http-403", 0, "unreachable", 0]);
});

void test("CAI-7434: each open pull request's target branch is read, and a closed one's is not", async () => {
  const found = await read(reply({ pr0: pull(branch(), "main"), pr1: pull(branch({ rules: rulesOf(["ci", 1]) }), "release"), pr2: pull(branch(), "old", "MERGED") }), [1, 2, 3]);
  assert.deepEqual([...found!.branches.keys()], ["main", "release"]);
});

void test("CAI-7434: an answer that came is kept when a pull request cannot be named or a later part is not sent", async () => {
  let part = 0;
  const found = await read(() => {
    part++;
    // The second part spends the points to the reserve, so the third is not sent.
    const rateLimit = { cost: 1, limit: 5000, remaining: part === 2 ? 1 : 4000, resetAt: "2999-01-01T00:00:00Z" };
    const pulls = part === 1 ? { pr0: null, pr1: pull(branch(), "main") } : { pr0: pull(branch(), "release") };
    const rest = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`pr${index}`, pull(branch(), "x", "MERGED")]));
    return Response.json({ data: { rateLimit, repository: { nameWithOwner: "trig-point/cairn", ...rest, ...pulls } } });
  }, Array.from({ length: 51 }, (_, index) => index + 1));
  assert.deepEqual([part, found?.failure, [...found!.branches.keys()]], [2, "malformed-response", ["main", "release"]]);
});
