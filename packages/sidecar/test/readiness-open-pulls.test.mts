import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { READINESS_CHECK_NAMES } from "@cairn/contract";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "@cairn/contract/config";
import type { MergeReview } from "@cairn/contract/review-history-tools";
import type { LeaseScheduler } from "../src/lease/index.ts";
import { compareOpenPull, ReadinessOpenPullsLoop, type ReadOpenPull } from "../src/readiness-open-pulls.ts";
import { openReadinessDatabase, ReadinessOpenPullsStore, type OpenPullCheck, type StoredOpenPull } from "../src/readiness-open-pulls-store.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { mayMerge } from "../src/may-merge.ts";
import { PR_STATUS_INTERVAL_MS, REQUEST_TIMEOUT_MS, REQUIRED_CHECKS_INTERVAL_MS } from "../src/tracked-work-limits.ts";
import { BACKGROUND_PULL_DISPLACED, type ReadPullNow } from "../src/tracked-work-read-pull.ts";
import { MERGE_READINESS_ANSWERS_TABLE } from "@cairn/contract/host-state-list";

const START = Date.parse("2026-12-29T12:00:00.000Z");
const HEAD_ONE = "a".repeat(40);
const HEAD_TWO = "b".repeat(40);
const TOKEN = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "OpenPulls".repeat(4);

type GraphqlCall = Readonly<{ query: string; variables: Record<string, unknown>; signal: AbortSignal | null | undefined }>;

function checkNode(
  name: string,
  options: Readonly<{ id?: number; app?: number | null; run?: number; attempt?: number; status?: string; conclusion?: string | null }> = {},
) {
  return {
    __typename: "CheckRun",
    databaseId: options.id ?? 100,
    name,
    status: options.status ?? "COMPLETED",
    conclusion: options.conclusion === undefined ? "SUCCESS" : options.conclusion,
    checkSuite: {
      app: options.app === null ? null : { databaseId: options.app ?? 15368 },
      workflowRun: options.run === undefined
        ? null
        : { databaseId: options.run, runAttempt: options.attempt ?? 1, event: "pull_request", workflow: { databaseId: 9 } },
    },
  };
}

function statusNode(context: string, state: string) {
  return { __typename: "StatusContext", context, state };
}

function pullNode(
  number: number,
  options: Readonly<{
    branch?: string;
    head?: string;
    commitOid?: string;
    base?: string;
    baseTip?: string;
    mergeable?: string;
    rollup?: unknown;
    rollupState?: string;
    checkRunCounts?: readonly Readonly<{ state: string; count: number }>[];
    statusCounts?: readonly Readonly<{ state: string; count: number }>[];
    contexts?: readonly unknown[] | null;
    totalCount?: number;
    hasNextPage?: boolean;
  }> = {},
) {
  const head = options.head ?? HEAD_ONE;
  const nodes = options.contexts === undefined ? [checkNode("build", { run: 10, attempt: 1 })] : options.contexts;
  const rollup = "rollup" in options
    ? options.rollup
    : {
      state: options.rollupState ?? "SUCCESS",
      contexts: nodes === null
        ? null
        : {
          totalCount: options.totalCount ?? nodes.length,
          checkRunCountsByState: options.checkRunCounts ?? [{ state: "SUCCESS", count: nodes.length }],
          statusContextCountsByState: options.statusCounts ?? [],
          pageInfo: { hasNextPage: options.hasNextPage ?? false, endCursor: null },
          nodes,
        },
    };
  return {
    number,
    headRefName: options.branch ?? `feature/pr-${number}`,
    headRefOid: head,
    baseRefName: options.base ?? "main",
    baseRefOid: options.baseTip,
    mergeable: options.mergeable ?? "MERGEABLE",
    commits: {
      nodes: [{
        commit: {
          oid: options.commitOid ?? head,
          statusCheckRollup: rollup,
        },
      }],
    },
  };
}

function pageReply(
  repository: string,
  pulls: readonly unknown[],
  page: Readonly<{ defaultBranch?: string; hasNextPage?: boolean; endCursor?: string | null; errors?: readonly Record<string, unknown>[]; cost?: number }> = {},
) {
  return Response.json({
    data: {
      rateLimit: { cost: page.cost ?? 1, limit: 5000, remaining: 4990, resetAt: "2026-12-29T13:00:00Z" },
      repository: {
        nameWithOwner: repository,
        defaultBranchRef: { name: page.defaultBranch ?? "main" },
        pullRequests: {
          pageInfo: { hasNextPage: page.hasNextPage ?? false, endCursor: page.endCursor ?? null },
          nodes: pulls,
        },
      },
    },
    ...(page.errors === undefined ? {} : { errors: page.errors }),
  });
}

async function createWorld(context: TestContext, respond: (call: GraphqlCall, count: number) => Response | Promise<Response>) {
  const folder = await mkdtemp(join(tmpdir(), "cairn-open-pulls-"));
  const closers: (() => void)[] = [];
  context.after(async () => {
    for (const close of closers.toReversed()) close();
    await rm(folder, { recursive: true, force: true });
  });
  const path = join(folder, "fleet.readiness.sqlite");
  const clock = { now: START };
  const calls: GraphqlCall[] = [];
  const diagnostics: string[] = [];
  let pendingTick: (() => void) | undefined;
  let scheduledDelay: number | undefined;
  const schedule: LeaseScheduler = (delayMs, callback) => {
    scheduledDelay = delayMs;
    pendingTick = callback;
    return () => {
      if (pendingTick === callback) pendingTick = undefined;
    };
  };
  const github = new GitHubMergeReader({
    access: () => Promise.resolve({ kind: "ready", token: TOKEN, generation: "gen-1" }),
    now: () => new Date(clock.now),
    refreshIntervalMs: 10 * REQUEST_TIMEOUT_MS,
    fetchRequest: async (_input, init) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { query: string; variables: Record<string, unknown> };
      const call: GraphqlCall = { query: body.query, variables: body.variables, signal: init?.signal };
      calls.push(call);
      return await respond(call, calls.length);
    },
  });
  const openStore = () => {
    const store = new ReadinessOpenPullsStore({ path, onDiagnostic: (message) => diagnostics.push(message) });
    closers.push(() => store.close());
    return store;
  };
  const startLoop = (
    store: ReadinessOpenPullsStore,
    repositories: () => readonly string[] = () => ["trig-point/cairn"],
    ownApp: number | null = null,
    readiness?: NonNullable<ConstructorParameters<typeof ReadinessOpenPullsLoop>[0]["readiness"]>,
  ) => {
    const loop = new ReadinessOpenPullsLoop({
      github,
      store,
      repositories,
      ownApp,
      ...readiness === undefined ? {} : { readiness },
      now: () => clock.now,
      schedule,
      onDiagnostic: (message) => diagnostics.push(message),
    });
    closers.push(() => loop.stop());
    loop.start();
    return loop;
  };
  const stepTick = async (loop: ReadinessOpenPullsLoop) => {
    assert.equal(scheduledDelay, PR_STATUS_INTERVAL_MS);
    assert.ok(pendingTick !== undefined, "expected a scheduled poll");
    clock.now += PR_STATUS_INTERVAL_MS;
    const next = pendingTick;
    pendingTick = undefined;
    next();
    await loop.settled();
  };
  return { path, clock, calls, diagnostics, closers, openStore, startLoop, stepTick, hasPendingTick: () => pendingTick !== undefined };
}

const repository = "trig-point/cairn";
const stamp = (now = START) => new Date(now).toISOString();
const smallPull = { kind: "read" as const, lines: 0, limit: 600 };
const goodAnswer = mayMerge({
  headReadAt: stamp(), required: { kind: "read", value: [], readAt: stamp() },
  prSize: smallPull,
  checks: { kind: "read", value: { answer: "nothing-required" }, readAt: stamp() },
  review: { kind: "read", readAt: stamp(), value: passingReview({ repository, number: 1, head: HEAD_ONE, targetBranch: "main", mergeBase: "9".repeat(40) }) },
});

function passingReview(pull: Pick<MergeReview, "repository" | "number" | "head" | "targetBranch" | "mergeBase">): MergeReview {
  return { ...pull, round: null, basis: { reviewed: pull.head }, repair: { result: "not-needed" },
    headCount: { result: "passed", size: "full", missing: [], openHolds: [], unrecordedRuns: [], reviewers: [] },
    newerRuns: [], findings: [], declinedHolds: [] };
}

void test("withdrawing an answer fences an older read and both source clocks expire a yes after restart", async (context) => {
  const world = await createWorld(context, () => assert.fail("unexpected GitHub call"));
  const store = world.openStore();
  assert.equal(store.answers(repository, START), undefined);
  const pull: ReadOpenPull = { number: 1, head: HEAD_ONE, base: "main", branch: "topic", conflict: "none",
    checks: [], checksComplete: true, checkCounts: null, bundle: false };
  const list = (now: number) => store.saveRepository(repository, stamp(now), (existing) =>
    [compareOpenPull(existing.get(1), pull, repository, stamp(now), null).row]);
  const review = (now: number, fingerprint = "first") => store.observeReviews(repository, [{ number: 1, fingerprint }], now);
  const when = START + 10 * 60_000;
  const answer = (store: ReadinessOpenPullsStore, now: number) => store.answers(repository, now)?.pulls[0]?.mayMerge;
  list(START);
  review(START);
  const first = store.beginAnswer(repository, 1)!;
  store.saveAnswer(repository, 1, first, goodAnswer, false, START);
  assert.equal(answer(store, START)?.answer, "may-merge");
  const started = store.beginAnswer(repository, 1)!;
  assert.equal(answer(store, START)?.reasons[0]?.missing, "Being read again");
  review(START, "objection");
  store.saveAnswer(repository, 1, started, goodAnswer, false, START);
  assert.equal(answer(store, START)?.answer, "waits");
  const next = store.beginAnswer(repository, 1)!;
  store.saveAnswer(repository, 1, next, goodAnswer, false, START);
  list(when - 1);
  store.close();
  const reopened = world.openStore();
  assert.equal(answer(reopened, when - 1)?.answer, "may-merge");
  assert.equal(answer(reopened, when)?.reasons[0]?.missing, "Readiness facts expired");
  reopened.observeReviews(repository, [{ number: 1, fingerprint: "objection" }], when);
  assert.equal(answer(reopened, when)?.answer, "waits");
  reopened.saveAnswer(repository, 1, reopened.beginAnswer(repository, 1)!, goodAnswer, false, when);
  reopened.recordFailure(repository, "points-budget", stamp(when + 1));
  reopened.observeReviews(repository, [{ number: 1, fingerprint: "objection" }], when + 1);
  assert.equal(answer(reopened, when + 1)?.answer, "may-merge");
  const githubExpires = when - 1 + 10 * 60_000;
  assert.equal(answer(reopened, githubExpires)?.answer, "waits");
  assert.equal(reopened.answers(repository, githubExpires)?.failure, "points-budget");
});

void test("repository mismatch survives a restart and outage until GitHub confirms identity", async (context) => {
  const world = await createWorld(context, () => assert.fail("unexpected GitHub call"));
  const store = world.openStore();
  const read: ReadOpenPull = { number: 1, head: HEAD_ONE, base: "main", branch: "topic", conflict: "none",
    checks: [], checksComplete: true, checkCounts: null, bundle: false };
  const save = (target: ReadinessOpenPullsStore, now: number) => target.saveRepository(repository, stamp(now),
    (existing) => [compareOpenPull(existing.get(1), read, repository, stamp(now), null).row]);
  save(store, START);
  store.observeReviews(repository, [{ number: 1, fingerprint: "first" }], START);
  store.saveAnswer(repository, 1, store.beginAnswer(repository, 1)!, goodAnswer, false, START);
  assert.equal(store.answers(repository, START)?.pulls[0]?.mayMerge?.answer, "may-merge");
  store.saveAnswer(repository, 1, store.beginAnswer(repository, 1)!, { ...goodAnswer, ruleVersion: 2 }, false, START);
  assert.equal(store.answers(repository, START)?.pulls[0]?.mayMerge?.answer, "waits");
  store.saveAnswer(repository, 1, store.beginAnswer(repository, 1)!, goodAnswer, false, START);
  store.recordFailure(repository, "repository-mismatch", stamp(START + 1));
  store.close();
  const reopened = world.openStore();
  reopened.recordFailure(repository, "http-503", stamp(START + 2));
  assert.equal(reopened.repositoryStatus(repository)?.failure, "repository-mismatch");
  assert.equal(reopened.answers(repository, START + 2), undefined);
  save(reopened, START + 3);
  assert.equal(reopened.answers(repository, START + 3)?.pulls[0]?.mayMerge?.answer, "waits");
  reopened.saveRepository(repository, stamp(START + 4), () => []);
  const database = new DatabaseSync(world.path, { readOnly: true });
  try { assert.equal(database.prepare(`SELECT number FROM ${MERGE_READINESS_ANSWERS_TABLE}`).get(), undefined); }
  finally { database.close(); }
  save(reopened, START + 5);
  reopened.observeReviews(repository, [{ number: 1, fingerprint: "first" }], START + 5);
  const stale = reopened.beginAnswer(repository, 1)!;
  reopened.saveRepository(repository, stamp(START + 6), () => []);
  save(reopened, START + 7);
  reopened.observeReviews(repository, [{ number: 1, fingerprint: "first" }], START + 7);
  reopened.beginAnswer(repository, 1);
  reopened.saveAnswer(repository, 1, stale, goodAnswer, false, START + 7);
  assert.equal(reopened.answers(repository, START + 7)?.pulls[0]?.mayMerge?.answer, "waits");
});

void test("covered pulls refresh on list and review changes, hourly rules, and unknown backoff", async (context) => {
  const numbers = Array.from({ length: 24 }, (_, index) => index + 1);
  let head = HEAD_ONE, base = "main", attempt = 1, check = "SUCCESS", mergeable = "MERGEABLE", rule = false, holds = false, rulesRead = 0;
  let baseTip = "c".repeat(40), riskPending = true;
  let displaced = false;
  let packetsBusy = false;
  let decisionsHash = "initial";
  let reviewsUnavailable = false;
  const world = await createWorld(context, (call) => {
    const name = `${String(call.variables.owner)}/${String(call.variables.name)}`;
    if (name !== repository) return pageReply(name, [pullNode(7)]);
    const pulls = numbers.map((number) => pullNode(number, number === 1 ? {
      head, base, baseTip, mergeable, contexts: [checkNode("build", { run: 10, attempt, conclusion: check })],
    } : { base }));
    return pageReply(name, [...pulls, pullNode(90, { base, branch: "mergify/merge-queue/main/pr-90" })], { defaultBranch: base });
  });
  const store = world.openStore();
  const batches: number[][] = [];
  const fresh: number[] = [];
  const readPull: ReadPullNow = (_repo, number, _meter, input) => {
    assert.ok(input);
    fresh.push(number);
    if (number === 1 && displaced) return Promise.resolve({ kind: "not-read", reason: BACKGROUND_PULL_DISPLACED });
    const { review, required } = input;
    const readAt = stamp(world.clock.now);
    const requiredFact = "failure" in required.value ? { kind: "not-read" as const, reason: required.value.failure }
      : { kind: "read" as const, value: required.value.checks, readAt: required.readAt };
    const checks = { kind: "read" as const, readAt,
      value: number === 1 && mergeable === "CONFLICTING" ? { answer: "conflict" as const }
        : { answer: "nothing-required" as const, ...(number === 1 && mergeable === "UNKNOWN" ? { conflictUnknown: true } : {}) } };
    return Promise.resolve({ kind: "reading", commit: review.value.head, branch: review.value.targetBranch, headReadAt: readAt, verifiedAt: readAt,
      ...(review.value.baseTip && { baseTip: review.value.baseTip }),
      required: requiredFact, checks, review: { kind: "read", value: { kind: "none-for-this-commit", olderCommit: null }, readAt },
      ticket: { kind: "not-read", reason: "Linear lookup omitted" },
      ...(number === 1 && packetsBusy && { verification: { kind: "storage-unreadable" as const } }),
      mayMerge: mayMerge({ headReadAt: readAt, required: requiredFact, checks, review: { kind: "read", ...review }, prSize: smallPull }) });
  };
  const tool = (body: unknown) => ({ outcome: "tool-result" as const, result: { content: [{ type: "text", text: JSON.stringify(body) }] } });
  const loop = world.startLoop(store, undefined, null, {
    decisionsHash: () => decisionsHash,
    present: (name) => name === "trig-point/old" ? repository : name,
    installed: () => Promise.resolve({ repositories: new Map([["other/app", 700]]), incomplete: false }),
    reviews: (operation) => {
      if (operation.name === "host_reviewed_repositories") return Promise.resolve(tool(["trig-point/old"]));
      assert.equal(operation.name, "host_merge_reviews");
      if (reviewsUnavailable) return Promise.resolve({ outcome: "unavailable", reason: "data-host-unavailable" });
      const owner = operation.arguments.pullRequests[0]?.repository;
      if (owner === "other/app") return Promise.resolve({ outcome: "unavailable", reason: "data-host-unavailable" });
      assert.ok(operation.arguments.pullRequests.every((pull) => pull.repository === repository));
      batches.push(operation.arguments.pullRequests.map(({ number }) => number));
      return Promise.resolve(tool(operation.arguments.pullRequests.map((pull) => {
        const review = passingReview(pull);
        if (pull.number === 1) review.risk = riskPending ? { state: "calculating", reasons: [] } : { state: "answered", level: "quick", reasons: ["ordinary"] };
        if (pull.number === 1 && holds) review.headCount.result = "held";
        return review;
      })));
    },
    github: { freshSource: () => ({
      query: () => {
        rulesRead++;
        return Promise.resolve({ data: { repository: { nameWithOwner: repository, pr0: { state: "OPEN", baseRefName: base, baseRef: {
          rules: { totalCount: 1, nodes: [{ type: "REQUIRED_STATUS_CHECKS", repositoryRuleset: { enforcement: "ACTIVE" },
            parameters: { requiredStatusChecks: rule ? [{ context: "new", integrationId: null }] : [] } }] },
        } } } }, errors: [], readAt: new Date(world.clock.now) });
      },
      readBranch: () => Promise.resolve({ body: { protection: { enabled: false } } }),
      rest: () => Promise.resolve({ body: { base_commit: { sha: baseTip }, merge_base_commit: { sha: "9".repeat(40) }, files: [] } }),
    }) },
    readPull,
  });
  await loop.settled();
  assert.deepEqual(loop.answers(repository)?.pulls.map(({ number }) => number), [...numbers, 90]);
  assert.deepEqual(loop.answers(repository)?.pulls.at(-1), { number: 90, head: HEAD_ONE, base, changedAt: stamp(), bundle: true });
  assert.deepEqual(loop.answers("trig-point/old"), loop.answers(repository));
  assert.equal(loop.answers("trig-point/uncovered"), undefined);
  assert.equal(loop.answers("other/app")?.pulls[0]?.mayMerge?.reasons[0]?.missing, "Being read again");
  assert.equal(rulesRead, 1);
  const step = async (asked: number[]) => {
    fresh.length = 0;
    const priorBatches = batches.length;
    await world.stepTick(loop);
    assert.deepEqual(fresh.filter((number) => number === 1), asked);
    assert.equal(batches.length, priorBatches + 1);
  };
  const kept = () => loop.answers(repository)?.pulls[0]?.mayMerge;
  assert.equal(kept()?.answer, "may-merge");
  assert.equal(kept()?.reviewNeed?.status, "calculating");
  riskPending = false;
  packetsBusy = true;
  await step([1]);
  assert.equal(kept()?.reviewNeed?.required, "quick");
  assert.equal(kept()?.answer, "may-merge");
  packetsBusy = false;
  await step([1]);
  decisionsHash = "changed receipt";
  reviewsUnavailable = true;
  await world.stepTick(loop);
  assert.equal(store.keptAnswer({ kind: "merge", repository, number: 1, commit: head, targetBranch: base }), undefined);
  reviewsUnavailable = false;
  await step([1]);
  displaced = true;
  baseTip = "d".repeat(40);
  await step([1]);
  assert.equal(kept()?.answer, "waits");
  displaced = false;
  await step([1]);
  await step([]);
  displaced = true;
  attempt++; await step([1]);
  await step([1]);
  displaced = false; await step([1]);
  check = "FAILURE"; await step([1]);
  head = HEAD_TWO; await step([1]);
  holds = true; await step([1]);
  assert.equal(kept()?.answer, "waits");
  holds = false; await step([1]);
  mergeable = "CONFLICTING"; await step([1]);
  assert.equal(kept()?.reasons[0]?.kind, "conflict");
  mergeable = "MERGEABLE"; await step([1]);
  base = "next"; mergeable = "UNKNOWN"; await step([1]);
  const ruleDue = world.clock.now + REQUIRED_CHECKS_INTERVAL_MS;
  assert.equal(kept()?.reasons[0]?.kind, "mergeable-unknown");
  await step([1]);
  await step([]);
  await step([1]);
  await step([]);
  await step([]);
  mergeable = "MERGEABLE"; await step([]);
  await step([1]);
  assert.equal(kept()?.answer, "may-merge");
  holds = true; await step([1]);
  rule = true;
  while (world.clock.now + PR_STATUS_INTERVAL_MS < ruleDue) await step([]);
  await step([1]);
  assert.equal(kept()?.reasons[0]?.check?.name, "new");
  assert.ok(batches.every((batch) => batch.length === 24 && new Set(batch).size === 24));
});

void test("repositories take turns and an exhausted background share keeps their last list", async (context) => {
  const names = Array.from({ length: 7 }, (_, index) => `trig-point/repo-${index}`);
  const world = await createWorld(context, ({ variables }) => pageReply(`trig-point/${String(variables.name)}`, [], { cost: 10 }));
  const store = world.openStore();
  let installationReads = 0;
  const loop = world.startLoop(store, undefined, null, {
    present: (name) => name,
    installed: () => {
      installationReads++;
      return Promise.resolve({ repositories: new Map(), incomplete: true });
    },
    reviews: () => Promise.resolve({ outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify(names) }] } }),
    github: { freshSource: () => assert.fail("unexpected rule read") },
    readPull: () => assert.fail("unexpected fresh read"),
  });
  await loop.settled();
  assert.equal(world.calls.length, 6);
  assert.equal(loop.answers(names[6]!), undefined);
  await world.stepTick(loop);
  assert.equal(installationReads, 1);
  assert.deepEqual(loop.answers(names[6]!)?.pulls, []);
  for (let tick = 0; tick < 3; tick++) await world.stepTick(loop);
  assert.equal(installationReads, 2);
  assert.equal(world.calls.length, 20);
  assert.equal(loop.answers(names[6]!)?.failure, "points-budget");
  assert.notEqual(loop.answers(names[6]!)?.lastGoodAt, null);
});

void test("open-pull polling rotates a bounded set of comparisons", async (context) => {
  const initialTip = "d".repeat(40);
  let baseTip = initialTip;
  const mergeBase = "e".repeat(40);
  const ids = Array.from({ length: 11 }, (_, index) => (index + 1).toString(16).repeat(40));
  const failed = ids.length;
  const world = await createWorld(context, () => pageReply(repository, ids.map((head, index) =>
    pullNode(index + 1, { head, baseTip: index + 1 === failed ? initialTip : baseTip, rollup: null }))));
  const compared: string[] = [];
  const configRefs: (string | null)[] = [];
  const batches: { number: number; mergeBase?: string; headFiles?: string[] }[][] = [];
  const store = world.openStore();
  const tool = (body: unknown) => ({ outcome: "tool-result" as const, result: { content: [{ type: "text", text: JSON.stringify(body) }] } });
  const loop = world.startLoop(store, undefined, null, {
    present: (name) => name,
    installed: () => Promise.resolve({ repositories: new Map(), incomplete: false }),
    reviews: (operation) => {
      if (operation.name !== "host_merge_reviews") return Promise.resolve(tool([repository]));
      const { pullRequests } = operation.arguments;
      assert.ok(Buffer.byteLength(JSON.stringify(operation.arguments)) <= 1_048_576);
      batches.push(pullRequests);
      return Promise.resolve(tool(pullRequests.map(passingReview)));
    },
    github: { freshSource: () => ({
      query: () => Promise.resolve({ failure: "fixture", record: false }),
      readBranch: () => Promise.resolve({ failure: "fixture" }),
      rest: (path) => {
        if (path.includes("/contents/")) {
          configRefs.push(new URLSearchParams(path.split("?")[1]).get("ref"));
          return Promise.resolve({ failure: "http-404" });
        }
        const [tip, commit] = path.split("/compare/")[1]!.split("...");
        compared.push(commit!);
        if (commit === ids.at(-1)) return Promise.resolve({ failure: "fixture" });
        const length = commit === ids[2] ? 400_000 : 200_000;
        return Promise.resolve({ body: { base_commit: { sha: tip }, merge_base_commit: { sha: mergeBase },
          files: ids.slice(0, 3).includes(commit!) ? [{ filename: "界".repeat(length), additions: 0, deletions: 0 }] : [] } });
      },
    }) },
    readPull: (_repository, _number, _meter, input) => {
      const { value, readAt } = input!.review;
      const required = { kind: "read" as const, value: [], readAt };
      const checks = { kind: "read" as const, value: { answer: "nothing-required" as const }, readAt };
      return Promise.resolve({ kind: "reading", commit: value.head, branch: value.targetBranch,
        ...(value.baseTip && { baseTip: value.baseTip }), headReadAt: readAt, verifiedAt: readAt,
        required, checks, review: { kind: "not-read", reason: "fixture" }, ticket: { kind: "not-read", reason: "fixture" },
        mayMerge: mayMerge({ headReadAt: readAt, required, checks, review: { kind: "read", value, readAt }, prSize: input!.prSize }) });
    },
  });
  await loop.settled();
  assert.deepEqual(compared, ids);
  assert.deepEqual(configRefs, [initialTip]);
  assert.equal(batches.length, 2, "two 600 KB file lists must use separate requests");
  const reviewed = batches.flat();
  assert.deepEqual(reviewed.map(({ number }) => number), ids.map((_id, index) => index + 1));
  assert.deepEqual(reviewed.slice(0, 3).map(({ headFiles, mergeBase: base }) => [headFiles?.length, base]),
    [[1, mergeBase], [1, mergeBase], [undefined, mergeBase]]);
  assert.equal(loop.answers(repository)?.pulls.filter(({ mayMerge }) => mayMerge?.answer === "may-merge").length, 10);
  assert.ok(loop.answers(repository)?.pulls.at(-1)?.mayMerge?.reasons.some(({ kind }) => kind === "pr-size-not-read"));
  compared.length = 0;
  batches.length = 0;
  baseTip = "f".repeat(40);
  await world.stepTick(loop);
  assert.deepEqual(new Set(compared), new Set(ids));
  assert.equal(batches.flat().length, 11);
  assert.deepEqual(configRefs, [initialTip, baseTip]);
  assert.ok(world.diagnostics.includes("Pull request comparison failed"));
  assert.equal(loop.answers(repository)?.pulls.filter(({ mayMerge }) => mayMerge?.answer === "may-merge").length, 10);
  compared.length = 0;
  await world.stepTick(loop);
  assert.deepEqual(compared, [ids.at(-1)]);
  assert.deepEqual(configRefs, [initialTip, baseTip]);
});

void test("a stored target tip change fences an in-flight readiness answer", async (context) => {
  const firstTip = "c".repeat(40);
  const nextTip = "d".repeat(40);
  const world = await createWorld(context, () => assert.fail("unexpected GitHub call"));
  const store = world.openStore();
  const pull: ReadOpenPull = { number: 1, head: HEAD_ONE, branch: "work", base: "main", baseTip: firstTip,
    conflict: "none", checks: [], checksComplete: true, checkCounts: null, bundle: false };
  const observe = (next: ReadOpenPull) => store.saveRepository(repository, stamp(), (existing) =>
    [compareOpenPull(existing.get(next.number), next, repository, stamp(), null).row]);
  assert.equal(observe(pull), "saved");
  assert.equal(store.observeReviews(repository, [{ number: pull.number, fingerprint: "review" }], START), "saved");
  const generation = store.beginAnswer(repository, pull.number);
  assert.ok(generation !== undefined);
  assert.equal(observe({ ...pull, baseTip: nextTip }), "saved");
  assert.equal(store.list(repository)?.[0]?.baseTip, nextTip);
  store.saveAnswer(repository, pull.number, generation, goodAnswer, false, START, { baseTip: firstTip });
  assert.equal(store.answers(repository, START)?.pulls[0]?.mayMerge?.answer, "waits");
});

void test("compareOpenPull counts each change, keeps last conflict on unknown, counts reruns, and ignores own app checks", () => {
  const buildPass: OpenPullCheck = { name: "build", app: 15368, run: 10, attempt: 1, result: "passed" };
  const lintPass: OpenPullCheck = { name: "lint", app: 15368, run: 10, attempt: 1, result: "passed" };
  const ownCheck: OpenPullCheck = { name: READINESS_CHECK_NAMES[0], app: 777, run: 50, attempt: null, result: "failed" };
  const baseCounts = { state: "SUCCESS", checkRuns: [{ state: "SUCCESS", count: 1 }], statuses: [] };
  const changedCounts = { state: "PENDING", checkRuns: [{ state: "PENDING", count: 1 }], statuses: [] };
  const baseRead: ReadOpenPull = {
    number: 42,
    branch: "feature/a",
    head: HEAD_ONE,
    base: "main",
    conflict: "none",
    checks: [buildPass],
    checksComplete: true,
    checkCounts: baseCounts,
    bundle: false,
  };
  const baseStored: StoredOpenPull = {
    repository: "trig-point/cairn",
    ...baseRead,
    conflict: "none",
    changedAt: "2026-12-29T12:00:00.000Z",
  };
  const nextAt = "2026-12-29T12:02:00.000Z";
  const cases: readonly (readonly [string, StoredOpenPull | undefined, ReadOpenPull, number | null, boolean, StoredOpenPull["conflict"]])[] = [
    ["opened", undefined, baseRead, null, true, "none"],
    ["opened unknown", undefined, { ...baseRead, conflict: "unknown" }, null, true, null],
    ["unchanged", baseStored, baseRead, null, false, "none"],
    ["target tip only", baseStored, { ...baseRead, baseTip: "c".repeat(40) }, null, true, "none"],
    ["another head", baseStored, { ...baseRead, head: HEAD_TWO }, null, true, "none"],
    ["another base", baseStored, { ...baseRead, base: "release" }, null, true, "none"],
    ["conflict came", baseStored, { ...baseRead, conflict: "conflict" }, null, true, "conflict"],
    ["conflict went", { ...baseStored, conflict: "conflict" }, baseRead, null, true, "none"],
    ["unknown keeps none", baseStored, { ...baseRead, conflict: "unknown" }, null, false, "none"],
    ["unknown keeps conflict", { ...baseStored, conflict: "conflict" }, { ...baseRead, conflict: "unknown" }, null, false, "conflict"],
    ["unknown stays null", { ...baseStored, conflict: null }, { ...baseRead, conflict: "unknown" }, null, false, null],
    ["unknown first then no conflict", { ...baseStored, conflict: null }, baseRead, null, true, "none"],
    ["new check", baseStored, { ...baseRead, checks: [lintPass, buildPass] }, null, true, "none"],
    ["gone check", baseStored, { ...baseRead, checks: [] }, null, true, "none"],
    ["rerun same result new attempt", baseStored, { ...baseRead, checks: [{ ...buildPass, attempt: 2 }] }, null, true, "none"],
    ["rerun same result new run", baseStored, { ...baseRead, checks: [{ ...buildPass, run: 11 }] }, null, true, "none"],
    ["check another result", baseStored, { ...baseRead, checks: [{ ...buildPass, result: "failed" }] }, null, true, "none"],
    ["own ledger check ignored", baseStored, { ...baseRead, checks: [buildPass, ownCheck] }, 777, false, "none"],
    ["ledger name from another app counts", baseStored, { ...baseRead, checks: [buildPass, { ...ownCheck, app: 888 }] }, 777, true, "none"],
    ["null ownApp leaves nothing out", baseStored, { ...baseRead, checks: [buildPass, ownCheck] }, null, true, "none"],
    ["counts ignored when complete", baseStored, { ...baseRead, checkCounts: changedCounts }, null, false, "none"],
    ["counts change when incomplete", { ...baseStored, checksComplete: false }, { ...baseRead, checksComplete: false, checkCounts: changedCounts }, null, true, "none"],
    ["counts unchanged when incomplete", { ...baseStored, checksComplete: false }, { ...baseRead, checksComplete: false, checkCounts: baseCounts }, null, false, "none"],
  ];
  for (const [label, stored, read, ownApp, changed, conflict] of cases) {
    const outcome = compareOpenPull(stored, read, "trig-point/cairn", nextAt, ownApp);
    assert.deepEqual(
      [outcome.changed, outcome.row.conflict, outcome.row.changedAt],
      [changed, conflict, changed ? nextAt : stored!.changedAt],
      label,
    );
  }
  const throughUnknown = compareOpenPull(baseStored, { ...baseRead, conflict: "unknown" }, "trig-point/cairn", nextAt, null);
  const backToNone = compareOpenPull(throughUnknown.row, baseRead, "trig-point/cairn", "2026-12-29T12:04:00.000Z", null);
  assert.deepEqual([throughUnknown.changed, backToNone.changed, backToNone.row.changedAt], [false, false, baseStored.changedAt]);
});

void test("paged reads collect all pages, keep every row when a later page fails, and drop closed or merged pulls on a complete read", async (context) => {
  let round = 1;
  const world = await createWorld(context, (call) => {
    if (round === 1) {
      return call.variables.after === null
        ? pageReply("trig-point/cairn", [pullNode(1), pullNode(99, { base: "develop" })], { hasNextPage: true, endCursor: "cursor-1" })
        : pageReply("trig-point/cairn", [pullNode(2), pullNode(3)]);
    }
    if (round === 2) {
      return call.variables.after === null
        ? pageReply("trig-point/cairn", [pullNode(1)], { hasNextPage: true, endCursor: "cursor-1" })
        : new Response("down", { status: 503 });
    }
    return pageReply("trig-point/cairn", [pullNode(1)]);
  });
  const store = world.openStore();
  const loop = world.startLoop(store);
  await loop.settled();
  assert.deepEqual(store.list("trig-point/cairn")?.map((pull) => pull.number), [1, 2, 3]);

  round = 2;
  await world.stepTick(loop);
  assert.deepEqual(store.list("trig-point/cairn")?.map((pull) => pull.number), [1, 2, 3]);
  assert.deepEqual(store.repositoryStatus("trig-point/cairn"), {
    repository: "trig-point/cairn",
    lastGoodAt: "2026-12-29T12:00:00.000Z",
    failingSince: "2026-12-29T12:02:00.000Z",
    failure: "http-503",
  });

  round = 3;
  await world.stepTick(loop);
  assert.deepEqual(store.list("trig-point/cairn")?.map((pull) => pull.number), [1]);
  assert.equal(store.repositoryStatus("trig-point/cairn")?.failure, null);
});

void test("stores more than 100 checks as incomplete and marks merge-queue bundles", async (context) => {
  const world = await createWorld(context, () => pageReply("trig-point/cairn", [
    pullNode(10, { contexts: [checkNode("build", { run: 10, attempt: 1 }), statusNode("deploy", "SUCCESS")] }),
    pullNode(11, { totalCount: 101, hasNextPage: true, contexts: [checkNode("build", { run: 11, attempt: 1 })] }),
    pullNode(12, { branch: "mergify/merge-queue/main/pr-10" }),
  ]));
  const store = world.openStore();
  const loop = world.startLoop(store);
  await loop.settled();
  assert.deepEqual(
    store.list("trig-point/cairn")?.map(({ number, checksComplete, bundle, checks }) => ({
      number,
      checksComplete,
      bundle,
      names: checks.map((check) => check.name),
    })),
    [
      { number: 10, checksComplete: true, bundle: false, names: ["build", "deploy"] },
      { number: 11, checksComplete: false, bundle: false, names: ["build"] },
      { number: 12, checksComplete: true, bundle: true, names: ["build"] },
    ],
  );
});

void test("keeps rows, last good time, failing since, and reason across consecutive failures and clears them on recovery", async (context) => {
  let round = 1;
  const world = await createWorld(context, () => {
    if (round === 1) return pageReply("trig-point/cairn", [pullNode(10), pullNode(11)]);
    if (round === 2 || round === 3) return new Response("down", { status: 503 });
    if (round === 4) return Promise.reject(new TypeError("network lost"));
    return pageReply("trig-point/cairn", [pullNode(10)]);
  });
  const store = world.openStore();
  const loop = world.startLoop(store);
  await loop.settled();

  round = 2;
  await world.stepTick(loop);
  round = 3;
  await world.stepTick(loop);
  assert.equal(world.diagnostics.length, 1);

  round = 4;
  await world.stepTick(loop);
  assert.equal(world.diagnostics.length, 2);
  assert.deepEqual(store.repositoryStatus("trig-point/cairn"), {
    repository: "trig-point/cairn",
    lastGoodAt: "2026-12-29T12:00:00.000Z",
    failingSince: "2026-12-29T12:02:00.000Z",
    failure: "unreachable",
  });
  assert.deepEqual(store.list("trig-point/cairn")?.map((pull) => pull.number), [10, 11]);

  round = 5;
  await world.stepTick(loop);
  assert.deepEqual(store.repositoryStatus("trig-point/cairn"), {
    repository: "trig-point/cairn",
    lastGoodAt: "2026-12-29T12:08:00.000Z",
    failingSince: null,
    failure: null,
  });
  assert.deepEqual(store.list("trig-point/cairn")?.map((pull) => pull.number), [10]);
});

void test("saves private repository pulls with refused checks on default and other branches and tracks check_counts changes while incomplete", async (context) => {
  let round = 1;
  const refusedError = (pullIndex: number) => ({
    type: "FORBIDDEN",
    message: "Resource not accessible by personal access token",
    path: ["repository", "pullRequests", "nodes", pullIndex, "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0],
  });
  const world = await createWorld(context, () => {
    const counts = round === 3
      ? [{ state: "SUCCESS", count: 1 }]
      : [{ state: "PENDING", count: 1 }];
    const rollupState = round === 3 ? "SUCCESS" : "PENDING";
    const statusCounts = [{ state: "SUCCESS", count: 1 }];
    const errors = round === 4
      ? [refusedError(0), { type: "SERVICE_UNAVAILABLE", message: "transient", path: ["repository", "pullRequests"] }]
      : [refusedError(0), refusedError(1)];
    return pageReply(
      "trig-point/agent-config",
      [
        pullNode(7, {
          rollupState,
          checkRunCounts: counts,
          statusCounts,
          contexts: [null, statusNode("deploy", "SUCCESS")],
          totalCount: 2,
        }),
        pullNode(8, {
          base: "develop",
          rollupState: "FAILURE",
          checkRunCounts: [{ state: "FAILURE", count: 1 }],
          contexts: [null],
          totalCount: 1,
        }),
      ],
      { errors },
    );
  });
  const store = world.openStore();
  const loop = world.startLoop(store, () => ["trig-point/agent-config"]);
  await loop.settled();
  assert.deepEqual(
    store.list("trig-point/agent-config")?.map(({ number, checksComplete, checks, changedAt }) => ({
      number,
      checksComplete,
      names: checks.map((check) => check.name),
      changedAt,
    })),
    [{ number: 7, checksComplete: false, names: ["deploy"], changedAt: "2026-12-29T12:00:00.000Z" }],
  );

  // Same counts: no change.
  round = 2;
  await world.stepTick(loop);
  assert.equal(store.list("trig-point/agent-config")?.[0]?.changedAt, "2026-12-29T12:00:00.000Z");

  // Counts change while checksComplete is false: counts as a change.
  round = 3;
  await world.stepTick(loop);
  assert.equal(store.list("trig-point/agent-config")?.[0]?.changedAt, "2026-12-29T12:04:00.000Z");
  assert.deepEqual(store.list("trig-point/agent-config")?.[0]?.checkCounts, {
    state: "SUCCESS",
    checkRuns: [{ state: "SUCCESS", count: 1 }],
    statuses: [{ state: "SUCCESS", count: 1 }],
  });

  // Any non-refused error alongside refused checks still fails the read and preserves stored rows.
  round = 4;
  await world.stepTick(loop);
  assert.equal(store.repositoryStatus("trig-point/agent-config")?.failure, "read-error");
  assert.equal(store.list("trig-point/agent-config")?.length, 1);
});

void test("saves pull requests refused at statusCheckRollup or contexts as incomplete alongside readable pulls", async (context) => {
  const world = await createWorld(context, () => pageReply(
    "trig-point/agent-config",
    [
      pullNode(30, { rollup: null }),
      pullNode(31, { rollupState: "FAILURE", contexts: null }),
      pullNode(32),
    ],
    {
      errors: [
        { type: "FORBIDDEN", message: "refused rollup", path: ["repository", "pullRequests", "nodes", 0, "commits", "nodes", 0, "commit", "statusCheckRollup"] },
        { type: "FORBIDDEN", message: "refused contexts", path: ["repository", "pullRequests", "nodes", 1, "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts"] },
      ],
    },
  ));
  const store = world.openStore();
  const loop = world.startLoop(store, () => ["trig-point/agent-config"]);
  await loop.settled();
  assert.deepEqual(
    store.list("trig-point/agent-config")?.map(({ number, checksComplete, checks, checkCounts }) => ({
      number,
      checksComplete,
      checks,
      checkCounts,
    })),
    [
      { number: 30, checksComplete: false, checks: [], checkCounts: null },
      { number: 31, checksComplete: false, checks: [], checkCounts: null },
      {
        number: 32,
        checksComplete: true,
        checks: [{ name: "build", app: 15368, run: 10, attempt: 1, result: "passed" }],
        checkCounts: { state: "SUCCESS", checkRuns: [{ state: "SUCCESS", count: 1 }], statuses: [] },
      },
    ],
  );
  assert.equal(store.repositoryStatus("trig-point/agent-config")?.failure, null);
});

void test("saves a pull request with mismatched head commit as incomplete with no checks instead of failing the list", async (context) => {
  const world = await createWorld(context, () => pageReply("trig-point/cairn", [
    pullNode(20, { head: HEAD_TWO, commitOid: HEAD_ONE }),
    pullNode(21),
  ]));
  const store = world.openStore();
  const loop = world.startLoop(store);
  await loop.settled();
  assert.deepEqual(
    store.list("trig-point/cairn")?.map(({ number, head, checksComplete, checks }) => ({
      number,
      head,
      checksComplete,
      checks,
    })),
    [
      { number: 20, head: HEAD_TWO, checksComplete: false, checks: [] },
      { number: 21, head: HEAD_ONE, checksComplete: true, checks: [{ name: "build", app: 15368, run: 10, attempt: 1, result: "passed" }] },
    ],
  );
  assert.equal(store.repositoryStatus("trig-point/cairn")?.failure, null);
});

void test("preserves change times across a host restart and shares the file across readiness tables", async (context) => {
  const world = await createWorld(context, () => pageReply("trig-point/cairn", [pullNode(5)]));
  const firstStore = world.openStore();
  const firstLoop = world.startLoop(firstStore);
  await firstLoop.settled();
  assert.equal(firstStore.list("trig-point/cairn")?.[0]?.changedAt, "2026-12-29T12:00:00.000Z");
  firstLoop.stop();
  firstStore.close();

  const sibling = openReadinessDatabase(world.path, "CREATE TABLE IF NOT EXISTS answers (id TEXT PRIMARY KEY) STRICT;");
  world.closers.push(() => {
    if (sibling.isOpen) sibling.close();
  });
  sibling.prepare("INSERT INTO answers VALUES ('ok')").run();
  sibling.close();

  world.clock.now += PR_STATUS_INTERVAL_MS;
  const secondStore = world.openStore();
  const secondLoop = world.startLoop(secondStore);
  await secondLoop.settled();
  assert.equal(secondStore.list("trig-point/cairn")?.[0]?.changedAt, "2026-12-29T12:00:00.000Z");
});

void test("keeps rows, reports one diagnostic when the file is locked during a write, and saves on the next read", async (context) => {
  let head = HEAD_ONE;
  const world = await createWorld(context, () => pageReply("trig-point/cairn", [pullNode(5, { head })]));
  const store = world.openStore();
  const loop = world.startLoop(store);
  await loop.settled();
  assert.equal(store.list("trig-point/cairn")?.[0]?.head, HEAD_ONE);

  const locker = new DatabaseSync(world.path);
  world.closers.push(() => {
    if (locker.isOpen) locker.close();
  });
  locker.exec("BEGIN IMMEDIATE");
  head = HEAD_TWO;
  await world.stepTick(loop);
  await world.stepTick(loop);
  assert.equal(world.diagnostics.length, 1);
  assert.equal(store.list("trig-point/cairn")?.[0]?.head, HEAD_ONE);

  locker.exec("ROLLBACK");
  locker.close();
  await world.stepTick(loop);
  assert.equal(store.list("trig-point/cairn")?.[0]?.head, HEAD_TWO);
  assert.equal(store.repositoryStatus("trig-point/cairn")?.lastGoodAt, "2026-12-29T12:06:00.000Z");
});

void test("runs one call at a time per repository and writes nothing after the host stops during a call", async (context) => {
  let activeHold: PromiseWithResolvers<void> | undefined;
  let activeStart: PromiseWithResolvers<void> | undefined;
  let head = HEAD_ONE;
  const world = await createWorld(context, async (call) => {
    if (activeHold !== undefined) {
      const hold = activeHold;
      const start = activeStart;
      activeHold = undefined;
      activeStart = undefined;
      start?.resolve();
      await new Promise<void>((resolve, reject) => {
        call.signal?.addEventListener("abort", () => reject(call.signal?.reason as Error), { once: true });
        void hold.promise.then(resolve);
      });
    }
    return pageReply("trig-point/cairn", [pullNode(5, { head })]);
  });
  const store = world.openStore();
  const loop = world.startLoop(store);
  await loop.settled();
  assert.equal(store.list("trig-point/cairn")?.[0]?.head, HEAD_ONE);

  // Overlapping tick while a call is held must not queue a second call once the first resolves.
  const beforeHold = world.calls.length;
  activeHold = Promise.withResolvers<void>();
  activeStart = Promise.withResolvers<void>();
  const releaseFirst = activeHold;
  const startedFirst = activeStart;
  const inFlightTick = world.stepTick(loop);
  await startedFirst.promise;
  const overlappingTick = world.stepTick(loop);
  releaseFirst.resolve();
  await Promise.all([inFlightTick, overlappingTick]);
  assert.equal(world.calls.length, beforeHold + 1);

  // Stopping during a second held call aborts it and writes nothing after the stop.
  activeHold = Promise.withResolvers<void>();
  activeStart = Promise.withResolvers<void>();
  const startedSecond = activeStart;
  head = HEAD_TWO;
  const stoppedTick = world.stepTick(loop);
  await startedSecond.promise;
  loop.stop();
  await stoppedTick;
  assert.equal(world.hasPendingTick(), false);
  assert.equal(store.list("trig-point/cairn")?.[0]?.head, HEAD_ONE);
  assert.deepEqual(store.repositoryStatus("trig-point/cairn"), {
    repository: "trig-point/cairn",
    lastGoodAt: "2026-12-29T12:04:00.000Z",
    failingSince: null,
    failure: null,
  });
});
