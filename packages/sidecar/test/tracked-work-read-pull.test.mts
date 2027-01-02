import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { MAY_START_LIMIT_MS, mergeCheckAnswerSchema, READINESS_CHECK_NAMES, type MergeCheckAnswer } from "@cairn/contract";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import { VERIFICATION_PACKETS_SUFFIX } from "@cairn/contract/host-state-list";
import { mergeStopReasonsOf, type MergeReason } from "@cairn/contract/lifted-stops";
import type { MergeReview } from "@cairn/contract/review-history-tools";
import { REVIEWS_SUBJECT, type ExternalRef, type RefreshScope, type ScopeFor } from "@cairn/contract/tracked-work";
import type { HostReviewRead } from "../src/host-review-reads.ts";
import { WaitingPullRequests } from "../src/lifted-stops-route.ts";
import { mergeSwitchTarget } from "../src/pull-request-merge-check.ts";
import { readinessWait } from "../src/may-merge.ts";
import { ReadinessOpenPullsStore } from "../src/readiness-open-pulls-store.ts";
import { LiftedStopStore } from "../src/lifted-stops.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { KeptReads } from "../src/operator-lookup.ts";
import { membersToRead } from "../src/tracked-work-pr-status.ts";
import { allowsRepository, createTrackedWorkDispositions, type TrackedWorkAccess } from "../src/tracked-work-read.ts";
import { createReadPullNow, type FreshPullReading, type PullDesignDecisionReader } from "../src/tracked-work-read-pull.ts";
import { VerificationPacketsStore } from "../src/verification-packets-store.ts";
import { openFastStore } from "./support/tracked-work-fast-store.mts";

const REPO = "trig-point/cairn";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const STORED_AT = "2026-12-28T00:00:00.000Z";
const LIVE_TIME = Date.parse(STORED_AT) + 60_000;
const PROJECT = { connectionId: "linear", externalId: "project" };
const ISSUE = { connectionId: "linear", externalId: "issue" };
const REQUIRED = { name: "ci-result", app: null, sources: ["rule"] as const };
const TICKET = { key: "CAI-1", title: "Ticket", url: new URL("/cai/issue/CAI-1", LINEAR_GRAPHQL_ENDPOINT).href,
  project: null, updatedAt: STORED_AT, status: { name: "Done", category: "completed" } } as const;

function trackedStore(context: TestContext, linkCount: number) {
  const opened = openFastStore(":memory:", { busyTimeoutMs: 0 });
  assert.equal(opened.kind, "opened");
  const { store } = opened;
  context.after(() => store.close());
  const put = (subject: ExternalRef, scope: RefreshScope, snapshot: object, readAt = STORED_AT) => {
    const started = store.beginRefresh(subject, scope, readAt);
    assert.equal(started.kind, "begun");
    assert.equal(store.commitRefresh(started.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot } as never).kind, "accepted");
  };
  assert.equal(store.register({ projectRef: PROJECT, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  const issues = Array.from({ length: linkCount }, (_unused, index) => ({ ...ISSUE, externalId: `${ISSUE.externalId}-${index}` }));
  put(PROJECT, { role: "membership" }, { members: issues.map((issueRef, index) => ({ issueRef, presence: "present", identifier: `CAI-${index + 1}`,
    title: TICKET.title, url: TICKET.url, teamId: "team", workflowStateId: "state", workflowStateName: "In Progress",
    category: "started", priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: STORED_AT, completedAt: null })) });
  for (const issue of issues) put(issue, { role: "open-links" }, { links: [{ prRef: { connectionId: "github", externalId: `${REPO}#1` } }] });
  assert.equal(store.saveRequiredChecks(REPO, { branches: new Map([["main", { checks: [REQUIRED] }]]) }, STORED_AT).kind, "saved");
  return { store, put, issues };
}

type SizeFixture = { files?: unknown; compareStatus?: number; config?: string; configStatus?: number };

const hangUntilAbort = (signal: AbortSignal | null | undefined) => new Promise<Response>((_resolve, reject) => {
  assert.ok(signal);
  signal.addEventListener("abort", () => reject(new Error("Fixture request aborted", { cause: signal.reason })), { once: true });
});

function sizeResponse(address: string, size: SizeFixture | undefined, baseTip: string | undefined): Response | undefined {
  if (address.includes("/compare/")) return Response.json({ base_commit: { sha: address.split("/compare/")[1]?.split("...")[0] },
    merge_base_commit: { sha: "c".repeat(40) },
    files: size === undefined ? [{ filename: "src/a.ts", status: "modified", additions: 1, deletions: 0 }] : size.files,
  }, { status: size?.compareStatus ?? 200 });
  if (!address.includes("/contents/")) return undefined;
  assert.equal(new URL(address).searchParams.get("ref"), baseTip);
  const config = size?.config;
  return Response.json(config === undefined ? {} : { type: "file", encoding: "base64", content: Buffer.from(config).toString("base64") },
    { status: size?.configStatus ?? (config === undefined ? 404 : 200) });
}

function fixture(context: TestContext, options: { reviewCommit?: string; changed?: boolean; missingCheck?: boolean; reviewDown?: boolean; hangReview?: boolean;
  holdBoard?: boolean; retargeted?: boolean; rulesDown?: boolean; reviewBusy?: boolean; linkCount?: number; lateTicket?: boolean; hangRules?: boolean; hangHead?: boolean; holdVerification?: boolean; holdAccess?: boolean; mergeable?: readonly string[]; hangSize?: boolean; hangFinalRules?: boolean;
  omitLinear?: boolean; nothingRequired?: boolean; inQueue?: boolean; headCommit?: string; targetBranch?: string; pullNumber?: number;
  baseTips?: readonly [string, string, string?];
  verificationPackets?: Parameters<typeof createReadPullNow>[0]["verificationPackets"];
  packetDiagnostics?: (error: unknown) => void;
  conclusion?: "CANCELLED" | "TIMED_OUT" | "STALE" | "ACTION_REQUIRED" | "SUCCESS";
  checkName?: string; failedStatus?: boolean; proofFiles?: number;
  size?: SizeFixture;
  conflictAfterVerification?: boolean;
  closedOnFinalRead?: boolean; titleChangedOnFinalRead?: boolean; finalReadAt?: number;
  merge?: NonNullable<Parameters<typeof createReadPullNow>[0]["merge"]>; plan?: "free" | "paid" | "unknown";
  noGitHub?: boolean; rulesChange?: boolean; productionApp?: number | null; malformedRules?: "type" | "enforcement"; queuedAtFinish?: boolean; beforeFinal?: () => void;
  lifts?: LiftedStopStore; designDecision?: PullDesignDecisionReader; onReading?: (repository: string, number: number, reading: FreshPullReading) => void } = {}) {
  const { store, put, issues } = trackedStore(context, options.linkCount ?? 1);
  const deadlines = new Map<() => void, number>();
  const accessEntered = Promise.withResolvers<void>();
  const releaseAccess = Promise.withResolvers<void>();
  let accesses = 0;
  let mergeableReads = 0;
  let mergeableWaits = 0;
  const mergeableWaitEntered = Promise.withResolvers<void>();
  const secondMergeableWaitEntered = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<void>();
  const rulesEntered = Promise.withResolvers<void>();
  const ticketEntered = Promise.withResolvers<void>();
  const releaseTicket = Promise.withResolvers<void>();
  const releaseVerification = Promise.withResolvers<void>();
  const advance = (elapsed: number) => {
    simulatedMs = elapsed;
    clock = LIVE_TIME + elapsed;
    for (const [expire, due] of [...deadlines]) if (due <= simulatedMs) { deadlines.delete(expire); expire(); }
  };
  const enteredBoard = Promise.withResolvers<void>();
  const releaseBoard = Promise.withResolvers<Response>();
  let heads = 0, ruleReads = 0;
  let simulatedMs = 0;
  let clock = LIVE_TIME;
  const now = () => new Date(clock++);
  const currentHead = options.headCommit ?? HEAD;
  const currentBranch = options.targetBranch ?? "main";
  const pullNumber = options.pullNumber ?? 1;
  const baseTips = options.baseTips ?? (options.hangRules ? [] : ["c".repeat(40), "c".repeat(40)]);
  const address = { repository: REPO, number: pullNumber, head: currentHead, targetBranch: currentBranch };
  const reviewedBaseTips: string[] = [];
  const review: HostReviewRead = async (operation) => {
    const baseTip = baseTips[heads > 1 ? 1 : 0];
    if (baseTip !== undefined) reviewedBaseTips.push(baseTip);
    const scoped = baseTip === undefined ? address : { ...address, baseTip, mergeBase: "c".repeat(40), headFiles: ["src/a.ts"] };
    if (options.size === undefined) assert.deepEqual(operation, { name: "host_merge_reviews", arguments: { pullRequests: [scoped] } });
    if (options.hangReview) return new Promise(() => undefined);
    if (options.reviewBusy) return { outcome: "busy" };
    if (options.reviewDown) return { outcome: "unavailable", reason: "data-host-unavailable" };
    const round = { number: 1, result: "SHIP", commit: options.reviewCommit ?? currentHead, at: STORED_AT, worst: "none", touches: [] };
    return { outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify([{ ...scoped, round,
      ...(options.verificationPackets !== undefined && { risk: { state: "answered", level: "quick", reasons: [] },
        proof: { reviewed: round.commit, mergeBase: "c".repeat(40), version: 5, runs: [{ machine: "m5", runId: "r-1" }],
          files: Array.from({ length: options.proofFiles ?? 1 }, (_, index) => ({ path: index === 0 ? "src/a.ts" : `src/${index}.ts`, readers: ["codex", "sonnet"] })),
          excludedPaths: [], reviewServiceVersion: "0.1.0",
          aidbReview: { status: "published", path: "_global/review.md", sha256: "e".repeat(64), publishedAt: STORED_AT } } }),
      headCount: { result: "passed", size: "full", missing: [], openHolds: [], unrecordedRuns: [], reviewers: [] }, repair: { result: "not-needed" },
      basis: { reviewed: currentHead }, findings: [], declinedHolds: [], newerRuns: [] }]) }] } };
  };
  const answerHead = async (query: string) => {
    if (query.includes("MergeSwitchRepository")) return { nameWithOwner: REPO, databaseId: 42, isPrivate: true };
    heads++;
    if (heads === 3) {
      if (options.finalReadAt !== undefined) advance(options.finalReadAt);
      options.beforeFinal?.();
    }
    const final = heads > 1;
    if (final) {
      verified.resolve();
      if (options.holdVerification) await releaseVerification.promise;
    }
    return { nameWithOwner: "Trig-Point/Cairn", databaseId: 42, owner: { databaseId: 11 }, isPrivate: options.plan !== undefined,
      pullRequest: { title: options.titleChangedOnFinalRead && heads > 2 ? "Edited" : "Use the relay", body: "",
        mergeable: "MERGEABLE", isInMergeQueue: options.queuedAtFinish === true && heads > 1, state: options.closedOnFinalRead && heads > 2 ? "CLOSED" : "OPEN", headRefOid: options.changed && final ? OTHER : currentHead,
      baseRefName: options.retargeted && final ? "next" : currentBranch, baseRefOid: heads > 2 ? baseTips[2] ?? baseTips[1] : baseTips[final ? 1 : 0] } };
  };
  const answerRules = async (signal: AbortSignal | null | undefined) => {
    rulesEntered.resolve();
    if (options.hangRules || (options.hangFinalRules && ++ruleReads > 1)) return new Promise<Response>((_resolve, reject) => {
      assert.ok(signal);
      signal.addEventListener("abort", () => reject(new Error("Fixture request aborted", { cause: signal.reason })), { once: true });
    });
    if (options.rulesDown) return Response.json({}, { status: 503 });
    let requiredStatusChecks = (options.nothingRequired ? [] : [options.checkName ?? REQUIRED.name, ...(options.missingCheck ? ["new-required"] : [])])
      .map((check): { context: string; integrationId: number | null } => ({ context: check, integrationId: null }));
    if (options.rulesChange && ++ruleReads > 1) requiredStatusChecks = [{ context: "new-rule", integrationId: null }];
    if (options.productionApp !== undefined) requiredStatusChecks.push({ context: READINESS_CHECK_NAMES[0], integrationId: options.productionApp });
    const repository = { nameWithOwner: REPO, pr0: { state: "OPEN", baseRefName: currentBranch,
      baseRef: { rules: { totalCount: 2, nodes: [{ type: "REQUIRED_CODE_SCANNING_RESULTS", repositoryRuleset: { enforcement: "ACTIVE" } },
        { type: options.malformedRules === "type" ? ["REQUIRED_STATUS_CHECKS"] : "REQUIRED_STATUS_CHECKS",
        repositoryRuleset: { enforcement: options.malformedRules === "enforcement" ? ["ACTIVE"] : "ACTIVE" }, parameters: { requiredStatusChecks } }] } } } };
    return Response.json({ data: { repository } });
  };
  const rulesets = () => options.plan === "paid" ? Response.json([])
    : Response.json({ message: options.plan === "free" ? "Upgrade to GitHub Pro or make this repository public to enable this feature." : "Forbidden" }, { status: 403 });
  const { conclusion } = options;
  const checkName = options.checkName ?? REQUIRED.name;
  const checkNodes = [...conclusion === undefined || options.failedStatus ? [{ __typename: "StatusContext", context: checkName, state: options.failedStatus ? "FAILURE" : "SUCCESS" }] : [],
    ...conclusion === undefined ? [] : [{ __typename: "CheckRun", name: checkName, databaseId: 47, status: "COMPLETED", conclusion }]];
  const github = new GitHubMergeReader({ now, refreshIntervalMs: 120_000,
    access: async () => {
      if (++accesses === 2 && options.holdAccess) {
        accessEntered.resolve();
        await releaseAccess.promise;
      }
      if (options.noGitHub) return { kind: "no-access", reason: "missing" };
      return { kind: "ready", generation: "fixture", token: "fixture" };
    },
    fetchRequest: async (url, init) => {
      const address = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (address.endsWith("/rulesets")) return rulesets();
      if (address.includes("/branches/")) return Response.json({ protection: { enabled: false } });
      if (address.includes("/actions/runs")) return Response.json({ total_count: 0, workflow_runs: [] });
      if (options.hangSize && address.includes("/contents/")) return hangUntilAbort(init?.signal);
      const diff = sizeResponse(address, options.size, baseTips[Number(heads > 1)]);
      if (diff !== undefined) return diff;
      const { query, variables } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { query: string; variables: Record<string, unknown> };
      if (query === "board" && options.holdBoard) {
        enteredBoard.resolve();
        return releaseBoard.promise;
      }
      const answerQuery = async (): Promise<Response | object> => {
        if (/ReadinessHead|MergeSwitchRepository/u.test(query)) {
          if (options.hangHead && !query.includes("MergeSwitchRepository")) return hangUntilAbort(init?.signal);
          return await answerHead(query);
        }
        if (query.includes("RequiredChecks")) return answerRules(init?.signal);
        if (query.includes("ReadinessMergeable")) {
          const list = options.mergeable ?? ["MERGEABLE"];
          const state = options.conflictAfterVerification && heads > 1 ? "CONFLICTING" : list[Math.min(mergeableReads++, list.length - 1)]!;
          return { pullRequest: { headRefOid: currentHead, baseRefName: currentBranch, mergeable: state } };
        }
        assert.match(query, /object\(expression: \$head\)/u);
        assert.equal(variables.head, currentHead);
        const list = options.mergeable ?? ["MERGEABLE"];
        const state = options.conflictAfterVerification && heads > 1 ? "CONFLICTING" : list[Math.min(mergeableReads++, list.length - 1)]!;
        const contexts = { totalCount: checkNodes.length, pageInfo: { hasNextPage: false }, nodes: checkNodes };
        return { pullRequest: { headRefOid: currentHead, baseRefName: currentBranch, mergeable: state, isMergeQueueEnabled: options.inQueue ?? false, isInMergeQueue: options.inQueue ?? false,
          potentialMergeCommit: null }, object: { oid: currentHead, statusCheckRollup: { contexts } } };
      };
      const answered = await answerQuery();
      if (answered instanceof Response) return answered;
      return Response.json({ data: { repository: answered, rateLimit: { cost: 1, limit: 5000, remaining: 4900,
        resetAt: new Date(LIVE_TIME + 3_600_000).toISOString() } } });
    } });
  const reader = createReadPullNow({ github, reviews: review, store: () => options.merge === undefined ? store : undefined, now,
    designDecision: options.designDecision, verificationPackets: options.verificationPackets,
    ...(options.merge === undefined ? {} : { merge: options.merge }),
    ...(options.lifts === undefined ? {} : { lifts: options.lifts }),
    ...(options.onReading === undefined ? {} : { onReading: options.onReading }),
    ...(options.omitLinear === true && { omitLinear: true }),
    schedule: (delay, callback) => {
      if (delay === 1_000 || delay === 3_000) {
        if (++mergeableWaits === 1) mergeableWaitEntered.resolve();
        else secondMergeableWaitEntered.resolve();
      }
      deadlines.set(callback, simulatedMs + delay);
      return () => { deadlines.delete(callback); };
    },
    linkScopesToRead: (project) => {
      assert.notEqual(options.omitLinear, true, "host-only reads never look up ticket links");
      const membership = store.readObservation(project, { role: "membership" });
      const scopes: { issueRef: ExternalRef; scope: ScopeFor<"links" | "open-links"> }[] =
        membersToRead(membership, new Set()).map((issueRef) => ({ issueRef, scope: { role: "open-links" } }));
      if ("confirmed" in membership) {
        for (const member of membership.confirmed?.snapshot?.members ?? []) {
          if (member.presence === "present" && member.completion !== null) {
            scopes.push({ issueRef: member.issueRef, scope: { role: "links", completion: member.completion } });
          }
        }
      }
      return scopes;
    },
    ticketReads: new KeptReads(0),
    choose: () => ({ scope: { holder: "linear", context: "fixture" }, reader: {
      readTicket: async () => {
        ticketEntered.resolve();
        if (options.lateTicket) await releaseTicket.promise;
        return { kind: "read", ticket: TICKET, earlierKeys: [], project: null };
      } } }),
    shutdown: new AbortController().signal, diagnostics: options.packetDiagnostics ?? assert.ifError,
  });
  return { read: (requestedRepository = REPO) => reader(requestedRepository, pullNumber), reader, deadlines, github, enteredBoard, releaseBoard, store, verified, reviewedBaseTips,
    advance, rulesEntered, ticketEntered, releaseTicket, releaseVerification, put, issues, accessEntered, releaseAccess, mergeableWaitEntered, secondMergeableWaitEntered };
}

void test("two asked reads displace the background read without an interactive busy reply", async (context) => {
  const world = fixture(context, { holdAccess: true });
  const background = world.reader(REPO, 1, undefined, {
    ownApp: null, signal: new AbortController().signal,
    prSize: { kind: "read", lines: 1, limit: 600 },
    required: { value: { checks: [REQUIRED] }, readAt: STORED_AT },
    review: { readAt: STORED_AT, value: {
      repository: REPO, number: 1, head: HEAD, targetBranch: "main", round: null, basis: { reviewed: HEAD },
      repair: { result: "not-needed" }, headCount: { result: "passed", missing: [], openHolds: [], unrecordedRuns: [], reviewers: [] },
      newerRuns: [], findings: [], declinedHolds: [],
    } },
  });
  await world.accessEntered.promise;
  const first = world.read(), second = world.read();
  assert.deepEqual(await background, { kind: "not-read", reason: "Displaced by an interactive read" });
  world.releaseAccess.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(({ kind }) => kind), ["reading", "reading"]);
});

void test("a target advance rereads conflict checks and rejects a second move", async (context) => {
  const baseTips = ["d".repeat(40), "e".repeat(40), "f".repeat(40)] as const;
  const conflict = await fixture(context, { baseTips: [baseTips[0], baseTips[1]], conflictAfterVerification: true, closedOnFinalRead: true, omitLinear: true }).read();
  assert.equal(conflict.kind, "reading");
  assert.equal(conflict.state, "CLOSED");
  assert.deepEqual(conflict.mayMerge.reasons.map(({ kind }) => kind), ["conflict"]);
  const movedAgain = await fixture(context, { baseTips, omitLinear: true }).read();
  assert.deepEqual(movedAgain, { kind: "not-read", reason: "The target moved while rereading the checks" });
});

void test("advancing the target tip keeps a fresh pull read when the merge base stays the same", async (context) => {
  const baseTips = ["d".repeat(40), "e".repeat(40)] as const;
  const world = fixture(context, { baseTips, omitLinear: true });
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.equal(answer.baseTip, baseTips[1]);
  assert.deepEqual(world.reviewedBaseTips, [...baseTips]);
  assert.equal(answer.review.kind, "read");
  assert.equal(answer.mayMerge.answer, "may-merge");
});

void test("an interactive read finishes while the background branch lookup is held", async (context) => {
  const world = fixture(context, { holdAccess: true });
  const controller = new AbortController();
  context.after(() => { controller.abort(); world.releaseAccess.resolve(); });
  const background = world.github.freshSource("trig-point", controller.signal, "readiness-background");
  await background.query({ query: "ReadinessHead", variables: {} });
  const rules = background.readBranch(REPO, "main");
  await world.accessEntered.promise;
  const reading = world.read();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  world.advance(MAY_START_LIMIT_MS);
  const result = await reading;
  assert.equal(result.kind, "reading");
  controller.abort();
  world.releaseAccess.resolve();
  assert.deepEqual(await rules, { failure: "aborted" });
});

void test("Reads and dates the head, checks, review and live ticket beside a held board send", async (context) => {
  const world = fixture(context, { holdBoard: true });
  const board = world.github.sendCall("trig-point", { query: "board", variables: {} }, new AbortController().signal);
  try {
    await world.enteredBoard.promise;
    const answer = await world.read();
    assert.equal(answer.kind, "reading");
    assert.equal(answer.commit, HEAD);
    assert.equal(answer.branch, "main");
    assert.ok(answer.verifiedAt > answer.headReadAt);
    assert.equal(answer.required.kind, "read");
    assert.deepEqual(answer.required.value, [REQUIRED]);
    assert.equal(answer.checks.kind, "read");
    assert.equal(answer.checks.value.answer, "passed");
    assert.ok(answer.checks.readAt > answer.required.readAt);
    assert.equal(answer.review.kind, "read");
    assert.equal(answer.review.value.kind, "round");
    assert.ok(answer.review.readAt > STORED_AT);
    assert.equal(answer.ticket.kind, "read");
    assert.equal(answer.ticket.value.kind, "linked");
    assert.deepEqual(answer.ticket.value.link, { key: TICKET.key, readAt: STORED_AT });
    assert.equal(answer.ticket.value.state.kind, "read");
    assert.equal(answer.ticket.value.state.value.status.category, "completed");
    assert.ok(answer.ticket.value.state.readAt > STORED_AT);
    assert.equal(answer.mayMerge.answer, "may-merge");
    assert.equal(answer.mayMerge.factsAt, answer.headReadAt);
  } finally {
    world.releaseBoard.resolve(Response.json({ data: {} }));
    await board;
  }
});

void test("A host-only pull request read skips Linear and reports nothing required, the queue or a conflict", async (context) => {
  for (const [options, reasons] of [
    [{ nothingRequired: true }, []],
    [{ nothingRequired: true, inQueue: true }, ["in-merge-queue"]],
    [{ rulesDown: true, mergeable: ["CONFLICTING"] }, ["conflict"]],
  ] as const) {
    const answer = await fixture(context, { ...options, omitLinear: true }).read();
    assert.equal(answer.kind, "reading");
    assert.deepEqual(answer.ticket, { kind: "not-read", reason: "Linear lookup omitted" });
    assert.deepEqual(answer.mayMerge.reasons.map(({ kind }) => kind), reasons);
  }
});

void test("Names the failed review source and keeps the other facts", async (context) => {
  const answer = await fixture(context, { reviewDown: true }).read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.review, { kind: "not-read", reason: "data-host-unavailable" });
  assert.equal(answer.checks.kind, "read");
  assert.equal(answer.ticket.kind, "read");
});

void test("Returns both commits and no facts when the head changes", async (context) => {
  assert.deepEqual(await fixture(context, { changed: true }).read(),
    { kind: "changed", firstCommit: HEAD, lastCommit: OTHER, firstBranch: "main", lastBranch: "main" });
});

void test("Keeps a late ticket when the review hangs and verifies within ten seconds", async (context) => {
  const world = fixture(context, { hangReview: true, lateTicket: true });
  const pending = world.read();
  await world.ticketEntered.promise;
  assert.deepEqual([...world.deadlines.values()], [10_000, 8_000]);
  world.advance(7_900);
  world.releaseTicket.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  world.advance(8_000);
  const answer = await pending;
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.review, { kind: "not-read", reason: "Read timed out during the review" });
  assert.equal(answer.checks.kind, "read");
  assert.equal(answer.ticket.kind, "read");
  assert.equal(answer.ticket.value.kind, "linked");
  assert.equal(answer.ticket.value.state.kind, "read");
  assert.equal(world.deadlines.size, 0);
});

void test("Verifies the head even when the required check list hangs", async (context) => {
  const world = fixture(context, { hangRules: true });
  const pending = world.read();
  await world.rulesEntered.promise;
  world.advance(8_000);
  const answer = await pending;
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.required, { kind: "not-read", reason: "Read timed out during the review, the ticket and the branch rules" });
  assert.deepEqual(answer.checks, answer.required);
  assert.equal(answer.ticket.kind, "read");
  assert.equal(answer.review.kind, "read");
});

void test("Names the pull request step when the head read runs out of time", async (context) => {
  const world = fixture(context, { hangHead: true, omitLinear: true });
  const pending = world.read();
  world.advance(MAY_START_LIMIT_MS);
  assert.deepEqual(await pending, { kind: "not-read", reason: "Read timed out during the pull request" });
});

void test("Names the GitHub App step when the app read runs out of time in a merge check", async (context) => {
  const appEntered = Promise.withResolvers<void>();
  const world = fixture(context, { omitLinear: true, merge: {
    app: () => { appEntered.resolve(); return new Promise<number | null>(() => undefined); },
    switchEnabled: () => true,
    kept: () => ({ answer: "waits", ruleVersion: 4, factsAt: STORED_AT, reasons: [] }),
    decisionsHash: () => "hash",
  } });
  const pending = world.reader(REPO, 1, undefined, undefined, HEAD);
  await appEntered.promise;
  world.advance(8_000);
  assert.deepEqual(await pending, { kind: "not-read", reason: "Read timed out during the GitHub App" });
});

void test("Names the branch rules step in a merge check when time runs out there", async (context) => {
  const world = fixture(context, { omitLinear: true, hangRules: true, merge: {
    app: () => Promise.resolve(17),
    switchEnabled: () => true,
    kept: () => ({ answer: "waits", ruleVersion: 4, factsAt: STORED_AT, reasons: [] }),
    decisionsHash: () => "hash",
  } });
  const pending = world.reader(REPO, 1, undefined, undefined, HEAD);
  await world.rulesEntered.promise;
  world.advance(8_000);
  assert.deepEqual(await pending, { kind: "not-read", reason: "Read timed out during the review and the branch rules" });
});

void test("Returns changed when final verification sees a push in the last second", async (context) => {
  const world = fixture(context, { hangReview: true, holdVerification: true, changed: true });
  const pending = world.read();
  await world.rulesEntered.promise;
  world.advance(8_000);
  await world.verified.promise;
  world.advance(9_500);
  world.releaseVerification.resolve();
  assert.deepEqual(await pending, { kind: "changed", firstCommit: HEAD, lastCommit: OTHER, firstBranch: "main", lastBranch: "main" });
});

void test("Names an older reviewed commit without using its result for the head", async (context) => {
  const answer = await fixture(context, { reviewCommit: OTHER }).read();
  assert.equal(answer.kind, "reading");
  assert.equal(answer.review.kind, "read");
  assert.deepEqual(answer.review.value, { kind: "none-for-this-commit", olderCommit: OTHER });
});

void test("Reports a newly required check as missing", async (context) => {
  const world = fixture(context, { missingCheck: true });
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.equal(answer.checks.kind, "read");
  assert.equal(answer.checks.value.answer, "missing");
  assert.deepEqual(answer.checks.value.checks.find(({ name }) => name === "new-required"),
    { name: "new-required", app: null, answer: "missing" });
  const stored = world.store.requiredChecks(REPO, "main");
  assert.equal(stored.answer, "listed");
  assert.deepEqual(stored.current.checks, [REQUIRED]);
});

void test("Refuses a third reading while two are in flight", async (context) => {
  const world = fixture(context, { hangReview: true });
  const first = world.read();
  const second = world.read();
  assert.equal(world.deadlines.size, 4);
  assert.deepEqual(await world.read(), { kind: "not-read", reason: "busy" });
  for (const expire of world.deadlines.keys()) expire();
  await Promise.all([first, second]);
  assert.equal(world.deadlines.size, 0);
});

void test("Returns a change when the target moves with the head unchanged", async (context) => {
  assert.deepEqual(await fixture(context, { retargeted: true }).read(),
    { kind: "changed", firstCommit: HEAD, lastCommit: HEAD, firstBranch: "main", lastBranch: "next" });
});

void test("Names an unreadable required list without falling back to the stored list", async (context) => {
  const answer = await fixture(context, { rulesDown: true }).read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.required, { kind: "not-read", reason: "http-503" });
  assert.deepEqual(answer.checks, { kind: "not-read", reason: "http-503" });
});

void test("Names a busy review store without claiming the commit has no review", async (context) => {
  const answer = await fixture(context, { reviewBusy: true }).read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.review, { kind: "not-read", reason: "busy" });
});

void test("Distinguishes no tracked ticket from two tracked tickets", async (context) => {
  const unlinked = await fixture(context, { linkCount: 0 }).read();
  assert.equal(unlinked.kind, "reading");
  assert.equal(unlinked.ticket.kind, "read");
  assert.deepEqual(unlinked.ticket.value, { kind: "no-stored-link" });
  const shared = await fixture(context, { linkCount: 2 }).read();
  assert.equal(shared.kind, "reading");
  assert.deepEqual(shared.ticket, { kind: "not-read", reason: "Two tracked tickets link the pull request" });
});

void test("Reports unread membership alongside a stored ticket match", async (context) => {
  const world = fixture(context);
  world.store.register({ projectRef: { ...PROJECT, externalId: "unread" }, words: "unread", tier: "now", doneCheck: { kind: "merged-prs" } });
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.equal(answer.ticket.kind, "read");
  assert.equal(answer.ticket.value.kind, "linked");
  assert.equal(answer.ticket.value.otherLinksNotRead, "Membership of unread was not read");
});

void test("Reports unread membership instead of saying there is no stored link", async (context) => {
  const world = fixture(context, { linkCount: 0 });
  world.store.register({ projectRef: { ...PROJECT, externalId: "unread" }, words: "unread", tier: "now", doneCheck: { kind: "merged-prs" } });
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.ticket, { kind: "not-read", reason: "Membership of unread was not read" });
});

void test("Reports a started ticket whose latest link read failed", async (context) => {
  const world = fixture(context);
  const started = world.store.beginRefresh(world.issues[0]!, { role: "open-links" }, new Date(LIVE_TIME).toISOString());
  assert.equal(started.kind, "begun");
  world.store.commitRefresh(started.ticket, { outcome: "failed", readAt: new Date(LIVE_TIME).toISOString(), failure: "quota" });
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.equal(answer.ticket.kind, "read");
  assert.equal(answer.ticket.value.kind, "linked");
  assert.equal(answer.ticket.value.otherLinksNotRead, "Pull request links of CAI-1 were not read");
});

void test("Uses the newest link row and dates no stored link from the oldest evidence", async (context) => {
  const world = fixture(context);
  world.put(world.issues[0]!, completedScope, { links: [] }, new Date(LIVE_TIME).toISOString());
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.ticket, { kind: "read", value: { kind: "no-stored-link" }, readAt: STORED_AT });
});


void test("Refuses to infer no stored link from a started ticket that has never been read", async (context) => {
  const world = fixture(context, { linkCount: 0 });
  world.put(PROJECT, { role: "membership" }, { members: [{ issueRef: ISSUE, presence: "present", identifier: TICKET.key,
    title: TICKET.title, url: TICKET.url, teamId: "team", workflowStateId: "state", workflowStateName: "In Progress",
    category: "started", priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: STORED_AT, completedAt: null }] });
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.ticket, { kind: "not-read", reason: "Pull request links of CAI-1 were not read" });
});

const completedScope = { role: "links", completion: { sourceChangedAt: STORED_AT, sequence: 1, startedAt: STORED_AT } } as const;

void test("Requires current completion links and includes their read time in an absence", async (context) => {
  const world = fixture(context, { linkCount: 0 });
  const later = new Date(LIVE_TIME).toISOString();
  world.put(PROJECT, { role: "membership" }, { members: [{ issueRef: ISSUE, presence: "present", identifier: TICKET.key,
    title: TICKET.title, url: TICKET.url, teamId: "team", workflowStateId: "state", workflowStateName: "Done",
    category: "completed", priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: STORED_AT, completedAt: STORED_AT }] }, later);
  const membership = world.store.readObservation(PROJECT, { role: "membership" });
  assert.ok("confirmed" in membership);
  const member = membership.confirmed?.snapshot?.members[0];
  assert.ok(member?.presence === "present" && member.completion !== null);
  const scope = { role: "links", completion: member.completion } as const;
  const missing = await world.read();
  assert.equal(missing.kind, "reading");
  assert.deepEqual(missing.ticket, { kind: "not-read", reason: "Pull request links of CAI-1 were not read" });
  world.put(ISSUE, scope, { links: [] });
  const confirmed = await world.read();
  assert.equal(confirmed.kind, "reading");
  assert.deepEqual(confirmed.ticket, { kind: "read", value: { kind: "no-stored-link" }, readAt: STORED_AT });
  const failed = world.store.beginRefresh(ISSUE, scope, later);
  assert.equal(failed.kind, "begun");
  world.store.commitRefresh(failed.ticket, { outcome: "failed", readAt: later, failure: "quota" });
  const after = await world.read();
  assert.equal(after.kind, "reading");
  assert.deepEqual(after.ticket, missing.ticket);
});

void test("A reopened ticket needs open links even if completed links were read", async (context) => {
  const world = fixture(context, { linkCount: 0 });
  world.put(PROJECT, { role: "membership" }, { members: [{ issueRef: ISSUE, presence: "present", identifier: TICKET.key,
    title: TICKET.title, url: TICKET.url, teamId: "team", workflowStateId: "state", workflowStateName: "In Progress",
    category: "started", priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: STORED_AT, completedAt: null }] });
  world.put(ISSUE, completedScope, { links: [] });
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.ticket, { kind: "not-read", reason: "Pull request links of CAI-1 were not read" });
});

void test("Final verification bypasses a late key lookup and another reading for the same owner", async (context) => {
  const world = fixture(context, { holdAccess: true });
  const first = world.read();
  await world.accessEntered.promise;
  const second = world.read();
  try {
    world.advance(8_000);
    const reading = await first;
    assert.equal(reading.kind, "reading");
    assert.deepEqual(reading.required, { kind: "not-read", reason: "Read timed out during the review, the comparison, the ticket and the branch rules" });
    assert.equal((await second).kind, "not-read");
  } finally {
    world.releaseAccess.resolve();
  }
});

void test("Dates no stored link from a deleted project and a fully read project", async (context) => {
  const world = fixture(context, { linkCount: 0 });
  const deleted = { ...PROJECT, externalId: "deleted" };
  assert.equal(world.store.register({ projectRef: deleted, words: "deleted", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  const older = new Date(Date.parse(STORED_AT) - 1_000).toISOString();
  const started = world.store.beginRefresh(deleted, { role: "membership" }, older);
  assert.equal(started.kind, "begun");
  assert.equal(world.store.commitRefresh(started.ticket, { outcome: "absent", readAt: older, sourceChangedAt: null }).kind, "accepted");
  const answer = await world.read();
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.ticket, { kind: "read", value: { kind: "no-stored-link" }, readAt: older });
});

void test("An unknown mergeable wait honours the source timeout and leaves no timer behind", async (context) => {
  const world = fixture(context, { mergeable: ["UNKNOWN", "UNKNOWN", "UNKNOWN"] });
  const pending = world.read();
  await world.mergeableWaitEntered.promise;
  world.advance(7_500);
  await world.secondMergeableWaitEntered.promise;
  world.advance(8_000);
  const answer = await pending;
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.checks, { kind: "not-read", reason: "Read timed out during the last check" });
  assert.equal(world.deadlines.size, 0);
});

void test("Names the comparison when the size read hangs and the review is missing", async (context) => {
  const world = fixture(context, { omitLinear: true, hangSize: true, reviewDown: true });
  const pending = world.read();
  await world.rulesEntered.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  world.advance(8_000);
  const answer = await pending;
  assert.equal(answer.kind, "reading");
  assert.deepEqual(answer.review, { kind: "not-read", reason: "data-host-unavailable" });
  const sizeReason = answer.rawReasons?.find(({ kind }) => kind === "pr-size-not-read");
  assert.ok(sizeReason);
  assert.match(JSON.stringify(sizeReason), /Read timed out during the comparison/u);
});

void test("Names the design decisions when they hang after the checks ran out of time", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-read-pull-scope-"));
  const lifts = new LiftedStopStore(join(folder, "lifts.sqlite"));
  context.after(async () => { lifts.close(); await rm(folder, { recursive: true, force: true }); });
  const designEntered = Promise.withResolvers<void>();
  const world = fixture(context, { omitLinear: true, lifts, mergeable: ["UNKNOWN", "MERGEABLE"], baseTips: ["c".repeat(40), "d".repeat(40)],
    designDecision: ({ signal }) => {
      designEntered.resolve();
      return new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Design read aborted")), { once: true }));
    },
    merge: { app: () => Promise.resolve(17), switchEnabled: () => true,
      kept: () => ({ answer: "waits", ruleVersion: 4, factsAt: STORED_AT, reasons: [] }), decisionsHash: () => "hash" } });
  const pending = world.reader(REPO, 1, undefined, undefined, HEAD);
  await world.mergeableWaitEntered.promise;
  world.advance(8_000);
  await designEntered.promise;
  world.advance(73_000);
  assert.deepEqual(await pending, { kind: "not-read", reason: "Read timed out during the design decisions" });
});

void test("Names the final re-reading when its branch rules hang in a merge check", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-read-pull-final-"));
  const lifts = new LiftedStopStore(join(folder, "lifts.sqlite"));
  context.after(async () => { lifts.close(); await rm(folder, { recursive: true, force: true }); });
  const world = fixture(context, { omitLinear: true, lifts, hangFinalRules: true, merge: {
    app: () => Promise.resolve(17), switchEnabled: () => true,
    kept: () => ({ answer: "waits", ruleVersion: 4, factsAt: STORED_AT, reasons: [] }), decisionsHash: () => "hash" } });
  const pending = world.reader(REPO, 1, undefined, undefined, HEAD);
  await world.rulesEntered.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  world.advance(73_000);
  assert.deepEqual(await pending, { kind: "not-read", reason: "Read timed out during the final re-reading" });
});

void test("Fresh pull request reads apply active merge lifts only for the exact pull request, target branch and commit", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-read-pull-lifts-"));
  const lifts = new LiftedStopStore(join(folder, "lifts.sqlite"));
  context.after(async () => { lifts.close(); await rm(folder, { recursive: true, force: true }); });
  const observed: string[] = [];
  const readOne = (extra: Parameters<typeof fixture>[1] = {}) => fixture(context, {
    missingCheck: true, omitLinear: true, lifts,
    onReading: (_repo, _num, reading) => { if (reading.kind === "reading") observed.push(reading.mayMerge.answer); },
    ...extra,
  }).read();

  const before = await readOne();
  assert.equal(before.kind, "reading");
  assert.equal(before.repository, REPO);
  assert.equal(before.mayMerge.answer, "waits");
  const stored = lifts.liftMerge({
    subject: { kind: "merge", repository: REPO, number: 1, targetBranch: "main", commit: HEAD },
    why: "verified manually", by: "operator@cairn.invalid",
    entries: before.mayMerge.reasons.flatMap((reason) => mergeStopReasonsOf(reason)),
  });
  assert.ok(stored !== undefined);

  const lifted = await readOne();
  assert.equal(lifted.kind, "reading");
  assert.equal(lifted.mayMerge.answer, "may-merge");

  const newCommit = await readOne({ headCommit: OTHER });
  assert.equal(newCommit.kind, "reading");
  assert.equal(newCommit.mayMerge.answer, "waits");

  const otherBranch = await readOne({ targetBranch: "release" });
  assert.equal(otherBranch.kind, "reading");
  assert.equal(otherBranch.mayMerge.answer, "waits");

  const secondPull = await readOne({ pullNumber: 2 });
  assert.equal(secondPull.kind, "reading");
  assert.equal(secondPull.mayMerge.answer, "waits");

  assert.ok(lifts.takeBack(stored.id, "operator@cairn.invalid") !== undefined);
  const afterTakeBack = await readOne();
  assert.equal(afterTakeBack.kind, "reading");
  assert.equal(afterTakeBack.mayMerge.answer, "waits");
  assert.deepEqual(observed, ["waits", "may-merge", "waits", "waits", "waits", "waits"]);
});

void test("Fresh pull request reads resolve a renamed repository alias to its canonical name and forward the requested alias to onReading", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-read-pull-rename-"));
  const lifts = new LiftedStopStore(join(folder, "lifts.sqlite"));
  context.after(async () => { lifts.close(); await rm(folder, { recursive: true, force: true }); });
  const seenCalls: Array<readonly [string, string | undefined]> = [];
  const world = fixture(context, {
    missingCheck: true, omitLinear: true, lifts,
    onReading: (requestedRepository, _num, reading) => {
      seenCalls.push([requestedRepository, reading.kind === "reading" ? reading.repository : undefined]);
    },
  });
  world.put(REVIEWS_SUBJECT, { role: "reviews" }, {
    pullRequests: [],
    tickets: [],
    links: [{ githubId: 1, first: "old-org/cairn", present: REPO, names: ["old-org/cairn", REPO] }],
  });
  const first = await world.read("old-org/cairn");
  assert.equal(first.kind, "reading");
  assert.equal(first.repository, REPO);
  assert.equal(first.mayMerge.answer, "waits");
  const stored = lifts.liftMerge({
    subject: { kind: "merge", repository: REPO, number: 1, targetBranch: "main", commit: HEAD },
    why: "canonical lift", by: "operator@cairn.invalid",
    entries: first.mayMerge.reasons.flatMap((reason) => mergeStopReasonsOf(reason)),
  });
  assert.ok(stored !== undefined);
  const second = await world.read("old-org/cairn");
  assert.equal(second.kind, "reading");
  assert.equal(second.repository, REPO);
  assert.equal(second.mayMerge.answer, "may-merge");
  assert.deepEqual(seenCalls, [["old-org/cairn", REPO], ["old-org/cairn", REPO]]);
});

void test("merge-check verifies live rules, plan capability, design decisions and lifts without Linear", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-merge-check-"));
  const lifts = new LiftedStopStore(join(folder, "lifts.sqlite")), cache = new ReadinessOpenPullsStore({ path: join(folder, "readiness.sqlite") });
  const unread = { kind: "design-decision-not-read", missing: "Decision store unavailable", cause: "Decision store unavailable", owner: "orchestrator" } as const;
  let reasons: MergeReason[] = [];
  let decisionsHash = "initial";
  const waiting = new WaitingPullRequests();
  const modes: string[] = [];
  const packets = new VerificationPacketsStore(join(folder, "state"), () => new Date(LIVE_TIME + 10_000).toISOString());
  context.after(async () => { packets.close(); cache.close(); lifts.close(); await rm(folder, { recursive: true, force: true }); });
  const subject = { kind: "merge", repository: REPO, number: 1, targetBranch: "main", commit: HEAD } as const;
  const scope: { known: boolean; afterAccess?: () => void } = { known: true };
  const readMerge = async (overrides: Parameters<typeof fixture>[1] = {}, headSha = HEAD, lane?: AbortController | "access" | "loopback") => {
    const world = fixture(context, { omitLinear: true, lifts, nothingRequired: true,
      designDecision: ({ mode }) => { modes.push(mode); return { reasons, decisionsHash }; },
      onReading: (repository, number, reading) => waiting.record(repository, number, reading),
      merge: { app: () => Promise.resolve(17), switchEnabled: (id) => lifts.mergeStops(id),
        kept: (target) => cache.keptAnswer(target), decisionsHash: () => decisionsHash }, ...overrides });
    const route = createTrackedWorkDispositions(undefined, { knownRepository: (_key, id) => { if (typeof id === "number") scope.afterAccess?.(); return Promise.resolve(scope.known); }, mergeCheck: { read: world.reader, github: scope.known ? world.github : { keyFor: () => assert.fail("GitHub accessed for an unknown repository") } } })["tracked-work.pull-request.merge-check"];
    const sent = Promise.withResolvers<MergeCheckAnswer>();
    assert.equal(route.kind, "handler");
    const access = lane === "access" ? { inputOrigin: "operator" } : lane === "loopback" ? {} : lane === undefined ? { operatorAccess: { expiresAt: Date.now() + 60_000 } }
      : { laneNodeId: "member", laneAskOwner: "lane", laneCredentialCurrent: () => true, revoked: lane.signal };
    const pending = route.handle({ type: "tracked-work.pull-request.merge-check", repository: REPO, number: 1, headSha, requestId: "merge" },
      { ...access, send: (reply: { answer?: MergeCheckAnswer; code?: string }) => sent.resolve(reply.code === "unauthorized"
        ? { kind: "not-read", reason: "unauthorized" } : mergeCheckAnswerSchema.parse(reply.answer)) } as unknown as Parameters<typeof route.handle>[1], 0);
    if (overrides?.holdVerification) { await world.verified.promise; if (lane instanceof AbortController) lane.abort(); world.releaseVerification.resolve(); }
    await pending;
    return sent.promise;
  };
  const lane = new AbortController();
  for (const holdVerification of [true, false]) assert.deepEqual(await readMerge({ holdVerification }, HEAD, lane), { kind: "not-read", reason: "unauthorized" });
  for (const caller of ["access", "loopback"] as const) assert.equal((await readMerge({}, HEAD, caller) as { reason: string }).reason, "unauthorized");
  for (const plan of ["paid", "unknown"] as const) {
    const { github } = fixture(context, { plan }), signal = new AbortController().signal;
    assert.ok("error" in await mergeSwitchTarget(github, REPO, true, signal));
    assert.ok("repositoryId" in await mergeSwitchTarget(github, REPO, false, signal));
  }
  for (const revokeDuringRead of [false, true]) {
    scope.known = revokeDuringRead;
    assert.equal((await readMerge({ plan: "paid", beforeFinal: () => { scope.known = false; } }, HEAD, new AbortController())).kind, "repository-not-connected");
  }
  const renamed = fixture(context);
  renamed.put(REVIEWS_SUBJECT, { role: "reviews" }, { pullRequests: [], tickets: [], links: [{ githubId: 42, first: REPO, present: "trig-point/new", names: [REPO, "trig-point/new"] }] });
  const sources = { fleet: () => ({ roster: [{ message: { githubRepo: REPO } }], stamping: new Set(), notReporting: new Map() }) as unknown as ReturnType<Parameters<typeof allowsRepository>[1]["fleet"]>,
    tracked: () => ({ store: () => renamed.store, connections: [] }) as unknown as TrackedWorkAccess };
  assert.deepEqual([allowsRepository(REPO, sources), allowsRepository(REPO, sources, true)], [true, false]);
  scope.known = true;
  const paid = await readMerge({ plan: "paid" }, HEAD, new AbortController()) as Extract<MergeCheckAnswer, { kind: "reading" }>;
  assert.deepEqual([paid.repository, paid.repositoryId, paid.stops, paid.enforcementSource, paid.keptAnswer], [REPO, 42, "off", "off", undefined]);
  assert.match(paid.titleBodyDigest ?? "", /^[a-f0-9]{64}$/u);
  assert.equal((await readMerge({ titleChangedOnFinalRead: true })).kind, "not-read");
  assert.equal((await readMerge({ finalReadAt: 5_000 })).kind, "reading");
  cache.saveRepository(REPO, STORED_AT, () => [{ repository: REPO, number: 1, branch: "topic", head: HEAD,
    base: "main", conflict: "none", checks: [], checksComplete: true, checkCounts: null, bundle: false, changedAt: STORED_AT }]);
  cache.saveAnswer(REPO, 1, cache.beginAnswer(REPO, 1)!, { ...readinessWait("Earlier answer", STORED_AT), ruleVersion: 1 }, false, LIVE_TIME);
  lifts.setMergeStops(42, true, REPO);
  const free = await readMerge({ plan: "free" }) as typeof paid;
  assert.deepEqual([free.stops, free.enforcementSource, free.mayMerge.answer], ["on", "cairn-switch", "may-merge"]);
  for (const overrides of [{ plan: "paid" }, { plan: "unknown" }, { productionApp: null }] as const) {
    const unread = await readMerge(overrides);
    assert.equal(unread.kind === "reading" && unread.stops, "not-read");
  }
  assert.equal(free.keptAnswer?.ruleVersion, 1);
  assert.ok(((await readMerge({ plan: "free", size: { files: [{ filename: "src/a.ts", additions: 601, deletions: 0 }] } })) as typeof paid).mayMerge.reasons.some(({ kind }) => kind === "pr-size"));
  assert.equal((await readMerge({ productionApp: 17 }) as typeof paid).enforcementSource, "github-rule");
  assert.deepEqual([(await readMerge({ noGitHub: true })).kind, (await readMerge({}, OTHER)).kind], ["repository-not-connected", "not-read"]);
  for (const flags of [{ rulesChange: true }, { malformedRules: "type" as const }, { malformedRules: "enforcement" as const }, { closedOnFinalRead: true }]) assert.equal((await readMerge(flags)).kind, "not-read");
  assert.ok((await readMerge({ queuedAtFinish: true, nothingRequired: false }) as typeof paid).rawReasons.some(({ kind }) => kind === "in-merge-queue"));
  lifts.setMergeStops(42, false, REPO);
  reasons = [unread];
  const design = await readMerge() as typeof paid;
  assert.deepEqual([design.stops, design.designDecision, design.mayMerge.answer], ["off", "not-read", "waits"]);
  assert.deepEqual(mergeStopReasonsOf(unread), []);
  const firstDecision: MergeReason = { kind: "design-decision", missing: "Against decision", owner: "pull-request-agent",
    decisionId: "first", decisionWords: "Use the relay", decisionDate: STORED_AT, line: "Use direct connection", evidenceHash: "proof" };
  const secondDecision = { ...firstDecision, decisionId: "second" };
  reasons = [firstDecision, secondDecision, unread];
  for (const enabled of [false, true]) {
    modes.length = 0;
    lifts.setMergeStops(42, enabled, REPO);
    const stopped = await readMerge({ plan: "free", ...(!enabled && { nothingRequired: false, missingCheck: true }) }) as typeof paid;
    assert.deepEqual([stopped.stops, stopped.designDecision, modes], [enabled ? "on" : "off", "blocking", ["live"]]);
    assert.equal(waiting.list()[0]?.number, 1);
  }
  assert.ok(lifts.liftMerge({ subject, why: "first is resolved", by: "operator", entries: mergeStopReasonsOf(firstDecision) }));
  const second = await readMerge({ plan: "free" }) as typeof paid;
  assert.deepEqual(second.mayMerge.reasons.filter(({ kind }) => kind === "design-decision").map(({ decisionId }) => decisionId), ["second"]);
  assert.equal(mergeCheckAnswerSchema.safeParse({ ...second, rawReasons: [{ ...secondDecision, evidenceHash: "" }] }).success, false);
  reasons = [firstDecision];
  lifts.setMergeStops(42, false, REPO);
  const lifted = await readMerge({ plan: "free" }) as typeof paid;
  assert.deepEqual([lifted.stops, lifted.designDecision, lifted.mayMerge.answer], ["off", "none", "may-merge"]);
  lifts.setMergeStops(42, true, REPO);
  reasons = [firstDecision, unread];
  assert.equal((await readMerge({ plan: "free" }) as typeof paid).designDecision, "not-read");
  modes.length = 0;
  const ordinaryStop = { size: { files: [{ filename: "src/a.ts", additions: 601, deletions: 0 }] } };
  const skipped = await readMerge({ plan: "free", ...ordinaryStop, verificationPackets: () => packets }) as typeof paid;
  assert.equal(skipped.designDecision, "not-read");
  assert.equal(skipped.verification?.kind, "recorded");
  assert.equal(skipped.verification.packets.find(({ stepKind }) => stepKind === "design_decision_check")?.outcome, "inconclusive");
  assert.deepEqual(modes, []);
  assert.equal((await readMerge({ plan: "paid", ...ordinaryStop }) as typeof paid).designDecision, "not-read");
  assert.deepEqual(modes, ["live"]);
  scope.afterAccess = () => { lifts.setMergeStops(42, false, REPO); };
  const switched = await readMerge({ plan: "free", ...ordinaryStop }) as typeof paid;
  assert.deepEqual([switched.stops, switched.designDecision], ["off", "not-read"]);
  delete scope.afterAccess;
  reasons = [];
  assert.equal((await readMerge(ordinaryStop) as typeof paid).designDecision, "none");
  assert.deepEqual(waiting.list(), []);
  scope.afterAccess = () => { decisionsHash = "updated"; };
  assert.equal((await readMerge() as typeof paid).designDecision, "not-read");
  delete scope.afterAccess;
  const initialHash = decisionsHash;
  let authorAttributed = false;
  const changed = await readMerge({ designDecision: () => ({ reasons: [], decisionsHash, stillEligible: () => !authorAttributed }),
    beforeFinal: () => { authorAttributed = true; } }) as typeof paid;
  const reverted = await readMerge({ designDecision: () => ({ reasons: [], decisionsHash: decisionsHash = "intermediate" }),
    beforeFinal: () => { decisionsHash = initialHash; } }) as typeof paid;
  assert.deepEqual([changed.designDecision, reverted.designDecision], ["not-read", "not-read"]);
  const held = await readMerge({ nothingRequired: false, missingCheck: true }) as typeof paid;
  const lift = lifts.liftMerge({ subject, why: "verified", by: "operator",
    entries: held.rawReasons.flatMap((reason) => mergeStopReasonsOf(reason as Parameters<typeof mergeStopReasonsOf>[0])) });
  assert.ok(lift);
  assert.equal((await readMerge({ nothingRequired: false, missingCheck: true }) as typeof paid).mayMerge.answer, "may-merge");
  scope.afterAccess = () => { lifts.takeBack(lift.id, "operator"); };
  assert.equal((await readMerge({ nothingRequired: false, missingCheck: true }) as typeof paid).mayMerge.answer, "waits");
  const unreadableLifts = new LiftedStopStore(folder);
  try { assert.equal((await readMerge({ lifts: unreadableLifts })).kind, "not-read"); } finally { unreadableLifts.close(); }
  cache.close(); assert.equal((await readMerge()).kind, "not-read");
});

void test("Pinned host packets survive restart and distinguish incomplete evidence from unavailable storage", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-producers-"));
  const path = join(folder, "state");
  const subject = { repository: REPO, pullNumber: 1, headSha: HEAD, baseTip: "c".repeat(40), targetBranch: "main" };
  let clock = new Date(LIVE_TIME + 5_000).toISOString();
  let store = new VerificationPacketsStore(path, () => clock);
  context.after(async () => { store.close(); await rm(folder, { recursive: true, force: true }); });
  const pull = async (overrides: Parameters<typeof fixture>[1] = {}, available = true) => {
    clock = new Date(Date.parse(clock) + 1).toISOString();
    const world = fixture(context, { omitLinear: true, verificationPackets: () => available ? store : undefined,
      designDecision: ({ mode }) => { assert.equal(mode, "cached"); return { reasons: [], decisionsHash: "cached-set", verificationHash: "d".repeat(64) }; },
      ...overrides });
    const answer = await world.reader(REPO, 1);
    assert.equal(answer.kind, "reading");
    return answer.verification;
  };
  const verdict = await pull();
  assert.equal(verdict?.kind, "recorded");
  assert.deepEqual(verdict.packets.map(({ stepKind, outcome }) => [stepKind, outcome]), [
    ["review_round", "pass"], ["test_step", "pass"], ["risk_check", "pass"], ["repair_check", "pass"], ["design_decision_check", "pass"],
  ]);
  store.close();
  clock = new Date(LIVE_TIME + 10_000).toISOString();
  store = new VerificationPacketsStore(path, () => clock);
  assert.deepEqual(await pull(), verdict);
  const read = (step: typeof verdict.packets[number]["stepKind"]) => {
    const summary = verdict.packets.find(({ stepKind }) => stepKind === step)!;
    const packet = store.readForSubject(subject, [summary.packetDigest])[0];
    assert.ok(packet?.accepted);
    return packet.payload;
  };
  assert.deepEqual(read("review_round").hostFacts, { kind: "review_round", reviewed: HEAD, mergeBase: subject.baseTip,
    countVersion: 5, result: "passed", runs: [{ machine: "m5", runId: "r-1" }], files: [{ path: "src/a.ts", readers: ["codex", "sonnet"] }] });
  assert.deepEqual(read("review_round").evidenceDigests, [{ label: "aidb-review", digest: `sha256:${"e".repeat(64)}` }]);
  assert.equal(store.readForSubject(subject, verdict.packets.map(({ packetDigest }) => packetDigest)).filter(packet => packet.accepted).length, 5);
  for (const conclusion of ["CANCELLED", "TIMED_OUT", "STALE", "ACTION_REQUIRED"] as const) {
    const outcome = await pull({ conclusion, reviewCommit: OTHER, designDecision: () => ({ reasons: [], decisionsHash: "cached-set",
      designDecisionExcludedFiles: ["src/ignored.ts"] }) });
    assert.equal(outcome?.kind, "recorded");
    assert.deepEqual(outcome.packets.map(({ outcome: value }) => value), ["inconclusive", "inconclusive", "pass", "inconclusive", "inconclusive"]);
    const checked = store.readForSubject(subject, [outcome.packets[1]!.packetDigest])[0];
    assert.ok(checked?.accepted);
    const facts = checked.payload.hostFacts;
    assert.ok(facts?.kind === "test_step");
    assert.deepEqual(facts.checks[0]?.runs, [{ id: 47, conclusion }]);
  }
  assert.deepEqual(await pull({}, false), { kind: "storage-unreadable" });
  const writer = new DatabaseSync(path + VERIFICATION_PACKETS_SUFFIX);
  try {
    writer.exec("BEGIN IMMEDIATE");
    assert.deepEqual(await pull({ packetDiagnostics: error => assert.match(String(error), /database is locked/u) }), { kind: "storage-unreadable" });
  } finally { writer.close(); }
  for (const [overrides, step, expected] of [
    [{ conclusion: "SUCCESS", failedStatus: true }, 1, "fail"],
    [{ checkName: "test (shard=1/2)", packetDiagnostics: () => undefined }, 1, "inconclusive"],
    [{ proofFiles: 257, packetDiagnostics: () => undefined }, 0, "inconclusive"],
  ] as const) {
    const result = await pull(overrides);
    assert.equal(result?.kind, "recorded");
    assert.equal(result.packets[step]?.outcome, expected);
    assert.equal(result.packets[4]?.outcome, "pass");
    const rejected = store.readForSubject(subject, [result.packets[step].packetDigest])[0];
    assert.ok(rejected?.accepted);
    if (expected === "inconclusive") assert.deepEqual(rejected.payload.inconclusiveReasons, ["non-evidence"]);
  }
  const unknownApp = await pull({ productionApp: 17 });
  assert.equal(unknownApp?.kind, "recorded");
  assert.equal(unknownApp.checkAppUnknown, true);
  assert.equal(unknownApp.packets.some(({ stepKind }) => stepKind === "test_step"), false);
  assert.equal(await pull().then(result => result?.kind), "recorded");
  const world = fixture(context, { omitLinear: true, reviewDown: true, verificationPackets: () => store });
  const original = read("review_round").hostFacts;
  assert.ok(original?.kind === "review_round");
  const { mergeBase, countVersion: version, runs, files } = original;
  const reviewed = OTHER;
  const receipt: Extract<MergeReview["repair"], { result: "pass" | "fail" }>["receipt"] = {
    repository: REPO, pr: 1, head: HEAD, targetBranch: "main", headDiff: { mergeBase, files: ["src/a.ts"] },
    basisMergeBase: mergeBase, reviewed, reviewDigest: "review", authors: ["person"], moved: [], askedModel: "codex",
    text: "REPAIR: PASS", result: "pass", findings: [], machine: "m5", receivedAt: STORED_AT };
  const value: MergeReview = { repository: REPO, number: 1, targetBranch: "main", head: HEAD, baseTip: subject.baseTip, mergeBase, round: null,
    basis: { reviewed, reviewDigest: receipt.reviewDigest, size: "quick" }, basisProof: { reviewed, mergeBase, version, runs, files, excludedPaths: [] },
    headCount: { result: "not-recorded", missing: [], openHolds: [], unrecordedRuns: [], reviewers: [] },
    risk: { state: "answered", level: "quick", reasons: [] },
    repair: { result: "pass", receipt }, findings: [], newerRuns: [], declinedHolds: [] };
  const reused = await world.reader(REPO, 1, undefined, { review: { value, readAt: STORED_AT },
    required: { value: { checks: [REQUIRED] }, readAt: STORED_AT }, prSize: { kind: "read", lines: 1, limit: 600 },
    ownApp: null, signal: new AbortController().signal });
  assert.equal(reused.kind, "reading");
  assert.deepEqual(world.reviewedBaseTips, []);
  assert.equal(reused.verification?.kind, "recorded");
  assert.deepEqual(reused.verification.packets.map(({ outcome }) => outcome), ["pass", "pass", "pass", "pass", "inconclusive"]);
  const carried = store.readForSubject(subject, [reused.verification.packets[0]!.packetDigest])[0];
  assert.ok(carried?.accepted);
  assert.deepEqual(carried.payload.hostFacts, { ...original, reviewed });
});

void test("Pull request size uses changed lines and the verified base configuration", async (context) => {
  const file = (additions: number, deletions = 0, filename = "src/a.ts") => ({ filename, additions, deletions });
  const readSize = async (files: unknown, config?: string, configStatus?: number, compareStatus?: number) => {
    const answer = await fixture(context, { omitLinear: true, size: { files,
      ...(config === undefined ? {} : { config }), ...(configStatus === undefined ? {} : { configStatus }),
      ...(compareStatus === undefined ? {} : { compareStatus }) } }).read();
    assert.equal(answer.kind, "reading");
    assert.equal(answer.checks.kind, "read");
    assert.equal(answer.checks.value.answer, "passed");
    return answer.mayMerge;
  };
  for (const answer of [
    await readSize([]), await readSize([file(500, 100)]),
    await readSize([file(500), file(400, 0, "pnpm-lock.yaml"), file(400, 0, "src/view.gen.ts")]),
    await readSize([file(700)], '{"maxPrLines":800}'),
  ]) assert.equal(answer.answer, "may-merge");
  for (const [answer, lines, limit] of [
    [await readSize([file(500, 101)]), 601, 600],
    [await readSize([file(400)], '{"maxPrLines":300}'), 400, 300],
  ] as const) {
    assert.equal(answer.answer, "waits");
    assert.deepEqual(answer.reasons.map((reason) => [reason.kind, reason.prSize]), [["pr-size", { lines, limit }]]);
  }
  for (const answer of [
    await readSize(undefined), await readSize([file(-1)]), await readSize([{ filename: "src/a.ts" }]),
    await readSize(Array.from({ length: 300 }, (_unused, index) => file(1, 0, `src/file-${index}.ts`))),
    await readSize([file(1)], undefined, undefined, 503),
    await readSize([file(1)], "{"), await readSize([file(1)], '{"maxPrLines":0}'),
    await readSize([file(1)], '{"maxPrLine":300}'), await readSize([file(1)], undefined, 200), await readSize([file(1)], undefined, 503),
  ]) {
    assert.equal(answer.answer, "waits");
    const reason = answer.reasons.find(({ kind }) => kind === "pr-size-not-read");
    assert.ok(reason);
    assert.deepEqual(mergeStopReasonsOf(reason), []);
  }
});
