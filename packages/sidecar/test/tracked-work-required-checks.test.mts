import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { readRequiredChecks } from "../src/tracked-work-required-checks.ts";
import type { BranchChecks } from "../src/tracked-work-store.ts";

type Fields = Record<string, unknown>;
const rulesOf = (...checks: readonly (readonly [string, number | null])[]) => ({ totalCount: 1, nodes: [{ type: "REQUIRED_STATUS_CHECKS", repositoryRuleset: { enforcement: "ACTIVE" },
  parameters: { __typename: "RequiredStatusChecksParameters", requiredStatusChecks: checks.map(([context, integrationId]) => ({ context, integrationId })) } }] });
const NO_RULES = { totalCount: 0, nodes: [] };
// The three answers GitHub really gives a key without the right to administer.
const enforced = (...checks: readonly (readonly [string, number | null])[]) => ({ enabled: true, required_status_checks: { enforcement_level: "non_admins",
  contexts: checks.map(([context]) => context), checks: checks.map(([context, app_id]) => ({ context, app_id })) } });
const REQUIRES_NONE = { enabled: true, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } };
const UNPROTECTED = { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } };
const branch = (rules: Fields = NO_RULES) => ({ rules });
const pull = (baseRef: Fields, baseRefName = "main", state = "OPEN") => ({ state, baseRefName, baseRef });

type Respond = () => Response | Promise<Response>;
const older = (protection: unknown): Respond => () => Response.json({ name: "main", protection });

function read(respond: Respond, numbers: readonly number[] = [1], protection: Respond = older(UNPROTECTED)) {
  const reader = new GitHubMergeReader({
    access: () => Promise.resolve({ kind: "ready", token: "token", generation: "1" }),
    refreshIntervalMs: 3_600_000, fetchRequest: async (input) => (input as string).includes("/branches/") ? protection() : respond(),
  });
  return readRequiredChecks(reader, "trig-point/cairn", numbers, new AbortController().signal);
}
const reply = (pulls: Fields, errors: readonly Fields[] = []) => () => Response.json({ data: { repository: { nameWithOwner: "trig-point/cairn", ...pulls } }, errors });
const main = async (rules: Fields, protection: Respond, errors: readonly Fields[] = []): Promise<BranchChecks | undefined> =>
  (await read(reply({ pr0: pull(branch(rules)) }, errors), [1], protection))!.branches.get("main");

const three = ["build (ubuntu-latest)", "build (windows-latest)", "build (macos-latest)"].map((context) => [context, null] as const);
const lists: readonly (readonly [string, Fields, unknown, BranchChecks])[] = [
  ["rules alone", rulesOf(["ci-result", 15368], ["guardrails", null]), UNPROTECTED,
    { checks: [{ name: "ci-result", app: 15368, sources: ["rule"] }, { name: "guardrails", app: null, sources: ["rule"] }] }],
  ["the older protection alone", NO_RULES, enforced(...three),
    { checks: [...three].sort().map(([name]) => ({ name, app: null, sources: ["protection" as const] })) }],
  ["both, one entry for one name and app and two for two apps", rulesOf(["build", 15368], ["scan", 1]), enforced(["build", 15368], ["scan", 2]),
    { checks: [{ name: "build", app: 15368, sources: ["rule", "protection"] }, { name: "scan", app: 1, sources: ["rule"] }, { name: "scan", app: 2, sources: ["protection"] }] }],
  ["no rule and no older protection", NO_RULES, UNPROTECTED, { checks: [] }],
  ["an older protection that requires no check", NO_RULES, REQUIRES_NONE, { checks: [] }],
  ["a rule that is only evaluated", { totalCount: 1, nodes: [{ ...rulesOf(["ci", 1]).nodes[0], repositoryRuleset: { enforcement: "EVALUATE" } }] }, UNPROTECTED, { checks: [] }],
  ["a required workflow", { totalCount: 1, nodes: [{ type: "WORKFLOWS", repositoryRuleset: { enforcement: "ACTIVE" }, parameters: null }] }, UNPROTECTED, { failure: "required-workflows" }],
  ["more rules than one read holds", { totalCount: 51, nodes: [] }, UNPROTECTED, { failure: "rules-incomplete" }],
  ["rules without their count", { nodes: [] }, UNPROTECTED, { failure: "rules-incomplete" }],
  ["a context the checks do not name", NO_RULES, { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["build", "lint"], checks: [{ context: "build", app_id: null }] } },
    { failure: "protection-checks-incomplete" }],
  ["an enforced protection that names no check", NO_RULES, { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: [], checks: [] } },
    { failure: "malformed-response:protection" }],
  ["a protection without its checks", NO_RULES, { enabled: true }, { failure: "malformed-response:protection" }],
  ["a branch without a protection field", NO_RULES, undefined, { failure: "malformed-response:protection" }],
];
for (const [name, rules, protection, expected] of lists) {
  void test(`CAI-7434: required checks from ${name}`, async () => assert.deepEqual(await main(rules, older(protection)), expected));
}

void test("CAI-7434: refused rules are not read and are named", async () => {
  const error = { type: "FORBIDDEN", path: ["repository", "pr0", "baseRef", "rules"], message: "Resource not accessible" };
  assert.deepEqual(await main(NO_RULES, older(UNPROTECTED), [error]), { failure: "forbidden:rules" });
});

void test("CAI-7434: a branch request GitHub does not answer is not read, never nothing required", async () => {
  const refused = await main(NO_RULES, () => new Response("{}", { status: 403 }));
  const cut = await main(NO_RULES, () => new Response('{"protection":{"enab', { status: 200 }));
  assert.deepEqual([refused, cut], [{ failure: "http-403" }, { failure: "unreachable" }]);
});

const lost: readonly (readonly [string, Fields, Fields, string])[] = [
  ["an error outside the pull requests", { pr0: pull(branch(), "main") }, { path: ["rateLimit"], message: "boom" }, "read-error"],
  ["a refused pull request with no state", { pr0: pull(branch(), "main"), pr1: { state: null, baseRefName: "old", baseRef: null } },
    { type: "FORBIDDEN", path: ["repository", "pr1", "state"], message: "Resource not accessible" }, "forbidden"],
];
for (const [name, pulls, error, failure] of lost) {
  void test(`CAI-7434: a failure from ${name} keeps the answers that came`, async () => {
    const found = await read(reply(pulls, [error]), Object.keys(pulls).map((_alias, index) => index + 1));
    assert.deepEqual([found!.failure, [...found!.branches]], [failure, [["main", { checks: [] }]]]);
  });
}

void test("CAI-7434: a refused or timed out call is a failure, never an empty list", async () => {
  const refused = await read(() => new Response("{}", { status: 403 }));
  const late = await read(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
  assert.deepEqual([refused!.failure, refused!.branches.size, late!.failure, late!.branches.size], ["http-403", 0, "unreachable", 0]);
});

void test("CAI-7434: each open pull request's target branch is read, and a closed one's is not", async () => {
  const found = await read(reply({ pr0: pull(branch(), "main"), pr1: pull(branch(rulesOf(["ci", 1])), "release"), pr2: pull(branch(), "old", "MERGED") }), [1, 2, 3]);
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
