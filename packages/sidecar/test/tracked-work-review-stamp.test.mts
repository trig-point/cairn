import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope } from "@cairn/contract/tracked-work";
import { FeedConsumer, type RawAgentSnapshot } from "../src/feed/index.ts";
import { ScriptedFeedSource } from "./kill-harness.mts";
import { startReviewStamps } from "../src/tracked-work-review-stamp.ts";
import { PR_STATUS_MAX_AGE_MS } from "../src/tracked-work-limits.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const at = (epoch: number) => new Date(epoch).toISOString();
const PROJECT: ExternalRef = { connectionId: "linear", externalId: "board" };
const ISSUE: ExternalRef = { connectionId: "linear", externalId: "id-CAI-1" };
const PR: ExternalRef = { connectionId: "github", externalId: "trig-point/cairn#798" };

const member = (key: string, category = "started") => ({ issueRef: { connectionId: "linear", externalId: `id-${key}` }, presence: "present", identifier: key, title: key,
  url: `${LINEAR}/cai/issue/${key}`, teamId: "team", workflowStateId: "s", workflowStateName: "In Review", category, priorityRank: null,
  transitions: [], blockedBy: [], sourceChangedAt: at(NOW), completedAt: null });

const NONE: ReadonlySet<string> = new Set();
const STALE_AFTER_MS = 90 * 60_000;
const staleAfterMs = () => STALE_AFTER_MS;

/** Runs the stamps over a store; `next` runs one more pass and returns the answer as entries. */
function stamps(store: () => TrackedWorkStore, ready: ReadonlySet<string> = NONE, now = NOW) {
  const answers: ReadonlyMap<string, number>[] = [];
  let tick: (() => void) | undefined;
  startReviewStamps({ staleAfterMs, store, ready: () => ready, now: () => now, onError: assert.ifError,
    feed: { setTicketStamps: (next) => answers.push(next.reviewPullRequests) }, timer: (callback) => { tick = callback; return () => undefined; } });
  const last = () => [...answers.at(-1)!].sort();
  return { last, next: () => { tick!(); return last(); } };
}

/** The store lists items by ID, so a project registered later is listed first. */
function fallingItemIds() {
  let next = 9;
  return () => `00000000-0000-4000-8000-00000000000${next--}`;
}

/** A tracked project with one started ticket, CAI-1, linked to pull request 798. */
function tracked(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "tracked-work-review-stamp-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"), { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform, newItemId: fallingItemIds() });
  assert.ok(opened.kind === "opened");
  const { store } = opened;
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object, readAt = NOW, startedAt = readAt) => {
    const begun = store.beginRefresh(subject, scope, at(startedAt));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: at(readAt), sourceChangedAt: null, ...result } as never).kind, "accepted");
  };
  assert.equal(store.register({ projectRef: PROJECT, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  commit(PROJECT, { role: "membership" }, { outcome: "read", snapshot: { members: [member("CAI-1")] } });
  commit(ISSUE, { role: "open-links" }, { outcome: "read", snapshot: { links: [{ prRef: PR }] } });
  const pullRequest = (state: "open" | "closed" | "merged", { draft = false, readAt = NOW, queueStep = undefined as "waiting" | "testing" | undefined, prRef = PR } = {}) => commit(prRef, { role: "pr-status" },
    { outcome: "read", snapshot: { repositoryRef: { connectionId: prRef.connectionId, externalId: prRef.externalId.split("#")[0]! }, state, draft, checks: "passed", headOid: "a".repeat(40), ...(queueStep === undefined ? {} : { queueStep }) } }, readAt);
  const links = (refs: readonly ExternalRef[]) => commit(ISSUE, { role: "open-links" }, { outcome: "read", snapshot: { links: refs.map((prRef) => ({ prRef })) } });
  const members = (project: ExternalRef, keys: readonly string[], category = "started") => {
    commit(project, { role: "membership" }, { outcome: "read", snapshot: { members: keys.map((key) => member(key, category)) } });
  };
  const unstarted = () => members(PROJECT, ["CAI-1"], "unstarted");
  const commitMembers = (list: readonly object[], readAt: number) => commit(PROJECT, { role: "membership" }, { outcome: "read", snapshot: { members: list } }, readAt);
  const read = (project: ExternalRef, list: readonly object[], startedAt: number, readAt: number) =>
    commit(project, { role: "membership" }, { outcome: "read", snapshot: { members: list } }, readAt, startedAt);
  const failedRead = (readAt: number) => commit(PROJECT, { role: "membership" }, { outcome: "failed", failure: "Source timed out" }, readAt);
  const failedPull = () => commit(PR, { role: "pr-status" }, { outcome: "failed", failure: "Source timed out" });
  return { read, failedRead, failedPull, store, pullRequest, links, members, unstarted, commitMembers, path: join(directory, "tracked-work.sqlite") };
}

void test("only an open pull request with a recent status read names a ticket in review", async (context) => {
  const MINUTE = 60_000;
  const cases: Readonly<Record<string, readonly [(run: ReturnType<typeof tracked>) => void, number, readonly (readonly [string, number])[], ReadonlySet<string>?]>> = {
    "open": [(run) => run.pullRequest("open"), 10 * MINUTE, [["CAI-1", 798]]],
    "merged": [(run) => run.pullRequest("merged"), 0, []],
    "closed": [(run) => run.pullRequest("closed"), 0, []],
    "draft": [(run) => run.pullRequest("open", { draft: true }), 0, [["CAI-1", 798]]],
    "never read": [() => undefined, 0, []],
    "ready, not started": [(run) => { run.unstarted(); run.pullRequest("open"); }, 0, [["CAI-1", 798]], new Set([JSON.stringify(["linear", "id-CAI-1"])])],
    "neither started nor ready": [(run) => { run.unstarted(); run.pullRequest("open"); }, 0, []],
    "read too long ago": [(run) => run.pullRequest("open"), 10 * MINUTE + 1, []],
  };
  for (const [name, [arrange, age, expected, ready]] of Object.entries(cases)) await context.test(name, (inner) => {
    const run = tracked(inner);
    arrange(run);
    assert.deepEqual(stamps(() => run.store, ready, NOW + age).last(), expected);
  });
});

void test("a fresh waiting queue step reaches the lane and clears when it changes", (context) => {
  const run = tracked(context);
  const source = new ScriptedFeedSource("node");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  context.after(() => consumer.close());
  const seen: (true | undefined)[] = [];
  consumer.subscribe(({ message }) => { if (message.type === "agent.state" && message.name === "builder") seen.push(message.reviewQueueWaiting); });
  source.open();
  source.list([{ terminal_id: "terminal-builder", agent_status: "idle", agent: "claude", name: "builder",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-builder" }, pane_id: "pane-builder", workspace_id: "workspace", role: "lane", lane_ticket: ISSUE.externalId.slice(3) }]);
  let tick: (() => void) | undefined;
  let now = NOW;
  run.pullRequest("open", { queueStep: "waiting" });
  startReviewStamps({ staleAfterMs, store: () => run.store, ready: () => NONE, feed: consumer, now: () => now, onError: assert.ifError,
    timer: (callback) => { tick = callback; return () => undefined; } });
  assert.equal(consumer.getRoster()[0]!.message.reviewQueueWaiting, true);
  run.pullRequest("open", { queueStep: "testing" });
  tick!();
  assert.equal(consumer.getRoster()[0]!.message.reviewQueueWaiting, undefined);
  run.pullRequest("open", { queueStep: "waiting" });
  tick!();
  run.failedPull();
  tick!();
  assert.equal(consumer.getRoster()[0]!.message.reviewQueueWaiting, undefined);
  assert.deepEqual(seen.slice(-2), [true, undefined]);
  run.pullRequest("open", { queueStep: "waiting" });
  tick!();
  assert.equal(consumer.getRoster()[0]!.message.reviewQueueWaiting, true);
  now += PR_STATUS_MAX_AGE_MS + 1;
  tick!();
  assert.equal(consumer.getRoster()[0]!.message.reviewQueueWaiting, undefined);
});

void test("a ticket with two pull requests shows the higher number and that request's queue state", (context) => {
  const run = tracked(context);
  const lower: ExternalRef = { connectionId: "github", externalId: "example/project#12" };
  const higher: ExternalRef = { connectionId: "github", externalId: "example/project#34" };
  run.links([lower, higher]);
  run.pullRequest("open", { prRef: lower, queueStep: "waiting" });
  run.pullRequest("open", { prRef: higher });
  let latest: readonly [number | undefined, boolean] | undefined;
  let tick: (() => void) | undefined;
  const key = ISSUE.externalId.slice(3);
  startReviewStamps({ staleAfterMs, store: () => run.store, ready: () => NONE, now: () => NOW, onError: assert.ifError,
    feed: { setTicketStamps: (next) => { latest = [next.reviewPullRequests.get(key), next.queueWaiting.has(key)]; } },
    timer: (callback) => { tick = callback; return () => undefined; } });
  assert.deepEqual(latest, [34, false]);
  run.pullRequest("open", { prRef: lower });
  run.pullRequest("open", { prRef: higher, queueStep: "waiting" });
  tick!();
  assert.deepEqual(latest, [34, true]);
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
  run.pullRequest("open");
  const reopened = TrackedWorkStore.open(run.path, { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
  assert.ok(reopened.kind === "opened");
  const expected = [["CAI-1", 798]];
  let current = counted(run.store);
  const answer = stamps(() => current);
  assert.deepEqual([answer.last(), parsed.splice(0).sort()], [expected, ["board", "other"]]);
  assert.deepEqual([answer.next(), parsed.splice(0)], [expected, []]);
  run.members(other, ["CAI-2", "CAI-3"]);
  assert.deepEqual([answer.next(), parsed.splice(0)], [expected, ["other"]]);
  assert.equal(run.store.remove(added.itemId).kind, "removed");
  assert.deepEqual(answer.next(), expected);
  assert.equal(run.store.register({ projectRef: other, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  run.members(other, ["CAI-2"]);
  assert.deepEqual([answer.next(), parsed.splice(0)], [expected, ["other"]]);
  current = counted(reopened.store);
  assert.deepEqual([answer.next(), parsed.splice(0).sort()], [expected, ["board", "other"]]);
  // Closed here: the fixture's hook removes the folder, and Windows won't delete an open file.
  reopened.store.close();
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
  const stop = startReviewStamps({ staleAfterMs, store: () => run.store, ready: () => NONE, feed: consumer, now: () => NOW, onError: assert.ifError,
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
  startReviewStamps({ staleAfterMs, store: () => { throw new Error("closed"); }, ready: () => NONE, feed: { setTicketStamps: (next) => answers.push(next.reviewPullRequests) },
    timer: () => () => undefined, onError: (error) => errors.push(error) });
  assert.deepEqual([answers.map((answer) => answer.size), errors.length], [[0], 1]);
});

/** A lane on each key, and what the consumer sends about its ticket. */
function lanes(context: TestContext, keys: Readonly<Record<string, string>>) {
  const source = new ScriptedFeedSource("node");
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  context.after(() => consumer.close());
  source.open();
  const list = (tickets: Readonly<Record<string, string>>) => source.list(Object.entries(tickets).map(([name, key]): RawAgentSnapshot => ({ terminal_id: `terminal-${name}`,
    agent_status: "idle", agent: "claude", name, agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: `session-${name}` },
    pane_id: `pane-${name}`, workspace_id: "workspace", role: "lane", lane_ticket: key })));
  list(keys);
  const finished = () => Object.fromEntries(consumer.getRoster().map(({ message }) => [message.name, message.ticketFinished]));
  return { consumer, list, finished };
}

void test("a lane's row says whether its ticket is finished, and says nothing of a ticket that is not known", (context) => {
  const run = tracked(context);
  run.commitMembers([{ ...member("CAI-41", "completed"), completedAt: at(NOW) }, member("CAI-72", "canceled"), member("CAI-43", "started")], NOW);
  const agents = lanes(context, { done: "CAI-41", dropped: "CAI-72", open: "CAI-43", outside: "CAI-900" });
  let now = NOW;
  let tick: (() => void) | undefined;
  context.after(startReviewStamps({ staleAfterMs, store: () => run.store, ready: () => NONE, feed: agents.consumer, now: () => now, onError: assert.ifError,
    timer: (callback) => { tick = callback; return () => undefined; } }));
  assert.deepEqual(agents.finished(), { done: true, dropped: true, open: false, outside: undefined });

  // The value belongs to the ticket, not to the lane.
  agents.list({ done: "CAI-43", dropped: "CAI-900", open: "CAI-41", outside: "CAI-900" });
  assert.deepEqual(agents.finished(), { done: false, dropped: undefined, open: true, outside: undefined });

  now = NOW + STALE_AFTER_MS + 1;
  tick!();
  assert.deepEqual(agents.finished(), { done: undefined, dropped: undefined, open: undefined, outside: undefined });
});

void test("a review stamp uses the skipped holder's own stale limit", (context) => {
  const run = tracked(context);
  const holder = { connectionId: "linear", externalId: "holder" };
  const registered = run.store.register({ projectRef: holder, words: "holder", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.equal(registered.kind, "registered");
  if (registered.kind !== "registered") return;
  run.read(holder, [{ ...member("FAKE-19", "completed"), completedAt: at(NOW) }], NOW, NOW);
  const agents = lanes(context, { builder: "FAKE-19" });
  const later = NOW + 70 * 60_000;
  context.after(startReviewStamps({ staleAfterMs: (_connectionId, itemId) => itemId === registered.itemId ? 120 * 60_000 : 60 * 60_000,
    store: () => run.store, ready: () => NONE, feed: agents.consumer, now: () => later, onError: assert.ifError, timer: () => () => undefined }));
  assert.equal(agents.finished().builder, true);
});

/** The stamps over a store, with a clock the test moves and one pass per `next`. */
function finishedStamps(context: TestContext, store: () => TrackedWorkStore) {
  const agents = lanes(context, { builder: "CAI-41" });
  const sent: (boolean | undefined)[] = [];
  agents.consumer.subscribe(({ message }) => { if (message.type === "agent.state") sent.push(message.ticketFinished); });
  const clock = { now: NOW };
  let tick: (() => void) | undefined;
  context.after(startReviewStamps({ staleAfterMs, store, ready: () => NONE, feed: agents.consumer, now: () => clock.now, onError: () => undefined,
    timer: (callback) => { tick = callback; return () => undefined; } }));
  sent.length = 0;
  return { clock, sent, finished: () => agents.finished().builder, next: () => { tick!(); } };
}
const done = { ...member("CAI-41", "completed"), completedAt: at(NOW) };

void test("a change of the finished value alone reaches a subscriber once", (context) => {
  const run = tracked(context);
  run.commitMembers([member("CAI-41")], NOW);
  const stamped = finishedStamps(context, () => run.store);
  run.commitMembers([done], NOW);
  stamped.next();
  stamped.next();
  assert.deepEqual(stamped.sent, [true]);
});

void test("of a ticket in two projects the read that started last counts, not the one that ended last", (context) => {
  const run = tracked(context);
  const other: ExternalRef = { connectionId: "linear", externalId: "other" };
  assert.equal(run.store.register({ projectRef: other, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  run.read(other, [member("CAI-41")], NOW - 1_000, NOW - 500);
  // The old project's slow read began before that one and ended after it.
  run.read(PROJECT, [done], NOW - 2_000, NOW);
  assert.equal(finishedStamps(context, () => run.store).finished(), false);
});

void test("an unchanged read renews the age, and a failed one drops the value", (context) => {
  const run = tracked(context);
  run.commitMembers([done], NOW);
  const stamped = finishedStamps(context, () => run.store);
  stamped.clock.now = NOW + STALE_AFTER_MS;
  run.commitMembers([done], stamped.clock.now);
  stamped.clock.now += STALE_AFTER_MS;
  stamped.next();
  assert.equal(stamped.finished(), true);
  run.failedRead(stamped.clock.now);
  stamped.next();
  assert.equal(stamped.finished(), undefined);
});

void test("a store that can't be read clears what was said about finished tickets", (context) => {
  const run = tracked(context);
  run.commitMembers([done], NOW);
  let broken = false;
  const stamped = finishedStamps(context, () => { if (broken) throw new Error("closed"); return run.store; });
  assert.equal(stamped.finished(), true);
  broken = true;
  stamped.next();
  assert.equal(stamped.finished(), undefined);
});

void test("a project registered and never read takes nothing from the others", (context) => {
  const run = tracked(context);
  run.commitMembers([done, member("CAI-1")], NOW);
  run.pullRequest("open");
  assert.equal(run.store.register({ projectRef: { connectionId: "linear", externalId: "new" }, words: "new", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  const agents = lanes(context, { builder: "CAI-41" });
  context.after(startReviewStamps({ staleAfterMs, store: () => run.store, ready: () => NONE, feed: agents.consumer, now: () => NOW, onError: assert.ifError,
    timer: () => () => undefined }));
  assert.equal(agents.finished().builder, true);
  assert.deepEqual(stamps(() => run.store).last(), [["CAI-1", 798]]);
});

void test("a connection with no known limit, and a key that two issues hold, say nothing about finished", (context) => {
  const run = tracked(context);
  run.commitMembers([done], NOW);
  const agents = lanes(context, { builder: "CAI-41" });
  let limit: number | null = null;
  let tick: (() => void) | undefined;
  context.after(startReviewStamps({ staleAfterMs: () => limit, store: () => run.store, ready: () => NONE, feed: agents.consumer, now: () => NOW, onError: assert.ifError,
    timer: (callback) => { tick = callback; return () => undefined; } }));
  assert.equal(agents.finished().builder, undefined);
  limit = STALE_AFTER_MS;
  tick!();
  assert.equal(agents.finished().builder, true);
  run.commitMembers([done, { ...member("CAI-41"), issueRef: { connectionId: "linear", externalId: "another-issue" } }], NOW);
  tick!();
  assert.equal(agents.finished().builder, undefined);
});
