import assert from "node:assert/strict";
import { test } from "node:test";
import { readReadinessChecks, type ReadinessSource } from "../src/readiness-checks-reader.ts";
import type { BranchChecks } from "../src/tracked-work-store.ts";

type Fields = Record<string, unknown>;
const ACTIONS = 15368;
const MERGIFY = 10562;
const OWN = 77;
const required = (...checks: readonly (readonly [string, number | null])[]): BranchChecks =>
  ({ checks: checks.map(([name, app]) => ({ name, app, sources: ["rule"] as const })) });
const CI = required(["ci-result", ACTIONS]);

/** A check run; with `run`, one a workflow made. */
let checkIds = 100;
const check = (name: string, conclusion: string | null, run?: readonly [id: number, attempt?: number, workflow?: number], app = ACTIONS, databaseId = ++checkIds) => ({
  __typename: "CheckRun", databaseId, name, status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
  checkSuite: { app: { databaseId: app, ...(app === ACTIONS ? { slug: "github-actions" } : {}) }, workflowRun: run === undefined ? null : { databaseId: run[0], runAttempt: run[1] ?? 1, event: "pull_request", workflow: { databaseId: run[2] ?? 1 } } },
});
const mergify = (conclusion: string | null) => check("Mergify Merge Queue", conclusion, undefined, MERGIFY);
const status = (context: string, state: string) => ({ __typename: "StatusContext", context, state });
const statusFrom = (context: string, state: string, app: number, login: string) => ({
  __typename: "StatusContext", context, state, avatarUrl: `https://avatars.githubusercontent.com/in/${app}?s=40&v=4`, creator: { login },
});
const statusBy = (context: string, state: string, login: string) => ({ __typename: "StatusContext", context, state, creator: { login } });
const workflowRun = (id: number, state: "completed" | "queued" = "completed", attempt = 1, workflow = 1) =>
  ({ id, run_attempt: attempt, workflow_id: workflow, event: "pull_request", status: state });

/** `runs` and `jobs` are pages. `then` is what a second full read answers. */
type Commit = Readonly<{ contexts?: readonly unknown[][]; runs?: readonly unknown[][]; merge?: readonly unknown[]; retryMerge?: readonly unknown[]; mergeMore?: boolean;
  jobs?: readonly number[][]; total?: number; counts?: readonly number[]; base?: string; refuse?: "runs" | "jobs"; cursor?: string;
  mergeable?: string | readonly string[]; queue?: boolean; inQueue?: boolean; retryHead?: string; retryBase?: string; abortWait?: boolean;
  errors?: readonly Fields[]; head?: string; missingCommit?: boolean; then?: Commit; endless?: boolean }>;

const mergeableAt = (value: Commit["mergeable"], index: number): string => {
  const sourceValue = value ?? "MERGEABLE";
  return typeof sourceValue === "string" ? sourceValue : sourceValue[Math.min(index, sourceValue.length - 1)]!;
};

function fullQueryReply(commit: Commit, mergeable: string, variables: Record<string, unknown>) {
  const { contexts = [[]], merge = [], mergeMore = false, queue = false, inQueue = false, errors = [], head = "abc", cursor, endless = false, counts, base = "main" } = commit;
  const page = variables.after === null ? 0 : Number(variables.after);
  const pageInfo = { hasNextPage: endless || cursor !== undefined || page + 1 < contexts.length, endCursor: cursor ?? String(page + 1) };
  const rollup = { contexts: { totalCount: counts?.[page] ?? contexts.flat().length, pageInfo, nodes: contexts[page] ?? [] } };
  const pullRequest = { headRefOid: head, baseRefName: base, mergeable, isMergeQueueEnabled: queue, isInMergeQueue: inQueue,
    potentialMergeCommit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: mergeMore }, nodes: merge } } } };
  return { data: { repository: { pullRequest, object: commit.missingCommit ? null : { oid: variables.head, statusCheckRollup: rollup } } }, errors: [...errors], readAt: new Date(0) };
}

function mergeableQueryReply(commit: Commit, mergeable: string) {
  const { head = "abc", base = "main", retryHead, retryBase, merge = [], retryMerge, mergeMore = false, errors = [] } = commit;
  const potentialMergeCommit = { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: mergeMore }, nodes: retryMerge ?? merge } } };
  return { data: { repository: { pullRequest: { headRefOid: retryHead ?? head, baseRefName: retryBase ?? base, mergeable, potentialMergeCommit } } }, errors: [...errors], readAt: new Date(0) };
}

function restReply(commit: Commit, path: string) {
  const jobs = path.includes("/jobs?");
  if (commit.refuse === (jobs ? "jobs" : "runs")) return { failure: "http-403" };
  const pages: readonly unknown[][] = jobs ? (commit.jobs ?? [[]]).map((ids) => ids.map((id) => ({ id }))) : commit.runs ?? [[]];
  const total_count = commit.total ?? pages.flat().length;
  const items = pages[Number(new URLSearchParams(path.split("?")[1]).get("page")) - 1] ?? [];
  return { body: { total_count, [jobs ? "jobs" : "workflow_runs"]: items } };
}

function trackedSource(first: Commit): Readonly<{ source: ReadinessSource; waits: number[]; queries: string[]; restPaths: string[]; events: string[] }> {
  let reads = 0;
  let commit = first;
  let mergeableIndex = 0;
  const waits: number[] = [];
  const queries: string[] = [];
  const restPaths: string[] = [];
  const events: string[] = [];
  return {
    waits,
    queries,
    restPaths,
    events,
    source: {
      query: ({ query, variables }) => {
        queries.push(query);
        if (query.includes("ReadinessMergeable")) {
          events.push("query:mergeable");
          return Promise.resolve(mergeableQueryReply(commit, mergeableAt(commit.mergeable, mergeableIndex++)));
        }
        events.push("query:full");
        if (variables.after === null && reads++ > 0) {
          commit = first.then ?? first;
          mergeableIndex = 0;
        }
        return Promise.resolve(fullQueryReply(commit, mergeableAt(commit.mergeable, mergeableIndex++), variables));
      },
      rest: (path) => {
        restPaths.push(path);
        events.push(path.includes("/jobs?") ? "rest:jobs" : "rest:runs");
        return Promise.resolve(restReply(commit, path));
      },
      wait: (milliseconds) => {
        waits.push(milliseconds);
        events.push(`wait:${milliseconds}`);
        return Promise.resolve(commit.abortWait !== true);
      },
    },
  };
}
const source = (first: Commit): ReadinessSource => trackedSource(first).source;
const judge = (commit: Commit, list: BranchChecks = CI) =>
  readReadinessChecks(source(commit), { owner: "trig-point", name: "cairn", number: 1, head: "abc", base: "main" }, list, OWN);
const named = async (commit: Commit, list: BranchChecks = CI) => {
  const answer = await judge(commit, list);
  return "checks" in answer ? [answer.answer, ...answer.checks.map((entry) => `${entry.name}: ${entry.answer}`)] : [answer.answer];
};

const OLD_PASS = check("ci-result", "SUCCESS", [1]);
const rows: readonly (readonly [string, Commit, string, BranchChecks?, boolean?])[] = [
  ["a rerun of all jobs, with the old result still green", { contexts: [[OLD_PASS]], runs: [[workflowRun(1, "queued", 2)]] }, "running"],
  ["a rerun of one failed job, where the passed job is a copy", { contexts: [[check("ci-result", "SUCCESS", [1, 2], ACTIONS, 10), check("ci-result", "SUCCESS", [1, 2], ACTIONS, 20)]], runs: [[workflowRun(1, "completed", 2)]], jobs: [[20, 21]] }, "passed"],
  ["draft to ready, with the old result still green", { contexts: [[OLD_PASS]], runs: [[workflowRun(1), workflowRun(2, "queued")]] }, "running"],
  ["two workflows with a job of one name, one red", { contexts: [[OLD_PASS, check("ci-result", "FAILURE", [2, 1, 2], ACTIONS, 5)]], runs: [[workflowRun(1), workflowRun(2, "completed", 1, 2)]] }, "failed"],
  ["a check and a status that disagree", { contexts: [[OLD_PASS, status("ci-result", "FAILURE")]], runs: [[workflowRun(1)]] }, "failed", required(["ci-result", null])],
  ["a newest run that ended without the job", { contexts: [[OLD_PASS]], runs: [[workflowRun(1), workflowRun(2)]] }, "missing"],
  ["a required name nothing reports", { contexts: [[check("lint", "SUCCESS", [1])]], runs: [[workflowRun(1)]] }, "missing"],
  ["a required name nothing reports while a run is going", { runs: [[workflowRun(1, "queued")]] }, "running"],
  ["the name from another app than the rule's", { contexts: [[check("ci-result", "SUCCESS", undefined, 5)]] }, "missing"],
  ["a status under a rule that names an app", { contexts: [[status("ci-result", "SUCCESS")]] }, "not-read"],
  ["the right app's green status, proven by its creator avatar", { contexts: [[statusFrom("ci-result", "SUCCESS", ACTIONS, "github-actions")]] }, "passed"],
  ["the right app's green status, proven by its creator slug", { contexts: [[check("guardrails", "SUCCESS", [1]), statusBy("ci-result", "SUCCESS", "github-actions")]], runs: [[workflowRun(1)]] }, "passed"],
  ["another writer's status under a rule that names an app", { contexts: [[statusFrom("ci-result", "SUCCESS", 999, "someone-else")]] }, "not-read"],
  ["the right app's red status stays red", { contexts: [[statusFrom("ci-result", "FAILURE", ACTIONS, "github-actions")]] }, "failed"],
  ["the right app's pending status stays running", { contexts: [[statusFrom("ci-result", "PENDING", ACTIONS, "github-actions")]] }, "running"],
  ["a green check run and a red proven status of one name", { contexts: [[OLD_PASS, statusFrom("ci-result", "FAILURE", ACTIONS, "github-actions")]], runs: [[workflowRun(1)]] }, "failed"],
  ["a red check run and a green proven status of one name", { contexts: [[check("ci-result", "FAILURE", [1]), statusFrom("ci-result", "SUCCESS", ACTIONS, "github-actions")]], runs: [[workflowRun(1)]] }, "failed"],
  ["a failed check the branch does not require", { contexts: [[OLD_PASS, check("optional", "FAILURE", [1])]], runs: [[workflowRun(1)]] }, "passed"],
  ["a skipped required check", { contexts: [[check("ci-result", "SKIPPED", [1])]], runs: [[workflowRun(1)]] }, "skipped"],
  ["a neutral required check", { contexts: [[check("ci-result", "NEUTRAL", [1])]], runs: [[workflowRun(1)]] }, "neutral"],
  ["a required check on the second page", { contexts: [[check("lint", "SUCCESS", [1])], [OLD_PASS]], runs: [[workflowRun(1)]] }, "passed"],
  ["a required check only on the test merge commit", { merge: [OLD_PASS] }, "not-read"],
  ["a newer run that appears before passed is said", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], then: { contexts: [[OLD_PASS]], runs: [[workflowRun(1), workflowRun(2, "queued")]] } }, "running"],
  ["a status that turns red before the second read", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], then: { contexts: [[OLD_PASS, status("ci-result", "FAILURE")]], runs: [[workflowRun(1)]] } }, "failed", required(["ci-result", null])],
  ["a head that moves before the second read", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], then: { head: "def" } }, "not-read"],
  ["a name that fails on the test merge commit", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], merge: [check("ci-result", "FAILURE", [9])] }, "failed"],
  ["a test merge commit with more checks than were read", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeMore: true }, "not-read"],
  ["a newer run known only from another check of it", { contexts: [[OLD_PASS, check("lint", "SUCCESS", [2])]], runs: [[workflowRun(1)]] }, "running"],
  ["an app's own check that failed and ran again", { contexts: [[check("ci-result", "FAILURE", undefined, 5, 1), check("ci-result", "SUCCESS", undefined, 5, 2)]] }, "passed", required(["ci-result", 5])],
  ["a run list on two pages", { contexts: [[OLD_PASS]], runs: [[workflowRun(7, "completed", 1, 7)], [workflowRun(1)]] }, "passed"],
  ["a run list that repeats a run", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)], [workflowRun(1)]], total: 2 }, "not-read"],
  ["a run list that repeats a run and then reaches its total", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)], [workflowRun(1)], [workflowRun(7, "completed", 1, 7)]], total: 2 }, "not-read"],
  ["another target branch than the list's", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], base: "release" }, "not-read"],
  ["a target branch that changes before the second read", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], then: { base: "release" } }, "not-read"],
  ["a rerun of an older run that ended red", { contexts: [[check("ci-result", "SUCCESS", [2], ACTIONS, 20), check("ci-result", "FAILURE", [1, 2], ACTIONS, 30)]], runs: [[workflowRun(2), workflowRun(1, "completed", 2)]], jobs: [[30]] }, "failed"],
  ["a rerun of an older run that is still going", { contexts: [[check("ci-result", "SUCCESS", [1], ACTIONS, 5), check("ci-result", "SUCCESS", [2], ACTIONS, 20)]], runs: [[workflowRun(2), workflowRun(1, "queued", 2)]], jobs: [[5]] }, "running"],
  ["a check count that changes between pages", { contexts: [[OLD_PASS], []], runs: [[workflowRun(1)]], counts: [1, 2] }, "not-read"],
  ["an empty list and another target branch", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], base: "release" }, "list-not-read", required()],
  ["a cursor that repeats", { contexts: [[OLD_PASS]], cursor: "1" }, "not-read"],
  ["a runs read GitHub refuses", { contexts: [[OLD_PASS]], refuse: "runs" }, "not-read"],
  ["a jobs read GitHub refuses", { contexts: [[check("ci-result", "SUCCESS", [1, 2])]], runs: [[workflowRun(1, "completed", 2)]], refuse: "jobs" }, "not-read"],
  ["a jobs read GitHub refuses with a conflict", { contexts: [[check("ci-result", "SUCCESS", [1, 2])]], runs: [[workflowRun(1, "completed", 2)]], refuse: "jobs", mergeable: "CONFLICTING" }, "conflict"],
  ["a jobs read GitHub refuses in a merge queue", { contexts: [[check("ci-result", "SUCCESS", [1, 2])]], runs: [[workflowRun(1, "completed", 2)]], refuse: "jobs", queue: true, inQueue: true }, "not-read", CI, true],
  ["a merge queue", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], queue: true }, "passed", CI, false],
  ["a merge queue with a check the queue brings", { contexts: [[check("lint", "SUCCESS", [1])]], runs: [[workflowRun(1)]], queue: true }, "from-queue", CI, false],
  ["a merge queue while a run is still going", { runs: [[workflowRun(1, "queued")]], queue: true }, "running", CI, false],
  ["in GitHub's merge queue with checks passed", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], queue: true, inQueue: true }, "passed", CI, true],
  ["in GitHub's merge queue with a check from the queue", { contexts: [[check("lint", "SUCCESS", [1])]], runs: [[workflowRun(1)]], queue: true, inQueue: true }, "from-queue", CI, true],
  ["in GitHub's merge queue with nothing required", { queue: true, inQueue: true }, "nothing-required", required(), true],
  ["Mergify before the queue, full checks", { contexts: [[OLD_PASS, mergify("NEUTRAL")]], runs: [[workflowRun(1)]] }, "passed", CI, false],
  ["Mergify before the queue, quick checks", { contexts: [[check("lint", "SUCCESS", [1]), mergify("NEUTRAL")]], runs: [[workflowRun(1)]] }, "from-queue", CI, false],
  ["Mergify in the queue, full checks", { contexts: [[OLD_PASS, mergify(null)]], runs: [[workflowRun(1)]] }, "passed", CI, true],
  ["Mergify in the queue, quick checks", { contexts: [[check("lint", "SUCCESS", [1]), mergify(null)]], runs: [[workflowRun(1)]] }, "from-queue", CI, true],
  ["Mergify after the merge, full checks", { contexts: [[OLD_PASS, mergify("SUCCESS")]], runs: [[workflowRun(1)]] }, "passed", CI, false],
  ["Mergify after the merge, quick checks", { contexts: [[check("lint", "SUCCESS", [1]), mergify("SUCCESS")]], runs: [[workflowRun(1)]] }, "from-queue", CI, false],
  ["an older Mergify run still open and a newer one ended", { contexts: [[OLD_PASS, check("Mergify Merge Queue", null, undefined, MERGIFY, 10), check("Mergify Merge Queue", "NEUTRAL", undefined, MERGIFY, 20)]], runs: [[workflowRun(1)]] }, "passed", CI, false],
  ["Mergify check required by name", { contexts: [[mergify("NEUTRAL")]], runs: [] }, "neutral", required(["Mergify Merge Queue", MERGIFY]), false],
  ["Mergify check from another app does not count as a queue", { contexts: [[check("Mergify Merge Queue", null, undefined, 99999)]], runs: [] }, "missing", CI, false],
  ["a merge queue check only on the test merge commit stays not-read", { merge: [OLD_PASS], queue: true }, "not-read", CI, false],
  ["a conflict", { contexts: [[OLD_PASS]], mergeable: "CONFLICTING" }, "conflict"],
  ["a conflict while in a merge queue", { contexts: [[OLD_PASS]], mergeable: "CONFLICTING", queue: true, inQueue: true }, "conflict"],
  ["a merge state GitHub has not worked out", { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN" }, "running"],
  ["unknown once, then known with the check only on the test merge commit", { mergeable: ["UNKNOWN", "MERGEABLE"], retryMerge: [OLD_PASS] }, "not-read"],
  ["an absent check when mergeable stays unknown, without a queue", { contexts: [[check("lint", "SUCCESS", [1])]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN" }, "running"],
  ["an absent check when mergeable stays unknown, with a queue", { contexts: [[check("lint", "SUCCESS", [1])]], runs: [[workflowRun(1)]], queue: true, mergeable: "UNKNOWN" }, "running"],
  ["a failed check when mergeable stays unknown", { contexts: [[check("ci-result", "FAILURE", [1])]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN" }, "failed"],
  ["a list of required checks that was not read", { contexts: [[OLD_PASS]] }, "list-not-read", { failure: "http-403" }],
  ["a private repository that refuses single checks", { errors: [{ type: "FORBIDDEN", path: ["repository", "object", "statusCheckRollup", "contexts", "nodes", 0] }] }, "not-read"],
  ["a head that moved", { head: "def", contexts: [[OLD_PASS]] }, "not-read"],
  ["a branch that requires nothing", {}, "nothing-required", required()],
];
for (const [name, commit, answer, list, inQueue] of rows) {
  void test(`CAI-7437: ${name}`, async () => {
    const result = await judge(commit, list);
    assert.equal(result.answer, answer);
    if (inQueue !== undefined) assert.equal("inQueue" in result && result.inQueue === true, inQueue);
  });
}

void test("CAI-7437: the ledger's own check is left out by name and app together", async () => {
  const commit: Commit = { contexts: [[OLD_PASS, check("Harborwall readiness", null, undefined, OWN)]], runs: [[workflowRun(1)]] };
  assert.deepEqual(await named(commit, required(["ci-result", ACTIONS], ["Harborwall readiness", OWN])), ["passed", "ci-result: passed"]);
  assert.deepEqual(await named(commit, required(["ci-result", ACTIONS], ["Harborwall readiness", null])), ["missing", "ci-result: passed", "Harborwall readiness: missing"]);
  const other: Commit = { contexts: [[OLD_PASS, check("Harborwall readiness (trial)", "FAILURE", undefined, 5)]], runs: [[workflowRun(1)]] };
  assert.deepEqual(await named(other, required(["Harborwall readiness (trial)", 5])), ["failed", "Harborwall readiness (trial): failed"]);
});

void test("An empty required check list preserves unknown mergeability", async () => {
  assert.deepEqual(await judge({ mergeable: "UNKNOWN" }, required()), { answer: "nothing-required", conflictUnknown: true });
});

void test("Required checks preserve conflictUnknown when mergeable stays unknown", async () => {
  const result = await judge({ contexts: [[check("ci-result", "FAILURE", [1])]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN" });
  assert.equal(result.answer, "failed");
  assert.equal("conflictUnknown" in result && result.conflictUnknown === true, true);
});

void test("Required checks preserve mergeCommitIncomplete when a check fails on an incomplete test merge commit", async () => {
  const result = await judge({ contexts: [[check("ci-result", "FAILURE", [1])]], runs: [[workflowRun(1)]], mergeMore: true });
  assert.equal(result.answer, "failed");
  assert.equal("mergeCommitIncomplete" in result && result.mergeCommitIncomplete === true, true);
});

void test("CAI-7437: a commit that was not read gives each required check the reason", async () => {
  const answer = await judge({ head: "def" }, required(["ci-result", ACTIONS], ["lint", null]));
  assert.deepEqual("checks" in answer ? answer.checks.map(({ name, answer: found, reason }) => [name, found, reason]) : answer,
    [["ci-result", "not-read", "head-changed"], ["lint", "not-read", "head-changed"]]);
});

void test("CAI-7437: a list that moved while it was read is read once more", async () => {
  const moving = source({ contexts: [[OLD_PASS]], runs: [[workflowRun(1)]] });
  let reads = 0;
  const answer = await readReadinessChecks({ ...moving, rest: (path) => ++reads === 1 ? Promise.resolve({ body: { total_count: 2, workflow_runs: [] } }) : moving.rest(path) },
    { owner: "trig-point", name: "cairn", number: 1, head: "abc", base: "main" }, CI, OWN);
  assert.equal(answer.answer, "passed");
});

const reasonOf = (answer: Awaited<ReturnType<typeof judge>>) => "checks" in answer ? answer.checks[0]!.reason : answer.answer;

void test("CAI-7437: a paged read that never ends stops after twenty pages", async () => {
  const address = { owner: "trig-point", name: "cairn", number: 1, head: "abc", base: "main" };
  let queries = 0, requests = 0;
  const endless = source({ contexts: [[OLD_PASS]], endless: true });
  const contexts = await readReadinessChecks({ ...endless, query: (call) => { queries++; return endless.query(call); } }, address, CI, OWN);
  const runs = await readReadinessChecks({ ...source({ contexts: [[OLD_PASS]] }),
    rest: () => Promise.resolve({ body: { total_count: 1_000_000, workflow_runs: [workflowRun(++requests)] } }) }, address, CI, OWN);
  assert.deepEqual([reasonOf(contexts), queries, reasonOf(runs), requests], ["too-many-pages", 20, "runs:too-many-pages", 20]);
});

void test("CAI-7437: a cursor that was followed before is malformed", async () => {
  assert.equal(reasonOf(await judge({ contexts: [[OLD_PASS]], cursor: "1" })), "malformed-response");
});

void test("Refuses a repeated check across pages even when the number of rows matches", async () => {
  assert.deepEqual(await named({ contexts: [[OLD_PASS], [OLD_PASS]], runs: [[workflowRun(1)]] }),
    ["not-read", "ci-result: not-read"]);
});

void test("Refuses a rollup that ends before returning its stated total", async () => {
  assert.deepEqual(await named({ contexts: [[OLD_PASS]], counts: [2], runs: [[workflowRun(1)]] }),
    ["not-read", "ci-result: not-read"]);
});

void test("Reports a changed head when the old commit object is gone", async () => {
  const answer = await judge({ head: "def", missingCommit: true });
  assert.ok("checks" in answer);
  assert.equal(answer.checks[0]?.reason, "head-changed");
});

void test("Unknown mergeable retries with the small query after 1s and 3s, counts as running after three, and stops on abort or change", async () => {
  const address = { owner: "trig-point", name: "cairn", number: 1, head: "abc", base: "main" };
  const once = trackedSource({ contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: ["UNKNOWN", "MERGEABLE"], then: { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: "MERGEABLE" } });
  assert.equal((await readReadinessChecks(once.source, address, CI, OWN)).answer, "passed");
  assert.deepEqual(once.waits, [1_000]);
  assert.deepEqual(once.queries.map((query) => query.includes("ReadinessMergeable")), [false, true, false]);
  assert.deepEqual(once.events, ["query:full", "rest:runs", "wait:1000", "query:mergeable", "query:full", "rest:runs"]);
  assert.equal(once.queries[1]!.includes("object(expression"), false);

  const secondReadUnknown = trackedSource({ contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: "MERGEABLE", then: { contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN" } });
  const secondAnswer = await readReadinessChecks(secondReadUnknown.source, address, CI, OWN);
  assert.equal(secondAnswer.answer, "running");
  assert.deepEqual(secondReadUnknown.waits, []);

  const thrice = trackedSource({ contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: ["UNKNOWN", "UNKNOWN", "UNKNOWN"] });
  const thriceAnswer = await readReadinessChecks(thrice.source, address, CI, OWN);
  assert.equal(thriceAnswer.answer, "running");
  assert.ok("checks" in thriceAnswer);
  assert.equal(thriceAnswer.checks[0]?.reason, "mergeable-unknown");
  assert.deepEqual(thrice.waits, [1_000, 3_000]);
  assert.deepEqual(thrice.queries.map((query) => query.includes("ReadinessMergeable")), [false, true, true]);
  assert.equal(thrice.restPaths.length, 1);

  const headMoved = trackedSource({ contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN", retryHead: "def" });
  assert.equal(reasonOf(await readReadinessChecks(headMoved.source, address, CI, OWN)), "head-changed");
  const baseMoved = trackedSource({ contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN", retryBase: "release" });
  assert.equal(reasonOf(await readReadinessChecks(baseMoved.source, address, CI, OWN)), "base-changed");
  const aborted = trackedSource({ contexts: [[OLD_PASS]], runs: [[workflowRun(1)]], mergeable: "UNKNOWN", abortWait: true });
  assert.equal(reasonOf(await readReadinessChecks(aborted.source, address, CI, OWN)), "aborted");
  assert.equal(aborted.queries.length, 1);
});

void test("Judged checks carry the newest checkRun and workflowRun IDs and omit them for statuses", async () => {
  const twoRuns = await judge({
    contexts: [[check("ci-result", "SUCCESS", [1], ACTIONS, 10), check("ci-result", "SUCCESS", [2], ACTIONS, 20)]],
    runs: [[workflowRun(1), workflowRun(2)]],
  });
  assert.ok("checks" in twoRuns);
  assert.deepEqual(twoRuns.checks, [{ name: "ci-result", app: ACTIONS, answer: "passed", checkRun: 20, workflowRun: 2 }]);

  const rerunFailed = await judge({
    contexts: [[check("ci-result", "SUCCESS", [2], ACTIONS, 20), check("ci-result", "FAILURE", [1, 2], ACTIONS, 30)]],
    runs: [[workflowRun(2), workflowRun(1, "completed", 2)]],
    jobs: [[30]],
  });
  assert.ok("checks" in rerunFailed);
  assert.deepEqual(rerunFailed.checks, [{ name: "ci-result", app: ACTIONS, answer: "failed", checkRun: 30, workflowRun: 1 }]);

  const appRerun = await judge({
    contexts: [[check("ci-result", "FAILURE", undefined, 5, 1), check("ci-result", "SUCCESS", undefined, 5, 2)]],
  }, required(["ci-result", 5]));
  assert.ok("checks" in appRerun);
  assert.deepEqual(appRerun.checks, [{ name: "ci-result", app: 5, answer: "passed", checkRun: 2 }]);

  const statusOnly = await judge({ contexts: [[status("ci-result", "SUCCESS")]] }, required(["ci-result", null]));
  assert.ok("checks" in statusOnly);
  assert.deepEqual(statusOnly.checks, [{ name: "ci-result", app: null, answer: "passed" }]);

  const queuedRerun = await judge({ contexts: [[OLD_PASS]], runs: [[workflowRun(1, "queued", 2)]] });
  assert.ok("checks" in queuedRerun);
  assert.deepEqual(queuedRerun.checks, [{ name: "ci-result", app: ACTIONS, answer: "running" }]);
});

void test("CAI-8145: a status counts for an app-named check only when GitHub proves its creator is that app", async () => {
  const checksOf = async (commit: Commit) => {
    const answer = await judge(commit);
    assert.ok("checks" in answer);
    return answer.checks;
  };
  assert.deepEqual(await checksOf({ contexts: [[statusFrom("ci-result", "SUCCESS", ACTIONS, "github-actions")]] }),
    [{ name: "ci-result", app: ACTIONS, answer: "passed" }]);
  assert.deepEqual(await checksOf({ contexts: [[check("guardrails", "SUCCESS", [1]), statusBy("ci-result", "SUCCESS", "github-actions")]], runs: [[workflowRun(1)]] }),
    [{ name: "ci-result", app: ACTIONS, answer: "passed" }]);
  assert.deepEqual(await checksOf({ contexts: [[statusFrom("ci-result", "SUCCESS", 999, "someone-else")]] }),
    [{ name: "ci-result", app: ACTIONS, answer: "not-read", reason: "status-writer-unknown" }]);
  assert.deepEqual(await checksOf({ contexts: [[status("ci-result", "SUCCESS")]] }),
    [{ name: "ci-result", app: ACTIONS, answer: "not-read", reason: "status-writer-unknown" }]);
  assert.deepEqual(await checksOf({ contexts: [[statusBy("ci-result", "SUCCESS", "someone-else")]] }),
    [{ name: "ci-result", app: ACTIONS, answer: "not-read", reason: "status-writer-unknown" }]);
});
