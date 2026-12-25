import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope } from "@cairn/contract/tracked-work";
import { FeedConsumer, type DaemonFeedSource, type FeedEventListener, type FeedSourceLifecycle, type RawAgentSnapshot } from "../src/feed/index.ts";
import { reviewPullRequestsByTicket, startReviewStamps } from "../src/tracked-work-review-stamp.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const at = (epoch: number) => new Date(epoch).toISOString();
const PROJECT: ExternalRef = { connectionId: "linear", externalId: "board" };
const ISSUE: ExternalRef = { connectionId: "linear", externalId: "id-CAI-1" };
const PR: ExternalRef = { connectionId: "github", externalId: "trig-point/cairn#798" };

/** A tracked project with one started ticket, CAI-1, linked to pull request 798. */
function tracked(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "tracked-work-review-stamp-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"), { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
  assert.ok(opened.kind === "opened");
  const { store } = opened;
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object, readAt = NOW) => {
    const begun = store.beginRefresh(subject, scope, at(readAt));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: at(readAt), sourceChangedAt: null, ...result } as never).kind, "accepted");
  };
  assert.equal(store.register({ projectRef: PROJECT, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  commit(PROJECT, { role: "membership" }, { outcome: "read", snapshot: { members: [{ issueRef: ISSUE, presence: "present", identifier: "CAI-1", title: "one",
    url: `${LINEAR}/cai/issue/CAI-1`, teamId: "team", workflowStateId: "s", workflowStateName: "In Review", category: "started", priorityRank: null,
    transitions: [], blockedBy: [], sourceChangedAt: at(NOW), completedAt: null }] } });
  commit(ISSUE, { role: "open-links" }, { outcome: "read", snapshot: { links: [{ prRef: PR }] } });
  const pullRequest = (state: "open" | "closed" | "merged", { draft = false, readAt = NOW } = {}) => commit(PR, { role: "pr-status" },
    { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state, draft, checks: "passed", headOid: "a".repeat(40) } }, readAt);
  return { store, pullRequest };
}

void test("only an open, non-draft pull request with a recent status read names a ticket in review", async (context) => {
  const MINUTE = 60_000;
  const cases: Readonly<Record<string, readonly [(run: ReturnType<typeof tracked>) => void, number, readonly (readonly [string, number])[]]>> = {
    "open": [(run) => run.pullRequest("open"), 10 * MINUTE, [["CAI-1", 798]]],
    "merged": [(run) => run.pullRequest("merged"), 0, []],
    "closed": [(run) => run.pullRequest("closed"), 0, []],
    "draft": [(run) => run.pullRequest("open", { draft: true }), 0, []],
    "never read": [() => undefined, 0, []],
    "read too long ago": [(run) => run.pullRequest("open"), 10 * MINUTE + 1, []],
  };
  for (const [name, [arrange, age, expected]] of Object.entries(cases)) await context.test(name, (inner) => {
    const run = tracked(inner);
    arrange(run);
    assert.deepEqual([...reviewPullRequestsByTicket(run.store, NOW + age)], expected);
  });
});

void test("the lane's row is sent again when its pull request opens and when it merges, and no other role is labelled", (context) => {
  const run = tracked(context);
  let emit: FeedEventListener | undefined;
  let lifecycle: FeedSourceLifecycle | undefined;
  const source: DaemonFeedSource = { nodeId: "node", subscribe: (listener, opened) => { emit = listener; lifecycle = opened; return () => undefined; } };
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  context.after(() => consumer.close());
  const seen: (readonly [string, number | undefined])[] = [];
  consumer.subscribe(({ message }) => { if (message.type === "agent.state") seen.push([message.name, message.reviewPullRequest]); });
  lifecycle!.open();
  const agent = (name: string, role: "lane" | "orchestrator"): RawAgentSnapshot => ({ terminal_id: `terminal-${name}`, agent_status: "idle", agent: "claude", name,
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: `session-${name}` }, pane_id: `pane-${name}`, workspace_id: "workspace", role, lane_ticket: "CAI-1" });
  emit!({ event: "agent.list", agents: [agent("builder", "lane"), agent("lead", "orchestrator")] });
  seen.length = 0;

  let tick: (() => void) | undefined;
  let stopped = false;
  run.pullRequest("open");
  const stop = startReviewStamps({ store: () => run.store, feed: consumer, now: () => NOW, onError: assert.ifError,
    timer: (callback) => { tick = callback; return () => { stopped = true; }; } });
  assert.deepEqual(seen.splice(0), [["builder", 798]]);
  tick!();
  assert.deepEqual(seen.splice(0), []);
  run.pullRequest("merged");
  tick!();
  assert.deepEqual(seen.splice(0), [["builder", undefined]]);
  stop();
  assert.equal(stopped, true);
});

void test("a store that can't be read clears the labels", () => {
  const answers: ReadonlyMap<string, number>[] = [];
  const errors: unknown[] = [];
  startReviewStamps({ store: () => { throw new Error("closed"); }, feed: { setReviewPullRequests: (next) => answers.push(next) },
    timer: () => () => undefined, onError: (error) => errors.push(error) });
  assert.deepEqual([answers.map((answer) => answer.size), errors.length], [[0], 1]);
});
