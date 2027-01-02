import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { LINEAR_WEB_ORIGIN, PULL_REQUEST_GITHUB_LIMIT_TEXT, PULL_REQUEST_POINTS_BUDGET_TEXT, PULL_REQUEST_REPOSITORY_NOT_CONNECTED, PULL_REQUEST_REVIEW_NO_TARGET_BRANCH, type MayStartAnswer, type ServerMessage as Reply, type TrackedWorkDirectorRequestMessage } from "@cairn/contract";
import { LINEAR_CONFIG_KEY } from "@cairn/contract/config-values";
import { recordFirstHost, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { readKeel } from "@cairn/contract/keel";
import { openProgramRun, programRunProgress, removeProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun } from "@cairn/contract/program-run";
import { CLASS_CHANGE_ACTOR_MAX, CLASS_CHANGE_REASON_MAX, CLASS_CHANGES_SHOWN, KEEL_NOT_FOUND, REVIEWS_SUBJECT, BUILD_TOKENS_SUBJECT, REVIEW_TOKENS_SUBJECT, type EvidenceRole, type ExternalRef, type RefreshScope, type SourceSnapshot } from "@cairn/contract/tracked-work";
import {
  decodeTrackedWorkPage,
  decodeTrackedWorkSlice,
  decodeTrackedWorkSummary,
  TRACKED_WORK_SLICE_FRAME_MAX_BYTES,
  TRACKED_WORK_SLICE_MAX_BYTES,
  TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES,
  TRACKED_WORK_SUMMARY_MAX_BYTES,
  type DirectorWait,
  type ReadinessStarts,
  type FreeLanes,
  type TrackedWorkSlice,
  type TrackedWorkSliceRequest,
  type TrackedWorkSummary,
} from "@cairn/contract/tracked-work-page";
import { realSizePullRequestTitle, realSizeWebV1 } from "@cairn/contract/tracked-work-page/testing";
import { roleGuideLine } from "@cairn/contract/guides";
import { createBoardOrchestratorRoleHandler } from "../src/director-role.ts";
import type { DirectorCheck } from "../src/named-director.ts";
import type { TicketAsk } from "../src/operator-asks.ts";
import type { NoticeReceipts, NoticeTarget } from "../src/router/report-prompts.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { createRoleGuideNotifier, SenderIdentityStore } from "../src/sender-identity.ts";
import { BoardPasses, stalledReader } from "../src/tracked-work-board-pass.ts";
import type { ConnectionPolicy } from "../src/tracked-work-page.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { pullRequestsOf as readyPullRequestsOf, ReadyWaits } from "../src/tracked-work-ready-waits.ts";
import { ticketPrReads } from "../src/tracked-work-pr-status.ts";
import { deriveTrackedWork, newestConfirmed } from "../src/tracked-work-state.ts";
import { allowsRepository, createTrackedWorkDispositions, LANE_READ_BUDGET_MS, LANE_READ_WINDOW_MS, loadItemEvidence, REFUSAL_LOG_LIMIT, REFUSAL_LOG_WINDOW_MS, type TrackedWorkAccess } from "../src/tracked-work-read.ts";
import { HOST_START_MS } from "../src/tracked-work-status.ts";
import { PR_STATUS_MAX_AGE_MS } from "../src/tracked-work-limits.ts";
import { ReadinessStartStore } from "../src/readiness-start-store.ts";
import { TrackedWorkStore, type TrackedWorkStoreOptions } from "../src/tracked-work-store.ts";
import { KEEL_SNAPSHOT, KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";
import { agent, DEFAULT_NODE } from "./tracked-work-fleet-fixture.mts";
import { at as boardAt, fleetOf, host as boardHost, laneOn, MINUTE as BOARD_MINUTE, PROJECT as BOARD_PROJECT, pull as boardPull, START as BOARD_START } from "./support/tracked-work-board-host.mts";

const policy: ConnectionPolicy = { derive: { refreshIntervalMs: { project: 60_000, membership: 60_000 }, reviewStates: new Map() }, staleAfterMs: 60_000 };
const operator = { operatorAccess: TEST_OPERATOR_ACCESS };
const automation = { inputOrigin: "automation", automationExpiresAt: Date.now() + 3_600_000 };
/** A lane socket as compose admits it: a current credential check and a live revocation signal, and no automation expiry. */
const laneConnection = (current: () => boolean = () => true, revoked: AbortSignal = new AbortController().signal) =>
  ({ laneNodeId: "member-a", inputOrigin: "automation", laneCredentialCurrent: current, revoked });
type DirectorOperation = TrackedWorkDirectorRequestMessage["operation"];
type SteppedClock = { at: number; cost: number; reads: number };
const registration = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ projectRef: { connectionId: "linear", externalId: "project-1" }, words: "Ship the tracker", tier: "now", doneCheck: { kind: "merged-prs" }, ...overrides });

/** Seeded cases commit thousands of reads, and each durable commit spends tens of milliseconds flushing on Windows (CAI-6129).
 * They check what the store reads back, not durability, so they skip macOS's full flush and keep the database in memory. */
const SEEDED = { platform: process.platform === "darwin" ? "linux" : process.platform, databaseFactory: () => new DatabaseSync(":memory:") };
function harness(t: test.TestContext, options: { busyTimeoutMs?: number; connections?: Set<string>; workspaces?: Map<string, string>; platform?: NodeJS.Platform; databaseFactory?: TrackedWorkStoreOptions["databaseFactory"]; mergeReader?: boolean; ready?: ReadonlySet<string>; linearUpdatesPaused?: readonly string[]; readsTeam?: NonNullable<TrackedWorkAccess["readsTeam"]>; fleet?: () => FleetReading; clock?: SteppedClock; asks?: () => readonly TicketAsk[] | undefined; freeLanes?: () => FreeLanes; readyWaits?: NonNullable<TrackedWorkAccess["readyWaits"]>; onKeelSource?: (repository: string) => void; onOrchestratorNamed?: Parameters<typeof createTrackedWorkDispositions>[1] extends infer Opts ? Opts extends { onOrchestratorNamed?: infer Handler } ? Handler : never : never; checkDirector?: () => DirectorCheck; directorWait?: () => DirectorWait } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "tracked-work-read-"));
  const path = join(directory, "state.tracked-work");
  const opened = TrackedWorkStore.open(path, options);
  assert.equal(opened.kind, "opened");
  const store = opened.store;
  let open = true;
  const refreshed: string[] = [];
  const refreshedInitiatives: string[] = [];
  const cancelled: string[] = [];
  const connections = options.connections ?? new Set(["linear"]);
  const diagnostics: unknown[] = [];
  const access: TrackedWorkAccess = {
    store: () => (open ? store : undefined), policyFor: () => policy, refreshItem: (itemId) => refreshed.push(itemId), refreshInitiative: (initiativeId) => refreshedInitiatives.push(initiativeId), cancelItem: (itemId) => cancelled.push(itemId), ...(options.mergeReader === true ? { mergeReader: true } : {}), readyTickets: () => new Set(options.ready), linearUpdatesPaused: () => options.linearUpdatesPaused ?? [], readsTeam: options.readsTeam ?? (() => true),
    readyWaits: options.readyWaits, mayStart: () => Promise.resolve({ kind: "ready" }),
    get connections() {
      return [...connections].map((connectionId) => ({ connectionId, ...(options.workspaces?.has(connectionId) ? { workspace: options.workspaces.get(connectionId)! } : {}) }));
    },
  };
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const { clock } = options;
  const evaluatedAt = Date.parse("2026-12-06T10:00:00.000Z");
  // Each store pass reads the evaluation time once, so stepping the clock there stands for the pass's cost.
  const now = clock === undefined ? () => evaluatedAt : () => { clock.at += clock.cost; clock.reads += 1; return evaluatedAt; };
  const routes = createTrackedWorkDispositions(access, { now, ...(clock === undefined ? {} : { monotonicNow: () => clock.at }), diagnostics: (message) => diagnostics.push(message), ...(options.fleet === undefined ? {} : { fleet: options.fleet }), ...(options.asks === undefined ? {} : { asks: options.asks }), ...(options.freeLanes === undefined ? {} : { freeLanes: options.freeLanes }), ...(options.onKeelSource === undefined ? {} : { onKeelSource: options.onKeelSource }), onOrchestratorNamed: options.onOrchestratorNamed, ...(options.checkDirector === undefined ? {} : { checkDirector: options.checkDirector }), directorWait: options.directorWait });
  type Route = "tracked-work.page.get" | "tracked-work.summary.get" | "tracked-work.slice.get" | "tracked-work.register" | "tracked-work.remove" | "tracked-work.orchestrator.set" | "tracked-work.workflow.set" | "tracked-work.director.request" | "tracked-work.board-setting.request" | "tracked-work.workflow-setting.request";
  const call = (type: Route, body: string, connection: object = operator, requestId = "r1"): Reply => {
    const sent: Reply[] = [];
    const context = { ...connection, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext;
    const route = routes[type];
    if (route.kind !== "handler") return assert.fail("no handler");
    const message = type === "tracked-work.register"
      ? { type, requestId, version: "1", registration: body } as const
      : type === "tracked-work.remove" ? { type, requestId, version: "1", itemId: body } as const
      : type === "tracked-work.orchestrator.set" || type === "tracked-work.workflow.set" ? { type, requestId, version: "1", ...JSON.parse(body) as object } as const
      : type === "tracked-work.director.request" ? { type, requestId, paneId: "pane-1", operation: JSON.parse(body) as object } as const
      : type === "tracked-work.board-setting.request" || type === "tracked-work.workflow-setting.request" ? { type, requestId, ...JSON.parse(body) as object } as const
      : { type, requestId, version: "1", request: body } as const;
    void (route.handle as (message: unknown, context: RouterHandlerContext) => void)(message, context);
    assert.equal(sent.length, 1);
    return sent[0]!;
  };
  const mayStart = async (key: string) => {
    const sent: Reply[] = [];
    const route = routes["tracked-work.may-start.get"];
    if (route.kind !== "handler") return assert.fail("no handler");
    await route.handle({ type: "tracked-work.may-start.get", requestId: "r1", version: "1", key }, { ...operator, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext, 0);
    const [reply] = sent;
    return reply?.type === "tracked-work.may-start.result" ? reply.answer : assert.fail(JSON.stringify(sent));
  };
  return {
    mayStart, path, store, refreshed, refreshedInitiatives, cancelled, diagnostics, close: () => { open = false; },
    register: (body: string, connection?: object) => call("tracked-work.register", body, connection),
    remove: (itemId: string, connection?: object) => call("tracked-work.remove", itemId, connection),
    name: (itemId: string, name: string | null, connection?: object) => call("tracked-work.orchestrator.set", JSON.stringify({ itemId, name }), connection),
    direct: (operation: DirectorOperation) => {
      const reply = call("tracked-work.director.request", JSON.stringify(operation), laneConnection());
      return reply.type === "tracked-work.director.result" ? reply.result : assert.fail(reply.type);
    },
    read: (connection?: object) => call("tracked-work.page.get", JSON.stringify({ directors: { scope: "all" }, project: null }), connection),
    call,
  };
}
const code = (reply: Reply) => (reply.type === "error" ? `${reply.code} ${reply.fieldPath ?? ""}`.trim() : reply.type);
const railOf = (reply: Reply) => {
  assert.equal(reply.type, "tracked-work.page.snapshot");
  const decoded = decodeTrackedWorkPage(reply.page);
  return decoded.ok ? decoded.value.rail : assert.fail(decoded.detail);
};

void test("a summary reports started tickets using the board's current answers", async (context) => {
  const membersOf = (run: ReturnType<typeof boardHost>, postMerge = false) => {
    const observation = run.store.readObservation(BOARD_PROJECT, { role: "membership" });
    if (!("latest" in observation) || observation.confirmed?.snapshot == null) return assert.fail("members not read");
    return observation.confirmed.snapshot.members.map((entry) => {
      if (entry.presence !== "present") return entry;
      const { completion, ...member } = entry;
      void completion;
      return postMerge && member.identifier === "TEST-1" ? { ...member, workflowStateName: "Awaiting deploy" } : member;
    });
  };
  const stalePlan = (run: ReturnType<typeof boardHost>) => {
    run.now += 61 * BOARD_MINUTE;
    const project = run.store.readObservation(BOARD_PROJECT, { role: "project" });
    if (!("latest" in project) || project.confirmed?.snapshot == null) return assert.fail("project not read");
    run.commit(BOARD_PROJECT, { role: "project" }, { snapshot: project.confirmed.snapshot });
    run.commit(BOARD_PROJECT, { role: "membership" }, { snapshot: { members: membersOf(run) } });
  };
  const postMerge = (run: ReturnType<typeof boardHost>) => {
    run.links("TEST-1", 7);
    run.status(7, "merged", boardAt(BOARD_START - BOARD_MINUTE));
    run.now += BOARD_MINUTE;
    run.poll();
    run.commit(BOARD_PROJECT, { role: "workflow", repository: KEEL_SOURCE.repository }, { snapshot: { version: 1, postMerge: { onMerge: "Awaiting deploy" } } });
    run.commit(BOARD_PROJECT, { role: "membership" }, { snapshot: { members: membersOf(run, true) } });
  };
  const staleMembership = (run: ReturnType<typeof boardHost>) => {
    run.now += 61 * BOARD_MINUTE;
    const project = run.store.readObservation(BOARD_PROJECT, { role: "project" });
    const scope = { role: "keel", ...KEEL_SOURCE } as const;
    const plan = run.store.readObservation(BOARD_PROJECT, scope);
    if (!("latest" in project) || project.confirmed?.snapshot == null || !("latest" in plan) || plan.confirmed?.snapshot == null) return assert.fail("project or plan not read");
    run.commit(BOARD_PROJECT, { role: "project" }, { snapshot: project.confirmed.snapshot });
    run.commit(BOARD_PROJECT, scope, { snapshot: plan.confirmed.snapshot });
  };
  const setTitles = (run: ReturnType<typeof boardHost>, memberTitle: boolean) => {
    const scope = { role: "keel", ...KEEL_SOURCE } as const;
    const observation = run.store.readObservation(BOARD_PROJECT, scope);
    if (!("latest" in observation) || observation.confirmed?.snapshot === null) return assert.fail("plan not read");
    run.commit(BOARD_PROJECT, scope, { snapshot: { ...observation.confirmed.snapshot, tasks: observation.confirmed.snapshot.tasks.map((task) => task.ticket === "TEST-1" ? { ...task, title: "Plan title" } : task) } });
    if (memberTitle) run.commit(BOARD_PROJECT, { role: "membership" }, { snapshot: { members: membersOf(run).map((member) => member.presence === "present" && member.identifier === "TEST-1" ? { ...member, title: "Member title" } : member) } });
  };
  const setReadConditions = (run: ReturnType<typeof boardHost>, scenario: string) => {
    if (scenario === "failed plan") run.fail(BOARD_PROJECT, { role: "keel", ...KEEL_SOURCE });
    if (scenario === "failed membership") run.fail(BOARD_PROJECT, { role: "membership" });
    if (scenario === "stale plan") stalePlan(run);
    if (scenario === "stale membership") staleMembership(run);
  };
  const cases = ["open prerequisite", "outside plan", "unread pull requests", "failed pull requests", "failed plan", "stale plan", "failed membership", "stale membership", "lanes not set up", "roster not sent", "host starting", "post-merge", "readers missing", "questions unread", "reader throws", "membership before start", "team keys unread", "plan-only started", "member title", "plan-only title"] as const;
  const planOnlyCases: ReadonlySet<string> = new Set(["plan-only started", "plan-only title"]);
  const titleCases: ReadonlyMap<string, boolean> = new Map([["member title", true], ["plan-only title", false]]);
  const expected = {
    "open prerequisite": [{ key: "TEST-1", title: "TEST-1" }],
    "outside plan": [{ key: "TEST-1", title: "TEST-1" }],
    "unread pull requests": [{ key: "TEST-1", title: "TEST-1", reason: "pull-requests-not-read" }],
    "failed pull requests": [{ key: "TEST-1", title: "TEST-1", reason: "pull-requests-not-read" }],
    "failed plan": null,
    "stale plan": null,
    "failed membership": null,
    "stale membership": null,
    "lanes not set up": null,
    "roster not sent": null,
    "host starting": [{ key: "TEST-1", title: "TEST-1", reason: "lanes-not-read" }],
    "post-merge": [],
    "readers missing": null,
    "questions unread": null,
    "reader throws": null,
    "membership before start": null,
    "team keys unread": null,
    "plan-only started": [{ key: "TEST-1", title: "TEST-1" }],
    "member title": [{ key: "TEST-1", title: "Member title" }],
    "plan-only title": [{ key: "TEST-1", title: "Plan title" }],
  } satisfies Record<(typeof cases)[number], unknown>;
  for (const scenario of cases) await context.test(scenario, async (inner) => {
    const planOnly = planOnlyCases.has(scenario);
    const run = boardHost(inner, planOnly ? { "TEST-2": "unstarted" } : { "TEST-1": "started", "TEST-2": "unstarted" }, scenario === "outside plan" ? [] : ["TEST-1", "TEST-2"]);
    if (planOnly) run.outside("TEST-1", "started");
    if (scenario === "membership before start") run.now += 1;
    if (scenario !== "unread pull requests") run.links("TEST-1");
    if (scenario === "failed pull requests") {
      run.links("TEST-1", 7);
      run.fail(boardPull(7), { role: "pr-status" });
    }
    const memberTitle = titleCases.get(scenario);
    if (memberTitle !== undefined) setTitles(run, memberTitle);
    if (scenario === "open prerequisite") {
      const scope = { role: "keel", ...KEEL_SOURCE } as const;
      const observation = run.store.readObservation(BOARD_PROJECT, scope);
      if (!("latest" in observation) || observation.confirmed?.snapshot === null) return assert.fail("plan not read");
      const snapshot = observation.confirmed.snapshot;
      run.commit(BOARD_PROJECT, scope, { snapshot: { ...snapshot, tasks: snapshot.tasks.map((task) => task.ticket === "TEST-1" ? { ...task, dependsOn: ["1.2"] } : task) } });
    }
    setReadConditions(run, scenario);
    if (scenario === "lanes not set up") run.fleet = fleetOf([], {}, []);
    if (scenario === "roster not sent") run.fleet = fleetOf([], { node: "roster-not-sent" });
    if (scenario === "host starting") run.fleet = fleetOf([], { node: "offline" });
    if (scenario === "post-merge") postMerge(run);
    const readers = { fleet: () => { if (scenario === "reader throws") throw new Error("read failed"); return run.fleet!; }, sessions: run.sessions, starts: run.pool,
      questions: () => scenario === "questions unread" ? undefined : [] };
    const access: TrackedWorkAccess = { store: () => run.store, connections: [{ connectionId: "linear" }], policyFor: () => ({ ...policy, staleAfterMs: 60 * BOARD_MINUTE }),
      refreshItem: () => {}, refreshInitiative: () => {}, cancelItem: () => {}, readsTeam: () => true };
    Object.assign(access, { boardTeamsRead: () => scenario !== "team keys unread", boardHasTeam: () => true });
    const routes = createTrackedWorkDispositions(access, { now: () => run.now, fleet: () => run.fleet!, stalled: scenario === "readers missing" ? undefined : stalledReader(readers, access, scenario === "membership before start" ? run.now : BOARD_START, () => {}) });
    const sent: Reply[] = [];
    const itemId = run.store.listItems()[0]!.itemId;
    const route = routes["tracked-work.summary.get"];
    if (route.kind !== "handler") return assert.fail("no summary handler");
    await route.handle({ type: "tracked-work.summary.get", requestId: "summary", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: itemId }) },
      { ...operator, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext, 0);
    const answer = summaryOf(sent[0]!);
    if (answer.selection.kind !== "project") return assert.fail(answer.selection.kind);
    const detail = answer.selection.detail as typeof answer.selection.detail & { stalled?: unknown };
    assert.deepEqual(detail.stalled, expected[scenario], scenario);
  });
  const facts = [
    { lane: "there", pull: "there", expected: [] }, { lane: "there", pull: "absent", expected: [] }, { lane: "there", pull: "unknown", expected: [] },
    { lane: "absent", pull: "there", expected: [] }, { lane: "absent", pull: "absent", expected: [{ key: "TEST-1", title: "TEST-1" }] },
    { lane: "absent", pull: "unknown", expected: [{ key: "TEST-1", title: "TEST-1", reason: "pull-requests-not-read" }] },
    { lane: "unknown", pull: "there", expected: [] }, { lane: "unknown", pull: "absent", expected: [{ key: "TEST-1", title: "TEST-1", reason: "lanes-not-read" }] },
    { lane: "unknown", pull: "unknown", expected: [{ key: "TEST-1", title: "TEST-1", reason: "lanes-not-read" }] },
    { lane: "unseen", pull: "absent", expected: [{ key: "TEST-1", title: "TEST-1", reason: "lane-not-visible" }] },
    { lane: "absent", pull: "open and unread", expected: [] },
    { lane: "absent", pull: "open then failed", expected: [] },
    { lane: "absent", pull: "open too old", expected: [{ key: "TEST-1", title: "TEST-1", reason: "pull-requests-not-read" }] },
    { lane: "absent", pull: "open before work and unread", expected: [{ key: "TEST-1", title: "TEST-1", reason: "pull-requests-not-read" }] },
    { lane: "there", pull: "merged", expected: [] },
    { lane: "absent", pull: "merged and open", expected: [] },
    { lane: "absent", pull: "merged", expected: [{ key: "TEST-1", title: "TEST-1", reason: "tickets-not-read" }] },
    { lane: "absent", pull: "closed", expected: [{ key: "TEST-1", title: "TEST-1" }] },
    { lane: "unconfirmed", pull: "absent", expected: [{ key: "TEST-1", title: "TEST-1", reason: "start-not-confirmed" }] },
  ] as const;
  for (const fact of facts) await context.test(`lane ${fact.lane}, pull request ${fact.pull}`, async (inner) => {
    const run = boardHost(inner, { "TEST-1": "started" }, ["TEST-1"]);
    if (fact.lane === "there") run.fleet = fleetOf([laneOn("box", "TEST-1")]);
    if (fact.lane === "unknown") run.fleet = fleetOf([], { node: "offline" });
    if (fact.lane === "unseen") { run.see(fleetOf([laneOn("lost", "TEST-1")], {}, ["box", "lost"])); run.fleet = fleetOf([], { lost: "offline" }); }
    if (fact.lane === "unconfirmed") run.loseStart("box", "TEST-1");
    if (fact.pull === "there" || fact.pull === "closed") { run.links("TEST-1", 7); run.status(7, fact.pull === "closed" ? "closed" : "open"); }
    if (fact.pull === "open and unread") {
      run.links("TEST-1", 7, 8); run.status(7); run.status(8, "closed"); run.fail(boardPull(8), { role: "pr-status" });
      const reads = ticketPrReads(run.store, { connectionId: "linear", externalId: "id-TEST-1" }, (ref) => run.store.readObservation(ref, { role: "pr-status" }));
      assert.equal(readyPullRequestsOf(reads, run.now).cover?.kind, "pull-request");
    }
    if (fact.pull === "open then failed") { run.links("TEST-1", 7); run.status(7); run.fail(boardPull(7), { role: "pr-status" }); }
    if (fact.pull === "merged" || fact.pull === "merged and open") {
      run.links("TEST-1", 7, ...fact.pull === "merged and open" ? [8] : []);
      run.status(7, "merged", boardAt(run.now));
      if (fact.pull === "merged and open") run.status(8);
    }
    if (fact.pull === "open too old") {
      run.status(7); run.now += PR_STATUS_MAX_AGE_MS + 1; run.poll(); run.links("TEST-1", 7);
    }
    if (fact.pull === "open before work and unread") {
      run.status(7); run.now += BOARD_MINUTE; run.see(fleetOf([laneOn("box", "TEST-1", "waiting", "lane", boardAt(run.now))]));
      run.see(fleetOf()); run.now += 2 * BOARD_MINUTE; run.poll(); run.links("TEST-1", 7, 8); run.status(8, "closed"); run.fail(boardPull(8), { role: "pr-status" });
    }
    if (fact.pull === "absent") run.links("TEST-1");
    const access: TrackedWorkAccess = { store: () => run.store, connections: [{ connectionId: "linear" }], policyFor: () => policy,
      refreshItem: () => {}, refreshInitiative: () => {}, cancelItem: () => {}, readsTeam: () => true, boardTeamsRead: () => true, boardHasTeam: () => true };
    const readers = { fleet: () => run.fleet!, sessions: run.sessions, starts: run.pool, questions: () => [] };
    const route = createTrackedWorkDispositions(access, { now: () => run.now, fleet: () => run.fleet!, stalled: stalledReader(readers, access, run.now, () => {}) })["tracked-work.summary.get"];
    if (route.kind !== "handler") return assert.fail("no summary handler");
    const sent: Reply[] = [];
    await route.handle({ type: "tracked-work.summary.get", requestId: "summary", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: run.store.listItems()[0]!.itemId }) },
      { ...operator, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext, 0);
    const answer = summaryOf(sent[0]!);
    if (answer.selection.kind !== "project") return assert.fail(answer.selection.kind);
    assert.deepEqual(answer.selection.detail.stalled, fact.expected);
  });
});

void test("CAI-5279: register, read back and register again with changed words: one item, unchanged, refreshed once", (t) => {
  const { register, read, refreshed, store } = harness(t);
  assert.deepEqual(railOf(read()), []);
  const first = register(registration());
  assert.ok(first.type === "tracked-work.registered" && first.created);
  const again = register(registration({ words: "Something else", tier: "later" }));
  assert.deepEqual(again, { ...first, created: false });
  assert.deepEqual(refreshed, [first.itemId]);
  assert.deepEqual(railOf(read()).map(({ itemId, words, tier, status }) => [itemId, words, tier, status.word]), [[first.itemId, "Ship the tracker", "now", "not-read-yet"]]);
  assert.equal(store.listItems().length, 1);
});

const source = { repository: "trig-point/cairn", changeId: "tracked-work-items" };

void test("CAI-5625: a repeat registration with a keel source sets it, by either project ref", (t) => {
  const { register, store, refreshed } = harness(t);
  const first = register(registration());
  assert.ok(first.type === "tracked-work.registered" && first.created);
  assert.deepEqual(register(registration({ keelSource: source })), { ...first, created: false });
  assert.deepEqual(store.listItems().map((item) => [item.keelSource, item.version]), [[source, 2]]);
  const other = { ...source, changeId: "keel-source" };
  assert.deepEqual(register(registration({ projectRef: { externalId: "project-1" }, keelSource: other })), { ...first, created: false });
  assert.deepEqual(store.listItems().map((item) => item.keelSource), [other]);
  assert.deepEqual(refreshed, [first.itemId], "a repeat starts no read");
});

void test("tracking a keel source reports its repository, and a refused or sourceless registration reports none", (t) => {
  const tracked: string[] = [];
  const { register } = harness(t, { onKeelSource: (repository) => tracked.push(repository) });
  register(registration());
  register(registration({ keelSource: { repository: "trig-point/cairn", changeId: "../secrets" } }));
  assert.deepEqual(tracked, []);
  register(registration({ keelSource: source }));
  register(registration({ projectRef: { connectionId: "linear", externalId: "project-2" }, keelSource: source }));
  assert.deepEqual(tracked, [source.repository, source.repository]);
});

void test("CAI-5625: a repeat registration without a keel source changes nothing, and null clears it", (t) => {
  const { register, store } = harness(t);
  register(registration({ keelSource: source }));
  register(registration({ words: "Other", tier: "later" }));
  assert.deepEqual(store.listItems().map((item) => [item.keelSource, item.version, item.words]), [[source, 1, "Ship the tracker"]]);
  register(registration({ keelSource: null }));
  assert.deepEqual(store.listItems().map((item) => [item.keelSource, item.version]), [[null, 2]]);
});

void test("CAI-5625: a malformed keel source is refused on its field, new or repeated, and nothing is stored", (t) => {
  const { register, store } = harness(t);
  const bad = { repository: "trig-point/cairn", changeId: "../secrets" };
  assert.equal(code(register(registration({ keelSource: bad }))), "validation-failed registration.keelSource.changeId");
  assert.equal(store.listItems().length, 0);
  register(registration({ keelSource: source }));
  assert.equal(code(register(registration({ keelSource: bad }))), "validation-failed registration.keelSource.changeId");
  assert.deepEqual(store.listItems().map((item) => [item.keelSource, item.version]), [[source, 1]]);
});

void test("CAI-5279: a refused registration names its field and stores nothing", (t) => {
  const { register, store } = harness(t);
  const cases: readonly [string, string][] = [
    [registration({ tier: "soon" }), "validation-failed registration.tier"],
    [registration({ projectRef: { connectionId: "jira", externalId: "p" } }), "validation-failed registration.projectRef.connectionId"],
    [registration({ state: "done" }), "validation-failed registration"],
    [registration({ doneCheck: { kind: "deployed" } }), "validation-failed registration.doneCheck.kind"],
    ["{", "validation-failed registration"],
  ];
  for (const [body, expected] of cases) assert.equal(code(register(body)), expected, body);
  assert.equal(store.listItems().length, 0);
});

const withoutConnection = registration({ projectRef: { externalId: "project-1" } });

void test("CAI-5482: a registration without a connection is stored on the only configured one", (t) => {
  const { register, store } = harness(t);
  const created = register(withoutConnection);
  assert.ok(created.type === "tracked-work.registered" && created.created);
  assert.deepEqual(store.listItems().map((item) => item.projectRef), [{ connectionId: "linear", externalId: "project-1" }]);
  assert.deepEqual(register(registration()), { ...created, created: false }, "the same project named with its connection");
});

void test("CAI-5482: the form's repeat after the connection changed returns its stored item, and a project on two connections is refused", (t) => {
  const connections = new Set(["linear"]);
  const { register, refreshed, store } = harness(t, { connections });
  const first = register(withoutConnection);
  assert.ok(first.type === "tracked-work.registered" && first.created);
  connections.clear();
  connections.add("linear-renamed");
  assert.deepEqual(register(withoutConnection), { ...first, created: false });
  assert.deepEqual(refreshed, [first.itemId], "a repeat starts no read");
  connections.add("linear");
  assert.equal(code(register(registration({ projectRef: { connectionId: "linear-renamed", externalId: "project-1" } }))), "tracked-work.registered");
  assert.equal(code(register(withoutConnection)), "validation-failed registration.projectRef.connectionId");
  assert.equal(store.listItems().length, 2);
});

void test("CAI-5500: each pasted URL's project is stored on its workspace's connection, and another workspace or a bare slug is refused, with one connection or two", (t) => {
  const { register, store } = harness(t, {
    connections: new Set(["linear", "work"]), workspaces: new Map([["linear", "home"], ["work", "acme"]]),
  });
  const fromUrl = (workspace: string, externalId: string) => registration({ projectRef: { externalId }, workspace });
  register(fromUrl("home", "8a3f2c1b9d0e"));
  register(fromUrl("acme", "0123456789ab"));
  assert.deepEqual(store.listItems().map((item) => item.projectRef).sort((left, right) => left.connectionId.localeCompare(right.connectionId)), [
    { connectionId: "linear", externalId: "8a3f2c1b9d0e" }, { connectionId: "work", externalId: "0123456789ab" },
  ]);
  const refused = { type: "error", requestId: "r1", code: "validation-failed", fieldPath: "registration.workspace", message: "Paste the project URL from acme or home" };
  for (const body of [registration({ projectRef: { externalId: "fedcba987654" } }), fromUrl("elsewhere", "fedcba987654")]) assert.deepEqual(register(body), refused);
  assert.equal(store.listItems().length, 2);
  const single = harness(t, { workspaces: new Map([["linear", "home"]]) });
  assert.deepEqual(single.register(fromUrl("acme", "0123456789ab")), { ...refused, message: "Paste the project URL from home" });
  assert.deepEqual([single.store.listItems().length, single.refreshed.length], [0, 0]);
});

void test("CAI-5500: a pasted URL repeats only on the connection its configured workspace picks, and a bare slug or an unlabelled connection still repeats by project ID", (t) => {
  const connections = new Set<string>();
  const workspaces = new Map<string, string>();
  const { register, store, refreshed } = harness(t, { connections, workspaces });
  const url = (workspace: string) => registration({ projectRef: { externalId: "0123456789ab" }, workspace });
  const outcome = (reply: Reply) => ("created" in reply ? (reply.created ? "new" : "repeat") : reply.type === "error" ? reply.message : reply.type);
  const legacy = { linear: null }, renamed = { "linear-renamed": null }, mapped = { linear: "home", work: "acme" };
  const steps: readonly [string, Record<string, string | null>, string, string, string[], number][] = [
    ["a fresh URL on the one unlabelled connection", legacy, url("acme"), "new", ["linear"], 1],
    ["the same URL after that connection is renamed", renamed, url("acme"), "repeat", ["linear"], 1],
    ["the same URL once its workspace maps to another connection", mapped, url("acme"), "new", ["linear", "work"], 2],
    ["the same URL again on that connection", mapped, url("acme"), "repeat", ["linear", "work"], 2],
    ["a workspace no connection has, with the project stored", mapped, url("elsewhere"), "Paste the project URL from acme or home", ["linear", "work"], 2],
    ["a bare slug stored on two connections", mapped, withoutConnection.replace("project-1", "0123456789ab"), "projectRef.connectionId: tracked on more than one connection", ["linear", "work"], 2],
    ["a named connection over the workspace", mapped, registration({ projectRef: { connectionId: "linear", externalId: "0123456789ab" }, workspace: "acme" }), "repeat", ["linear", "work"], 2],
  ];
  for (const [step, configured, body, expected, rows, reads] of steps) {
    connections.clear();
    workspaces.clear();
    for (const [connectionId, workspace] of Object.entries(configured)) {
      connections.add(connectionId);
      if (workspace !== null) workspaces.set(connectionId, workspace);
    }
    assert.equal(outcome(register(body)), expected, step);
    assert.deepEqual([store.listItems().map((item) => item.projectRef.connectionId).sort(), refreshed.length], [rows, reads], step);
  }
});

void test("CAI-5821: reads answer not-configured only with no connection and no stored item, and list retained items once connections go", (context) => {
  const connections = new Set<string>();
  const { read, register: add } = harness(context, { connections });
  assert.equal(code(read()), "not-configured");
  connections.add("linear");
  assert.equal(code(add(registration())), "tracked-work.registered");
  connections.clear();
  assert.equal(code(read()), "tracked-work.page.snapshot");
});

void test("CAI-5482: an omitted connection is refused with no connection, on an invalid ref, and before the operator check", (t) => {
  const none = harness(t, { connections: new Set() });
  assert.equal(code(none.register(withoutConnection)), "validation-failed registration.projectRef.connectionId");
  assert.equal(none.store.listItems().length, 0);
  const two = harness(t, { connections: new Set(["linear", "work"]) });
  assert.equal(code(two.register(registration({ projectRef: { connectionId: "work", externalId: "project-1" } }))), "tracked-work.registered");
  assert.deepEqual(two.store.listItems().map((item) => item.projectRef.connectionId), ["work"], "an explicit configured connection is kept");
  assert.equal(code(two.register(registration({ projectRef: { externalId: " " } }))), "validation-failed registration.projectRef.externalId");
  const { register, store } = harness(t);
  assert.equal(code(register(withoutConnection, automation)), "unauthorized");
  assert.equal(store.listItems().length, 0);
});

void test("CAI-5279: access, setup and capacity each give their own refusal before anything is written", (t) => {
  const { register, read, store, path, close } = harness(t, { busyTimeoutMs: 0 });
  assert.equal(code(register(registration(), automation)), "unauthorized");
  assert.equal(code(register(registration(), {})), "unauthorized");
  assert.equal(code(read({})), "unauthorized");
  assert.equal(code(read(automation)), "tracked-work.page.snapshot");
  const lock = new DatabaseSync(path);
  lock.exec("BEGIN IMMEDIATE");
  assert.equal(code(register(registration())), "operation-capacity-exhausted");
  lock.exec("ROLLBACK");
  lock.close();
  assert.equal(store.listItems().length, 0);
  close();
  assert.equal(code(read()), "internal");
  assert.equal(code(register(registration())), "internal");
  const routes = createTrackedWorkDispositions(undefined);
  const sent: Reply[] = [];
  const route = routes["tracked-work.page.get"];
  if (route.kind === "handler") void route.handle({ type: "tracked-work.page.get", requestId: "r1", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) }, { ...operator, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext);
  assert.deepEqual(sent.map(code), ["not-configured"]);
  assert.equal(sent[0]?.type === "error" && sent[0].configKey, LINEAR_CONFIG_KEY);
});

void test("recorded starts are read without Linear, filtered before the rows that do not fit are counted, and unreadable is not none", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "cairn-read-starts-"));
  const starts = new ReadinessStartStore({ path: join(folder, "starts.sqlite"), lookup: () => ({ kind: "none" }), schedule: () => undefined });
  // One hook: Windows cannot delete an open SQLite file.
  t.after(() => { starts.close(); rmSync(folder, { recursive: true, force: true }); });
  for (let index = 0; index < 105; index += 1) {
    starts.accepted({ startId: `start-${index}`, requestId: `request-${index}`, attemptId: undefined, via: "web", requesterNode: undefined, requesterName: undefined,
      nodeId: "a", agentName: "lane", agentKind: "claude", resumeSessionId: undefined, ticket: index < 2 ? "CAI-1" : undefined }).ended("started");
  }
  const ask = (source: Pick<ReadinessStartStore, "read">, filter: object = {}) => {
    const route = createTrackedWorkDispositions(undefined, { starts: source })["tracked-work.slice.get"];
    const sent: Reply[] = [];
    if (route.kind === "handler") void route.handle({ type: "tracked-work.slice.get", requestId: "r1", version: "1", request: JSON.stringify({ list: "starts", ...filter }) },
      { ...operator, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext);
    const reply = sent[0]!;
    return JSON.parse(reply.type === "tracked-work.slice.snapshot" ? reply.slice : assert.fail(JSON.stringify(reply))) as ReadinessStarts;
  };
  const all = ask(starts);
  assert.deepEqual([all.state, all.rows.length, all.leftOut, all.recordingSince.length], ["read", 100, 5, 1]);
  assert.deepEqual(ask(starts, { ticket: "CAI-1" }).rows.map(row => row.startId), ["start-1", "start-0"]);
  assert.deepEqual(ask(starts, { startId: "request-7" }).rows.map(row => row.startId), ["start-7"]);
  assert.deepEqual([ask(starts, { wouldRefuse: true }).rows, ask(starts, { wouldRefuse: true }).state], [[], "read"]);
  const unopened = new ReadinessStartStore({ path: folder, lookup: () => ({ kind: "none" }), schedule: () => undefined });
  assert.equal(ask(unopened).state, "not-read");
});

void test("a host whose tracked-work store did not open names the store, also while its Linear keys are unread", () => {
  const routes = createTrackedWorkDispositions({ store: () => undefined, connections: [], connectionsUnread: true } as unknown as Parameters<typeof createTrackedWorkDispositions>[0]);
  const sent: Reply[] = [];
  const route = routes["tracked-work.page.get"];
  if (route.kind === "handler") void route.handle({ type: "tracked-work.page.get", requestId: "r1", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) }, { ...operator, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext);
  assert.deepEqual(sent, [{ type: "error", requestId: "r1", code: "internal", message: "Tracked work store is unavailable" }]);
});

void test("CAI-5279: a page whose rail alone is over the size limit is refused as reply-over-cap", (t) => {
  const { store, read } = harness(t, SEEDED);
  for (let index = 0; index < 470; index += 1) store.register(JSON.parse(registration({ projectRef: { connectionId: "linear", externalId: `p-${index}` }, words: "w".repeat(4000) })));
  assert.equal(code(read()), "reply-over-cap");
});

void test("CAI-5519: a selected project over the size limit is sent without its body, with the rail, and the drop is logged with its size", (t) => {
  const { register, read, store, diagnostics, call } = harness(t);
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const projectRef = { connectionId: "linear", externalId: "project-1" };
  const at = "2026-12-06T09:00:00.000Z";
  const members = Array.from({ length: 1500 }, (_, index) => ({
    issueRef: { connectionId: "linear", externalId: `issue-${index}` }, presence: "present", identifier: `CAI-${index}`, title: "t".repeat(1000),
    url: `https://linear.app/cai/issue/CAI-${index}`, teamId: "team", workflowStateId: "todo", workflowStateName: "Todo", category: "unstarted",
    priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: at, completedAt: null,
  }) as const);
  for (const [role, snapshot] of [["project", { name: "Web V1", url: "https://linear.app/cai/project/web-v1" }], ["membership", { members }]] as const) {
    const begun = store.beginRefresh(projectRef, { role }, at);
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", snapshot, readAt: at, sourceChangedAt: null } as never).kind, "accepted");
  }
  const reply = read();
  assert.equal(reply.type, "tracked-work.page.snapshot");
  const page = decodeTrackedWorkPage(reply.page);
  assert.ok(page.ok);
  assert.deepEqual([page.value.selection, page.value.rail.map((entry) => entry.itemId)], [{ kind: "too-large", itemId: registered.itemId }, [registered.itemId]]);
  assert.match(String(diagnostics.at(-1)), new RegExp(`item ${registered.itemId} was too large \\(\\d{7} bytes, limit 1835008\\)`, "u"));
  const summary = summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: null })));
  assert.deepEqual([summary.selection, summary.rail.map((entry) => entry.itemId)], [{ kind: "too-large", itemId: registered.itemId }, [registered.itemId]]);
  assert.match(String(diagnostics.at(-1)), new RegExp(`summary for item ${registered.itemId} was too large \\(\\d{7} bytes, limit 393216\\)`, "u"));
});

void test("CAI-5279: a repeat of a stored registration returns its item after its connection is removed, and a new one is still refused", (t) => {
  const connections = new Set(["linear"]);
  const { register, refreshed, store } = harness(t, { connections });
  const first = register(registration());
  assert.ok(first.type === "tracked-work.registered" && first.created);
  connections.delete("linear");
  assert.deepEqual(register(registration()), { ...first, created: false });
  assert.deepEqual(refreshed, [first.itemId]);
  assert.equal(code(register(registration({ projectRef: { connectionId: "linear", externalId: "project-2" } }))), "validation-failed registration.projectRef.connectionId");
  assert.equal(store.listItems().length, 1);
});

void test("CAI-5279: a project read back after it was gone, with its membership read failing, still reads Project not found", (t) => {
  const { register, read, store } = harness(t, SEEDED);
  const first = register(registration());
  assert.ok(first.type === "tracked-work.registered");
  const projectRef = { connectionId: "linear", externalId: "project-1" };
  const commit = (role: "project" | "membership", result: Parameters<TrackedWorkStore["commitRefresh"]>[1]) => {
    const begun = store.beginRefresh(projectRef, { role }, "2026-12-06T09:00:00.000Z");
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, result).kind, "accepted");
  };
  const at = "2026-12-06T09:00:00.000Z";
  commit("project", { outcome: "absent", readAt: at, sourceChangedAt: null });
  commit("membership", { outcome: "absent", readAt: at, sourceChangedAt: null });
  commit("project", { outcome: "read", snapshot: { name: "Tracker", url: "https://linear.app/cai/project/tracker" }, readAt: at, sourceChangedAt: null });
  commit("membership", { outcome: "failed", failure: "source-changed", readAt: at });
  assert.deepEqual(railOf(read())[0]?.status, { word: "missing", reason: "Project not found" });
});

const MAX_REQUEST_ID = "r".repeat(64);
const at = (minute: number) => new Date(Date.parse("2026-12-01T00:00:00.000Z") + minute * 60_000).toISOString();
const bytes = (text: string) => Buffer.byteLength(text);
type SeedMember = Readonly<{ id: string; title: string; open: boolean; minute: number; started?: boolean; teamId?: string; blockedBy?: readonly string[]; classHistory?: object }>;

/** Commits one read per scope through the store, as the refresh loop would, and returns each completed member's PR links. */
function seed(store: TrackedWorkStore, members: readonly SeedMember[], links: ReadonlyMap<string, readonly string[]> = new Map(), merges: ReadonlyMap<string, "open" | "merged" | "absent"> = new Map(),
  options: Readonly<{ readAt?: string; projectId?: string; membershipOnly?: boolean; titleOf?: (prRef: string) => string }> = {}) {
  const projectRef = { connectionId: "linear", externalId: options.projectId ?? "project-1" };
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object) => {
    const begun = store.beginRefresh(subject, scope, at(0));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: options.readAt ?? at(2000), sourceChangedAt: null, ...result } as never).kind, "accepted");
  };
  const issueRef = (id: string) => ({ connectionId: "linear", externalId: id });
  const snapshot: SourceSnapshot<"membership"> = { members: members.map((member) => ({
    issueRef: issueRef(member.id), presence: "present", identifier: member.id, title: member.title, url: `https://linear.app/cai/issue/${member.id}`,
    teamId: member.teamId ?? "team-web", workflowStateId: member.open ? "todo" : "done", workflowStateName: member.open ? "Todo" : "Done",
    category: member.started ? "started" : member.open ? "unstarted" : "completed", priorityRank: null, transitions: [],
    blockedBy: (member.blockedBy ?? []).map((id) => ({ issueRef: issueRef(id), identifier: id, category: "unstarted", stateName: "Todo" })),
    sourceChangedAt: at(member.minute), completedAt: member.open ? null : at(member.minute), ...member.classHistory,
  })) };
  commit(projectRef, { role: "project" }, { outcome: "read", snapshot: { name: "Web V1", url: "https://linear.app/cai/project/web-v1" } });
  commit(projectRef, { role: "membership" }, { outcome: "read", snapshot });
  if (options.membershipOnly === true) return snapshot;
  const stored = store.listObservations("membership", projectRef).find((row) => row.confirmed?.outcome === "read")!.confirmed!.snapshot!.members;
  for (const member of stored) {
    const prs = member.presence === "present" && member.completion !== null ? links.get(member.identifier) : undefined;
    if (prs === undefined || member.presence !== "present" || member.completion === null) continue;
    const { completion } = member;
    commit(member.issueRef, { role: "links", completion }, { outcome: "read", snapshot: { links: prs.map((pr) => ({ prRef: { connectionId: "github", externalId: pr } })) } });
    for (const { prRef, linkGeneration } of store.listObservations("links", member.issueRef)[0]!.confirmed!.snapshot!.links) {
      const state = merges.get(prRef.externalId) ?? "merged";
      const title = options.titleOf === undefined ? {} : { title: options.titleOf(prRef.externalId) };
      commit(prRef, { role: "merge", memberRef: member.issueRef, completion, linkGeneration }, state === "absent" ? { outcome: "absent" }
        : { outcome: "read", snapshot: state === "merged" ? { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state, deliveredRevision: "abc123", ...title }
          : { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state, ...title } });
    }
  }
  return snapshot;
}

function summaryOf(reply: Reply): TrackedWorkSummary {
  assert.equal(reply.type, "tracked-work.summary.snapshot", JSON.stringify(reply));
  const decoded = reply.type === "tracked-work.summary.snapshot" ? decodeTrackedWorkSummary(reply.summary) : assert.fail();
  return decoded.ok ? decoded.value : assert.fail(decoded.detail);
}

function writeStartedPrs(store: TrackedWorkStore, issueRef: ExternalRef, repo: string, statuses: readonly (SourceSnapshot<"pr-status">["checks"] | "no-access" | "timeout")[], aging = false) {
  const readAt = aging ? "2026-12-06T09:49:59.000Z" : "2026-12-06T09:59:00.000Z";
  const links = statuses.map((_checks, index) => ({ prRef: { connectionId: "github", externalId: `${repo}#${index + 1}` } }));
  const linked = store.beginRefresh(issueRef, { role: "open-links" }, readAt);
  assert.equal(linked.kind, "begun");
  assert.equal(store.commitRefresh(linked.ticket, { outcome: "read", snapshot: { links }, readAt, sourceChangedAt: null }).kind, "accepted");
  links.forEach(({ prRef }, index) => {
    const begun = store.beginRefresh(prRef, { role: "pr-status" }, readAt);
    assert.equal(begun.kind, "begun");
    const checks = statuses[index]!;
    assert.equal(store.commitRefresh(begun.ticket, checks === "no-access" || checks === "timeout" ? { outcome: "failed", failure: checks, readAt }
      : { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: repo }, headOid: "a".repeat(40),
        state: "open", draft: index === 2, checks }, readAt, sourceChangedAt: null }).kind, "accepted");
  });
}

void test("the summary counts a merged pull request of a started ticket from the store, and a ready ticket's unread links make it incomplete", (context) => {
  const ready = new Set<string>();
  const { store, register, call } = harness(context, { ...SEEDED, mergeReader: true, ready });
  assert.equal(register(registration()).type, "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "Merged", open: true, started: true, minute: 1 }, { id: "CAI-2", title: "Ready", open: true, minute: 2 }], new Map(), new Map(), { readAt: "2026-12-06T09:59:30.000Z" });
  const issueRef = { connectionId: "linear", externalId: "CAI-1" };
  writeStartedPrs(store, issueRef, "trig-point/cairn", ["passed"]);
  const prRef = { connectionId: "github", externalId: "trig-point/cairn#1" };
  const readAt = "2026-12-06T09:59:30.000Z";
  const begun = store.beginRefresh(prRef, { role: "pr-status" }, readAt);
  assert.equal(begun.kind, "begun");
  assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" },
    headOid: "a".repeat(40), state: "merged", draft: false, checks: "passed", openedAt: "2026-12-06T08:00:00.000Z", mergedAt: "2026-12-06T09:00:00.000Z" } }).kind, "accepted");
  const number = () => summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: null }))).numbers?.openToMerge;
  assert.partialDeepStrictEqual(number(), { state: "too-few", measured: 1, total: 1 });
  const tokens = store.beginRefresh(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, readAt);
  assert.equal(tokens.kind, "begun");
  const counts = { repository: "trig-point/cairn", number: 1, rounds: 2, counted: 9, uncounted: 1, withoutPool: 0, newInput: 100, cachedInput: 20, output: 3 };
  assert.equal(store.commitRefresh(tokens.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { pullRequests: [counts], unnamedRounds: [] } }).kind, "accepted");
  const builds = store.beginRefresh(BUILD_TOKENS_SUBJECT, { role: "build-tokens" }, readAt);
  assert.equal(builds.kind, "begun");
  const session = { nodeId: "box", agentKind: "claude", sessionId: "s1", spans: [[0, 1] as [number, number]], counts: { newInput: 7, cachedInput: 8, output: 9 }, gap: null, unknownTime: false, final: true, askedAt: readAt };
  assert.equal(store.commitRefresh(builds.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { pullRequests: [{ repository: "trig-point/cairn", number: 1, sessions: [session] }] } }).kind, "accepted");
  const reply = call("tracked-work.slice.get", JSON.stringify({ list: "review-tokens" }));
  assert.deepEqual(JSON.parse(reply.type === "tracked-work.slice.snapshot" ? reply.slice : ""), { readAt: "2026-12-06T10:00:00.000Z", mergesNotRead: false, leftOut: 0, rows: [{ ...counts, mergedAt: "2026-12-06T09:00:00.000Z", gap: null,
    build: { gap: null, sessions: 1, inFull: 1, notInFull: [], newInput: 7, cachedInput: 8, output: 9 } }] });
  const before = number()?.incomplete;
  ready.add(JSON.stringify(["linear", "CAI-2"]));
  assert.deepEqual([before, number()?.incomplete], [false, true]);
});

void test("the summary carries how long questions waited for the director, with nothing read from GitHub", (context) => {
  const { call } = harness(context, { directorWait: () => ({ state: "not-read" }) });
  const reply = call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: null }));
  assert.deepEqual(summaryOf(reply).numbers, { directorWait: { state: "not-read" } });
});

void test("started PR rows carry current checks and age out while completed delivery and the reducer stay the same", (context) => {
  const { store, register, read, call } = harness(context, SEEDED);
  const registered = register(registration());
  assert.equal(registered.type, "tracked-work.registered");
  const active = { id: "CAI-1", title: "In review", open: true, started: true, minute: 1 };
  const done = { id: "CAI-2", title: "Delivered", open: false, minute: 2 };
  seed(store, [active, done], new Map([[done.id, ["trig-point/cairn#19"]]]));
  const item = store.item(registered.itemId)!;
  const reduced = () => deriveTrackedWork({ item, evidence: loadItemEvidence(store, item), evaluatedAt: Date.parse("2026-12-06T10:00:00.000Z"), policy: policy.derive });
  const page = () => {
    const reply = read();
    assert.equal(reply.type, "tracked-work.page.snapshot");
    const decoded = decodeTrackedWorkPage(reply.page);
    assert.ok(decoded.ok && decoded.value.selection.kind === "project");
    return decoded.value.selection.detail;
  };
  const request = JSON.stringify({ directors: { scope: "all" }, project: registered.itemId });
  const summary = () => summaryOf(call("tracked-work.summary.get", request));
  const completed = () => { const { selection } = summary(); return selection.kind === "project" ? selection.detail.completed : null; };
  const baseline = { delivery: page().pullRequests, result: reduced(), completed: completed() };
  assert.equal(baseline.completed?.count, 1);
  const open = { connectionId: "linear", externalId: active.id };
  writeStartedPrs(store, open, "trig-point/cairn", ["pending", "failed", "none", "no-access"]);
  const detail = page();
  assert.deepEqual({ delivery: detail.pullRequests, result: reduced(), completed: completed() }, baseline);
  assert.deepEqual(detail.members?.map(({ stage }) => stage), ["not-done", "merged"]);
  assert.deepEqual(detail.members?.[0]?.pullRequests?.map(({ checks, draft }) => [checks, draft]), [["failed", false], ["pending", false], ["none", true]]);
  assert.equal(detail.members?.[1]?.pullRequests, undefined);
  assert.deepEqual(detail.noAccess, ["trig-point"]);
  assert.equal(detail.failedReads, undefined);
  const githubState = () => summary().sources.github.state;
  assert.equal(githubState(), "connected", "an owner without access is named once and is no failed read");
  writeStartedPrs(store, open, "trig-point/cairn", ["pending", "failed", "none", "timeout"]);
  assert.equal(githubState(), "partial");
  seed(store, [{ ...active, started: false }, done], new Map([[done.id, ["trig-point/cairn#19"]]]));
  assert.equal(page().members?.[0]?.pullRequests, undefined);
  seed(store, [active, done], new Map([[done.id, ["trig-point/cairn#19"]]]));
  writeStartedPrs(store, open, "trig-point/cairn", ["pending", "failed"], true);
  assert.deepEqual(page().members?.[0]?.pullRequests?.map(({ checks }) => checks), ["unknown", "unknown"]);
  writeStartedPrs(store, open, "trig-point/cairn", []);
  assert.equal(page().members?.[0]?.pullRequests, undefined);
});

void test("both summary byte limits trim started PR rows before dropping a project", (context) => {
  for (const frameLimit of [false, true]) {
    const { store, register, call, read } = harness(context, SEEDED);
    const registered = register(registration());
    assert.equal(registered.type, "tracked-work.registered");
    const members = Array.from({ length: frameLimit ? 160 : 450 }, (_, index) =>
      ({ id: `CAI-${index + 1}`, title: frameLimit ? '"'.repeat(550) : "A".repeat(400), open: true, started: true, minute: 1 }));
    seed(store, members);
    const request = JSON.stringify({ directors: { scope: "all" }, project: registered.itemId });
    const getSummary = () => call("tracked-work.summary.get", request, operator, MAX_REQUEST_ID);
    const baseline = summaryOf(getSummary());
    assert.equal(baseline.selection.kind, "project");
    for (const { id } of members) writeStartedPrs(store, { connectionId: "linear", externalId: id }, frameLimit ? "trig-point/cairn" : `trig-point/${"r".repeat(100)}`, ["pending", "failed", "none"]);
    const full = read();
    assert.equal(full.type, "tracked-work.page.snapshot");
    const decoded = decodeTrackedWorkPage(full.page);
    assert.ok(decoded.ok && decoded.value.selection.kind === "project");
    const candidate = JSON.stringify({ ...baseline, selection: { kind: "project", detail: { ...baseline.selection.detail, members: decoded.value.selection.detail.members } } });
    assert.equal(bytes(candidate) > TRACKED_WORK_SUMMARY_MAX_BYTES, !frameLimit, `untrimmed payload: ${bytes(candidate)}`);
    if (frameLimit) assert.ok(bytes(JSON.stringify({ ...getSummary(), summary: candidate })) > TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES);
    const reply = getSummary();
    const summary = summaryOf(reply);
    assert.equal(summary.selection.kind, "project");
    assert.equal(summary.selection.detail.members?.length, members.length);
    assert.ok(innerOf(reply) <= TRACKED_WORK_SUMMARY_MAX_BYTES && bytes(JSON.stringify(reply)) <= TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES);
    context.diagnostic(`${frameLimit ? "frame" : "payload"} control: ${bytes(candidate)} untrimmed payload bytes, ${innerOf(reply)} payload and ${bytes(JSON.stringify(reply))} frame bytes after trimming`);
    const kept = summary.selection.detail.members?.flatMap(({ pullRequests }) => pullRequests ? [pullRequests] : []) ?? [];
    assert.ok(kept.length > 0 && kept.some((rows) => rows.length < 3));
    assert.ok(kept.every((rows) => rows[0]?.checks === "failed"));
  }
});

function sliceOf(reply: Reply): TrackedWorkSlice["result"] {
  assert.equal(reply.type, "tracked-work.slice.snapshot", JSON.stringify(reply).slice(0, 300));
  const decoded = reply.type === "tracked-work.slice.snapshot" ? decodeTrackedWorkSlice(reply.slice) : assert.fail();
  return decoded.ok ? decoded.value.result : assert.fail(decoded.detail);
}
const innerOf = (reply: Reply) => bytes(reply.type === "tracked-work.slice.snapshot" ? reply.slice : reply.type === "tracked-work.summary.snapshot" ? reply.summary : "");

/** Reads every slice of one list from the first, checking each against the caps, and returns the rows and sizes. */
function pageThrough(call: ReturnType<typeof harness>["call"], request: Omit<TrackedWorkSliceRequest, "cursor">) {
  const rows: string[] = [];
  const sizes: { inner: number; frame: number; rows: number; ms: number }[] = [];
  for (let cursor: string | undefined, guard = 0; guard < 100; guard += 1) {
    const started = performance.now();
    const reply = call("tracked-work.slice.get", JSON.stringify({ ...request, ...(cursor === undefined ? {} : { cursor }) }), operator, MAX_REQUEST_ID);
    const ms = performance.now() - started;
    const result = sliceOf(reply);
    assert.ok(result.kind === request.list, result.kind);
    sizes.push({ inner: innerOf(reply), frame: bytes(JSON.stringify(reply)), rows: result.rows.length, ms });
    rows.push(...result.rows.map((row) => ("prRef" in row ? `${row.identifier} ${row.prRef.externalId}` : row.identifier)));
    if (result.nextCursor === null) return { rows, sizes };
    cursor = result.nextCursor;
  }
  return assert.fail("paging did not end");
}
const spread = (values: readonly number[]) => `${Math.min(...values)} to ${Math.max(...values)}`;

void test("CAI-5584: the real-size Web V1 project keeps its full v1 page under the old cap, and its summary and every slice stay under their caps and page each row once, in order", (context) => {
  const { register, call, read, store } = harness(context, { ...SEEDED, mergeReader: true });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const members: readonly SeedMember[] = realSizeWebV1;
  const completed = realSizeWebV1.filter((member) => !member.open);
  const links = new Map(completed.map((member) => [member.id, member.pullRequests]));
  const merges = new Map<string, "open" | "absent">([["trig-point/cairn#7", "absent"], ["trig-point/cairn#8", "open"]]);
  seed(store, members, links, merges, { titleOf: realSizePullRequestTitle });
  const expectedAssociations = completed.flatMap((member) => links.get(member.id)!.map((pr) => `${member.id} ${pr}`));
  assert.equal(expectedAssociations.length, 1196);

  const v1 = read();
  const legacy = v1.type === "tracked-work.page.snapshot" ? decodeTrackedWorkPage(v1.page) : assert.fail(code(v1));
  assert.ok(legacy.ok && legacy.value.selection.kind === "project", "an older page still gets the whole project, not Too large to show");
  assert.deepEqual([legacy.value.selection.detail.members?.length, legacy.value.selection.detail.pullRequests.length], [1190, 1196]);
  let started = performance.now();
  const summaryReply = call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId }), operator, MAX_REQUEST_ID);
  const summaryMs = performance.now() - started;
  const summary = summaryOf(summaryReply);
  const detail = summary.selection.kind === "project" ? summary.selection.detail : assert.fail(summary.selection.kind);
  assert.ok(innerOf(summaryReply) <= TRACKED_WORK_SUMMARY_MAX_BYTES && bytes(JSON.stringify(summaryReply)) <= TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES);
  assert.deepEqual(detail.members?.map((member) => member.identifier), members.filter((member) => member.open).map((member) => member.id));
  assert.deepEqual(detail.completed && { ...detail.completed, list: detail.completed.list.rows },
    { count: 1162, list: 1162, latest: { issueRef: { connectionId: "linear", externalId: "CAI-2188" }, identifier: "CAI-2188", completedAt: at(594) } });
  assert.deepEqual(detail.pullRequests && [detail.pullRequests.distinct, detail.pullRequests.list.rows], [1179, 1196]);
  assert.deepEqual(detail.notes, [
    { code: "linked-pr-missing", subject: { connectionId: "github", externalId: "trig-point/cairn#7" } },
  ]);
  assert.equal(detail.keelNotes.notInKeel, 0);

  const request = { directors: { scope: "all" }, project: registered.itemId } as const;
  started = performance.now();
  const completedPages = pageThrough(call, { ...request, list: "completed", revision: detail.completed!.list.revision });
  const completedMs = performance.now() - started;
  assert.deepEqual(completedPages.rows, completed.map((member) => member.id));
  started = performance.now();
  const prPages = pageThrough(call, { ...request, list: "pull-requests", revision: detail.pullRequests!.list.revision });
  const prMs = performance.now() - started;
  assert.deepEqual(prPages.rows, expectedAssociations);
  for (const size of [...completedPages.sizes, ...prPages.sizes]) {
    assert.ok(size.rows <= 50 && size.inner <= TRACKED_WORK_SLICE_MAX_BYTES && size.frame <= TRACKED_WORK_SLICE_FRAME_MAX_BYTES, JSON.stringify(size));
  }
  context.diagnostic(`v1 page: ${bytes(v1.type === "tracked-work.page.snapshot" ? v1.page : "")} inner bytes, ${bytes(JSON.stringify(v1))} frame bytes`);
  context.diagnostic(`summary: ${innerOf(summaryReply)} inner bytes, ${bytes(JSON.stringify(summaryReply))} frame bytes, ${summaryMs.toFixed(0)} ms`);
  for (const [name, pages, ms] of [["completed", completedPages, completedMs], ["pull requests", prPages, prMs]] as const) {
    context.diagnostic(`${name}: ${pages.sizes.length} slices of ${spread(pages.sizes.map((size) => size.rows))} rows, ${spread(pages.sizes.map((size) => size.inner))} inner bytes, `
      + `${spread(pages.sizes.map((size) => size.frame))} frame bytes, ${spread(pages.sizes.map((size) => Math.round(size.ms)))} ms each, ${ms.toFixed(0)} ms in all`);
  }
});

void test("CAI-5521: a cursor survives an unchanged refresh, and a reopened ticket, another list or another view is answered stale or missing", (t) => {
  const { register, call, store } = harness(t, SEEDED);
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const members: SeedMember[] = Array.from({ length: 120 }, (_, index) => ({ id: `CAI-${index}`, open: false, minute: index, title: `Ticket ${index}` }));
  const links = new Map(members.map((member) => [member.id, [`trig-point/cairn#${member.id}`]]));
  seed(store, members, links);
  const summary = summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId })));
  const detail = summary.selection.kind === "project" ? summary.selection.detail : assert.fail();
  const base = { directors: { scope: "all" }, project: registered.itemId, list: "completed", revision: detail.completed!.list.revision } as const;
  const slice = (request: object) => sliceOf(call("tracked-work.slice.get", JSON.stringify({ ...base, ...request })));
  const first = slice({});
  assert.ok(first.kind === "completed" && first.nextCursor !== null);
  const cursor = first.nextCursor;
  seed(store, members, links);
  const after = slice({ cursor });
  assert.deepEqual(after.kind === "completed" && after.rows[0]?.identifier, "CAI-50", "an unchanged refresh keeps the cursor");
  const prRevision = detail.pullRequests!.list.revision;
  const cases: readonly [string, object, string][] = [
    ["another list's cursor", { list: "pull-requests", revision: prRevision, cursor }, "stale"],
    ["a cursor for another scope", { directors: { scope: "unassigned" }, cursor }, "stale"],
    ["a cursor that is not ours", { cursor: "t1_bm90LWEtY3Vyc29y" }, "stale"],
    ["a named director", { directors: { scope: "director", director: { name: "Ada", node: "m5" } } }, "missing"],
    ["an unknown project", { project: "no-such-item" }, "missing"],
  ];
  for (const [name, request, kind] of cases) assert.equal(slice(request).kind, kind, name);
  seed(store, members.map((member, index) => (index === 10 ? { ...member, open: true } : member)), links);
  assert.deepEqual([slice({ cursor }).kind, slice({}).kind, slice({ list: "pull-requests", revision: prRevision }).kind], ["stale", "stale", "stale"], "a reopened ticket");
  const revisions = () => {
    const read = summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId })));
    const lists = read.selection.kind === "project" ? read.selection.detail : assert.fail();
    return { completed: lists.completed!.list.revision, "pull-requests": lists.pullRequests!.list.revision };
  };
  const cursorOf = (list: "completed" | "pull-requests", revision: string) => {
    const opened = slice({ list, revision });
    return opened.kind === list && opened.nextCursor !== null ? opened.nextCursor : assert.fail(opened.kind);
  };
  seed(store, members, links);
  const settled = revisions();
  const pullRequestCursor = cursorOf("pull-requests", settled["pull-requests"]);
  seed(store, members, links);
  assert.deepEqual(revisions(), settled, "an unchanged refresh keeps both revisions");
  assert.equal(slice({ list: "pull-requests", revision: settled["pull-requests"], cursor: pullRequestCursor }).kind, "pull-requests", "and the PR cursor still pages");
  const edits: readonly [string, SeedMember[], "completed" | "pull-requests"][] = [
    ["a title edit on a completed row", members.map((member, index) => (index === 60 ? { ...member, title: "Renamed" } : member)), "completed"],
    ["a PR recompletion", members.map((member, index) => (index === 60 ? { ...member, minute: 1500 } : member)), "pull-requests"],
  ];
  for (const [name, edited, list] of edits) {
    seed(store, members, links);
    const before = revisions()[list];
    const held = cursorOf(list, before);
    seed(store, edited, links);
    assert.notEqual(revisions()[list], before, `${name} moves the revision`);
    assert.equal(slice({ list, revision: before, cursor: held }).kind, "stale", `${name} makes the old cursor stale`);
  }
});

void test("a slice does not reread started ticket pull requests", (context) => {
  const { register, call, store } = harness(context, SEEDED);
  const registered = register(registration());
  assert.equal(registered.type, "tracked-work.registered");
  seed(store, [{ id: "TEST-1", title: "Started", open: true, started: true, minute: 1 }, { id: "TEST-2", title: "Done", open: false, minute: 1 }], new Map([["TEST-2", ["example/repo#7"]]]));
  writeStartedPrs(store, { connectionId: "linear", externalId: "TEST-1" }, "example/repo", ["pending"]);
  const request = { directors: { scope: "all" }, project: registered.itemId } as const;
  const summary = summaryOf(call("tracked-work.summary.get", JSON.stringify(request)));
  assert.equal(summary.selection.kind, "project");
  const reads: string[] = [];
  const read = store.readObservation.bind(store);
  store.readObservation = (subject, scope) => { if (scope.role === "open-links") reads.push(subject.externalId); return read(subject, scope); };
  for (const [list, revision] of [["completed", summary.selection.detail.completed!.list.revision], ["pull-requests", summary.selection.detail.pullRequests!.list.revision]] as const) {
    const result = sliceOf(call("tracked-work.slice.get", JSON.stringify({ ...request, list, revision })));
    assert.equal(result.kind, list);
  }
  assert.deepEqual(reads, []);
});

void test("CAI-5521: quote-heavy rows shrink a slice to fit its frame, and a row too large alone is refused without a cursor that asks for it again", (t) => {
  const { register, call, store } = harness(t, SEEDED);
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const blockers: SeedMember[] = Array.from({ length: 60 }, (_, index) => ({ id: `OPEN-${index}`, open: true, minute: 0, title: `界${"界".repeat(999)}` }));
  const quoted: SeedMember[] = Array.from({ length: 60 }, (_, index) => ({ id: `CAI-${index}`, open: false, minute: index, title: `q${'"'.repeat(999)}` }));
  seed(store, [...blockers, ...quoted, { id: "CAI-HUGE", open: false, minute: 99, title: "Huge", blockedBy: blockers.map((blocker) => blocker.id) }]);
  const summary = summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId })));
  const revision = summary.selection.kind === "project" ? summary.selection.detail.completed!.list.revision : assert.fail();
  const replies: Reply[] = [];
  for (let cursor: string | undefined; replies.length < 5;) {
    const reply = call("tracked-work.slice.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId, list: "completed", revision, ...(cursor ? { cursor } : {}) }), operator, MAX_REQUEST_ID);
    replies.push(reply);
    if (reply.type !== "tracked-work.slice.snapshot") break;
    const result = sliceOf(reply);
    cursor = result.kind === "completed" && result.nextCursor !== null ? result.nextCursor : assert.fail("the oversized row was skipped or sent");
  }
  const counts = replies.map((reply) => (reply.type === "tracked-work.slice.snapshot" ? sliceOf(reply).kind === "completed" && (sliceOf(reply) as { rows: unknown[] }).rows.length : code(reply)));
  assert.deepEqual(counts, [counts[0], 60 - Number(counts[0]), "reply-over-cap"]);
  assert.ok(Number(counts[0]) < 50, `the first slice took ${String(counts[0])} rows`);
  assert.ok(bytes(JSON.stringify(replies[0])) <= TRACKED_WORK_SLICE_FRAME_MAX_BYTES);
});

const stalenessAfter = (t: test.TestContext, tier: string, minute: number) => {
  const { register, read, store } = harness(t, SEEDED);
  assert.ok(register(registration({ tier })).type === "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "Done", open: false, minute }]);
  return railOf(read())[0]!.staleness;
};

void test("CAI-5635: a project whose newest progress is older than its tier's window reads stale with that anchor date", (t) => {
  assert.deepEqual(stalenessAfter(t, "now", 0), { status: "stale", anchor: "progress", anchorAt: at(0) });
});

void test("CAI-5635: newer progress, or a longer tier window, reads fresh", (t) => {
  assert.equal(stalenessAfter(t, "now", 7000).status, "fresh");
  assert.equal(stalenessAfter(t, "next", 0).status, "fresh");
  assert.equal(stalenessAfter(t, "later", 0).status, "fresh");
});

void test("CAI-5522: removing a project clears its item and reads, a refresh in flight writes nothing after, and tracking it again starts fresh", (t) => {
  const { register, remove, read, store, cancelled } = harness(t, SEEDED);
  const first = register(registration());
  assert.ok(first.type === "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "One", open: false, minute: 1 }], new Map([["CAI-1", ["trig-point/cairn#1"]]]));
  const projectRef = { connectionId: "linear", externalId: "project-1" };
  const inFlight = store.beginRefresh(projectRef, { role: "membership" }, at(0), first.itemId);
  assert.ok(inFlight.kind === "begun");

  assert.equal(code(remove(first.itemId, automation)), "unauthorized", "only an operator removes");
  assert.deepEqual(remove(first.itemId), { type: "tracked-work.removed", requestId: "r1", removed: true, itemIds: [first.itemId] });
  assert.equal(store.commitRefresh(inFlight.ticket, { outcome: "failed", failure: "late", readAt: at(3) }).kind, "removed");
  assert.deepEqual(railOf(read()), []);
  assert.equal(store.readObservation(projectRef, { role: "membership" }).outcome, "unread");
  assert.equal(store.listObservations("project", projectRef).length + store.listObservations("membership", projectRef).length, 0);
  assert.deepEqual(cancelled, [first.itemId], "the read in flight is cancelled once the store removed it");
  assert.equal(remove(first.itemId).type === "tracked-work.removed" && remove(first.itemId).removed, false, "removing it again finds nothing");

  const again = register(registration());
  assert.ok(again.type === "tracked-work.registered" && again.created && again.itemId !== first.itemId);
  assert.deepEqual(railOf(read()).map(({ itemId, status }) => [itemId, status.word]), [[again.itemId, "not-read-yet"]]);
});

const pullRequestsOf = (reply: Reply) => {
  assert.equal(reply.type, "tracked-work.page.snapshot");
  const decoded = decodeTrackedWorkPage(reply.page);
  if (!decoded.ok || decoded.value.selection.kind !== "project") return assert.fail("no project selected");
  return decoded.value.selection.detail.pullRequests.map((row) => [row.prRef.externalId, row.merge?.state ?? null]);
};
const projectPage = (call: ReturnType<typeof harness>["call"], itemId: string) => call("tracked-work.page.get", JSON.stringify({ directors: { scope: "all" }, project: itemId }));

void test("the page and a slice read the stored review rounds and the status reads beside them", (t) => {
  const { register, call, store } = harness(t, { ...SEEDED, mergeReader: true });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const prs = ["trig-point/cairn#1", "trig-point/cairn#2"];
  seed(store, [{ id: "CAI-1", title: "One", open: false, minute: 1 }], new Map([["CAI-1", prs]]), new Map(prs.map((pr) => [pr, "open"] as const)));
  const commit = (subject: ExternalRef, scope: RefreshScope, snapshot: object) => {
    const begun = store.beginRefresh(subject, scope, at(0));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", snapshot, readAt: at(2000), sourceChangedAt: null } as never).kind, "accepted");
  };
  commit(REVIEWS_SUBJECT, { role: "reviews" }, { pullRequests: [1, 2].map((number) => ({ repository: "trig-point/cairn", number, round: { number: 3, result: "HOLD", commit: "a".repeat(40), at: at(0), worst: "none", touches: [] } })), tickets: [] });
  commit({ connectionId: "github", externalId: prs[1]! }, { role: "pr-status" }, { repositoryRef: { connectionId: "github", externalId: "trig-point/cairn" }, state: "merged", draft: false, checks: "none", headOid: "a".repeat(40) });
  const expected = [[prs[0], "Round 3: HOLD, current commit unknown"], [prs[1], undefined]];
  const { detail } = selectedDetail(projectPage(call, registered.itemId));
  assert.deepEqual(detail.pullRequests.map(({ name, reviewRound }) => [name, reviewRound]), expected);
  const summary = summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId })));
  assert.ok(summary.selection.kind === "project");
  const sliced = sliceOf(call("tracked-work.slice.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId, list: "pull-requests", revision: summary.selection.detail.pullRequests!.list.revision })));
  assert.deepEqual(sliced.kind === "pull-requests" ? sliced.rows.map(({ name, reviewRound }) => [name, reviewRound]) : sliced.kind, expected);
});

void test("CAI-5522: removing the project an issue moved out of leaves its merged PR on the destination project's page", (t) => {
  const { register, remove, call, store } = harness(t, SEEDED);
  const source = register(registration());
  const destination = register(registration({ projectRef: { connectionId: "linear", externalId: "project-2" } }));
  assert.ok(source.type === "tracked-work.registered" && destination.type === "tracked-work.registered");
  const moved: SeedMember = { id: "CAI-1", title: "One", open: false, minute: 1 };
  const links = new Map([["CAI-1", ["trig-point/cairn#1"]]]);
  seed(store, [moved], links, new Map(), { projectId: "project-1" });
  seed(store, [moved], links, new Map(), { projectId: "project-2" });
  assert.deepEqual(pullRequestsOf(projectPage(call, destination.itemId)), [["trig-point/cairn#1", "merged"]]);
  assert.equal(remove(source.itemId).type, "tracked-work.removed");
  assert.deepEqual(pullRequestsOf(projectPage(call, destination.itemId)), [["trig-point/cairn#1", "merged"]]);
});

void test("CAI-5522: a disappeared project leaves no project or membership read, and tracking it again shows nothing of the old reads", (t) => {
  const { register, remove, read, call, store } = harness(t, { ...SEEDED, mergeReader: true });
  const first = register(registration());
  assert.ok(first.type === "tracked-work.registered");
  const projectRef = { connectionId: "linear", externalId: "project-1" };
  seed(store, [{ id: "CAI-1", title: "One", open: false, minute: 900 }], new Map([["CAI-1", ["trig-point/cairn#1"]]]));
  for (const role of ["project", "membership"] as const) {
    const gone = store.beginRefresh(projectRef, { role }, at(1000));
    assert.ok(gone.kind === "begun");
    store.commitRefresh(gone.ticket, { outcome: "absent", readAt: at(1000), sourceChangedAt: null });
  }
  assert.equal(remove(first.itemId).type, "tracked-work.removed");
  assert.deepEqual(["project", "membership"].map((role) => store.listObservations(role as "project", projectRef).length), [0, 0]);
  assert.deepEqual(railOf(read()), []);

  const again = register(registration());
  assert.ok(again.type === "tracked-work.registered" && again.created);
  const fresh = railOf(read());
  assert.deepEqual(fresh.map(({ status, staleness }) => [status.word, staleness.anchor]), [["not-read-yet", "registration"]]);
  assert.deepEqual(pullRequestsOf(projectPage(call, again.itemId)), []);

  // The first read of the tracked-again project finds the issue completed at an earlier time than the old rows record.
  seed(store, [{ id: "CAI-1", title: "One", open: false, minute: 5 }], new Map(), new Map(), { membershipOnly: true });
  const reread = projectPage(call, again.itemId);
  assert.deepEqual(pullRequestsOf(reread), [], "no PR from the old links read");
  const decoded = decodeTrackedWorkPage((reread as { page: string }).page);
  assert.ok(decoded.ok);
  assert.equal(decoded.value.notSetUp.includes("merge"), true, "Merge stays not set up until a merge read under the new scope");
  assert.equal(decoded.value.rail[0]?.staleness.anchorAt, at(5), "progress time comes from the new read alone");
  const member = store.listObservations("membership", projectRef)[0]?.confirmed?.snapshot?.members[0];
  assert.ok(member?.presence === "present" && member.completion !== null);
  assert.equal(store.readObservation(member.issueRef, { role: "links", completion: member.completion }).outcome, "unread", "links are read again under the new scope");
});

const selectedDetail = (reply: Reply) => {
  assert.equal(reply.type, "tracked-work.page.snapshot");
  const decoded = decodeTrackedWorkPage(reply.page);
  if (!decoded.ok || decoded.value.selection.kind !== "project") return assert.fail("no project selected");
  return { page: decoded.value, detail: decoded.value.selection.detail };
};

void test("CAI-5426: the real 304-task Web V1 keel on a 147-member project fits the summary cap, also with waits on a third of its tasks, and a row over 1,000 characters keeps its full text", (t) => {
  const source = { repository: "trig-point/cairn", changeId: "cross-machine-control-plane" };
  let reading: () => FreeLanes = () => ({ kind: "unknown" });
  let reads = 0;
  const { register, call, store, diagnostics } = harness(t, { ...SEEDED, freeLanes: () => { reads += 1; return reading(); } });
  const registered = register(registration({ keelSource: source }));
  assert.ok(registered.type === "tracked-work.registered");
  const members: SeedMember[] = Array.from({ length: 147 }, (_, index) => ({ id: `CAI-${1000 + index}`, open: true, minute: index, title: `Ship ${index} ${"x".repeat(120)}` }));
  seed(store, members, new Map(), new Map(), { membershipOnly: true });
  const file = readFileSync(new URL(`../../../openspec/changes/${source.changeId}/tasks.md`, import.meta.url), "utf8");
  const parsed = readKeel(file, null);
  assert.ok(parsed.status === "read");
  const longest = Math.max(...parsed.tasks.map((task) => task.text.length));
  assert.ok(parsed.tasks.length === 304 && longest > 1000, `${parsed.tasks.length} tasks, longest row ${longest}`);
  const begun = store.beginRefresh({ connectionId: "linear", externalId: "project-1" }, { role: "keel", ...source }, at(0));
  assert.ok(begun.kind === "begun");
  const snapshot = { sections: parsed.sections, tasks: parsed.tasks.map(({ task, section, title, text, checked, ticket, noPr, dependsOn, complexity }) => ({ task, section, title, text, checked, ticket, noPr, dependsOn, complexity })) };
  assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", readAt: at(2000), sourceChangedAt: null, snapshot }).kind, "accepted");

  const reply = call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId }), operator, MAX_REQUEST_ID);
  const summary = summaryOf(reply);
  const detail = summary.selection.kind === "project" ? summary.selection.detail : assert.fail(summary.selection.kind);
  assert.ok(innerOf(reply) <= TRACKED_WORK_SUMMARY_MAX_BYTES, `${innerOf(reply)} bytes, cap ${TRACKED_WORK_SUMMARY_MAX_BYTES}`);
  assert.equal(detail.keel?.tasks.length, 304);
  assert.deepEqual(detail.keel?.tasks.map((task) => task.line), parsed.tasks.map((task) => task.text));
  assert.deepEqual([summary.freeLanes, detail.keel?.tasks.filter((task) => task.part !== undefined)], [{ kind: "unknown" }, []]);

  // CAI-5779: one free-lanes reading per reply; the page and the summary carry the same parts, and multi-letter parts still fit both caps.
  const partsOf = (tasks: readonly { task: string; part?: string }[] | undefined) => (tasks ?? []).flatMap(({ task, part }) => (part === undefined ? [] : [`${task}:${part}`]));
  const reopened = store.beginRefresh({ connectionId: "linear", externalId: "project-1" }, { role: "keel", ...source }, at(3000));
  assert.ok(reopened.kind === "begun");
  const unchecked = { ...snapshot, tasks: snapshot.tasks.map((task, index) => ({ ...task, checked: false,
    ...(index % 3 === 0 ? { waitsFor: `three nights in a row with a green install check on both test machines (${index})` } : {}) })) };
  assert.equal(store.commitRefresh(reopened.ticket, { outcome: "read", readAt: at(4000), sourceChangedAt: null, snapshot: unchecked }).kind, "accepted");
  reading = () => ({ kind: "known", count: 1 });
  reads = 0;
  const splitReply = call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId }), operator, MAX_REQUEST_ID);
  const split = summaryOf(splitReply);
  assert.ok(split.selection.kind === "project");
  const splitParts = partsOf(split.selection.detail.keel?.tasks);
  assert.ok(innerOf(splitReply) <= TRACKED_WORK_SUMMARY_MAX_BYTES && bytes(JSON.stringify(splitReply)) <= TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES, `${innerOf(splitReply)} inner bytes`);
  assert.ok(splitParts.some((entry) => /:[A-Z]{2,}$/u.test(entry)), "count 1 gives multi-letter parts");
  const full = selectedDetail(projectPage(call, registered.itemId)).detail.keel?.tasks;
  assert.deepEqual(partsOf(full), splitParts, "the page and the summary agree");
  assert.deepEqual([split.selection.detail.keel?.tasks, full].map((tasks) => tasks?.filter(({ waitsFor }) => waitsFor !== undefined).length), [102, 102]);
  assert.equal(reads, 2, "one reading per reply");
  reading = () => { throw new Error("ledger closed"); };
  const failed = selectedDetail(projectPage(call, registered.itemId));
  assert.deepEqual([failed.page.freeLanes, partsOf(failed.detail.keel?.tasks), diagnostics.length], [{ kind: "unknown" }, [], 1]);
});

void test("CAI-5691: a read lost to a busy store is not counted over a stored failure or under a replaced scope, and the detail keeps the stored rows", (context) => {
  const { store, path, register, call } = harness(context, { busyTimeoutMs: 0, mergeReader: true });
  const registered = register(registration({ keelSource: source }));
  assert.ok(registered.type === "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "Read the board", open: false, minute: 10 }], new Map([["CAI-1", ["trig-point/cairn#7"]]]), new Map([["trig-point/cairn#7", "open"]]));
  const projectRef = { connectionId: "linear", externalId: "project-1" };
  const prRef = { connectionId: "github", externalId: "trig-point/cairn#7" };
  const [merge] = store.listObservations("merge", prRef);
  const fail = (subject: ExternalRef, scope: RefreshScope, failure: string) => {
    const begun = store.beginRefresh(subject, scope, at(2000));
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "failed", failure, readAt: at(2001) }).kind, "accepted");
  };
  fail(prRef, merge!.scope, "no-access");
  fail(projectRef, { role: "keel", ...source }, KEEL_NOT_FOUND);
  const page = () => call("tracked-work.page.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId }));
  const before = page();
  assert.deepEqual([selectedDetail(before).detail.noAccess, selectedDetail(before).page.sources.github.failedOrUnread], [["trig-point"], 0]);
  const holder = new DatabaseSync(path);
  holder.exec("BEGIN IMMEDIATE");
  const earlierCompletion = { sourceChangedAt: at(5), sequence: 1, startedAt: at(0) };
  for (const [subject, scope] of [[prRef, merge!.scope], [projectRef, { role: "keel", ...source }], [{ connectionId: "linear", externalId: "CAI-1" }, { role: "links", completion: earlierCompletion }]] as const) {
    assert.equal(store.beginRefresh(subject, scope, at(2002)).kind, "busy");
  }
  holder.exec("ROLLBACK");
  holder.close();
  assert.equal(store.lostAttempts().size, 3);
  assert.deepEqual(page(), before);
});

const lanesOf = (reply: Reply) => {
  const { page, detail } = selectedDetail(reply);
  const [entry] = page.rail;
  return { orchestrator: entry?.orchestrator?.agentId ?? null, inUse: entry?.lanes.inUse, assigned: detail.assignments.map(({ issueRef, lane, rowState }) => [issueRef?.externalId, lane.agentId, rowState]), notSetUp: page.notSetUp };
};

void test("CAI-5641: a live ticketed lane shows as owner and its orchestrator and lane on the rail, and the next read after it leaves shows none", (t) => {
  let roster = [agent({ id: "boss", role: "orchestrator" }), agent({ id: "builder", ticket: "CAI-1", parent: "boss" })];
  const { register, call, store } = harness(t, { ...SEEDED, fleet: () => ({ roster, stamping: new Set(["m5"]), notReporting: new Map() }) });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "One", open: true, minute: 1 }]);
  const live = lanesOf(projectPage(call, registered.itemId));
  assert.deepEqual([live.orchestrator, live.inUse, live.assigned], ["boss", 1, [["CAI-1", "builder", "working"]]]);
  assert.deepEqual(live.notSetUp.filter((section) => section === "lanes" || section === "assignments"), []);
  roster = [agent({ id: "boss", role: "orchestrator" })];
  const gone = lanesOf(projectPage(call, registered.itemId));
  assert.deepEqual([gone.orchestrator, gone.inUse, gone.assigned], [null, 0, []]);
});

void test("CAI-5641: while no machine reports or the fleet is unreadable, Lanes and Assignments stay not set up, and a machine with an empty roster sets them up", (t) => {
  let fleet: () => FleetReading = () => ({ roster: [], stamping: new Set<string>(), notReporting: new Map() });
  const { register, call, store, diagnostics } = harness(t, { ...SEEDED, fleet: () => fleet() });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "One", open: true, minute: 1 }]);
  const stayed = (reply: Reply) => ["lanes", "assignments"].filter((section) => lanesOf(reply).notSetUp.includes(section as "lanes"));
  assert.deepEqual(stayed(projectPage(call, registered.itemId)), ["lanes", "assignments"]);
  fleet = () => { throw new Error("feed closed"); };
  assert.deepEqual(stayed(projectPage(call, registered.itemId)), ["lanes", "assignments"]);
  assert.equal(diagnostics.length, 1, "a failed fleet read is reported, and the page still answers");
  fleet = () => ({ roster: [], stamping: new Set(["m5"]), notReporting: new Map() });
  assert.deepEqual(stayed(projectPage(call, registered.itemId)), []);
  assert.equal(selectedDetail(projectPage(call, registered.itemId)).page.notReporting, undefined, "a machine with zero agents gets no line");
});

void test("CAI-5693: with one machine silent, the other machine's lane and owner still show, Lanes and Assignments are set up, and the silent machine has its line", (t) => {
  const roster = [agent({ id: "boss", role: "orchestrator" }), agent({ id: "builder", ticket: "CAI-1", parent: "boss" })];
  const silent = new Map([["a1", { machine: "linux-host", reason: "offline" as const }], ["b2", { machine: "old", reason: "roster-not-sent" as const }]]);
  const { register, call, store } = harness(t, { ...SEEDED, fleet: () => ({ roster, stamping: new Set(["m5"]), notReporting: silent }) });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "One", open: true, minute: 1 }]);
  const reply = projectPage(call, registered.itemId);
  const shown = lanesOf(reply);
  assert.deepEqual([shown.orchestrator, shown.assigned], ["boss", [["CAI-1", "builder", "working"]]]);
  assert.deepEqual(shown.notSetUp.filter((section) => section === "lanes" || section === "assignments"), []);
  assert.deepEqual(selectedDetail(reply).page.notReporting, [{ machine: "linux-host", reason: "offline" }, { machine: "old", reason: "roster-not-sent" }]);
});

void test("the page asks the plan's own connection whether it reads an outside ticket's team", (t) => {
  const { register, read, store } = harness(t, { readsTeam: (connectionId, teamKey) => !(connectionId === "linear" && teamKey === "CAI") });
  register(registration({ keelSource: KEEL_SOURCE }));
  const at = "2026-12-06T09:00:00.000Z";
  const snapshots = [[{ role: "project" }, { name: "Web V1", url: "https://localhost/project" }], [{ role: "membership" }, { members: [] }], [{ role: "keel", ...KEEL_SOURCE }, KEEL_SNAPSHOT]] as const;
  for (const [scope, snapshot] of snapshots) {
    const begun = store.beginRefresh({ connectionId: "linear", externalId: "project-1" }, scope, at);
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", snapshot, readAt: at, sourceChangedAt: null } as never).kind, "accepted");
  }
  assert.equal(selectedDetail(read()).detail.keel?.tasks[0]?.notRead, "no-connection");
});

void test("the page and its summary name the connections whose webhook Linear turned off, sorted, and leave the list out when there are none", (t) => {
  const request = JSON.stringify({ directors: { scope: "all" }, project: null });
  const lists = (linearUpdatesPaused: readonly string[]) => {
    const { call } = harness(t, { linearUpdatesPaused });
    const page = call("tracked-work.page.get", request);
    return [page.type === "tracked-work.page.snapshot" ? (JSON.parse(page.page) as object) : assert.fail(page.type), summaryOf(call("tracked-work.summary.get", request))]
      .map((read) => "linearUpdatesPaused" in read ? read.linearUpdatesPaused : "left out");
  };
  assert.deepEqual([lists(["work", "personal"]), lists([])], [[["personal", "work"], ["personal", "work"]], ["left out", "left out"]]);
});

void test("a completed ticket with a live lane stays in the completed slice without an assignment", (t) => {
  const { register, call, store } = harness(t, { ...SEEDED, fleet: () => ({ roster: [agent({ id: "closer", ticket: "CAI-2" })], stamping: new Set(["m5"]), notReporting: new Map() }) });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const done = (id: string): SeedMember => ({ id, title: id, open: false, minute: 1 });
  seed(store, [done("CAI-2"), done("CAI-3")], new Map([["CAI-2", ["trig-point/cairn#2"]], ["CAI-3", ["trig-point/cairn#3"]]]));
  const summary = summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId })));
  const detail = summary.selection.kind === "project" ? summary.selection.detail : assert.fail();
  assert.deepEqual([detail.members?.map(({ identifier }) => identifier), detail.assignments.map(({ lane }) => lane.agentId)], [[], []]);
  const slice = sliceOf(call("tracked-work.slice.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId, list: "completed", revision: detail.completed!.list.revision })));
  assert.ok(slice.kind === "completed");
  assert.deepEqual(slice.rows.map(({ identifier }) => identifier), ["CAI-2", "CAI-3"]);
});

void test("CAI-5732: an initiative registers once on its workspace's connection and starts its read, a repeat starts none, the page groups its projects, and removing it cancels each project's read", (context) => {
  const { register, remove, read, store, refreshedInitiatives, cancelled } = harness(context, { connections: new Set(["linear", "work"]), workspaces: new Map([["linear", "home"], ["work", "acme"]]) });
  const body = (overrides: Record<string, unknown> = {}) => JSON.stringify({ initiativeRef: { externalId: "a1b2c3d4e5f6" }, tier: "now", workspace: "acme", ...overrides });
  const created = register(body());
  const [initiative] = store.listInitiatives();
  assert.deepEqual([created, initiative?.ref.connectionId, refreshedInitiatives], [{ type: "tracked-work.registered", requestId: "r1", itemId: initiative?.initiativeId, created: true }, "work", [initiative?.initiativeId]]);
  assert.deepEqual([register(body()), refreshedInitiatives.length], [{ ...created, created: false }, 1]);
  const elsewhere = register(body({ workspace: "elsewhere" }));
  assert.equal(elsewhere.type === "error" && elsewhere.fieldPath, "registration.workspace");

  const initiativeId = initiative?.initiativeId ?? assert.fail("not stored");
  const shown = () => {
    const reply = read();
    const decoded = reply.type === "tracked-work.page.snapshot" ? decodeTrackedWorkPage(reply.page) : assert.fail("no page");
    return decoded.ok ? decoded.value : assert.fail("page unreadable");
  };
  assert.deepEqual(shown().initiatives, [{ id: initiativeId, name: null, addedBy: { kind: "operator" } }], "an initiative with no project is listed");
  assert.equal(store.syncInitiative(initiativeId, { name: "Launch 1.0", projects: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"].map((slugId) => ({ slugId, id: slugId, finished: false })) }).kind, "synced");
  const page = read();
  const rail = page.type === "tracked-work.page.snapshot" ? decodeTrackedWorkPage(page.page) : assert.fail("no page");
  assert.deepEqual(rail.ok && rail.value.rail.map((entry) => entry.initiative), [{ id: initiativeId, name: "Launch 1.0" }, { id: initiativeId, name: "Launch 1.0" }]);

  // A bare slug repeats through the route's shortcut; pasting the project keeps it when the initiative goes.
  const kept = register(JSON.stringify({ projectRef: { externalId: "aaaaaaaaaaaa" }, words: "Tare core", tier: "now", doneCheck: { kind: "merged-prs" } }));
  const keptId = kept.type === "tracked-work.registered" && !kept.created ? kept.itemId : assert.fail(JSON.stringify(kept));
  const owned = store.listItems().filter((item) => item.itemId !== keptId).map((item) => item.itemId);
  assert.deepEqual(remove(initiativeId), { type: "tracked-work.removed", requestId: "r1", removed: true, itemIds: owned });
  assert.deepEqual([cancelled, store.listItems().map((item) => item.itemId), shown().initiatives], [owned, [keptId], undefined]);
});

void test("CAI-5714: an open ask reads Needs you on its ticket in every project, over a working lane, only for the operator, and drops once answered", (t) => {
  const roster = [agent({ id: "builder", ticket: "CAI-1" }), agent({ id: "asker", ticket: "CAI-2", state: "question" }), agent({ id: "closer", ticket: "CAI-3" })];
  const ask = (id: string, ticket: string, minute: number): TicketAsk => ({ id, title: `About ${ticket}`, ticket, createdAt: at(minute) });
  let asks: () => readonly TicketAsk[] | undefined = () => [ask("b", "CAI-1", 5), ask("a", "CAI-3", 5), ask("c", "CAI-77", 1), ask("d", "CAI-1", 1)];
  let reads = 0;
  const { register, call, store, diagnostics } = harness(t, { ...SEEDED, fleet: () => ({ roster, stamping: new Set(["m5"]), notReporting: new Map() }), asks: () => { reads += 1; return asks(); } });
  const first = register(registration());
  const second = register(registration({ projectRef: { connectionId: "linear", externalId: "project-2" } }));
  assert.ok(first.type === "tracked-work.registered" && second.type === "tracked-work.registered");
  const member = (id: string, open = true): SeedMember => ({ id, title: id, open, minute: 1 });
  seed(store, [member("CAI-1"), member("CAI-2"), member("CAI-3", false), member("CAI-4")]);
  seed(store, [member("CAI-1")], new Map(), new Map(), { projectId: "project-2" });
  const view = (connection: object, summary: boolean) => {
    const body = JSON.stringify({ directors: { scope: "all" }, project: first.itemId });
    const page = summary ? summaryOf(call("tracked-work.summary.get", body, connection)) : selectedDetail(call("tracked-work.page.get", body, connection)).page;
    const detail = page.selection.kind === "project" ? page.selection.detail : assert.fail("the first project is selected");
    return {
      // Two projects registered in one millisecond sort by random item ID, so read each by its own ID.
      needYou: [first.itemId, second.itemId].map((itemId) => {
        const { status } = page.rail.find((entry) => entry.itemId === itemId) ?? assert.fail(`${itemId} is on the rail`);
        return status.word === "in-progress" || status.word === "not-started" ? `${status.word} ${status.needYou ?? 0}` : status.word;
      }),
      rows: detail.assignments.map(({ issueRef, rowState }) => `${issueRef?.externalId} ${rowState}`),
      asks: detail.asks.map(({ askId, issueRef }) => `${askId} ${issueRef?.externalId}`), asksSetUp: page.notSetUp?.includes("asks") === false,
    };
  };
  // Test contract corrected because: a project with a lane at work has begun, so the second project no longer reads Not started.
  const questionOnly = { needYou: ["in-progress 1", "in-progress 0"], rows: ["CAI-1 working", "CAI-2 needs-you"], asks: [] };
  const cases: readonly [string, () => void, object, object][] = [
    ["oldest ask first, unknown key dropped, a closed ticket counted but not overridden, the same issue counted on both projects", () => undefined, operator,
      { needYou: ["in-progress 3", "in-progress 1"], rows: ["CAI-1 needs-you", "CAI-2 needs-you"], asks: ["d CAI-1", "a CAI-3", "b CAI-1"], asksSetUp: true }],
    ["signed-in automation never reads asks; the question lane still needs you", () => undefined, automation, { ...questionOnly, asksSetUp: false }],
    ["answered or withdrawn: an empty list sets Asks up and restores the lane's state", () => { asks = () => []; }, operator, { ...questionOnly, asksSetUp: true }],
    ["no ask store leaves Asks not set up", () => { asks = () => undefined; }, operator, { ...questionOnly, asksSetUp: false }],
    ["a reader that throws leaves Asks not set up and is logged", () => { asks = () => { throw new Error("database is locked"); }; }, operator, { ...questionOnly, asksSetUp: false }],
  ];
  for (const [name, arrange, connection, expected] of cases) {
    arrange();
    const before = reads;
    assert.deepEqual([view(connection, false), view(connection, true)], [expected, expected], name);
    assert.equal(reads - before, connection === automation ? 0 : 2, `${name}: the ask store is read once per operator read`);
  }
  assert.deepEqual(diagnostics, ["Tracked work ask read failed: database is locked", "Tracked work ask read failed: database is locked"]);
});

void test("a project that waits reads Blocked once the host has run five minutes, a lane that may not see asks can read another status, and a stored open pull request ends it", (t) => {
  const clock = { at: 0, cost: 0, reads: 0 };
  const fleet: FleetReading = { roster: [], stamping: new Set([DEFAULT_NODE]), notReporting: new Map([["a1", { machine: "studio", reason: "offline" }]]) };
  const { register, call, store } = harness(t, { ...SEEDED, clock, fleet: () => fleet, asks: () => [{ id: "a", title: "Which one?", ticket: "CAI-2", createdAt: at(1) }] });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const members: SeedMember[] = [{ id: "CAI-1", title: "One", open: true, minute: 1, blockedBy: ["CAI-50"] }, { id: "CAI-2", title: "Two", open: true, minute: 1 }, { id: "CAI-3", title: "Three", open: false, minute: 1 }];
  seed(store, members, new Map([["CAI-3", ["trig-point/cairn#3"]]]), new Map(), { readAt: "2026-12-06T09:59:30.000Z" });
  const status = (connection: object) => {
    const body = JSON.stringify({ directors: { scope: "all" }, project: registered.itemId });
    const shown = selectedDetail(call("tracked-work.page.get", body, connection)).page.rail[0]?.status;
    assert.deepEqual(summaryOf(call("tracked-work.summary.get", body, connection)).rail[0]?.status, shown);
    return shown;
  };
  const moving = { word: "in-progress", blocked: 1, needYou: 1 };
  clock.at = HOST_START_MS - 1;
  assert.deepEqual(status(operator), moving, "the machine may still be on its way back");
  clock.at = HOST_START_MS;
  assert.deepEqual(status(operator), { word: "blocked", reason: "Waiting on you, and on CAI-50", needYou: 1, notConnected: ["studio"] });
  assert.deepEqual(status(laneConnection()), { word: "idle", reason: "Ready tickets waiting for a lane", blocked: 1, notConnected: ["studio"] }, "for a lane, the asked ticket can move, so the project is idle until a lane works");
  writeStartedPrs(store, { connectionId: "linear", externalId: "CAI-1" }, "trig-point/cairn", ["none"]);
  assert.deepEqual(status(operator), moving);
});

void test("CAI-8032: a started ticket whose pull requests were never read stays In progress at no lane, until the read lands", (t) => {
  const clock = { at: HOST_START_MS, cost: 0, reads: 0 };
  const fleet: FleetReading = { roster: [], stamping: new Set([DEFAULT_NODE]), notReporting: new Map() };
  const { register, call, store } = harness(t, { ...SEEDED, clock, fleet: () => fleet });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  seed(store, [{ id: "CAI-1", title: "In review", open: true, started: true, minute: 1 }], new Map(), new Map(), { readAt: "2026-12-06T09:59:30.000Z" });
  const status = () => summaryOf(call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId }))).rail[0]?.status;
  assert.deepEqual(status(), { word: "in-progress", blocked: 0, needYou: 0 }, "no pull request read was stored, so no quiet project is claimed");
  writeStartedPrs(store, { connectionId: "linear", externalId: "CAI-1" }, "trig-point/cairn", []);
  assert.deepEqual(status(), { word: "idle", reason: "Ready tickets waiting for a lane" }, "the read landed and found no pull request");
});

/** The page, summary and completed-slice reads of one project, with the slice at the summary's revision. */
function projectReads(call: ReturnType<typeof harness>["call"], project: string) {
  const request = { directors: { scope: "all" }, project } as const;
  const summary = summaryOf(call("tracked-work.summary.get", JSON.stringify(request)));
  const detail = summary.selection.kind === "project" ? summary.selection.detail : assert.fail(summary.selection.kind);
  return [["tracked-work.page.get", JSON.stringify(request)], ["tracked-work.summary.get", JSON.stringify(request)],
    ["tracked-work.slice.get", JSON.stringify({ ...request, list: "completed", revision: detail.completed!.list.revision })]] as const;
}

/** A registered project with one open and two completed members, each completed one with a merged PR. */
function trackedProject(t: test.TestContext, clock?: SteppedClock) {
  const tracked = harness(t, { ...SEEDED, ...(clock === undefined ? {} : { clock }) });
  const registered = tracked.register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  seed(tracked.store, [{ id: "CAI-1", open: false, minute: 1, title: "First" }, { id: "CAI-2", open: false, minute: 2, title: "Second" }, { id: "CAI-3", open: true, minute: 3, title: "Open" }],
    new Map([["CAI-1", ["trig-point/cairn#1"]], ["CAI-2", ["trig-point/cairn#2"]]]));
  return { ...tracked, reads: projectReads(tracked.call, registered.itemId), itemId: registered.itemId };
}
const snapshotOf = (type: string) => type.replace(/\.get$/u, ".snapshot");

void test("the page and each board turn query a role only once", async (context) => {
  const database = new DatabaseSync(":memory:");
  const { register, call, store, diagnostics } = harness(context, { ...SEEDED, databaseFactory: () => database });
  const prepare = database.prepare.bind(database);
  const membershipQueries: number[] = [];
  database.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.startsWith("SELECT * FROM observations WHERE role = ?")) return statement;
    for (const method of ["all", "get"] as const) {
      const read = statement[method].bind(statement);
      statement[method] = ((...parameters: Parameters<typeof read>) => {
        if (parameters[0] === "membership") membershipQueries.push(parameters.length);
        return read(...parameters);
      }) as typeof statement[typeof method];
    }
    return statement;
  };
  const projects = ["project-1", "project-2"].map((externalId, index) => {
    const reply = register(registration({ projectRef: { connectionId: "linear", externalId } }));
    assert.ok(reply.type === "tracked-work.registered");
    seed(store, [{ id: `CAI-${index + 1}`, title: "Ready", open: true, minute: 1 }], new Map(), new Map(), { projectId: externalId });
    return reply.itemId;
  });
  membershipQueries.length = 0;
  const page = call("tracked-work.page.get", JSON.stringify({ directors: { scope: "all" }, project: projects[0] }));
  assert.equal(code(page), "tracked-work.page.snapshot");
  assert.deepEqual(membershipQueries, [1], "page");
  assert.equal(store.changeBoardSetting({ projects, limit: projects.length }, { kind: "host-command" }).kind, "saved");
  const board = new BoardPasses({ hasTeam: () => true, store, starts: undefined, sessions: { sessionsOf: () => ({ kind: "read", sessions: [] }) },
    fleet: () => ({ roster: [], stamping: new Set([DEFAULT_NODE]), notReporting: new Map() }), questions: () => [], now: () => Date.parse(at(0)),
    diagnostics: (message) => diagnostics.push(message) });
  membershipQueries.length = 0;
  await board.pass(() => null, new AbortController().signal);
  assert.deepEqual([membershipQueries, diagnostics], [[], []], "board");
});

void test("CAI-7389: the page and a board pass each read a connection's outside tickets once", async (context) => {
  const database = new DatabaseSync(":memory:");
  const host: { waits?: ReadyWaits } = {};
  const { register, call, store, diagnostics } = harness(context, { ...SEEDED, databaseFactory: () => database, readyWaits: { answer: (...asked) => host.waits!.answer(...asked) } });
  host.waits = new ReadyWaits({ hasTeam: () => true, store, now: () => Date.parse(at(0)) });
  const prepare = database.prepare.bind(database);
  let outsideReads = 0;
  database.prepare = (sql) => {
    if (sql.startsWith("SELECT entries FROM outside_tickets")) outsideReads++;
    return prepare(sql);
  };
  const projects = ["project-1", "project-2"].map((externalId, index) => {
    const reply = register(registration({ projectRef: { connectionId: "linear", externalId } }));
    assert.ok(reply.type === "tracked-work.registered");
    seed(store, [{ id: `CAI-${index + 1}`, title: "Ready", open: true, minute: 1 }], new Map(), new Map(), { projectId: externalId });
    return reply.itemId;
  });
  outsideReads = 0;
  assert.equal(code(call("tracked-work.page.get", JSON.stringify({ directors: { scope: "all" }, project: projects[0] }))), "tracked-work.page.snapshot");
  assert.equal(outsideReads, 1, "page");
  assert.equal(store.changeBoardSetting({ projects, limit: projects.length }, { kind: "host-command" }).kind, "saved");
  const board = new BoardPasses({ hasTeam: () => true, store, starts: undefined, sessions: { sessionsOf: () => ({ kind: "read", sessions: [] }) },
    fleet: () => ({ roster: [], stamping: new Set([DEFAULT_NODE]), notReporting: new Map() }), questions: () => [], now: () => Date.parse(at(0)),
    diagnostics: (message) => diagnostics.push(message) });
  outsideReads = 0;
  await board.pass(() => null, new AbortController().signal);
  assert.deepEqual([outsideReads, diagnostics], [1, []], "board");
});

void test("a damaged observation only fails a summary that asks for it", (context) => {
  context.after(() => database.close());
  const { register, call, store, diagnostics, path } = harness(context, { platform: SEEDED.platform });
  // An external write can change a row without advancing its sequence.
  const database = new DatabaseSync(path);
  const track = (externalId: string) => {
    const reply = register(registration({ projectRef: { connectionId: "linear", externalId } }));
    assert.ok(reply.type === "tracked-work.registered");
    return reply.itemId;
  };
  const summary = (project: string) => call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project }));
  const healthy = track("project-1");
  seed(store, [{ id: "CAI-1", title: "Done", open: false, minute: 1 }]);
  seed(store, [{ id: "CAI-2", title: "Done", open: false, minute: 1 }], new Map(), new Map(), { projectId: "project-2" });
  const before = summary(healthy);
  assert.equal(code(before), "tracked-work.summary.snapshot");
  const change = database.prepare("UPDATE observations SET outcome = ? WHERE role = 'membership' AND external_id = 'project-2'");
  assert.equal(change.run("damaged").changes, 1);
  assert.deepEqual(summary(healthy), before);
  const damaged = track("project-2");
  assert.deepEqual(summary(damaged), { type: "error", requestId: "r1", code: "internal", message: "Tracked work read failed" });
  assert.deepEqual(diagnostics, ["Tracked work read failed: Tracked work observation unreadable"]);
  assert.equal(change.run("read").changes, 1);
  const repaired = summaryOf(summary(damaged)).selection;
  assert.equal(repaired.kind === "project" && repaired.detail.itemId, damaged);
});

void test("CAI-5803: a current lane reads the page, summary and slices, and a stale, revoked or uncredentialed lane is refused on each", (t) => {
  const { call, reads } = trackedProject(t);
  const revocation = new AbortController();
  revocation.abort();
  const uncredentialed = { laneNodeId: "member-a", inputOrigin: "automation", revoked: new AbortController().signal };
  for (const [type, body] of reads) {
    assert.equal(code(call(type, body, laneConnection())), snapshotOf(type), type);
    for (const [refusedAs, connection] of [["stale", laneConnection(() => false)], ["revoked", laneConnection(() => true, revocation.signal)], ["uncredentialed", uncredentialed]] as const) {
      assert.deepEqual(call(type, body, connection), { type: "error", requestId: "r1", code: "unauthorized", message: "Tracked work access denied" }, `${type} ${refusedAs}`);
    }
  }
  let current = true;
  const flipped = laneConnection(() => current);
  assert.deepEqual(reads.map(([type, body]) => code(call(type, body, flipped))), reads.map(([type]) => snapshotOf(type)));
  current = false;
  assert.deepEqual(reads.map(([type, body]) => code(call(type, body, flipped))), ["unauthorized", "unauthorized", "unauthorized"]);
});

void test("a may-start question charges a lane only for the host's own work, and is refused when the budget is spent, the host is busy or the credential ended", async () => {
  let at = 0;
  let answer: "busy" | MayStartAnswer = { kind: "ready" };
  let asked = 0;
  let current = true;
  let hold = () => {};
  const access = { store: () => undefined, connections: [{ connectionId: "linear" }], policyFor: () => policy, refreshItem: () => {}, refreshInitiative: () => {}, cancelItem: () => {},
    mayStart: (_key, meter) => { asked += 1; at += 5 * LANE_READ_BUDGET_MS; meter(() => { at += LANE_READ_BUDGET_MS / 2; }); hold(); return Promise.resolve(answer); } } satisfies TrackedWorkAccess;
  const route = createTrackedWorkDispositions(access, { monotonicNow: () => at })["tracked-work.may-start.get"];
  const ask = async (connection: object = laneConnection(() => current)) => {
    const sent: Reply[] = [];
    if (route.kind !== "handler") return assert.fail("no handler");
    await route.handle({ type: "tracked-work.may-start.get", requestId: "r1", version: "1", key: "CAI-1" }, { ...connection, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext, 0);
    return sent.map(code).join();
  };
  const result = "tracked-work.may-start.result";
  // The waiting alone moves the window past its first spend, so the clock is put back after each question.
  const asks = [];
  for (let count = 0; count < 3; count += 1) { asks.push(await ask()); at = LANE_READ_BUDGET_MS * 6; }
  assert.deepEqual([asks, asked], [[result, result, "too-soon"], 2]);
  assert.equal(await ask(operator), result, "an operator is not charged");
  answer = "busy";
  assert.equal(await ask(operator), "too-soon");
  at += 2 * LANE_READ_WINDOW_MS;
  const ticketFacts = { key: "CAI-1", project: "Board", stateType: "unstarted" as const, labels: [{ name: "standard", group: "Complexity" }], labelsIncomplete: false, blockers: [], blockersIncomplete: false };
  const routeResult = async (returned: MayStartAnswer) => {
    const sent: Reply[] = [];
    answer = returned;
    if (route.kind !== "handler") return assert.fail("no handler");
    await route.handle({ type: "tracked-work.may-start.get", requestId: "r1", version: "1", key: "CAI-1" }, { ...operator, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext, 0);
    return sent[0];
  };
  assert.deepEqual(await routeResult({ kind: "waits-for-task", task: "1.1", ticket: "CAI-9", title: "Earlier", ticketFacts }), {
    type: result, requestId: "r1", answer: { kind: "waits-for-task", task: "1.1", ticket: "CAI-9", title: "Earlier" }, ticketFacts,
  });
  answer = { kind: "ready" };
  hold = () => { current = false; };
  assert.deepEqual([await ask(), asked, await ask(), asked], ["unauthorized", 6, "unauthorized", 6]);
});

void test("tracked-work.pull-request.get meters lane reads, enforces repository and credential checks before and after reading, and shapes all wire answers", async () => {
  let at = 0;
  let current = true;
  let allowedRepo: string | undefined = "acme/app";
  let hold = () => {};
  const head = "a".repeat(40);
  const older = "c".repeat(40);
  const stamp = "2026-12-28T00:01:00.000Z";
  type RawReading = Awaited<ReturnType<NonNullable<TrackedWorkAccess["readPullNow"]>>>;
  const baseReading = (overrides: Partial<Extract<RawReading, { kind: "reading" }>> = {}): Extract<RawReading, { kind: "reading" }> => ({
    kind: "reading",
    commit: head,
    branch: "main",
    headReadAt: stamp,
    verifiedAt: stamp,
    required: { kind: "read", value: [{ name: "ci-result", app: null, sources: ["rule"] }], readAt: stamp },
    checks: { kind: "read", value: { answer: "passed", checks: [{ name: "ci-result", app: null, answer: "passed" }] }, readAt: stamp },
    review: { kind: "read", value: { kind: "round", round: { number: 1, result: "SHIP", commit: head, at: stamp, worst: "none", touches: [] } }, readAt: stamp },
    ticket: { kind: "read", value: { kind: "no-stored-link" }, readAt: stamp },
    mayMerge: { answer: "may-merge", ruleVersion: 1, factsAt: stamp, watchingOnly: true,
      note: "Watching only. Review need and size were not checked.", reasons: [], declaredWrong: [], declinedHolds: [] },
    ...overrides,
  });
  let nextReading: RawReading = baseReading();
  let calls = 0;
  const access = {
    store: () => undefined,
    connections: [{ connectionId: "linear" }],
    policyFor: () => policy,
    refreshItem: () => {},
    refreshInitiative: () => {},
    cancelItem: () => {},
    readPullNow: (_repository, _number, meter) => {
      calls += 1;
      at += 5 * LANE_READ_BUDGET_MS;
      meter?.(() => { at += LANE_READ_BUDGET_MS / 2; });
      hold();
      return Promise.resolve(nextReading);
    },
  } satisfies TrackedWorkAccess;
  const fleet = (): FleetReading => {
    const lane = agent({ id: "lane" });
    return {
      roster: allowedRepo === undefined ? [] : [{ ...lane, message: { ...lane.message, githubRepo: allowedRepo } }],
      stamping: new Set([DEFAULT_NODE]),
      notReporting: new Map(),
    };
  };
  const openPullRequests = { lastGoodAt: stamp, failure: null, pulls: [{ number: 7, base: "main", head, changedAt: stamp, bundle: false, mayMerge: baseReading().mayMerge }] };
  let list = openPullRequests;
  const route = createTrackedWorkDispositions(access, { monotonicNow: () => at, fleet, openPullRequests: () => list })["tracked-work.pull-request.get"];
  const ask = async (connection: object = laneConnection(() => current), repository = "acme/app", fresh = true, includeOpenPullRequests = false) => {
    const sent: Reply[] = [];
    if (route.kind !== "handler") return assert.fail("no handler");
    await route.handle({ type: "tracked-work.pull-request.get", requestId: "r1", version: "1", repository, ...(fresh && { number: 7 }), includeOpenPullRequests }, { ...connection, send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext, 0);
    return sent[0];
  };
  // Denial before the read costs zero reads: unauthorized caller and unconnected repository.
  current = false;
  const deniedBefore = await ask();
  assert.equal(deniedBefore?.type, "error");
  assert.equal(deniedBefore.code, "unauthorized");
  assert.equal(calls, 0);
  current = true;
  const unconnected = await ask(operator, "other/repo");
  assert.equal(unconnected?.type, "tracked-work.pull-request.result");
  assert.deepEqual(unconnected.answer, { kind: "not-read", reason: PULL_REQUEST_REPOSITORY_NOT_CONNECTED });
  assert.deepEqual(await ask(operator, "acme/app", false), {
    type: "tracked-work.pull-request.result", requestId: "r1", answer: { kind: "open-pull-requests" }, openPullRequests,
  });
  assert.equal(calls, 0);

  // Table of every wire answer shape (list-not-read, conflict, nothing-required with and without inQueue, from-queue,
  // check with reason and run IDs, none-for-this-commit, round with targetBranch, linked ticket, quota limits).
  const ticketValue = { key: "CAI-1", title: "Ticket", status: { name: "Done", category: "completed" as const }, project: "Cairn", updatedAt: stamp };
  const shapes: readonly (readonly [string, RawReading, (answer: Extract<Reply, { type: "tracked-work.pull-request.result" }>["answer"]) => void])[] = [
    ["list-not-read", baseReading({ checks: { kind: "read", value: { answer: "list-not-read", reason: "rules-missing" }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.checks, { kind: "not-read", reason: "rules-missing" }); }],
    ["conflict", baseReading({ checks: { kind: "read", value: { answer: "conflict" }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.checks, { kind: "read", readAt: stamp, value: { answer: "conflict" } }); }],
    ["nothing-required", baseReading({ checks: { kind: "read", value: { answer: "nothing-required" }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.checks, { kind: "read", readAt: stamp, value: { answer: "nothing-required" } }); }],
    ["nothing-required in queue", baseReading({ checks: { kind: "read", value: { answer: "nothing-required", inQueue: true }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.checks, { kind: "read", readAt: stamp, value: { answer: "nothing-required", inQueue: true } }); }],
    ["nothing-required with unknown mergeability", baseReading({ checks: { kind: "read", value: { answer: "nothing-required", conflictUnknown: true }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.checks, { kind: "read", readAt: stamp, value: { answer: "nothing-required", conflictUnknown: true } }); }],
    ["from-queue in queue with IDs", baseReading({ checks: { kind: "read", value: { answer: "from-queue", inQueue: true, checks: [{ name: "ci-result", app: 15368, answer: "from-queue" }, { name: "lint", app: 15368, answer: "passed", checkRun: 42, workflowRun: 7 }] }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.checks, { kind: "read", readAt: stamp, value: { answer: "from-queue", inQueue: true, checks: [{ name: "ci-result", app: 15368, answer: "from-queue" }, { name: "lint", app: 15368, answer: "passed", checkRun: 42, workflowRun: 7 }] } }); }],
    ["check with reason and checkRun", baseReading({ checks: { kind: "read", value: { answer: "failed", checks: [{ name: "ci-result", app: 15368, answer: "failed", reason: "step failed", checkRun: 99 }] }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.checks, { kind: "read", readAt: stamp, value: { answer: "failed", checks: [{ name: "ci-result", app: 15368, answer: "failed", reason: "step failed", checkRun: 99 }] } }); }],
    ["none-for-this-commit", baseReading({ review: { kind: "read", value: { kind: "none-for-this-commit", olderCommit: older }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.review, { kind: "read", readAt: stamp, value: { kind: "none-for-this-commit", olderCommit: older } }); }],
    ["round with targetBranch", baseReading({ review: { kind: "read", value: { kind: "round", round: { number: 2, result: "SHIP", commit: head, at: stamp, worst: "none", touches: [], targetBranch: "main" } }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.equal(answer.review.kind, "read"); assert.equal(answer.review.value.kind, "round"); assert.equal(answer.review.value.round.targetBranch, "main"); assert.equal(answer.review.value.round.note, undefined); }],
    ["round without targetBranch", baseReading(),
      (answer) => { assert.equal(answer.kind, "reading"); assert.equal(answer.review.kind, "read"); assert.equal(answer.review.value.kind, "round"); assert.equal(answer.review.value.round.targetBranch, null); assert.equal(answer.review.value.round.note, PULL_REQUEST_REVIEW_NO_TARGET_BRANCH); }],
    ["linked ticket read", baseReading({ ticket: { kind: "read", value: { kind: "linked", link: { key: "OLD-1", readAt: stamp }, state: { kind: "read", value: { ...ticketValue, url: new URL("/cai/issue/CAI-1", LINEAR_WEB_ORIGIN).href } as typeof ticketValue, readAt: stamp } }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.ticket, { kind: "read", readAt: stamp, value: { kind: "linked", link: { key: "OLD-1", readAt: stamp }, state: { kind: "read", readAt: stamp, value: ticketValue } } }); }],
    ["linked ticket unread with otherLinksNotRead", baseReading({ ticket: { kind: "read", value: { kind: "linked", link: { key: "CAI-1", readAt: stamp }, state: { kind: "not-read", reason: "quota" }, otherLinksNotRead: "Membership of other was not read" }, readAt: stamp } }),
      (answer) => { assert.equal(answer.kind, "reading"); assert.deepEqual(answer.ticket, { kind: "read", readAt: stamp, value: { kind: "linked", link: { key: "CAI-1", readAt: stamp }, state: { kind: "not-read", reason: "quota" }, otherLinksNotRead: "Membership of other was not read" } }); }],
    ["rate-limited", { kind: "not-read", reason: "rate-limited" },
      (answer) => { assert.deepEqual(answer, { kind: "not-read", reason: PULL_REQUEST_GITHUB_LIMIT_TEXT }); }],
    ["rate-limited-sent", { kind: "not-read", reason: "rate-limited-sent" },
      (answer) => { assert.deepEqual(answer, { kind: "not-read", reason: PULL_REQUEST_GITHUB_LIMIT_TEXT }); }],
    ["request-budget", { kind: "not-read", reason: "request-budget" },
      (answer) => { assert.deepEqual(answer, { kind: "not-read", reason: PULL_REQUEST_GITHUB_LIMIT_TEXT }); }],
  ];
  for (const [label, raw, check] of shapes) {
    nextReading = raw;
    const reply = await ask(operator);
    assert.equal(reply?.type, "tracked-work.pull-request.result", label);
    if (reply.answer.kind === "reading" && raw.kind === "reading") assert.deepEqual(reply.answer.mayMerge, raw.mayMerge);
    check(reply.answer);
  }

  // Lane metering, points-budget, busy -> too-soon, mid-read repo removal and credential revocation.
  calls = 0;
  at = 0;
  nextReading = baseReading();
  assert.equal((await ask())?.type, "tracked-work.pull-request.result");
  at = LANE_READ_BUDGET_MS * 6;
  nextReading = { kind: "not-read", reason: "points-budget" };
  const budget = await ask();
  assert.equal(budget?.type, "tracked-work.pull-request.result");
  assert.deepEqual(budget.answer, { kind: "not-read", reason: PULL_REQUEST_POINTS_BUDGET_TEXT });
  at = LANE_READ_BUDGET_MS * 6;
  const throttled = await ask();
  assert.equal(throttled?.type, "error");
  assert.equal(throttled.code, "too-soon");
  assert.equal(calls, 2);
  nextReading = { kind: "not-read", reason: "busy" };
  const busy = await ask(operator);
  assert.equal(busy?.type, "error");
  assert.equal(busy.code, "too-soon");
  nextReading = baseReading();
  hold = () => { allowedRepo = undefined; };
  const disconnectedDuring = await ask(operator);
  assert.equal(disconnectedDuring?.type, "tracked-work.pull-request.result");
  assert.deepEqual(disconnectedDuring.answer, { kind: "not-read", reason: PULL_REQUEST_REPOSITORY_NOT_CONNECTED });
  allowedRepo = "acme/app";
  at += 2 * LANE_READ_WINDOW_MS;
  nextReading = { kind: "changed", firstCommit: head, lastCommit: "b".repeat(40), firstBranch: "main", lastBranch: "main" };
  hold = () => { current = false; };
  const revoked = await ask();
  assert.equal(revoked?.type, "error");
  assert.equal(revoked.code, "unauthorized");
  current = true;
  hold = () => {};
  nextReading = baseReading();
  const small = await ask(operator, "acme/app", true, true);
  assert.equal(small?.type, "tracked-work.pull-request.result");
  assert.deepEqual(small.openPullRequests, openPullRequests);
  list = { ...list, pulls: Array.from({ length: 700 }, (_, index) => ({ ...openPullRequests.pulls[0]!, number: index + 1 })) };
  const large = await ask(operator, "acme/app", true, true);
  assert.equal(large?.type, "tracked-work.pull-request.result");
  assert.equal(large.answer.kind, "reading");
  assert.equal(large.openPullRequests, undefined);
});

void test("a ready may-start answer names the ticket the page's next step puts first, and says nothing when it cannot tell", async (context) => {
  const lanes: FleetReading = { roster: [], stamping: new Set(["studio"]), notReporting: new Map() };
  const neverSetUp: FleetReading = { roster: [], stamping: new Set(), notReporting: new Map() };
  const waiting = (id: string, planKey = id) => ({ issueRef: { connectionId: "linear", externalId: id }, planKey, since: at(0) });
  const both = [waiting("CAI-1"), waiting("CAI-2")];
  const ahead = { kind: "ready", first: { ticket: "CAI-1", title: "Store it" } };
  const plain = { kind: "ready" };
  const rows = [
    { name: "another ticket comes first", key: "CAI-2", expected: ahead },
    { name: "asked by the earlier key the plan still uses", key: "OLD-2", waits: [waiting("CAI-1"), waiting("CAI-2", "OLD-2")], expected: ahead },
    { name: "the asked ticket is first", key: "CAI-1", expected: plain },
    { name: "one ahead of the next step could not be judged", key: "CAI-3", waits: [waiting("CAI-2"), waiting("CAI-3")], unjudged: "CAI-1", expected: plain },
    { name: "lanes were never set up", key: "CAI-2", fleet: neverSetUp, expected: plain },
    { name: "the asked ticket is not among the ready ones", key: "CAI-2", waits: [waiting("CAI-1")], expected: plain },
    { name: "the next step reads not read", key: "CAI-2", keelSource: source, expected: plain },
    { name: "the extra step throws", key: "CAI-2", throws: true, expected: plain, logged: ["Tracked work next step before CAI-2 could not be read: broken"] },
  ];
  for (const { name, key, waits = both, unjudged, fleet = lanes, keelSource, throws, expected, logged = [] } of rows) {
    const { register, store, mayStart, diagnostics } = harness(context, { ...SEEDED, fleet: () => fleet, readyWaits: { answer: () => {
      if (throws) throw new Error("broken");
      const cannotTell = unjudged === undefined ? [] : [{ issueRef: waiting(unjudged).issueRef, planKey: unjudged, reason: "lanes-not-read" as const }];
      return { waits, cannotTell, switchedOff: [], judged: "yes" };
    } } });
    assert.equal(register(registration(keelSource === undefined ? {} : { keelSource })).type, "tracked-work.registered");
    seed(store, [{ id: "CAI-1", title: "Store it", open: true, minute: 1 }, { id: "CAI-2", title: "Show it", open: true, minute: 2 }]);
    assert.deepEqual([await mayStart(key), diagnostics], [expected, logged], name);
  }
});

void test("CAI-5803: a lane that would pass the operator check is refused registration and removal, and nothing changes", (t) => {
  const { register, remove, store, refreshed, cancelled } = harness(t);
  const first = register(registration());
  assert.ok(first.type === "tracked-work.registered");
  const disguised = { ...laneConnection(), operatorAccess: TEST_OPERATOR_ACCESS, inputOrigin: "operator" };
  const denied = (message: string) => ({ type: "error", requestId: "r1", code: "unauthorized", message });
  assert.deepEqual(register(registration({ words: "Lane words", keelSource: source }), disguised), denied("Tracked work registration denied"));
  assert.deepEqual(register(registration({ projectRef: { connectionId: "linear", externalId: "project-2" } }), disguised), denied("Tracked work registration denied"));
  assert.deepEqual(remove(first.itemId, disguised), denied("Tracked work removal denied"));
  assert.deepEqual(store.listItems().map((item) => [item.itemId, item.words, item.keelSource]), [[first.itemId, "Ship the tracker", null]]);
  assert.deepEqual([refreshed, cancelled], [[first.itemId], []]);
});

void test("CAI-5803: an operator, signed-in automation and a lane get byte-equal page, summary and populated slice replies", (t) => {
  const { call, reads } = trackedProject(t);
  const replies = reads.map(([type, body]) => {
    const each = [operator, automation, laneConnection()].map((connection) => call(type, body, connection));
    assert.equal(new Set(each.map((reply) => JSON.stringify(reply))).size, 1, type);
    return each[0]!;
  });
  const [page, summary, slice] = replies;
  assert.deepEqual(railOf(page!).map((row) => row.words), ["Ship the tracker"]);
  assert.equal(summaryOf(summary!).selection.kind, "project");
  const rows = sliceOf(slice!);
  assert.deepEqual(rows.kind === "completed" && rows.rows.map((row) => row.identifier), ["CAI-1", "CAI-2"]);
});

void test("CAI-5803: lane reads share a host-time budget: a summary and its slices pass, a tight loop is refused unread, and reads resume as the window moves", (t) => {
  const clock: SteppedClock = { at: 0, cost: 0, reads: 0 };
  const { call, reads } = trackedProject(t, clock);
  const [page, summary, slice] = reads;
  const laneRead = ([type, body]: typeof page) => code(call(type, body, laneConnection()));
  clock.cost = 300;
  assert.deepEqual([summary, slice, slice, slice, slice].map(laneRead), [snapshotOf(summary[0]), ...Array.from({ length: 4 }, () => snapshotOf(slice[0]))]);
  clock.cost = 500;
  assert.deepEqual([laneRead(page), laneRead(page)], [snapshotOf(page[0]), snapshotOf(page[0])]);
  assert.equal(clock.at, LANE_READ_BUDGET_MS);
  const storeReads = clock.reads;
  assert.deepEqual(call(...page, laneConnection()), { type: "error", requestId: "r1", code: "too-soon", message: "Too many tracked work reads. Try again shortly." });
  assert.equal(clock.reads, storeReads, "a refused read never reaches the store");
  clock.at = 300 + LANE_READ_WINDOW_MS - 1;
  assert.equal(laneRead(page), "too-soon", "the first read's 300 ms is still inside the window");
  clock.at += 1;
  assert.equal(laneRead(page), snapshotOf(page[0]));
});

void test("CAI-5803: refused lanes spend no budget, and operator and automation reads are neither charged nor refused while it is spent", (t) => {
  const clock: SteppedClock = { at: 0, cost: 0, reads: 0 };
  const { call, reads } = trackedProject(t, clock);
  const [page] = reads;
  clock.cost = 500;
  const revocation = new AbortController();
  revocation.abort();
  for (const refused of [laneConnection(() => false), laneConnection(() => true, revocation.signal), {}]) {
    for (let attempt = 0; attempt < 10; attempt += 1) assert.equal(code(call(...page, refused)), "unauthorized");
  }
  for (let attempt = 0; attempt < 10; attempt += 1) assert.equal(code(call(...page, operator)), snapshotOf(page[0]));
  assert.deepEqual(Array.from({ length: 6 }, () => code(call(...page, laneConnection()))), [...Array.from({ length: 5 }, () => snapshotOf(page[0])), "too-soon"]);
  assert.deepEqual([operator, automation].map((connection) => code(call(...page, connection))), [snapshotOf(page[0]), snapshotOf(page[0])]);
  assert.equal(code(call(...page, laneConnection())), "too-soon");
});

void test("CAI-5462: with every real-size member at the class history caps, the summary stays under its cap, a completed slice shrinks by bytes, and the full page falls back to too large", (context) => {
  const { register, call, read, store } = harness(context, { ...SEEDED, mergeReader: true });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const records = Array.from({ length: CLASS_CHANGES_SHOWN + 1 }, (_, index) => ({ record: "matched", historyId: `h${index}`, changedAt: at(index),
    from: index % 2 === 0 ? "standard" : "judgment", to: index % 2 === 0 ? "judgment" : "standard", commentId: `c${index}`,
    actor: "a".repeat(CLASS_CHANGE_ACTOR_MAX), reason: "r".repeat(CLASS_CHANGE_REASON_MAX) }));
  const classHistory = { classLabels: ["judgment"], classChanges: records, classCommentsUnreadable: 3 };
  seed(store, realSizeWebV1.map((member) => ({ ...member, classHistory })), new Map(), new Map(), { membershipOnly: true });
  const full = read();
  assert.ok(full.type === "tracked-work.page.snapshot" && decodeTrackedWorkPage(full.page).ok);
  assert.equal(full.type === "tracked-work.page.snapshot" && (JSON.parse(full.page) as { selection: { kind: string } }).selection.kind, "too-large");
  const summaryReply = call("tracked-work.summary.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId }), operator, MAX_REQUEST_ID);
  const summary = summaryOf(summaryReply);
  const detail = summary.selection.kind === "project" ? summary.selection.detail : assert.fail(summary.selection.kind);
  assert.ok(innerOf(summaryReply) <= TRACKED_WORK_SUMMARY_MAX_BYTES && bytes(JSON.stringify(summaryReply)) <= TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES);
  const shown = detail.members?.[0]?.classChanges;
  assert.deepEqual([shown?.records.length, shown?.earlier, shown?.unreadableComments, shown?.records[0]], [CLASS_CHANGES_SHOWN, 1, 3,
    { record: "matched", changedAt: at(1), from: "judgment", to: "standard", actor: records[1]!.actor, reason: records[1]!.reason }]);
  const sliceReply = call("tracked-work.slice.get", JSON.stringify({ directors: { scope: "all" }, project: registered.itemId, list: "completed", revision: detail.completed!.list.revision }), operator, MAX_REQUEST_ID);
  const slice = sliceOf(sliceReply);
  assert.ok(slice.kind === "completed" && slice.rows.length > 0 && slice.rows.length < 50 && slice.rows.every((row) => row.classChanges?.earlier === 1));
  assert.ok(innerOf(sliceReply) <= TRACKED_WORK_SLICE_MAX_BYTES && bytes(JSON.stringify(sliceReply)) <= TRACKED_WORK_SLICE_FRAME_MAX_BYTES);
  context.diagnostic(`summary ${innerOf(summaryReply)} inner bytes; first completed slice ${slice.rows.length} rows, ${innerOf(sliceReply)} inner bytes`);
});

const emptyFleet = (): FleetReading => ({ roster: [], stamping: new Set(), notReporting: new Map() });

const ref = (externalId: string, connectionId = "linear"): ExternalRef => ({ connectionId, externalId });
const readAt = "2026-12-22T10:00:00.000Z";

/** A real store holding one tracked project; each row says what it stores there. */
function tracked(context: test.TestContext, stored: Readonly<{ keel?: string; savedKeel?: string; link?: string; projectAbsent?: boolean; reopened?: boolean; completedAgain?: boolean }>, connections = ["linear"]) {
  const directory = mkdtempSync(join(tmpdir(), "tracked-work-allows-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"));
  assert.equal(opened.kind, "opened");
  if (opened.kind !== "opened") return assert.fail();
  const store = opened.store;
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const savedKeel = stored.savedKeel === undefined ? {} : { keelSource: { repository: stored.savedKeel, changeId: "change" } };
  assert.equal(store.register({ projectRef: ref("project-1"), words: "Ship", tier: "now", doneCheck: { kind: "merged-prs" }, ...savedKeel }).kind, "registered");
  const write = <Role extends EvidenceRole>(subject: ExternalRef, scope: RefreshScope & { role: Role }, snapshot: SourceSnapshot<Role> | null) => {
    const begun = store.beginRefresh(subject, scope, readAt);
    assert.equal(begun.kind, "begun");
    if (begun.kind !== "begun") return;
    const result = snapshot === null ? { outcome: "absent" as const, readAt, sourceChangedAt: null } : { outcome: "read" as const, snapshot, readAt, sourceChangedAt: readAt };
    assert.equal(store.commitRefresh(begun.ticket, result).kind, "accepted");
  };
  const keelSource = stored.keel === undefined ? {} : { keelSource: { repository: stored.keel, changeId: "change" } };
  write(ref("project-1"), { role: "project" }, { name: "Board", url: `${LINEAR_WEB_ORIGIN}/cairn/project/board`, ...keelSource });
  const completedAt = (completed: string | null) => write(ref("project-1"), { role: "membership" }, { members: [{
    issueRef: ref("ISSUE-1"), presence: "present", identifier: "CAI-1", title: "One", url: `${LINEAR_WEB_ORIGIN}/cairn/issue/CAI-1`,
    teamId: "team", workflowStateId: "done", workflowStateName: "Done", category: stored.reopened === true ? "started" : "completed",
    priorityRank: 1, transitions: [], blockedBy: [], sourceChangedAt: readAt, completedAt: completed,
  }] });
  completedAt(stored.reopened === true ? null : readAt);
  // The store stamps each completion, and a link row counts only under the current one.
  const member = newestConfirmed(store.listObservations("membership", ref("project-1")))?.snapshot?.members[0];
  const completion = member?.presence === "present" ? member.completion : null;
  if (stored.link !== undefined && completion !== null) write(ref("ISSUE-1"), { role: "links", completion }, { links: [{ prRef: ref(stored.link, "github") }] });
  if (stored.completedAgain === true) completedAt("2026-12-22T11:00:00.000Z");
  if (stored.projectAbsent === true) write(ref("project-1"), { role: "project" }, null);
  const access = { store: () => store, connections: connections.map((connectionId) => ({ connectionId })) } as unknown as TrackedWorkAccess;
  return () => access;
}

void test("a Keel source or a completed ticket's pull request link allows its repository, on a connected workspace and a present project only", (context) => {
  const allowed = (stored: Parameters<typeof tracked>[1], connections?: string[]) =>
    allowsRepository("trig-point/cairn", { fleet: () => emptyFleet(), tracked: tracked(context, stored, connections) });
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

void test("a pull request link left from an earlier completion of a ticket does not allow its repository", (context) => {
  const allowed = (completedAgain: boolean) => allowsRepository("trig-point/cairn", { fleet: emptyFleet, tracked: tracked(context, { link: "trig-point/cairn#7", completedAgain }) });
  assert.deepEqual([allowed(false), allowed(true)], [true, false]);
});

void test("CAI-5428: a stored name leads the page and the summary over the lanes' orchestrator, whose lanes keep it, and clearing the name brings the lanes' back", (t) => {
  let fleet: () => FleetReading = () => ({ roster: [agent({ id: "boss", role: "orchestrator" }), agent({ id: "builder", ticket: "CAI-1", parent: "boss" })], stamping: new Set([DEFAULT_NODE]), notReporting: new Map() });
  const { register, name, call, store } = harness(t, { ...SEEDED, fleet: () => fleet() });
  const registered = register(registration());
  assert.ok(registered.type === "tracked-work.registered");
  const { itemId } = registered;
  seed(store, [{ id: "CAI-1", title: "One", open: true, minute: 1 }]);
  const shown = () => (["tracked-work.page.get", "tracked-work.summary.get"] as const).map((type) => {
    const reply = call(type, JSON.stringify({ directors: { scope: "all" }, project: itemId }));
    const decoded = reply.type === "tracked-work.page.snapshot" ? decodeTrackedWorkPage(reply.page) : reply.type === "tracked-work.summary.snapshot" ? decodeTrackedWorkSummary(reply.summary) : assert.fail(code(reply));
    if (!decoded.ok || decoded.value.selection.kind !== "project") return assert.fail("no project selected");
    const [entry] = decoded.value.rail;
    return [entry?.orchestrator?.name ?? null, entry?.namedOrchestrator ?? null, decoded.value.selection.detail.assignments.map(({ orchestrator }) => orchestrator?.name)];
  });
  const both = (...row: unknown[]) => [row, row];
  assert.deepEqual(shown(), both("boss", null, ["boss"]));
  assert.deepEqual(name(itemId, "providers-orch"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId });
  assert.deepEqual(shown(), both(null, { name: "providers-orch", state: "not-running" }, ["boss"]));
  assert.equal(name(itemId, null).type, "tracked-work.orchestrator.saved");
  assert.deepEqual(shown(), both("boss", null, ["boss"]));
  name(itemId, "boss");
  fleet = () => { throw new Error("feed closed"); };
  assert.deepEqual(shown(), both(null, { name: "boss", state: "unknown" }, []), "a failed fleet read does not say the agent stopped");
});

void test("CAI-5428: only a live operator names an orchestrator, and an unknown item or an initiative answers not found", (t) => {
  const { register, name, store } = harness(t);
  const registered = register(registration());
  const initiative = store.registerInitiative({ initiativeRef: { connectionId: "linear", externalId: "a1b2c3d4e5f6" }, tier: "now" });
  assert.ok(registered.type === "tracked-work.registered" && initiative.kind === "registered");
  const { itemId } = registered;
  const signedIn = (expiresAt: number) => ({ operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt } });
  const refused = {
    lane: laneConnection(), "setup host": { ...operator, setupHostCurrent: () => true }, automation,
    revoked: { ...operator, revoked: AbortSignal.abort() }, "expired sign-in": signedIn(0), "no sign-in": {},
  };
  for (const [who, connection] of Object.entries(refused)) assert.equal(code(name(itemId, "lane-1", connection)), "unauthorized", who);
  assert.equal(store.item(itemId)?.orchestratorName, undefined);
  assert.equal(name(itemId, "providers-orch", signedIn(Number.MAX_SAFE_INTEGER)).type, "tracked-work.orchestrator.saved");
  assert.equal(store.item(itemId)?.orchestratorName, "providers-orch");
  assert.deepEqual([name("gone", "x"), name(initiative.initiativeId, "x")].map(code), ["not-found itemId", "not-found itemId"]);
});

const namedDirector = { ref: { kind: "session", node: "member-a", value: "director" }, name: "example-director" } as const;
const directorActor = { kind: "director", ...namedDirector } as const;
const projectUrl = (workspace: string, slug = "8a3f2c1b9d0e") => `${LINEAR_WEB_ORIGIN}/${workspace}/project/board-${slug}`;

void test("the director's add takes only a full project address of a connected workspace, and each refusal has its code and stores nothing", (context) => {
  const { direct, store, refreshed, path, close } = harness(context, { busyTimeoutMs: 0, connections: new Set(["linear", "work"]), workspaces: new Map([["linear", "home"], ["work", "acme"]]), checkDirector: () => namedDirector });
  const refused = (operation: DirectorOperation) => { const result = direct(operation); return result.kind === "error" ? result.code : result.kind; };
  const add = (url: string) => refused({ action: "add", url });
  for (const url of ["8a3f2c1b9d0e", "board-8a3f2c1b9d0e", projectUrl("acme").replace("linear", "example"), ""]) assert.equal(add(url), "invalid-project-address", url);
  assert.equal(add(projectUrl("elsewhere")), "workspace-not-connected");
  assert.equal(refused({ action: "set-orchestrator", itemId: "gone", name: "build-orch" }), "project-not-found");
  const writer = new DatabaseSync(path);
  writer.exec("BEGIN IMMEDIATE");
  assert.equal(add(projectUrl("home")), "busy");
  writer.exec("ROLLBACK");
  writer.close();
  assert.deepEqual([store.listItems(), refreshed], [[], []]);
  const added = direct({ action: "add", url: `${projectUrl("ACME")}/issues?layout=board` });
  assert.ok(added.kind === "added" && added.linear === "not-read-yet");
  assert.deepEqual(refreshed, [added.itemId]);
  assert.partialDeepStrictEqual(store.listItems(), [{ projectRef: { connectionId: "work", externalId: "8a3f2c1b9d0e" }, words: "8a3f2c1b9d0e", tier: "now", doneCheck: { kind: "merged-prs" }, addedBy: directorActor }]);
  for (const name of ["", " ", "two\nlines", "n".repeat(201)]) assert.equal(refused({ action: "set-orchestrator", itemId: added.itemId, name }), "invalid-name", JSON.stringify(name));
  assert.equal(store.item(added.itemId)?.orchestratorSetBy, undefined);
  close();
  assert.equal(add(projectUrl("home")), "unavailable");
});

void test("CAI-7358: the director adds an initiative by its address, it is recorded as theirs, and a repeat starts no read", (context) => {
  const { direct, store, refreshedInitiatives } = harness(context, { workspaces: new Map([["linear", "acme"]]), checkDirector: () => namedDirector });
  const url = `${LINEAR_WEB_ORIGIN}/acme/initiative/launch-8a3f2c1b9d0e/overview`;
  const added = direct({ action: "add", url });
  const [initiative] = store.listInitiatives();
  assert.deepEqual([added, initiative?.ref, initiative?.addedBy, refreshedInitiatives], [{ kind: "initiative-added", initiativeId: initiative?.initiativeId }, { connectionId: "linear", externalId: "8a3f2c1b9d0e" }, directorActor, [initiative?.initiativeId]]);
  assert.deepEqual([direct({ action: "add", url }), refreshedInitiatives.length, store.listItems()], [{ kind: "initiative-already-tracked", initiativeId: initiative?.initiativeId }, 1, []]);
  assert.deepEqual(direct({ action: "add", url: url.replace("/acme/", "/elsewhere/") }), { kind: "error", code: "workspace-not-connected" });
});

void test("CAI-7358: a repeated registration with an unreadable keel source is refused before the project is marked as tracked on its own", (context) => {
  const { register, store } = harness(context);
  const initiative = store.registerInitiative({ initiativeRef: { connectionId: "linear", externalId: "a1b2c3d4e5f6" }, tier: "now" });
  assert.equal(initiative.kind, "registered");
  store.syncInitiative(initiative.initiativeId, { name: "Launch", projects: [{ slugId: "8a3f2c1b9d0e", id: "8a3f2c1b9d0e", finished: false }] });
  const reply = register(registration({ projectRef: { externalId: "8a3f2c1b9d0e" }, keelSource: { repository: 7 } }));
  assert.equal(reply.type === "error" && reply.fieldPath?.startsWith("registration.keelSource"), true, JSON.stringify(reply));
  const removal = store.remove(initiative.initiativeId);
  assert.equal(removal.kind === "removed" && removal.itemIds.length, 1, "still only the initiative's, so it goes with it");
});

void test("CAI-7358: two rows of one connection that are one project answer a repeat with one of them", (context) => {
  const { register, store } = harness(context);
  const uuid = "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e70";
  const bySlug = store.register({ projectRef: { connectionId: "linear", externalId: "8a3f2c1b9d0e" }, words: "Ship", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.equal(store.register({ projectRef: { connectionId: "linear", externalId: uuid }, words: "Ship", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  assert.ok(bySlug.kind === "registered");
  const begun = store.beginRefresh({ connectionId: "linear", externalId: "8a3f2c1b9d0e" }, { role: "project" }, at(0), bySlug.itemId);
  assert.ok(begun.kind === "begun");
  store.commitRefresh(begun.ticket, { outcome: "read", snapshot: { name: "Ship", url: "https://localhost/project/ship" }, readAt: at(1), sourceChangedAt: at(1) }, { canonicalProjectId: uuid });
  assert.equal(store.listItems().length, 2);
  const reply = register(registration({ projectRef: { externalId: uuid } }));
  assert.equal(reply.type === "tracked-work.registered" && !reply.created, true, JSON.stringify(reply));
});

void test("the director's repeated add writes nothing, so the project keeps its initiative, its plan and who added it", (context) => {
  for (const workspaces of [new Map([["linear", "home"]]), new Map<string, string>()]) {
    const { direct, register, store, refreshed } = harness(context, { workspaces, checkDirector: () => namedDirector });
    const initiative = store.registerInitiative({ initiativeRef: { connectionId: "linear", externalId: "a1b2c3d4e5f6" }, tier: "now" });
    assert.equal(initiative.kind, "registered");
    assert.equal(store.syncInitiative(initiative.initiativeId, { name: "Launch", projects: [{ slugId: "8a3f2c1b9d0e", id: "8a3f2c1b9d0e", finished: false }] }).kind, "synced");
    const itemId = store.listItems()[0]!.itemId;
    assert.equal(store.updateInputs(itemId, 1, { keelSource: source }).kind, "updated");
    const before = store.item(itemId);
    assert.partialDeepStrictEqual(before, { addedBy: { kind: "initiative" }, initiative: { name: "Launch" }, keelSource: source });
    for (const url of [projectUrl("home"), `${LINEAR_WEB_ORIGIN}/HOME/project/Renamed-8A3F2C1B9D0E/overview`]) assert.deepEqual(direct({ action: "add", url }), { kind: "already-tracked", itemId });
    assert.deepEqual([store.item(itemId), refreshed], [before, []]);
    register(registration({ projectRef: { externalId: "0123456789ab" }, workspace: "home" }));
    const own = store.listItems().find((item) => item.itemId !== itemId)!;
    assert.deepEqual(direct({ action: "add", url: projectUrl("home", "0123456789ab") }), { kind: "already-tracked", itemId: own.itemId });
    assert.deepEqual(store.item(own.itemId)?.addedBy, { kind: "operator" });
  }
});

void test("the page's detail and the summary say who added a project and who last set or cleared its orchestrator, without the director's ref", (context) => {
  let fleet: FleetReading = { roster: [agent({ id: "boss", role: "orchestrator" })], stamping: new Set([DEFAULT_NODE]), notReporting: new Map() };
  const { direct, register, name, call, store } = harness(context, { fleet: () => fleet, checkDirector: () => namedDirector });
  const unrecorded = store.register(JSON.parse(registration()));
  assert.equal(unrecorded.kind, "registered");
  const records = (itemId: string) => (["tracked-work.page.get", "tracked-work.summary.get"] as const).map((type) => {
    const reply = call(type, JSON.stringify({ directors: { scope: "all" }, project: itemId }));
    const decoded = reply.type === "tracked-work.page.snapshot" ? decodeTrackedWorkPage(reply.page) : reply.type === "tracked-work.summary.snapshot" ? decodeTrackedWorkSummary(reply.summary) : assert.fail(code(reply));
    if (!decoded.ok || decoded.value.selection.kind !== "project") return assert.fail("no project selected");
    const { addedBy, orchestratorSetBy } = decoded.value.selection.detail;
    return [addedBy, orchestratorSetBy];
  });
  const both = (...record: unknown[]) => [record, record];
  const byDirector = { kind: "director", name: "example-director" };
  assert.deepEqual(records(unrecorded.itemId), both(undefined, undefined));
  const registered = register(registration({ projectRef: { externalId: "0123456789ab" } }));
  assert.ok(registered.type === "tracked-work.registered");
  const { itemId } = registered;
  assert.deepEqual(records(itemId), both({ kind: "operator" }, undefined));
  assert.deepEqual(direct({ action: "set-orchestrator", itemId, name: "boss" }), { kind: "orchestrator-set", itemId, state: "running" });
  assert.deepEqual(records(itemId), both({ kind: "operator" }, byDirector));
  fleet = { ...fleet, roster: [] };
  assert.deepEqual(direct({ action: "set-orchestrator", itemId, name: "boss" }), { kind: "orchestrator-set", itemId, state: "not-running" });
  name(itemId, "boss");
  assert.deepEqual(records(itemId), both({ kind: "operator" }, { kind: "operator" }));
  assert.deepEqual(direct({ action: "set-orchestrator", itemId, name: null }), { kind: "orchestrator-cleared", itemId });
  assert.deepEqual(records(itemId), both({ kind: "operator" }, byDirector));
});

void test("refused director writes are logged by operation, code and machine, up to a limit in each window, and a failed write is always logged", (context) => {
  const clock = { at: 0, cost: 0, reads: 0 };
  let check = (): DirectorCheck => ({ refused: "not-the-director" });
  const { direct, diagnostics } = harness(context, { clock, checkDirector: () => check() });
  const line = "Tracked work director add refused: not-the-director, machine member-a";
  for (let index = 0; index < REFUSAL_LOG_LIMIT + 5; index += 1) direct({ action: "add", url: "secret-argument" });
  assert.deepEqual(diagnostics, [...Array.from({ length: REFUSAL_LOG_LIMIT }, () => line), "More refused director requests are left out of the log for up to a minute"]);
  const refusing = check;
  check = () => { throw new Error("disk I/O error"); };
  for (let index = 0; index < 2; index += 1) assert.deepEqual(direct({ action: "add", url: "secret-argument" }), { kind: "error", code: "unavailable" });
  assert.deepEqual(diagnostics.splice(REFUSAL_LOG_LIMIT + 1), Array.from({ length: 2 }, () => "Tracked work director add failed: disk I/O error"));
  check = refusing;
  clock.at = REFUSAL_LOG_WINDOW_MS;
  direct({ action: "add", url: "secret-argument" });
  assert.deepEqual(diagnostics.slice(REFUSAL_LOG_LIMIT + 1), [line]);
});

void test("ordinary directed crew refusals do not log, while other refusals do", context => {
  let refusal: DirectorCheck = {refused: "not-the-director"};
  const {direct, diagnostics} = harness(context, {checkDirector: () => refusal});
  assert.deepEqual(direct({action: "directed-crews"}), {kind: "error", code: "not-the-director"});
  refusal = {refused: "no-director-named"};
  assert.deepEqual(direct({action: "directed-crews"}), {kind: "error", code: "no-director-named"});
  refusal = {refused: "pane-not-found"};
  assert.deepEqual(direct({action: "directed-crews"}), {kind: "error", code: "pane-not-found"});
  assert.deepEqual(diagnostics, []);
  refusal = {refused: "not-signed-in-as-lane"};
  assert.deepEqual(direct({action: "directed-crews"}), {kind: "error", code: "not-signed-in-as-lane"});
  refusal = {refused: "not-the-director"};
  direct({action: "add", url: "sample"});
  assert.deepEqual(diagnostics, ["Tracked work director directed-crews refused: not-signed-in-as-lane, machine member-a", "Tracked work director add refused: not-the-director, machine member-a"]);
});

void test("the director and host command read and change a project's workflow setting", (context) => {
  const { direct, call, store } = harness(context, { checkDirector: () => namedDirector });
  const added = store.register(JSON.parse(registration()));
  assert.equal(added.kind, "registered");
  const itemId = added.itemId;
  const value = { kind: "repository", repository: "example/repo" } as const;
  const command = (body: object, current: () => boolean = () => true) => call("tracked-work.workflow-setting.request", JSON.stringify({ itemId, ...body }),
    { setupHostCurrent: current });
  assert.deepEqual(direct({ action: "workflow-setting", itemId, value }), { kind: "workflow-setting", current: value, previous: null });
  assert.partialDeepStrictEqual(command({}), { current: value, previous: null });
  assert.partialDeepStrictEqual(command({ value: null }), { current: null, previous: value });
  assert.deepEqual(direct({ action: "workflow-setting", itemId }), { kind: "workflow-setting", current: null, previous: value });
  assert.equal(code(command({ value }, () => false)), "unauthorized");
  let checks = 0;
  assert.equal(store.setWorkflowOverride(itemId, value, () => ++checks === 1).kind, "saved");
  assert.equal(code(command({ value: null }, () => ++checks === 2)), "unauthorized");
  assert.deepEqual(store.item(itemId)?.workflowOverride, value);
});

void test("host workflow setting reports store read and write errors", (context) => {
  const { call, store, diagnostics } = harness(context);
  const added = store.register(JSON.parse(registration()));
  assert.equal(added.kind, "registered");
  store.workflowSetting = () => { throw new Error("read failed"); };
  store.setWorkflowOverride = () => { throw new Error("write failed"); };
  const proof = { setupHostCurrent: () => true };
  const command = (value: object) => call("tracked-work.workflow-setting.request", JSON.stringify({ itemId: added.itemId, ...value }), proof);
  assert.partialDeepStrictEqual(command({}), { type: "error", code: "internal", message: "Workflow setting not read" });
  assert.partialDeepStrictEqual(command({ value: null }), { type: "error", code: "internal", message: "Workflow setting not saved" });
  assert.deepEqual(diagnostics, ["Tracked work workflow setting failed: read failed", "Tracked work workflow setting failed: write failed"]);
});

void test("the page workflow message sets each kind, clears, refuses invalid values with the field and reason, and refuses non-operator connections", (context) => {
  const { call, store, refreshed } = harness(context);
  const added = store.register(JSON.parse(registration()));
  assert.equal(added.kind, "registered");
  const itemId = added.itemId;
  const set = (value: string | null, connection?: object) => call("tracked-work.workflow.set", JSON.stringify({ itemId, value }), connection);
  const repo = { kind: "repository", repository: "example/repo" } as const;
  const own = { kind: "statuses", postMerge: { statuses: ["Waiting"], onMerge: "Done" } } as const;
  assert.deepEqual(set(JSON.stringify(repo)), { type: "tracked-work.workflow.saved", requestId: "r1", itemId });
  assert.deepEqual(store.item(itemId)?.workflowOverride, repo);
  assert.deepEqual(set(JSON.stringify(own)), { type: "tracked-work.workflow.saved", requestId: "r1", itemId });
  assert.deepEqual(store.item(itemId)?.workflowOverride, own);
  assert.deepEqual(set(null), { type: "tracked-work.workflow.saved", requestId: "r1", itemId });
  assert.equal(store.item(itemId)?.workflowOverride, null);
  assert.deepEqual(refreshed, [itemId, itemId, itemId]);
  const badRepo = set(JSON.stringify({ kind: "repository", repository: "bad" }));
  assert.equal(badRepo.type, "error");
  assert.deepEqual([badRepo.code, badRepo.fieldPath, badRepo.message], ["validation-failed", "repository", "Use owner/name"]);
  const badStatus = set(JSON.stringify({ kind: "statuses", postMerge: { onMerge: "" } }));
  assert.equal(badStatus.type, "error");
  assert.deepEqual([badStatus.code, badStatus.fieldPath, badStatus.message], ["validation-failed", "postMerge.onMerge", "Enter a status"]);
  for (const [who, connection] of Object.entries({ lane: laneConnection(), automation })) {
    assert.equal(code(set(JSON.stringify(repo), connection)), "unauthorized", who);
  }
  assert.equal(code(call("tracked-work.workflow.set", JSON.stringify({ itemId: "missing", value: null }))), "not-found itemId");
});

void test("the board setting changes for the director and for a command on the host, each named, and counts at the next read", (context) => {
  const { direct, call, store, path, diagnostics, close } = harness(context, { busyTimeoutMs: 0, checkDirector: () => namedDirector });
  const added = store.register(JSON.parse(registration()));
  assert.equal(added.kind, "registered");
  const projects = [added.itemId];
  const proof = (current: () => boolean) => ({ setupHostCurrent: current });
  const command = (body: object, current: () => boolean = () => true) => call("tracked-work.board-setting.request", JSON.stringify(body), proof(current));
  const setting = (reply: Reply) => (reply.type === "tracked-work.board-setting.result" ? reply.setting : assert.fail(code(reply)));
  assert.partialDeepStrictEqual(direct({ action: "set-board-setting", projects }), { kind: "board-setting", setting: { sequence: 1, projects, setBy: { kind: "director", name: "example-director" } } });
  assert.partialDeepStrictEqual(setting(command({})), { sequence: 1, projects });
  assert.partialDeepStrictEqual(setting(command({ change: { operatorFromRound: 2 } })), { sequence: 2, projects, operatorFromRound: 2, setBy: { kind: "host-command" } });
  assert.partialDeepStrictEqual(direct({ action: "board-setting" }), { kind: "board-setting", setting: { sequence: 2, operatorFromRound: 2, previous: { sequence: 1 } } });

  assert.deepEqual([direct({ action: "set-board-setting", limit: 0 }), direct({ action: "set-board-setting", projects: ["gone"] })],
    [{ kind: "error", code: "invalid-setting" }, { kind: "error", code: "project-not-found" }]);
  assert.deepEqual([command({ change: { limit: 0 } }), command({ change: {} }), command({ change: { projects: ["gone"] } })].map(code), ["validation-failed change", "validation-failed change", "not-found change.projects"]);
  const change = { change: { limit: 2 } };
  for (const [who, connection] of Object.entries({ browser: operator, automation, lane: laneConnection() })) {
    for (const body of [{}, change]) assert.equal(code(call("tracked-work.board-setting.request", JSON.stringify(body), connection)), "unauthorized", who);
  }
  assert.equal(code(command(change, () => false)), "unauthorized");
  let asked = 0;
  assert.equal(code(command(change, () => { asked += 1; return asked === 1; })), "unauthorized", "the proof ended between the check and the write");
  const holder = new DatabaseSync(path);
  holder.exec("BEGIN IMMEDIATE");
  assert.partialDeepStrictEqual(command(change), { type: "error", code: "operation-capacity-exhausted", message: "Busy, nothing saved. Try again." });
  holder.exec("ROLLBACK");
  holder.close();
  assert.equal(setting(command({})).sequence, 2, "no refusal wrote a row");
  assert.deepEqual(diagnostics.filter((entry) => !String(entry).includes("refused")), []);
  close();
  assert.equal(code(command({})), "internal");
});

void test("the named director keeps Director when naming itself on the board", (context) => {
  const base = agent({ id: "example-director" });
  const cairnRef = { kind: "cairn", node: DEFAULT_NODE, value: "cairn-director" } as const;
  assert.ok(base.message.agentKind && base.message.sessionId);
  const sessionRef = { kind: "session", node: DEFAULT_NODE, value: JSON.stringify([base.message.agentKind, base.message.sessionId]) } as const;
  for (const directorRef of [cairnRef, sessionRef]) {
    const dir = mkdtempSync(join(tmpdir(), "tracked-work-board-role-"));
    const director = { ref: directorRef, name: "example-director" };
    const identities = new SenderIdentityStore({
      path: join(dir, "identity.sqlite"),
      readDesignatedDirector: () => ({ ref: directorRef, label: director.name, updatedAt: readAt }),
    });
    context.after(() => { identities.close(); rmSync(dir, { recursive: true, force: true }); });
    const running = { ...base, message: { ...base.message, cairnAgentId: cairnRef.value, cairnAgentIdStatus: "bound" as const } };
    let published = 0;
    const diagnostics: string[] = [];
    const { direct, register } = harness(context, {
      fleet: () => ({ roster: [running], stamping: new Set([DEFAULT_NODE]), notReporting: new Map() }),
      checkDirector: () => director,
      onOrchestratorNamed: createBoardOrchestratorRoleHandler({
        identities,
        published: () => { published += 1; },
        diagnostics: message => diagnostics.push(message),
      }),
    });
    const project = register(registration({ projectRef: { externalId: "project-1" } }));
    assert.ok(project.type === "tracked-work.registered");
    assert.deepEqual(direct({ action: "set-orchestrator", itemId: project.itemId, name: director.name }),
      { kind: "orchestrator-set", itemId: project.itemId, state: "running", roleMissing: true });
    assert.deepEqual(identities.listRoles(), []);
    assert.equal(identities.roleForRef(directorRef), "director");
    assert.equal(published, 0);
    assert.deepEqual(diagnostics, []);
  }
});

void test("board orchestrator writes save Orchestrator and notify one running unroled agent, preserve a saved Lane as roleMissing, and ignore repeats, refusals and ambiguous names", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "tracked-work-board-role-"));
  const identities = new SenderIdentityStore({ path: join(dir, "identity.sqlite") });
  context.after(() => { identities.close(); rmSync(dir, { recursive: true, force: true }); });
  const running = (agentName: string, options: Readonly<{ nodeId?: string; sessionId?: string | null; cairnId?: string; cairnStatus?: string; suffix?: string }> = {}) => {
    const nodeId = options.nodeId ?? DEFAULT_NODE;
    const tag = options.suffix ?? agentName;
    const base = agent({ id: `agent-${tag}`, name: agentName, nodeId });
    return {
      nodeId,
      message: {
        ...base.message,
        agentName,
        occurrenceId: `occ-${tag}`,
        agentKind: "claude",
        sessionId: options.sessionId === undefined ? `session-${tag}` : options.sessionId,
        ...(options.cairnId === undefined ? {} : { cairnAgentId: options.cairnId, cairnAgentIdStatus: options.cairnStatus ?? "bound" }),
        ...(options.cairnId === undefined && options.cairnStatus !== undefined ? { cairnAgentIdStatus: options.cairnStatus } : {}),
      },
    };
  };
  let roster = [
    running("lead-a", { cairnId: "cairn-lead-a" }),
    running("lead-orch", { cairnId: "cairn-lead-orch" }),
    running("saved-lane", { cairnId: "cairn-saved-lane" }),
    running("already-orch", { cairnId: "cairn-already-orch" }),
    running("twin", { suffix: "twin-1", cairnId: "cairn-twin-1" }),
    running("twin", { suffix: "twin-2", nodeId: "member-b", cairnId: "cairn-twin-2" }),
    running("starting-orch", { sessionId: null, cairnId: "cairn-starting-orch" }),
    running("unproven-agent", { cairnId: "cairn-unproven", cairnStatus: "unproven" }),
    running("no-ref-agent", { sessionId: null, cairnStatus: "none" }),
    running("retry-agent", { cairnId: "cairn-retry-agent" }),
    running("store-fail-agent", { cairnId: "cairn-store-fail" }),
  ];
  const fleet = (): FleetReading => ({ roster, stamping: new Set([DEFAULT_NODE, "member-b"]), notReporting: new Map() });
  const notices: Array<Readonly<{ target: NoticeTarget; text: string }>> = [];
  const roleDiagnostics: string[] = [];
  let published = 0;
  let noticeOutcome: "written" | "not-written" = "written";
  const notifier = createRoleGuideNotifier({
    identities,
    roster: () => roster,
    reports: {
      submitNotice: (target, text, receipts?: NoticeReceipts) => {
        notices.push({ target, text });
        if (noticeOutcome === "written") { receipts?.written(); receipts?.settled("written"); }
        else receipts?.settled("not-written");
      },
    },
    diagnostics: (message) => { roleDiagnostics.push(message); },
  });
  const onOrchestratorNamed = createBoardOrchestratorRoleHandler({
    identities,
    published: () => { published += 1; },
    onRoleChanged: (event) => notifier.onRoleChanged(event),
    diagnostics: (message) => { roleDiagnostics.push(message); },
  });
  const { register, name, direct } = harness(context, { fleet, checkDirector: () => namedDirector, onOrchestratorNamed });
  const first = register(registration({ projectRef: { externalId: "project-1" } }));
  const second = register(registration({ projectRef: { externalId: "project-2" } }));
  assert.ok(first.type === "tracked-work.registered" && second.type === "tracked-work.registered");

  // Saved Lane under the other ID (session ref) stays Lane and both board answers report roleMissing.
  identities.setRole({ kind: "session", node: DEFAULT_NODE, value: JSON.stringify(["claude", "session-saved-lane"]) }, "lane");
  identities.setRole({ kind: "session", node: DEFAULT_NODE, value: JSON.stringify(["claude", "session-already-orch"]) }, "orchestrator");

  // Operator board writer promotes one running unroled agent and sends one notice.
  assert.deepEqual(name(first.itemId, "lead-a"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId });
  assert.equal(identities.roleForRef({ kind: "cairn", node: DEFAULT_NODE, value: "cairn-lead-a" }), "orchestrator");
  assert.equal(published, 1);
  assert.deepEqual(notices, [{
    target: { nodeId: DEFAULT_NODE, sessionId: "session-lead-a", occurrenceId: "occ-lead-a" },
    text: roleGuideLine("orchestrator", { name: "lead-a", nodeId: DEFAULT_NODE })!,
  }]);

  // Director board writer promotes a running -orch-named agent with no saved role and sends one notice.
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "lead-orch" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "running" });
  assert.equal(identities.roleForRef({ kind: "cairn", node: DEFAULT_NODE, value: "cairn-lead-orch" }), "orchestrator");
  assert.equal(published, 2);
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[1], {
    target: { nodeId: DEFAULT_NODE, sessionId: "session-lead-orch", occurrenceId: "occ-lead-orch" },
    text: roleGuideLine("orchestrator", { name: "lead-orch", nodeId: DEFAULT_NODE })!,
  });

  // Saved Lane stays Lane and answers report roleMissing for both board writers, with no notice.
  assert.deepEqual(name(first.itemId, "saved-lane"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId, roleMissing: true });
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "saved-lane" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "running", roleMissing: true });
  assert.equal(identities.roleForRef({ kind: "cairn", node: DEFAULT_NODE, value: "cairn-saved-lane" }), undefined);
  assert.equal(identities.roleForRef({ kind: "session", node: DEFAULT_NODE, value: JSON.stringify(["claude", "session-saved-lane"]) }), "lane");
  assert.equal(notices.length, 2);

  // Already-Orchestrator under the other ID sends nothing and does not report roleMissing.
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "already-orch" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "running" });
  assert.equal(notices.length, 2);

  // Ambiguous name, not-running name, clear, and refusals save nothing and send nothing.
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "twin" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "ambiguous" });
  assert.deepEqual(name(first.itemId, "twin"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId });
  assert.equal(identities.roleForRef({ kind: "cairn", node: DEFAULT_NODE, value: "cairn-twin-1" }), undefined);
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "absent-lead" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "not-running" });
  assert.equal(code(name("gone", "lead-a")), "not-found itemId");
  assert.equal(code(name(first.itemId, "lead-a", laneConnection())), "unauthorized");
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: "gone", name: "lead-a" }), { kind: "error", code: "project-not-found" });
  assert.equal(notices.length, 2);

  // Naming the same project orchestrator again once that agent is running still saves Orchestrator and notifies it.
  roster = [...roster, running("absent-lead", { cairnId: "cairn-absent-lead" })];
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "absent-lead" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "running" });
  assert.equal(identities.roleForRef({ kind: "cairn", node: DEFAULT_NODE, value: "cairn-absent-lead" }), "orchestrator");
  assert.equal(notices.length, 3);
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "absent-lead" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "running" });
  assert.equal(notices.length, 3);

  // Naming an agent whose previous notice failed retries the notice when named again on the board.
  noticeOutcome = "not-written";
  assert.deepEqual(name(first.itemId, "retry-agent"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId });
  assert.equal(notices.length, 4);
  noticeOutcome = "written";
  assert.deepEqual(name(first.itemId, "retry-agent"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId });
  assert.equal(notices.length, 5);
  assert.deepEqual(name(first.itemId, "retry-agent"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId });
  assert.equal(notices.length, 5);

  // Clearing writes no role and sends nothing; bound sessionless agent saves Orchestrator and logs one diagnostic.
  const diagnosticsCount = () => roleDiagnostics.length;
  assert.deepEqual(name(first.itemId, null), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId });
  const beforeSessionless = diagnosticsCount();
  assert.deepEqual(name(first.itemId, "starting-orch"), { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId });
  assert.equal(identities.roleForRef({ kind: "cairn", node: DEFAULT_NODE, value: "cairn-starting-orch" }), "orchestrator");
  assert.equal(notices.length, 5);
  assert.equal(diagnosticsCount(), beforeSessionless + 1);

  // Unconfirmed ID, sessionless without Cairn ID, and role-store write failure each return roleMissing.
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "unproven-agent" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "running", roleMissing: true });
  const afterUnproven = diagnosticsCount();
  assert.deepEqual(direct({ action: "set-orchestrator", itemId: second.itemId, name: "unproven-agent" }),
    { kind: "orchestrator-set", itemId: second.itemId, state: "running", roleMissing: true });
  assert.equal(diagnosticsCount(), afterUnproven, "unchanged name logs no repeat diagnostic");
  assert.deepEqual(name(first.itemId, "no-ref-agent"),
    { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId, roleMissing: true });
  identities.close();
  assert.deepEqual(name(first.itemId, "store-fail-agent"),
    { type: "tracked-work.orchestrator.saved", requestId: "r1", itemId: first.itemId, roleMissing: true });
  assert.equal(notices.length, 5);
});

async function readMoveStatusDisposition(
  stateEnvironment: NodeJS.ProcessEnv,
  checkDirector: () => DirectorCheck = () => ({ ref: { kind: "cairn", node: DEFAULT_NODE, value: "director-1" }, name: "Director" }),
) {
  const diagnostics: unknown[] = [];
  const routes = createTrackedWorkDispositions(undefined, {
    stateEnvironment,
    checkDirector,
    diagnostics: (message) => diagnostics.push(message),
  });
  const route = routes["tracked-work.director.request"];
  assert.equal(route.kind, "handler");
  const sent: Reply[] = [];
  await route.handle(
    { type: "tracked-work.director.request", requestId: "r1", paneId: "pane-1", operation: { action: "move-status" } },
    { ...laneConnection(), send: (message: Reply) => sent.push(message) } as unknown as RouterHandlerContext,
    0,
  );
  assert.equal(sent.length, 1);
  const [reply] = sent;
  assert.equal(reply?.type, "tracked-work.director.result");
  return { result: reply.result, diagnostics };
}

void test("move read returns the host journal's shared progress over the plane", async (context) => {
  const state = mkdtempSync(join(tmpdir(), "move-read-"));
  context.after(() => rmSync(state, { recursive: true, force: true }));
  const environment = { XDG_STATE_HOME: state };
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-2", steps: ["copy", "start"] }, environment);
  const changed = { ...run, steps: [{ ...run.steps[0]!, state: "begun" as const, at: run.startedAt, reason: "Waiting for the new machine" }, run.steps[1]!] };
  await saveProgramRun(changed, environment);
  assert.deepEqual(programRunProgress(changed), { step: "copy", since: changed.startedAt, next: "start", reason: "Waiting for the new machine" });
  assert.deepEqual((await readMoveStatusDisposition(environment)).result, {
    kind: "move-status",
    reading: { kind: "journal", id: changed.id, direction: changed.direction, end: changed.end, ...programRunProgress(changed) },
  });
  const back = { ...changed, direction: "back" as const };
  await saveProgramRun(back, environment);
  assert.deepEqual((await readMoveStatusDisposition(environment)).result, {
    kind: "move-status",
    reading: { kind: "journal", id: back.id, direction: back.direction, end: back.end, ...programRunProgress(back) },
  });
  await removeProgramRun(ROLE_MOVE_RUN, environment);
  assert.deepEqual((await readMoveStatusDisposition(environment)).result, {
    kind: "move-status",
    reading: { kind: "none", detail: "No move journal or active move is recorded on the host." },
  });
});

void test("move read reports a damaged host journal with its reason", async (context) => {
  const state = mkdtempSync(join(tmpdir(), "move-read-damaged-"));
  context.after(() => rmSync(state, { recursive: true, force: true }));
  const environment = { XDG_STATE_HOME: state };
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-2", steps: ["copy"] }, environment);
  const path = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  writeFileSync(path, "{broken");
  const { result } = await readMoveStatusDisposition(environment);
  assert.equal(result.kind, "move-status");
  assert.equal(result.reading.kind, "damaged");
  assert.equal(result.reading.path, path);
  assert.ok(result.reading.reason.length > 0);
});

void test("move read keeps journal progress when the host record is damaged", async (context) => {
  const state = mkdtempSync(join(tmpdir(), "move-read-damaged-record-"));
  context.after(() => rmSync(state, { recursive: true, force: true }));
  const environment = { XDG_STATE_HOME: state };
  const run = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-2", steps: ["copy"] }, environment);
  await recordFirstHost("host", environment);
  const { recordPath } = resolveHostRecordPaths(environment);
  writeFileSync(recordPath, "{broken");
  const { result } = await readMoveStatusDisposition(environment);
  assert.equal(result.kind, "move-status");
  assert.equal(result.reading.kind, "journal");
  assert.equal(result.reading.id, run.id);
  assert.ok(result.reading.recordProblem !== undefined);
  assert.equal(result.reading.recordProblem.path, recordPath);
  assert.ok(result.reading.recordProblem.reason.length > 0);
});

void test("move read reports a recorded move when the host has no journal", async (context) => {
  const state = mkdtempSync(join(tmpdir(), "move-read-record-"));
  context.after(() => rmSync(state, { recursive: true, force: true }));
  const environment = { XDG_STATE_HOME: state };
  const entry = await recordOpenMove({ role: "gateways", machine: "new", previousMachine: "old", by: "Operator", how: "button" }, environment);
  const expected = {
    kind: "move-status" as const,
    reading: {
      kind: "record" as const,
      role: entry.role,
      number: entry.number,
      machine: entry.machine,
      previousMachine: entry.previousMachine,
      outcome: entry.outcome,
      since: entry.at,
      detail: "The detailed step journal is on the machine running the move.",
    },
  };
  assert.deepEqual((await readMoveStatusDisposition(environment)).result, expected);
  const old = await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-1", steps: ["copy"] }, environment);
  await saveProgramRun({ ...old, end: "completed" }, environment);
  assert.deepEqual((await readMoveStatusDisposition(environment)).result, expected);
});

void test("move read checks the director again after reading the journal, logs refusals, and catches checkDirector errors", async (context) => {
  const state = mkdtempSync(join(tmpdir(), "move-read-director-"));
  context.after(() => rmSync(state, { recursive: true, force: true }));
  const environment = { XDG_STATE_HOME: state };
  await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-2", steps: ["copy"] }, environment);
  const named: DirectorCheck = { ref: { kind: "cairn", node: DEFAULT_NODE, value: "director-1" }, name: "Director" };

  let checks = 0;
  const revokedAfter = await readMoveStatusDisposition(environment, () => ++checks === 1 ? named : { refused: "not-the-director" });
  assert.equal(checks, 2);
  assert.deepEqual(revokedAfter.result, { kind: "error", code: "not-the-director" });
  assert.equal("reading" in revokedAfter.result, false);
  assert.deepEqual(revokedAfter.diagnostics, ["Tracked work director move-status refused: not-the-director, machine member-a"]);

  let beforeChecks = 0;
  const refusedBefore = await readMoveStatusDisposition(environment, () => {
    beforeChecks += 1;
    return { refused: "no-director-named" };
  });
  assert.equal(beforeChecks, 1);
  assert.deepEqual(refusedBefore.result, { kind: "error", code: "no-director-named" });
  assert.deepEqual(refusedBefore.diagnostics, ["Tracked work director move-status refused: no-director-named, machine member-a"]);

  const threwBefore = await readMoveStatusDisposition(environment, () => { throw new Error("before boom"); });
  assert.deepEqual(threwBefore.result, { kind: "error", code: "unavailable" });
  assert.deepEqual(threwBefore.diagnostics, [
    "Tracked work director move-status failed: before boom",
    "Tracked work director move-status refused: unavailable, machine member-a",
  ]);

  let afterThrowChecks = 0;
  const threwAfter = await readMoveStatusDisposition(environment, () => {
    if (++afterThrowChecks === 1) return named;
    throw new Error("after boom");
  });
  assert.equal(afterThrowChecks, 2);
  assert.deepEqual(threwAfter.result, { kind: "error", code: "unavailable" });
  assert.deepEqual(threwAfter.diagnostics, [
    "Tracked work director move-status failed: after boom",
    "Tracked work director move-status refused: unavailable, machine member-a",
  ]);
});
