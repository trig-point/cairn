import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope } from "@cairn/contract/tracked-work";
import { FeedConsumer, type RawAgentSnapshot } from "../src/feed/index.ts";
import { ScriptedFeedSource } from "./kill-harness.mts";
import { reviewPullRequestReader, startReviewStamps } from "../src/tracked-work-review-stamp.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const at = (epoch: number) => new Date(epoch).toISOString();
const PROJECT: ExternalRef = { connectionId: "linear", externalId: "board" };
const ISSUE: ExternalRef = { connectionId: "linear", externalId: "id-CAI-1" };
const PR: ExternalRef = { connectionId: "github", externalId: "trig-point/cairn#798" };

const member = (key: string) => ({ issueRef: { connectionId: "linear", externalId: `id-${key}` }, presence: "present", identifier: key, title: key,
  url: `${LINEAR}/cai/issue/${key}`, teamId: "team", workflowStateId: "s", workflowStateName: "In Review", category: "started", priorityRank: null,
  transitions: [], blockedBy: [], sourceChangedAt: at(NOW), completedAt: null });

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
  commit(PROJECT, { role: "membership" }, { outcome: "read", snapshot: { members: [member("CAI-1")] } });
  commit(ISSUE, { role: "open-links" }, { outcome: "read", snapshot: { links: [{ prRef: PR }] } });
  const pullRequest = (state: "open" | "closed" | "merged", { draft = false, readAt = NOW } = {}) => commit(PR, { role: "pr-status" },
    { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state, draft, checks: "passed", headOid: "a".repeat(40) } }, readAt);
  const members = (project: ExternalRef, keys: readonly string[]) => {
    commit(project, { role: "membership" }, { outcome: "read", snapshot: { members: keys.map((key) => member(key)) } });
  };
  return { store, pullRequest, members, path: join(directory, "tracked-work.sqlite") };
}

void test("only an open pull request with a recent status read names a ticket in review", async (context) => {
  const MINUTE = 60_000;
  const cases: Readonly<Record<string, readonly [(run: ReturnType<typeof tracked>) => void, number, readonly (readonly [string, number])[]]>> = {
    "open": [(run) => run.pullRequest("open"), 10 * MINUTE, [["CAI-1", 798]]],
    "merged": [(run) => run.pullRequest("merged"), 0, []],
    "closed": [(run) => run.pullRequest("closed"), 0, []],
    "draft": [(run) => run.pullRequest("open", { draft: true }), 0, [["CAI-1", 798]]],
    "never read": [() => undefined, 0, []],
    "read too long ago": [(run) => run.pullRequest("open"), 10 * MINUTE + 1, []],
  };
  for (const [name, [arrange, age, expected]] of Object.entries(cases)) await context.test(name, (inner) => {
    const run = tracked(inner);
    arrange(run);
    assert.deepEqual([...reviewPullRequestReader()(run.store, NOW + age)], expected);
  });
});

void test("a project's membership is parsed again only after a new read of it, or from another store", (context) => {
  const run = tracked(context);
  const other: ExternalRef = { connectionId: "linear", externalId: "other" };
  const added = run.store.register({ projectRef: other, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.ok(added.kind === "registered");
  run.members(other, ["CAI-2"]);
  const parsed: string[] = [];
  const counted = (store: TrackedWorkStore) => {
    const read = store.readObservation.bind(store);
    store.readObservation = (subject, scope) => {
      if (scope.role === "membership") parsed.push(subject.externalId);
      return read(subject, scope);
    };
    return store;
  };
  const answer = reviewPullRequestReader();
  const store = counted(run.store);
  answer(store, NOW);
  assert.deepEqual(parsed.splice(0).sort(), ["board", "other"]);
  answer(store, NOW);
  assert.deepEqual(parsed.splice(0), []);
  run.members(other, ["CAI-2", "CAI-3"]);
  answer(store, NOW);
  assert.deepEqual(parsed.splice(0), ["other"]);
  assert.equal(run.store.remove(added.itemId).kind, "removed");
  answer(store, NOW);
  assert.equal(run.store.register({ projectRef: other, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  answer(store, NOW);
  assert.deepEqual(parsed.splice(0), ["other"]);
  const reopened = TrackedWorkStore.open(run.path, { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
  assert.ok(reopened.kind === "opened");
  answer(counted(reopened.store), NOW);
  // Closed here: the fixture's hook removes the folder, and Windows won't delete an open file.
  reopened.store.close();
  assert.deepEqual(parsed.splice(0).sort(), ["board", "other"]);
});

void test("the lane's row is sent again when its pull request opens and when it merges, and no other role is labelled", (context) => {
  const run = tracked(context);
  const source = new ScriptedFeedSource("node");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  context.after(() => consumer.close());
  const seen: (readonly [string, number | undefined])[] = [];
  consumer.subscribe(({ message }) => { if (message.type === "agent.state") seen.push([message.name, message.reviewPullRequest]); });
  source.open();
  const agent = (name: string, role: "lane" | "orchestrator"): RawAgentSnapshot => ({ terminal_id: `terminal-${name}`, agent_status: "idle", agent: "claude", name,
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: `session-${name}` }, pane_id: `pane-${name}`, workspace_id: "workspace", role, lane_ticket: "CAI-1" });
  source.list([agent("builder", "lane"), agent("lead", "orchestrator")]);
  seen.length = 0;

  let tick: (() => void) | undefined;
  let stopped = false;
  run.pullRequest("open");
  const stop = startReviewStamps({ store: () => run.store, feed: consumer, now: () => NOW, onError: assert.ifError,
    timer: (callback) => { tick = callback; return () => { stopped = true; }; } });
  assert.deepEqual(seen.splice(0), [["builder", 798]]);
  // A replay reads the roster, not the publish path, and must carry the label too.
  assert.deepEqual(consumer.getRoster().map(({ message }) => [message.name, message.reviewPullRequest]), [["builder", 798], ["lead", undefined]]);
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
