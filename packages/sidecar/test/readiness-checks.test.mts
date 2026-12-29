import assert from "node:assert/strict";
import { test } from "node:test";
import { readReadinessChecks, type ReadinessSource } from "../src/readiness-checks-reader.ts";
import type { BranchChecks } from "../src/tracked-work-store.ts";

type Fields = Record<string, unknown>;
const ACTIONS = 15368;
const OWN = 77;
const required = (...checks: readonly (readonly [string, number | null])[]): BranchChecks =>
  ({ checks: checks.map(([name, app]) => ({ name, app, sources: ["rule"] as const })) });
const CI = required(["ci-result", ACTIONS]);

/** A check run; with `run`, one a workflow made. */
let checkIds = 100;
const check = (name: string, conclusion: string | null, run?: readonly [id: number, attempt?: number, workflow?: number], app = ACTIONS, databaseId = ++checkIds) => ({
  __typename: "CheckRun", databaseId, name, status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
  checkSuite: { app: { databaseId: app }, workflowRun: run === undefined ? null : { databaseId: run[0], runAttempt: run[1] ?? 1, event: "pull_request", workflow: { databaseId: run[2] ?? 1 } } },
});
const status = (context: string, state: string) => ({ __typename: "StatusContext", context, state });
const workflowRun = (id: number, state: "completed" | "queued" = "completed", attempt = 1, workflow = 1) =>
  ({ id, run_attempt: attempt, workflow_id: workflow, event: "pull_request", status: state });

/** `runs` and `jobs` are pages. `then` is what a second full read answers. */
type Commit = Readonly<{ contexts?: readonly unknown[][]; runs?: readonly unknown[][]; merge?: readonly unknown[]; mergeMore?: boolean;
  jobs?: readonly number[][]; total?: number; counts?: readonly number[]; base?: string; refuse?: "runs" | "jobs"; cursor?: string; mergeable?: string; queue?: boolean;
  errors?: readonly Fields[]; head?: string; missingCommit?: boolean; then?: Commit; endless?: boolean }>;

function source(first: Commit): ReadinessSource {
  let reads = 0;
  let commit = first;
  return {
    query: ({ variables }) => {
      if (variables.after === null && reads++ > 0) commit = first.then ?? first;
      const { contexts = [[]], merge = [], mergeMore = false, mergeable = "MERGEABLE", queue = false, errors = [], head = "abc", cursor, endless = false, counts, base = "main" } = commit;
      const page = variables.after === null ? 0 : Number(variables.after);
      const pageInfo = { hasNextPage: endless || cursor !== undefined || page + 1 < contexts.length, endCursor: cursor ?? String(page + 1) };
      const rollup = { contexts: { totalCount: counts?.[page] ?? contexts.flat().length, pageInfo, nodes: contexts[page] ?? [] } };
      const pullRequest = { headRefOid: head, baseRefName: base, mergeable, isMergeQueueEnabled: queue,
        potentialMergeCommit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: mergeMore }, nodes: merge } } } };
      return Promise.resolve({ data: { repository: { pullRequest, object: commit.missingCommit ? null : { oid: variables.head, statusCheckRollup: rollup } } }, errors: [...errors], readAt: new Date(0) });
    },
    rest: (path) => {
      const jobs = path.includes("/jobs?");
      if (commit.refuse === (jobs ? "jobs" : "runs")) return Promise.resolve({ failure: "http-403" });
      const pages: readonly unknown[][] = jobs ? (commit.jobs ?? [[]]).map((ids) => ids.map((id) => ({ id }))) : commit.runs ?? [[]];
      const total_count = commit.total ?? pages.flat().length;
      const items = pages[Number(new URLSearchParams(path.split("?")[1]).get("page")) - 1] ?? [];
      return Promise.resolve({ body: { total_count, [jobs ? "jobs" : "workflow_runs"]: items } });
    },
  };
}
const judge = (commit: Commit, list: BranchChecks = CI) =>
  readReadinessChecks(source(commit), { owner: "trig-point", name: "cairn", number: 1, head: "abc", base: "main" }, list, OWN);
const named = async (commit: Commit, list: BranchChecks = CI) => {
  const answer = await judge(commit, list);
  return "checks" in answer ? [answer.answer, ...answer.checks.map((entry) => `${entry.name}: ${entry.answer}`)] : [answer.answer];
};

const OLD_PASS = check("ci-result", "SUCCESS", [1]);
const rows: readonly (readonly [string, Commit, string, BranchChecks?])[] = [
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
  ["a merge queue", { contexts: [[OLD_PASS]], queue: true }, "merge-queue"],
  ["a conflict", { contexts: [[OLD_PASS]], mergeable: "CONFLICTING" }, "conflict"],
  ["a merge state GitHub has not worked out", { contexts: [[OLD_PASS]], mergeable: "UNKNOWN" }, "not-read"],
  ["a list of required checks that was not read", { contexts: [[OLD_PASS]] }, "list-not-read", { failure: "http-403" }],
  ["a private repository that refuses single checks", { errors: [{ type: "FORBIDDEN", path: ["repository", "object", "statusCheckRollup", "contexts", "nodes", 0] }] }, "not-read"],
  ["a head that moved", { head: "def", contexts: [[OLD_PASS]] }, "not-read"],
  ["a branch that requires nothing", {}, "nothing-required", required()],
];
for (const [name, commit, answer, list] of rows) {
  void test(`CAI-7437: ${name}`, async () => assert.equal((await judge(commit, list)).answer, answer));
}

void test("CAI-7437: the ledger's own check is left out by name and app together", async () => {
  const commit: Commit = { contexts: [[OLD_PASS, check("Harborwall readiness", null, undefined, OWN)]], runs: [[workflowRun(1)]] };
  assert.deepEqual(await named(commit, required(["ci-result", ACTIONS], ["Harborwall readiness", null])), ["passed", "ci-result: passed"]);
  const other: Commit = { contexts: [[OLD_PASS, check("Harborwall readiness (trial)", "FAILURE", undefined, 5)]], runs: [[workflowRun(1)]] };
  assert.deepEqual(await named(other, required(["Harborwall readiness (trial)", 5])), ["failed", "Harborwall readiness (trial): failed"]);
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
