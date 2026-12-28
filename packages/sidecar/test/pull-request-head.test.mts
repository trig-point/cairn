import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PullRequestAgentResultMessage } from "@cairn/contract";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope } from "@cairn/contract/tracked-work";
import { createOpenPullRequestFind, findPullRequestAgent, type FindOpenPullRequest } from "../src/pull-request-head.ts";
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
  return found.kind === "found" ? found.pull.number : found.kind === "none" ? "none" : found.reason;
};

void test("one commit is told apart by the base branch, and each ask reads GitHub again", async () => {
  const open: Record<string, Row[]> = { main: [row(1)], release: [row(3, "b".repeat(40))] };
  const find = github((base) => page(open[base]!));
  assert.deepEqual([await foundNumber(find), await foundNumber(find, "release")], [1, "none"]);
  open.release = [row(2)];
  assert.equal(await foundNumber(find, "release"), 2);
});

void test("an incomplete list is not known, never no pull request", async () => {
  assert.equal(await foundNumber(github((_base, after) => after === null ? page([], "two") : page([row(7)]))), 7);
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
  const commit = (subject: ExternalRef, scope: RefreshScope, snapshot: object) => {
    const begun = store.beginRefresh(subject, scope, at(0));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: at(0), sourceChangedAt: null, outcome: "read", snapshot } as never).kind, "accepted");
  };
  assert.equal(store.register({ projectRef, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  commit(projectRef, { role: "membership" }, { members: [{ issueRef, presence: "present", identifier: "CAI-1", title: "t",
    url: `${new URL(LINEAR_GRAPHQL_ENDPOINT).origin}/cai/issue/CAI-1`, teamId: "team", workflowStateId: "s", workflowStateName: "In Progress",
    category: "started", priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: at(0), completedAt: null }] });
  commit(issueRef, { role: "open-links" }, { links: [] });
  return store;
}

void test("links read before the pull request opened give not known, not nobody", async (context) => {
  const store = linked(context);
  const asked: number[] = [];
  const nobody: PullRequestAgentResultMessage["result"] = { kind: "answer", repository: REPOSITORY, state: "nobody", agents: [] };
  const answer = async (openedAt: string) => {
    const result = await findPullRequestAgent({ tracked: () => store, find: () => Promise.resolve({ kind: "found", pull: { number: 5, headOid: HEAD, openedAt } }),
      agents: { dispatch: ({ number }) => { asked.push(number); return Promise.resolve(nobody); } } },
    { type: "pull-request-agent.find", requestId: "r", repository: REPOSITORY, headOid: HEAD, baseBranch: "main" }, "m1");
    assert.ok(result.kind === "answer");
    return [result.state, result.number];
  };
  assert.deepEqual([await answer(at(-1)), await answer(at(1))], [["nobody", 5], ["not-known", 5]]);
  assert.deepEqual(asked, [5, 5]);
});
