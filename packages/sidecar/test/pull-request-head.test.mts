import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PullRequestAgentResultMessage } from "@cairn/contract";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope } from "@cairn/contract/tracked-work";
import { createOpenPullRequestFind, findPullRequestAgent, type FindOpenPullRequest } from "../src/pull-request-head.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

type Row = { number: number; headRefOid: string; createdAt: string };
const REPOSITORY = "trig-point/cairn";
const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const at = (offset: number) => new Date(NOW + offset).toISOString();
const row = (number: number, headRefOid = HEAD): Row => ({ number, headRefOid, createdAt: at(0) });

type Sent = Readonly<{ data: unknown; errors: Record<string, unknown>[] }> | Readonly<{ failure: string }>;
const page = (nodes: Row[], next: string | null = null, errors: Record<string, unknown>[] = []): Sent => ({ errors, data: { repository: {
  nameWithOwner: REPOSITORY, databaseId: 1, pullRequests: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } });

function github(reply: (base: string, after: string | null) => Sent) {
  return createOpenPullRequestFind({ allows: () => true, stopping: new AbortController().signal, diagnostics: () => {}, reader: {
    keyFor: () => Promise.resolve({ kind: "ready", token: "t", generation: "1" }),
    sendCall: (_owner: string, call: { variables: { base: string; after: string | null } }) => Promise.resolve(reply(call.variables.base, call.variables.after)),
  } as never });
}

const foundNumber = async (find: FindOpenPullRequest, base = "main") => {
  const found = await find(REPOSITORY, HEAD.toUpperCase(), base);
  return found.kind === "found" ? found.pulls.map(({ number }) => number).join() : found.kind === "none" ? "none" : found.reason;
};

void test("one commit is told apart by the base branch, and each ask reads GitHub again", async () => {
  const open = new Map<string, Row[]>([["main", [row(1)]], ["release", [row(3, "b".repeat(40))]]]);
  const find = github((base) => page(open.get(base)!));
  assert.deepEqual([await foundNumber(find), await foundNumber(find, "release")], ["1", "none"]);
  open.set("release", [row(2)]);
  assert.equal(await foundNumber(find, "release"), "2");
});

void test("an incomplete list is not known, never no pull request", async () => {
  assert.equal(await foundNumber(github((_base, after) => after === null ? page([row(6)], "two") : page([row(7)]))), "6,7");
  assert.equal(await foundNumber(github(() => page([], "more"))), "more than 500 open pull requests go into main");
  assert.equal(await foundNumber(github(() => page([], null, [{ type: "OTHER", path: ["repository"] }]))), "GitHub was not read (failed)");
  assert.equal(await foundNumber(github(() => ({ failure: "http-502" }))), "GitHub was not read (failed)");
});

/** One open ticket whose links were read at NOW. */
function linked(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "pull-request-head-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"), { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
  assert.ok(opened.kind === "opened");
  const { store } = opened;
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const projectRef: ExternalRef = { connectionId: "linear", externalId: "board" };
  const issueRef: ExternalRef = { connectionId: "linear", externalId: "id-1" };
  const commit = (subject: ExternalRef, scope: RefreshScope, snapshot: object, startedAt = 0, readAt = 0) => {
    const begun = store.beginRefresh(subject, scope, at(startedAt));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: at(readAt), sourceChangedAt: null, outcome: "read", snapshot } as never).kind, "accepted");
  };
  assert.equal(store.register({ projectRef, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  const member = (key: string, externalId: string, category = "started") => ({ issueRef: { connectionId: "linear", externalId }, presence: "present", identifier: key, title: "t",
    url: `${new URL(LINEAR_GRAPHQL_ENDPOINT).origin}/cai/issue/${key}`, teamId: "team", workflowStateId: "s", workflowStateName: "In Progress",
    category, priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: at(0), completedAt: category === "completed" ? at(0) : null });
  commit(projectRef, { role: "membership" }, { members: [member("CAI-1", "id-1"), member("CAI-2", "id-2"), member("CAI-3", "id-3", "completed"), member("CAI-4", "id-4", "backlog")] });
  commit(issueRef, { role: "open-links" }, { links: [] });
  return Object.assign(store, { commit, member });
}

const nobody: PullRequestAgentResultMessage["result"] = { kind: "answer", repository: REPOSITORY, state: "nobody", agents: [] };
const lane = (name: string, ticket: string | undefined, more: object = {}) => ({ nodeId: "m1", message: { name, agentName: name, role: "lane",
  ...ticket === undefined ? {} : { ticket: { status: "known", key: ticket } }, ...more } });

async function askResult(tracked: { store(): TrackedWorkStore | undefined } | undefined, lanes: ReturnType<typeof lane>[], { openedAt = at(-1), numbers = [5], answers = {} }:
  { openedAt?: string; numbers?: number[]; answers?: Record<number, PullRequestAgentResultMessage["result"]> } = {}) {
  const result = await findPullRequestAgent({ tracked: () => tracked,
    fleet: () => ({ roster: lanes as unknown as FleetReading["roster"], stamping: new Set(["m1"]), notReporting: new Map() }),
    find: () => Promise.resolve({ kind: "found", pulls: numbers.map((number) => ({ number, headOid: HEAD, openedAt })) }),
    agents: { dispatch: ({ number }) => Promise.resolve(answers[number] ?? nobody) } },
  { type: "pull-request-agent.find", requestId: "r", repository: REPOSITORY, headOid: HEAD, baseBranch: "main" }, "m1");
  assert.ok(result.kind === "answer");
  return result;
}

async function ask(...args: Parameters<typeof askResult>) {
  const result = await askResult(...args);
  return [result.state, result.number, result.reason, result.agents[0]?.name];
}

void test("an unread ticket makes saved authors incomplete when a lane may still work", async context => {
  const store = linked(context);
  const answer = await askResult({ store: () => store }, [lane("early", "CAI-2")], {
    answers: { 5: { ...nobody, authorship: { kind: "complete", companies: ["anthropic"] } } },
  });
  assert.deepEqual(answer.authorship, { kind: "incomplete", companies: ["anthropic"], reason: "a lane's ticket links were not read since the pull request opened" });
});

void test("only a running lane whose ticket the host has not seen through keeps nobody away", async (context) => {
  const store = linked(context);
  const board = { store: () => store };
  const free = ["nobody", 5, undefined, undefined];
  const unknown = (reason: string, lane: string) => ["not-known", 5, reason, lane];
  const stale = "a lane's ticket links were not read since the pull request opened";
  const unlisted = "a lane's ticket may be in a project whose tickets were never read";
  assert.deepEqual(await ask(board, [lane("seen", "CAI-1"), lane("review", undefined), lane("other", "CAI-2", { githubRepo: "owner/else" })]), free);
  assert.deepEqual(await ask(board, [lane("done", "CAI-3"), lane("parked", "CAI-4"), lane("off-board", "CAI-9")]), free);
  assert.deepEqual(await ask(undefined, [lane("plain", "CAI-2")]), free);
  assert.deepEqual(await ask(board, [lane("early", "CAI-2", { githubRepo: "Trig-Point/Cairn" })]),
    unknown(stale, "early"));
  assert.deepEqual(await ask(board, [lane("seen", "CAI-1")], { openedAt: at(1) }),
    unknown(stale, "seen"));
  assert.deepEqual(await ask({ store: () => undefined }, [lane("seen", "CAI-1")]), unknown("tickets are not read on the host", "seen"));
  assert.deepEqual(await ask(board, [{ ...lane("far", undefined), nodeId: "old" }]), unknown("a lane's ticket was not read", "far"));
  assert.equal(store.register({ projectRef: { connectionId: "linear", externalId: "unread" }, words: "new", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  assert.deepEqual(await ask(board, [lane("off-board", "CAI-9")]), unknown(unlisted, "off-board"));
});

void test("pull requests with one commit and base give nobody only when each has nobody", async () => {
  const worker: PullRequestAgentResultMessage["result"] = { kind: "answer", repository: REPOSITORY, state: "worker", agents: [] };
  assert.deepEqual(await ask(undefined, [], { numbers: [5, 6] }), ["nobody", 5, undefined, undefined]);
  assert.deepEqual(await ask(undefined, [], { numbers: [5, 6], answers: { 6: worker } }), ["worker", 6, undefined, undefined]);
  const unknown: PullRequestAgentResultMessage["result"] = { kind: "answer", repository: REPOSITORY, state: "not-known", agents: [] };
  assert.deepEqual(await ask(undefined, [], { numbers: [5, 6], answers: { 5: unknown, 6: worker } }), ["worker", 6, undefined, undefined]);
  assert.deepEqual(await ask(undefined, [], { numbers: [5, 6], answers: { 6: unknown } }), ["not-known", 6, undefined, undefined]);
});

void test("the ticket is found as the board finds it: counted projects, the newest read and earlier keys, and links that began after the opening", async (context) => {
  const store = linked(context);
  const board = { store: () => store };
  const found = async (key: string, openedAt = at(-1)) => (await ask(board, [lane("builder", key)], { openedAt }))[0];
  const project = (externalId: string) => {
    const registered = store.register({ projectRef: { connectionId: "linear", externalId }, words: externalId, tier: "now", doneCheck: { kind: "merged-prs" } });
    assert.ok(registered.kind === "registered");
    return store.item(registered.itemId)!;
  };
  const issue: ExternalRef = { connectionId: "linear", externalId: "id-2" };
  store.commit(issue, { role: "open-links" }, { links: [] }, 0, 10);
  // The read began before the opening and ended after it.
  assert.equal(await found("CAI-2", at(5)), "not-known");

  const later = project("later");
  const moved = { ...store.member("CAI-20", "id-2", "completed"), previousIdentifiers: ["CAI-2"] };
  const renamed = { ...store.member("CAI-30", "id-30"), previousIdentifiers: ["CAI-8"] };
  store.commit(later.projectRef, { role: "membership" }, { members: [moved, renamed] }, 1, 1);
  // A started ticket is found by the key it had, and its links were never read.
  assert.equal(await found("CAI-8"), "not-known");
  assert.deepEqual([await found("CAI-2", at(5)), await found("CAI-20", at(5))], ["nobody", "nobody"]);

  assert.equal(store.updateInputs(later.itemId, later.version, { abandoned: true }).kind, "updated");
  assert.equal(await found("CAI-2", at(5)), "not-known");

  const givenUp = project("never-read");
  assert.equal(store.updateInputs(givenUp.itemId, givenUp.version, { abandoned: true }).kind, "updated");
  assert.equal(await found("CAI-9"), "nobody");
});
