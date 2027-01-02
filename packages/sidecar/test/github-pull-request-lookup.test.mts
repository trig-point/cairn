import assert from "node:assert/strict";
import { LOCAL_SIGN_IN_HEADER } from "@cairn/contract";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GITHUB_PULL_REQUEST_PATH, githubPullRequestResponseSchema, type GitHubPullRequestResponse } from "@cairn/contract";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "@cairn/contract/config";
import { GITHUB_API_ORIGIN, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import type { OwnerAccess } from "../src/github-access.ts";
import { CHECK_VERDICTS, headChecksOf } from "../src/github-check-runs.ts";
import { createPullRequestLookUp } from "../src/github-pull-request-lookup.ts";
import { repositoryNames } from "../src/repository-names.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { allowsRepository } from "../src/tracked-work-read.ts";
import { VALID_TOKEN, startLocalSignInTestSidecar, localPageCredentials } from "./helpers.mts";

type Fields = Record<string, unknown>;
type Reply = { data: Fields; errors?: Fields[] };
/** Recorded from GitHub's GraphQL endpoint with this lookup's query: trig-point/cairn 251 merged, 264 open, a missing number and a missing repository. */
const captured = JSON.parse(readFileSync(new URL("./fixtures/github-pull-request-captured.json", import.meta.url), "utf8")) as Record<"merged" | "open" | "missingPullRequest" | "hiddenRepository", Reply>;

const READ_AT = "2026-12-22T12:00:00.000Z";
const TOKEN = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
const ready = (generation = "generation-1"): OwnerAccess => ({ kind: "ready", token: TOKEN, generation });
const MERGED = { repository: "trig-point/cairn", number: 251 };

const pullOf = (reply: Reply) => (reply.data.repository as { pullRequest: Fields }).pullRequest;
const commitOf = (reply: Reply) => (pullOf(reply).commits as { nodes: { commit: Fields }[] }).nodes[0]!.commit;
const rollupOf = (reply: Reply) => commitOf(reply).statusCheckRollup as { state: string; contexts: Fields };
/** The combined result GitHub gave for #1110 at 71a94eba: three guardrails runs failed there before a newer one passed. */
const replaced = JSON.parse(readFileSync(new URL("./fixtures/github-checks-replaced-captured.json", import.meta.url), "utf8")) as Fields;
type WorkflowRuns = { total_count: number; workflow_runs: Fields[] };
/** GitHub's REST answer for the same commit's workflow runs, shortened to the fields the reader takes. */
const replacedRuns = JSON.parse(readFileSync(new URL("./fixtures/github-workflow-runs-replaced-captured.json", import.meta.url), "utf8")) as WorkflowRuns;
const nodesOf = (reply: Reply) => rollupOf(reply).contexts.nodes as Fields[];
const changed = (change: (reply: Reply) => void, from: Reply = captured.merged): Reply => {
  const reply = structuredClone(from);
  change(reply);
  return reply;
};

function setup(options: {
  respond?: (count: number) => Response | Promise<Response>;
  access?: (owner: string) => OwnerAccess;
  allows?: (repository: string) => boolean;
  withoutReader?: boolean;
  clock?: { now: number };
} = {}) {
  const calls: string[] = [];
  const asked: string[] = [];
  const owners: string[] = [];
  const urls: string[] = [];
  const stopping = new AbortController();
  const clock = options.clock ?? { now: Date.parse(READ_AT) };
  const reader = new GitHubMergeReader({
    access: (owner) => { asked.push(owner); return Promise.resolve(options.access?.(owner) ?? ready()); },
    readyOwners: () => Promise.resolve(["trig-point", "second-owner"]),
    now: () => new Date(READ_AT),
    refreshIntervalMs: 3_600_000,
    fetchRequest: async (input, init) => {
      urls.push(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
      calls.push(typeof init?.body === "string" ? init.body : "");
      owners.push(new Headers(init?.headers).get("authorization") ?? "");
      return options.respond?.(calls.length) ?? Response.json(captured.merged);
    },
  });
  const lookUp = createPullRequestLookUp({
    reader: options.withoutReader === true ? undefined : reader,
    allows: options.allows ?? (() => true), stopping: stopping.signal, diagnostics: () => {}, now: () => clock.now,
  });
  const answer = async (request = MERGED) => githubPullRequestResponseSchema.parse((await lookUp(request))());
  return { reader, lookUp, answer, calls, urls, asked, owners, stopping };
}

const replying = (reply: Reply) => () => Response.json(reply);
const factsOf = async (reply: Reply, number = 251) => {
  const response = await setup({ respond: replying(reply) }).answer({ repository: "trig-point/cairn", number });
  return response.outcome === "read" ? response.pullRequest : response.reason;
};

void test("an open, a draft, a merged and a closed pull request answer with their facts, and only an open one is a draft", async () => {
  const draft = changed((reply) => { pullOf(reply).isDraft = true; }, captured.open);
  const closed = changed((reply) => { pullOf(reply).state = "CLOSED"; pullOf(reply).isDraft = true; });
  const mergedDraft = changed((reply) => { pullOf(reply).isDraft = true; });
  assert.deepEqual((await setup().answer()), { outcome: "read", readAt: READ_AT, pullRequest: {
    title: "CAI-6545: an operator ask stores the command it offers to run", state: "merged", reviewDecision: "none",
    // Test contract corrected because: the recorded commit holds two guardrails runs, and only the newer one counts.
    checks: { state: "passed", counts: { passed: 21, failed: 0, skipped: 5, running: 0 } },
  } });
  // Test contract corrected because: the recorded commit's checks have finished since, so seven are set running again here; one of them is a replaced run.
  const running = changed((reply) => {
    for (const node of nodesOf(reply).filter((each) => each.conclusion === "SUCCESS").slice(0, 7)) Object.assign(node, { status: "IN_PROGRESS", conclusion: null });
  }, captured.open);
  const open = await factsOf(running, 264);
  assert.deepEqual(typeof open === "string" ? open : [open.state, open.checks], ["open", { state: "running", counts: { passed: 14, failed: 0, skipped: 5, running: 6 } }]);
  const states = [];
  for (const [reply, number] of [[draft, 264], [closed, 251], [mergedDraft, 251]] as const) {
    const facts = await factsOf(reply, number);
    states.push(typeof facts === "string" ? facts : facts.state);
  }
  assert.deepEqual(states, ["draft", "closed", "merged"]);
});

void test("the review decision keeps review required, and no decision is none", async () => {
  const decisions = [];
  for (const decision of [null, "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", "SOMETHING_NEW"]) {
    const facts = await factsOf(changed((reply) => { pullOf(reply).reviewDecision = decision; }));
    decisions.push(typeof facts === "string" ? facts : facts.reviewDecision);
  }
  assert.deepEqual(decisions, ["none", "approved", "changes-requested", "review-required", "failed"]);
});

void test("the check table holds every check run and status value GitHub has", () => {
  assert.deepEqual({ ...CHECK_VERDICTS }, {
    SUCCESS: "passed", FAILURE: "failed", ERROR: "failed", TIMED_OUT: "failed", CANCELLED: "failed", ACTION_REQUIRED: "failed",
    STARTUP_FAILURE: "failed", STALE: "failed", NEUTRAL: "skipped", SKIPPED: "skipped", PENDING: "running", EXPECTED: "running",
    QUEUED: "running", IN_PROGRESS: "running", WAITING: "running", REQUESTED: "running", COMPLETED: "running",
  });
});

// Test contract corrected because: CAI-7366 reads the checks themselves, not GitHub's counts and combined state.
void test("checks that cannot be read are unknown, a cut-off list has no counts, and the rest of the reply stands", async () => {
  const rows: readonly (readonly [string, Reply, unknown])[] = [
    ["no rollup", changed((reply) => { commitOf(reply).statusCheckRollup = null; }), { state: "none" }],
    ["another head commit", changed((reply) => { commitOf(reply).oid = "a".repeat(40); }), { state: "unknown" }],
    ["an unknown check state", changed((reply) => { nodesOf(reply)[0]!.conclusion = "SOMETHING_NEW"; }), { state: "unknown" }],
    ["a rollup the key cannot read", changed((reply) => {
      commitOf(reply).statusCheckRollup = null;
      reply.errors = [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"] }];
    }), { state: "unknown" }],
    ["a cut-off list of successes", changed((reply) => { rollupOf(reply).contexts.totalCount = 101; }), { state: "passed" }],
    ["a cut-off list with a failure", changed((reply) => { rollupOf(reply).contexts.totalCount = 101; rollupOf(reply).state = "FAILURE"; }), { state: "unknown" }],
    ["no list", changed((reply) => { delete rollupOf(reply).contexts.nodes; }), { state: "unknown" }],
  ];
  const got = [];
  for (const [name, reply] of rows) {
    const facts = await factsOf(reply);
    got.push([name, typeof facts === "string" ? facts : facts.checks, typeof facts === "string" ? facts : facts.state]);
  }
  assert.deepEqual(got, rows.map(([name, , checks]) => [name, checks, "merged"]));
});

void test("only the newest run of each check decides the state and the counts", () => {
  const run = (conclusion: string | null, id: number, over: { name?: string; workflow?: string; attempt?: number; app?: string; event?: string; bare?: boolean } = {}) => ({
    __typename: "CheckRun", name: over.name ?? "guardrails", status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
    checkSuite: { app: { slug: over.app ?? "github-actions" },
      workflowRun: over.bare === true ? null : { databaseId: id, runAttempt: over.attempt ?? 1, event: over.event ?? "pull_request", workflow: { id: over.workflow ?? "W1" } } },
  });
  const read = (nodes: unknown[]) => {
    const checks = headChecksOf({ state: "FAILURE", contexts: { totalCount: nodes.length, nodes } });
    return "counts" in checks && checks.counts !== undefined ? [checks.state, checks.counts.passed, checks.counts.failed, checks.counts.running] : [checks.state];
  };
  const rows: readonly (readonly [string, unknown[], unknown])[] = [
    ["red then green", [run("FAILURE", 1), run("SUCCESS", 2)], ["passed", 1, 0, 0]],
    ["green then red", [run("SUCCESS", 1), run("FAILURE", 2)], ["failed", 0, 1, 0]],
    ["a later attempt of one run", [run("FAILURE", 1), run("SUCCESS", 1, { attempt: 2 })], ["passed", 1, 0, 0]],
    ["red in another workflow of the same name", [run("FAILURE", 1, { workflow: "W2" }), run("SUCCESS", 2)], ["failed", 1, 1, 0]],
    ["only the event differs", [run("FAILURE", 1, { event: "push" }), run("SUCCESS", 2)], ["failed", 1, 1, 0]],
    // Test contract corrected because: CAI-7633 lets the newest run of a workflow decide, so an older run's other job no longer counts.
    ["a job only the replaced run has", [run("FAILURE", 1, { name: "lint" }), run("SUCCESS", 2)], ["passed", 1, 0, 0]],
    ["two names in one run", [run("FAILURE", 2, { name: "lint" }), run("SUCCESS", 2)], ["failed", 1, 1, 0]],
    ["a job the later attempt left alone", [run("FAILURE", 1, { name: "lint" }), run("SUCCESS", 1, { attempt: 2 })], ["failed", 1, 1, 0]],
    ["only the app differs", [run("FAILURE", 1, { app: "other" }), run("SUCCESS", 2)], ["failed", 1, 1, 0]],
    ["two jobs of one name in one attempt", [run("FAILURE", 2), run("SUCCESS", 2)], ["failed", 1, 1, 0]],
    ["the newest still running", [run("FAILURE", 1), run(null, 2)], ["running", 0, 0, 1]],
    ["another app and no workflow run", [run("FAILURE", 1, { bare: true }), run("SUCCESS", 2, { bare: true }), run("SUCCESS", 3, { app: "other" })], ["failed", 2, 1, 0]],
    ["a commit status", [{ __typename: "StatusContext", context: "proof", state: "ERROR" }, run("SUCCESS", 1)], ["failed", 1, 1, 0]],
    ["no contexts", [], ["none"]],
  ];
  assert.deepEqual(rows.map(([name, nodes]) => [name, read(nodes)]), rows.map(([name, , expected]) => [name, expected]));
});

void test("the hover card of a pull request whose red check was repaired shows no failed check", async () => {
  const facts = await factsOf(changed((reply) => { commitOf(reply).statusCheckRollup = replaced.statusCheckRollup; }));
  assert.deepEqual(typeof facts === "string" ? facts : facts.checks, { state: "passed", counts: { passed: 16, failed: 0, skipped: 7, running: 0 } });
});

void test("the hover card shows the combined state and counts where GitHub refuses the key each check", async () => {
  // Built from GitHub's words for a private repository: every node null, each with its own refusal.
  const refusal = { type: "FORBIDDEN", message: "Resource not accessible by personal access token",
    path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0] };
  const counted = { state: "passed", counts: { passed: 22, failed: 0, skipped: 5, running: 0 } };
  const rows: readonly (readonly [string, readonly Fields[], unknown, ((contexts: Fields) => void)?])[] = [
    ["only refusals", [refusal], counted],
    ["another error beside them", [refusal, { type: "INTERNAL", path: refusal.path.slice(0, 7) }], { state: "unknown" }],
    ["another error type at the same path", [{ ...refusal, type: "INTERNAL" }], { state: "unknown" }],
    ["a refusal of the whole combined result", [{ ...refusal, path: refusal.path.slice(0, 7) }], { state: "unknown" }],
    ["counts that do not add up", [refusal], { state: "passed" }, (contexts) => { contexts.totalCount = 28; }],
    ["no counts", [refusal], { state: "passed" }, (contexts) => { delete contexts.checkRunCountsByState; }],
    ["an unknown count state", [refusal], { state: "unknown" }, (contexts) => { contexts.statusContextCountsByState = [{ state: "SOMETHING_NEW", count: 0 }]; }],
  ];
  const got = [];
  for (const [name, errors, , change] of rows) {
    const facts = await factsOf(changed((reply) => {
      rollupOf(reply).contexts.nodes = nodesOf(reply).map(() => null);
      change?.(rollupOf(reply).contexts);
      reply.errors = [...errors];
    }));
    got.push([name, typeof facts === "string" ? facts : facts.checks]);
  }
  assert.deepEqual(got, rows.map(([name, , checks]) => [name, checks]));
});

void test("where GitHub refuses each check, the newest run of each workflow decides a counted failure", async () => {
  // Built from GitHub's words for a private repository: the counts still hold the three replaced guardrails runs.
  const refused = (statuses: readonly Fields[] = [], running = 0) => changed((reply) => {
    commitOf(reply).statusCheckRollup = { state: "FAILURE", contexts: { totalCount: 28 + running, nodes: [null],
      checkRunCountsByState: [{ state: "SUCCESS", count: 25 }, { state: "FAILURE", count: 3 }, { state: "IN_PROGRESS", count: running }], statusContextCountsByState: statuses } };
    reply.errors = [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0] }];
  });
  const answeredWith = (change: (runs: WorkflowRuns) => void = () => {}) => () => {
    const runs = structuredClone(replacedRuns);
    change(runs);
    return Response.json(runs);
  };
  const newest = (over: Fields) => answeredWith((runs) => { Object.assign(runs.workflow_runs[0]!, over); });
  const answered = answeredWith();
  const passedOnly = (change: (runs: WorkflowRuns) => void = () => {}) => answeredWith((runs) => {
    runs.workflow_runs = runs.workflow_runs.filter((run) => run.conclusion === "success");
    runs.total_count = runs.workflow_runs.length;
    change(runs);
  });
  const forbidden = () => new Response("{}", { status: 403 });
  const failed = { state: "failed", counts: { passed: 25, failed: 3, skipped: 0, running: 0 } };
  const rows: readonly (readonly [string, () => Response, unknown, Reply?])[] = [
    ["every newest run passed", answered, { state: "passed" }],
    ["a newer run is going", newest({ status: "in_progress", conclusion: null }), { state: "running" }],
    ["a newer run is waiting to start", newest({ status: "pending", conclusion: null }), { state: "running" }],
    ["the newest run failed", newest({ conclusion: "failure" }), failed],
    ["a later attempt passed", passedOnly((runs) => { runs.workflow_runs[0]!.run_attempt = 2; }), { state: "passed" }],
    ["no replaced run explains the failures", passedOnly(), failed],
    ["no Actions run on the commit", () => Response.json({ total_count: 0, workflow_runs: [] }), failed],
    ["a failing commit status", answered, { state: "failed" }, refused([{ state: "ERROR", count: 1 }])],
    ["the key may not read runs", forbidden, failed],
    ["the key may not read runs while a check runs", forbidden, { state: "running" }, refused([], 2)],
    ["runs beyond the page", answeredWith((runs) => { runs.total_count = 101; }), failed],
    ["an answer that is not JSON", () => new Response("<html>"), failed],
  ];
  const got = [];
  for (const [name, runs, , reply = refused()] of rows) {
    const lookup = setup({ respond: (count) => (count === 1 ? Response.json(reply) : runs()) });
    const response = await lookup.answer();
    got.push([name, response.outcome === "read" ? response.pullRequest.checks : response.reason]);
  }
  assert.deepEqual(got, rows.map(([name, , checks]) => [name, checks]));
  const clock = { now: 0 };
  const lookup = setup({ clock, respond: (count) => count % 2 === 1 ? Response.json(refused())
    : count === 2 ? newest({ status: "in_progress", conclusion: null })() : answered() });
  const first = await lookup.answer();
  const head = commitOf(captured.merged).oid as string;
  assert.deepEqual(lookup.urls.slice(1), [`${GITHUB_API_ORIGIN}/repos/trig-point/cairn/actions/runs?head_sha=${head}&per_page=100`]);
  assert.equal(first.outcome === "read" && first.pullRequest.checks.state, "running");
  clock.now += 60_000;
  const next = await lookup.answer();
  assert.equal(next.outcome === "read" && next.pullRequest.checks.state, "passed");
});

void test("a job the newer run has not created yet does not leave the replaced run's failure", () => {
  const run = (name: string, id: number, conclusion: string | null) => ({
    __typename: "CheckRun", name, status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion,
    checkSuite: { app: { slug: "github-actions" }, workflowRun: { databaseId: id, runAttempt: 1, event: "pull_request", workflow: { id: "W1" } } },
  });
  const nodes = [run("route", 1, "CANCELLED"), run("ci-result", 1, "FAILURE"), run("route", 2, null)];
  assert.deepEqual(headChecksOf({ state: "FAILURE", contexts: { totalCount: nodes.length, nodes } }),
    { state: "running", counts: { passed: 0, failed: 0, skipped: 0, running: 1 }, activity: "running", wakeResult: "unknown" });
});

void test("each way GitHub or the vault can refuse has its own reason", async () => {
  const limited = () => new Response("{}", { status: 403, headers: { "retry-after": "30" } });
  const rows: readonly (readonly [string, Parameters<typeof setup>[0], string])[] = [
    ["a hidden repository", { respond: replying(captured.hiddenRepository) }, "no-access"],
    ["a rejected key", { respond: () => new Response("{}", { status: 401 }) }, "no-access"],
    ["a forbidden answer", { respond: () => new Response("{}", { status: 403 }) }, "no-access"],
    ["a denied key", { access: () => ({ kind: "no-access", reason: "denied" }) }, "no-access"],
    ["an unreadable vault", { access: () => ({ kind: "unreadable" }) }, "failed"],
    ["a key not yet checked", { access: () => ({ kind: "unchecked" }) }, "failed"],
    ["a missing pull request", { respond: replying(captured.missingPullRequest) }, "not-found"],
    ["a rate limit", { respond: limited }, "quota"],
    ["a renamed repository", { respond: replying(changed((reply) => { (reply.data.repository as Fields).nameWithOwner = "trig-point/renamed"; })) }, "failed"],
    ["another number", { respond: replying(changed((reply) => { pullOf(reply).number = 252; })) }, "failed"],
    ["no network", { respond: () => Promise.reject(new Error("offline")) }, "failed"],
    ["a malformed reply", { respond: () => new Response("<html>") }, "failed"],
  ];
  const got = [];
  for (const [name, options] of rows) {
    const response = await setup(options).answer();
    got.push([name, response.outcome === "refused" ? response.reason : response.outcome]);
  }
  assert.deepEqual(got, rows.map(([name, , reason]) => [name, reason]));
});

void test("a repository that is not allowed is refused before its key is read or GitHub is called", async () => {
  const lookup = setup({ allows: () => false });
  assert.deepEqual(await lookup.answer(), { outcome: "refused", reason: "not-connected" });
  assert.deepEqual([lookup.asked, lookup.calls], [[], []]);
});

void test("a host with no GitHub reader, or one stopping, answers unavailable", async () => {
  const none = setup({ withoutReader: true });
  const stopped = setup();
  stopped.stopping.abort();
  const unavailable = { outcome: "refused", reason: "unavailable" };
  assert.deepEqual([await none.answer(), await stopped.answer(), stopped.asked, stopped.calls], [unavailable, unavailable, [], []]);
});

void test("an owner with no saved key is refused and no other owner's key is read or used", async () => {
  const lookup = setup({ access: (owner) => (owner === "trig-point" ? { kind: "no-access", reason: "missing" } : ready()) });
  assert.deepEqual(await lookup.answer(), { outcome: "refused", reason: "no-access" });
  assert.deepEqual([lookup.asked, lookup.calls], [["trig-point"], []]);
});

void test("a repository GitHub hides from its owner's key is not tried with another owner's ready key", async () => {
  const lookup = setup({ respond: replying(captured.hiddenRepository) });
  assert.deepEqual(await lookup.answer(), { outcome: "refused", reason: "no-access" });
  assert.deepEqual([lookup.asked, lookup.calls.length], [["trig-point"], 1]);
});

void test("the key is read once per lookup, one answer is shared and kept, and a replaced key or a failure reads again", async () => {
  let generation = "generation-1";
  let failing = true;
  const clock = { now: 0 };
  const lookup = setup({ clock, access: () => ready(generation), respond: () => (failing ? new Response("{}", { status: 500 }) : Response.json(captured.merged)) });
  const seen: (readonly [string, number])[] = [];
  const ask = async () => { const reply = await lookup.answer(); seen.push([reply.outcome, lookup.calls.length]); };
  await ask();
  failing = false;
  await ask();
  clock.now += 59_999;
  await ask();
  clock.now += 1;
  await ask();
  generation = "generation-2";
  await ask();
  assert.deepEqual([seen, lookup.asked.length], [[["refused", 1], ["read", 2], ["read", 2], ["read", 3], ["read", 4]], 5]);
});

void test("a repository no longer allowed or a host that stops while GitHub answers shows no facts", async () => {
  const rows = [["not-connected"], ["unavailable"]] as const;
  for (const [reason] of rows) {
    let allowed = true;
    const lookup = setup({ allows: () => allowed });
    const settle = await lookup.lookUp(MERGED);
    if (reason === "not-connected") allowed = false;
    else lookup.stopping.abort();
    assert.deepEqual(settle(), { outcome: "refused", reason });
  }
});

void test("a key refusal gives way to a host that stops or a repository dropped while the key was read", async () => {
  const replies = [];
  for (const reason of ["not-connected", "unavailable"]) {
    let allowed = true;
    const lookup = setup({ allows: () => allowed, access: () => ({ kind: "no-access", reason: "missing" }) });
    const settle = await lookup.lookUp(MERGED);
    if (reason === "not-connected") allowed = false;
    else lookup.stopping.abort();
    replies.push(settle());
  }
  assert.deepEqual(replies, [{ outcome: "refused", reason: "not-connected" }, { outcome: "refused", reason: "unavailable" }]);
});

void test("with the status share spent a lookup still sends, and with its own share spent a merge read still runs", async () => {
  // Ten percent of 200 points is 20: status reads may use 4 of that, and lookups 2.
  const cheap = changed((reply) => { reply.data.rateLimit = { cost: 1, limit: 200, remaining: 190, resetAt: "2026-12-22T13:00:00Z" }; });
  const lookup = setup({ respond: (count) => Response.json(changed((reply) => { pullOf(reply).number = 246 + count; }, cheap)) });
  const spend = async () => "failure" in await lookup.reader.sendCall("trig-point", { query: "query Status { rateLimit { cost } }", variables: {} }, new AbortController().signal, "status");
  assert.deepEqual([await spend(), await spend(), await spend(), await spend(), await spend()], [false, false, false, false, true]);
  const reasons = [];
  for (const number of [251, 252, 253]) {
    const reply = await lookup.answer({ repository: "trig-point/cairn", number });
    reasons.push(reply.outcome === "refused" ? reply.reason : reply.outcome);
  }
  const before = lookup.calls.length;
  await lookup.reader.readMerges([{ connectionId: "github", externalId: "trig-point/cairn#251" }], new AbortController().signal);
  assert.deepEqual([reasons, before, lookup.calls[before]?.includes("query MergeReads")], [["read", "read", "quota"], 6, true]);
});

const roster = (...repositories: string[]): FleetReading =>
  ({ roster: repositories.map((githubRepo) => ({ nodeId: "box", message: { githubRepo } })), stamping: new Set(), notReporting: new Map() }) as unknown as FleetReading;

void test("a repository is refused again once its last agent leaves, though its answer was kept", async () => {
  let live = roster("Trig-Point/Cairn");
  const lookup = setup({ allows: (repository) => allowsRepository(repository, { fleet: () => live, tracked: () => undefined }) });
  const first = await lookup.answer();
  live = roster();
  const second = await lookup.answer();
  assert.deepEqual([first.outcome, second, lookup.calls.length], ["read", { outcome: "refused", reason: "not-connected" }, 1]);
});

void test("the route takes only a repository name and a pull request number", async (context) => {
  const asked: unknown[] = [];
  const reply: GitHubPullRequestResponse = { outcome: "refused", reason: "unavailable" };
  const handle = await startLocalSignInTestSidecar(context, {
    githubPullRequests: { lookUp: (request) => { asked.push(request); return Promise.resolve(() => reply); }, diagnostics: () => {} },
  });
  const { origin, signIn } = await localPageCredentials(handle.address.port, VALID_TOKEN);
  const url = origin + GITHUB_PULL_REQUEST_PATH;
  const post = (body: string): RequestInit => ({ method: "POST", headers: { [LOCAL_SIGN_IN_HEADER]: signIn, origin, "content-type": "application/json" }, body });
  const rows: readonly (readonly [string, unknown, number])[] = [
    ["a name and number", MERGED, 200],
    ["an address", { ...MERGED, repository: `${GITHUB_WEB_ORIGIN}/trig-point/cairn` }, 400],
    ["a number past GraphQL's Int", { ...MERGED, number: 2 ** 31 }, 400],
    ["an extra field", { ...MERGED, owner: "x" }, 400],
  ];
  const statuses = [];
  for (const [name, body] of rows) statuses.push([name, (await fetch(url, post(JSON.stringify(body)))).status]);
  assert.deepEqual(statuses, rows.map(([name, , status]) => [name, status]));
  assert.deepEqual(asked, [MERGED]);
});

void test("a lookup of a renamed repository asks by the present name under either name and refuses another number", async () => {
  const link = { githubId: 7, present: "new-owner/engine", first: "trig-point/cairn", names: ["trig-point/cairn", "new-owner/engine"] };
  const asked = async (repository: string, databaseId: number) => {
    const run = setup({ respond: replying(changed((reply) => { Object.assign(reply.data.repository as Fields, { nameWithOwner: "new-owner/engine", databaseId }); })) });
    run.reader.followRepositoryNames(() => repositoryNames([link]));
    const response = await run.answer({ repository, number: 251 });
    const { variables } = JSON.parse(run.calls[0]!) as { variables: Fields };
    return [run.asked[0], variables.name, response.outcome === "read" ? "read" : response.reason];
  };
  assert.deepEqual([await asked("trig-point/cairn", 7), await asked("new-owner/engine", 7), await asked("trig-point/cairn", 8)],
    [["new-owner", "engine", "read"], ["new-owner", "engine", "read"], ["new-owner", "engine", "failed"]]);
});

void test("an answer kept from before a rename was recorded is not reused after it", async () => {
  const run = setup();
  await run.answer();
  await run.answer();
  run.reader.followRepositoryNames(() => repositoryNames([{ githubId: 7, present: "trig-point/engine", first: "trig-point/cairn", names: ["trig-point/cairn", "trig-point/engine"] }]));
  await run.answer();
  assert.equal(run.calls.length, 2);
});
