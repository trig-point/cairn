import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GITHUB_PULL_REQUEST_PATH, githubPullRequestResponseSchema, LINEAR_WEB_ORIGIN, type GitHubPullRequestResponse } from "@cairn/contract";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "@cairn/contract/config";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import type { EvidenceRole, ExternalRef, RefreshScope, SourceSnapshot } from "@cairn/contract/tracked-work";
import type { OwnerAccess } from "../src/github-access.ts";
import { CHECK_VERDICTS, createPullRequestLookUp } from "../src/github-pull-request-lookup.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { newestConfirmed } from "../src/tracked-work-state.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { allowsRepository, type TrackedWorkAccess } from "../src/tracked-work-read.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { ALLOWED_ORIGIN, VALID_TOKEN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar } from "./helpers.mts";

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
  const stopping = new AbortController();
  const clock = options.clock ?? { now: Date.parse(READ_AT) };
  const reader = new GitHubMergeReader({
    access: (owner) => { asked.push(owner); return Promise.resolve(options.access?.(owner) ?? ready()); },
    readyOwners: () => Promise.resolve(["trig-point", "second-owner"]),
    now: () => new Date(READ_AT),
    refreshIntervalMs: 3_600_000,
    fetchRequest: async (_input, init) => {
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
  return { reader, lookUp, answer, calls, asked, owners, stopping };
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
    checks: { state: "passed", counts: { passed: 22, failed: 0, skipped: 5, running: 0 } },
  } });
  const open = await factsOf(captured.open, 264);
  assert.deepEqual(typeof open === "string" ? open : [open.state, open.checks], ["open", { state: "running", counts: { passed: 11, failed: 0, skipped: 5, running: 7 } }]);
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
    QUEUED: "running", IN_PROGRESS: "running", WAITING: "running", COMPLETED: "running",
  });
});

void test("checks that cannot be read are unknown, partial counts are left out, and the rest of the reply stands", async () => {
  const rows: readonly (readonly [string, Reply, unknown])[] = [
    ["no rollup", changed((reply) => { commitOf(reply).statusCheckRollup = null; }), { state: "none" }],
    ["another head commit", changed((reply) => { commitOf(reply).oid = "a".repeat(40); }), { state: "unknown" }],
    ["an unknown rollup state", changed((reply) => { rollupOf(reply).state = "SOMETHING_NEW"; }), { state: "unknown" }],
    ["an unknown count state", changed((reply) => { rollupOf(reply).contexts.statusContextCountsByState = [{ state: "SOMETHING_NEW", count: 0 }]; }), { state: "unknown" }],
    ["a rollup the key cannot read", changed((reply) => {
      commitOf(reply).statusCheckRollup = null;
      reply.errors = [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"] }];
    }), { state: "unknown" }],
    ["counts short of the total", changed((reply) => { rollupOf(reply).contexts.totalCount = 28; }), { state: "passed" }],
    ["no counts", changed((reply) => { delete rollupOf(reply).contexts.checkRunCountsByState; }), { state: "passed" }],
  ];
  const got = [];
  for (const [name, reply] of rows) {
    const facts = await factsOf(reply);
    got.push([name, typeof facts === "string" ? facts : facts.checks, typeof facts === "string" ? facts : facts.state]);
  }
  assert.deepEqual(got, rows.map(([name, , checks]) => [name, checks, "merged"]));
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

void test("with the status share spent a lookup is refused and a merge read still runs", async () => {
  // Ten percent of 100 points is 10, and status reads may use a fifth of that.
  const cheap = changed((reply) => { reply.data.rateLimit = { cost: 1, limit: 100, remaining: 90, resetAt: "2026-12-22T13:00:00Z" }; });
  const lookup = setup({ respond: (count) => Response.json(changed((reply) => { pullOf(reply).number = 250 + count; }, cheap)) });
  const reasons = [];
  for (const number of [251, 252, 253]) {
    const reply = await lookup.answer({ repository: "trig-point/cairn", number });
    reasons.push(reply.outcome === "refused" ? reply.reason : reply.outcome);
  }
  const before = lookup.calls.length;
  await lookup.reader.readMerges([{ connectionId: "github", externalId: "trig-point/cairn#251" }], new AbortController().signal);
  assert.deepEqual([reasons, before, lookup.calls[before]?.includes("query MergeReads")], [["read", "read", "quota"], 2, true]);
});

const ref = (externalId: string, connectionId = "linear"): ExternalRef => ({ connectionId, externalId });
const at = "2026-12-22T10:00:00.000Z";

/** A real store holding one tracked project; each row says what it stores there. */
function tracked(context: TestContext, stored: Readonly<{ keel?: string; savedKeel?: string; link?: string; projectAbsent?: boolean; reopened?: boolean }>, connections = ["linear"]) {
  const directory = mkdtempSync(join(tmpdir(), "pull-request-lookup-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"));
  assert.equal(opened.kind, "opened");
  if (opened.kind !== "opened") return assert.fail();
  const store = opened.store;
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const savedKeel = stored.savedKeel === undefined ? {} : { keelSource: { repository: stored.savedKeel, changeId: "change" } };
  assert.equal(store.register({ projectRef: ref("project-1"), words: "Ship", tier: "now", doneCheck: { kind: "merged-prs" }, ...savedKeel }).kind, "registered");
  const write = <Role extends EvidenceRole>(subject: ExternalRef, scope: RefreshScope & { role: Role }, snapshot: SourceSnapshot<Role> | null) => {
    const begun = store.beginRefresh(subject, scope, at);
    assert.equal(begun.kind, "begun");
    if (begun.kind !== "begun") return;
    const result = snapshot === null ? { outcome: "absent" as const, readAt: at, sourceChangedAt: null } : { outcome: "read" as const, snapshot, readAt: at, sourceChangedAt: at };
    assert.equal(store.commitRefresh(begun.ticket, result).kind, "accepted");
  };
  const keelSource = stored.keel === undefined ? {} : { keelSource: { repository: stored.keel, changeId: "change" } };
  write(ref("project-1"), { role: "project" }, { name: "Board", url: `${LINEAR_WEB_ORIGIN}/cairn/project/board`, ...keelSource });
  write(ref("project-1"), { role: "membership" }, { members: [{
    issueRef: ref("ISSUE-1"), presence: "present", identifier: "CAI-1", title: "One", url: `${LINEAR_WEB_ORIGIN}/cairn/issue/CAI-1`,
    teamId: "team", workflowStateId: "done", workflowStateName: "Done", category: stored.reopened === true ? "started" : "completed",
    priorityRank: 1, transitions: [], blockedBy: [], sourceChangedAt: at, completedAt: stored.reopened === true ? null : at,
  }] });
  // The store stamps each completion, and a link row counts only under the current one.
  const member = newestConfirmed(store.listObservations("membership", ref("project-1")))?.snapshot?.members[0];
  const completion = member?.presence === "present" ? member.completion : null;
  if (stored.link !== undefined && completion !== null) write(ref("ISSUE-1"), { role: "links", completion }, { links: [{ prRef: ref(stored.link, "github") }] });
  if (stored.projectAbsent === true) write(ref("project-1"), { role: "project" }, null);
  const access = { store: () => store, connections: connections.map((connectionId) => ({ connectionId })) } as unknown as TrackedWorkAccess;
  return () => access;
}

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

void test("a Keel source or a completed ticket's pull request link allows its repository, on a connected workspace and a present project only", (context) => {
  const allowed = (stored: Parameters<typeof tracked>[1], connections?: string[]) =>
    allowsRepository("trig-point/cairn", { fleet: () => roster(), tracked: tracked(context, stored, connections) });
  assert.deepEqual({
    keelOnly: allowed({ keel: "Trig-Point/Cairn" }),
    linkOnly: allowed({ link: "Trig-Point/Cairn#7" }),
    another: allowed({ keel: "trig-point/other", link: "trig-point/other#7" }),
    reopened: allowed({ link: "trig-point/cairn#7", reopened: true }),
    savedKeelAbsentProject: allowed({ savedKeel: "trig-point/cairn", projectAbsent: true }),
    savedKeel: allowed({ savedKeel: "trig-point/cairn" }),
    absentProject: allowed({ keel: "trig-point/cairn", link: "trig-point/cairn#7", projectAbsent: true }),
    removedConnection: allowed({ keel: "trig-point/cairn", link: "trig-point/cairn#7" }, []),
  }, { keelOnly: true, linkOnly: true, another: false, reopened: false, savedKeelAbsentProject: false, savedKeel: true, absentProject: false, removedConnection: false });
});

const post = (body: string): RequestInit =>
  ({ method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}`, origin: ALLOWED_ORIGIN, "content-type": "application/json" }, body });

void test("the route takes only a repository name and a pull request number", async (context) => {
  const asked: unknown[] = [];
  const reply: GitHubPullRequestResponse = { outcome: "refused", reason: "unavailable" };
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), {
    githubPullRequests: { lookUp: (request) => { asked.push(request); return Promise.resolve(() => reply); }, diagnostics: () => {} },
  });
  context.after(() => closeTestSidecar(handle));
  const url = `http://${handle.address.host}:${handle.address.port}${GITHUB_PULL_REQUEST_PATH}`;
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
