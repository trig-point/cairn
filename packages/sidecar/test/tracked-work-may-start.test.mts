import type { Lift, StartReason, StopReason } from "@cairn/contract/lifted-stops";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { MayStartAnswer } from "@cairn/contract";
import { GITHUB_HOST } from "@cairn/contract/config";
import type { KeelSource, TrackedItem } from "@cairn/contract/tracked-work";
import { chooseTicketConnection } from "../src/linear-ticket-lookup.ts";
import { LinearTeamKeys } from "../src/linear-team-keys.ts";
import { KeptReads } from "../src/operator-lookup.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { LinearDriver } from "../src/tracked-work-linear.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";
import { createMayStart } from "../src/tracked-work-may-start.ts";
import { loadBoardFacts } from "../src/tracked-work-board-facts.ts";
import { NO_PLAN, ownName } from "../src/tracked-work-plan-reading.ts";
import { outsideBlockerSnapshots, type ReadinessVerdict } from "../src/tracked-work-readiness.ts";
import { ticketVerdicts } from "../src/tracked-work-ready-verdict.ts";
import { isOpen } from "../src/tracked-work-state.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { tasksFile } from "./support/tracked-work-keel-sample.mts";
import { fakeLinear, notFound, type Call } from "./tracked-work-linear-fake.mts";

const NOW = new Date("2026-12-23T12:00:00.000Z");
type Rows = Parameters<typeof tasksFile>[0];
type Project = "board" | "other" | "planless" | "elsewhere";
type World = {
  /** Linear now: a ticket's state type, or its project too when that is not the board. */
  tickets: Record<string, string | Readonly<{ type: string; project: Project | null }>>;
  /** GitHub now, by change ID. */
  plans: Record<string, Rows | string>;
  boardLink?: string;
  /** The other project's Keel links in Linear now, by default the stored one; `refused` is a read that Linear fails. */
  otherLinks?: readonly string[] | "refused" | "deleted";
  /** Keys that CAI-2 had in other teams. */
  earlierKeys?: readonly string[];
  /** Further projects on the board, without a plan. */
  extraProjects?: number;
  /** What Linear holds on a ticket: the start of its description, and its blockers as key and state type. */
  holds?: Record<string, Holds>;
  /** Tickets the stored read of the other project's plan names. */
  storedOther?: readonly string[];
  storedNoOtherPlan?: boolean;
  storedNoBoardPlan?: boolean;
  storedBoardLinkUnreadable?: boolean;
  storedBoardEmpty?: boolean;
  storedBoardNever?: boolean;
  otherMembership?: boolean;
  storedEarlierKeys?: readonly string[];
  abandonedMember?: boolean;
  /** The other project once had this plan address, read later than the one it has now, naming no ticket. */
  formerOther?: string;
  lifts?: readonly Lift[] | "broken";
  blockersRateLimited?: boolean;
  ticketRateLimited?: boolean;
  projectLinksRateLimited?: boolean;
  /** The ticket's project links run past one page, and the page after fails. */
  ticketLinkSecondPageFails?: boolean;
  initialPollsFull?: boolean;
  initialSinglesFull?: boolean;
  initialRateLimit?: boolean;
  decision?: StartReason;
};
type Holds = Readonly<{ description?: string; blockers?: readonly (readonly [string, string])[]; morePages?: boolean; later?: readonly (readonly [string, string])[]; labels?: readonly (readonly [string, string | null])[]; labelsMorePages?: boolean }>;
const holdFields = ({ description, blockers = [], morePages = false, labels = [], labelsMorePages = false }: Holds = {}) => ({
  description: description ?? null,
  labels: { nodes: labels.map(([name, group]) => ({ name, parent: group === null ? null : { name: group } })), pageInfo: { hasNextPage: labelsMorePages, endCursor: null } },
  inverseRelations: {
    nodes: blockers.map(([key, type]) => ({ type: "blocks", issue: { id: `uuid-${key}`, identifier: key, state: { name: type, type } } })),
    pageInfo: { hasNextPage: morePages, endCursor: morePages ? "next" : null },
  },
});
const UUIDS: Readonly<Record<Project, string>> = {
  board: "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e70", other: "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e71",
  planless: "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e72", elsewhere: "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e73",
};
const source = (changeId: string): KeelSource => ({ repository: "acme/app", ref: "main", changeId });
const LINK = `https://${GITHUB_HOST}/acme/app/tree/main/openspec/changes`;
/** The stored copy of the board's plan and tickets, an hour old and wrong in every row that differs from it. */
const STORED: Rows = [{ task: "1.1", ticket: "CAI-1" }, { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] }, { task: "1.3", ticket: "CAI-3" }];

const boardLinkOf = ({ boardLink }: World) => boardLink ?? `${LINK}/board-plan`;
const ticketProjectLinks = (world: World, project: Project) => world.ticketLinkSecondPageFails
  ? { nodes: Array.from({ length: 10 }, () => ({ label: "Spec", url: `${LINK}/spec` })), pageInfo: { hasNextPage: true, endCursor: "p1" } }
  : { nodes: project === "planless" ? [] : [{ label: "Keel", url: project === "board" ? boardLinkOf(world) : `${LINK}/${project}-plan` }], pageInfo: { hasNextPage: false, endCursor: null } };

/** Linear's reply to one request for the Keel links of several projects. */
function projectLinks(world: World, variables: Call["variables"]) {
  if (world.projectLinksRateLimited) return new Response(null, { status: 429 });
  const { otherLinks = [`${LINK}/other-plan`] } = world;
  const asked = Object.entries(variables).map(([alias, id]) => [alias.replace("id", "project"), id] as const);
  const other = asked.find(([, id]) => id === UUIDS.other)?.[0];
  if (other !== undefined && typeof otherLinks === "string") return { errors: [otherLinks === "refused" ? { message: "refused", path: [other] } : notFound(other, "Project")], data: null };
  const urlsOf = (id: unknown) => id === UUIDS.board ? [boardLinkOf(world)] : id === UUIDS.other ? otherLinks as readonly string[] : [];
  return { data: Object.fromEntries(asked.map(([alias, id]) => [alias, { externalLinks: { nodes: urlsOf(id).map((url) => ({ label: "Keel", url })), pageInfo: { hasNextPage: false, endCursor: null } } }])) };
}

function storedProjectSource(project: string, world: World): KeelSource | null {
  return project === "board" && !world.storedNoBoardPlan && !world.storedBoardLinkUnreadable || project === "other" && !world.storedNoOtherPlan ? source(`${project}-plan`) : null;
}

function seedPlanFixtures(store: TrackedWorkStore, world: World, board: TrackedItem, readAt: string): void {
  if (!world.storedBoardNever) {
    const keel = store.beginRefresh(board.projectRef, { role: "keel", ...source("board-plan") }, readAt, board.itemId);
    if (keel.kind !== "begun") return assert.fail(keel.kind);
    store.commitRefresh(keel.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { sections: [{ section: 1, title: "Build" }],
      tasks: (world.storedBoardEmpty ? [] : STORED).map(({ task, ticket, dependsOn }) => ({ task, section: 1, title: task, text: task, checked: false, ticket, noPr: null, dependsOn: [...dependsOn ?? []], complexity: null })) } });
  }
  if (world.otherMembership) {
    const item = store.listItems().find(({ words }) => words === "other")!;
    const other = store.beginRefresh(item.projectRef, { role: "membership" }, readAt, item.itemId);
    if (other.kind !== "begun") return assert.fail(other.kind);
    store.commitRefresh(other.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { members: [] } });
  }
  if (world.abandonedMember) {
    const item = store.listItems().find(({ words }) => words === "extra-0")!;
    const other = store.beginRefresh(item.projectRef, { role: "membership" }, readAt, item.itemId);
    if (other.kind !== "begun") return assert.fail(other.kind);
    store.commitRefresh(other.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { members: [{ issueRef: { connectionId: "work", externalId: "uuid-CAI-7" },
      presence: "present", identifier: "CAI-7", previousIdentifiers: ["OLD-7"], title: "CAI-7", url: "https://localhost/CAI-7", teamId: "team", workflowStateId: "state",
      workflowStateName: "state", category: "unstarted", priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: readAt, completedAt: null }] } });
    assert.equal(store.updateInputs(item.itemId, item.version, { abandoned: true }).kind, "updated");
  }
}

function spendQuota(quota: LinearQuota, kind: "poll" | "single", count: number): void {
  for (let sent = 0; sent < count; sent += 1) {
    const admission = quota.admit(kind);
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
}

function setup(context: TestContext, world: World, storedType: "completed" | "started" = "completed") {
  const directory = mkdtempSync(join(tmpdir(), "may-start-"));
  const opened = TrackedWorkStore.open(join(directory, "state.tracked-work"), {
    platform: process.platform === "darwin" ? "linux" : process.platform, databaseFactory: () => new DatabaseSync(":memory:") });
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  const { store } = opened;
  context.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const readAt = "2026-12-23T11:00:00.000Z";
  const extra = Array.from({ length: world.extraProjects ?? 0 }, (_, index) => `extra-${index}`);
  for (const project of ["board", "other", "planless", ...extra]) {
    const projectRef = { connectionId: "work", externalId: `slug-${project}` };
    const registered = store.register({ projectRef, words: project, tier: "now", doneCheck: { kind: "merged-prs" } });
    if (registered.kind !== "registered") return assert.fail(registered.kind);
    const begun = store.beginRefresh(projectRef, { role: "project" }, readAt, registered.itemId);
    if (begun.kind !== "begun") return assert.fail(begun.kind);
    const keelSource = storedProjectSource(project, world);
    store.commitRefresh(begun.ticket, { outcome: "read", snapshot: { name: project, url: `https://localhost/${project}`, keelSource,
      ...project === "board" && world.storedBoardLinkUnreadable ? { keelLinkUnreadable: true } : {} }, readAt, sourceChangedAt: null }, { canonicalProjectId: UUIDS[project as Project] ?? randomUUID() });
  }
  const board = store.listItems().find(({ words }) => words === "board")!;
  const membership = store.beginRefresh(board.projectRef, { role: "membership" }, readAt, board.itemId);
  if (membership.kind !== "begun") return assert.fail(membership.kind);
  store.commitRefresh(membership.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { members: ["CAI-1", "CAI-2", "CAI-3"].map((key) => ({ issueRef: { connectionId: "work", externalId: `uuid-${key}` }, presence: "present", identifier: key, previousIdentifiers: key === "CAI-2" ? [...world.storedEarlierKeys ?? []] : [],
    title: key, url: `https://localhost/${key}`, teamId: "team", workflowStateId: "state", workflowStateName: "state", category: key === "CAI-1" ? storedType : "unstarted", priorityRank: null, transitions: [], blockedBy: [], descriptionWait: null, sourceChangedAt: readAt, completedAt: key === "CAI-1" && storedType === "completed" ? readAt : null })) } });
  seedPlanFixtures(store, world, board, readAt);

  if (world.storedOther !== undefined) {
    const item = store.listItems().find(({ words }) => words === "other")!;
    const stored = store.beginRefresh(item.projectRef, { role: "keel", ...source("other-plan") }, readAt, item.itemId);
    if (stored.kind !== "begun") return assert.fail(stored.kind);
    store.commitRefresh(stored.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { sections: [{ section: 1, title: "Build" }],
      tasks: world.storedOther.map((ticket, index) => ({ task: `1.${index + 1}`, section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn: [], complexity: null })) } });
  }

  if (world.formerOther !== undefined) {
    const item = store.listItems().find(({ words }) => words === "other")!;
    const later = "2026-12-23T11:30:00.000Z";
    const former = store.beginRefresh(item.projectRef, { role: "keel", ...source(world.formerOther) }, later, item.itemId);
    if (former.kind !== "begun") return assert.fail(former.kind);
    store.commitRefresh(former.ticket, { outcome: "read", readAt: later, sourceChangedAt: null, snapshot: { sections: [], tasks: [] } });
  }

  const ticketOf = (key: unknown) => {
    const ticket = world.tickets[String(key)];
    return ticket === undefined ? undefined : typeof ticket === "string" ? { type: ticket, project: "board" as const } : ticket;
  };
  const linear = fakeLinear({ issues: [], workspace: { urlKey: "acme", teams: ["CAI", "FAKE"] }, respond: (call: Call) => {
    const { name, variables } = call;
    if (name === "TicketByKey" && world.ticketRateLimited) return new Response(null, { status: 429 });
    if (name === "TicketByKey") {
      const ticket = ticketOf(variables.id);
      if (ticket === undefined) return { errors: [notFound("issue")], data: null };
      const project = ticket.project === null ? null : { id: UUIDS[ticket.project], slugId: `slug-${ticket.project}`, name: ticket.project,
        externalLinks: ticketProjectLinks(world, ticket.project) };
      return { data: { issue: { id: `uuid-${String(variables.id)}`, identifier: variables.id, previousIdentifiers: world.earlierKeys ?? [], title: "A ticket", updatedAt: NOW.toISOString(), trashed: null, state: { name: ticket.type, type: ticket.type }, ...holdFields(world.holds?.[String(variables.id)]), project } } };
    }
    if (name === "ProjectLinkPages") return world.ticketLinkSecondPageFails ? { errors: [{ message: "boom" }], data: null } : undefined;
    if (name === "IssueBlockers") return { data: { issue: { inverseRelations: holdFields({ blockers: world.holds?.[String(variables.id).replace("uuid-", "")]?.later ?? [] }).inverseRelations } } };
    if (name === "ProjectLinks") return projectLinks(world, variables);
    if (name !== "IssueTickets") return undefined;
    if (world.blockersRateLimited) return new Response(null, { status: 429 });
    const asked = Object.entries(variables).map(([alias, key]) => [alias.replace("id", "issue"), String(key), ticketOf(key)] as const);
    const gone = asked.find(([, , ticket]) => ticket === undefined);
    if (gone !== undefined) return { errors: [notFound(gone[0])], data: null };
    return { data: Object.fromEntries(asked.map(([alias, key, ticket]) => [alias, { id: `uuid-${key}`, identifier: key, url: `https://localhost/${key}`, trashed: null, state: { name: ticket!.type, type: ticket!.type }, ...holdFields(world.holds?.[key]) }])) };
  } });
  const plansAsked: string[][] = [];
  const github: { wait?: Promise<void> | undefined; waitForAbort?: () => void } = {};
  const reported: unknown[] = [];
  const fetchPlans = (async (_url: string, init: RequestInit) => {
    const { variables } = JSON.parse(init.body as string) as { variables: Record<string, string> };
    const changes = Object.entries(variables).filter(([name]) => name.startsWith("expression")).map(([, expression]) => /^main:openspec\/changes\/([^/]+)\/tasks\.md$/u.exec(expression)![1]!);
    plansAsked.push(changes);
    if (github.waitForAbort !== undefined) {
      const waiting = github.waitForAbort;
      await new Promise<never>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error), { once: true });
        waiting();
      });
    }
    await github.wait;
    const plans = changes.map((change, index) => {
      const plan = world.plans[change];
      return [`plan${index}`, { nameWithOwner: "Acme/app", revision: { oid: "a".repeat(40) }, object: plan === undefined ? null : { text: typeof plan === "string" ? plan : tasksFile(plan), isTruncated: false } }];
    });
    return Response.json({ data: { rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-23T13:00:00Z" }, ...Object.fromEntries(plans) as object } });
  }) as typeof fetch;
  const now = () => NOW;
  const quota = new LinearQuota(now);
  if (world.initialPollsFull) spendQuota(quota, "poll", 1_000);
  if (world.initialSinglesFull) spendQuota(quota, "single", 250);
  if (world.initialRateLimit) quota.coolDown(60);
  const driver = new LinearDriver({ connectionId: "work", connection: { reviewStates: {}, pullRequestConnectionId: "github", refreshIntervalSeconds: 900 },
    keySource: () => Promise.resolve({ kind: "key", key: "fixture" }), fetchRequest: linear.fetchRequest, now, quota });
  const teamKeys = new LinearTeamKeys(() => {});
  const timers = new Set<() => void>();
  const delays: number[] = [];
  const mayStart = createMayStart({
    store: () => store, reads: new KeptReads<MayStartAnswer>(0), shutdown: new AbortController().signal, diagnostics: (message) => reported.push(message),
    hasTeam: (connectionId, prefix) => teamKeys.holds(connectionId, prefix), staleAfterMs: () => null,
    choose: (teamKey) => chooseTicketConnection([["work", driver]], true, teamKeys, teamKey),
    github: new GitHubMergeReader({ access: () => Promise.resolve({ kind: "ready", token: "fixture", generation: "one" }), refreshIntervalMs: 900_000, fetchRequest: fetchPlans, now }),
    decisionStops: () => ({ reasons: world.decision === undefined ? [] : [world.decision], advisories: [] }),
    lifts: { list: () => {
      if (world.lifts === "broken") throw new Error("the file is locked");
      return world.lifts ?? [];
    } },
    schedule: (delay, callback) => { delays.push(delay); timers.add(callback); return () => void timers.delete(callback); },
  });
  const ready = teamKeys.read("work", driver, new AbortController().signal, "poll").then(() => { if (!world.initialSinglesFull) linear.calls.length = 0; });
  return { store, driver, github, quota, ready, reported, plansAsked, linearCalls: linear.calls, delays, fireTimers: () => { for (const callback of [...timers]) callback(); },
    fireShortest: () => [...timers].at(-1)!(),
    ask: async (key: string) => { await ready; return mayStart(key, (work) => work()); } };
}

const waitsFor = (ticket: string | null, task: string) => ({ kind: "waits-for-task", task, ticket, title: `Task ${task}` });
const notInPlan = { kind: "not-in-plan", repository: "acme/app", ref: "main", file: "openspec/changes/board-plan/tasks.md" };
const notRead = (reason: string) => ({ kind: "not-read", reason });
const other = (type: string) => ({ type, project: "other" }) as const;

const withoutTicket = (answer: MayStartAnswer | "busy") => {
  if (answer === "busy") return answer;
  const { ticketFacts, ...rest } = answer;
  void ticketFacts;
  return rest;
};

void test("a new connection reads its teams and checks a start when polls are full", async (context) => {
  const run = setup(context, { tickets: { "FAKE-17": "completed" }, plans: {}, initialPollsFull: true });
  assert.deepEqual(withoutTicket(await run.ask("FAKE-17")), { kind: "finished" });
});

void test("an unread team list names the limit that refused it", async (context) => {
  const base: World = { tickets: { "FAKE-17": "completed" }, plans: {} };
  const limited = setup(context, { ...base, initialSinglesFull: true });
  assert.deepEqual(await limited.ask("FAKE-17"), notRead("Cairn's allowance for single Linear requests is used up"));
  assert.equal(limited.linearCalls.length, 0);
  assert.deepEqual(await setup(context, { ...base, initialRateLimit: true }).ask("FAKE-17"), notRead("Linear's rate limit is reached"));
});

void test("a start check reads its ticket when polls have used their share", async (context) => {
  const run = setup(context, { tickets: { "FAKE-17": "completed" }, plans: {} });
  await run.ready;
  spendQuota(run.quota, "poll", 1_000);
  assert.deepEqual(withoutTicket(await run.ask("FAKE-17")), { kind: "finished" });
  assert.equal(run.linearCalls.filter((call) => call.name === "TicketByKey").length, 1);
});

void test("a start check names Cairn's own allowance when its share is used", async (context) => {
  const world: World = { tickets: { "FAKE-17": "completed" }, plans: {} };
  const limited = setup(context, world);
  await limited.ready;
  spendQuota(limited.quota, "single", 249);
  assert.deepEqual(await limited.ask("FAKE-17"), notRead("Cairn's allowance for single Linear requests is used up"));
});

void test("a start check names Linear's rate limit when Linear refuses a read", async (context) => {
  const world: World = { tickets: { "FAKE-17": "completed" }, plans: {} };
  const rateLimited = setup(context, world);
  await rateLimited.ready;
  world.ticketRateLimited = true;
  assert.deepEqual(await rateLimited.ask("FAKE-17"), notRead("Linear's rate limit is reached"));
});

void test("a refused earlier ticket names Linear's rate limit", async (context) => {
  const plan: Rows = [{ task: "1.1", ticket: "FAKE-18" }, { task: "1.2", ticket: "FAKE-17", dependsOn: ["1.1"] }];
  const run = setup(context, { tickets: { "FAKE-17": "unstarted", "FAKE-18": "completed" }, plans: { "board-plan": plan }, blockersRateLimited: true });
  assert.deepEqual(withoutTicket(await run.ask("FAKE-17")), notRead("Linear's rate limit is reached"));
});

void test("a refused earlier ticket names Cairn's allowance", async (context) => {
  const plan: Rows = [{ task: "1.1", ticket: "FAKE-18" }, { task: "1.2", ticket: "FAKE-17", dependsOn: ["1.1"] }];
  const run = setup(context, { tickets: { "FAKE-17": "unstarted", "FAKE-18": "completed" }, plans: { "board-plan": plan } });
  await run.ready;
  spendQuota(run.quota, "single", 248);
  assert.deepEqual(withoutTicket(await run.ask("FAKE-17")), notRead("Cairn's allowance for single Linear requests is used up"));
});

void test("a refused project link names Linear's rate limit", async (context) => {
  const run = setup(context, { tickets: { "FAKE-17": "unstarted" }, plans: { "board-plan": [] }, projectLinksRateLimited: true });
  assert.deepEqual(withoutTicket(await run.ask("FAKE-17")), notRead("Linear's rate limit is reached"));
});

void test("a refused unknown plan name names Linear's rate limit", async (context) => {
  const run = setup(context, { tickets: { "FAKE-17": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "FAKE-19" }] }, blockersRateLimited: true });
  assert.deepEqual(withoutTicket(await run.ask("FAKE-17")), notRead("Linear's rate limit is reached"));
});

void test("the answer follows the plan and Linear as they are now, not the stored copy", async (context) => {
  const chain: Rows = [{ task: "1.1", ticket: "CAI-1" }, { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] }];
  const rows: readonly (readonly [string, World, unknown, ("completed" | "started")?])[] = [
    ["an earlier ticket finished since the refresh", { tickets: { "CAI-1": "completed", "CAI-2": "unstarted" }, plans: { "board-plan": chain } }, { kind: "ready" }, "started"],
    ["an earlier ticket reopened since the refresh", { tickets: { "CAI-1": "started", "CAI-2": "unstarted" }, plans: { "board-plan": chain } }, waitsFor("CAI-1", "1.1")],
    ["a row added since the refresh", { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "2.1", ticket: "CAI-2" }] } }, { kind: "ready" }],
    ["a dependency added since the refresh", { tickets: { "CAI-2": "unstarted", "CAI-3": "backlog" }, plans: { "board-plan": [{ task: "1.2", ticket: "CAI-2", dependsOn: ["1.3"] }, { task: "1.3", ticket: "CAI-3" }] } }, waitsFor("CAI-3", "1.3")],
    ["a Keel link changed since the refresh", { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": chain, "new-plan": [{ task: "1.1", ticket: "CAI-2" }] }, boardLink: `${LINK}/new-plan` }, { kind: "ready" }],
    ["another project's Keel link changed since the refresh", { tickets: { "CAI-2": "unstarted", "CAI-3": "backlog" }, plans: { "board-plan": [], "other-plan": [],
      "new-plan": [{ task: "1.1", ticket: "CAI-3" }, { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] }] }, otherLinks: [`${LINK}/new-plan`] }, waitsFor("CAI-3", "1.1")],
    ["another project's Keel link removed since the refresh", { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [], "other-plan": chain }, otherLinks: [] }, { kind: "ready" }],
  ];
  for (const [name, world, expected, storedType] of rows) assert.deepEqual(withoutTicket(await setup(context, world, storedType).ask("CAI-2")), expected, name);
});

void test("each state of the ticket, its plan and its earlier tasks gives its own answer", async (context) => {
  const open = "unstarted";
  const one: Rows = [{ task: "1.1", ticket: "CAI-1" }, { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] }];
  const elsewhere: Rows = [{ task: "7.1", ticket: "CAI-7" }, { task: "7.2", ticket: "CAI-2", dependsOn: ["7.1"] }];
  const lone: Rows = [{ task: "1.1", ticket: "CAI-1" }];
  const rows: readonly (readonly [string, World, unknown])[] = [
    ["finished", { tickets: { "CAI-2": "completed" }, plans: {} }, { kind: "finished" }],
    ["started", { tickets: { "CAI-2": "started" }, plans: {} }, { kind: "already-started" }],
    ["a canceled earlier ticket is finished", { tickets: { "CAI-1": "canceled", "CAI-2": open }, plans: { "board-plan": one } }, { kind: "ready" }],
    ["an earlier task without a ticket", { tickets: { "CAI-2": open }, plans: { "board-plan": [{ task: "4.12", ticket: null }, { task: "5.1", ticket: "CAI-2", dependsOn: ["4.12"] }] } }, waitsFor(null, "4.12")],
    ["a ticked earlier task without a ticket", { tickets: { "CAI-2": open }, plans: { "board-plan": [{ task: "4.12", ticket: null, checked: true }, { task: "5.1", ticket: "CAI-2", dependsOn: ["4.12"] }] } }, { kind: "ready" }],
    ["the first open task in plan order", { tickets: { "CAI-1": open, "CAI-2": open, "CAI-3": open }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-1" }, { task: "1.2", ticket: "CAI-3" }, { task: "2.1", ticket: "CAI-2", dependsOn: ["1.2", "1.1"] }] } }, waitsFor("CAI-1", "1.1")],
    ["an open task before an outside event", { tickets: { "CAI-1": open, "CAI-2": open }, plans: { "board-plan": [one[0]!, { ...one[1]!, waitsFor: "a vendor reply" }] } }, waitsFor("CAI-1", "1.1")],
    ["an outside event alone", { tickets: { "CAI-1": "completed", "CAI-2": open }, plans: { "board-plan": [one[0]!, { ...one[1]!, waitsFor: "a vendor reply" }] } }, { kind: "waits-for-event", event: "a vendor reply", heldBy: "plan" }],
    ["an earlier ticket that cannot be read", { tickets: { "CAI-2": open }, plans: { "board-plan": one } }, notRead("Earlier ticket CAI-1 could not be read")],
    ["a rejected plan", { tickets: { "CAI-2": open }, plans: { "board-plan": [...one, { task: "1.3", ticket: "CAI-2" }] } }, notRead("Plan of board, acme/app openspec/changes/board-plan/tasks.md: keel-rejected:duplicate-ticket")],
    ["a missing plan names no ticket", { tickets: { "CAI-2": open }, plans: { "other-plan": [] } }, { kind: "ready" }],
    ["no plan holds it", { tickets: { "CAI-2": open }, plans: { "board-plan": lone, "other-plan": [] } }, { kind: "ready" }],
    ["no plan holds it, but one was not read", { tickets: { "CAI-2": open }, plans: { "board-plan": lone, "other-plan": "# Tasks\n" } }, notRead("Plan of other, acme/app openspec/changes/other-plan/tasks.md: keel-unavailable")],
    ["no plan holds it, but one has no known place", { tickets: { "CAI-2": open }, plans: { "board-plan": lone }, otherLinks: [`${LINK}`] }, notRead("Plan of other: its Keel link is not read or names no plan")],
    ["no plan holds it, but Linear did not give one's link", { tickets: { "CAI-2": open }, plans: { "board-plan": lone }, otherLinks: "refused" }, notRead("Plan of other: its Keel link is not read or names no plan")],
    ["no plan holds it, and another project is gone from Linear", { tickets: { "CAI-2": open }, plans: { "board-plan": lone }, otherLinks: "deleted" }, { kind: "ready" }],
    ["its plan names the key it had in another team", { tickets: { "CAI-1": open, "CAI-2": open }, plans: { "board-plan": [one[0]!, { ...one[1]!, ticket: "OLD-9" }] }, earlierKeys: ["OLD-9"] }, waitsFor("CAI-1", "1.1")],
    ["its plan names both its keys", { tickets: { "CAI-2": open }, plans: { "board-plan": [{ task: "1.1", ticket: "OLD-9" }, { task: "1.2", ticket: "CAI-2" }] }, earlierKeys: ["OLD-9"] }, notRead("Tasks 1.1 and 1.2 both name this ticket")],
    ["another project's plan holds it", { tickets: { "CAI-2": open, "CAI-7": open }, plans: { "board-plan": lone, "other-plan": elsewhere } }, waitsFor("CAI-7", "7.1")],
    ["two plans hold it, and a hold in either counts", { tickets: { "CAI-1": "completed", "CAI-2": open, "CAI-7": open }, plans: { "board-plan": one, "other-plan": elsewhere } }, waitsFor("CAI-7", "7.1")],
    ["its own project's plan decides when that is not the first on the board", { tickets: { "CAI-1": "completed", "CAI-2": other(open), "CAI-7": open }, plans: { "board-plan": one, "other-plan": elsewhere } }, waitsFor("CAI-7", "7.1")],
    ["no project", { tickets: { "CAI-2": { type: open, project: null } }, plans: { "board-plan": lone, "other-plan": [] } }, { kind: "no-project" }],
    ["no project, but a plan holds it", { tickets: { "CAI-1": "completed", "CAI-2": { type: open, project: null } }, plans: { "board-plan": one, "other-plan": [] } }, { kind: "ready" }],
    ["a project that is not on the board", { tickets: { "CAI-2": { type: open, project: "elsewhere" } }, plans: { "board-plan": lone, "other-plan": [] } }, { kind: "project-not-on-board" }],
    ["a project without a plan", { tickets: { "CAI-2": { type: open, project: "planless" } }, plans: { "board-plan": lone, "other-plan": [] } }, { kind: "ready" }],
    ["a ticket Linear does not have", { tickets: {}, plans: {} }, notRead("Linear has no such ticket")],
  ];
  for (const [name, world, expected] of rows) assert.deepEqual(withoutTicket(await setup(context, world).ask("CAI-2")), expected, name);
});

const blocked: Holds = { blockers: [["CAI-8", "started"], ["CAI-9", "completed"]] };
const waiting: Holds = { description: "**Waits for:** the signed form" };
const waitsForBlocker = { kind: "waits-for-blocker", blockers: ["CAI-8"] };
const waitsForForm = { kind: "waits-for-event", event: "the signed form", heldBy: "ticket" };
const planned: Rows = [{ task: "1.1", ticket: "CAI-1" }, { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] }];

void test("unknown plan names are read together only when needed", async (context) => {
  const asked = planned[1]!.ticket!;
  const plans = { "board-plan": [{ task: "1.1", ticket: "FAKE-101" }], "other-plan": [{ task: "2.1", ticket: "FAKE-102" }] };
  const world: World = { tickets: { [asked]: "unstarted", "FAKE-101": "unstarted", "FAKE-102": "unstarted" }, plans };
  for (const [name, change, expected, batches] of [
    ["other tickets", "other", { kind: "ready" }, [["FAKE-101", "FAKE-102"]]],
    ["missing tickets", "missing", { kind: "ready" }, [["FAKE-101", "FAKE-102"]]],
    ["missing ticket from an unknown team", "unknown-team", notRead("Plan of board, acme/app openspec/changes/board-plan/tasks.md: ticket not read"), [["GONE-101"]]],
    ["failed read", "failed", notRead("Plan of board, acme/app openspec/changes/board-plan/tasks.md: ticket not read"), [["FAKE-101", "FAKE-102"]]],
    ["thrown read", "throw", notRead("Plan of board, acme/app openspec/changes/board-plan/tasks.md: ticket not read"), [["FAKE-101", "FAKE-102"]]],
    ["same ticket", "same", { kind: "waits-for-event", event: "a key", heldBy: "plan" }, [["FAKE-101", "FAKE-102"]]],
    ["ticket held", "held", waitsForForm, []],
    ["ticket ready", "ready", { kind: "ready" }, []],
  ] as const) {
    await context.test(name, async (context) => {
      const current = change === "same" ? { ...world, plans: { ...plans, "board-plan": [{ ...plans["board-plan"][0]!, waitsFor: "a key" }] } }
        : change === "held" ? { ...world, holds: { [asked]: waiting } }
        : change === "unknown-team" ? { ...world, plans: { "board-plan": [{ task: "1.1", ticket: "GONE-101" }], "other-plan": [] } }
        : change === "ready" ? { ...world, plans: { ...plans, "board-plan": [{ task: "1.1", ticket: asked }] } } : world;
      const run = setup(context, current);
      const stored = run.store.outsideTickets("work");
      const original = run.driver.readTickets.bind(run.driver);
      const calls: string[][] = [];
      run.driver.readTickets = async (keys, signal) => {
        calls.push([...keys]);
        if (change === "throw") throw new Error("read failed");
        const result = await original(keys, signal);
        const reads = new Map(result.reads);
        if (change === "unknown-team") assert.deepEqual(reads.get("GONE-101"), { kind: "answered", ticket: null });
        for (const key of keys) {
          const entry = reads.get(key);
          if (change === "failed") reads.set(key, { kind: "failed", reason: "failed" });
          if (change === "missing") reads.set(key, { kind: "answered", ticket: null });
          if (change === "same" && key === "FAKE-101" && entry?.kind === "answered" && entry.ticket !== null) {
            reads.set(key, { kind: "answered", ticket: { ...entry.ticket, issueId: `uuid-${asked}` } });
          }
        }
        return { ...result, reads };
      };
      assert.deepEqual(withoutTicket(await run.ask(asked)), expected, name);
      assert.deepEqual(calls, batches, name);
      assert.deepEqual(run.store.outsideTickets("work"), stored, name);
    });
  }
});

void test("a ticket wait after metadata holds a planned task without waitsFor", async (context) => {
  const run = setup(context, {
    tickets: { "CAI-1": "completed", "CAI-2": "unstarted" },
    plans: { "board-plan": planned },
    holds: { "CAI-2": { description: "dedupe_key: verification\nSearched: existing issues\nWaits for: the signed form" } },
  });
  assert.deepEqual(withoutTicket(await run.ask("CAI-2")), waitsForForm);
});

void test("a planned ticket also waits for its open Linear blockers and the words its description starts with", async (context) => {
  const done = { "CAI-1": "completed", "CAI-2": "unstarted" };
  const rows: readonly (readonly [string, World, unknown])[] = [
    ["an open blocker", { tickets: done, plans: { "board-plan": planned }, holds: { "CAI-2": blocked } }, waitsForBlocker],
    ["a finished blocker", { tickets: done, plans: { "board-plan": planned }, holds: { "CAI-2": { blockers: [["CAI-9", "canceled"]] } } }, { kind: "ready" }],
    ["the description before a blocker", { tickets: done, plans: { "board-plan": planned }, holds: { "CAI-2": { ...waiting, ...blocked } } }, waitsForForm],
    ["an earlier task before the description", { tickets: { "CAI-1": "unstarted", "CAI-2": "unstarted" }, plans: { "board-plan": planned }, holds: { "CAI-2": waiting } }, waitsFor("CAI-1", "1.1")],
    ["a blocker while the own plan is unread", { tickets: done, plans: { "board-plan": "# Tasks\n" }, holds: { "CAI-2": blocked } }, waitsForBlocker],
    ["a ticket in triage", { tickets: { ...done, "CAI-2": "triage" }, plans: { "board-plan": planned }, holds: { "CAI-2": { ...waiting, ...blocked } } }, { kind: "ready" }],
  ];
  for (const [name, world, expected] of rows) assert.deepEqual(withoutTicket(await setup(context, world).ask("CAI-2")), expected, name);
});

void test("blockers past the first page are not read unless an open one is on the first", async (context) => {
  const rows: readonly (readonly [string, Holds, unknown])[] = [
    ["none open on the first page", { blockers: [["CAI-9", "completed"]], morePages: true }, notRead("Not all of the ticket's blockers could be read")],
    ["one open on the first page", { ...blocked, morePages: true }, waitsForBlocker],
  ];
  for (const [name, holds, expected] of rows) {
    const run = setup(context, { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] }, holds: { "CAI-2": holds } });
    assert.deepEqual(withoutTicket(await run.ask("CAI-2")), expected, name);
  }
});

void test("a ticket without a row is judged only when its project is on the board", async (context) => {
  const plans = { "board-plan": [], "other-plan": [] };
  const at = (project: Project | null, type = "unstarted") => ({ "CAI-2": { type, project } });
  const rows: readonly (readonly [string, World, unknown])[] = [
    ["ready in a project without a plan", { tickets: at("planless"), plans }, { kind: "ready" }],
    ["ready in a project with a plan", { tickets: at("board"), plans }, { kind: "ready" }],
    ["blocked on the board", { tickets: at("planless"), plans, holds: { "CAI-2": blocked } }, waitsForBlocker],
    ["waiting by its description", { tickets: at("board"), plans, holds: { "CAI-2": waiting } }, waitsForForm],
    ["blocked in a project off the board", { tickets: at("elsewhere"), plans, holds: { "CAI-2": blocked } }, { kind: "project-not-on-board" }],
    ["blocked without a project", { tickets: at(null), plans, holds: { "CAI-2": blocked } }, { kind: "no-project" }],
    ["in triage, with a plan", { tickets: at("board", "triage"), plans, holds: { "CAI-2": blocked } }, notInPlan],
    ["in triage, without a plan", { tickets: at("planless", "triage"), plans }, { kind: "project-has-no-plan" }],
    ["in triage, a broken link last known without a plan", { tickets: at("board", "triage"), plans: { "other-plan": [] }, boardLink: LINK, storedNoBoardPlan: true }, { kind: "project-has-no-plan" }],
    ["in triage, a broken link last known with a plan", { tickets: at("board", "triage"), plans: { "other-plan": [] }, boardLink: LINK, storedBoardEmpty: true }, notInPlan],
    ["in triage, a broken stored link keeps the last plan address", { tickets: at("board", "triage"), plans: { "other-plan": [] }, boardLink: LINK, storedBoardEmpty: true, storedBoardLinkUnreadable: true }, notInPlan],
    ["while its own plan is unread", { tickets: at("board"), plans: { "board-plan": "# Tasks\n" } }, notRead("Plan of board, acme/app openspec/changes/board-plan/tasks.md: keel-unavailable")],
    ["while another plan is unread", { tickets: at("board"), plans: { "board-plan": [], "other-plan": "# Tasks\n" } }, notRead("Plan of other, acme/app openspec/changes/other-plan/tasks.md: keel-unavailable")],
  ];
  for (const [name, world, expected] of rows) assert.deepEqual(withoutTicket(await setup(context, world).ask("CAI-2")), expected, name);
});

const brokenOtherPlan: Rows = [{ task: "1.1", ticket: "CAI-7" }, { task: "1.2", ticket: "CAI-7" }];
const otherPlanFailure = notRead("Plan of other, acme/app openspec/changes/other-plan/tasks.md: keel-rejected:duplicate-ticket");
const unplannedTicket = { "CAI-2": "unstarted" };
const unplannedWithBrokenOther = { "board-plan": [], "other-plan": brokenOtherPlan };
const brokenPlanCases: readonly (readonly [string, World, unknown])[] = [
  ["a malformed other plan last read without the ticket", { tickets: unplannedTicket, plans: unplannedWithBrokenOther, storedOther: ["CAI-3"] }, { kind: "ready" }],
  ["an unreadable other link last read without the ticket", { tickets: unplannedTicket, plans: { "board-plan": [] }, otherLinks: "refused", storedOther: ["CAI-3"] }, { kind: "ready" }],
  ["a malformed other plan last read with the ticket", { tickets: unplannedTicket, plans: unplannedWithBrokenOther, storedOther: ["CAI-2"] }, otherPlanFailure],
  ["a malformed other plan never read", { tickets: unplannedTicket, plans: unplannedWithBrokenOther }, otherPlanFailure],
  ["an open blocker beside a previously read malformed other plan", { tickets: unplannedTicket, plans: unplannedWithBrokenOther, storedOther: ["CAI-3"], holds: { "CAI-2": blocked } }, waitsForBlocker],
  ["a moved link points to a malformed plan never read", { tickets: unplannedTicket, plans: { "board-plan": [], "new-plan": brokenOtherPlan }, otherLinks: [`${LINK}/new-plan`], storedOther: ["CAI-3"] }, notRead("Plan of other, acme/app openspec/changes/new-plan/tasks.md: keel-rejected:duplicate-ticket")],
  ["a moved link returns to an accepted plan without the ticket", { tickets: unplannedTicket, plans: { "board-plan": [], "new-plan": brokenOtherPlan }, otherLinks: [`${LINK}/new-plan`], storedOther: ["CAI-2"], formerOther: "new-plan" }, { kind: "ready" }],
  ["a newly added link points to a malformed plan", { tickets: unplannedTicket, plans: { "board-plan": [], "new-plan": brokenOtherPlan }, otherLinks: [`${LINK}/new-plan`], storedNoOtherPlan: true }, notRead("Plan of other, acme/app openspec/changes/new-plan/tasks.md: keel-rejected:duplicate-ticket")],
  ["a failed link read after a project had no plan", { tickets: unplannedTicket, plans: { "board-plan": [] }, otherLinks: "refused", storedNoOtherPlan: true }, { kind: "ready" }],
  ["a missing ticket in the last accepted plan", { tickets: unplannedTicket, plans: unplannedWithBrokenOther, storedOther: ["CAI-999"] }, { kind: "ready" }],
];
for (const [name, world, expected] of brokenPlanCases) {
  void test(name, async (context) => assert.deepEqual(withoutTicket(await setup(context, world).ask("CAI-2")), expected));
}

void test("a ready answer needs every plan that names the ticket, and doubts an unread one only if it named it before", async (context) => {
  const own: Rows = [{ task: "1.1", ticket: "CAI-2" }];
  const open = { "CAI-2": "unstarted", "CAI-7": "unstarted" };
  const unreadOther = { "board-plan": own, "other-plan": "# Tasks\n" };
  const rows: readonly (readonly [string, World, unknown])[] = [
    ["both ready", { tickets: open, plans: { "board-plan": own, "other-plan": [{ task: "7.2", ticket: "CAI-2" }] } }, { kind: "ready" }],
    ["held in the other", { tickets: open, plans: { "board-plan": own, "other-plan": [{ task: "7.1", ticket: "CAI-7" }, { task: "7.2", ticket: "CAI-2", dependsOn: ["7.1"] }] } }, waitsFor("CAI-7", "7.1")],
    ["an unread plan that named it before an earlier address was read", { tickets: open, plans: unreadOther, storedOther: ["CAI-2"], formerOther: "former-plan" }, notRead("Plan of other, acme/app openspec/changes/other-plan/tasks.md: keel-unavailable")],
    ["a deleted project whose plan named it", { tickets: open, plans: { "board-plan": own }, storedOther: ["CAI-2"], otherLinks: "deleted" }, notRead("Plan of other: the project is deleted in Linear")],
    ["held in the other while its own plan is unread", { tickets: open, plans: { "board-plan": "# Tasks\n", "other-plan": [{ task: "7.1", ticket: "CAI-7" }, { task: "7.2", ticket: "CAI-2", dependsOn: ["7.1"] }] } }, waitsFor("CAI-7", "7.1")],
    ["a readable plan names the ticket only by issue ID", { tickets: open, plans: { "board-plan": [], "other-plan": [{ task: "7.1", ticket: "OLD-9", waitsFor: "a key" }] }, storedEarlierKeys: ["OLD-9"] }, { kind: "waits-for-event", event: "a key", heldBy: "plan" }],
  ];
  for (const [name, world, expected] of rows) assert.deepEqual(withoutTicket(await setup(context, world).ask("CAI-2")), expected, name);
});

void test("the ticket's own hold answers when the plans are slow or a read throws", async (context) => {
  const world: World = { tickets: { "CAI-1": "completed", "CAI-2": "unstarted" }, plans: { "board-plan": planned }, holds: { "CAI-2": waiting } };
  const slow = setup(context, world);
  const never = Promise.withResolvers<void>();
  slow.github.wait = never.promise;
  const asked = slow.ask("CAI-2");
  // The plans are asked only after the ticket is read.
  while (slow.plansAsked.length === 0) await new Promise((resolve) => setImmediate(resolve));
  slow.fireTimers();
  assert.deepEqual(withoutTicket(await asked), waitsForForm);
  never.resolve();
  const broken = setup(context, world);
  broken.driver.readTickets = () => Promise.reject(new Error("broken read"));
  assert.deepEqual([withoutTicket(await broken.ask("CAI-2")), broken.reported.length], [waitsForForm, 1]);
  const off = setup(context, { ...world, tickets: { "CAI-1": "completed", "CAI-2": { type: "unstarted", project: "elsewhere" } } });
  off.driver.readTickets = () => Promise.reject(new Error("broken read"));
  assert.deepEqual(withoutTicket(await off.ask("CAI-2")), waitsForForm);
});

function parityFixture(context: TestContext, ownPlan: string, otherPlan: string, otherKey: string | undefined, otherReadable: boolean) {
  const row: Rows = [{ task: "1.1", ticket: "CAI-2" }];
  const linkFailed = otherPlan.startsWith("link-");
  const projectDeleted = otherPlan.startsWith("deleted-");
  const plans = { "board-plan": ownPlan === "ready" ? row : ownPlan === "empty" ? [] : "# Tasks\n", "other-plan": otherReadable ? [{ task: "1.1", ticket: otherKey }] : "# Tasks\n", "new-plan": "# Tasks\n" };
  const storedOther = otherKey === undefined ? undefined : [otherKey];
  const run = setup(context, { tickets: { "CAI-1": "completed", ...unplannedTicket }, plans, storedOther, otherMembership: true,
    storedBoardNever: ownPlan === "never", storedBoardEmpty: ownPlan === "without" || ownPlan === "empty", storedEarlierKeys: otherPlan === "identity" || otherPlan === "id-ready" ? ["OLD-9"] : [],
    earlierKeys: otherPlan === "live-key" ? ["OLD-9"] : [], extraProjects: otherPlan === "abandoned" ? 1 : 0, abandonedMember: otherPlan === "abandoned",
    storedNoOtherPlan: otherPlan === "link-no-plan", otherLinks: linkFailed ? "refused" : projectDeleted ? "deleted" : otherPlan === "live-move" ? [`${LINK}/new-plan`] : undefined });
  return { run, linkFailed, projectDeleted };
}

function parityBoard(run: ReturnType<typeof setup>, ownPlan: string, otherPlan: string, otherReadable: boolean, linkFailed: boolean, projectDeleted: boolean) {
  const ownItem = run.store.listItems().find(({ words }) => words === "board")!;
  const otherItem = run.store.listItems().find(({ words }) => words === "other")!;
  if (linkFailed || projectDeleted) {
    const refresh = run.store.beginRefresh(otherItem.projectRef, { role: "project" }, NOW.toISOString(), otherItem.itemId);
    if (refresh.kind !== "begun") return assert.fail(refresh.kind);
    run.store.commitRefresh(refresh.ticket, projectDeleted ? { outcome: "absent", readAt: NOW.toISOString(), sourceChangedAt: null }
      : { outcome: "failed", readAt: NOW.toISOString(), failure: "failed" });
  }
  for (const [item, change, failed] of [[ownItem, "board-plan", ownPlan !== "ready" && ownPlan !== "empty"], [otherItem, "other-plan", !otherReadable && !linkFailed && !projectDeleted && otherPlan !== "live-move"]] as const) {
    if (!failed) continue;
    const refresh = run.store.beginRefresh(item.projectRef, { role: "keel", ...source(change) }, NOW.toISOString(), item.itemId);
    if (refresh.kind !== "begun") return assert.fail(refresh.kind);
    run.store.commitRefresh(refresh.ticket, { outcome: "failed", readAt: NOW.toISOString(), failure: "keel-unavailable" });
  }
  const evidenceOf = (item: typeof ownItem) => ({ project: run.store.listObservations("project", item.projectRef), membership: run.store.listObservations("membership", item.projectRef),
    keel: run.store.listObservations("keel", item.projectRef), links: [], merges: [] });
  const { inputs } = loadBoardFacts(ownItem, { store: run.store, evidenceOf, hasTeam: () => true, fleet: undefined, questions: [], starts: undefined,
    sessions: { sessionsOf: () => ({ kind: "read", sessions: [] }) }, staleAfterMs: () => null, now: NOW.getTime(), startedAt: NOW.getTime() });
  return inputs;
}

async function checkUnplannedVerdicts(context: TestContext) {
  const rows: readonly (readonly [Holds, ReadinessVerdict, unknown])[] = [
    [{}, { kind: "ready" }, { kind: "ready" }],
    [blocked, { kind: "held", by: "blocker", blockers: ["CAI-8"] }, waitsForBlocker],
    [waiting, { kind: "held", by: "description", wait: "the signed form" }, waitsForForm],
  ];
  for (const [holds, board, answer] of rows) {
    const run = setup(context, { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [], "other-plan": [] }, holds: { "CAI-2": holds } });
    assert.deepEqual(withoutTicket(await run.ask("CAI-2")), answer);
    // The board's own read and its own judging of a ticket without a row.
    const read = (await run.driver.readTickets(["CAI-2"], new AbortController().signal)).reads.get("CAI-2");
    if (read?.kind !== "answered" || read.ticket === null) assert.fail("no ticket");
    const item = run.store.listItems().find(({ words }) => words === "board")!;
    const member = { issueRef: { connectionId: "work", externalId: read.ticket.issueId }, identifier: read.ticket.key,
      blockedBy: outsideBlockerSnapshots("work", read.ticket.blockedBy!), descriptionWait: read.ticket.descriptionWait };
    const { verdictOf } = ticketVerdicts({ item, evidence: { membership: run.store.listObservations("membership", item.projectRef) },
      keel: NO_PLAN, present: [member as never], placed: { tracked: new Map(), outside: new Set() }, planned: new Map(), answered: new Map(), outside: new Map(),
      blockerState: ({ identifier, category }) => ({ open: isOpen(category), identifier, category }), holderIsCurrent: () => true });
    assert.deepEqual(verdictOf(ownName(member as never)), board);
  }
}

async function parityResult(run: ReturnType<typeof setup>, inputs: ReturnType<typeof parityBoard>, ownPlan: string, otherPlan: string, boardAnswer: string) {
  const boardPlan = inputs.find(({ key }) => key === "CAI-2")?.plan;
  assert.ok(boardPlan !== undefined, `${ownPlan}, ${otherPlan}`);
  const answer = await run.ask("CAI-2") as MayStartAnswer;
  if (ownPlan === "never" && otherPlan === "ready") assert.deepEqual(withoutTicket(answer), notRead("Plan of board, acme/app openspec/changes/board-plan/tasks.md: keel-unavailable"));
  if (ownPlan === "empty" && otherPlan === "read-unknown") assert.deepEqual(withoutTicket(answer), { kind: "ready" });
  const result = [ownPlan, otherPlan, "doubt" in boardPlan ? "not-read" : "ready", answer.kind];

  const hasFreshDifference = ownPlan === "without" || ownPlan === "empty";
  const mayStartAnswer = ["live-key", "unknown", "read-unknown"].includes(otherPlan) && hasFreshDifference ? "ready" : otherPlan === "live-move" && hasFreshDifference ? "not-read" : boardAnswer;
  return { result, expected: [ownPlan, otherPlan, boardAnswer, mayStartAnswer] };
}

void test("the board and may-start judge the same ticket alike", async (context) => {
  await checkUnplannedVerdicts(context);
  const ownPlans = ["ready", "never", "named", "without", "empty"] as const;
  const otherPlans = [
    ["ready", "CAI-2", true], ["never", undefined, false], ["named", "CAI-2", false], ["without", "CAI-3", false],
    ["unknown", "CAI-999", false], ["identity", "OLD-9", false], ["abandoned", "OLD-7", false],
    ["read-unknown", "CAI-999", true], ["id-ready", "OLD-9", true], ["live-key", "OLD-9", true],
    ["link-no-plan", undefined, false],
    ["link-named", "CAI-2", false], ["link-without", "CAI-3", false], ["link-never", undefined, false],
    ["deleted-named", "CAI-2", false], ["deleted-without", "CAI-3", false], ["deleted-never", undefined, false],
    ["live-move", "CAI-3", false],
  ] as const;
  const expected = [
    ["ready", "ready", "not-read", "ready", "ready", "not-read", "ready", "ready", "ready", "ready", "ready", "not-read", "ready", "ready", "not-read", "ready", "ready", "ready"],
    ["not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read"],
    ["not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read", "not-read"],
    ["ready", "not-read", "not-read", "ready", "not-read", "not-read", "ready", "not-read", "ready", "not-read", "ready", "not-read", "ready", "not-read", "not-read", "ready", "ready", "ready"],
    ["ready", "not-read", "not-read", "ready", "not-read", "not-read", "ready", "not-read", "ready", "not-read", "ready", "not-read", "ready", "not-read", "not-read", "ready", "ready", "ready"],
  ];
  const results: unknown[] = [];
  const expectedResults: unknown[] = [];
  for (const [ownIndex, ownPlan] of ownPlans.entries()) for (const [otherIndex, [otherPlan, otherKey, otherReadable]] of otherPlans.entries()) {
    const { run, linkFailed, projectDeleted } = parityFixture(context, ownPlan, otherPlan, otherKey, otherReadable);
    const inputs = parityBoard(run, ownPlan, otherPlan, otherReadable, linkFailed, projectDeleted);
    const comparison = await parityResult(run, inputs, ownPlan, otherPlan, expected[ownIndex]![otherIndex]!);
    results.push(comparison.result);
    expectedResults.push(comparison.expected);
  }
  assert.deepEqual(results, expectedResults);
});

void test("one question asks for the ticket, one plan and its earlier tickets twenty-five to a request, and stores nothing", async (context) => {
  const earlier = Array.from({ length: 27 }, (_, index) => ({ task: `1.${index + 1}`, ticket: `CAI-${index + 10}` }));
  const run = setup(context, { tickets: { "CAI-2": "backlog", ...Object.fromEntries(earlier.map(({ ticket }) => [ticket, "completed"])) },
    plans: { "board-plan": [...earlier, { task: "2.1", ticket: "CAI-2", dependsOn: earlier.map(({ task }) => task) }] } });
  const kept = () => run.store.listItems().map((item) => (["project", "membership", "keel"] as const).map((role) => run.store.listObservations(role, item.projectRef)));
  const before = kept();
  assert.deepEqual(withoutTicket(await run.ask("CAI-2")), { kind: "ready" });
  assert.deepEqual([run.linearCalls.map(({ name, variables }) => `${name} ${Object.keys(variables).length}`), run.plansAsked], [["TicketByKey 1", "IssueTickets 25", "IssueTickets 2", "ProjectLinks 2"], [["board-plan"], ["other-plan"]]]);
  assert.deepEqual([kept(), run.store.outsideTickets("work").size], [before, 0]);
  const wide = setup(context, { tickets: { "CAI-2": "backlog" }, plans: { "board-plan": [], "other-plan": [] }, extraProjects: 9 });
  assert.deepEqual(withoutTicket(await wide.ask("CAI-2")), { kind: "ready" });
  assert.deepEqual([wide.linearCalls.map(({ name, variables }) => `${name} ${Object.keys(variables).length}`), wide.plansAsked], [["TicketByKey 1", "ProjectLinks 10", "ProjectLinks 1"], [["board-plan"], ["other-plan"]]]);
});

void test("a slow read ends as not read at the limit and frees its slot, and a question past the bound is told the host is busy", async (context) => {
  const run = setup(context, { tickets: { "CAI-2": "backlog" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] } });
  const never = Promise.withResolvers<void>();
  run.github.wait = never.promise;
  const waiting = Array.from({ length: 4 }, () => run.ask("CAI-2"));
  assert.equal(await run.ask("CAI-2"), "busy");
  run.fireTimers();
  assert.deepEqual(await Promise.all(waiting).then((answers) => answers.map(withoutTicket)), waiting.map(() => notRead("Host ran out of time")));
  assert.deepEqual(new Set(run.delays), new Set([10_000]));
  // The four reads have still not ended: the slots come free with their answers.
  assert.deepEqual(await run.ask("CAI-3"), notRead("Linear has no such ticket"));
  never.resolve();
});

const liftOf = (ticket: string, ...reasons: StopReason[]): Lift => ({ id: "lift-1", by: "operator", subject: { kind: "start", connectionId: "work", issueId: `uuid-${ticket}` },
  ticket, why: "x", at: NOW.toISOString(), reasons: reasons.map((reason) => ({ reason, text: "" })) });
const ownBlocker = liftOf("CAI-2", { kind: "blocker", connectionId: "work", issueId: "uuid-CAI-8" });
const lifted = { kind: "ready", lifted: { id: "lift-1", by: "operator" } };

void test("may-start counts a lifted reason as done and still judges every other plan", async (context) => {
  const tickets = { "CAI-1": "unstarted", "CAI-2": "unstarted", "CAI-7": "unstarted" };
  const own: Rows = [{ task: "1.1", ticket: "CAI-2" }];
  const holds = { "CAI-2": blocked };
  const task = liftOf("CAI-2", { kind: "plan-task", repository: "acme/app", change: "board-plan", task: "1.1", ticket: "CAI-1" });
  const rows: readonly (readonly [string, World, unknown])[] = [
    ["the blocker lifted", { tickets, plans: { "board-plan": own }, holds, lifts: [ownBlocker] }, lifted],
    ["another plan still holds", { tickets, plans: { "board-plan": own, "other-plan": [{ task: "7.1", ticket: "CAI-7" }, { task: "7.2", ticket: "CAI-2", dependsOn: ["7.1"] }] }, holds, lifts: [ownBlocker] }, waitsFor("CAI-7", "7.1")],
    ["another plan unread", { tickets, plans: { "board-plan": own, "other-plan": "# Tasks\n" }, holds, storedOther: ["CAI-2"], lifts: [ownBlocker] }, notRead("Plan of other, acme/app openspec/changes/other-plan/tasks.md: keel-unavailable")],
    ["its own plan task lifted", { tickets, plans: { "board-plan": planned }, lifts: [task] }, lifted],
    ["a description wait lifted", { tickets, plans: { "board-plan": own }, holds: { "CAI-2": waiting }, lifts: [liftOf("CAI-2", { kind: "wait", where: "description", words: "the signed form" })] }, lifted],
    ["a plan wait lifted", { tickets, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2", waitsFor: "a key" }] }, lifts: [liftOf("CAI-2", { kind: "wait", where: "plan", repository: "acme/app", change: "board-plan", task: "1.1", words: "a key" })] }, lifted],
    ["the lifts can't be read", { tickets, plans: { "board-plan": own }, holds, lifts: "broken" }, waitsForBlocker],
  ];
  for (const [name, world, expected] of rows) assert.deepEqual(withoutTicket(await setup(context, world).ask("CAI-2")), expected, name);
});

void test("may-start reads a ticket's reasons again only for a lift of that ticket", async (context) => {
  const world: World = { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] }, holds: { "CAI-2": blocked } };
  const reads = async (lifts: readonly Lift[]) => {
    const run = setup(context, { ...world, lifts });
    await run.ask("CAI-2");
    return run.linearCalls.filter(({ name }) => name === "TicketByKey").length;
  };
  assert.deepEqual([await reads([]), await reads([liftOf("CAI-3", ...ownBlocker.reasons.map(({ reason }) => reason))]), await reads([ownBlocker])], [1, 1, 2]);
});

void test("a lifted blocker on the first page never hides an open one on a later page", async (context) => {
  const holds = { "CAI-2": { ...blocked, morePages: true, later: [["CAI-5", "started"] as const] } };
  const run = setup(context, { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] }, holds, lifts: [ownBlocker] });
  assert.deepEqual(withoutTicket(await run.ask("CAI-2")), { kind: "waits-for-blocker", blockers: ["CAI-5"] });
});

void test("a slow read of the lifted ticket's reasons leaves time to name the blocker that was not lifted", async (context) => {
  const holds = { "CAI-2": { blockers: [["CAI-8", "started"], ["CAI-5", "started"]] as const } };
  const run = setup(context, { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] }, holds, lifts: [ownBlocker] });
  const never = Promise.withResolvers<void>();
  run.github.wait = never.promise;
  const asked = run.ask("CAI-2");
  while (run.plansAsked.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(run.delays, [10_000, 5_000]);
  run.fireShortest();
  // Turns of the event loop, so the read of the lifted reasons returns before the whole answer's time ends.
  for (let turn = 0; turn < 100; turn++) await new Promise((resolve) => setImmediate(resolve));
  run.fireTimers();
  assert.deepEqual(withoutTicket(await asked), { kind: "waits-for-blocker", blockers: ["CAI-5"] });
  never.resolve();
});

const planWait = { kind: "wait", where: "plan", repository: "acme/app", change: "board-plan", task: "1.1", words: "a key" } as const;

void test("a triage ticket with a lifted plan wait still names a new blocker", async (context) => {
  const world: World = { tickets: { "CAI-2": "triage" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2", waitsFor: "a key" }] },
    holds: { "CAI-2": blocked } };
  assert.equal((await setup(context, world).ask("CAI-2") as MayStartAnswer).kind, "waits-for-event");
  assert.deepEqual(withoutTicket(await setup(context, { ...world, lifts: [liftOf("CAI-2", planWait)] }).ask("CAI-2")), notRead("Blocked by CAI-8"));
});

void test("a lift does not hide a wait in the ticket's own project off the board", async (context) => {
  const world: World = { tickets: { "CAI-2": { type: "triage", project: "elsewhere" } },
    plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }], "elsewhere-plan": [{ task: "1.1", ticket: "CAI-2", waitsFor: "a key" }] },
    holds: { "CAI-2": waiting } };
  const lift = liftOf("CAI-2", { kind: "wait", where: "description", words: "the signed form" });
  assert.deepEqual(withoutTicket(await setup(context, world).ask("CAI-2")), { kind: "ready" });
  assert.deepEqual(withoutTicket(await setup(context, { ...world, lifts: [lift] }).ask("CAI-2")), notRead("Waits for: a key"));
});

void test("may-start cannot verify a lift when the full blocker read is rate limited", async (context) => {
  const run = setup(context, { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [] },
    holds: { "CAI-2": blocked }, lifts: [ownBlocker], blockersRateLimited: true });
  assert.deepEqual(withoutTicket(await run.ask("CAI-2")), notRead("What was lifted could not be checked"));
});

void test("may-start cannot verify a plan lift when its fresh plan read runs out of time", async (context) => {
  const world: World = { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2", waitsFor: "a key" }] } };
  const run = setup(context, world);
  assert.deepEqual(withoutTicket(await run.ask("CAI-2")), { kind: "waits-for-event", event: "a key", heldBy: "plan" });
  world.lifts = [liftOf("CAI-2", planWait)];
  const blockersRead = Promise.withResolvers<void>();
  const readTickets = run.driver.readTickets.bind(run.driver);
  context.mock.method(run.driver, "readTickets", async (...args: Parameters<typeof readTickets>) => {
    const answer = await readTickets(...args);
    blockersRead.resolve();
    return answer;
  });
  const reading = Promise.withResolvers<void>();
  run.github.waitForAbort = () => {
    delete run.github.waitForAbort;
    reading.resolve();
  };
  const asked = run.ask("CAI-2");
  await Promise.all([reading.promise, blockersRead.promise]);
  await new Promise((resolve) => setImmediate(resolve));
  run.fireShortest();
  assert.deepEqual(withoutTicket(await asked), notRead("What was lifted could not be checked"));
});

void test("may-start returns a distinct cached decision hold within its existing time budget", async context => {
  const world: World = { tickets: { "CAI-2": "started" }, plans: {}, decision: {
    kind: "design-decision", decisionId: "proxy", line: "Use the direct API", evidenceHash: "proof", holds: true,
  } };
  const run = setup(context, world);
  assert.deepEqual(withoutTicket(await run.ask("CAI-2")), { kind: "design-decision",
    message: "CAI-2 can't start yet: Against decision proxy: Use the direct API. Change the ticket or bring the proposed change to the operator." });
  assert.deepEqual([run.delays, run.plansAsked], [[10_000], []]);
  world.lifts = "broken";
  assert.deepEqual(withoutTicket(await run.ask("CAI-2")), notRead("Design decision stops could not be checked"));
});

void test("may-start carries ticket facts from the same read and omits them when the ticket was not read", async (context) => {
  const sampleLabels = [["standard", "Complexity"], ["bug", null]] as const;
  const expectedLabels = [{ name: "bug", group: null }, { name: "standard", group: "Complexity" }];
  const cases: readonly Readonly<{ name: string; world: World; key: string; expected: MayStartAnswer; singlesFull?: boolean }>[] = [
    { name: "ticket without a project", key: "CAI-2",
      world: { tickets: { "CAI-2": { type: "unstarted", project: null } }, plans: { "board-plan": [], "other-plan": [] }, holds: { "CAI-2": { labels: sampleLabels } } },
      expected: { kind: "no-project", ticketFacts: { key: "CAI-2", project: null, stateType: "unstarted", labels: expectedLabels, labelsIncomplete: false, blockers: [], blockersIncomplete: false } } },
    { name: "blockers on more than one page with none open on the first", key: "CAI-2",
      world: { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] }, holds: { "CAI-2": { blockers: [["CAI-9", "completed"]], morePages: true, labels: sampleLabels } } },
      expected: { kind: "not-read", reason: "Not all of the ticket's blockers could be read", ticketFacts: { key: "CAI-2", project: "board", stateType: "unstarted", labels: expectedLabels, labelsIncomplete: false, blockers: [{ key: "CAI-9", stateType: "completed" }], blockersIncomplete: true } } },
    { name: "blockers on more than one page with an open blocker on the first", key: "CAI-2",
      world: { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] }, holds: { "CAI-2": { ...blocked, morePages: true, labels: sampleLabels, labelsMorePages: true } } },
      expected: { kind: "waits-for-blocker", blockers: ["CAI-8"], ticketFacts: { key: "CAI-2", project: "board", stateType: "unstarted", labels: expectedLabels, labelsIncomplete: true, blockers: [{ key: "CAI-8", stateType: "started" }, { key: "CAI-9", stateType: "completed" }], blockersIncomplete: true } } },
    { name: "ticket not found", key: "CAI-2",
      world: { tickets: {}, plans: {} },
      expected: notRead("Linear has no such ticket") },
    { name: "plan unreadable while ticket is readable", key: "CAI-2",
      world: { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": "# Tasks\n" }, holds: { "CAI-2": { labels: sampleLabels } } },
      expected: { kind: "not-read", reason: "Plan of board, acme/app openspec/changes/board-plan/tasks.md: keel-unavailable", ticketFacts: { key: "CAI-2", project: "board", stateType: "unstarted", labels: expectedLabels, labelsIncomplete: false, blockers: [], blockersIncomplete: false } } },
    { name: "plan unreadable replaced by the ticket's own hold", key: "CAI-2",
      world: { tickets: { "CAI-2": "unstarted" }, plans: { "board-plan": "# Tasks\n" }, holds: { "CAI-2": { ...blocked, labels: sampleLabels } } },
      expected: { kind: "waits-for-blocker", blockers: ["CAI-8"], ticketFacts: { key: "CAI-2", project: "board", stateType: "unstarted", labels: expectedLabels, labelsIncomplete: false, blockers: [{ key: "CAI-8", stateType: "started" }, { key: "CAI-9", stateType: "completed" }], blockersIncomplete: false } } },
    { name: "single-request allowance used up", key: "FAKE-17", singlesFull: true,
      world: { tickets: { "FAKE-17": "unstarted" }, plans: {} },
      expected: notRead("Cairn's allowance for single Linear requests is used up") },
  ];
  for (const row of cases) {
    const run = setup(context, row.world);
    await run.ready;
    if (row.singlesFull) spendQuota(run.quota, "single", 249);
    const result = await run.ask(row.key);
    assert.deepEqual(result, row.expected, row.name);
    if (row.expected.ticketFacts === undefined) assert.equal("ticketFacts" in result, false, row.name);
    else assert.equal(run.linearCalls.filter(({ name }) => name === "TicketByKey").length, 1, row.name);
  }
});

void test("CAI-8406: a start check whose ticket link page two fails is not read, never ready or no plan", async (context) => {
  const run = setup(context, { tickets: { "CAI-2": { type: "unstarted", project: "board" } }, plans: { "board-plan": [{ task: "1.1", ticket: "CAI-2" }] },
    storedNoBoardPlan: true, ticketLinkSecondPageFails: true });
  await run.ready;
  const result = await run.ask("CAI-2");
  assert.deepEqual(result, { kind: "not-read", reason: "Linear could not be read" });
  assert.equal("ticketFacts" in result, false, "the ticket was not read, so no facts are carried");
});
