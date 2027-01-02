import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { classifyTransition, type SourceSnapshot } from "@cairn/contract/tracked-work";
import { GITHUB_HOST, LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import { LinearDriver } from "../src/tracked-work-linear.ts";
import { DESCRIPTION_WAIT_EMPTY, parseDescriptionWait } from "../src/tracked-work-readiness.ts";
import { keyFileSource } from "../src/tracked-work-linear-connections.ts";
import { REQUEST_TIMEOUT_MS } from "../src/tracked-work-limits.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { leavesContentUnquestioned, HOURLY_REQUEST_BUDGET, LinearQuota, type LinearSingleKind, type Spend } from "../src/tracked-work-linear-quota.ts";
import type { MembershipBaseline, MembershipRead } from "../src/tracked-work-drivers.ts";
import { PROJECT_UUID, captured, classCaptured, classLabel, fakeLinear, issue, move, notFound, type Call, type Source } from "./tracked-work-linear-fake.mts";

const directory = mkdtempSync(join(tmpdir(), "tracked-work-linear-"));
after(() => rmSync(directory, { recursive: true, force: true }));
const tokenPath = join(directory, "linear.key");
writeFileSync(tokenPath, "  lin_api_fixture\n", { mode: 0o600 });

type Options = Readonly<{ reviewStates?: Record<string, string[]>; now?: () => Date; path?: string; requestBudget?: number; pageSize?: number; attachmentPageSize?: number; quota?: LinearQuota }>;

function linear(source: Source, options: Options = {}) {
  const fake = fakeLinear(source);
  const now = options.now ?? (() => new Date("2026-12-05T12:00:00.000Z"));
  const driver = new LinearDriver({
    connectionId: "linear-work",
    connection: { reviewStates: options.reviewStates ?? {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 },
    keySource: keyFileSource(options.path ?? tokenPath),
    fetchRequest: fake.fetchRequest,
    now,
    pageSize: options.pageSize ?? 2,
    attachmentPageSize: options.attachmentPageSize ?? 2,
    ...options.requestBudget === undefined ? {} : { requestBudget: options.requestBudget },
    quota: options.quota ?? new LinearQuota(now),
  });
  return {
    driver,
    calls: fake.calls,
    openRound: () => driver.openRound(),
    read: (baseline?: MembershipBaseline, signal = new AbortController().signal) => driver.readMembership("project-1", signal, baseline),
    links: (ids: readonly string[]) => driver.readLinks(ids, new AbortController().signal),
    initiative: () => driver.readInitiative("a1b2c3d4e5f6", new AbortController().signal),
    teamKeys: () => driver.readTeamKeys(new AbortController().signal),
    workflowTeams: (project = "project-1") => driver.readWorkflowTeams(project, new AbortController().signal),
    ticket: (key: string) => driver.readTicket(key, new AbortController().signal),
    tickets: (keys: readonly string[], signal = new AbortController().signal) => driver.readTickets(keys, signal),
    descriptions: (ids: readonly string[]) => driver.readDescriptions(ids, new AbortController().signal),
    webhook: () => driver.readWebhook("webhook-1", new AbortController().signal),
  };
}

type Present = Extract<SourceSnapshot<"membership">["members"][number], { presence: "present" }>;

function members(read: MembershipRead) {
  assert.equal(read.membership.outcome, "read", JSON.stringify(read.membership));
  return read.membership.outcome === "read" ? read.membership.snapshot.members : [];
}

function present(read: MembershipRead, id: string): Present {
  const member = members(read).find((candidate) => candidate.issueRef.externalId === id);
  return member?.presence === "present" ? member : assert.fail(`${id} is not present`);
}

const failure = (read: MembershipRead) => read.membership.outcome === "failed" ? read.membership.failure : read.membership.outcome;

void test("workflow status names are read for every project team", async () => {
  const pageInfo = { hasNextPage: false, endCursor: null };
  const { workflowTeams, read, openRound, calls } = linear({ issues: [], respond: (call) => {
    if (call.name === "ProjectWorkflowTeams") return { data: { project: { teams: { nodes: [{ id: "one", name: "One" }, { id: "two", name: "Two" }], pageInfo } } } };
    if (call.name === "WorkspaceStates") return { data: { workflowStates: { nodes: [{ id: "state-one", name: "Awaiting deploy", team: { id: "one" } }, { id: "state-two", name: "Awaiting proof", team: { id: "two" } },
      { id: "state-other", name: "Other", team: { id: "outside" } }], pageInfo } } };
    return undefined;
  } }, { reviewStates: { one: ["state-one"] } });
  const close = openRound();
  assert.equal((await read()).membership.outcome, "read");
  const { result, cost } = await workflowTeams();
  await workflowTeams("project-2");
  close();
  assert.equal(calls.filter((call) => call.name === "WorkspaceStates").length, 1);
  assert.equal(cost.requests, 1);
  assert.deepEqual(result.outcome === "read" ? result.snapshot.teams : result, [
    { id: "one", name: "One", states: ["Awaiting deploy"] }, { id: "two", name: "Two", states: ["Awaiting proof"] },
  ]);
});

void test("the captured Tracked work board read stores all 21 members once with their names, keeping only blocking relations", async () => {
  // The capture predates the project query requesting the project's id and links, which Linear returns when asked.
  // It also predates the issues' label IDs and the class label query, which the fake answers.
  const withLabels = (issues: { nodes: object[] }) => ({ ...issues, nodes: issues.nodes.map((node) => ({ ...node, labelIds: [] })) });
  const withProjectId = (body: { data?: Record<string, unknown> }) => {
    if (body.data === undefined) return body;
    if ("project" in body.data) {
      const project = body.data.project as { issues: { nodes: object[] } };
      return { ...body, data: { ...body.data, project: { ...project, id: PROJECT_UUID, externalLinks: { nodes: [] }, issues: withLabels(project.issues) } } };
    }
    return { ...body, data: Object.fromEntries(Object.entries(body.data).map(([alias, entry]) =>
      [alias, typeof entry === "object" && entry !== null ? { description: null, ...entry } : entry])) };
  };
  const replies = (call: { name: string }, count: number) => call.name === "ClassLabels" ? undefined
    : withProjectId((captured[`${call.name}${count}`] as { body: { data?: Record<string, unknown> } }).body);
  const { read } = linear({ issues: [], respond: replies });
  const result = await read();
  const stored = members(result);
  assert.equal(new Set(stored.map((member) => member.issueRef.externalId)).size, 21);
  assert.equal(stored.length, 21);
  const blockers = stored.flatMap((member) => member.presence === "present" ? member.blockedBy : []);
  assert.equal(blockers.length, 23);
  const member = present(result, "cad50425-805a-4949-ae83-6bc8afd593d4");
  assert.deepEqual(member.blockedBy.map((blocker) => [blocker.identifier, blocker.category, blocker.stateName]),
    [["CAI-5370", "started", "In Progress"], ["CAI-5376", "backlog", "Backlog"]]);
  assert.deepEqual([member.title, member.url, member.workflowStateName], [
    "Linear link read, part two: completed members' PR links are read into their own scoped observations",
    "https://linear.app/cairn-workspace/issue/CAI-5377/linear-link-read-part-two-completed-members-pr-links-are-read-into", "Backlog"]);
  assert.deepEqual(result.project.outcome === "read" && result.project.snapshot,
    { name: "Tracked work board", url: "https://linear.app/cairn-workspace/project/tracked-work-board-086501ad86e9", keelSource: null });
});

void test("an archived completed member is listed in creation order with its completion time", async () => {
  const done = issue("done", "completed", { completedAt: "2026-12-01T09:00:00.000Z" });
  const { read, calls } = linear({ issues: [issue("open"), done], archived: new Set(["done"]) });
  const result = await read();
  assert.equal(present(result, "done").completedAt, "2026-12-01T09:00:00.000Z");
  assert.match(calls[0]!.query, /orderBy: createdAt/u);
});

void test("an overlapping or failing later issue page, or an access error on an issue, fails the membership read without storing an issue twice or as absent, while the project stays read", async () => {
  for (const [issues, respond, reason] of [[[issue("a"), issue("b"), issue("b")], () => undefined, "duplicate-issue"],
    [[issue("a"), issue("b"), issue("b")], (call: Call) => call.variables.after === "2" ? { errors: [{ message: "boom" }], data: null } : undefined, "source-error"],
    [[issue("a")], (call: Call) => call.name === "IssueDetails" ? { errors: [{ ...notFound("issue0"), extensions: { code: "FORBIDDEN" } }], data: null } : undefined, "source-error"]] as const) {
    assert.deepEqual(await linear({ issues, respond }).read().then((result) => [result.project.outcome, failure(result)]), ["read", reason]);
  }
});

void test("a missing issue beside a healthy sibling is absent while the sibling is still read", async () => {
  const blocker = { type: "blocks", issue: { id: "x", identifier: "CAI-x", state: { type: "started", name: "In Progress" } } };
  const { read, calls } = linear({ issues: [issue("a"), issue("b")], details: { a: { relations: [blocker] }, b: "missing" } });
  const result = await read();
  assert.deepEqual(present(result, "a").blockedBy.map((entry) => entry.identifier), ["CAI-x"]);
  assert.deepEqual(members(result).find((member) => member.issueRef.externalId === "b"), { issueRef: { connectionId: "linear-work", externalId: "b" }, presence: "absent" });
  assert.deepEqual(calls.map((call) => call.name), ["ProjectIssues", "ClassLabels", "IssueDetails", "IssueDetails", "IssueDetails"]);
});

void test("a missing project records project and membership absent and asks nothing more", async () => {
  const { read, calls } = linear({ issues: [], respond: () => captured.missingProject });
  const result = await read();
  assert.deepEqual([result.project.outcome, result.membership.outcome], ["absent", "absent"]);
  assert.equal(calls.length, 1);
});

/** The read as the store would hold it, with a completion stamped on each completed member. */
function baselineOf(read: MembershipRead, reusable = true): MembershipBaseline {
  return { reusable, members: members(read).map((member) => member.presence === "absent" ? member
    : { ...member, completion: member.completedAt === null ? null : { sourceChangedAt: member.completedAt, sequence: 1, startedAt: "2026-12-05T11:00:00.000Z" } }) };
}

const askedIds = (calls: readonly Call[], name: string) => calls.filter((call) => call.name === name)
  .flatMap((call) => Object.entries(call.variables).filter(([key]) => /^id\d+$/u.test(key)).map(([, id]) => String(id)));

void test("a read with a baseline stores what a full read stores, reading in detail only new, re-added and changed issues", async (context) => {
  const team = String((issue("x").team as { id: string }).id);
  const states = ["state-backlog", "state-started", "state-completed"];
  const [earlier, later] = ["2026-12-04T00:00:00.000Z", "2026-12-06T00:00:00.000Z"];
  const blocker = (type: string) => ({ type: "blocks", issue: { id: "outside", identifier: "CAI-9", state: { type, name: type } } });
  const completedHistory = [move("c1", earlier, "started", "completed")];
  const source = (changes: Partial<Source> & { issues?: readonly Record<string, unknown>[] } = {}): Source => ({
    issues: [issue("a", "started"), issue("b"), issue("c", "completed", { completedAt: earlier })],
    details: { a: { relations: [blocker("started")] }, c: { history: completedHistory } },
    teamStates: { [team]: states },
    ...changes,
  });
  const [a, b, c] = source().issues;
  const moved = (elsewhere: readonly string[]) => source({ teamStates: { [team]: states, "team-old": elsewhere },
    details: { a: { relations: [blocker("started")] }, c: { history: [move("t1", earlier, "triage", "started"), ...completedHistory] } } });
  const rows: readonly { name: string; before: Source; after: Source; hydrated: readonly string[]; placed?: readonly string[]; blockersRead?: readonly string[];
    due?: readonly string[]; staleBlocker?: string }[] = [
    { name: "nothing changed", before: source(), after: source(), hydrated: [] },
    { name: "one issue changed", before: source(), after: source({ issues: [a!, { ...b!, title: "Renamed" }, c!] }), hydrated: ["b"] },
    { name: "an issue moved out at an unchanged version", before: source(), after: source({ issues: [a!, c!] }), hydrated: [], placed: ["b"] },
    { name: "an archived issue still listed", before: source(), after: source({ archived: new Set(["b"]) }), hydrated: [] },
    { name: "an issue re-added at its old version", before: source({ issues: [a!, c!] }), after: source(), hydrated: ["b"] },
    { name: "issues tied on one updatedAt", before: source({ issues: [{ ...a!, updatedAt: earlier }, { ...b!, updatedAt: earlier }, c!] }),
      after: source({ issues: [{ ...a!, updatedAt: earlier }, { ...b!, updatedAt: later, title: "Renamed" }, c!, issue("d", "backlog", { updatedAt: earlier })] }), hydrated: ["b", "d"] },
    { name: "an outside blocker completed", before: source(), after: source({ details: { a: { relations: [blocker("completed")] }, c: { history: completedHistory } } }), hydrated: [] },
    { name: "a blocking relation removed", before: source(), after: source({ details: { c: { history: completedHistory } } }), hydrated: [] },
    { name: "a reopen then recompletion", before: source(), hydrated: ["c"], after: source({ details: { a: { relations: [blocker("started")] },
      c: { history: [...completedHistory, move("c2", "2026-12-05T00:00:00.000Z", "completed", "started"), move("c3", later, "started", "completed")] } } }) },
    { name: "a state no stored history used is gone", before: source(), after: source({ teamStates: { [team]: ["state-started", "state-completed"] } }), hydrated: [] },
    { name: "a completed member with a lane: its closed blocker reopened at an unchanged version", hydrated: [], due: ["c"], blockersRead: ["a", "b", "c"],
      before: source({ details: { a: { relations: [blocker("started")] }, c: { history: completedHistory, relations: [blocker("completed")] } } }),
      after: source({ details: { a: { relations: [blocker("started")] }, c: { history: completedHistory, relations: [blocker("started")] } } }) },
    { name: "a completed member with no lane, off the sweep: its reopened blocker stays as last read", hydrated: [], staleBlocker: "c",
      before: source({ details: { a: { relations: [blocker("started")] }, c: { history: completedHistory, relations: [blocker("completed")] } } }),
      after: source({ details: { a: { relations: [blocker("started")] }, c: { history: completedHistory, relations: [blocker("started")] } } }) },
    { name: "a completed member that gains a lane is read again that poll", hydrated: [], due: ["c"], blockersRead: ["a", "b", "c"],
      before: source(), after: source({ details: { a: { relations: [blocker("started")] }, c: { history: completedHistory, relations: [blocker("started")] } } }) },
    { name: "a state the history moved out of is gone", before: source(), after: source({ teamStates: { [team]: ["state-backlog", "state-completed"] } }), hydrated: ["c"] },
    { name: "a history that went through another team's state", hydrated: [], before: moved(["state-triage"]), after: moved(["state-triage"]) },
    { name: "another team's state that the history went through is gone", hydrated: ["c"], before: moved(["state-triage"]), after: moved([]) },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const baseline = baselineOf(await linear(row.before).read());
      const incremental = linear(row.after);
      const result = await incremental.read({ ...baseline, blockersDue: new Set(row.due ?? []) });
      const full = await linear(row.after).read();
      if (row.staleBlocker === undefined) assert.deepEqual({ ...result, cost: full.cost }, full);
      else {
        const categories = (read: MembershipRead) => present(read, row.staleBlocker!).blockedBy.map((entry) => entry.category);
        assert.deepEqual([categories(result), categories(full)], [["completed"], ["started"]]);
      }
      assert.deepEqual(askedIds(incremental.calls, "IssueDetails"), row.hydrated);
      const reusedOpen = ["a", "b"].filter((id) => !row.hydrated.includes(id) && row.after.issues.some((node) => node.id === id));
      assert.deepEqual(askedIds(incremental.calls, "IssueBlockerPages"), row.blockersRead ?? reusedOpen);
      assert.deepEqual(askedIds(incremental.calls, "IssuePlacements"), row.placed ?? []);
    });
  }
});

void test("a stored member left off the list leaves when it is gone, trashed or elsewhere, and fails the read while still placed in the project", async () => {
  const read = await linear({ issues: [issue("a"), issue("b")] }).read();
  const placements = [
    { placement: undefined, outcome: "read" },
    { placement: { trashed: true, project: { id: PROJECT_UUID } }, outcome: "read" },
    { placement: { trashed: false, project: null }, outcome: "read" },
    { placement: { trashed: false, project: { id: "8e1f0a3c-2b5d-4c7e-9f60-1a2b3c4d5e6f" } }, outcome: "read" },
    { placement: { trashed: false, project: { id: PROJECT_UUID } }, outcome: "membership-incomplete" },
  ];
  for (const reusable of [true, false]) {
    for (const { placement, outcome } of placements) {
      const after = placement === undefined ? { issues: [issue("a")], details: { b: "missing" as const } } : { issues: [issue("a")], placements: { b: placement } };
      assert.equal(failure(await linear(after).read(baselineOf(read, reusable))), outcome, JSON.stringify([placement, reusable]));
    }
  }
});

void test("a read whose list holds no stored ticket asks for no workspace states", async () => {
  const { read, calls } = linear({ issues: [] });
  assert.equal(failure(await read({ members: [], reusable: true })), "read");
  assert.equal(calls.some((call) => call.name === "WorkspaceStates"), false);
});

void test("only budget, rate limit and no answer words leave the stored tickets unquestioned", () => {
  const rows = { "request-budget": true, "hourly-request-budget": true, "hourly-points-budget": true, "points-budget-123": true, "rate-limited": true,
    unreachable: true, "source-error": false, "http-500": false, "malformed-response": false };
  for (const [word, expected] of Object.entries(rows)) assert.equal(leavesContentUnquestioned(word), expected, word);
});

void test("a reply body cut off by the time limit is no answer, and one that arrived unreadable is malformed", async (context) => {
  const rows = [{ name: "cut off", late: true, outcome: "unreachable" }, { name: "unreadable", late: false, outcome: "malformed-response" }];
  for (const row of rows) {
    await context.test(row.name, async (inner) => {
      const limit = new AbortController();
      inner.mock.method(AbortSignal, "timeout", () => limit.signal);
      const respond = () => {
        if (!row.late) return new Response("<html>");
        limit.abort();
        return new Response(new ReadableStream({ start: (stream) => stream.error(limit.signal.reason) }));
      };
      assert.equal(failure(await linear({ issues: [issue("a")], respond }).read()), row.outcome);
    });
  }
});

void test("review states are checked across every page of their team, and an empty mapping asks nothing", async () => {
  const teamStates = { "team-a": ["s1", "s2", "s3", "s4-review"], "team-b": ["b-review"] };
  const cases = [
    { reviewStates: { "team-a": ["s4-review"] }, outcome: "read", asked: true },
    { reviewStates: { "team-a": ["b-review"] }, outcome: "review-state-not-in-team", asked: true },
    { reviewStates: { "team-c": ["s1"] }, outcome: "review-state-not-in-team", asked: true },
    { reviewStates: { "team-a": [] }, outcome: "read", asked: false },
  ];
  for (const { reviewStates, outcome, asked } of cases) {
    const { read, calls } = linear({ issues: [issue("a")], teamStates }, { reviewStates });
    assert.equal(failure(await read()), outcome, JSON.stringify(reviewStates));
    assert.equal(calls.some((call) => call.name === "WorkspaceStates"), asked);
  }
});

void test("transitions come from every history page in time order, keeping a move out of a deleted state", async () => {
  const history = [
    move("h4", "2026-12-04T00:00:00.000Z", "started", null),
    move("h3", "2026-12-03T00:00:00.000Z", "started", "completed"),
    { ...move("h2", "2026-12-02T00:00:00.000Z", null, "started"), fromStateId: "state-gone" },
    { ...move("h1", "2026-12-01T00:00:00.000Z", "backlog", "triage"), toState: null },
  ];
  const done = issue("a", "completed", { completedAt: "2026-12-03T00:00:00.000Z" });
  const { read } = linear({ issues: [done], details: { a: { history } }, nestedPage: 1 });
  assert.deepEqual(present(await read(), "a").transitions, [
    { fromStateId: "state-gone", fromCategory: null, fromStateName: null, toStateId: "state-started", toCategory: "started", toStateName: null, changedAt: "2026-12-02T00:00:00.000Z" },
    { fromStateId: "state-started", fromCategory: "started", fromStateName: null, toStateId: "state-completed", toCategory: "completed", toStateName: null, changedAt: "2026-12-03T00:00:00.000Z" },
  ]);
});

void test("CAI-5910: the history read maps both state names onto the transition, and a move out of a deleted state has no origin name", async () => {
  const history = [
    { ...move("h2", "2026-12-02T00:00:00.000Z", "started", "started"), toStateId: "state-review", fromState: { type: "started", name: "In Progress" }, toState: { type: "started", name: "In Review" } },
    { ...move("h1", "2026-12-01T00:00:00.000Z", null, "started"), fromStateId: "state-gone", toState: { type: "started", name: "In Progress" } },
  ];
  const { read, calls } = linear({ issues: [issue("a", "started")], details: { a: { history } } });
  assert.deepEqual(present(await read(), "a").transitions, [
    { fromStateId: "state-gone", fromCategory: null, fromStateName: null, toStateId: "state-started", toCategory: "started", toStateName: "In Progress", changedAt: "2026-12-01T00:00:00.000Z" },
    { fromStateId: "state-started", fromCategory: "started", fromStateName: "In Progress", toStateId: "state-review", toCategory: "started", toStateName: "In Review", changedAt: "2026-12-02T00:00:00.000Z" },
  ]);
  assert.ok(calls.some((call) => /fromState \{ type name \} toState \{ type name \}/u.test(call.query)), "the history page asks for both names");
});

void test("CAI-5480: a stored member carrying retained history is reused with no detail read, reads as a full read does, and keeps its history in the store", async () => {
  const team = String((issue("x").team as { id: string }).id);
  const start = move("h1", "2026-12-04T09:00:00.000Z", "backlog", "started");
  const teamStates = { [team]: ["state-backlog", "state-started", "state-canceled"] };
  const canceled: Source = { issues: [issue("a", "canceled"), issue("b")], details: { a: { history: [move("h2", "2026-12-04T10:00:00.000Z", "started", "canceled")] } }, teamStates };
  const opened = TrackedWorkStore.open(join(directory, "baseline.sqlite"), { databaseFactory: () => new DatabaseSync(":memory:") });
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  const store = opened.store;
  const projectRef = { connectionId: "linear-work", externalId: "project-1" };
  const accept = (read: MembershipRead) => {
    const begun = store.beginRefresh(projectRef, { role: "membership" }, "2026-12-05T12:00:00.000Z");
    return begun.kind === "begun" ? store.commitRefresh(begun.ticket, read.membership).kind : assert.fail(begun.kind);
  };
  const storedA = () => {
    const observation = store.readObservation(projectRef, { role: "membership" });
    const found = "confirmed" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot.members.find((member) => member.issueRef.externalId === "a") : undefined;
    return found?.presence === "present" ? found : assert.fail("a is not stored");
  };
  accept(await linear({ issues: [issue("a", "started"), issue("b")], details: { a: { history: [start] } }, teamStates }).read());
  accept(await linear(canceled).read());
  const kept = storedA().retainedHistory;
  assert.deepEqual(kept?.transitions.map((entry) => entry.changedAt), [start.createdAt]);
  const observation = store.readObservation(projectRef, { role: "membership" });
  const members = "confirmed" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot.members : assert.fail("not confirmed");
  const incremental = linear(canceled);
  const result = await incremental.read({ members, reusable: true });
  const full = await linear(canceled).read();
  assert.deepEqual(askedIds(incremental.calls, "IssueDetails"), []);
  assert.deepEqual({ ...result, cost: full.cost }, full);
  assert.equal(accept(result), "accepted");
  assert.deepEqual(storedA().retainedHistory, kept);
  store.close();
});

void test("a reopened member keeps no completion time and its last move is a reopen", async () => {
  const reopened = issue("a", "started", { completedAt: "2026-12-02T00:00:00.000Z" });
  const history = [move("h2", "2026-12-03T00:00:00.000Z", "completed", "started"), move("h1", "2026-12-02T00:00:00.000Z", "started", "completed")];
  const member = present(await linear({ issues: [reopened], details: { a: { history } } }).read(), "a");
  assert.equal(member.completedAt, null);
  assert.deepEqual(member.transitions.map(classifyTransition), ["complete", "reopen"]);
});

type Recompleted = Readonly<{ id: string; identifier: string; completedAt: string; completedStateId: string; lastCompletedAt: string; moves: readonly (readonly [string, string, string, string, string])[] }>;
const recompleted = (JSON.parse(readFileSync(new URL("./fixtures/tracked-work/linear-recompleted.json", import.meta.url), "utf8")) as { members: Recompleted[] }).members;

void test("a project whose members were completed, reopened and completed again reads, each completed at its last move into completed", async () => {
  const issues = recompleted.map((member) => issue(member.id, "completed", {
    identifier: member.identifier, completedAt: member.completedAt, state: { id: member.completedStateId, type: "completed", name: "Done" } }));
  const details = Object.fromEntries(recompleted.map((member) => [member.id, { history: member.moves.map(([rowId, createdAt, from, to, toStateId], index) => ({
    id: rowId, createdAt, fromStateId: member.moves[index - 1]?.[4] ?? null, toStateId, fromState: { type: from }, toState: { type: to } })) }]));
  const { read, calls } = linear({ issues, details });
  const result = await read();
  assert.equal(recompleted.length, 18);
  for (const member of recompleted) {
    assert.notEqual(member.lastCompletedAt, member.completedAt, member.identifier);
    const found = present(result, member.id);
    assert.deepEqual([found.identifier, found.category, found.completedAt], [member.identifier, "completed", member.lastCompletedAt]);
  }
  // Nine issue pages of two and two detail batches of ten: the history the read already fetches, nothing per member.
  assert.deepEqual(calls.map((call) => call.name), [...Array<string>(9).fill("ProjectIssues"), "ClassLabels", "IssueDetails", "IssueDetails"]);
  const again = await read();
  assert.deepEqual(again.membership, result.membership);
});

void test("a completed member's completion time follows only proven exits from and re-entries into completed, and a reopen the page has not seen fails the read", async (context) => {
  const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const complete = (id: string, hour: number) => move(id, at(hour), "started", "completed");
  const reopen = (id: string, hour: number) => move(id, at(hour), "completed", "started");
  const rows = [
    { name: "a single completion keeps the page time over a history row a few milliseconds earlier", page: "2026-12-01T01:00:00.027Z",
      history: [move("h1", at(1), "started", "completed")], completedAt: "2026-12-01T01:00:00.027Z", unresolved: 0 },
    { name: "empty history keeps the page time", page: at(1), history: [], completedAt: at(1), unresolved: 0 },
    { name: "a move between two completed states is neither an exit nor a re-entry", page: at(1),
      history: [complete("h1", 1), move("h2", at(2), "completed", "completed")], completedAt: at(1), unresolved: 0 },
    { name: "a move between open states after a reopen is not a re-entry, so the reopen stays unresolved", page: at(1),
      history: [complete("h1", 1), reopen("h2", 2), move("h3", at(3), "started", "started")], completedAt: at(1), unresolved: 1 },
    { name: "a re-entry whose target state no longer resolves is not a re-entry", page: at(1),
      history: [complete("h1", 1), reopen("h2", 2), { ...complete("h3", 3), toState: null }], completedAt: at(1), unresolved: 1 },
    { name: "a missing page time takes the history's completion", page: null, history: [complete("h1", 1)], completedAt: at(1), unresolved: 0 },
    { name: "a missing page time takes the latest entry, even one after an exit from a state that no longer resolves", page: null,
      history: [complete("h1", 1), reopen("h2", 2), complete("h3", 3), move("h4", at(4), null, "started"), complete("h5", 5)], completedAt: at(5), unresolved: 0 },
    { name: "a page time newer than the last exit is delayed history, not a reopen", page: at(3),
      history: [complete("h1", 1), reopen("h2", 2)], completedAt: at(3), unresolved: 0 },
    { name: "a re-completed member reopened again keeps its re-completion and is counted once", page: at(1),
      history: [complete("h1", 1), reopen("h2", 2), complete("h3", 3), reopen("h4", 4), move("h5", at(5), "started", "unstarted")], completedAt: at(3), unresolved: 1 },
    { name: "an exit sharing its re-completion's timestamp but later in history order is counted", page: at(1),
      history: [complete("h1", 1), reopen("h2", 2), complete("h3", 3), reopen("h4", 3)], completedAt: at(3), unresolved: 1 },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const done = issue("a", "completed", { completedAt: row.page });
      const result = await linear({ issues: [done, issue("b")], details: { a: { history: row.history } } }).read();
      if (row.unresolved === 1) assert.equal(failure(result), "completion-unresolved");
      else assert.deepEqual([present(result, "a").completedAt, present(result, "a").category], [row.completedAt, "completed"]);
    });
  }
});

void test("a rate limit cools the connection down between pages and before the next read", async () => {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const limited = [
    () => new Response(JSON.stringify({ errors: [{ message: "slow down", extensions: { code: "RATELIMITED" } }] }), { status: 429, headers: { "retry-after": "120" } }),
    () => Response.json({ errors: [{ message: "slow down", extensions: { code: "RATELIMITED" } }], data: null }),
  ];
  for (const [index, reply] of limited.entries()) {
    let limitedOnce = false;
    const respond = (call: { variables: Record<string, unknown> }) => {
      if (call.variables.after !== "2" || limitedOnce) return undefined;
      limitedOnce = true;
      return reply();
    };
    const { read, calls } = linear({ issues: [issue("a"), issue("b"), issue("c")], respond }, { now: () => new Date(now) });
    assert.equal(failure(await read()), "rate-limited");
    const sent = calls.length;
    now += index === 0 ? 119_000 : 14 * 60_000;
    assert.equal(failure(await read()), "rate-limited");
    assert.equal(calls.length, sent);
    now += index === 0 ? 1_000 : 60_000;
    assert.equal(failure(await read()), "read");
  }
});

const rateLimited = (retryAfter?: string) => new Response(JSON.stringify({ errors: [{ message: "slow down", extensions: { code: "RATELIMITED" } }] }),
  { status: 429, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } });

void test("polls and single reads together stay within Cairn's hourly allowance", () => {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const quota = new LinearQuota(() => new Date(now));
  for (let count = 0; count < 1_250; count += 1) {
    const admission = quota.admit(count < 1_000 ? "poll" : "single");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  assert.deepEqual(quota.usedByKind(), { poll: { requests: 1_000, points: 1_000 }, single: { requests: 250, points: 250 } });
  assert.deepEqual(quota.admit("poll"), { refusal: "hourly-request-budget" });
  assert.deepEqual(quota.admit("single"), { refusal: "hourly-request-budget" });
  now += 60 * 60_000;
  assert.ok("spend" in quota.admit("poll"));
  assert.ok("spend" in quota.admit("single"));
});

void test("single reads retain their points when polls use their points share", () => {
  const ordinary = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let count = 0; count < 1_000; count += 1) {
    const poll = ordinary.admit("poll");
    assert.ok("spend" in poll);
    ordinary.settle(poll.spend, 850);
  }
  assert.deepEqual(ordinary.admit("poll"), { refusal: "hourly-request-budget" });
  for (let count = 0; count < 250; count += 1) {
    const single = ordinary.admit("single");
    assert.ok("spend" in single, `single request ${count + 1} should fit`);
    ordinary.settle(single.spend, 850);
  }
  assert.deepEqual(ordinary.usedByKind(), { poll: { requests: 1_000, points: 850_000 }, single: { requests: 250, points: 212_500 } });
  assert.deepEqual(ordinary.admit("single"), { refusal: "hourly-request-budget" });

  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let count = 0; count < 208; count += 1) {
    const poll = quota.admit();
    assert.ok("spend" in poll);
    quota.settle(poll.spend, 5_760);
  }
  assert.deepEqual(quota.admit(), { refusal: "hourly-points-budget" });
  for (let count = 0; count < 52; count += 1) assert.ok("spend" in quota.admit("single"));
  assert.deepEqual(quota.usedByKind(), { poll: { requests: 208, points: 1_198_080 }, single: { requests: 52, points: 299_520 } });
  assert.deepEqual(quota.admit("single"), { refusal: "hourly-points-budget" });

  const singleOnly = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let count = 0; count < 52; count += 1) assert.ok("spend" in singleOnly.admit("single"));
  assert.deepEqual(singleOnly.admit("single"), { refusal: "hourly-points-budget" });
});

void test("a limit on one connection holds the other's reads and links, and each limit in a row waits twice as long", async () => {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const clock = () => new Date(now);
  const quota = new LinearQuota(clock);
  let limits = 2;
  const first = linear({ issues: [issue("a")], respond: () => (limits-- > 0 ? rateLimited("60") : undefined) }, { now: clock, quota });
  const second = linear({ issues: [issue("b")] }, { now: clock, quota });
  assert.equal(failure(await first.read()), "rate-limited");
  const blocked = await second.read();
  const blockedLinks = [...(await second.links(["b"])).values()].map((result) => (result.outcome === "failed" ? result.failure : result.outcome));
  assert.deepEqual([failure(blocked), blockedLinks, second.calls.length], ["rate-limited", ["rate-limited"], 0]);
  now += 60_000;
  assert.equal(failure(await first.read()), "rate-limited");
  now += 119_000;
  assert.deepEqual([failure(await second.read()), second.calls.length], ["rate-limited", 0]);
  now += 1_000;
  assert.equal(failure(await second.read()), "read");
});

void test("without retry-after a limit waits the 15-minute fallback, and a long retry-after is held to one hour", () => {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const quota = new LinearQuota(() => new Date(now));
  const open = () => "spend" in quota.admit();
  quota.coolDown(null);
  now += 15 * 60_000 - 1;
  assert.equal(open(), false);
  now += 1;
  assert.equal(open(), true);
  quota.recovered();
  quota.coolDown(1_000_000);
  now += 60 * 60_000 - 1;
  assert.equal(open(), false);
  now += 1;
  assert.equal(open(), true);
});

void test("the hour's request count is shared by every connection, a refusal before the first send sends nothing, and it frees as sends age out", async () => {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const clock = () => new Date(now);
  const quota = new LinearQuota(clock);
  const huge = { issues: Array.from({ length: 5_000 }, (_, index) => issue(`issue-${index}`)), complexity: () => 1 };
  const first = linear(huge, { now: clock, quota, pageSize: 100 });
  const second = linear(huge, { now: clock, quota, pageSize: 100 });
  const sent = () => first.calls.length + second.calls.length;
  assert.deepEqual([failure(await first.read()), sent()], ["request-budget", 500]);
  assert.deepEqual([failure(await second.read()), sent()], ["request-budget", 1_000]);
  const refused = await second.read();
  assert.deepEqual([failure(refused), sent()], ["hourly-request-budget", 1_000]);
  now += 60 * 60_000;
  assert.equal(failure(await linear({ issues: [issue("c")] }, { now: clock, quota }).read()), "read");
});

void test("sends in flight or without a reported cost count at the reserve, and a reported cost replaces it", () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  const admitted = [];
  for (let admission = quota.admit(); "spend" in admission; admission = quota.admit()) admitted.push(admission.spend);
  assert.equal(admitted.length, 208);
  assert.deepEqual(quota.admit(), { refusal: "hourly-points-budget" });
  for (const spend of admitted) quota.settle(spend, 1);
  assert.equal("spend" in quota.admit(), true);
  const refill = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let count = 0; count < HOURLY_REQUEST_BUDGET; count += 1) {
    const admission = refill.admit(count < 1_000 ? "poll" : "single");
    if ("spend" in admission) refill.settle(admission.spend, 1);
  }
  assert.deepEqual(refill.admit(), { refusal: "hourly-request-budget" });
});

void test("the key is read trimmed from its file and sent only to Linear, and a missing key fails without naming it", async () => {
  const { read, calls } = linear({ issues: [issue("a")] });
  members(await read());
  assert.deepEqual(new Set(calls.map((call) => call.url)), new Set([LINEAR_GRAPHQL_ENDPOINT]));
  for (const call of calls) {
    assert.equal(new Headers(call.init.headers).get("authorization"), "lin_api_fixture");
    assert.equal(call.init.redirect, "error");
  }
  const missing = linear({ issues: [issue("a")] }, { path: join(directory, "absent.key") });
  const result = await missing.read();
  assert.deepEqual([result.project, missing.calls.length], [{ outcome: "failed", failure: "credential-unreadable", readAt: "2026-12-05T12:00:00.000Z" }, 0]);
});

void test("a read's request budget grows with its listed members up to a ceiling and its points stop at a cap, so a large project reads while a runaway or costly read is refused", async () => {
  const project = (size: number) => Array.from({ length: size }, (_, index) => issue(`issue-${index}`)), largeProject = project(2_500);
  const spilling = Object.fromEntries(largeProject.map((node) => [String(node.id), { history: [move("m1", "2026-11-01T00:00:00.000Z", null, "triage"), move("m2", "2026-11-02T00:00:00.000Z", "triage", "backlog")] }]));
  for (const [name, source, options, outcome, sent] of [["a list paging past the fixed budget", { issues: project(5) }, { requestBudget: 2, pageSize: 2 }, "request-budget", 2],
    ["a large project at ordinary cost", { issues: largeProject, complexity: () => 800 }, {}, "read", 276],
    ["a large project at measured detail cost", { issues: largeProject }, {}, "hourly-points-budget", 232],
    ["past the ceiling", { issues: project(5_000), complexity: () => 1 }, {}, "request-budget", 500],
    ["a large project with every history spilling a page", { issues: largeProject, details: spilling, nestedPage: 1, complexity: () => 1 }, {}, "request-budget", 400],
    ["past the points budget", { issues: largeProject, complexity: () => 10_000 }, {}, "hourly-points-budget", 120], ["a reply without its cost", { issues: project(3_000),
      complexity: (call: Call) => call.variables.after === null ? undefined : 1 }, {}, "request-budget", 250], ["an unreadable cost", { issues: project(3_000), complexity: () => "unknown" }, {}, "hourly-points-budget", 208],
    ["a missing issue's alias retries after the points budget", { issues: project(3), details: { "issue-1": "missing" },
      complexity: (call: Call) => call.variables.id1 === undefined && call.name === "IssueDetails" ? 1_500_000 : 1 }, { pageSize: 2 }, "points-budget-1500004", 5]] as const) {
    const { read, calls } = linear(source, { pageSize: 100, ...options });
    assert.deepEqual([failure(await read()), calls.length], [outcome, sent], name);
  }
});

void test("a reply that crosses the points budget while rate limited still cools the connection down", async () => {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const limited = () => new Response(JSON.stringify({ errors: [{ message: "slow down", extensions: { code: "RATELIMITED" } }] }), { status: 429, headers: { "retry-after": "120", "x-complexity": "1500001" } });
  const { read, calls } = linear({ issues: [issue("a")], respond: (call, count) => call.name === "ProjectIssues" && count === 1 ? limited() : undefined }, { now: () => new Date(now) });
  assert.deepEqual([failure(await read()), failure(await read()), calls.length], ["points-budget-1500001", "rate-limited", 1]);
  now += 120_000;
  assert.deepEqual([failure(await read()), calls.length], ["hourly-points-budget", 1]);
  now += 3_600_000;
  assert.equal(failure(await read()), "read");
});

void test("a link read sends nothing after the reply that crosses the points budget, failing every later batch", async () => {
  const { links, calls } = linear({ issues: [], complexity: () => 1_500_001 });
  const results = await links(Array.from({ length: 20 }, (_, index) => `issue-${index}`));
  assert.deepEqual([calls.length, new Set([...results.values()].map((result) => result.outcome === "failed" ? result.failure : result.outcome))], [1, new Set(["points-budget-1500001"])]);
});

void test("PR links come from every attachment page, generic ones included, and equivalent URLs collapse to one canonical ref", async () => {
  const attachments = [
    "https://github.com/Trig-Point/Cairn/pull/2641", "https://linear.app/cairn/issue/CAI-1",
    "https://github.com/trig-point/cairn/pull/2641/files#diff", "https://www.github.com/trig-point/agent-config/pull/408?tab=checks",
    "https://github.com/trig-point/cairn/issues/7", "https://github.com.example.net/trig-point/cairn/pull/9",
    "http://github.com/trig-point/cairn/pull/2641/",
  ];
  const { links, calls } = linear({ issues: [], details: { a: { attachments } } });
  const result = (await links(["a"])).get("a");
  assert.deepEqual(result, {
    outcome: "read",
    snapshot: { links: ["trig-point/agent-config#408", "trig-point/cairn#2641"].map((externalId) => ({ prRef: { connectionId: "github-work", externalId } })) },
    readAt: "2026-12-05T12:00:00.000Z",
    sourceChangedAt: null,
  });
  assert.deepEqual(calls.map((call) => call.name), ["IssueLinks", "IssueAttachments", "IssueAttachments", "IssueAttachments"]);
});

void test("each member of a link batch gets its own outcome: read, absent when missing, failed on its own error", async () => {
  const pr = (number: number) => `https://github.com/trig-point/cairn/pull/${number}`;
  const details = { a: { attachments: [pr(1)] }, b: "missing" as const, c: { attachments: [pr(2), pr(3), pr(4)] } };
  const forbidden = { ...notFound("issue0"), extensions: { code: "FORBIDDEN" } };
  const respond = (call: { name: string; variables: Record<string, unknown> }) => {
    if (call.name === "IssueAttachments" && call.variables.id === "c") return { errors: [{ message: "boom" }], data: null };
    return call.name === "IssueLinks" && call.variables.id0 === "d" && call.variables.id1 === undefined ? { errors: [forbidden], data: null } : undefined;
  };
  const results = await linear({ issues: [], details, respond }).links(["a", "b", "c", "d"]);
  assert.deepEqual([...results].map(([id, result]) => [id, result.outcome === "failed" ? result.failure : result.outcome]),
    [["a", "read"], ["b", "absent"], ["c", "source-error"], ["d", "source-error"]]);
});

void test("the captured link read of four Done issues gives the same 16 canonical refs at the default page size and the small control", async () => {
  type Replies = Record<string, { variables: Record<string, string>; body: unknown }>;
  const capturedLinks = JSON.parse(readFileSync(new URL("./fixtures/tracked-work/linear-links-captured.json", import.meta.url), "utf8")) as Record<string, Replies>;
  const ids = Object.entries(capturedLinks.default!.IssueLinks1!.variables).filter(([name]) => name.startsWith("id")).map(([, id]) => id);
  const refsFor = async (label: string, attachmentPageSize: number) => {
    const replies = capturedLinks[label]!;
    const respond = (call: Call, count: number) => (assert.deepEqual(call.variables, replies[`${call.name}${count}`]!.variables), replies[`${call.name}${count}`]!.body);
    const results = await linear({ issues: [], respond }, { attachmentPageSize }).links(ids);
    return [...results.values()].map((result) => result.outcome === "read" ? result.snapshot.links.map((link) => link.prRef.externalId) : result.outcome);
  };
  const refs = await refsFor("default", 50);
  assert.equal(refs.flat().length, 16);
  assert.deepEqual(refs[0], ["trig-point/agent-config#408"]);
  assert.deepEqual(await refsFor("control", 4), refs);
});

const changeUrl = (path: string) => `https://${GITHUB_HOST}/${path}`;

async function projectOfLinks(externalLinks: readonly object[]) {
  const { read } = linear({ issues: [], externalLinks });
  const result = await read();
  assert.equal(result.project.outcome, "read", JSON.stringify(result.project));
  return result.project.outcome === "read" ? result.project.snapshot : undefined;
}

const keelSourceOfLinks = async (externalLinks: readonly object[]) => (await projectOfLinks(externalLinks))?.keelSource;

void test("CAI-5729: a project link labelled Keel names its OpenSpec change, and any other link or URL names none", async () => {
  const keel = { label: "Keel", url: changeUrl("trig-point/cairn/tree/main/openspec/changes/tracked-work-items") };
  assert.deepEqual(await keelSourceOfLinks([{ label: "Spec", url: changeUrl("trig-point/cairn") }, keel]), { repository: "trig-point/cairn", changeId: "tracked-work-items", ref: "main" });
  assert.equal(await keelSourceOfLinks([]), null, "no link");
  assert.equal(await keelSourceOfLinks([{ label: "keel", url: keel.url }, { label: "Keel notes", url: keel.url }]), null, "the label must be exactly Keel");
  for (const url of [
    "not a url",
    changeUrl("trig-point/cairn/tree/main/openspec/changes/Not_A_Change"),
    changeUrl("trig-point/cairn/blob/main/openspec/changes/tracked-work-items"),
    changeUrl("trig-point/cairn/tree/main/openspec/changes/tracked-work-items/tasks.md"),
    keel.url.replace("https:", "http:"),
    keel.url.replace(GITHUB_HOST, `${GITHUB_HOST}.invalid`),
  ]) assert.equal(await keelSourceOfLinks([{ label: "Keel", url }]), null, url);
});

void test("CAI-5729: a Keel link that does not parse is flagged and never skipped, so a later Keel link cannot win over it", async () => {
  const good = { label: "Keel", url: changeUrl("trig-point/cairn/tree/main/openspec/changes/tracked-work-items") };
  const broken = { label: "Keel", url: changeUrl("trig-point/cairn/tree/main/openspec/changes/Not_A_Change") };
  assert.deepEqual(await projectOfLinks([broken, good]), { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work", keelSource: null, keelLinkUnreadable: true });
  assert.equal((await projectOfLinks([{ label: "Keel" }, good]))?.keelLinkUnreadable, true, "a Keel link with no URL is flagged");
  assert.equal((await projectOfLinks([good]))?.keelLinkUnreadable, undefined, "a link that parses needs no flag");
  assert.equal((await projectOfLinks([{ label: "Spec", url: "not a url" }]))?.keelLinkUnreadable, undefined, "another label is not a Keel link");
});

void test("CAI-5729: a Keel link keeps the branch or commit it names, so a read never shows another ref's tasks", async () => {
  const link = (ref: string) => ({ label: "Keel", url: changeUrl(`trig-point/cairn/tree/${ref}/openspec/changes/tracked-work-items`) });
  assert.deepEqual(await keelSourceOfLinks([link("release-2")]), { repository: "trig-point/cairn", changeId: "tracked-work-items", ref: "release-2" });
  assert.deepEqual(await keelSourceOfLinks([link("0f3a9c1d5e7b4a69")]), { repository: "trig-point/cairn", changeId: "tracked-work-items", ref: "0f3a9c1d5e7b4a69" });
  const branch = { repository: "trig-point/cairn", changeId: "tracked-work-items", ref: "agent/CAI-5424-keel-parser" };
  assert.deepEqual(await keelSourceOfLinks([link("agent/CAI-5424-keel-parser")]), branch, "a branch with a slash");
  assert.deepEqual(await keelSourceOfLinks([link("agent%2FCAI-5424-keel-parser")]), branch, "an encoded slash names the same ref");
  for (const ref of ["a//b", "a%2F..%2Fb", "a%20b", "-a", "a/.b", "%E0%A4%A"]) assert.equal(await keelSourceOfLinks([link(ref)]), null, ref);
});

void test("CAI-5729: a project reply with no or null links keeps the project read and gives no Keel source, and a wrongly shaped one fails the read", async () => {
  const project = (links: Record<string, unknown>) => ({ data: { project: { id: PROJECT_UUID, name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work", updatedAt: "2026-12-04T01:33:01.325Z", ...links, issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } });
  for (const links of [{}, { externalLinks: null }, { externalLinks: { nodes: null } }, { externalLinks: {} }]) {
    const result = await linear({ issues: [], respond: (call) => call.name === "ProjectIssues" ? project(links) : undefined }).read();
    assert.deepEqual([result.project.outcome, result.membership.outcome, result.project.outcome === "read" && result.project.snapshot.keelSource], ["read", "read", undefined], JSON.stringify(links));
  }
  for (const links of [{ externalLinks: "x" }, { externalLinks: { nodes: "x" } }, { externalLinks: { nodes: ["x"] } }]) {
    const result = await linear({ issues: [], respond: (call) => call.name === "ProjectIssues" ? project(links) : undefined }).read();
    assert.deepEqual([result.project.outcome, result.membership.outcome], ["failed", "failed"], JSON.stringify(links));
  }
});

const fillerLinks = Array.from({ length: 10 }, () => ({ label: "Spec", url: changeUrl("trig-point/cairn") }));
const manyFillerLinks = [...fillerLinks, ...fillerLinks, ...fillerLinks.slice(0, 4)];
const keelLink = { label: "Keel", url: changeUrl("trig-point/cairn/tree/main/openspec/changes/tracked-work-items") };
const keelMain = { repository: "trig-point/cairn", changeId: "tracked-work-items", ref: "main" };

void test("CAI-8406: a project Keel link past the first ten links is found by reading on, an exhausted list is none, and a failed second page is not read", async () => {
  const continuations = (calls: readonly Call[]) => calls.filter((call) => call.name === "ProjectLinkPages").length;
  const first = linear({ issues: [], externalLinks: [keelLink] });
  const firstRead = await first.read();
  assert.deepEqual(firstRead.project.outcome === "read" && firstRead.project.snapshot.keelSource, keelMain);
  assert.equal(continuations(first.calls), 0, "a link on the first page asks for nothing more");
  assert.match(first.calls[0]!.query, /externalLinks\(first: 10\)/u);
  const found = linear({ issues: [], externalLinks: [...manyFillerLinks, keelLink] });
  const foundRead = await found.read();
  assert.deepEqual(foundRead.project.outcome === "read" && foundRead.project.snapshot.keelSource, keelMain);
  assert.equal(continuations(found.calls), 2, "the twenty-fifth link needs two more pages of ten");
  const exhausted = linear({ issues: [], externalLinks: manyFillerLinks });
  const exhaustedRead = await exhausted.read();
  assert.equal(exhaustedRead.project.outcome === "read" && exhaustedRead.project.snapshot.keelSource, null, "a list read to its end has no Keel link");
  assert.equal(continuations(exhausted.calls), 2);
  const failed = linear({ issues: [], externalLinks: [...fillerLinks, keelLink],
    respond: (call) => call.name === "ProjectLinkPages" ? { errors: [{ message: "boom" }], data: null } : undefined });
  const failedRead = await failed.read();
  assert.deepEqual([failedRead.project.outcome, failedRead.membership.outcome,
    failedRead.project.outcome === "read" && failedRead.project.snapshot.keelSource], ["read", "read", undefined],
    "a failed second page is not read, never none");
});

void test("CAI-8406: a ticket read finds its project Keel link on the second page, and a failed second page leaves the link unread", async () => {
  const replyWith = (externalLinks: object) => () => ({ data: { issue: {
    identifier: "CAI-1", previousIdentifiers: [], title: "T", updatedAt: "2026-12-05T11:00:00.000Z", trashed: null,
    state: { name: "Backlog", type: "backlog" }, project: { id: PROJECT_UUID, slugId: "slug", name: "Board", externalLinks },
  } } });
  const firstPage = { nodes: fillerLinks, pageInfo: { hasNextPage: true, endCursor: "p1" } };
  const secondPage = { nodes: [keelLink], pageInfo: { hasNextPage: false, endCursor: null } };
  const found = linear({ issues: [], respond: (call) => call.name === "TicketByKey" ? replyWith(firstPage)()
    : call.name === "ProjectLinkPages" ? { data: { project: { externalLinks: secondPage } } } : undefined });
  const read = await found.ticket("CAI-1");
  assert.equal(read.kind, "read");
  if (read.kind === "read") assert.deepEqual(read.project?.link, { keelSource: keelMain });
  assert.deepEqual(found.calls.map((call) => call.name), ["TicketByKey", "ProjectLinkPages"]);
  assert.match(found.calls[0]!.query, /externalLinks\(first: 10\)/u);
  const failed = linear({ issues: [], respond: (call) => call.name === "TicketByKey" ? replyWith(firstPage)()
    : call.name === "ProjectLinkPages" ? { errors: [{ message: "boom" }], data: null } : undefined });
  const failedRead = await failed.ticket("CAI-1");
  assert.equal(failedRead.kind, "read");
  if (failedRead.kind === "read") assert.deepEqual(failedRead.project?.link, {}, "an unread link is not read, never none");
});

void test("CAI-8406: a project link batch reads on for one project only, and a failed second page fails that project alone", async () => {
  const respond = (failSecond: boolean) => (call: Call) => {
    if (call.name === "ProjectLinks") return { data: {
      project0: { externalLinks: { nodes: fillerLinks, pageInfo: { hasNextPage: true, endCursor: "p1" } } },
      project1: { externalLinks: { nodes: [keelLink], pageInfo: { hasNextPage: false, endCursor: null } } },
    } };
    if (call.name === "ProjectLinkPages") return failSecond ? { errors: [{ message: "boom" }], data: null }
      : { data: { project: { externalLinks: { nodes: [keelLink], pageInfo: { hasNextPage: false, endCursor: null } } } } };
    return undefined;
  };
  const found = linear({ issues: [], respond: respond(false) });
  const reads = await found.driver.readProjectLinks(["proj-a", "proj-b"], new AbortController().signal);
  assert.deepEqual(reads.get("proj-a"), { kind: "answered", link: { keelSource: keelMain } });
  assert.deepEqual(reads.get("proj-b"), { kind: "answered", link: { keelSource: keelMain } });
  assert.deepEqual(found.calls.filter((call) => call.name === "ProjectLinkPages").map((call) => call.variables), [{ id: "proj-a", after: "p1" }],
    "only the project without a link on its first page is read again");
  const failed = linear({ issues: [], respond: respond(true) });
  const failedReads = await failed.driver.readProjectLinks(["proj-a", "proj-b"], new AbortController().signal);
  assert.equal(failedReads.get("proj-a")?.kind, "failed", "an incomplete list is not read for that project");
  assert.deepEqual(failedReads.get("proj-b"), { kind: "answered", link: { keelSource: keelMain } });
});

void test("CAI-8406: the hourly single share is told apart by what each send was for", () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  const settle = (kind: "poll" | "single", detail: LinearSingleKind | undefined, points: number) => {
    const admission = quota.admit(kind, detail);
    assert.ok("spend" in admission);
    quota.settle(admission.spend, points);
  };
  settle("single", "ticket", 100);
  settle("single", "plan tickets", 250);
  settle("single", "project links", 30);
  settle("single", "project links", 20);
  settle("single", "moves", 50);
  settle("single", undefined, 7);
  settle("poll", "ticket", 999);
  assert.deepEqual(quota.usedSingleByKind(), {
    ticket: { requests: 1, points: 100 }, "plan tickets": { requests: 1, points: 250 },
    "project links": { requests: 2, points: 50 }, moves: { requests: 1, points: 50 }, other: { requests: 1, points: 7 },
  });
  assert.deepEqual(quota.usedByKind(), { poll: { requests: 1, points: 999 }, single: { requests: 6, points: 457 } });
});

void test("CAI-7358: an initiative read asks for archived and child initiatives' projects, and a completed, canceled, archived or trashed one reads as finished", async () => {
  const projects = [
    { slugId: "a", status: { type: "planned" } }, { slugId: "b", status: { type: "completed" } }, { slugId: "c", status: { type: "canceled" } },
    { slugId: "d", archivedAt: "2026-12-01T00:00:00.000Z" }, { slugId: "e", trashed: true },
  ];
  const { initiative, calls } = linear({ issues: [], initiative: { name: "Launch 1.0", projects } });
  const read = await initiative();
  assert.deepEqual(read.outcome === "read" && read.projects.map(({ slugId, id, finished }) => [slugId, id, finished]), [["a", "uuid-a", false], ["b", "uuid-b", true], ["c", "uuid-c", true], ["d", "uuid-d", true], ["e", "uuid-e", true]]);
  assert.match(calls[0]!.query, /includeArchived: true, includeSubInitiatives: true\)/u);
});

void test("CAI-5732: an initiative read pages through every project and gives the name and sorted slug IDs, a missing initiative is absent and never an empty list, and a failed read is not a short one", async () => {
  const projects = ["eeeeeeeeeeee", "aaaaaaaaaaaa", "dddddddddddd", "bbbbbbbbbbbb", "cccccccccccc", "aaaaaaaaaaaa"];
  const { initiative, calls } = linear({ issues: [], nestedPage: 2, initiative: { name: "Launch 1.0", projects } });
  const read = await initiative();
  assert.deepEqual(read.outcome === "read" && [read.name, read.projects.map((project) => project.slugId)], ["Launch 1.0", ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee"]]);
  assert.equal(calls.filter((call) => call.name === "InitiativeProjects").length, 3, "one request per page of two");
  assert.deepEqual([(await linear({ issues: [], initiative: "missing" }).initiative()).outcome, (await linear({ issues: [], initiative: { name: "Launch 1.0", projects: [] } }).initiative()).outcome], ["absent", "read"]);
  const broken = await linear({ issues: [], nestedPage: 2, initiative: { name: "Launch 1.0", projects }, respond: (call, count) => (call.name === "InitiativeProjects" && count === 2 ? { errors: [{ message: "boom" }], data: null } : undefined) }).initiative();
  assert.deepEqual([broken.outcome, broken.outcome === "failed" && broken.failure, broken.cost.requests], ["failed", "source-error", 2]);
});

const [judgment, standard, mechanical, clerical] = ["judgment", "standard", "mechanical", "clerical"].map(classLabel) as [string, string, string, string];
const perJudgment = String(classCaptured.labels.find((label) => label.name === "judgment")!.id);
const relabel = (id: string, createdAt: string, added: readonly string[] | null, removed: readonly string[] | null) =>
  ({ id, createdAt, fromStateId: null, toStateId: null, fromState: null, toState: null, addedLabelIds: added, removedLabelIds: removed });
const fence = (from: string, to: string, record: Record<string, unknown> = {}) =>
  `\`\`\`json reclassified\n${JSON.stringify({ version: 1, from, to, actor: "tracker-orch", reason: "raise trigger 2", at: "2026-12-07T02:00:00Z", ...record })}\n\`\`\``;
const comment = (id: string, createdAt: string, body: string) => ({ id, createdAt, body });
const classRecords = (read: MembershipRead, id: string) => present(read, id).classChanges?.map((change) => change.record === "matched"
  ? `${change.from}>${change.to} ${change.actor}: ${change.reason}` : change.record === "unreadable" ? `unreadable ${change.changedAt}` : `${change.from}>${change.to} ${change.record}${change.record === "none" ? ` settled ${change.settled}` : ""}`);
const commentReads = (calls: readonly Call[]) => askedIds(calls, "IssueCommentPages");
const swapRow = classCaptured.cai5045SwapRow as Record<string, unknown> & { createdAt: string };
const dayAfter = (at: string, offsetMs = 0) => () => new Date(Date.parse(at) + 86_400_000 + offsetMs);

void test("CAI-5462: a class swap reads from, to and when from history, and who and why from its tagged comment; prose and other fences never count", async () => {
  const swap = relabel(String(swapRow.id), swapRow.createdAt, swapRow.addedLabelIds as string[], swapRow.removedLabelIds as string[]);
  const malformed = fence("standard", "judgment", { reason: "two\nlines" });
  const { read, calls } = linear({
    issues: ["plain", "matched", "bare", "broken", "other"].map((id) => issue(id, "backlog", { labelIds: [judgment] })),
    details: { matched: { history: [swap] }, bare: { history: [swap] }, broken: { history: [swap] }, other: { history: [swap] } },
    comments: {
      plain: [comment("p1", "2026-12-07T01:45:00.000Z", fence("standard", "judgment"))],
      matched: [comment("prose", "2026-12-07T01:40:00.000Z", "reclassified: standard to judgment"), classCaptured.cai5500Comment as never],
      broken: [comment("b1", "2026-12-07T01:45:00.000Z", malformed), comment("b2", "2026-12-07T01:46:00.000Z", `Raised.\n\n${fence("standard", "judgment")}`)],
      other: [comment("o1", "2026-12-07T01:45:00.000Z", fence("mechanical", "judgment"))],
    },
  }, { now: dayAfter(swapRow.createdAt) });
  const result = await read();
  assert.deepEqual(["plain", "matched", "bare", "broken", "other"].map((id) => [classRecords(result, id), present(result, id).classCommentsUnreadable]), [
    [undefined, undefined],
    [["standard>judgment tracker-orch: raise trigger 2: one fault family in R1 and R2 of #2700 (a connection is used before the pasted workspace is checked)"], undefined],
    [["standard>judgment none settled true"], undefined],
    [["standard>judgment none settled true"], 2],
    [["standard>judgment none settled true"], undefined],
  ]);
  assert.deepEqual(present(result, "plain").classLabels, ["judgment"]);
  assert.deepEqual(commentReads(calls), ["matched", "bare", "broken", "other"]);
  assert.ok(calls.filter((call) => call.name !== "IssueDetails").every((call) => !/description/u.test(call.query)), "only the detail query reads an issue description");
});

void test("CAI-5462: only a one-to-one swap is a change; a first class, a removal, clerical and the same class on both sides are not, and two classes on a side is unreadable", async () => {
  const at = (minute: number) => `2026-12-07T01:${String(minute).padStart(2, "0")}:00.000Z`;
  const { read, calls } = linear({
    issues: ["first", "removed", "clerical", "same", "double", "paired", "triple"].map((id) => issue(id)),
    details: {
      first: { history: [relabel("f", at(1), [standard], null)] },
      removed: { history: [relabel("r", at(1), null, [standard])] },
      clerical: { history: [relabel("c", at(1), [judgment, clerical], [standard])] },
      same: { history: [relabel("s", at(1), [perJudgment], [judgment])] },
      double: { history: [relabel("d", at(1), [judgment, mechanical], [standard])] },
      paired: { history: [relabel("p2", at(2), [judgment], null), relabel("p1", at(2), null, [mechanical])] },
      triple: { history: [relabel("t1", at(3), [judgment], null), relabel("t2", at(3), null, [mechanical]), relabel("t3", at(3), [standard], null)] },
    },
  });
  const result = await read();
  assert.deepEqual(["first", "removed", "clerical", "same", "double", "paired", "triple"].map((id) => classRecords(result, id)), [
    undefined, undefined, ["standard>judgment not-read"], undefined, [`unreadable ${at(1)}`], ["mechanical>judgment not-read"], undefined,
  ].map((records) => records?.map((record) => record.replace("not-read", "none settled false"))));
  assert.deepEqual(commentReads(calls), ["clerical", "paired"]);
});

void test("CAI-5462: a label edit at the same updatedAt is read in detail, and a row stored before class history is read once, then reused", async () => {
  const pinned = { updatedAt: "2026-12-07T01:00:00.000Z" };
  const before = await linear({ issues: [issue("a", "backlog", { ...pinned, labelIds: [standard] })] }).read();
  const relabelled = linear({ issues: [issue("a", "backlog", { ...pinned, labelIds: [judgment] })] });
  assert.deepEqual(present(await relabelled.read(baselineOf(before)), "a").classLabels, ["judgment"]);
  assert.deepEqual(askedIds(relabelled.calls, "IssueDetails"), ["a"]);
  const { classLabels, ...upgraded } = present(before, "a");
  void classLabels;
  const once = linear({ issues: [issue("a", "backlog", { ...pinned, labelIds: [standard] })] });
  const reread = await once.read({ reusable: true, members: [{ ...upgraded, completion: null }] });
  const again = linear({ issues: [issue("a", "backlog", { ...pinned, labelIds: [standard] })] });
  await again.read(baselineOf(reread));
  assert.deepEqual([askedIds(once.calls, "IssueDetails"), askedIds(again.calls, "IssueDetails")], [["a"], []]);
});

void test("CAI-5910: a member stored with nameless transitions is read in detail once and gains the names, and the next poll at the same updatedAt reuses it", async () => {
  const team = String((issue("x").team as { id: string }).id);
  const history = [{ ...move("h1", "2026-12-06T00:00:00.000Z", "unstarted", "started"), fromState: { type: "unstarted", name: "Todo" }, toState: { type: "started", name: "In Review" } }];
  const source: Source = { issues: [issue("a", "started", { updatedAt: "2026-12-07T01:00:00.000Z" })], details: { a: { history } }, teamStates: { [team]: ["state-unstarted", "state-started"] } };
  const stored = present(await linear(source).read(), "a");
  const nameless = stored.transitions.map(({ fromStateName, toStateName, ...transition }) => {
    void fromStateName;
    void toStateName;
    return transition;
  });
  const once = linear(source);
  const reread = await once.read({ reusable: true, members: [{ ...stored, transitions: nameless, completion: null }] });
  const again = linear(source);
  await again.read(baselineOf(reread));
  assert.deepEqual(present(reread, "a").transitions.map((transition) => [transition.fromStateName, transition.toStateName]), [["Todo", "In Review"]]);
  assert.deepEqual([askedIds(once.calls, "IssueDetails"), askedIds(again.calls, "IssueDetails")], [["a"], []]);
});

void test("CAI-5462: comments for two changes of one pair match closest first, one each, never over a day apart; a failed read keeps the match and retries", async () => {
  const history = [relabel("h1", "2026-12-07T01:00:00.000Z", [judgment], [standard]), relabel("h2", "2026-12-07T05:00:00.000Z", [standard], [judgment]),
    relabel("h3", "2026-12-07T09:00:00.000Z", [judgment], [standard])];
  const comments = [comment("late", "2026-12-07T09:05:00.000Z", fence("standard", "judgment", { actor: "second" })),
    comment("early", "2026-12-07T01:01:00.000Z", fence("standard", "judgment", { actor: "first" })),
    comment("far", "2026-12-08T05:00:01.000Z", fence("judgment", "standard")), comment("bad", "2026-12-07T05:00:00.000Z", fence("judgment", "standard", { at: "soon" }))];
  const source: Source = { issues: [issue("a")], details: { a: { history } }, comments: { a: comments } };
  const first = await linear(source, { now: () => new Date("2026-12-07T10:00:00.000Z") }).read();
  assert.deepEqual(classRecords(first, "a"), ["standard>judgment first: raise trigger 2", "judgment>standard none settled false", "standard>judgment second: raise trigger 2"]);
  const later = [...history, relabel("h4", "2026-12-09T01:00:00.000Z", [mechanical], [judgment])];
  const failing = linear({ ...source, details: { a: { history: later } }, respond: (call) => call.name === "IssueCommentPages" ? { errors: [{ message: "boom" }], data: null } : undefined },
    { now: () => new Date("2026-12-09T02:00:00.000Z") });
  const failed = await failing.read(baselineOf(first));
  assert.deepEqual(classRecords(failed, "a"), ["standard>judgment first: raise trigger 2", "judgment>standard not-read", "standard>judgment second: raise trigger 2", "judgment>mechanical not-read"]);
  assert.deepEqual([present(first, "a").classCommentsUnreadable, present(failed, "a").classCommentsUnreadable], [1, 1]);
  const retried = linear({ ...source, details: { a: { history: later } } }, { now: () => new Date("2026-12-12T00:00:00.000Z") });
  assert.deepEqual(classRecords(await retried.read(baselineOf(failed)), "a").slice(1), ["judgment>standard none settled true", "standard>judgment second: raise trigger 2", "judgment>mechanical none settled true"]);
  assert.deepEqual(commentReads(retried.calls), ["a"]);
});

void test("CAI-5462: an unmatched change settles once a complete read starts a day after it, and only then stops reading comments", async () => {
  const source: Source = { issues: [issue("a")], details: { a: { history: [relabel("h1", "2026-12-07T01:00:00.000Z", [judgment], [standard])] } } };
  for (const [offset, settled, readsAfter] of [[-1, false, ["a"]], [0, true, []]] as const) {
    const first = await linear(source, { now: dayAfter("2026-12-07T01:00:00.000Z", offset) }).read();
    assert.deepEqual(classRecords(first, "a"), [`standard>judgment none settled ${settled}`]);
    const next = linear(source, { now: dayAfter("2026-12-07T01:00:00.000Z", 60_000) });
    await next.read(baselineOf(first));
    assert.deepEqual(commentReads(next.calls), readsAfter, String(offset));
  }
});

void test("CAI-5462: a refusal mid-comments sends nothing more and leaves the rest not read while membership reads; an abort fails the read; too many pages is truncated and not retried", async () => {
  const ids = Array.from({ length: 12 }, (_, index) => `issue-${index}`);
  const swaps = Object.fromEntries(ids.map((id) => [id, { history: [relabel(`${id}-h`, "2026-12-07T01:00:00.000Z", [judgment], [standard])] }]));
  const limited = () => new Response(JSON.stringify({ errors: [{ message: "slow down", extensions: { code: "RATELIMITED" } }] }), { status: 429, headers: { "retry-after": "60" } });
  const refused = linear({ issues: ids.map((id) => issue(id)), details: swaps, respond: (call) => call.name === "IssueCommentPages" ? limited() : undefined }, { pageSize: 100 });
  const result = await refused.read();
  assert.deepEqual([failure(result), new Set(ids.flatMap((id) => classRecords(result, id))), refused.calls.filter((call) => call.name === "IssueCommentPages").length],
    ["read", new Set(["standard>judgment not-read"]), 1]);
  const controller = new AbortController();
  const aborted = linear({ issues: [issue("a")], details: { a: swaps["issue-0"]! }, respond: (call) => {
    if (call.name !== "IssueCommentPages") return undefined;
    controller.abort();
    throw new Error("socket closed");
  } });
  assert.equal(failure(await aborted.read(undefined, controller.signal)), "aborted");
  const chatty: Source = { issues: [issue("a")], details: { a: swaps["issue-0"]! }, nestedPage: 1,
    comments: { a: Array.from({ length: 5 }, (_, index) => comment(`c${index}`, "2026-12-07T01:00:00.000Z", "a note")) } };
  const truncated = await linear(chatty).read();
  assert.deepEqual(classRecords(truncated, "a"), ["standard>judgment truncated"]);
  const next = linear(chatty);
  await next.read(baselineOf(truncated));
  assert.deepEqual(commentReads(next.calls), []);
});

void test("CAI-5462: class labels read from every page, and a failed label page fails the read rather than finding no changes", async () => {
  const source: Source = { issues: [issue("a", "backlog", { labelIds: [judgment] })], nestedPage: 1 };
  const paged = linear(source);
  assert.deepEqual([present(await paged.read(), "a").classLabels, paged.calls.filter((call) => call.name === "ClassLabels").length], [["judgment"], 5]);
  const broken = linear({ ...source, respond: (call, count) => call.name === "ClassLabels" && count === 2 ? { errors: [{ message: "boom" }], data: null } : undefined });
  assert.equal(failure(await broken.read()), "source-error");
});

void test("CAI-5462: class history and the unreadable count round-trip through the store", async () => {
  const opened = TrackedWorkStore.open(join(directory, "class.sqlite"), { databaseFactory: () => new DatabaseSync(":memory:") });
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  const projectRef = { connectionId: "linear-work", externalId: "project-1" };
  const read = await linear({ issues: [issue("a", "backlog", { labelIds: [judgment] })], details: { a: { history: [relabel("h1", "2026-12-07T01:00:00.000Z", [judgment], [standard])] } },
    comments: { a: [comment("c1", "2026-12-07T01:01:00.000Z", fence("standard", "judgment")), comment("c2", "2026-12-07T01:02:00.000Z", fence("standard", "standard"))] } }).read();
  const begun = opened.store.beginRefresh(projectRef, { role: "membership" }, "2026-12-07T02:00:00.000Z");
  assert.equal(begun.kind === "begun" ? opened.store.commitRefresh(begun.ticket, read.membership).kind : begun.kind, "accepted");
  const observation = opened.store.readObservation(projectRef, { role: "membership" });
  const stored = "confirmed" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot.members[0] : undefined;
  const { classLabels, classChanges, classCommentsUnreadable } = present(read, "a");
  assert.deepEqual(stored?.presence === "present" && [stored.classLabels, stored.classChanges, stored.classCommentsUnreadable], [classLabels, classChanges, classCommentsUnreadable]);
  assert.equal(classCommentsUnreadable, 1);
  opened.store.close();
});

void test("CAI-5558: a read returns the project's Linear UUID, lower-cased, once its first page resolved, and none before that or for a malformed ID", async (context) => {
  const failLater = (call: Call) => call.name === "ProjectIssues" && call.variables.after === "2" ? { errors: [{ message: "boom" }], data: null } : undefined;
  const failFirst = (call: Call) => call.name === "ProjectIssues" ? { errors: [{ message: "boom" }], data: null } : undefined;
  const missing = (call: Call) => call.name === "ProjectIssues" ? { errors: [notFound("project", "Project")], data: null } : undefined;
  const three = [issue("a"), issue("b"), issue("c")];
  const rows: readonly Readonly<{ name: string; source: Source; outcomes: readonly [string, string]; canonicalProjectId: string | undefined }>[] = [
    { name: "a full read", source: { issues: three }, outcomes: ["read", "read"], canonicalProjectId: PROJECT_UUID },
    { name: "an upper-case ID", source: { issues: three, projectId: PROJECT_UUID.toUpperCase() }, outcomes: ["read", "read"], canonicalProjectId: PROJECT_UUID },
    { name: "a later page that fails", source: { issues: three, respond: failLater }, outcomes: ["read", "source-error"], canonicalProjectId: PROJECT_UUID },
    { name: "a first page that fails", source: { issues: three, respond: failFirst }, outcomes: ["source-error", "source-error"], canonicalProjectId: undefined },
    { name: "a project Linear does not find", source: { issues: three, respond: missing }, outcomes: ["absent", "absent"], canonicalProjectId: undefined },
    { name: "an ID that is not a UUID", source: { issues: three, projectId: "0a1b2c3d4e5f" }, outcomes: ["read", "read"], canonicalProjectId: undefined },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const result = await linear(row.source).read();
      const outcome = (read: MembershipRead["project"] | MembershipRead["membership"]) => read.outcome === "failed" ? read.failure : read.outcome;
      assert.deepEqual([outcome(result.project), outcome(result.membership)], row.outcomes);
      assert.equal(result.canonicalProjectId, row.canonicalProjectId);
      assert.equal("canonicalProjectId" in result, row.canonicalProjectId !== undefined, "no key at all when there is no ID");
    });
  }
});

void test("every page of a workspace's teams arrives with the address name Linear gives", async () => {
  const teams = ["CAI", "PER", "OPS", "WEB", "APP"];
  const { calls, teamKeys } = linear({ issues: [], nestedPage: 2, workspace: { urlKey: "cairn", teams } });
  assert.deepEqual(await teamKeys(), { kind: "read", workspace: "cairn", teamKeys: teams });
  assert.deepEqual(calls.map((call) => call.variables.after), [null, "2", "4"]);
});

void test("a team key read sends nothing once the single-read share is used", async () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let sent = 0; sent < 250; sent += 1) quota.settle((quota.admit("single") as { spend: Spend }).spend, 1);
  const { calls, teamKeys } = linear({ issues: [], workspace: { urlKey: "cairn", teams: ["CAI"] } }, { quota });
  assert.deepEqual([await teamKeys(), calls.length], [{ kind: "failed", reason: "hourly-request-budget" }, 0]);
});

void test("a webhook read tells off or archived from on, leaves one Linear lacks or hides unknown, and sends nothing without room in the hour", async () => {
  const state = (enabled: boolean, archivedAt: string | null = null) => ({ data: { webhook: { enabled, archivedAt } } });
  const refused = (type: string) => ({ errors: [{ message: "Refused", extensions: { type }, path: ["webhook"] }], data: null });
  const rows = [
    [state(true), { kind: "read", paused: false }], [state(false), { kind: "read", paused: true }], [state(true, "2026-12-20T00:00:00.000Z"), { kind: "read", paused: true }],
    [{ errors: [notFound("webhook", "Webhook")], data: null }, { kind: "unknown" }], [refused("forbidden"), { kind: "unknown" }],
    [Response.json({ errors: [] }, { status: 403 }), { kind: "unknown" }], [Response.json({ errors: [] }, { status: 401 }), { kind: "unknown" }],
    [refused("internal error"), { kind: "failed", reason: "source-error" }], [Response.json({}, { status: 500 }), { kind: "failed", reason: "http-500" }],
    [{ data: { webhook: {} } }, { kind: "failed", reason: "malformed-response" }],
  ] as const;
  for (const [reply, expected] of rows) assert.deepEqual(await linear({ issues: [], respond: () => reply }).webhook(), expected);
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let sent = 0; sent < 250; sent += 1) quota.settle((quota.admit("single") as { spend: Spend }).spend, 1);
  const { calls, webhook } = linear({ issues: [] }, { quota });
  assert.deepEqual([await webhook(), calls.length], [{ kind: "quota", reason: "hourly-request-budget" }, 0]);
});

const ticketReply = (extra: Record<string, unknown> = {}) => () => ({ data: { issue: {
  identifier: "OPS-7", previousIdentifiers: ["CAI-1"], title: "Moved", updatedAt: "2026-12-05T11:00:00.000Z", trashed: null, state: { name: "Duplicate", type: "duplicate" }, project: null, ...extra,
} } });

void test("scheduled decision ticket reads use the poll share", async () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let count = 0; count < 250; count += 1) {
    const admission = quota.admit("single");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  const { driver, calls } = linear({ issues: [], respond: () => ({ data: { issue0: { trashed: false, state: { type: "started" } } } }) }, { quota });
  assert.deepEqual((await driver.readDecisionTicketStates(["FAKE-17"], new AbortController().signal)).reads.get("FAKE-17"), { kind: "read", state: "started" });
  assert.equal(calls.length, 1);
});

void test("scheduled ticket text reads use the poll share", async () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let count = 0; count < 250; count += 1) {
    const admission = quota.admit("single");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  const { driver, calls } = linear({ issues: [], respond: ticketReply({ id: "issue-17", description: "A decision" }) }, { quota });
  const answer = await driver.readTicket("FAKE-17", new AbortController().signal, "text", "poll");
  assert.equal(answer.kind, "read");
  if (answer.kind === "read") assert.equal(answer.description, "A decision");
  assert.equal(calls.length, 1);
});

void test("checking a key uses the single share when the polls are full", async () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let count = 0; count < 1_000; count += 1) {
    const admission = quota.admit("poll");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  const fake = fakeLinear({ issues: [], respond: () => ({ data: { viewer: { organization: { id: "org", urlKey: "example" } } } }) });
  assert.deepEqual(await LinearDriver.checkKey({ fetch: fake.fetchRequest, quota }, "fixture", new AbortController().signal),
    { kind: "confirmed", organizationId: "org", urlKey: "example" });
  assert.equal(fake.calls.length, 1);
});

void test("a ticket read asks for no description or comment and carries the key and category Linear gives", async () => {
  const { calls, ticket } = linear({ issues: [], respond: ticketReply() });
  assert.deepEqual(await ticket("CAI-1"), { kind: "read", ticket: {
    key: "OPS-7", title: "Moved", status: { name: "Duplicate", category: "canceled" }, project: null, updatedAt: "2026-12-05T11:00:00.000Z",
  }, earlierKeys: ["CAI-1"], project: null });
  assert.deepEqual([calls.length, calls[0]!.variables, /description|comment/u.test(calls[0]!.query)], [1, { id: "CAI-1" }, false]);
});

void test("a start ticket read asks for labels and blockers once and marks omitted or paged lists incomplete", async () => {
  const full = linear({ issues: [], respond: ticketReply({
    id: "issue-1", description: null,
    labels: { nodes: [{ name: "standard", parent: { name: "Complexity" } }, { name: "bug", parent: null }], pageInfo: { hasNextPage: true } },
    inverseRelations: { nodes: [{ type: "blocks", issue: { id: "b1", identifier: "CAI-9", state: { name: "Done", type: "completed" } } }], pageInfo: { hasNextPage: false } },
  }) });
  const read = await full.driver.readTicket("CAI-1", new AbortController().signal, true);
  assert.equal(read.kind, "read");
  if (read.kind === "read") {
    assert.deepEqual(read.start?.facts, {
      key: "OPS-7", project: null, stateType: "canceled",
      labels: [{ name: "bug", group: null }, { name: "standard", group: "Complexity" }], labelsIncomplete: true,
      blockers: [{ key: "CAI-9", stateType: "completed" }], blockersIncomplete: false,
    });
  }
  assert.deepEqual([full.calls.length, /labels\(first: 50\)/u.test(full.calls[0]!.query), /parent \{ name \}/u.test(full.calls[0]!.query)], [1, true, true]);
  const missing = await linear({ issues: [], respond: ticketReply({ id: "issue-1", description: null }) }).driver.readTicket("CAI-1", new AbortController().signal, true);
  assert.equal(missing.kind, "read");
  if (missing.kind === "read") {
    assert.deepEqual(missing.start?.facts, { key: "OPS-7", project: null, stateType: "canceled", labels: [], labelsIncomplete: true, blockers: [], blockersIncomplete: true });
  }
});

void test("poll pressure counts scheduled sends separately from reserved sends", () => {
  const quotas = [new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z")), new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"))];
  for (const [index, quota] of quotas.entries()) {
    for (let count = 0; count < HOURLY_REQUEST_BUDGET / 5; count += 1) {
      const admission = quota.admit(index === 0 ? "single" : "poll");
      assert.ok("spend" in admission);
      quota.settle(admission.spend, 1);
    }
  }
  assert.deepEqual(quotas.map((quota) => quota.pollingCrowded()), [false, true]);
});

void test("a missing or trashed ticket is not found, a limit is quota and another error is failed", async () => {
  const rows = [
    ["missing", () => ({ errors: [notFound("issue")], data: null }), "not-found"],
    ["trashed", ticketReply({ trashed: true }), "not-found"],
    ["rate limit", () => ({ errors: [{ message: "slow down", extensions: { code: "RATELIMITED" } }], data: null }), "quota"],
    ["other error", () => ({ errors: [{ message: "refused" }], data: null }), "failed"],
  ] as const;
  const kinds = [];
  for (const [name, respond] of rows) kinds.push([name, (await linear({ issues: [], respond }).ticket("CAI-1")).kind]);
  assert.deepEqual(kinds, rows.map(([name, , kind]) => [name, kind]));
});

/** Answers a plan ticket request by key; a key `rows` leaves out is not found, which nulls the whole reply as Linear does. */
const planTickets = (rows: Readonly<Record<string, object>>) => (call: Call) => {
  if (call.name !== "IssueTickets") return undefined;
  const asked = Object.entries(call.variables).map(([variable, key]) => [variable.replace("id", "issue"), rows[String(key)]] as const);
  const gone = asked.find(([, row]) => row === undefined);
  return gone === undefined ? { data: Object.fromEntries(asked) } : { errors: [notFound(gone[0])], data: null };
};
const planTicket = (key: string, type = "completed", extra: object = {}) => ({ id: `uuid-${key}`, identifier: key, url: `https://localhost/issue/${key}`, trashed: null, description: null, state: { name: type, type }, inverseRelations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, ...extra });

void test("plan tickets are asked twenty-five to a request, archived ones answer, and a missing, trashed or unreadable one leaves the others", async () => {
  const keys = Array.from({ length: 27 }, (_, index) => `PER-${index + 1}`);
  const all = Object.fromEntries(keys.map((key) => [key, planTicket(key, "completed", { archivedAt: "2026-11-01T00:00:00.000Z" })]));
  const whole = linear({ issues: [], respond: planTickets(all) });
  const complete = await whole.tickets(keys);
  assert.deepEqual([whole.calls.length, complete.cost.requests, complete.reads.size], [2, 2, 27]);
  assert.deepEqual(complete.reads.get("PER-27"), { kind: "answered", ticket: { issueId: "uuid-PER-27", key: "PER-27", url: "https://localhost/issue/PER-27", statusName: "completed", category: "completed", blockedBy: [], descriptionWait: null } });
  const { "PER-1": missing, ...rest } = all;
  void missing;
  const mixed = linear({ issues: [], respond: planTickets({ ...rest, "PER-2": planTicket("PER-2", "started", { trashed: true }), "PER-3": planTicket("PER-3", "unheard-of"), "PER-4": planTicket("OPS-4", "started") }) });
  const { reads } = await mixed.tickets(keys.slice(0, 10));
  assert.deepEqual(keys.slice(0, 5).map((key) => { const read = reads.get(key); return read?.kind === "answered" ? read.ticket && [read.ticket.key, read.ticket.category] : read?.reason; }),
    [null, null, "malformed-response", ["OPS-4", "started"], ["PER-5", "completed"]]);
  assert.equal([...reads.values()].filter((read) => read.kind === "answered").length, 9);
});

void test("each plan ticket's answer carries the start of the request that brought it", async () => {
  const keys = Array.from({ length: 27 }, (_, index) => `PER-${index + 1}`);
  let time = Date.parse("2026-12-01T00:00:00.000Z");
  const { tickets } = linear({ issues: [], respond: planTickets(Object.fromEntries(keys.map((key) => [key, planTicket(key)]))) }, { now: () => new Date(time += 1_000) });
  const { askedAt } = await tickets(keys);
  assert.ok(askedAt!.get("PER-1")! === askedAt!.get("PER-25") && askedAt!.get("PER-26")! > askedAt!.get("PER-25")!);
});

void test("descriptions are asked ten to a request and nothing else is, and a missing or unreadable one leaves the others", async () => {
  const ids = Array.from({ length: 11 }, (_, index) => `issue-${index}`);
  const rows: Record<string, object> = Object.fromEntries(ids.map((id) => [id, { description: `text of ${id}` }]));
  Object.assign(rows, { "issue-1": { description: null }, "issue-2": { description: 7 } });
  delete rows["issue-3"];
  const { descriptions, calls } = linear({ issues: [], respond: (call) => {
    const asked = Object.entries(call.variables).map(([variable, id]) => [variable.replace("id", "issue"), rows[String(id)]] as const);
    const gone = asked.find(([, row]) => row === undefined);
    return gone === undefined ? { data: Object.fromEntries(asked) } : { errors: [notFound(gone[0])], data: null };
  } });
  const { reads } = await descriptions(ids);
  assert.deepEqual([calls[0]!.name, Object.keys(calls[0]!.variables).length, /fragment Fields on Issue \{ description \}/u.test(calls[0]!.query)], ["IssueDescriptions", 10, true]);
  assert.deepEqual(["issue-0", "issue-1", "issue-2", "issue-3", "issue-10"].map((id) => reads.get(id)), [
    { kind: "answered", found: true, description: "text of issue-0" }, { kind: "answered", found: true, description: null }, { kind: "failed", reason: "malformed-response" },
    { kind: "answered", found: false, description: null }, { kind: "answered", found: true, description: "text of issue-10" },
  ]);
});

void test("a plan ticket read stops at the single-read share and sends nothing once aborted", async () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let sent = 0; sent < 250; sent += 1) quota.settle((quota.admit("single") as { spend: Spend }).spend, 1);
  const short = linear({ issues: [], respond: planTickets({}) }, { quota });
  assert.deepEqual([(await short.tickets(["PER-1"])).reads.get("PER-1"), short.calls.length], [{ kind: "failed", reason: "hourly-request-budget" }, 0]);
  const stopped = linear({ issues: [], respond: planTickets({}) });
  assert.deepEqual([(await stopped.tickets(["PER-1"], AbortSignal.abort())).reads.get("PER-1"), stopped.calls.length], [{ kind: "failed", reason: "aborted" }, 0]);
});

void test("a Linear that never answers ends the whole plan ticket read after one request timeout, whatever its size", async (context) => {
  const limit = new AbortController();
  const timeouts = context.mock.method(AbortSignal, "timeout", () => limit.signal);
  const sent = Promise.withResolvers<void>();
  const fetchRequest = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    if (init.signal!.aborted) return reject(new Error("cut"));
    init.signal!.addEventListener("abort", () => reject(new Error("cut")));
    sent.resolve();
  });
  const now = () => new Date("2026-12-05T12:00:00.000Z");
  const driver = new LinearDriver({ connectionId: "linear-work", connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 }, keySource: keyFileSource(tokenPath), fetchRequest, now, quota: new LinearQuota(now) });
  const reading = driver.readTickets(Array.from({ length: 30 }, (_, index) => `PER-${index}`), new AbortController().signal);
  await sent.promise;
  limit.abort();
  const { reads, cost } = await reading;
  assert.deepEqual([cost.requests, reads.size, new Set([...reads.values()].map((read) => read.kind === "failed" && read.reason))], [1, 30, new Set(["timeout"])]);
  assert.deepEqual(new Set(timeouts.mock.calls.map((call) => call.arguments[0] as unknown)), new Set([REQUEST_TIMEOUT_MS]));
});

void test("a time limit in the middle of a batch's one-by-one retry keeps the answers Linear already gave", async (context) => {
  const limit = new AbortController();
  context.mock.method(AbortSignal, "timeout", () => limit.signal);
  const answer = planTickets({ "PER-2": planTicket("PER-2"), "PER-3": planTicket("PER-3") });
  // Request 1 asks for all three and fails on PER-1. Requests 2 and 3 ask for PER-1 and PER-2, and the limit ends the read there.
  const { tickets, calls } = linear({ issues: [], respond: (call, count) => { if (count === 3) queueMicrotask(() => limit.abort()); return answer(call); } });
  const { reads } = await tickets(["PER-1", "PER-2", "PER-3"]);
  assert.deepEqual([calls.length, [...reads.values()].map((read) => read.kind === "failed" ? read.reason : read.ticket?.key ?? null)], [3, [null, "PER-2", "timeout"]]);
});

void test("a plan ticket read opens its key once inside the time limit, and a key that fails or never comes fails every ticket", async (context) => {
  const limit = new AbortController();
  context.mock.method(AbortSignal, "timeout", () => limit.signal);
  const now = () => new Date("2026-12-05T12:00:00.000Z");
  const keys = Array.from({ length: 30 }, (_, index) => `PER-${index}`);
  let opened = 0;
  const readWith = (key: Promise<Readonly<{ kind: "failed"; reason: "credential-store-unavailable" }>>) => new LinearDriver({ connectionId: "linear-work",
    connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 }, now, quota: new LinearQuota(now),
    keySource: () => { opened += 1; return key; }, fetchRequest: () => assert.fail("nothing is sent") }).readTickets(keys, new AbortController().signal);
  const reasons = async (reading: ReturnType<typeof readWith>) => [...new Set([...(await reading).reads.values()].map((read) => read.kind === "failed" && read.reason))];
  assert.deepEqual([await reasons(readWith(Promise.resolve({ kind: "failed", reason: "credential-store-unavailable" }))), opened], [["credential-store-unavailable"], 1]);
  const cut = reasons(readWith(new Promise(() => {})));
  limit.abort();
  const turns = async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve)); return "still waiting"; };
  assert.deepEqual([await Promise.race([cut, turns()]), opened], [["timeout"], 2]);
});

void test("with the single-read share used a ticket read sends nothing, and the poll still runs", async () => {
  const quota = new LinearQuota(() => new Date("2026-12-05T12:00:00.000Z"));
  for (let sent = 0; sent < 250; sent += 1) quota.settle((quota.admit("single") as { spend: Spend }).spend, 1);
  const { calls, ticket, links } = linear({ issues: [], respond: (call) => call.name === "TicketByKey" ? ticketReply()() : undefined }, { quota });
  assert.deepEqual([await ticket("CAI-1"), calls.length], [{ kind: "quota", reason: "hourly-request-budget" }, 0]);
  assert.equal((await links(["one"])).get("one")?.outcome, "read");
});

void test("one missing ticket among twenty-five leaves the other twenty-four read, for ten extra requests", async () => {
  const ids = Array.from({ length: 25 }, (_, index) => `issue-${index}`);
  const { links, calls } = linear({ issues: [], details: { "issue-13": "missing" } });
  const results = await links(ids);
  assert.deepEqual(ids.map((id) => results.get(id)?.outcome), ids.map((id) => id === "issue-13" ? "absent" : "read"));
  assert.deepEqual(calls.map((call) => Object.keys(call.variables).filter((name) => /^id\d+$/u.test(name)).length), [25, 5, 5, 5, 1, 1, 1, 1, 1, 5, 5]);
});

void test("a state or class label created between two reads of one round gives the stored ticket a full read gives", async () => {
  const team = String((issue("x").team as { id: string }).id);
  const history = [move("h1", "2026-12-04T00:00:00.000Z", "backlog", "started")];
  const rows = [
    { name: "a new state", before: { teamStates: { [team]: ["state-backlog"] } }, after: { teamStates: { [team]: ["state-backlog", "state-started"] } }, ticket: issue("a", "started"), details: { a: { history } }, reread: 1 },
    { name: "a new class label", before: { labels: [] }, after: {}, ticket: issue("a", "backlog", { labelIds: [classLabel("judgment")] }), details: {}, reread: 0 },
  ];
  for (const { name, before, after, ticket, details, reread } of rows) {
    const full = await linear({ issues: [ticket], details, ...after }).read();
    let later = false;
    const source: Source = { issues: [ticket], details, respond: (call) => call.name === "ClassLabels" && !later && "labels" in before ? { data: { issueLabels: { nodes: [], pageInfo: { hasNextPage: false } } } }
      : call.name === "WorkspaceStates" && !later && "teamStates" in before ? { data: { workflowStates: { nodes: [{ id: "state-backlog", name: "Backlog", team: { id: team } }], pageInfo: { hasNextPage: false } } } } : undefined };
    const driver = linear({ teamStates: "teamStates" in after ? after.teamStates : {}, ...source });
    const close = driver.openRound();
    await driver.read(baselineOf(full));
    later = true;
    const sent = driver.calls.length;
    const second = await driver.read(baselineOf(full));
    close();
    assert.deepEqual(members(second), members(full), name);
    // A state the held list lacks costs a detail read, never a ticket read as before.
    assert.equal(askedIds(driver.calls.slice(sent), "IssueDetails").length, reread, name);
  }
});

void test("a failed class label read fails only its own project, and the next project of the round asks again", async () => {
  let failing = false;
  const { read, openRound, calls } = linear({ issues: [issue("a")], respond: (call) => failing && call.name === "ClassLabels" ? { errors: [{ message: "boom" }], data: null } : undefined });
  const baseline = baselineOf(await read());
  const close = openRound();
  failing = true;
  assert.equal(failure(await read(baseline)), "source-error");
  failing = false;
  assert.equal(failure(await read(baseline)), "read");
  close();
  assert.equal(calls.filter((call) => call.name === "ClassLabels").length, 3);
});

void test("a review state added after a round first read the states is read again before the read is refused", async () => {
  const teamStates: Record<string, string[]> = { "team-a": ["s1"] };
  const { read, openRound, calls } = linear({ issues: [issue("a")], teamStates }, { reviewStates: { "team-a": ["s1", "s2"] } });
  teamStates["team-a"] = ["s1", "s2"];
  const close = openRound();
  assert.equal(failure(await read()), "read");
  teamStates["team-a"] = ["s1"];
  assert.equal(failure(await read()), "read");
  close();
  const close2 = openRound();
  assert.equal(failure(await read()), "review-state-not-in-team");
  teamStates["team-a"] = ["s1", "s2"];
  assert.equal(failure(await read()), "read");
  close2();
  assert.equal(calls.filter((call) => call.name === "WorkspaceStates").length, 3);
});

void test("a leading code fence is not a wait label", () => {
  for (const description of ["~~~~Trigger: example", "```Trigger: example"]) {
    assert.equal(parseDescriptionWait(description), null, description);
  }
});

void test("wait headings after an introduction hold the ticket", () => {
  for (const heading of ["## Waits for:", "### Trigger:", "## **Waits for:**", "### **Trigger**:"]) {
    assert.equal(parseDescriptionWait(`Introduction.\n${heading}\nnext deploy`), "next deploy", heading);
  }
});

void test("membership reads retain wait kind while preserving words across refresh and reset", async () => {
  const source = (description: string) => ({ issues: [issue("a", "backlog")], details: { a: { description } },
    teamStates: { [String((issue("a").team as { id: string }).id)]: ["state-backlog"] } });
  const first = await linear(source("Trigger: demand")).read();
  assert.deepEqual([present(first, "a").descriptionWait, present(first, "a").descriptionWaitKind], ["demand", "trigger"]);
  const again = linear(source("Waits for: demand"));
  const second = await again.read(baselineOf(first));
  assert.deepEqual([present(second, "a").descriptionWait, present(second, "a").descriptionWaitKind], ["demand", "wait"]);
  assert.deepEqual(askedIds(again.calls, "IssueDetails"), []);
  const third = await linear(source("Ready now")).read(baselineOf(second));
  assert.deepEqual([present(third, "a").descriptionWait, present(third, "a").descriptionWaitKind], [null, undefined]);
});

void test("a fence closes only on a matching fence with no trailing text", () => {
  for (const marker of ["```", "~~~"]) {
    const description = `Introduction.\n${marker}md\n${marker}example\n**Waits for:**\ndeploy\n${marker}`;
    assert.equal(parseDescriptionWait(description), null, marker);
  }
});

void test("bold metadata and bold wait labels after an introduction are recognized", () => {
  assert.equal(parseDescriptionWait("**dedupe_key:** test\n**Searched:** existing\nWaits for: deploy"), "deploy");
  for (const label of ["**Waits for:**", "**Waits for**:", "**Trigger:**", "**Trigger**:"]) {
    assert.equal(parseDescriptionWait(`Introduction.\n${label} deploy`), "deploy", label);
  }
  assert.equal(parseDescriptionWait("Normal start.\nWaits for: later"), null);
});

void test("an empty wait label does not take its value from a later section or fence", () => {
  for (const next of ["# Next section\nSome text", "```md\nExample\n```", "~~~md\nExample\n~~~"]) {
    assert.equal(parseDescriptionWait(`Introduction.\n**Waits for:**\n\n${next}`), DESCRIPTION_WAIT_EMPTY, next);
  }
});

void test("description waits follow metadata and standalone labels outside quoted text and code", () => {
  const cases: readonly (readonly [string, string | null])[] = [
    ["dedupe_key: test\nSearched: existing issues\nWaits for: deploy", "deploy"],
    ["dedupe_key: test\nTrigger: demand", "demand"],
    ["Problem description.\n\n**Waits for:**\nDeploy", "Deploy"],
    ["Problem description.\n\n**Trigger:**\nDemand", "Demand"],
    ["Problem description.\n\nWaits for:\nDeploy", "Deploy"],
    ["Problem mentions Waits for: deploy in a sentence.", null],
    ["Problem description.\n> **Waits for:**\n> deploy", null],
    ["Problem description.\n```md\n**Trigger:**\nDemand\n```", null],
  ];
  for (const [description, expected] of cases) assert.equal(parseDescriptionWait(description), expected, description);
});

void test("detail, blocker and outside batches parse leading Waits for and Trigger descriptions, reuse replaces descriptionWait, and outside batches paginate blockers", async () => {
  const longText = "x".repeat(250);
  const parsed: readonly (readonly [string | null, string | null])[] = [
    ["Waits for: PR #12", "PR #12"],
    ["**Waits for:** PR #12", "PR #12"],
    ["- Waits for: PR #12", "PR #12"],
    ["1. Waits for: PR #12", "PR #12"],
    ["## Waits for: PR #12", "PR #12"],
    ["> Waits for: PR #12", "PR #12"],
    ["> **Trigger:**\n> - Web V1 ships", "Web V1 ships"],
    ["**Trigger**:\n- Web V1 ships", "Web V1 ships"],
    ["\n**Waits for:**\n   ", DESCRIPTION_WAIT_EMPTY],
    [`Waits for: ${longText}`, "x".repeat(200)],
    ["Waits for: not-read", "not-read"],
    ["Normal start.\nWaits for: later", null],
    [null, null],
  ];
  for (const [raw, want] of parsed) assert.equal(parseDescriptionWait(raw), want, String(raw));
  const firstRead = await linear({ issues: [issue("a", "backlog")], details: { a: { description: "**Waits for:** PR #9" } } }).read();
  assert.equal(present(firstRead, "a").descriptionWait, "PR #9");
  const baseline = baselineOf(firstRead);
  const cleared = linear({ issues: [issue("a", "backlog")], details: { a: { description: "Ready now" } }, teamStates: { [String((issue("a").team as { id: string }).id)]: ["state-backlog"] } });
  const reused = await cleared.read(baseline);
  assert.equal(present(reused, "a").descriptionWait, null);
  assert.deepEqual(askedIds(cleared.calls, "IssueDetails"), [], "unchanged open member refreshes descriptionWait via blocker batch");
  const rel = (id: string, key: string) => ({ type: "blocks", issue: { id, identifier: key, state: { type: "started", name: "In Progress" } } });
  const outsideDriver = linear({
    issues: [],
    details: { "uuid-PER-1": { relations: [rel("b1", "CAI-1"), rel("b2", "CAI-2")] } },
    nestedPage: 1,
    respond: (call) => call.name !== "IssueTickets" ? undefined : {
      data: { issue0: planTicket("PER-1", "unstarted", {
        ...(call.query.includes("description") ? { description: "**Trigger:**\nAfter deploy" } : {}),
        ...(call.query.includes("inverseRelations(") ? { inverseRelations: { nodes: [rel("b1", "CAI-1")], pageInfo: { hasNextPage: true, endCursor: "1" } } } : {}),
      }) },
    },
  });
  const outsideRead = await outsideDriver.tickets(["PER-1"]);
  const answer = outsideRead.reads.get("PER-1");
  assert.ok(answer?.kind === "answered" && answer.ticket !== null);
  assert.deepEqual([answer.ticket.descriptionWait, answer.ticket.blockedBy], ["After deploy", [
    { issueId: "b1", identifier: "CAI-1", category: "started" },
    { issueId: "b2", identifier: "CAI-2", category: "started" },
  ]]);
});

void test("a stored ticket from before earlier keys were kept is read again", async () => {
  const first = await linear({ issues: [issue("a")] }).read();
  const baseline = baselineOf(first);
  const old = { ...baseline, members: baseline.members.map((member) =>
    Object.fromEntries(Object.entries(member).filter(([name]) => name !== "previousIdentifiers")) as typeof member) };
  for (const [stored, reread] of [[baseline, false], [old, true]] as const) {
    const again = linear({ issues: [issue("a")] });
    await again.read(stored);
    assert.equal(again.calls.some(({ name }) => name === "IssueDetails"), reread);
  }
});
