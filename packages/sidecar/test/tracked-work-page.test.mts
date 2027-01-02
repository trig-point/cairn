import assert from "node:assert/strict";
import test from "node:test";
import { GITHUB_HOST } from "@cairn/contract/config";
import type { EvidenceRole, ExternalRef, ScopeFor, StoredSnapshot, TrackedItem, WorkflowCategory } from "@cairn/contract/tracked-work";
import { encodeReviewTokensList, encodeTrackedWorkPage, encodeTrackedWorkSummary, MAX_RETAINED_CROSS_PROJECT_MEMBERS, type NotReportingReason, type TrackedWorkPage, type TrackedWorkPageRequest } from "@cairn/contract/tracked-work-page";
import { buildTrackedWorkPage, buildTrackedWorkSlice, buildTrackedWorkSummary, mergedInWindow, plannedTickets, readyTickets, type ConnectionPolicy, type PageInput } from "../src/tracked-work-page.ts";
import { reviewedAtMergeOf, reviewTokensList } from "../src/tracked-work-review-tokens.ts";
import type { AssignmentClaim } from "../src/tracked-work-attention.ts";
import { PR_STATUS_MAX_AGE_MS } from "../src/tracked-work-limits.ts";
import { decodeOutsideEntries, dueOutsideKeys, encodeOutsideEntries, outsideCategories, type OutsideEntries } from "../src/tracked-work-outside-tickets.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { boardOf, readinessOf } from "../src/tracked-work-ready-waits.ts";
import { ticketVerdicts } from "../src/tracked-work-ready-verdict.ts";
import { blockerStateReader } from "../src/tracked-work-status.ts";
import { refKey, requestKey, type ItemEvidence } from "../src/tracked-work-state.ts";
import { unjoinedExternalId } from "../src/repository-names.ts";
import type { StoredObservation } from "../src/tracked-work-store.ts";
import { KEEL_SNAPSHOT, KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";

const T0 = Date.parse("2026-12-06T10:00:00.000Z");
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const ref = (externalId: string, connectionId = "linear"): ExternalRef => ({ connectionId, externalId });
const policy: ConnectionPolicy = { derive: { refreshIntervalMs: { project: 1e12, membership: 1e12 }, reviewStates: new Map([["team", new Set(["review"])]]) }, staleAfterMs: null };
const ALL: TrackedWorkPageRequest = { directors: { scope: "all" }, project: null };

let sequence = 0;
function row<Role extends EvidenceRole>(scope: ScopeFor<Role>, snapshot: StoredSnapshot<Role> | "absent"): StoredObservation<Role> {
  const times = { sequence: ++sequence, startedAt: iso(0), readAt: iso(0), sourceChangedAt: null };
  const latest = { ...times, outcome: snapshot === "absent" ? "absent" : "read", failure: null } as const;
  if (snapshot === "absent") return { scope, latest, confirmed: { ...times, outcome: "absent", snapshot: null }, lastGood: null };
  return { scope, latest, confirmed: { ...times, outcome: "read", snapshot }, lastGood: { ...times, snapshot } };
}

type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
const STATES: ReadonlyMap<string, WorkflowCategory> = new Map([["backlog", "backlog"], ["todo", "unstarted"], ["doing", "started"], ["review", "started"], ["done", "completed"], ["dropped", "canceled"], ["new", "triage"]]);
function member(id: string, state: string, blockedBy: Member["blockedBy"] = []): Member {
  const category = STATES.get(state)!;
  const completedAt = category === "completed" ? iso(-10) : null;
  return {
    issueRef: ref(id), presence: "present", identifier: id, title: `Ticket ${id}`, url: `https://linear.app/cai/issue/${id}`,
    teamId: "team", workflowStateId: state, workflowStateName: state, category, priorityRank: null, transitions: [], blockedBy, descriptionWait: null,
    sourceChangedAt: iso(-10), completedAt, completion: completedAt === null ? null : { sourceChangedAt: completedAt, sequence: 1, startedAt: iso(-10) },
  };
}
const blockedByLink = (id: string): Member["blockedBy"][number] => ({ issueRef: ref(id), identifier: id, category: "unstarted", stateName: "Todo" });
const project = (name = "Tracker") => row({ role: "project" }, { name, url: "https://linear.app/cai/project/tracker" });

/** `linkList` pairs a completed member with its confirmed PR links; `mergeList` pairs a PR to its confirmed merge result. */
function evidence(members: readonly Member[] | "absent" | null, linkList: readonly (readonly [string, readonly string[]])[] = [], mergeList: readonly (readonly [string, StoredSnapshot<"merge"> | "absent"])[] = []): ItemEvidence {
  const links = new Map(linkList);
  const merges = new Map(mergeList);
  const present: readonly Member[] = members === null || members === "absent" ? [] : members;
  const completed = present.filter((candidate) => candidate.completion !== null && links.has(candidate.identifier));
  return {
    project: [members === "absent" ? row({ role: "project" }, "absent") : project()],
    membership: members === null || members === "absent" ? [] : [row({ role: "membership" }, { members: [...members] })],
    links: completed.map((done) => ({ subject: done.issueRef, rows: [row({ role: "links", completion: done.completion! }, { links: links.get(done.identifier)!.map((pr) => ({ prRef: ref(pr, "github"), linkGeneration: 1 })) })] })),
    merges: completed.flatMap((done) => links.get(done.identifier)!.filter((pr) => merges.has(pr)).map((pr) => ({
      subject: ref(pr, "github"),
      rows: [row({ role: "merge", memberRef: done.issueRef, completion: done.completion!, linkGeneration: 1 }, merges.get(pr)!)],
    }))),
  };
}

const item = (itemId: string, tier = "now", registeredMinute = 0, abandoned = false): TrackedItem => ({
  projectRef: ref(`project-${itemId}`), words: `Ship ${itemId}`, tier, doneCheck: { kind: "merged-prs" }, itemId,
  abandonment: abandoned ? { recordedAt: iso(0) } : null, registeredAt: iso(registeredMinute), version: 1,
});
const page = (items: readonly Readonly<{ item: TrackedItem; evidence: ItemEvidence }>[], request: TrackedWorkPageRequest = ALL): TrackedWorkPage =>
  buildTrackedWorkPage({ request, evaluatedAt: T0, items, policyFor: () => policy, neglectWindowMs: new Map(), claims: [] });
const detail = (built: TrackedWorkPage) => (built.selection.kind === "project" ? built.selection.detail : assert.fail(`selection ${built.selection.kind}`));

void test("project workflow preserves status order and checks every project team", () => {
  const workflow = { version: 1 as const, postMerge: { statuses: ["Awaiting deploy", "Awaiting proof"], onMerge: "Awaiting deploy", onDeploy: "Awaiting proof", onVerify: "Done" } };
  const reads = { ...evidence([]), workflow: [row({ role: "workflow", repository: null }, workflow)],
    workflowTeams: [row({ role: "workflow-teams" }, { teams: [{ id: "team-one", name: "One", states: ["Awaiting deploy"] },
      { id: "team-two", name: "Two", states: ["Awaiting proof", "Done"] }] })] };
  const noSource = { kind: "status", text: ".cairn/workflow.json: onDeploy has no deploySource" };
  assert.deepEqual(detail(page([{ item: item("one"), evidence: reads }])).workflow, { statuses: ["Awaiting deploy", "Awaiting proof", "Done"], problems: [noSource] });
  const manyTeams = { ...reads, workflowTeams: [row({ role: "workflow-teams" }, { teams: [{ id: "team-one", name: "One", states: [] }, { id: "team-two", name: "Two", states: [] }] })] };
  assert.ok(detail(page([{ item: item("one"), evidence: manyTeams }])).workflow?.problems.slice(0, 3).every((problem) => problem.text.includes("in any team")));
  const missing = { ...reads, workflowTeams: [row({ role: "workflow-teams" }, { teams: [{ id: "team-one", name: "One", states: ["Awaiting deploy", "Done"] }] })] };
  assert.deepEqual(detail(page([{ item: item("one"), evidence: missing }])).workflow,
    { statuses: ["Awaiting deploy", "Awaiting proof", "Done"], problems: [{ kind: "status", text: '.cairn/workflow.json: no status "Awaiting proof" in the team' }, noSource] });
});

void test("workflow checks each transition status across all project teams", () => {
  const workflow = { version: 1 as const, postMerge: { statuses: ["Waiting"], onMerge: "Merged", onDeploy: "Deployed", onVerify: "Done" } };
  const reads = { ...evidence([]), workflow: [row({ role: "workflow", repository: null }, workflow)],
    workflowTeams: [row({ role: "workflow-teams" }, { teams: [{ id: "one", name: "One", states: ["Waiting", "Merged"] },
      { id: "two", name: "Two", states: ["Deployed", "Done"] }] })] };
  const noSource = { kind: "status", text: ".cairn/workflow.json: onDeploy has no deploySource" };
  assert.deepEqual(detail(page([{ item: item("one"), evidence: reads }])).workflow?.problems, [noSource]);
  const transitionsOnly = { ...reads, workflow: [row({ role: "workflow", repository: null }, { version: 1, postMerge: { onMerge: "Merged", onDeploy: "Deployed", onVerify: "Done" } })] };
  assert.deepEqual(detail(page([{ item: item("one"), evidence: transitionsOnly }])).workflow?.statuses, ["Merged", "Deployed", "Done"]);
  const missing = { ...reads, workflowTeams: [row({ role: "workflow-teams" }, { teams: [{ id: "one", name: "One", states: ["Waiting"] }] })] };
  assert.deepEqual(detail(page([{ item: item("one"), evidence: missing }])).workflow?.problems,
    [...["Merged", "Deployed", "Done"].map((name) => ({ kind: "status", text: `.cairn/workflow.json: no status "${name}" in the team` })), noSource]);
  const statuses = [...Array(12).keys()].map((index) => `Waiting ${index} ${"x".repeat(100)}`);
  const many = { ...missing, workflow: [row({ role: "workflow", repository: null }, { version: 1, postMerge: { statuses, onMerge: "Merged" } })] };
  assert.equal(detail(page([{ item: item("one"), evidence: many }])).workflow?.problems.length, statuses.length + 1);
});

void test("workflow setting notes flag deploySource mismatches and unread releases", () => {
  const teams = [row({ role: "workflow-teams" }, { teams: [{ id: "team", name: "Team", states: ["Queued", "Live", "Done"] }] })];
  const notesOf = (postMerge: NonNullable<StoredSnapshot<"workflow">["postMerge"]>) =>
    detail(page([{ item: item("one"), evidence: { ...evidence([]), workflow: [row({ role: "workflow", repository: "example/project" }, { version: 1, postMerge })], workflowTeams: teams } }])).workflow?.problems;
  assert.deepEqual([notesOf({ onMerge: "Done" }), notesOf({ onMerge: "Queued", onDeploy: "Live" }), notesOf({ onMerge: "Done", deploySource: { kind: "release" } }),
    notesOf({ onMerge: "Done", onDeploy: "Done", deploySource: { kind: "release" } }), notesOf({ onMerge: "Queued", onDeploy: "Live", deploySource: { kind: "deployment", environment: "prod" } }),
    notesOf({ onMerge: "Queued", onDeploy: "Live", deploySource: { kind: "release" } })], [
    [], [{ kind: "status", text: ".cairn/workflow.json: onDeploy has no deploySource" }], [{ kind: "status", text: ".cairn/workflow.json: deploySource has no onDeploy" }],
    [{ kind: "status", text: ".cairn/workflow.json: onDeploy equals onMerge" }], [{ kind: "status", text: ".cairn/workflow.json: GitHub deployments aren't supported yet" }],
    [{ kind: "status", text: ".cairn/workflow.json: Releases are not read yet" }]]);
});

void test("a failed workflow read reports its problem while retaining the confirmed file", () => {
  const workflow = { version: 1 as const, postMerge: { statuses: ["Awaiting deploy"], onMerge: "Awaiting deploy", onDeploy: "Done", onVerify: "Done" } };
  const prior = row({ role: "workflow", repository: null }, workflow);
  const failed = { ...prior, latest: { ...prior.latest, outcome: "failed" as const, failure: "workflow-invalid" } };
  const reads = { ...evidence([]), workflow: [failed], workflowTeams: [row({ role: "workflow-teams" }, { teams: [{ id: "team", name: "Team", states: ["Awaiting deploy", "Done"] }] })] };
  assert.deepEqual(detail(page([{ item: item("one"), evidence: reads }])).workflow,
    { statuses: ["Awaiting deploy", "Done"], problems: [{ kind: "read", text: ".cairn/workflow.json not read: invalid settings or version" }, { kind: "status", text: ".cairn/workflow.json: onDeploy has no deploySource" }] });
  assert.deepEqual(detail(page([{ item: item("one"), evidence: { ...reads, workflow: [row({ role: "workflow", repository: null }, "absent")] } }])).workflow, { statuses: [], problems: [] });
  assert.equal(detail(page([{ item: item("one"), evidence: { ...reads, workflow: [] } }])).workflow, undefined);
});

for (const failedRead of [false, true]) void test(`project statuses replace ${failedRead ? "a failed" : "a successful"} file read`, () => {
  const file = row({ role: "workflow", repository: null }, { version: 1, postMerge: { statuses: ["File"], onMerge: "Done" } });
  const teams = [row({ role: "workflow-teams" }, { teams: [{ id: "team", name: "Team", states: ["File", "Own", "Done"] }] })];
  const ownStatuses = { kind: "statuses" as const, postMerge: { statuses: ["Own"], onMerge: "Done" } };
  const own = { ...item("one"), workflowOverride: ownStatuses };
  const workflow = failedRead ? [{ ...file, latest: { ...file.latest, outcome: "failed" as const, failure: "workflow-invalid" } }] : [file];
  assert.deepEqual(detail(page([{ item: own, evidence: { ...evidence([]), workflow, workflowTeams: teams } }])).workflow, { statuses: ["Own", "Done"], problems: [], source: ownStatuses });
  if (failedRead) {
    const unread = failed(row({ role: "workflow", repository: null }, "absent"), "no-access");
    assert.deepEqual(detail(page([{ item: own, evidence: { ...evidence([]), workflow: [unread], workflowTeams: teams } }])).workflow, { statuses: ["Own", "Done"], problems: [], source: ownStatuses });
  }
});

void test("project statuses use the saved file when the override is absent", () => {
  const file = row({ role: "workflow", repository: null }, { version: 1, postMerge: { statuses: ["File"], onMerge: "Done" } });
  const teams = [row({ role: "workflow-teams" }, { teams: [{ id: "team", name: "Team", states: ["File", "Own", "Done"] }] })];
  const own = { ...item("one"), workflowOverride: { kind: "statuses" as const, postMerge: { statuses: ["Own"], onMerge: "Done" } } };
  assert.deepEqual(detail(page([{ item: own, evidence: { ...evidence([]), workflow: [file], workflowTeams: teams } }])).workflow?.statuses, ["Own", "Done"]);
  assert.deepEqual(detail(page([{ item: { ...own, workflowOverride: null }, evidence: { ...evidence([]), workflow: [file], workflowTeams: teams } }])).workflow?.statuses, ["File", "Done"]);
});

void test("project workflow uses repositories from already loaded ticket links", () => {
  const completed = member("TEST-1", "done");
  const started = member("TEST-2", "doing");
  const workflow = [row({ role: "workflow", repository: "example/other" }, { version: 1, postMerge: { onMerge: "Other" } }),
    row({ role: "workflow", repository: "example/project" }, { version: 1, postMerge: { onMerge: "Correct" } })];
  for (const members of [[completed], [started], [completed, started]]) {
    const reads = { ...evidence(members, [["TEST-1", ["example/project#1"]]]), workflow };
    const input = { request: ALL, evaluatedAt: T0, items: [{ item: item("one"), evidence: reads }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [],
      startedPrReads: new Map([[refKey(started.issueRef), [{ prRef: ref("example/project#2", "github"), row: { outcome: "unread" as const } }]]]) };
    assert.deepEqual(detail(buildTrackedWorkPage(input)).workflow?.statuses, ["Correct"]);
  }
});

void test("project statuses name any status missing from all teams without a file read", () => {
  const own = { ...item("one"), workflowOverride: { kind: "statuses" as const, postMerge: { onMerge: "Missing" } } };
  const teams = [row({ role: "workflow-teams" }, { teams: [{ id: "team", name: "Team", states: [] }] })];
  assert.deepEqual(detail(page([{ item: own, evidence: { ...evidence([]), workflowTeams: teams } }])).workflow?.problems,
    [{ kind: "status", text: 'Project post-merge setting: no status "Missing" in the team' }]);
});

void test("a chosen repository without a workflow names the repository", () => {
  const chosen = { kind: "repository" as const, repository: "example/chosen" };
  const own = { ...item("one"), workflowOverride: chosen };
  const absent = row({ role: "workflow", repository: "example/chosen" }, "absent");
  for (const read of [absent, failed(absent, "no-access"), failed(absent, "workflow-invalid")]) {
    const shown = detail(page([{ item: own, evidence: { ...evidence([]), workflow: [read] } }])).workflow;
    assert.deepEqual(shown?.source, chosen);
    assert.equal(shown?.problems.some((problem) => problem.kind === "read" && problem.absent === true), read === absent);
    assert.ok(shown?.problems.some((problem) => problem.text.includes("example/chosen")));
  }
});

void test("multiple repositories preserve a confirmed workflow without inventing one", () => {
  const ambiguity = failed(row({ role: "workflow", repository: null }, "absent"), "workflow-multiple-repositories");
  const prior = row({ role: "workflow", repository: "example/project" }, { version: 1, postMerge: { statuses: ["Waiting"], onMerge: "Done" } });
  const workflowOf = (workflow: ItemEvidence["workflow"]) => detail(page([{ item: item("one"), evidence: { ...evidence([member("TEST-1", "done"), member("TEST-2", "done")], [["TEST-1", ["example/project#1"]], ["TEST-2", ["example/other#2"]]]), workflow } }])).workflow;
  assert.equal(workflowOf([ambiguity]), undefined);
  assert.deepEqual(workflowOf([ambiguity, prior])?.statuses, ["Waiting", "Done"]);
  assert.ok(workflowOf([ambiguity, prior])?.problems.some((problem) => problem.kind === "read" && problem.text.includes("several repositories")));
});

void test("a workflow failure stays on its project", () => {
  const failed = row({ role: "workflow", repository: null }, "absent");
  const first = { item: item("first"), evidence: { ...evidence([]), workflow: [{ ...failed, latest: { ...failed.latest, outcome: "failed" as const, failure: "workflow-invalid" } }] } };
  const second = { item: item("second"), evidence: evidence([]) };
  const request = { ...ALL, project: "second" };
  assert.deepEqual(detail(page([first, second])).workflow?.problems, [{ kind: "read", text: ".cairn/workflow.json not read: invalid settings or version" }]);
  assert.equal(detail(page([first, second], request)).workflow, undefined);
});

void test("workflow read problems use plain words", () => {
  const prior = row({ role: "workflow", repository: null }, { version: 1 });
  const failures = [["workflow-not-json", ".cairn/workflow.json not read: not valid JSON"],
    ["workflow-invalid", ".cairn/workflow.json not read: invalid settings or version"],
    ["workflow-multiple-repositories", ".cairn/workflow.json: pull requests in several repositories"],
    ["forbidden", ".cairn/workflow.json not read: no access on GitHub"],
    ["no-access", ".cairn/workflow.json not read: no access on GitHub"],
    ["repository-unreadable", ".cairn/workflow.json not read: repository is unreadable"],
    ["rate-limited", ".cairn/workflow.json not read: GitHub rate limit"],
    ["other-error", ".cairn/workflow.json not read"]] as const;
  for (const [failure, expected] of failures) {
    const read = { ...prior, latest: { ...prior.latest, outcome: "failed" as const, failure } };
    assert.deepEqual(detail(page([{ item: item("one"), evidence: { ...evidence([]), workflow: [read] } }])).workflow?.problems.map((problem) => problem.text), [expected]);
  }
});
/** The page as the host builds it for the first project: with the judge's own causes of doubt. */
const judgedPage = (items: readonly Readonly<{ item: TrackedItem; evidence: ItemEvidence }>[], outside: OutsideEntries = new Map()): TrackedWorkPage => {
  const [own] = items;
  const current = ({ membership: [read] }: ItemEvidence) => read !== undefined && "latest" in read && read.latest.outcome === "read";
  const { causes } = readinessOf(own!.item, own!.evidence, [], boardOf(items), outside,
    { now: T0, staleAfterMs: null, hasTeam: () => true, holderIsCurrent: (holder) => current(items.find((entry) => entry.item.itemId === holder.itemId)!.evidence) });
  return buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items, policyFor: () => policy, neglectWindowMs: new Map(), claims: [], outsideTickets: () => outside,
    readyWaits: new Map([[own!.item.itemId, { waits: [], cannotTell: [], switchedOff: [], judged: "yes", causes }]]) });
};

void test("CAI-5279: the rail lists now, next and later, then other stored tiers, each by registration time then ID, and only the selection has a body", () => {
  const items = [item("e", "someday"), item("d", "later"), item("a", "now", 5), item("c", "now", 1), item("b", "now", 5), item("f", "next")]
    .map((entry) => ({ item: entry, evidence: evidence([]) }));
  const built = page(items);
  assert.deepEqual(built.tiers.map(({ tier, label }) => `${tier}:${label}`), ["now:Now", "next:Next", "later:Later", "someday:someday"]);
  assert.deepEqual(built.rail.map(({ itemId }) => itemId), ["c", "a", "b", "f", "d", "e"]);
  assert.equal(detail(built).itemId, "c");
  assert.equal(detail(page(items, { ...ALL, project: "d" })).itemId, "d");
  assert.deepEqual(page(items, { ...ALL, project: "gone" }).selection, { kind: "missing" });
  assert.deepEqual(page(items, { directors: { scope: "unassigned" }, project: null }).rail.length, 6);
  const director = page(items, { directors: { scope: "director", director: { name: "tracker", node: "m5" } }, project: null });
  assert.deepEqual([director.rail, director.selection], [[], { kind: "none" }]);
  assert.deepEqual(page([]).selection, { kind: "none" });
  assert.deepEqual(built.notSetUp, ["lanes", "assignments", "asks", "keel", "reviewRounds", "merge"]);
  assert.equal(encodeTrackedWorkPage(built).ok, true);
});

void test("CAI-5279: each reducer state reads in the page's words, review as In progress with its blocked count", () => {
  const blocker = { issueRef: ref("X-1"), identifier: "X-1", category: "started", stateName: "Doing" } as const;
  const cases: readonly [string, TrackedItem, ItemEvidence, TrackedWorkPage["rail"][number]["status"]][] = [
    ["abandoned", item("a", "now", 0, true), evidence([]), { word: "abandoned" }],
    ["unread", item("a"), evidence(null), { word: "not-read-yet" }],
    ["project gone", item("a"), evidence("absent"), { word: "missing", reason: "Project not found" }],
    ["no members", item("a"), evidence([]), { word: "not-started" }],
    ["in review", item("a"), evidence([member("A-1", "review", [blocker]), member("A-2", "todo")]), { word: "in-progress", blocked: 1, needYou: 0 }],
    ["linked PR gone", item("a"), evidence([member("A-1", "done")], [["A-1", ["pr-1"]]], [["pr-1", "absent"]]), { word: "missing", reason: "Linked PR not found" }],
    ["no PRs", item("a"), evidence([member("A-1", "done")], [["A-1", []]]), { word: "done" }],
    ["one merged and one open in an archived repository", item("a"), evidence([member("A-1", "done")], [["A-1", ["pr-1", "pr-2"]]], [["pr-1", { repositoryRef: ref("cairn", "github"), state: "merged", deliveredRevision: "r1" }],
      ["pr-2", { repositoryRef: ref("old", "github"), state: "open", archived: true }]]), { word: "done" }],
  ];
  for (const [name, entry, rows, status] of cases) assert.deepEqual(page([{ item: entry, evidence: rows }]).rail[0]?.status, status, name);
});

void test("CAI-5279: members follow the confirmed membership, and each stage and PR row its current completion's reads", () => {
  const closedBlocker = { issueRef: ref("X-1"), identifier: "X-1", category: "completed", stateName: "Done" } as const;
  const openBlocker = { issueRef: ref("X-2"), identifier: "X-2", category: "unstarted", stateName: "Todo" } as const;
  const merged = { repositoryRef: ref("cairn", "github"), state: "merged", deliveredRevision: "r1" } as const;
  const members = [
    member("A-1", "todo", [closedBlocker, openBlocker]), member("A-2", "dropped"), member("A-3", "done"),
    member("A-4", "done"), member("A-5", "done"), member("A-6", "done"), member("A-7", "done"),
  ];
  const rows = evidence(members, [["A-4", []], ["A-5", ["pr-5"]], ["A-6", ["pr-6"]], ["A-7", ["pr-7"]]], [["pr-5", merged], ["pr-6", "absent"]]);
  const body = detail(page([{ item: item("a"), evidence: rows }]));
  assert.deepEqual(body.members?.map(({ identifier, category, stage }) => `${identifier} ${category} ${stage}`), [
    "A-1 unstarted not-done", "A-2 canceled not-done", "A-3 completed pending",
    "A-4 completed done-without-pr", "A-5 completed merged", "A-6 completed unknown", "A-7 completed pending",
  ]);
  assert.deepEqual(body.members?.[0]?.blockedBy.map(({ identifier }) => identifier), ["X-2"]);
  assert.deepEqual(body.pullRequests.map(({ name, issueRef, merge }) => [name, issueRef.externalId, merge?.state]), [["pr-5", "A-5", "merged"], ["pr-6", "A-6", "missing"], ["pr-7", "A-7", undefined]]);
  assert.deepEqual(body.notes, [{ code: "linked-pr-missing", subject: ref("pr-6", "github") }]);
  assert.deepEqual(body.nextStep, { issueRef: ref("A-1"), identifier: "A-1" });
  assert.equal(detail(page([{ item: item("a"), evidence: evidence(null) }])).members, null);
  assert.equal(detail(page([{ item: item("a"), evidence: evidence("absent") }])).members, null);
  assert.deepEqual(detail(page([{ item: item("a"), evidence: evidence([]) }])).members, []);
});

void test("CAI-5554: each PR row links to its pull request on GitHub, and a ref that is not owner/repo#number has no link", () => {
  const members = [member("A-1", "done"), member("A-2", "done")];
  const rows = evidence(members, [["A-1", ["trig-point/cairn#2650"]], ["A-2", ["not a ref"]]]);
  const body = detail(page([{ item: item("a"), evidence: rows }]));
  assert.deepEqual(body.pullRequests.map(({ name, url }) => [name, url]), [
    ["trig-point/cairn#2650", `https://${GITHUB_HOST}/trig-point/cairn/pull/2650`], ["not a ref", null],
  ]);
  assert.equal(encodeTrackedWorkPage(page([{ item: item("a"), evidence: rows }])).ok, true);
});

void test("CAI-5279: a director-scoped page marks directors not set up and counts no source read outside its scope", () => {
  const items = [{ item: item("a"), evidence: evidence([member("A-1", "todo")]) }];
  const director = page(items, { directors: { scope: "director", director: { name: "tracker", node: "m5" } }, project: "a" });
  assert.deepEqual([director.rail, director.selection], [[], { kind: "missing" }]);
  assert.equal(director.notSetUp?.includes("directors"), true);
  assert.deepEqual(director.sources.linear, { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 });
  assert.equal(encodeTrackedWorkPage(director).ok, true);
  const all = page(items);
  assert.equal(all.notSetUp?.includes("directors"), false);
  assert.equal(all.sources.linear.state, "connected");
});

void test("CAI-5279: a blocker that is also a member carries that member's title and link, and any other keeps only its identifier", () => {
  const sameProject = { issueRef: ref("A-2"), identifier: "A-2", category: "unstarted", stateName: "Todo" } as const;
  const elsewhere = { issueRef: ref("X-2"), identifier: "X-2", category: "unstarted", stateName: "Todo" } as const;
  const body = detail(page([{ item: item("a"), evidence: evidence([member("A-1", "todo", [sameProject, elsewhere]), member("A-2", "todo")]) }]));
  assert.deepEqual(body.members?.[0]?.blockedBy.map(({ identifier, title, url }) => [identifier, title, url]), [
    ["A-2", "Ticket A-2", "https://linear.app/cai/issue/A-2"],
    ["X-2", null, null],
  ]);
});

void test("CAI-8033: a blocker in another tracked project names it with its item and link, an untracked one names its Linear project, and an unknown one falls back", () => {
  const own = { item: item("a"), evidence: evidence([member("A-1", "todo", [blockedByLink("B-1"), blockedByLink("X-9"), blockedByLink("U-1")])]) };
  const other = { item: item("other"), evidence: { ...evidence([member("B-1", "todo")]),
    project: [row({ role: "project" }, { name: "Billing", url: "https://linear.app/cai/project/billing" })] } };
  const outside: OutsideEntries = new Map([["X-9", { failure: null, answer: { readAt: iso(0), ticket: {
    issueId: "X-9", key: "X-9", url: "https://linear.app/cai/issue/X-9", statusName: "Todo", category: "unstarted",
    projectName: "Side quest", projectUrl: "https://linear.app/cai/project/side-quest" } } }]]);
  const body = detail(buildTrackedWorkPage({ ...crossInput([own, other]), outsideTickets: () => outside }));
  assert.deepEqual(body.members?.[0]?.blockedBy, [
    { issueRef: ref("B-1"), identifier: "B-1", category: "unstarted", title: "Ticket B-1", projectName: "Billing",
      url: "https://linear.app/cai/issue/B-1", projectItemId: "other" },
    { issueRef: ref("X-9"), identifier: "X-9", category: "unstarted", title: null, projectName: "Side quest",
      url: "https://linear.app/cai/issue/X-9", projectUrl: "https://linear.app/cai/project/side-quest" },
    { issueRef: ref("U-1"), identifier: "U-1", category: "unstarted", title: null, projectName: null, url: null },
  ]);
  assert.equal(encodeTrackedWorkPage(buildTrackedWorkPage({ ...crossInput([own, other]), outsideTickets: () => outside })).ok, true);
});

void test("CAI-8033 polish: an unsafe blocker or project address is omitted, never encoded onto the page", () => {
  const own = { item: item("a"), evidence: evidence([member("A-1", "todo", [blockedByLink("B-1"), blockedByLink("X-9"), blockedByLink("Y-9"), blockedByLink("U-1")])]) };
  const other = { item: item("other"), evidence: { ...evidence([{ ...member("B-1", "todo"), url: "http://linear.app/cai/issue/B-1" }]),
    project: [row({ role: "project" }, { name: "Billing", url: "https://linear.app/cai/project/billing" })] } };
  const ticket = (key: string, url: string, projectName: string, projectUrl: string) => ({ failure: null, answer: { readAt: iso(0), ticket: {
    issueId: key, key, url, statusName: "Todo", category: "unstarted" as const, projectName, projectUrl } } });
  const outside: OutsideEntries = new Map([
    ["X-9", ticket("X-9", "javascript:alert(1)", "Side quest", "javascript:alert(2)")],
    ["Y-9", ticket("Y-9", "http://linear.app/cai/issue/Y-9", "Http project", "http://linear.app/cai/project/http")],
    ["U-1", ticket("U-1", "not a url", "Broken", "https://linear.app/cai/project/broken")],
  ]);
  const built = buildTrackedWorkPage({ ...crossInput([own, other]), outsideTickets: () => outside });
  assert.deepEqual(detail(built).members?.[0]?.blockedBy, [
    { issueRef: ref("B-1"), identifier: "B-1", category: "unstarted", title: "Ticket B-1", projectName: "Billing", url: null, projectItemId: "other" },
    { issueRef: ref("X-9"), identifier: "X-9", category: "unstarted", title: null, projectName: "Side quest", url: null },
    { issueRef: ref("Y-9"), identifier: "Y-9", category: "unstarted", title: null, projectName: "Http project", url: null },
    { issueRef: ref("U-1"), identifier: "U-1", category: "unstarted", title: null, projectName: "Broken", url: null, projectUrl: "https://linear.app/cai/project/broken" },
  ]);
  assert.equal(encodeTrackedWorkPage(built).ok, true, "unsafe addresses do not break the whole page");
  const safe: OutsideEntries = new Map([["X-9", ticket("X-9", "https://linear.app/cai/issue/X-9", "Side quest", "https://linear.app/cai/project/side-quest")]]);
  assert.deepEqual(decodeOutsideEntries(encodeOutsideEntries(safe)), safe, "a stored project name and address round-trip");
});

void test("CAI-5521: the summary's Completed header counts confirmed completions, keeps the first latest on a tie, and tells unread from none", () => {
  const later = (id: string): Member => {
    const done = member(id, "done");
    return { ...done, sourceChangedAt: iso(-5), completedAt: iso(-5), completion: { ...done.completion!, sourceChangedAt: iso(-5) } };
  };
  const header = (members: readonly Member[] | "absent" | null, links: readonly (readonly [string, readonly string[]])[] = []) => {
    const built = buildTrackedWorkSummary({ request: ALL, evaluatedAt: T0, items: [{ item: item("a"), evidence: evidence(members, links) }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [] });
    const { members: rows, completed, pullRequests } = built.selection.kind === "project" ? built.selection.detail : assert.fail(built.selection.kind);
    return [rows?.map((row) => row.identifier) ?? null, completed && { count: completed.count, latest: completed.latest?.identifier ?? null }, pullRequests && [pullRequests.distinct, pullRequests.list.rows]];
  };
  const cases: readonly [string, unknown[], unknown[]][] = [
    ["membership never read", [null], [null, null, null]],
    ["project confirmed gone", ["absent"], [null, null, null]],
    ["nothing completed", [[member("A", "todo")]], [["A"], { count: 0, latest: null }, [0, 0]]],
    ["completions with a tie and a shared PR", [[member("A", "done"), later("B"), later("C"), member("D", "doing")], [["A", ["pr-1"]], ["B", ["pr-1", "pr-2"]]]], [["D"], { count: 3, latest: "B" }, [2, 3]]],
  ];
  for (const [name, input, expected] of cases) assert.deepEqual(header(...(input as Parameters<typeof header>)), expected, name);
});

void test("CAI-5565: a PR's title rides beside its merge fields, a refused owner is named once, and Merge state leaves Not set up only when a reader runs and a read is confirmed", () => {
  const repositoryRef = ref("trig-point/cairn", "github");
  const titled = { repositoryRef, state: "merged", deliveredRevision: "r1", title: "Wire the merge phase" } as const;
  const prs = ["acme/app#3", "acme/app#4", "trig-point/cairn#1"];
  const rows = evidence([member("A-1", "done")], [["A-1", prs]], [["trig-point/cairn#1", titled]]);
  const { scope, latest } = rows.merges[0]!.rows[0]!;
  const refused = prs.slice(0, 2).map((pr) => ({ subject: ref(pr, "github"), rows: [{ scope, latest: { ...latest, outcome: "failed", failure: "no-access" }, confirmed: null, lastGood: null } as const] }));
  const withRefusals = { ...rows, merges: [...refused, ...rows.merges] };
  const body = detail(page([{ item: item("a"), evidence: withRefusals }]));
  assert.deepEqual(body.noAccess, ["acme"]);
  const [, , read] = body.pullRequests;
  assert.deepEqual([read?.title, read?.merge], ["Wire the merge phase", { repositoryRef, state: "merged", deliveredRevision: "r1" }]);
  assert.equal(encodeTrackedWorkPage(page([{ item: item("a"), evidence: withRefusals }])).ok, true);
  assert.equal("noAccess" in detail(page([{ item: item("a"), evidence: rows }])), false);
  const sections = (items: readonly { item: TrackedItem; evidence: ItemEvidence }[], mergeReader: boolean) =>
    buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items, policyFor: () => policy, neglectWindowMs: new Map(), claims: [], mergeReader }).notSetUp?.includes("merge");
  assert.deepEqual([sections([{ item: item("a"), evidence: rows }], true), sections([{ item: item("a"), evidence: rows }], false),
    sections([{ item: item("a"), evidence: { ...rows, merges: refused } }], true)], [false, true, true]);
});

const keelScope = { role: "keel", ...KEEL_SOURCE } as const;
const keeled = { ...item("a"), keelSource: KEEL_SOURCE };
const withKeel = (members: readonly Member[], keel: ItemEvidence["keel"] = [row(keelScope, KEEL_SNAPSHOT)]): ItemEvidence => ({ ...evidence(members), keel });
const keelOf = (members: readonly Member[], keel?: ItemEvidence["keel"]) => detail(page([{ item: keeled, evidence: withKeel(members, keel) }]));
const crossKeel = (tickets: readonly (string | null)[], rows: ItemEvidence = evidence([])): ItemEvidence => {
  const tasks = tickets.map((ticket, index) => ({ ...KEEL_SNAPSHOT.tasks[0]!, task: `1.${index + 1}`, ticket,
    checked: false, dependsOn: index === 0 ? [] : [`1.${index}`] }));
  return { ...rows, keel: [row(keelScope, { ...KEEL_SNAPSHOT, tasks })] };
};
const crossInput = (items: Parameters<typeof page>[0], itemId = "a") => ({ request: { ...ALL, project: itemId }, evaluatedAt: T0,
  items, policyFor: () => policy, neglectWindowMs: new Map(), claims: [] });
const pickedSummary = (input: Parameters<typeof buildTrackedWorkSummary>[0]) => {
  const { selection } = buildTrackedWorkSummary(input);
  return selection.kind === "project" ? selection.detail : assert.fail(`selection ${selection.kind}`);
};
const projectHolding = (itemId: string, members: readonly Member[], tier = "now") => ({ item: item(itemId, tier), evidence: evidence(members) });

void test("CAI-6187: a cross-project ticket supplies its live state without entering the local task mapping", () => {
  const referred = ["CAI-1", "CAI-2", "CAI-3", "CAI-9", null];
  const owner = projectHolding("owner", [member("CAI-1", "done"), member("CAI-2", "doing"), member("CAI-9", "dropped")]);
  const local = member("cai-3", "todo");
  const referring = { item: keeled, evidence: crossKeel(referred, evidence([local])) };
  const input = crossInput([referring, owner]);
  const { keel, taskMapping, notes } = detail(buildTrackedWorkPage({ ...input, fleetReporting: true }));
  const [done, started, waiting, canceled, unticketed] = keel!.tasks;
  assert.deepEqual(done?.ticket, { identifier: "CAI-1", where: "tracked", itemId: "owner", projectName: "Tracker", category: "completed", workflowStateName: "done", url: "https://linear.app/cai/issue/CAI-1" });
  assert.deepEqual([started?.state, started?.warning, started?.ticket?.where], ["in-flight", undefined, "tracked"]);
  assert.deepEqual([waiting?.state, waiting?.ticket], ["waiting", { where: "here", identifier: "CAI-3" }]);
  assert.deepEqual([canceled?.state, canceled?.ticket?.where === "tracked" ? canceled.ticket.workflowStateName : undefined], ["done", "dropped"]);
  assert.equal(unticketed?.ticket, null);
  assert.deepEqual(taskMapping, [{ task: "1.3", issueRef: local.issueRef }]);
  assert.ok(notes.every(({ code }) => code !== "keel-ticket-not-member"));
  const after = detail(buildTrackedWorkPage(crossInput([referring, projectHolding("owner", [member("CAI-1", "done"), member("CAI-2", "done")])]))).keel!.tasks;
  assert.deepEqual([after[2]?.state, after.map(({ wave }) => wave)], ["ready", keel!.tasks.map(({ wave }) => wave)]);
  const blocked = detail(buildTrackedWorkPage(crossInput([referring, projectHolding("owner", [member("CAI-1", "todo"), member("CAI-2", "doing")])]))).keel!.tasks[1];
  assert.deepEqual(blocked?.warning, { reason: "open-prerequisite", tasks: ["1.1"] });
});

void test("CAI-6187: a normalized local member wins and the same key on another connection stays external", () => {
  const sameIssueElsewhere = member("CAI-1", "doing");
  const local = { ...member("cai-1", "todo"), issueRef: sameIssueElsewhere.issueRef };
  const remote = { ...member("CAI-2", "done"), issueRef: ref("CAI-2", "other") };
  const remoteOwner = projectHolding("remote", [remote]);
  const referring = { item: keeled, evidence: crossKeel(["CAI-1", "CAI-2"], evidence([local])) };
  const { keel, notes, taskMapping } = detail(buildTrackedWorkPage(crossInput([referring, projectHolding("other", [sameIssueElsewhere]),
    { ...remoteOwner, item: { ...remoteOwner.item, projectRef: ref("project-remote", "other") } }])));
  assert.deepEqual(keel?.tasks.map(({ ticket, state }) => [ticket, state]), [
    [{ identifier: "CAI-1", where: "here" }, "ready"], [{ identifier: "CAI-2", where: "external" }, "not-read"],
  ]);
  assert.deepEqual(taskMapping, [{ task: "1.1", issueRef: local.issueRef }]);
  assert.deepEqual(notes.filter(({ code }) => code === "keel-ticket-not-member"), [{ code: "keel-ticket-not-member", task: "1.2", ticket: "CAI-2" }]);
});

void test("CAI-6187: a UUID registration for the selected slug is the same project", () => {
  const canonicalProjectId = "d360a4f4-05f7-4e53-ac20-7387eaa4eaae";
  const other = projectHolding("uuid", [member("CAI-1", "done")]);
  for (const storedId of [canonicalProjectId, null]) {
    const { keel } = detail(buildTrackedWorkPage(crossInput([
      { item: { ...keeled, canonicalProjectId }, evidence: crossKeel(["CAI-1"]) },
      { ...other, item: { ...other.item, canonicalProjectId: storedId, projectRef: ref(canonicalProjectId) } },
    ])));
    assert.deepEqual([keel?.tasks[0]?.ticket, keel?.tasks[0]?.state], [{ identifier: "CAI-1", where: "external" }, "not-read"], String(storedId));
  }
});

void test("CAI-6187: the first holder in rail order wins on every scope with a selected project", () => {
  const held = member("CAI-1", "done");
  const first = projectHolding("first", [held]);
  const later = projectHolding("later", [held], "later");
  const input = crossInput([later, { item: keeled, evidence: crossKeel(["CAI-1"]) }, first]);
  for (const scope of ["all", "unassigned", "director"] as const) {
    const directors = scope === "director" ? { scope, director: { name: "director", node: "m1" } } : { scope };
    const result = buildTrackedWorkPage({ ...input, request: { ...input.request, directors } });
    if (scope === "director") {
      assert.deepEqual([result.selection, result.rail], [{ kind: "missing" }, []]);
    } else {
      const ticket = detail(result).keel?.tasks[0]?.ticket;
      assert.deepEqual([result.rail.map(({ itemId }) => itemId), ticket?.where === "tracked" && ticket.itemId], [["a", "first", "later"], "first"]);
    }
  }
  assert.deepEqual(pickedSummary(crossInput(input.items, "later")).members?.map(({ identifier }) => identifier), ["CAI-1"]);
});

void test("the ready tickets are the ones the page calls ready, whichever project holds them and whatever order the projects come in", () => {
  const plan = (dependsOn: readonly string[], ticket: string, task: string) => ({ ...KEEL_SNAPSHOT.tasks[0]!, task, ticket, checked: false, dependsOn: [...dependsOn] });
  const tasks = [plan([], "CAI-1", "1.1"), plan(["1.1"], "CAI-2", "1.2"), plan(["1.2"], "CAI-3", "1.3"), plan([], "CAI-4", "1.4"), plan([], "CAI-5", "1.5"), plan([], "CAI-6", "1.6")];
  const referring = { item: keeled, evidence: withKeel([member("CAI-2", "todo"), member("CAI-3", "todo"), member("CAI-4", "doing")], [row(keelScope, { ...KEEL_SNAPSHOT, tasks })]) };
  // Two projects hold CAI-1, and only the first in rail order has read it as done.
  const items = [projectHolding("later", [member("CAI-1", "todo")], "later"), projectHolding("owner", [member("CAI-1", "done"), member("CAI-5", "todo")]), referring];
  const shown = detail(buildTrackedWorkPage(crossInput(items))).keel!.tasks.flatMap(({ ticket, state }) => state === "ready" ? [ticket?.identifier] : []);
  assert.deepEqual(shown, ["CAI-2", "CAI-5"]);
  assert.deepEqual([...readyTickets(items)].sort(), shown.map((id) => refKey(ref(id))));
});

void test("links are read for the same tickets the page can call ready: a broken link keeps a hold, and an outside read closes a blocker or ends a plan ticket", () => {
  const linked = (id: string) => ({ ...member("CAI-2", "todo"), blockedBy: [{ issueRef: ref(id), identifier: id, category: "started" as const, stateName: "Doing" }] });
  const task = (ticket: string, waitsFor?: string) => ({ ...KEEL_SNAPSHOT.tasks[0]!, ticket, checked: false, ...waitsFor === undefined ? {} : { waitsFor } });
  const planned = (tasks: ReturnType<typeof task>[], members: Parameters<typeof evidence>[0]) => ({ item: keeled, evidence: withKeel(members!, [row(keelScope, { ...KEEL_SNAPSHOT, tasks })]) });
  const members = [member("CAI-1", "todo"), { ...member("CAI-3", "todo"), descriptionWait: "a release" }, member("CAI-4", "triage"), linked("PER-9")];
  const broken = planned([task("CAI-1", "a release")], members);
  const unlinked = { item: { ...keeled, keelSource: null }, evidence: { ...broken.evidence,
    project: [{ ...broken.evidence.project[0]!, confirmed: { ...broken.evidence.project[0]!.confirmed!, snapshot: { ...broken.evidence.project[0]!.confirmed!.snapshot!, keelLinkUnreadable: true as const } } }] } };
  const closed: OutsideEntries = new Map([["PER-9", { failure: null, answer: { readAt: iso(1), ticket: { issueId: "PER-9", key: "PER-9", url: "https://localhost/issue/PER-9", statusName: "Done", category: "completed" } } }]]);
  const ready = (items: Parameters<typeof readyTickets>[0], entries: OutsideEntries = new Map()) => [...readyTickets(items, undefined, undefined, () => entries)];
  assert.deepEqual(ready([unlinked]), []);
  assert.deepEqual(ready([planned([], members)]), [refKey(ref("CAI-1"))]);
  assert.deepEqual(ready([planned([], members)], closed), [refKey(ref("CAI-1")), refKey(ref("CAI-2"))]);
  const asked: string[] = [];
  for (const category of ["unstarted", "started", "triage"] as const) {
    readyTickets([planned([task("PER-1")], [])], () => new Map([["PER-1", category]]), (_item, key) => asked.push(`${category} ${key}`), () => answeredAt(0, category));
  }
  assert.deepEqual(asked, ["unstarted PER-1"]);
});

const answeredAt = (minutes: number, category: WorkflowCategory): OutsideEntries => new Map([["PER-1", { failure: null,
  answer: { readAt: iso(minutes), ticket: { issueId: "uuid-1", key: "PER-1", url: "https://localhost/issue/PER-1", statusName: category, category, blockedBy: [], descriptionWait: null } } }]]);

void test("a ticket no tracked project holds decides its task and the next by Linear's answer, a finished one at any age, and is never listed as ready", () => {
  // The stale limit is 10 minutes, so an answer of 40 minutes still counts and one of 41 does not.
  const cases: readonly [string, OutsideEntries, readonly string[], readonly string[]][] = [
    ["no answer", new Map(), ["not-read", "waiting"], ["CAI-2"]],
    ["completed, old", answeredAt(-9_000, "completed"), ["done", "ready"], ["CAI-2"]],
    ["canceled, old", answeredAt(-9_000, "canceled"), ["done", "ready"], ["CAI-2"]],
    ["open", answeredAt(-40, "unstarted"), ["ready", "waiting"], []],
    ["open, too old", answeredAt(-41, "unstarted"), ["not-read", "waiting"], ["CAI-2"]],
    ["started", answeredAt(-40, "started"), ["in-flight", "waiting"], []],
    ["started, too old", answeredAt(-41, "started"), ["not-read", "waiting"], ["CAI-2"]],
  ];
  const items = [{ item: keeled, evidence: crossKeel(["PER-1", "CAI-2"], evidence([member("CAI-2", "todo")])) }];
  for (const [name, entries, states, ready] of cases) {
    const built = detail(buildTrackedWorkPage({ ...crossInput(items), policyFor: () => ({ ...policy, staleAfterMs: 10 * 60_000 }), fleetReporting: true, outsideTickets: () => entries }));
    assert.deepEqual(built.keel?.tasks.map(({ state }) => state), states, name);
    assert.deepEqual([built.keel?.tasks[0]?.ticket, built.keel?.tasks[0]?.warning, built.members?.length],
      [{ identifier: "PER-1", where: "external", ...(entries.size === 0 ? {} : { url: "https://localhost/issue/PER-1" }) }, undefined, 1], name);
    assert.deepEqual([...readyTickets(items, () => outsideCategories(entries, T0, 10 * 60_000), undefined, () => entries)], ready.map((id) => refKey(ref(id))), name);
  }
});

void test("a ticket with no current answer says why, and only Linear's own current answer makes it not found", () => {
  const answered = (minutes: number, failure: string | null, ticket: "open" | null = null): OutsideEntries => new Map([["PER-1", {
    answer: { readAt: iso(minutes), ticket: ticket === null ? null : answeredAt(minutes, "unstarted").get("PER-1")!.answer!.ticket },
    failure: failure === null ? null : { at: iso(minutes), reason: failure } }]]);
  const failedOnly = (reason: string): OutsideEntries => new Map([["PER-1", { answer: null, failure: { at: iso(-1), reason } }]]);
  const own = evidence([member("CAI-2", "todo")]);
  const cases: readonly [string, OutsideEntries, string | null, { teams?: readonly string[]; rows?: ItemEvidence }?][] = [
    ["never asked", new Map(), "never-read"],
    ["the plan's project never read", answered(0, null), "project-not-read", { rows: evidence(null) }],
    ["a team the connection does not read", new Map(), "no-connection", { teams: ["CAI"] }],
    ["a team it reads", new Map(), "never-read", { teams: ["CAI", "PER"] }],
    ["the hour's requests spent", failedOnly("hourly-request-budget"), "hourly-limit"],
    ["the hour's points spent", failedOnly("hourly-points-budget"), "hourly-limit"],
    ["Linear refused the rate", failedOnly("rate-limited"), "hourly-limit"],
    ["one read's own cap", failedOnly("request-budget"), "failed"],
    ["timed out", failedOnly("timeout"), "failed"],
    ["an open answer too old", answered(-41, null, "open"), "too-old"],
    ["an absence too old", answered(-41, null), "too-old"],
    ["an absence too old, then a failure", answered(-41, "timeout"), "failed"],
    ["an absence", answered(-40, null), null],
    ["an absence, then a failure", answered(-40, "timeout"), null],
  ];
  for (const [name, entries, reason, { teams, rows = own } = {}] of cases) {
    const input = { ...crossInput([{ item: keeled, evidence: crossKeel(["PER-1", "CAI-2"], rows) }]), policyFor: () => ({ ...policy, staleAfterMs: 10 * 60_000 }),
      outsideTickets: () => entries, freeLanes: { kind: "known", count: 1 } as const, ...(teams === undefined ? {} : { readsTeam: (_connection: string, team: string) => teams.includes(team) }) };
    const built = buildTrackedWorkPage(input);
    const [task] = detail(built).keel!.tasks;
    assert.deepEqual([task?.state, task?.notRead ?? null, task?.part], [reason === null ? "not-found" : "not-read", reason, undefined], name);
    const encoded = encodeTrackedWorkPage(built);
    assert.ok(encoded.ok, `${name}: ${encoded.ok ? "" : encoded.detail}`);
  }
});

void test("a task after an unread or missing ticket names it, directly or through finished tasks, and not past an open one", () => {
  const plan = (task: string, ticket: string, ...dependsOn: string[]) => ({ ...KEEL_SNAPSHOT.tasks[0]!, task, ticket, checked: false, dependsOn });
  const tasks = [plan("1.1", "PER-1"), plan("1.2", "PER-2"), plan("1.3", "CAI-3", "1.1"), plan("1.4", "CAI-4", "1.3"), plan("1.5", "CAI-5", "1.4", "1.2"),
    plan("1.6", "CAI-6", "1.5"), plan("1.7", "CAI-7", "1.2"), plan("1.8", "CAI-8")];
  const rows = withKeel([member("CAI-3", "done"), member("CAI-4", "done"), member("CAI-5", "todo"), member("CAI-6", "todo"), member("CAI-7", "doing"), member("CAI-8", "todo")],
    [row(keelScope, { ...KEEL_SNAPSHOT, tasks })]);
  const outsideTickets = (): OutsideEntries => new Map([["PER-2", { answer: { readAt: iso(0), ticket: null }, failure: null }]]);
  const built = detail(buildTrackedWorkPage({ ...crossInput([{ item: keeled, evidence: rows }]), outsideTickets })).keel!.tasks;
  const [unread, missing] = [{ ticket: "PER-1", state: "not-read" }, { ticket: "PER-2", state: "not-found" }];
  assert.deepEqual(built.map(({ task, state, afterUnread }) => [task, state, afterUnread]), [
    ["1.1", "not-read", undefined], ["1.2", "not-found", undefined], ["1.3", "done", undefined], ["1.4", "done", undefined],
    ["1.5", "waiting", [missing, unread]], ["1.6", "waiting", undefined], ["1.7", "in-flight", [missing]], ["1.8", "ready", undefined],
  ]);
});

void test("a stored answer yields to the board: a plan's own ticket, another project's, and a key on two issues ignore it, as does a plan whose members were never read", () => {
  const referring = (members: readonly Member[] | null) => ({ item: keeled, evidence: crossKeel(["PER-1"], evidence(members)) });
  const held = member("PER-1", "todo");
  const cases = [
    ["its own", [referring([held])], "ready", []],
    ["another project's", [referring([]), projectHolding("owner", [held])], "ready", []],
    ["two issues", [referring([]), projectHolding("first", [held]), projectHolding("second", [{ ...held, issueRef: ref("other") }])], "not-read", []],
    ["never read", [referring(null)], "not-read", []],
    ["nobody's", [referring([])], "done", ["PER-1"]],
  ] as const;
  for (const [name, items, state, outside] of cases) {
    const built = detail(buildTrackedWorkPage({ ...crossInput(items), outsideTickets: () => answeredAt(0, "completed") }));
    assert.deepEqual([built.keel?.tasks[0]?.state, [...plannedTickets(items).outside]], [state, outside], name);
  }
});

void test("CAI-6187: one key on two distinct issues remains external and cannot unblock a dependent", () => {
  const held = member("CAI-1", "done");
  const input = crossInput([
    { item: keeled, evidence: crossKeel(["CAI-1", "CAI-2"], evidence([member("CAI-2", "todo")])) },
    projectHolding("first", [held]), projectHolding("second", [{ ...held, issueRef: ref("different-issue") }]),
  ]);
  const { keel, notes } = detail(buildTrackedWorkPage(input));
  assert.deepEqual([keel?.tasks[0]?.ticket, keel?.tasks.map(({ state }) => state)], [{ identifier: "CAI-1", where: "external" }, ["not-read", "waiting"]]);
  assert.ok(notes.some(({ code }) => code === "keel-ticket-not-member"));
  assert.deepEqual(pickedSummary(crossInput(input.items, "first")).members, []);
});

void test("CAI-6187: unread membership omits only unresolved tickets and a confirmed holder can lack a project name", () => {
  const owner = projectHolding("owner", [member("CAI-1", "done")]);
  const abandonedRead = projectHolding("unconfirmed", [member("CAI-2", "done")]);
  const input = crossInput([{ item: keeled, evidence: crossKeel(["CAI-1", "CAI-2", null], evidence(null)) },
    { ...owner, evidence: { ...owner.evidence, project: [] } },
    { ...abandonedRead, evidence: { ...abandonedRead.evidence, membership: abandonedRead.evidence.membership.map((read) => ({ ...read, confirmed: null })) } },
  ]);
  const { keel, notes, members } = detail(buildTrackedWorkPage(input));
  const [done, omitted, unticketed] = keel!.tasks;
  assert.deepEqual([done?.state, done?.ticket?.where === "tracked" && done.ticket.projectName, members], ["done", null, null]);
  assert.equal(Object.hasOwn(omitted!, "ticket"), false);
  assert.equal(unticketed?.ticket, null);
  assert.ok(notes.some(({ code }) => code === "keel-check-unavailable"));
});

void test("CAI-6187: keeping a completed ticket for a cross-project link leaves both projects' slices and counts intact", () => {
  const completed = { ...member("CAI-1", "done"), classChanges: [{ record: "matched", from: "standard", to: "judgment", historyId: "history",
    commentId: "comment", changedAt: iso(0), actor: "operator", reason: "Resolve ownership" }] } satisfies Member;
  const owner = { item: item("owner"), evidence: evidence([completed], [["CAI-1", ["trig-point/cairn#1"]]]) };
  const referring = { item: keeled, evidence: crossKeel(["CAI-1"], evidence([member("CAI-8", "done")], [["CAI-8", ["trig-point/cairn#8"]]])) };
  for (const [found, count, listTicket] of [[owner, 1, "CAI-1"], [referring, 2, "CAI-8"]] as const) {
    const input = crossInput([owner, referring], found.item.itemId);
    const summary = pickedSummary(input);
    const full = detail(buildTrackedWorkPage(input));
    assert.deepEqual([summary.completed?.count, summary.members?.map(({ identifier }) => identifier)], [count, found === owner ? ["CAI-1"] : []]);
    if (found === owner) assert.equal(summary.members?.[0]?.classChanges, undefined, "a retained link row leaves history in its slice");
    for (const list of ["completed", "pull-requests"] as const) {
      const header = (list === "completed" ? summary.completed : summary.pullRequests)!.list;
      const request = { ...input.request, project: found.item.itemId, list, revision: header.revision };
      const { result } = buildTrackedWorkSlice({ request, evaluatedAt: T0, found }).slice(1);
      assert.ok(result.kind === "completed" || result.kind === "pull-requests");
      const expected = list === "completed" ? full.members : full.pullRequests.map((pr) => ({ ...pr, identifier: listTicket, task: null }));
      assert.deepEqual([header.rows, result.rows], [1, expected]);
      if (found === owner && result.kind === "completed") assert.equal(result.rows[0]?.classChanges?.records.length, 1);
    }
  }
});

void test("CAI-6187: cross-project retention adds at most fifty completed members in stable issue order", () => {
  const held = Array.from({ length: MAX_RETAINED_CROSS_PROJECT_MEMBERS + 2 }, (_unused, index) => member(`CAI-${100 + index}`, "done"));
  const referring = { item: keeled, evidence: crossKeel(held.map(({ identifier }) => identifier)) };
  const another = { item: { ...keeled, itemId: "another", projectRef: ref("project-another") }, evidence: crossKeel([held[0]!.identifier]) };
  for (const order of [held, [...held].reverse()]) {
    const owner = projectHolding("owner", order);
    const summary = pickedSummary(crossInput([owner, referring, another], "owner"));
    assert.deepEqual(summary.members?.map(({ identifier }) => identifier).sort(), held.slice(0, MAX_RETAINED_CROSS_PROJECT_MEMBERS).map(({ identifier }) => identifier));
    assert.deepEqual([summary.completed?.count, summary.completed?.list.rows], [held.length, held.length]);
  }
});
const mapped = (body: ReturnType<typeof detail>) => ({
  tasks: body.keel?.tasks.map(({ task, wave, state }) => `${task} w${wave} ${state}`),
  mapping: body.taskMapping.map(({ task, issueRef }) => `${task}:${issueRef.externalId}`),
  outside: body.keelNotes.notInKeel.map(({ externalId }) => externalId),
});

void test("CAI-5426: a keel source shows its tasks, mapping and the members outside it, and a ticket done in Linear moves its task with no new keel read", () => {
  const members = [member("CAI-1", "done"), member("CAI-2", "doing"), member("CAI-3", "todo"), member("CAI-7", "todo")];
  const before = keelOf(members);
  assert.deepEqual(mapped(before), {
    tasks: ["1.1 w1 done", "1.2 w2 in-flight", "1.3 w3 waiting", "1.4 w1 not-read"],
    mapping: ["1.1:CAI-1", "1.2:CAI-2", "1.3:CAI-3"],
    outside: ["CAI-7"],
  });
  assert.deepEqual([before.keel?.criticalPath, before.keel?.openCriticalPath, before.keel?.sections, before.keel?.tasks[1]], [["1.1", "1.2", "1.3"], ["1.2", "1.3"], [{ section: 1, title: "Build" }],
    { task: "1.2", section: 1, wave: 2, line: "Task 1.2", title: "Task 1.2", flag: null, complexity: "standard", dependsOn: ["1.1"], state: "in-flight", ticket: { identifier: "CAI-2", where: "here" } }]);
  const after = keelOf([member("CAI-1", "done"), member("CAI-2", "done"), member("CAI-3", "todo"), member("CAI-7", "todo")]);
  assert.deepEqual(mapped(after).tasks, ["1.1 w1 done", "1.2 w2 done", "1.3 w3 ready", "1.4 w1 not-read"]);
  assert.equal(encodeTrackedWorkPage(page([{ item: keeled, evidence: withKeel(members) }])).ok, true);
});

void test("CAI-6069: the page and the summary show a wait on a waiting or in-flight task and never on a done one", () => {
  const waitsFor = "three green nights";
  const keel = [row(keelScope, { ...KEEL_SNAPSHOT, tasks: KEEL_SNAPSHOT.tasks.map((task) => ({ ...task, waitsFor })) })];
  const input = { ...crossInput([{ item: keeled, evidence: withKeel([member("CAI-1", "done"), member("CAI-2", "doing"), member("CAI-3", "todo")], keel) }]) };
  const full = buildTrackedWorkPage(input);
  assert.equal(encodeTrackedWorkPage(full).ok, true);
  assert.equal(encodeTrackedWorkSummary(buildTrackedWorkSummary(input)).ok, true);
  for (const { keel: shown } of [detail(full), pickedSummary(input)]) {
    assert.deepEqual(shown?.tasks.map((task) => [task.task, task.state, task.waitsFor]),
      [["1.1", "done", undefined], ["1.2", "in-flight", waitsFor], ["1.3", "waiting", waitsFor], ["1.4", "not-read", waitsFor]]);
  }
});

const laneOn = (ticketKey: string): AssignmentClaim => ({
  lane: { agentId: "lane-1", name: "lane-1", node: "m1" }, orchestrator: null, connectionId: "linear", ticketKey, live: true, startedAt: iso(0), rowState: "working",
});

void test("the page keeps open assignments and asks when a lane's other tickets finish", () => {
  const active = { agentId: "active", name: "active", node: "box" };
  const finished = { agentId: "finished", name: "finished", node: "box" };
  const claims = [{ ...laneOn("A-1"), orchestrator: active }, { ...laneOn("A-2"), orchestrator: active },
    { ...laneOn("A-3"), lane: finished, orchestrator: finished }, { ...laneOn("B-1"), orchestrator: active },
    { ...laneOn("C-1"), lane: finished, orchestrator: finished }];
  const read = (state: string, projectId: string) => buildTrackedWorkPage({ request: { ...ALL, project: projectId }, evaluatedAt: T0,
    items: [{ item: item("first"), evidence: evidence([member("A-1", "todo"), member("A-2", "done"), member("A-3", state)]) },
      { item: item("second"), evidence: evidence([member("B-1", "doing")]) },
      { item: item("third"), evidence: evidence([member("C-1", "done")]) }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims, fleetReporting: true,
    asks: [{ askId: "ask-1", title: "Question", issueRef: ref("A-2"), createdAt: iso(0) }] });
  const cases = [
    ["dropped", "first", ["A-1"], 1, active, ["A-2"]],
    ["todo", "first", ["A-1", "A-3"], 2, finished, ["A-2"]],
    ["dropped", "second", ["B-1"], 1, active, []],
    ["dropped", "third", [], 0, finished, []],
  ] as const;
  for (const [state, projectId, assignments, count, orchestrator, asks] of cases) {
    const built = read(state, projectId);
    const selected = built.rail.find(({ itemId }) => itemId === projectId)!;
    assert.deepEqual(detail(built).assignments.map(({ issueRef }) => issueRef?.externalId), assignments, projectId);
    assert.deepEqual([selected.lanes.inUse, selected.orchestrator], [count, orchestrator], projectId);
    assert.deepEqual(detail(built).asks.map(({ issueRef }) => issueRef.externalId), asks, projectId);
  }
});
const keelTasks = (members: readonly Member[], claims: readonly AssignmentClaim[], lanesKnown = true) => {
  const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: withKeel(members) }], policyFor: () => policy, neglectWindowMs: new Map(), claims, ...(lanesKnown ? { fleetReporting: true } : {}) });
  assert.equal(encodeTrackedWorkPage(built).ok, true);
  return detail(built).keel?.tasks ?? [];
};
const warningOf = (members: readonly Member[], claims: readonly AssignmentClaim[], lanesKnown = true) => {
  const task = keelTasks(members, claims, lanesKnown).find((entry) => entry.task === "1.2");
  return [task?.state, task?.warning];
};

void test("CAI-6173: a started task with an open prerequisite warns and names the prerequisite", () => {
  assert.deepEqual(warningOf([member("CAI-1", "todo"), member("CAI-2", "doing")], [laneOn("CAI-2")]), ["in-flight", { reason: "open-prerequisite", tasks: ["1.1"] }]);
});

void test("CAI-6173: a started task with no live lane and no open PR warns", () => {
  assert.deepEqual(warningOf([member("CAI-1", "done"), member("CAI-2", "doing")], []), ["in-flight", { reason: "no-lane-or-pr" }]);
  assert.deepEqual(warningOf([member("CAI-1", "done"), member("CAI-2", "doing")], [{ ...laneOn("CAI-2"), live: false }]), ["in-flight", { reason: "no-lane-or-pr" }]);
  // 1.1 is done with no lane and the other two name tickets nobody holds; none is in flight, so none warns.
  assert.deepEqual(keelTasks([member("CAI-1", "done"), member("CAI-2", "doing")], []).filter(({ task }) => task !== "1.2").map(({ task, state, warning }) => [task, state, warning]),
    [["1.1", "done", undefined], ["1.3", "not-read", undefined], ["1.4", "not-read", undefined]]);
});

const warningPrStatus = (state: "unread" | "other" | "failed" | "merged" | "closed" | "open") => {
  const confirmed = state === "unread" ? { outcome: "unread" as const }
    : row<"pr-status">({ role: "pr-status" }, { repositoryRef: ref("example/project", "github"), state: state === "other" || state === "failed" ? "merged" : state,
      draft: false, checks: "none", headOid: "a".repeat(40) });
  return state === "failed" && "latest" in confirmed ? { ...confirmed, latest: { ...confirmed.latest, outcome: "failed" as const, failure: "unavailable" } } : confirmed;
};

const expectedPostMerge = (statusName: string, state: string, configured: boolean) =>
  configured && statusName === "Waiting" && ["merged", "failed"].includes(state) ? "Waiting" : undefined;

const newerStatusRead = (own: Member, statusName: string) => {
  const reads = evidence([{ ...own, workflowStateName: statusName }]);
  return { item: item("other"), evidence: { ...reads, membership: reads.membership.map((read) => ({ ...read,
    confirmed: { ...read.confirmed!, startedAt: iso(1), readAt: iso(1) } })) } };
};

const workflowForWarning = (configured: boolean, name: string) => configured ? [row({ role: "workflow", repository: KEEL_SOURCE.repository },
  { version: 1, postMerge: { ...name.startsWith("merge-only") ? {} : { statuses: ["Waiting"] }, onMerge: name.startsWith("list-only") ? "Done" : "Waiting" } })] : [];
const projectForWarning = (name: string): TrackedItem => name === "project override and merged"
  ? { ...keeled, workflowOverride: { kind: "statuses", postMerge: { statuses: ["Other"], onMerge: "Override" } } } : keeled;
const groupingForWarning = (name: string, statusName: string, state: string, configured: boolean) =>
  name === "project override and merged" ? "Override" : expectedPostMerge(statusName, state, configured);

function assertOverrideNewest(name: string, built: TrackedWorkPage, input: PageInput, own: Member): void {
  if (name !== "project override and merged") return;
  assert.deepEqual(detail(built).workflow?.statuses, ["Other", "Override"]);
  const latest = buildTrackedWorkPage({ ...input, items: [...input.items, newerStatusRead(own, "Working")] });
  assert.deepEqual(detail(latest).keel?.tasks.find((entry) => entry.task === "1.2")?.warning, { reason: "no-lane-or-pr" });
}

void test("a declared post-merge status needs a confirmed merged pull request to avoid the warning", () => {
  const cases = [
    ["project override and merged", "Override", "merged", true, false],
    ["declared and merged", "Waiting", "merged", true, false],
    ["declared and merged through reader", "Waiting", "merged", true, false],
    ["confirmed merge followed by failure", "Waiting", "failed", true, false],
    ["merge-only status and merged", "Waiting", "merged", true, false],
    ["merge-only status without merge", "Waiting", "closed", true, true],
    ["list-only status and merged", "Waiting", "merged", true, false],
    ["real review state without PR", "Reviewing", "unread", true, true],
    ["coding and merged", "Working", "merged", true, true],
    ["review and merged", "Reviewing", "merged", true, true],
    ["declared and closed", "Waiting", "closed", true, true],
    ["declared and open", "Waiting", "open", true, false],
    ["declared and unread", "Waiting", "unread", true, true],
    ["no workflow file", "Waiting", "merged", false, true],
    ["merged on another ticket", "Waiting", "other", true, true],
    ["newer project shows post-merge", "Working", "merged", true, false, "Waiting"],
    ["newer project shows coding", "Waiting", "merged", true, true, "Working"],
  ] as const;
  for (const [name, statusName, state, configured, warns, newerStatus] of cases) {
    const own = { ...member("TEST-2", name.startsWith("real review") ? "review" : "doing"), workflowStateName: statusName };
    const task = { ...KEEL_SNAPSHOT.tasks[1]!, ticket: "TEST-2", dependsOn: [], noPr: null };
    const keel = [row(keelScope, { ...KEEL_SNAPSHOT, tasks: [task] })];
    const workflow = workflowForWarning(configured, name);
    const prRef = ref("example/project#1", "github");
    const prStatus = warningPrStatus(state);
    const issueRef = state === "other" ? ref("TEST-3") : own.issueRef;
    const reads = [{ prRef, row: prStatus }];
    const startedPrReads = new Map(name === "declared and merged through reader" ? [] : [[refKey(issueRef), reads]]);
    const pullRequestsOf = name === "declared and merged through reader" ? (asked: ExternalRef) => refKey(asked) === refKey(issueRef) ? reads : [] : undefined;
    const project = projectForWarning(name);
    const input: PageInput = { request: ALL, evaluatedAt: Date.parse(iso(1)), items: [{ item: project, evidence: { ...withKeel([own], keel), workflow } },
      ...(newerStatus === undefined ? [] : [newerStatusRead(own, newerStatus)])],
      policyFor: () => policy, neglectWindowMs: new Map(), claims: [], fleetReporting: true, startedPrReads, ...(pullRequestsOf === undefined ? {} : { pullRequestsOf }) };
    const built = buildTrackedWorkPage(input);
    const shown = detail(built).keel?.tasks.find((entry) => entry.task === "1.2");
    assert.deepEqual([shown?.state, shown?.warning], ["in-flight", warns ? { reason: "no-lane-or-pr" } : undefined], name);
    assert.equal(detail(built).members?.[0]?.postMergeStatus, groupingForWarning(name, statusName, state, configured), name);
    assertOverrideNewest(name, built, input, own);
  }
});

void test("completed tickets in a declared status are not marked post-merge", () => {
  const done = { ...member("TEST-7", "done"), workflowStateName: "Done" };
  const workflow = [row({ role: "workflow", repository: "example/project" }, { version: 1, postMerge: { onMerge: "Done" } })];
  const reads = [{ prRef: ref("example/project#1", "github"), row: warningPrStatus("merged") }];
  const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: item("one"), evidence: { ...evidence([done]), workflow } }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [], startedPrReads: new Map([[refKey(done.issueRef), reads]]) });
  assert.equal(detail(built).members?.[0]?.postMergeStatus, undefined);
});

void test("completed waiting tickets stay open on the page and release their dependents", () => {
  const waiting = (id: string, workflowStateName: string) => {
    const done = member(id, "done");
    return { ...done, workflowStateName, completedAt: iso(-1), completion: { ...done.completion!, sourceChangedAt: iso(-1) } };
  };
  const planned = waiting("TEST-1", "Queued for rollout");
  const loose = waiting("TEST-2", "Checking rollout");
  const final = { ...member("TEST-3", "done"), workflowStateName: "Shipped" };
  const next = member("TEST-4", "todo", [blockedByLink("TEST-1"), blockedByLink("TEST-2")]);
  const tasks = [
    { ...KEEL_SNAPSHOT.tasks[0]!, ticket: planned.identifier, checked: false, dependsOn: [], waitsFor: "rollout window" },
    { ...KEEL_SNAPSHOT.tasks[1]!, ticket: next.identifier, checked: false, dependsOn: ["1.1"] },
  ];
  const prior = row({ role: "workflow", repository: KEEL_SOURCE.repository }, { version: 1,
    postMerge: { onMerge: planned.workflowStateName, onDeploy: loose.workflowStateName, onVerify: final.workflowStateName } });
  const workflow = [{ ...prior, latest: { ...prior.latest, outcome: "failed" as const, failure: "workflow-invalid" } }];
  const found = { item: keeled, evidence: { ...withKeel([planned, loose, final, next], [row(keelScope, { ...KEEL_SNAPSHOT, tasks })]), workflow } };
  const input: PageInput = { request: ALL, evaluatedAt: T0, items: [found], policyFor: () => policy, neglectWindowMs: new Map(), claims: [], fleetReporting: true };
  const summary = pickedSummary(input);
  assert.deepEqual(summary.members?.filter((entry) => entry.postMergeStatus !== undefined).map(({ identifier, category, postMergeStatus }) =>
    [identifier, category, postMergeStatus]), [[planned.identifier, "completed", planned.workflowStateName], [loose.identifier, "completed", loose.workflowStateName]]);
  assert.deepEqual(summary.keel?.tasks.map(({ state }) => state), ["in-flight", "ready"]);
  assert.equal(summary.keel?.tasks[0]?.releasesDependents, true);
  assert.equal(summary.keel?.tasks[0]?.waitsFor, undefined);
  assert.equal(summary.keel?.tasks[0]?.warning, undefined);
  assert.ok(!detail(buildTrackedWorkPage(input)).notes.some(({ code }) => code === "task-state-disagrees"));
  const delayed = buildTrackedWorkPage({ ...input, evaluatedAt: T0 + 20 * 60_000,
    policyFor: (_connectionId, itemId) => ({ ...policy, staleAfterMs: (itemId === keeled.itemId ? 34 : 18) * 60_000 }) });
  assert.ok(!detail(delayed).notes.some(({ code }) => code === "task-state-disagrees" || code === "keel-check-unavailable"));
  assert.equal(encodeTrackedWorkSummary(buildTrackedWorkSummary(input)).ok, true);
  assert.deepEqual(summary.taskMapping, [{ task: "1.1", issueRef: planned.issueRef }, { task: "1.2", issueRef: next.issueRef }]);
  assert.deepEqual(summary.members?.find(({ identifier }) => identifier === next.identifier)?.blockedBy, []);
  assert.ok(summary.workflow?.problems.some(({ text }) => text.includes("invalid settings or version")));
  assert.equal(summary.completed?.count, 1);
  assert.equal(summary.completed?.list.rows, 1);
  assert.equal(summary.completed?.latest?.identifier, final.identifier);
  const request = { directors: ALL.directors, project: keeled.itemId, list: "completed" as const, revision: summary.completed.list.revision };
  const { result } = buildTrackedWorkSlice({ request, evaluatedAt: T0, found }).slice(50);
  assert.equal(result.kind, "completed");
  assert.deepEqual(result.rows.map(({ identifier }) => identifier), [final.identifier]);

  const withoutFile = { ...found, evidence: { ...found.evidence, workflow: [row(prior.scope, "absent")] } };
  const sameName = { ...found, evidence: { ...found.evidence, workflow: [row(prior.scope, { version: 1, postMerge: { onMerge: "Closed out" } })] } };
  const repeatedFinal = { ...found, evidence: { ...found.evidence, workflow: [row(prior.scope, { version: 1,
    postMerge: { onMerge: planned.workflowStateName, onDeploy: planned.workflowStateName } })] } };
  for (const unchanged of [withoutFile, sameName, repeatedFinal]) {
    const other = pickedSummary({ ...input, items: [unchanged] });
    assert.equal(other.completed?.count, 3);
    assert.equal(other.keel?.tasks[0]?.state, "done");
    assert.ok(other.members?.every(({ postMergeStatus }) => postMergeStatus === undefined));
  }

  const owner = { item: item("other"), evidence: { ...evidence([planned, loose]), workflow } };
  const referring = { ...found, evidence: { ...found.evidence, membership: evidence([{ ...next, blockedBy: [] }]).membership, workflow: [] } };
  const elsewhere = pickedSummary({ ...input, items: [referring, owner] });
  assert.deepEqual(elsewhere.keel?.tasks.map(({ state }) => state), ["in-flight", "ready"]);
  assert.equal(elsewhere.completed?.count, 0);
});

void test("a started task counts work on its open blockers", async (context) => {
  const subject = (blockers: string[] = []) => member("TEST-2", "doing", blockers.map(blockedByLink));
  const blocker = (state: string, blockers: string[] = []) => member("TEST-3", state, blockers.map(blockedByLink));
  const cases: readonly [string, Member[], string[], boolean, "OPS" | "SPIKE" | null, boolean, Member[]?, { oldPr?: boolean; newerBlockerRead?: boolean }?][] = [
    ["own lane", [subject()], ["TEST-2"], false, null, false],
    ["blocking ticket with a lane", [subject(["TEST-3"]), blocker("doing")], ["TEST-3"], false, null, false],
    ["blocking ticket with an open pull request", [subject(["TEST-3"]), blocker("doing")], [], true, null, false],
    ["blocker two steps away", [subject(["TEST-3"]), blocker("todo", ["TEST-4"]), member("TEST-4", "doing")], ["TEST-4"], false, null, false],
    ["circle of blockers without work", [subject(["TEST-3"]), blocker("todo", ["TEST-2"])], [], false, null, true],
    ["blocker without work", [subject(["TEST-3"]), blocker("todo")], [], false, null, true],
    ["finished blocker with a lane", [subject(["TEST-3"]), blocker("done")], ["TEST-3"], false, null, true],
    ["canceled blocker with a lane", [subject(["TEST-3"]), blocker("dropped")], ["TEST-3"], false, null, true],
    ["lane beyond a blocker in another project", [subject(["TEST-3"])], ["TEST-4"], false, null, false, [blocker("todo", ["TEST-4"]), member("TEST-4", "doing")]],
    ["open pull request on a blocker in another project", [subject(["TEST-3"])], [], true, null, false, [blocker("doing")]],
    ["open pull request on an unstarted blocker", [subject(["TEST-3"]), blocker("todo")], [], true, null, false],
    ["old pull request on an unstarted blocker", [subject(["TEST-3"]), blocker("todo")], [], true, null, true, undefined, { oldPr: true }],
    ["old pull request after a blocker returns to unstarted", [subject(["TEST-3"]), blocker("doing")], [], true, null, true,
      [member("TEST-8", "todo", [blockedByLink("TEST-3")])], { oldPr: true, newerBlockerRead: true }],
    ["lane behind a finished blocker", [subject(["TEST-3"]), blocker("done", ["TEST-4"]), member("TEST-4", "doing")], ["TEST-4"], false, null, true],
    ["newer read closes a blocker before a lane", [subject(["TEST-3"]), blocker("todo", ["TEST-4"]), member("TEST-4", "doing")], ["TEST-4"], false, null, true,
      [member("TEST-8", "todo", [{ ...blockedByLink("TEST-3"), category: "completed" }])], { newerBlockerRead: true }],
    ["OPS task", [subject()], [], false, "OPS", false],
    ["SPIKE task", [subject()], [], false, "SPIKE", false],
    ["ordinary task without work", [subject()], [], false, null, true],
  ];
  for (const [name, members, laneTickets, hasPr, noPr, warns, otherMembers, options] of cases) {
    await context.test(name, () => {
      const task = { ...KEEL_SNAPSHOT.tasks[1]!, ticket: "TEST-2", dependsOn: [], noPr };
      const keel = [row(keelScope, { ...KEEL_SNAPSHOT, tasks: [task] })];
      const prRef = ref("example/project#1", "github");
      const read = row<"pr-status">({ role: "pr-status" }, { repositoryRef: ref("example/project", "github"), state: "open", draft: false, checks: "none", headOid: "a".repeat(40) });
      const status = options?.oldPr ? { ...read, confirmed: { ...read.confirmed!, readAt: new Date(T0 - PR_STATUS_MAX_AGE_MS - 1).toISOString() } } : read;
      const pullRequestsOf = (issueRef: ExternalRef) => hasPr && refKey(issueRef) === refKey(ref("TEST-3")) ? [{ prRef, row: status }] : [];
      const startedPrReads = new Map(members.filter(({ category }) => category === "started").map(({ issueRef }) => [refKey(issueRef), pullRequestsOf(issueRef)]));
      const own = withKeel(members, keel);
      const membership = options?.newerBlockerRead ? own.membership.map((entry) => ({ ...entry, confirmed: { ...entry.confirmed!, readAt: iso(-1) } })) : own.membership;
      const items = [{ item: keeled, evidence: { ...own, membership } }, ...otherMembers === undefined ? [] : [projectHolding("other", otherMembers)]];
      const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items,
        policyFor: () => policy, neglectWindowMs: new Map(), claims: laneTickets.map(laneOn), fleetReporting: true, startedPrReads, pullRequestsOf });
      const shown = detail(built).keel?.tasks.find((entry) => entry.task === "1.2");
      assert.deepEqual([shown?.state, shown?.warning], ["in-flight", warns ? { reason: "no-lane-or-pr" } : undefined]);
    });
  }
});

void test("open PRs rank ahead of closed PRs at the started member's row cap", () => {
  const active = member("CAI-1", "doing");
  const repositoryRef = ref("trig-point/cairn", "github");
  const reads = [1, 2, 3, 4].map((number) => ({
    prRef: ref(`trig-point/cairn#${number}`, "github"),
    row: row<"pr-status">({ role: "pr-status" }, { repositoryRef, state: number === 4 ? "open" : "closed",
      draft: number === 4, checks: "none", headOid: "a".repeat(40) }),
  }));
  const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: item("a"), evidence: evidence([active]) }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [], startedPrReads: new Map([[JSON.stringify(["linear", "CAI-1"]), reads]]) });
  assert.deepEqual(detail(built).members?.[0]?.pullRequests?.map(({ state }) => state), ["open", "closed", "closed"]);
});

const HEAD = "a".repeat(40);
const reviewsScope = { role: "reviews" } as const;
const lastRound = (number: number, commit = HEAD) => ({ repository: "trig-point/cairn", number: 1, round: { number, result: "SHIP" as const, commit, at: iso(0), worst: "none" as const, touches: [] } });
const reviews = (...pullRequests: StoredSnapshot<"reviews">["pullRequests"]) => row(reviewsScope, { pullRequests, tickets: [] });
const lastReadFailed = (stored: StoredObservation<"reviews">): StoredObservation<"reviews"> => ({ ...stored, latest: { ...stored.latest, outcome: "failed", failure: "offline" } });
const prRef = ref("trig-point/cairn#1", "github");
const prStatus = (state: "open" | "merged") => row<"pr-status">({ role: "pr-status" }, { repositoryRef: ref("trig-point/cairn", "github"), state, draft: false, checks: "none", headOid: HEAD });
/** CAI-1 is started and CAI-2 finished, and both link the one pull request. */
const reviewInput = (stored?: StoredObservation<"reviews">, state: "open" | "merged" = "open", evaluatedAt = T0) => ({
  request: ALL, evaluatedAt, policyFor: () => policy, neglectWindowMs: new Map<string, number>(), claims: [], reviews: stored,
  items: [{ item: item("a"), evidence: evidence([member("CAI-1", "doing"), member("CAI-2", "done")], [["CAI-2", [prRef.externalId]]],
    [[prRef.externalId, { state, repositoryRef: ref("trig-point/cairn", "github"), ...state === "merged" ? { deliveredRevision: HEAD } : {} } as StoredSnapshot<"merge">]]) }],
  startedPrReads: new Map([[JSON.stringify(["linear", "CAI-1"]), [{ prRef, row: prStatus(state) }]]]),
});
const rounds = (input: ReturnType<typeof reviewInput>) => {
  const built = detail(buildTrackedWorkPage(input));
  return [built.members?.[0]?.pullRequests?.[0]?.reviewRound, built.pullRequests[0]?.reviewRound];
};

void test("an open pull request of an archived repository is closed to every list, and no round is asked of it", () => {
  const input = reviewInput(reviews(lastRound(2)));
  const [stored] = input.items;
  const archived = <Row extends StoredObservation<"merge"> | StoredObservation<"pr-status">>(read: Row): Row =>
    ({ ...read, confirmed: { ...read.confirmed!, snapshot: { ...read.confirmed!.snapshot!, archived: true as const } } });
  const built = detail(buildTrackedWorkPage({ ...input,
    items: [{ ...stored!, evidence: { ...stored!.evidence, merges: stored!.evidence.merges.map((merge) => ({ ...merge, rows: merge.rows.map(archived) })) } }],
    startedPrReads: new Map([[JSON.stringify(["linear", "CAI-1"]), [{ prRef, row: archived(prStatus("open")) }]]]) }));
  assert.deepEqual([built.members?.[0]?.pullRequests?.map(({ state, reviewRound }) => [state, reviewRound]), built.pullRequests.map(({ merge, reviewRound }) => [merge?.state, reviewRound])],
    [[["closed", undefined]], [["closed-unmerged", undefined]]]);
});

void test("a started ticket's open pull request is judged against its head, a finished one's against none", () => {
  assert.deepEqual(rounds(reviewInput(reviews(lastRound(2)))), ["Round 2: SHIP", "Round 2: SHIP, current commit unknown"]);
  assert.deepEqual(rounds(reviewInput(reviews(lastRound(2, "b".repeat(40))))), ["Round 2: SHIP, not the current commit", "Round 2: SHIP, current commit unknown"]);
  assert.deepEqual(rounds(reviewInput()), ["Not read yet", "Not read yet"]);
  assert.deepEqual(rounds(reviewInput(reviews(lastRound(2)), "merged")), [undefined, undefined]);
  assert.deepEqual(detail(buildTrackedWorkPage(reviewInput(reviews(lastRound(2))))).members?.[0]?.pullRequests?.[0]?.shortName, "cairn#1");
  const summary = buildTrackedWorkSummary(reviewInput(reviews(lastRound(2))));
  assert.equal(encodeTrackedWorkSummary(summary).ok, true);
  assert.deepEqual(summary.selection.kind === "project" && summary.selection.detail.openPullRequests,
    [{ name: "trig-point/cairn#1", reviewRound: "Round 2: SHIP, current commit unknown" }]);
});

const unrecorded = (commit?: string) => {
  const last = lastRound(2, commit);
  return reviews({ ...last, round: { ...last.round, result: "not-recorded" } });
};

void test("an open pull request with no recorded result and no known current commit shows no review round", () => {
  assert.deepEqual(rounds(reviewInput(unrecorded())), ["Round 2: result not recorded", undefined]);
  assert.deepEqual(rounds(reviewInput(lastReadFailed(unrecorded()))), ["Round 2: result not recorded (could not be read again)", undefined]);
});

void test("an open pull request with no recorded result keeps its review round when the current commit is known", () => {
  assert.deepEqual([rounds(reviewInput(unrecorded()))[0], rounds(reviewInput(unrecorded("b".repeat(40))))[0]],
    ["Round 2: result not recorded", "Round 2: result not recorded, not the current commit"]);
});

void test("a status read past its age limit no longer says which commit is current", () => {
  const stored = reviews(lastRound(2));
  const startedAt = (age: number) => rounds(reviewInput(stored, "open", T0 + age))[0];
  assert.deepEqual([startedAt(PR_STATUS_MAX_AGE_MS), startedAt(PR_STATUS_MAX_AGE_MS + 1)], ["Round 2: SHIP", "Round 2: SHIP, current commit unknown"]);
});

void test("a finished row shows no round for a pull request the status read saw merged", () => {
  const input = { ...reviewInput(reviews(lastRound(2))), startedPrReads: new Map() };
  assert.equal(rounds({ ...input, prStatusOf: () => prStatus("merged") })[1], undefined);
});

void test("a list is not stale when its summary resolved the plan with Linear's answers", () => {
  const own = member("CAI-8", "done");
  const found = { item: keeled, evidence: crossKeel(["OLD-8"], evidence([own], [["CAI-8", ["trig-point/cairn#8"]]])) };
  const outsideTickets = () => new Map([["OLD-8", { failure: null, answer: { readAt: iso(0), ticket: { issueId: own.issueRef.externalId, key: "CAI-8",
    url: "https://localhost/issue/CAI-8", statusName: "Done", category: "completed" as const } } }]]);
  const input = { ...crossInput([found], keeled.itemId), outsideTickets };
  const listed = pickedSummary(input).pullRequests!.list;
  const request = { ...input.request, project: keeled.itemId, list: "pull-requests" as const, revision: listed.revision };
  const { result } = buildTrackedWorkSlice({ request, evaluatedAt: T0, found, items: input.items, outsideTickets }).slice(1);
  assert.equal(result.kind, "pull-requests");
});

void test("a list opened after its summary is not stale when the clock moved and the last review read failed", () => {
  const stored = lastReadFailed(reviews(lastRound(2)));
  const summary = buildTrackedWorkSummary(reviewInput(stored));
  const listed = summary.selection.kind === "project" ? summary.selection.detail.pullRequests!.list : assert.fail("no project");
  const later = reviewInput(stored, "open", T0 + 3_600_000);
  const slice = buildTrackedWorkSlice({ request: { directors: ALL.directors, project: "a", list: "pull-requests", revision: listed.revision },
    evaluatedAt: later.evaluatedAt, found: later.items[0], reviews: stored }).slice(1);
  assert.deepEqual(slice.result.kind === "pull-requests" && slice.result.rows.map(({ reviewRound }) => reviewRound),
    ["Round 2: SHIP, current commit unknown (could not be read again)"]);
});

void test("Review rounds leaves Not set up only once a good answer is stored", () => {
  const notSetUp = (stored?: StoredObservation<"reviews">) => buildTrackedWorkPage(reviewInput(stored)).notSetUp?.includes("reviewRounds");
  const neverRead: StoredObservation<"reviews"> = { ...lastReadFailed(reviews()), confirmed: null, lastGood: null };
  assert.deepEqual([notSetUp(), notSetUp(neverRead), notSetUp(reviews()), notSetUp(lastReadFailed(reviews()))], [true, true, false, false]);
});

void test("a confirmed draft PR counts as work for the keel warning", () => {
  const members = [member("CAI-1", "done"), member("CAI-2", "doing")];
  const prRef = ref("trig-point/cairn#1", "github");
  const status = row<"pr-status">({ role: "pr-status" }, { repositoryRef: ref("trig-point/cairn", "github"),
    state: "open", draft: true, checks: "none", headOid: "a".repeat(40) });
  const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: withKeel(members) }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [], fleetReporting: true,
    startedPrReads: new Map([[JSON.stringify(["linear", "CAI-2"]), [{ prRef, row: status }]]]) });
  const task = detail(built).keel?.tasks.find(({ task }) => task === "1.2");
  assert.deepEqual([task?.state, task?.warning], ["in-flight", undefined]);
});

void test("CAI-6173: with lane data unknown, a started task keeps the open-prerequisite warning and drops no-lane-or-pr", () => {
  assert.deepEqual(warningOf([member("CAI-1", "todo"), member("CAI-2", "doing")], [], false), ["in-flight", { reason: "open-prerequisite", tasks: ["1.1"] }]);
  assert.deepEqual(warningOf([member("CAI-1", "done"), member("CAI-2", "doing")], [], false), ["in-flight", undefined]);
});

void test("a connected machine without a current list of lanes keeps a started task from claiming that it has no lane", () => {
  const warned = (reason: NotReportingReason) => detail(buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: withKeel([member("CAI-1", "done"), member("CAI-2", "doing")]) }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [], fleetReporting: true, notReporting: [{ machine: "mini", reason }] })).keel?.tasks.find(({ task }) => task === "1.2")?.warning;
  assert.deepEqual([warned("roster-stale"), warned("roster-not-sent"), warned("offline")], [undefined, undefined, { reason: "no-lane-or-pr" }]);
});

void test("CAI-6173: a prerequisite whose ticket state cannot be read is not named as open", () => {
  assert.deepEqual(warningOf([member("CAI-2", "doing")], [laneOn("CAI-2")]), ["in-flight", undefined]);
});

void test("CAI-6173: a started task with done prerequisites and a live lane shows no warning", () => {
  assert.deepEqual(warningOf([member("CAI-1", "done"), member("CAI-2", "doing")], [laneOn("CAI-2")]), ["in-flight", undefined]);
});

void test("CAI-5426: a project with no keel source, or no accepted keel read, shows no keel and keeps its flat lists", () => {
  const members = [member("CAI-1", "done"), member("CAI-7", "todo")];
  const noSource = detail(page([{ item: item("a"), evidence: withKeel(members) }]));
  const unread = keelOf(members, []);
  const otherChange = keelOf(members, [row({ ...keelScope, changeId: "another-change" }, KEEL_SNAPSHOT)]);
  for (const body of [noSource, unread, otherChange]) assert.deepEqual([body.keel, body.taskMapping, body.keelNotes.notInKeel], [null, [], []]);
  const sources = (rows: ItemEvidence["keel"], entry: TrackedItem) => page([{ item: entry, evidence: withKeel(members, rows) }]);
  assert.equal(sources([], item("a")).sources.github.failedOrUnread, 0);
  assert.deepEqual(sources([], keeled).sources.github, { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 1 });
  assert.equal(sources([], keeled).notSetUp?.includes("keel"), true);
});

void test("CAI-5426: a failed keel attempt keeps the last accepted keel and counts as a failed GitHub read, and an accepted one leaves Not set up", () => {
  const accepted = row(keelScope, KEEL_SNAPSHOT);
  const failedLater = { ...accepted, latest: { ...accepted.latest, sequence: accepted.latest.sequence + 1, readAt: iso(1), outcome: "failed", failure: "keel-truncated" } } as StoredObservation<"keel">;
  const members = [member("CAI-1", "done")];
  const built = page([{ item: keeled, evidence: withKeel(members, [failedLater]) }]);
  assert.equal(detail(built).keel?.tasks.length, KEEL_SNAPSHOT.tasks.length);
  assert.deepEqual(built.sources.github, { state: "partial", oldestConfirmedAt: iso(0), lastReadAt: iso(0), failedOrUnread: 1 });
  assert.equal(built.notSetUp?.includes("keel"), false);
  assert.equal(page([{ item: keeled, evidence: withKeel(members, [accepted]) }]).sources.github.state, "connected");
});

void test("missing credentials suppress last-read times even with stored coverage", () => {
  const rows = { ...evidence([member("CAI-1", "done")], [["CAI-1", []]]), keel: [row(keelScope, KEEL_SNAPSHOT)] };
  const unavailable = <Role extends "project" | "membership">(stored: StoredObservation<Role>, failure: string): StoredObservation<Role> =>
    ({ ...stored, latest: { ...stored.latest, outcome: "failed", failure, readAt: iso(1), sequence: 2 } });
  const input = { request: ALL, evaluatedAt: T0, policyFor: () => policy, neglectWindowMs: new Map(), claims: [] };
  const available = buildTrackedWorkPage({ ...input, items: [{ item: keeled, evidence: rows }], mergeReader: true }).sources;
  assert.deepEqual([available.linear.lastReadAt, available.github.lastReadAt], [iso(0), iso(0)]);
  for (const role of ["project", "membership"] as const) {
    for (const failure of ["credential-unreadable", "http-401", "connection-unknown"]) {
      const withoutLinear = { ...rows, [role]: rows[role].map((stored) => unavailable(stored, failure)) };
      const missing = buildTrackedWorkPage({ ...input, items: [{ item: keeled, evidence: withoutLinear }], mergeReader: false }).sources;
      assert.deepEqual(missing, {
        linear: { state: "partial", oldestConfirmedAt: iso(0), lastReadAt: null, failedOrUnread: 1 },
        github: { state: "connected", oldestConfirmedAt: iso(0), lastReadAt: null, failedOrUnread: 0 },
      }, `${role}: ${failure}`);
    }
  }
});

void test("CAI-5735: a keel read that found no tasks.md names its change on the page and the summary, leaves GitHub connected, and no other failure does", () => {
  const unaccepted = (failure: string) => ({ scope: keelScope, latest: { sequence: 1, startedAt: iso(0), readAt: iso(0), sourceChangedAt: null, outcome: "failed", failure }, confirmed: null, lastGood: null }) as StoredObservation<"keel">;
  const members = [member("CAI-1", "done")];
  const built = (failure: string) => buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: withKeel(members, [unaccepted(failure)]) }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [] });
  const waiting = built("keel-not-found");
  assert.deepEqual([detail(waiting).keelNotMerged, detail(waiting).keel], [{ changeId: KEEL_SOURCE.changeId }, null]);
  assert.equal(waiting.sources.github.failedOrUnread, 0);
  const summary = buildTrackedWorkSummary({ request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: withKeel(members, [unaccepted("keel-not-found")]) }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [] }).selection;
  assert.ok(summary.kind === "project");
  assert.deepEqual(summary.detail.keelNotMerged, { changeId: KEEL_SOURCE.changeId });
  assert.deepEqual([detail(built("keel-truncated")).keelNotMerged, built("keel-truncated").sources.github.failedOrUnread], [undefined, 1]);
  assert.equal(keelOf(members, []).keelNotMerged, undefined);
});

void test("CAI-5735: a keel accepted once and then archived shows no not-merged note and counts as a failed GitHub read", () => {
  const accepted = row(keelScope, KEEL_SNAPSHOT);
  const archived = { ...accepted, latest: { ...accepted.latest, sequence: accepted.latest.sequence + 1, outcome: "failed", failure: "keel-not-found" } } as StoredObservation<"keel">;
  const built = page([{ item: keeled, evidence: withKeel([member("CAI-1", "done")], [archived]) }]);
  assert.deepEqual([detail(built).keelNotMerged, detail(built).keel, built.sources.github.failedOrUnread], [undefined, null, 1]);
});

void test("CAI-5426: an accepted keel read older than the connection's limit leaves GitHub stale, and a fresh one does not", () => {
  const built = (minutes: number) => buildTrackedWorkPage({
    request: ALL, evaluatedAt: T0 + minutes * 60_000, items: [{ item: keeled, evidence: withKeel([member("CAI-1", "done")]) }],
    policyFor: () => ({ ...policy, staleAfterMs: 3_600_000 }), neglectWindowMs: new Map(), claims: [],
  });
  assert.deepEqual([built(120).sources.github.state, built(10).sources.github.state], ["stale", "connected"]);
});

void test("CAI-5426: the page, the summary and a slice read one task mapping, so a ticket the keel names is never also a completed member outside it", () => {
  const members = [member("CAI-1", "done"), member("CAI-8", "done"), member("CAI-3", "todo")];
  const rows = withKeel(members);
  const input = { request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: rows }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [] };
  const summary = buildTrackedWorkSummary(input).selection;
  const full = detail(buildTrackedWorkPage(input));
  assert.ok(summary.kind === "project");
  assert.deepEqual(summary.detail.taskMapping, full.taskMapping);
  assert.deepEqual([summary.detail.completed?.count, summary.detail.completed?.list.rows, summary.detail.keelNotes.notInKeel], [2, 1, 0]);
  const request = { directors: ALL.directors, project: "a", list: "completed", revision: summary.detail.completed!.list.revision } as const;
  const slice = buildTrackedWorkSlice({ request, evaluatedAt: T0, found: { item: keeled, evidence: rows } }).slice(50);
  assert.ok(slice.result.kind === "completed");
  assert.deepEqual(slice.result.rows.map(({ identifier }) => identifier), ["CAI-8"]);
});

const outsideKeel = [member("CAI-1", "done"), member("CAI-7", "todo"), member("CAI-8", "done"), member("CAI-10", "dropped"), member("CAI-11", "new")];
const outsideKeelInput = { request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: withKeel(outsideKeel) }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [] };
const outsideKeelSummary = () => {
  const summary = buildTrackedWorkSummary(outsideKeelInput).selection;
  return summary.kind === "project" ? summary.detail : assert.fail(summary.kind);
};

void test("CAI-6116: the page lists open and triage members outside the keel, leaving out completed and canceled ones", () => {
  assert.deepEqual(mapped(detail(buildTrackedWorkPage(outsideKeelInput))).outside, ["CAI-7", "CAI-11"]);
});

const driftCases: readonly (readonly [string, readonly Member[], readonly string[], (readonly Member[])?])[] = [
  ["an unplanned backlog ticket", [member("IDEA-1", "todo"), member("IDEA-2", "backlog")], []],
  ["a planned backlog ticket", [member("IDEA-1", "backlog")], []],
  ["a direct blocker", [member("IDEA-1", "todo", [blockedByLink("IDEA-2")]), member("IDEA-2", "todo")], []],
  ["a blocker through another ticket", [member("IDEA-1", "todo", [blockedByLink("IDEA-2")]), member("IDEA-2", "todo", [blockedByLink("IDEA-3")]), member("IDEA-3", "doing")], []],
  ["a blocker through a backlog ticket", [member("IDEA-1", "todo", [blockedByLink("IDEA-2")]), member("IDEA-2", "backlog", [blockedByLink("IDEA-3")]), member("IDEA-3", "todo")], []],
  ["a cycle of blockers", [member("IDEA-1", "todo", [blockedByLink("IDEA-2")]), member("IDEA-2", "todo", [blockedByLink("IDEA-3")]), member("IDEA-3", "doing", [blockedByLink("IDEA-2")])], []],
  ["a cycle unrelated to the plan", [member("IDEA-1", "todo"), member("IDEA-2", "todo", [blockedByLink("IDEA-3")]), member("IDEA-3", "doing", [blockedByLink("IDEA-2")])], ["IDEA-2", "IDEA-3"]],
  ["a closed ticket in the blocker chain", [member("IDEA-1", "todo", [blockedByLink("IDEA-2")]), member("IDEA-2", "done", [blockedByLink("IDEA-3")]), member("IDEA-3", "todo")], ["IDEA-3"]],
  ["a blocker of a finished planned ticket", [member("IDEA-1", "done", [blockedByLink("IDEA-2")]), member("IDEA-2", "todo")], ["IDEA-2"]],
  ["a blocker of a canceled planned ticket", [member("IDEA-1", "dropped", [blockedByLink("IDEA-2")]), member("IDEA-2", "todo")], ["IDEA-2"]],
  ["a blocker chain through another project", [member("IDEA-1", "todo", [blockedByLink("IDEA-2")]), member("IDEA-3", "todo")], ["IDEA-3"], [member("IDEA-2", "todo", [blockedByLink("IDEA-3")])]],
  ["an unrelated todo ticket", [member("IDEA-1", "todo"), member("IDEA-2", "todo")], ["IDEA-2"]],
];
for (const [description, members, expected, otherMembers] of driftCases) {
  void test(`drift notes and the page agree for ${description}`, () => {
    const input = crossInput([{ item: keeled, evidence: { ...evidence(members), keel: planOf(["1.1", "IDEA-1"]) } },
      ...(otherMembers === undefined ? [] : [projectHolding("other", otherMembers)])]);
    const full = detail(buildTrackedWorkPage(input));
    const summary = pickedSummary(input);
    assert.deepEqual(full.members?.map(({ identifier }) => identifier), members.map(({ identifier }) => identifier));
    assert.deepEqual(full.members?.filter(({ keelDrift }) => keelDrift).map(({ identifier }) => identifier), expected);
    assert.deepEqual(summary.members?.filter(({ keelDrift }) => keelDrift).map(({ identifier }) => identifier), expected);
    assert.deepEqual(full.keelNotes.notInKeel.map(({ externalId }) => externalId), expected);
    assert.deepEqual(full.notes.flatMap((note) => note.code === "ticket-not-in-keel" ? [note.subject.externalId] : []), expected);
    assert.deepEqual(summary.notes.flatMap((note) => note.code === "ticket-not-in-keel" ? [note.subject.externalId] : []), expected);
    assert.equal(summary.keelNotes.notInKeel, expected.length);
  });
}

void test("CAI-6116: the summary counts open and triage members outside the keel, leaving out completed and canceled ones", () => {
  assert.equal(outsideKeelSummary().keelNotes.notInKeel, 2);
  const referring = { item: { ...keeled, itemId: "referring", projectRef: ref("other") }, evidence: crossKeel(["CAI-7"]) };
  const input = crossInput([...outsideKeelInput.items, referring]);
  const summary = pickedSummary(input);
  assert.equal(summary.keelNotes.notInKeel, 1);
  for (const reply of [summary, detail(buildTrackedWorkPage(input))]) {
    assert.deepEqual(reply.members?.filter(({ inAnotherKeel }) => inAnotherKeel === true).map(({ identifier }) => identifier), ["CAI-7"]);
  }
});

void test("CAI-6116: the completed list outside the keel and its count still include completed members the keel never names", () => {
  const summary = outsideKeelSummary();
  assert.deepEqual([summary.completed?.count, summary.completed?.list.rows], [2, 1]);
  const request = { directors: ALL.directors, project: "a", list: "completed", revision: summary.completed!.list.revision } as const;
  const slice = buildTrackedWorkSlice({ request, evaluatedAt: T0, found: { item: keeled, evidence: withKeel(outsideKeel) } }).slice(50);
  assert.ok(slice.result.kind === "completed");
  assert.deepEqual(slice.result.rows.map(({ identifier }) => identifier), ["CAI-8"]);
});

void test("CAI-5430: keel notes reach the page and the summary by name, encode, and leave the project status unchanged", () => {
  const members = [member("CAI-1", "done"), member("CAI-2", "todo", [blockedByLink("CAI-9")]), member("CAI-3", "dropped"), member("CAI-7", "todo")];
  const input = (entry: TrackedItem) => ({ request: ALL, evaluatedAt: T0, items: [{ item: entry, evidence: withKeel(members) }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [] });
  const expected = [
    { code: "dependency-disagrees", task: "1.2", ticket: "CAI-2", blocker: "CAI-9", planHasReverse: false },
    { code: "task-state-disagrees", task: "1.3", subject: ref("CAI-3"), checked: false },
    { code: "keel-ticket-not-member", task: "1.4", ticket: "CAI-9" },
    { code: "ticket-not-in-keel", subject: ref("CAI-7") },
  ];
  const full = buildTrackedWorkPage(input(keeled));
  const summary = buildTrackedWorkSummary(input(keeled));
  assert.ok(summary.selection.kind === "project");
  assert.deepEqual([detail(full).notes, summary.selection.detail.notes], [expected, expected]);
  assert.deepEqual([encodeTrackedWorkPage(full).ok, encodeTrackedWorkSummary(summary).ok], [true, true]);
  const unkeeled = buildTrackedWorkPage(input(item("a")));
  assert.deepEqual(detail(unkeeled).notes, []);
  assert.deepEqual(full.rail[0]!.status, unkeeled.rail[0]!.status, "the keel notes change no status");
});

void test("a missing plan wait reaches the page and summary as an encodable note", () => {
  const members = [member("CAI-1", "done"), { ...member("CAI-2", "todo"), descriptionWait: "deployment" }, member("CAI-3", "todo")];
  const input = crossInput([{ item: keeled, evidence: withKeel(members) }]);
  const full = buildTrackedWorkPage(input);
  const summary = buildTrackedWorkSummary(input);
  assert.ok(summary.selection.kind === "project");
  const note = { code: "wait-missing-from-keel", task: "1.2", subject: ref("CAI-2"), ticket: "CAI-2" };
  assert.ok(detail(full).notes.some((candidate) => JSON.stringify(candidate) === JSON.stringify(note)));
  assert.ok(summary.selection.detail.notes.some((candidate) => JSON.stringify(candidate) === JSON.stringify(note)));
  assert.deepEqual([detail(full).keel?.tasks[1]?.state, detail(full).keel?.tasks[1]?.waitsFor], ["waiting", "deployment"]);
  assert.deepEqual([encodeTrackedWorkPage(full).ok, encodeTrackedWorkSummary(summary).ok], [true, true]);
});

void test("a trigger-gated note reaches the page and summary with its ticket key", () => {
  const members = [member("CAI-1", "done"), { ...member("CAI-2", "todo"), descriptionWait: "demand", descriptionWaitKind: "trigger" as const }, member("CAI-3", "todo")];
  const input = crossInput([{ item: keeled, evidence: withKeel(members) }]);
  const full = buildTrackedWorkPage(input);
  const summary = buildTrackedWorkSummary(input);
  assert.ok(summary.selection.kind === "project");
  const note = { code: "wait-missing-from-keel", task: "1.2", subject: ref("CAI-2"), ticket: "CAI-2", trigger: true };
  assert.ok(detail(full).notes.some((candidate) => JSON.stringify(candidate) === JSON.stringify(note)));
  assert.ok(summary.selection.detail.notes.some((candidate) => JSON.stringify(candidate) === JSON.stringify(note)));
  assert.deepEqual([encodeTrackedWorkPage(full).ok, encodeTrackedWorkSummary(summary).ok], [true, true]);
});

void test("a ticket the plan calls ready while a link only Linear has holds it gets a line that names the link", () => {
  const plan = row(keelScope, { ...KEEL_SNAPSHOT, tasks: KEEL_SNAPSHOT.tasks.slice(0, 2).map((task) => ({ ...task, checked: false, dependsOn: [] })) });
  const body = keelOf([member("CAI-1", "todo"), member("CAI-2", "todo", [blockedByLink("CAI-1")])], [plan]);
  assert.deepEqual([body.keel?.tasks[1]?.state, body.notes], ["waiting", [{ code: "dependency-disagrees", task: "1.2", ticket: "CAI-2", blocker: "CAI-1", planHasReverse: false }]]);
});

void test("two tickets of one plan in two tracked projects are compared by their keys, while the read that holds the link is current", () => {
  const planned = (tickets: readonly string[], blockedBy: Member["blockedBy"] = []) => ({ item: keeled, evidence: crossKeel(tickets, evidence([member("CAI-1", "todo", blockedBy)])) });
  const other = projectHolding("other", [member("CAI-2", "todo", [blockedByLink("CAI-3")]), member("CAI-3", "todo")]);
  const lines = (...items: Parameters<typeof page>[0]) => detail(buildTrackedWorkPage(crossInput(items))).notes;
  const reversed = (task: string, ticket: string, blocker: string) => [{ code: "dependency-disagrees", task, ticket, blocker, planHasReverse: true }];
  assert.deepEqual(lines(planned(["CAI-1", "CAI-3", "CAI-2"]), other), [], "the plan has the order");
  assert.deepEqual(lines(planned(["CAI-1", "CAI-3"], [blockedByLink("CAI-3")]), other), reversed("1.1", "CAI-1", "CAI-3"), "the blocker is elsewhere");
  assert.deepEqual(lines(planned(["CAI-1", "CAI-2", "CAI-3"]), other), reversed("1.2", "CAI-2", "CAI-3"), "the blocked ticket is elsewhere");
  const closedThere = projectHolding("other", [member("CAI-3", "done")]);
  const later = { ...closedThere, evidence: { ...closedThere.evidence, membership: closedThere.evidence.membership.map((read) => ({ ...read, confirmed: { ...read.confirmed!, readAt: iso(1) } })) } };
  assert.deepEqual(lines(planned(["CAI-1", "CAI-3"], [blockedByLink("CAI-3")]), later), [], "a newer read of the other project shows the blocker finished");
  const failing = { ...other, evidence: { ...other.evidence, membership: other.evidence.membership.map((read) => ({ ...read, latest: { ...read.latest, outcome: "failed", failure: "timeout" } })) } };
  assert.deepEqual(lines(planned(["CAI-1", "CAI-2", "CAI-3"]), failing), [], "the other project's last read failed");
});

void test("CAI-5729: a Keel link that does not parse shows its reason on the page, and a stored source or a readable link needs none", () => {
  const members = [member("CAI-1", "done"), member("CAI-7", "todo")];
  const linked = (snapshot: Record<string, unknown>, entry: TrackedItem) => detail(page([{ item: entry, evidence: {
    ...withKeel(members), project: [row({ role: "project" }, { name: "Tracker", url: "https://linear.app/cai/project/tracker", ...snapshot })],
  } }]));
  assert.equal(linked({ keelSource: null, keelLinkUnreadable: true }, item("a")).keelLinkUnreadable, true);
  assert.equal(linked({ keelSource: null, keelLinkUnreadable: true }, keeled).keelLinkUnreadable, undefined, "a stored source overrides the link");
  const readable = linked({ keelSource: KEEL_SOURCE }, item("a"));
  assert.deepEqual([readable.keelLinkUnreadable, readable.keel?.tasks.length], [undefined, KEEL_SNAPSHOT.tasks.length]);
});

const failed = <Role extends EvidenceRole>(stored: StoredObservation<Role>, failure: string): StoredObservation<Role> =>
  ({ ...stored, latest: { ...stored.latest, outcome: "failed", failure }, confirmed: null, lastGood: null });

void test("CAI-5415: the page and the summary name each failed read by its ticket, PR or change with its failure on one line, the same reads the footer counts", () => {
  const [unlinked, linked] = [member("CAI-1", "done"), member("CAI-2", "done")];
  const base = withKeel([unlinked, linked], [failed(row(keelScope, KEEL_SNAPSHOT), "keel-truncated")]);
  const rows: ItemEvidence = {
    ...base,
    links: [...evidence([linked], [["CAI-2", ["trig-point/cairn#7"]]]).links,
      { subject: unlinked.issueRef, rows: [failed(row({ role: "links", completion: unlinked.completion! }, { links: [] }), "linear: 502\n  Bad gateway")] }],
    merges: [{ subject: ref("trig-point/cairn#7", "github"),
      rows: [failed(row({ role: "merge", memberRef: linked.issueRef, completion: linked.completion!, linkGeneration: 1 }, "absent"), "rate-limited")] }],
  };
  const input = { request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: rows }], policyFor: () => policy, neglectWindowMs: new Map(), claims: [] };
  const built = buildTrackedWorkPage(input);
  const summary = buildTrackedWorkSummary(input);
  const expected = [
    { read: "keel", subject: "tracked-work-items", failure: "keel-truncated" },
    { read: "links", subject: "CAI-1", failure: "linear: 502 Bad gateway" },
    { read: "merge", subject: "trig-point/cairn#7", failure: "rate-limited" },
  ];
  assert.deepEqual(detail(built).failedReads, expected);
  assert.deepEqual(summary.selection.kind === "project" ? summary.selection.detail.failedReads : null, expected);
  assert.deepEqual([built.sources.github.failedOrUnread, built.sources.linear.failedOrUnread], [2, 1]);
  assert.deepEqual([encodeTrackedWorkPage(built).ok, encodeTrackedWorkSummary(summary).ok], [true, true]);
  assert.equal("failedReads" in detail(page([{ item: item("a"), evidence: evidence([linked], [["CAI-2", []]]) }])), false);
});

void test("a pull request whose workflow runs were not read is listed among the failed reads", () => {
  const status = (state: "open" | "merged") => row<"pr-status">({ role: "pr-status" }, { repositoryRef: ref("trig-point/cairn", "github"), state, draft: false, checks: "failed", headOid: "a".repeat(40),
    checksUnread: "workflow runs http-403" });
  const links = (number: number) => row<"open-links">({ role: "open-links" }, { links: [{ prRef: ref(`trig-point/cairn#${number}`, "github") }] });
  const members = [member("CAI-1", "doing"), member("CAI-2", "todo"), member("CAI-3", "todo", [blockedByLink("X-1")]), member("CAI-4", "doing")];
  const numbers = new Map(members.map(({ issueRef }, index) => [issueRef.externalId, index + 1]));
  const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: item("a"), evidence: withKeel(members, [row(keelScope, { ...KEEL_SNAPSHOT, tasks: [] })]) }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [],
    openTicketReads: (issueRef) => ({ ready: false, links: links(numbers.get(issueRef.externalId)!) }),
    prStatusOf: ({ externalId }) => status(externalId.endsWith("#4") ? "merged" : "open") });
  // Listed: the started ticket's and the ready one's. Not listed: a blocked ticket, and a merged pull request.
  assert.deepEqual(detail(built).failedReads, [1, 2].map((number) => ({ read: "checks", subject: `trig-point/cairn#${number}`, failure: "workflow runs http-403" })));
  assert.equal(encodeTrackedWorkPage(built).ok, true);
});

void test("a ready ticket that no tracked project holds has its unread checks listed", () => {
  const status = row<"pr-status">({ role: "pr-status" }, { repositoryRef: ref("trig-point/cairn", "github"), state: "open", draft: false, checks: "failed", headOid: "a".repeat(40),
    checksUnread: "workflow runs http-403" });
  const links = row<"open-links">({ role: "open-links" }, { links: [{ prRef: ref("trig-point/cairn#9", "github") }] });
  const plan = row(keelScope, { ...KEEL_SNAPSHOT, tasks: [{ ...KEEL_SNAPSHOT.tasks[0]!, ticket: "PER-1", checked: false }] });
  const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0, items: [{ item: keeled, evidence: withKeel([member("CAI-1", "done")], [plan]) }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [], outsideTickets: () => answeredAt(0, "unstarted"),
    openTicketReads: (issueRef) => ({ ready: false, links: issueRef.externalId === "uuid-1" ? links : { outcome: "unread" } }), prStatusOf: () => status });
  assert.deepEqual(detail(built).failedReads, [{ read: "checks", subject: "trig-point/cairn#9", failure: "workflow runs http-403" }]);
});

void test("CAI-6641: refused PR reads name each owner once and list no failed read, and a real failure beside them stays", () => {
  const prs = ["acme/app#1", "acme/app#2", "acme/web#3", "example-org/app#4", "example-org/app#5"];
  const done = member("CAI-1", "done");
  const base = evidence([done], [["CAI-1", prs]]);
  const refused = prs.map((pr) => ({ subject: ref(pr, "github"), rows: [failed(row({ role: "merge", memberRef: done.issueRef, completion: done.completion!, linkGeneration: 1 }, "absent"), pr === "example-org/app#5" ? "rate-limited" : "no-access")] }));
  const body = detail(page([{ item: item("a"), evidence: { ...base, merges: refused } }]));
  assert.deepEqual(body.noAccess, ["acme", "example-org"]);
  assert.deepEqual(body.failedReads, [{ read: "merge", subject: "example-org/app#5", failure: "rate-limited" }]);
});

void test("CAI-6641: a refused plan read names its owner and adds no failed read", () => {
  const body = keelOf([member("CAI-1", "todo")], [failed(row(keelScope, KEEL_SNAPSHOT), "no-access")]);
  assert.deepEqual([body.noAccess, body.failedReads], [["trig-point"], undefined]);
  const done = member("CAI-2", "done");
  const base = evidence([done], [["CAI-2", ["trig-point/cairn#7"]]]);
  const merges = [{ subject: ref("trig-point/cairn#7", "github"), rows: [failed(row({ role: "merge", memberRef: done.issueRef, completion: done.completion!, linkGeneration: 1 }, "absent"), "no-access")] }];
  const both = detail(page([{ item: keeled, evidence: { ...base, merges, keel: [failed(row(keelScope, KEEL_SNAPSHOT), "no-access")] } }]));
  assert.deepEqual([both.noAccess, both.failedReads], [["trig-point"], undefined]);
});

void test("CAI-5415: failed reads hold only the selected project's failed reads, never its unread or stale reads or another project's, so the footer's count can differ", () => {
  const [linksFailed, linksUnread] = [member("CAI-1", "done"), member("CAI-2", "done")];
  const selected = { ...evidence([linksFailed, linksUnread]),
    links: [{ subject: linksFailed.issueRef, rows: [failed(row({ role: "links", completion: linksFailed.completion! }, { links: [] }), "linear: 502")] }] };
  const other = { ...evidence(null), project: [failed(project(), "linear: 401")] };
  const stale = { ...policy, staleAfterMs: 60_000 };
  const built = buildTrackedWorkPage({ request: ALL, evaluatedAt: T0 + 3_600_000, items: [{ item: item("a"), evidence: selected }, { item: item("b", "now", 1), evidence: other }],
    policyFor: () => stale, neglectWindowMs: new Map(), claims: [] });
  assert.deepEqual([detail(built).itemId, detail(built).failedReads], ["a", [{ read: "links", subject: "CAI-1", failure: "linear: 502" }]]);
  assert.deepEqual([built.sources.linear.state, built.sources.linear.failedOrUnread], ["stale", 4], "the footer counts both projects' failed and unread reads");
});

type StatusSetup = Partial<Omit<Parameters<typeof buildTrackedWorkPage>[0], "items" | "asks">> & Readonly<{ asks?: readonly string[]; tracked?: TrackedItem; others?: Parameters<typeof page>[0]; plan?: ItemEvidence["keel"]; change?: (rows: ItemEvidence) => ItemEvidence }>;
const ON: FleetReading = { roster: [], stamping: new Set(["laptop"]), notReporting: new Map() };
const silent = (reason: NotReportingReason, machine = "studio"): FleetReading => ({ ...ON, notReporting: new Map([[machine, { machine, reason }]]) });
const blockedBy = (id: string): Member["blockedBy"][number] => ({ issueRef: ref(id), identifier: id, category: "unstarted", stateName: "Todo" });
/** One finished ticket besides the given ones, so the project has begun. The page and the summary must agree. */
const statusOf = (members: readonly Member[], { asks, tracked = keeled, others = [], plan, change = (rows) => rows, ...input }: StatusSetup = {}) => {
  const rows = change({ ...evidence([member("CAI-90", "done"), ...members], [["CAI-90", ["pr-90"]]], [["pr-90", { repositoryRef: ref("cairn", "github"), state: "merged", deliveredRevision: "r1" }]]), ...(plan === undefined ? {} : { keel: plan }) });
  const full: Parameters<typeof buildTrackedWorkPage>[0] = { request: ALL, evaluatedAt: T0, items: [{ item: tracked, evidence: rows }, ...others], policyFor: () => policy, neglectWindowMs: new Map(), claims: [], fleet: ON, ...input,
    ...(asks === undefined ? {} : { asks: asks.map((id) => ({ askId: `ask-${id}`, title: id, issueRef: ref(id), createdAt: iso(0) })) }) };
  const [built, summary] = [buildTrackedWorkPage(full), buildTrackedWorkSummary(full)];
  assert.equal(encodeTrackedWorkPage(built).ok, true);
  assert.deepEqual(summary.rail, built.rail);
  return built.rail[0]!.status;
};
const reasonOf = (...input: Parameters<typeof statusOf>) => { const status = statusOf(...input); return status.word === "blocked" ? status.reason : status.word; };
const planFor = (ticket: string, waitsFor: string) => [row(keelScope, { ...KEEL_SNAPSHOT, tasks: [{ ...KEEL_SNAPSHOT.tasks[0]!, ticket, checked: false, waitsFor }] })];
const claim = (ticketKey: string, rowState: AssignmentClaim["rowState"]): AssignmentClaim => ({ ...laneOn(ticketKey), rowState });
const openPr = [{ prRef: ref("pr-1", "github"), row: row<"pr-status">({ role: "pr-status" }, { repositoryRef: ref("cairn", "github"), state: "open", draft: false, checks: "none", headOid: "a".repeat(40) }) }];
const waiting = member("CAI-1", "todo", [blockedBy("CAI-50")]);

void test("a finished ticket's open pull request keeps the project in progress without its lane", () => {
  const members = [member("A-1", "todo", [blockedBy("A-9")]), member("A-2", "done")];
  const status = (state: "open" | "merged") => buildTrackedWorkPage({ request: ALL, evaluatedAt: T0,
    items: [{ item: item("first"), evidence: evidence(members, [["A-2", ["pr-2"]]],
      [["pr-2", { repositoryRef: ref("repo", "github"), state, ...(state === "merged" ? { deliveredRevision: "revision" } : {}) }]]) }],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [laneOn("A-2")], fleet: ON }).rail[0]?.status.word;
  assert.equal(status("merged"), "blocked");
  assert.equal(status("open"), "in-progress");
});

void test("a project whose open tickets all wait reads Blocked, and one ticket that can move leaves it unblocked", () => {
  const event = planFor("CAI-3", "a vendor reply");
  // Shaped like the project on the operator's screenshot: three open tickets, no lane, and each waits.
  const three = [waiting, member("CAI-2", "todo", [blockedBy("CAI-1")]), member("CAI-3", "todo")];
  assert.deepEqual(statusOf(three, { plan: event }), { word: "blocked", reason: "Waits for CAI-50" });
  const cases: readonly [string, Parameters<typeof statusOf>, string][] = [
    ["a free backlog ticket", [[waiting, { ...member("CAI-4", "todo"), category: "backlog" }]], "idle"],
    ["in review behind a blocker", [[waiting, member("CAI-4", "review", [blockedBy("CAI-50")])]], "Waits for CAI-50"],
    ["in review with an ask", [[waiting, member("CAI-4", "review")], { asks: ["CAI-4"] }], "Waiting on you, and on CAI-50"],
    ["an open pull request", [[waiting], { pullRequestsOf: () => openPr }], "in-progress"],
    ["one last read ten minutes ago", [[waiting], { pullRequestsOf: () => openPr, evaluatedAt: T0 + PR_STATUS_MAX_AGE_MS }], "in-progress"],
    ["one read longer ago, on a ticket nobody reads", [[waiting], { pullRequestsOf: () => openPr, evaluatedAt: T0 + PR_STATUS_MAX_AGE_MS + 1 }], "Waits for CAI-50"],
    ["the same on a started ticket", [[member("CAI-1", "doing", [blockedBy("CAI-50")])], { pullRequestsOf: () => openPr, evaluatedAt: T0 + PR_STATUS_MAX_AGE_MS + 1 }], "in-progress"],
    ["an open pull request with an ask", [[waiting], { pullRequestsOf: () => openPr, asks: ["CAI-1"] }], "in-progress"],
    ["a started ticket whose task names an event", [[member("CAI-3", "doing")], { plan: event }], "idle"],
    ["an unstarted one", [[member("CAI-3", "todo")], { plan: event }], "Waits for: a vendor reply"],
    ["no open ticket", [[]], "done"],
  ];
  for (const [name, input, expected] of cases) assert.equal(reasonOf(...input), expected, name);
});

void test("a lane at work moves its ticket past an ask, and a lane's question neither moves nor holds it", () => {
  const boss = { agentId: "boss", name: "boss", node: "laptop" };
  const cases: readonly [string, Parameters<typeof statusOf>, ReturnType<typeof statusOf>][] = [
    ["an ask and a blocker on one ticket", [[waiting], { asks: ["CAI-1"] }], { word: "blocked", reason: "Waiting on you, and on CAI-50", needYou: 1 }],
    ["an ask with a working lane", [[waiting], { asks: ["CAI-1"], claims: [claim("CAI-1", "working")] }], { word: "in-progress", blocked: 1, needYou: 1 }],
    ["waiting on its run", [[waiting], { claims: [claim("CAI-1", "waiting-on-run")] }], { word: "in-progress", blocked: 1, needYou: 0 }],
    ["an unknown row", [[waiting], { claims: [claim("CAI-1", "unknown")] }], { word: "in-progress", blocked: 1, needYou: 0 }],
    ["an idle lane", [[waiting], { claims: [claim("CAI-1", "idle")] }], { word: "blocked", reason: "Waits for CAI-50" }],
    ["a question to an orchestrator", [[waiting], { claims: [{ ...claim("CAI-1", "needs-you"), orchestrator: boss }] }], { word: "blocked", reason: "Waits for CAI-50", needYou: 1 }],
    ["a question with no orchestrator", [[waiting], { claims: [claim("CAI-1", "needs-you")] }], { word: "blocked", reason: "Waits for CAI-50", needYou: 1 }],
    ["a question on a free ticket", [[member("CAI-1", "todo")], { claims: [claim("CAI-1", "needs-you")] }], { word: "idle", reason: "Ready tickets waiting for a lane", needYou: 1 }],
    ["an ask on a closed ticket", [[waiting], { asks: ["CAI-90"] }], { word: "blocked", reason: "Waits for CAI-50", needYou: 1 }],
  ];
  for (const [name, input, expected] of cases) assert.deepEqual(statusOf(...input), expected, name);
});

const mergedPr = (pr: string) => [{ prRef: ref(pr, "github"), row: row<"pr-status">({ role: "pr-status" },
  { repositoryRef: ref("cairn", "github"), state: "merged", draft: false, checks: "none", headOid: "a".repeat(40), mergedAt: iso(0) }) }];
const mergedFor = (...tickets: string[]) => ({ externalId }: ExternalRef) => tickets.includes(externalId) ? mergedPr(`pr-${externalId}`) : [];
const firstMerged = { pullRequestsOf: mergedFor("CAI-1") };

void test("completed waiting tickets make a delivered project ready to deploy", () => {
  const nextStage = { ...member("TEST-1", "done"), workflowStateName: "Queued for rollout" };
  const workflow = [row({ role: "workflow", repository: KEEL_SOURCE.repository }, { version: 1,
    postMerge: { onMerge: nextStage.workflowStateName, onDeploy: "Shipped" } })];
  const pr = "example/project#1";
  const delivery = evidence([nextStage], [[nextStage.identifier, [pr]]], [[pr, {
    repositoryRef: ref("example/project", "github"), state: "merged", deliveredRevision: "r1",
  }]]);
  const change = (reads: ItemEvidence) => ({ ...reads, workflow, links: [...reads.links, ...delivery.links], merges: [...reads.merges, ...delivery.merges] });
  assert.deepEqual(statusOf([nextStage], { change }), { word: "ready-to-deploy" });
  const open = member("TEST-2", "doing");
  assert.deepEqual(statusOf([nextStage, open], { change, claims: [claim(open.identifier, "working")] }), { word: "in-progress", blocked: 0, needYou: 0 });
});

void test("waiting for rollout needs a merge and an idle ticket before the project is ready to deploy", () => {
  const ticket = { ...member("TEST-1", "done"), workflowStateName: "Queued for rollout" };
  const workflow = [row({ role: "workflow", repository: KEEL_SOURCE.repository }, { version: 1,
    postMerge: { onMerge: ticket.workflowStateName, onDeploy: "Shipped" } })];
  const pr = "example/project#1";
  const change = (state: "no-pr" | "closed-unmerged" | "merged") => (reads: ItemEvidence) => {
    const delivery = evidence([ticket], [[ticket.identifier, state === "no-pr" ? [] : [pr]]], state === "no-pr" ? [] : [[pr, {
      repositoryRef: ref("example/project", "github"), ...(state === "merged" ? { state, deliveredRevision: "r1" } : { state }),
    }]]);
    return { ...reads, workflow, links: [...reads.links, ...delivery.links], merges: [...reads.merges, ...delivery.merges] };
  };
  for (const state of ["no-pr", "closed-unmerged"] as const) {
    assert.equal(statusOf([ticket], { change: change(state) }).word, "in-progress", state);
  }
  const unlinked = (reads: ItemEvidence) => ({ ...change("no-pr")(reads), merges: change("merged")(reads).merges });
  assert.equal(statusOf([ticket], { change: unlinked }).word, "in-progress");
  const own = { ...keeled, workflowOverride: { kind: "statuses" as const, postMerge: { onMerge: ticket.workflowStateName, onVerify: "Shipped" } } };
  const withoutFile = (reads: ItemEvidence) => ({ ...change("merged")(reads), workflow: [] });
  assert.equal(statusOf([ticket], { change: withoutFile, tracked: own }).word, "ready-to-deploy");
  assert.equal(reasonOf([ticket], { change: change("merged"), asks: [ticket.identifier] }), "Waiting on you");
  assert.equal(statusOf([ticket], { change: change("merged"), claims: [claim(ticket.identifier, "working")] }).word, "in-progress");

});

void test("an unmerged rollout ticket keeps the project in progress behind a merged blocker", () => {
  const blocker = member("TEST-2", "review");
  const ticket = { ...member("TEST-1", "done", [blockedBy(blocker.identifier)]), workflowStateName: "Queued for rollout" };
  const workflow = [row({ role: "workflow", repository: KEEL_SOURCE.repository }, { version: 1,
    postMerge: { onMerge: ticket.workflowStateName, onDeploy: "Shipped" } })];
  const change = (reads: ItemEvidence) => ({ ...reads, workflow, links: [...reads.links, ...evidence([ticket], [[ticket.identifier, []]]).links] });
  const setup = { change, pullRequestsOf: mergedFor(blocker.identifier) };
  assert.equal(statusOf([ticket, blocker], setup).word, "in-progress");
  assert.deepEqual(statusOf([ticket, blocker], { ...setup, claims: [claim(ticket.identifier, "working")] }), { word: "in-progress", blocked: 1, needYou: 0 });
});

void test("CAI-8032: In Review tickets with merged pull requests and no lane read Ready to deploy, never In progress", () => {
  const held = [member("CAI-1", "review"), member("CAI-2", "review"), member("CAI-3", "review"), member("CAI-4", "todo", [blockedBy("CAI-1")])];
  assert.deepEqual(statusOf(held, { pullRequestsOf: mergedFor("CAI-1", "CAI-2", "CAI-3") }), { word: "ready-to-deploy" });
  assert.deepEqual(statusOf([member("CAI-1", "review"), member("CAI-9", "todo")], firstMerged),
    { word: "idle", reason: "Ready tickets waiting for a lane" }, "a free ticket beside a merged one is buildable, so nothing waits only on a deploy");
  assert.equal(reasonOf([member("CAI-1", "review", [blockedBy("CAI-50")])], firstMerged), "Waits for CAI-50", "a merged ticket can still have a blocker");
});

void test("CAI-8032: an In Review ticket with no lane, open pull request or merged pull request reads Idle with its reason", () => {
  assert.deepEqual(statusOf([member("CAI-1", "review")]), { word: "idle", reason: "In review with no lane or open PR" });
  assert.deepEqual(statusOf([member("CAI-1", "review")], { pullRequestsOf: () => openPr }),
    { word: "in-progress", blocked: 0, needYou: 0 }, "the same ticket with an open pull request is work in motion");
});

void test("CAI-8032: a merged In Review ticket beside independent blocked work reads Blocked, never Ready to deploy", () => {
  assert.deepEqual(statusOf([member("CAI-1", "review"), member("CAI-2", "todo", [blockedBy("CAI-1")])], firstMerged), { word: "ready-to-deploy" });
  assert.deepEqual(statusOf([member("CAI-1", "review"), member("CAI-2", "todo", [blockedBy("CAI-1")]), member("CAI-3", "todo", [blockedBy("CAI-2")])], firstMerged), { word: "ready-to-deploy" });
  assert.deepEqual(statusOf([member("CAI-1", "review"), member("CAI-2", "todo", [blockedBy("CAI-50")])],
    { ...firstMerged, fleet: silent("offline") }), { word: "blocked", reason: "Waits for CAI-50", notConnected: ["studio"] },
  "an unrelated blocker keeps the project Blocked and names the disconnected machine");
  assert.deepEqual(statusOf([member("CAI-1", "review"), member("CAI-2", "todo")], { ...firstMerged, asks: ["CAI-2"] }),
    { word: "blocked", reason: "Waiting on you", needYou: 1 }, "an open ask beside the merged ticket is not a deploy wait");
});

void test("CAI-8032: an In Progress ticket with a merged pull request and no lane reads Idle, never Ready to deploy", () => {
  assert.deepEqual(statusOf([member("CAI-1", "doing")], firstMerged),
    { word: "idle", reason: "Ready tickets waiting for a lane" });
});

void test("CAI-8032: an In Review ticket whose pull request reads failed or were never read stays In progress at no lane", () => {
  const inReview = [member("CAI-1", "review")];
  const moving = { word: "in-progress", blocked: 0, needYou: 0 } as const;
  assert.deepEqual(statusOf(inReview, { pullRequestsOf: () => [], pullRequestReadOf: () => ({ latest: "failed", confirmed: null }) }), moving);
  assert.deepEqual(statusOf(inReview, { pullRequestsOf: () => [], pullRequestReadOf: () => ({ latest: "unread", confirmed: null }) }), moving);
  assert.deepEqual(statusOf(inReview, { pullRequestsOf: () => [],
    pullRequestReadOf: () => ({ latest: "read", confirmed: { readAt: iso(0), pullRequests: [{ prRef: ref("pr-1", "github"), row: { outcome: "unread" } }] } }) }), moving);
  const mergedRow = failed(row<"pr-status">({ role: "pr-status" },
    { repositoryRef: ref("cairn", "github"), state: "merged", draft: false, checks: "none", headOid: "a".repeat(40), mergedAt: iso(0) }), "github: 502");
  assert.deepEqual(statusOf(inReview, { pullRequestsOf: () => [], pullRequestReadOf: () => ({ latest: "read", confirmed: { readAt: iso(0), pullRequests: [{ prRef: ref("pr-1", "github"), row: mergedRow }] } }) }), moving);
  assert.deepEqual(statusOf(inReview, { pullRequestsOf: () => mergedPr("pr-CAI-1"),
    pullRequestReadOf: () => ({ latest: "read", confirmed: { readAt: iso(0), pullRequests: mergedPr("pr-CAI-1") } }) }), { word: "ready-to-deploy" },
  "the same ticket with its pull requests read reads Ready to deploy");
});

void test("CAI-8032: a ticket waiting on its description reads Blocked, unless it has started", () => {
  const described = { ...member("CAI-1", "todo"), descriptionWait: "a vendor reply" };
  assert.deepEqual(statusOf([described]), { word: "blocked", reason: "Waits for: a vendor reply" });
  assert.deepEqual(statusOf([{ ...described, category: "started" as const, workflowStateId: "doing", workflowStateName: "doing" }]),
    { word: "idle", reason: "Ready tickets waiting for a lane" });
  assert.deepEqual(statusOf([described], { plan: planFor("CAI-1", "a plan event") }), { word: "blocked", reason: "Waits for: a plan event" });
  assert.equal(reasonOf([member("CAI-1", "todo")], { plan: planOf(["1.1", "PER-1", [], EVENT], ["1.2", "CAI-1", ["1.1"]]),
    outsideTickets: () => answeredAt(0, "unstarted") }), "Waits for: a vendor reply", "a named outside task explains its dependent's wait");
});

void test("CAI-8032: a project that has not begun reads In progress with an unknown lane or a confirmed open pull request", () => {
  const notBegun = { change: (rows: ItemEvidence): ItemEvidence => ({ ...rows, ...evidence([waiting]) }), asks: ["CAI-1"] };
  assert.deepEqual(statusOf([], { ...notBegun, claims: [claim("CAI-1", "unknown")] }), { word: "in-progress", blocked: 1, needYou: 1 });
  assert.deepEqual(statusOf([], { ...notBegun, pullRequestsOf: () => openPr }), { word: "in-progress", blocked: 1, needYou: 1 });
});

void test("CAI-8032 R3: a 30-ticket chain blocked in both Linear and the plan resolves to Ready to deploy without blowing up", () => {
  const tickets = Array.from({ length: 30 }, (_unused, index) => `T-${index}`);
  const chain = tickets.map((id, index) => index === 0 ? member(id, "review") : member(id, "todo", [blockedBy(tickets[index - 1]!)]));
  const plan = planOf(...tickets.map((ticket, index): PlanRow => [`1.${index + 1}`, ticket, index === 0 ? [] : [`1.${index}`]]));
  const started = Date.now();
  assert.deepEqual(statusOf(chain, { pullRequestsOf: mergedFor("T-0"), plan }), { word: "ready-to-deploy" });
  assert.ok(Date.now() - started < 2_000, "the duplicate-edge chain resolves promptly, not in exponential time");
});

void test("CAI-8032 R3: a ticket behind a merged ticket that also waits on an outside event reads Blocked naming the event", () => {
  const waiting = { ...member("CAI-2", "todo", [blockedBy("CAI-1")]), descriptionWait: "vendor reply" };
  assert.deepEqual(statusOf([member("CAI-1", "review"), waiting], firstMerged),
    { word: "blocked", reason: "Waits for: vendor reply" });
});

void test("CAI-8032 R3: a ready or waiting plan task for a ticket outside the project stops Ready to deploy", () => {
  const owner = [projectHolding("owner", [member("PER-1", "todo")])];
  const ready = planOf(["1.1", "CAI-1"], ["1.2", "PER-1"]);
  assert.deepEqual(statusOf([member("CAI-1", "review")], { ...firstMerged, plan: ready, others: owner }),
    { word: "idle", reason: "Ready tickets waiting for a lane" });
  const waiting = planOf(["1.1", "CAI-1"], ["1.2", "PER-1", ["1.1"]]);
  assert.deepEqual(statusOf([member("CAI-1", "review")], { ...firstMerged, plan: waiting, others: owner }),
    { word: "blocked", reason: "Waits for PER-1" });
});

void test("CAI-8032 R3: a merged ticket masking a blocker cycle reads Blocked naming the cycle ticket", () => {
  const cyclic = [member("CAI-1", "review"), member("CAI-2", "todo", [blockedBy("CAI-1"), blockedBy("CAI-3")]), member("CAI-3", "todo", [blockedBy("CAI-2")])];
  assert.deepEqual(statusOf(cyclic, firstMerged), { word: "blocked", reason: "Waits for CAI-2" });
});

void test("CAI-8032 R4: a later blocker with an outside event keeps the project Blocked", () => {
  const members = [member("CAI-1", "review"), member("CAI-2", "todo", [blockedBy("CAI-1")]),
    { ...member("CAI-3", "todo", [blockedBy("CAI-1")]), descriptionWait: "vendor reply" }];
  assert.equal(reasonOf(members, { pullRequestsOf: () => mergedPr("pr-CAI-1") }), "Waits for: vendor reply");
});

void test("CAI-8032 R4: a ready outside plan task still waits on its Linear holds", () => {
  const answer = answeredAt(0, "unstarted").get("PER-1")!.answer!;
  const outsideTickets = (holds: Partial<NonNullable<typeof answer.ticket>>): OutsideEntries =>
    new Map([["PER-1", { failure: null, answer: { ...answer, ticket: { ...answer.ticket!, ...holds } } }]]);
  const cases = [
    [{ blockedBy: [{ issueId: "OPS-2", identifier: "OPS-2", category: "unstarted" as const }] }, "Waits for OPS-2"],
    [{ descriptionWait: "a vendor reply" }, "Waits for: a vendor reply"],
  ] as const;
  assert.deepEqual(cases.map(([holds]) => reasonOf([member("CAI-1", "review")], { plan: planOf(["1.1", "PER-1"]),
    pullRequestsOf: () => mergedPr("pr-CAI-1"), outsideTickets: () => outsideTickets(holds) })), cases.map(([, reason]) => reason));
  const older = projectHolding("first-owner", [member("PER-1", "todo")]);
  const newer = evidence([{ ...member("PER-1", "todo"), descriptionWait: "new delivery" }]);
  assert.equal(reasonOf([member("CAI-1", "review")], { ...firstMerged, plan: planOf(["1.1", "PER-1"]), others: [older,
    { item: item("new-owner"), evidence: { ...newer, membership: [aged(newer.membership[0]!, 1, { at: 1 })] } }] }), "Waits for: new delivery");
});

void test("CAI-8032 R4: an explained edge cannot name the blocker in an unexplained cycle", () => {
  const cyclic = [{ ...member("CAI-1", "todo"), descriptionWait: "vendor reply" },
    member("CAI-2", "todo", [blockedBy("CAI-1"), blockedBy("CAI-3")]), member("CAI-3", "todo", [blockedBy("CAI-2")])];
  assert.equal(reasonOf(cyclic), "Waits for CAI-2");
});

void test("CAI-8032 R4: a failed merge read on a completed ticket keeps the project In progress", () => {
  const { evidence: rows } = doneTicket(-10, [0, { at: 0 }], [null, { at: 0, failure: "github: 502" }]);
  assert.deepEqual(statusOf([], { change: () => rows }), { word: "in-progress", blocked: 0, needYou: 0 });
});

void test("CAI-8032 R4: a Linear blocker supplies its current name when the plan uses an alias", () => {
  const alias = { ...blockedBy("uuid-1"), identifier: "NEW-1" };
  const answer = answeredAt(0, "started").get("PER-1")!.answer!;
  const outsideTickets = (): OutsideEntries => new Map([["OLD-1", { failure: null, answer: { ...answer, ticket: { ...answer.ticket!, key: "NEW-1" } } }]]);
  const setup = { plan: planOf(["1.1", "OLD-1"], ["1.2", "CAI-2", ["1.1"]]), outsideTickets };
  for (const blockers of [[alias], []]) assert.equal(reasonOf([member("CAI-2", "todo", blockers)], setup), "Waits for NEW-1");
});

void test("the Blocked reason names you first, then the ticket at the end of the chain, then the event", () => {
  const event = planFor("CAI-3", "a vendor reply");
  const asked = member("CAI-4", "todo");
  const cases: readonly [string, Parameters<typeof statusOf>, string][] = [
    ["you and a ticket, over an event", [[waiting, member("CAI-3", "todo"), asked], { asks: ["CAI-4"], plan: event }], "Waiting on you, and on CAI-50"],
    ["you and an event", [[member("CAI-3", "todo"), asked], { asks: ["CAI-4"], plan: event }], "Waiting on you and an outside event"],
    ["a chain that ends at an ask", [[member("CAI-2", "todo", [blockedBy("CAI-4")]), asked], { asks: ["CAI-4"] }], "Waiting on you"],
    ["a chain that ends at an event", [[member("CAI-2", "todo", [blockedBy("CAI-3")]), member("CAI-3", "todo")], { plan: event }], "Waits for: a vendor reply"],
    ["a chain that ends outside the project", [[member("CAI-2", "todo", [blockedBy("CAI-3")]), member("CAI-3", "todo", [blockedBy("CAI-50")])]], "Waits for CAI-50"],
    ["a tie, by ticket number", [[member("CAI-1", "todo", [blockedBy("CAI-1000")]), member("CAI-2", "todo", [blockedBy("CAI-999")])]], "Waits for CAI-999"],
    ["a circle", [[member("CAI-6", "todo", [blockedBy("CAI-5")]), member("CAI-5", "todo", [blockedBy("CAI-6")])]], "Waits for CAI-5"],
    ["a circle beside an ask", [[member("CAI-6", "todo", [blockedBy("CAI-5")]), member("CAI-5", "todo", [blockedBy("CAI-6")]), asked], { asks: ["CAI-4"] }], "Waiting on you, and on CAI-5"],
  ];
  for (const [name, input, expected] of cases) assert.equal(reasonOf(...input), expected, name);
});

type PlanRow = readonly [task: string, ticket: string | null, dependsOn?: readonly string[], more?: Partial<StoredSnapshot<"keel">["tasks"][number]>];
const planOf = (...rows: readonly PlanRow[]) => [row(keelScope, { ...KEEL_SNAPSHOT, tasks: rows.map(([task, ticket, dependsOn = [], more]) =>
  ({ ...KEEL_SNAPSHOT.tasks[0]!, task, title: `Task ${task}`, ticket, checked: false, dependsOn: [...dependsOn], ...more })) })];
const EVENT = { waitsFor: "a vendor reply" };
/** The plan was read ten minutes before the tickets, and the stale limit is five. */
const oldPlan = (plan: ReturnType<typeof planOf>): StatusSetup => ({
  policyFor: () => ({ ...policy, staleAfterMs: 5 * 60_000 }), plan: plan.map((read) => ({ ...read, confirmed: { ...read.confirmed!, readAt: iso(-10) } })),
});

void test("drift flags match the count after a failed or old plan read", () => {
  const members = [member("IDEA-1", "todo"), member("IDEA-2", "todo")];
  const plan = planOf(["1.1", "IDEA-1"]);
  const failed = [{ ...plan[0]!, latest: { ...plan[0]!.latest, outcome: "failed" as const, failure: "offline" } }];
  const old = oldPlan(plan);
  for (const [keel, policyFor] of [[failed, () => policy], [old.plan!, old.policyFor!]] as const) {
    const input = { ...crossInput([{ item: keeled, evidence: { ...evidence(members), keel } }]), policyFor };
    const full = detail(buildTrackedWorkPage(input));
    const summary = pickedSummary(input);
    assert.deepEqual(full.keelNotes.notInKeel.map(({ externalId }) => externalId), ["IDEA-2"]);
    assert.equal(summary.keelNotes.notInKeel, 1);
    for (const view of [full, summary]) assert.deepEqual(view.members?.filter(({ keelDrift }) => keelDrift).map(({ identifier }) => identifier), ["IDEA-2"]);
  }
});

void test("a ticket that waits only for an earlier task of the plan is held, unless it is started, the plan is old or something can move", () => {
  const [first, second, free] = [member("CAI-1", "todo"), member("CAI-2", "todo"), member("CAI-3", "todo")];
  const rows: readonly PlanRow[] = [["1.1", "CAI-1", [], EVENT], ["1.2", "CAI-2", ["1.1"]]];
  const cases: readonly [string, Parameters<typeof statusOf>, string][] = [
    ["only the plan says so", [[first, second], { plan: planOf(...rows) }], "Waits for: a vendor reply"],
    ["a ready ticket beside them", [[first, second, free], { plan: planOf(...rows) }], "idle"],
    ["an old read of the plan", [[first, second], oldPlan(planOf(...rows))], "idle"],
    ["the first held by a link", [[waiting, second], { plan: planOf(...rows) }], "Waits for CAI-50"],
    ["the same with an old read of the plan", [[waiting, second], oldPlan(planOf(...rows))], "idle"],
    ["a started ticket behind an open task", [[first, member("CAI-2", "doing")], { plan: planOf(...rows) }], "idle"],
    ["a ready task without a ticket", [[first, second], { plan: planOf(...rows, ["1.3", null]) }], "idle"],
    ["one that waits too", [[first, second], { plan: planOf(...rows, ["1.3", null, ["1.2"]]) }], "Waits for: a vendor reply"],
    ["links alone, with an old plan", [[waiting], oldPlan(planOf(["1.1", "CAI-1"]))], "Waits for CAI-50"],
    ["a ready task without a ticket in an old plan", [[waiting], oldPlan(planOf(["1.1", "CAI-1"], ["1.2", null]))], "idle"],
  ];
  for (const [name, input, expected] of cases) assert.equal(reasonOf(...input), expected, name);
});

void test("a chain of links and plan tasks is followed to its end, and an earlier task in an unknown state holds nothing", () => {
  const second = member("CAI-2", "todo");
  const behind = (ticket: string | null, others: StatusSetup["others"] = []): Parameters<typeof statusOf> => [[second], { plan: planOf(["1.1", ticket, [], EVENT], ["1.2", "CAI-2", ["1.1"]]), others }];
  const readAt = (minutes: number, state: string) => { const held = projectHolding("second", [member("CAI-70", state)], "later"); const at = { readAt: iso(minutes) };
    return { ...held, evidence: { ...held.evidence, membership: held.evidence.membership.map((read) => ({ ...read, latest: { ...read.latest, ...at }, confirmed: { ...read.confirmed!, ...at } })) } }; };
  const circle = (team: string, title: string): Parameters<typeof statusOf> => [[member(`${team}-1`, "todo", [blockedBy(`${team}-2`)]), member(`${team}-2`, "todo")],
    { plan: planOf(["1.1", `${team}-1`], ["1.2", null, ["1.1"], { title }], ["1.3", `${team}-2`, ["1.2"]]) }];
  const cases: readonly [string, Parameters<typeof statusOf>, string][] = [
    ["a plan task, then a link", [[waiting, second], { plan: planOf(["1.1", "CAI-1"], ["1.2", "CAI-2", ["1.1"]]) }], "Waits for CAI-50"],
    ["a task without a ticket that waits for an event", behind(null), "Waits for: a vendor reply"],
    ["through a finished task", [[member("CAI-1", "todo"), member("CAI-90", "done"), second], { plan: planOf(["1.1", "CAI-1", [], EVENT], ["1.2", "CAI-90", ["1.1"]], ["1.3", "CAI-2", ["1.2"]]) }], "Waits for: a vendor reply"],
    ["a ticket another project holds", behind("CAI-70", [projectHolding("owner", [member("CAI-70", "todo")], "later")]), "Waits for: a vendor reply"],
    ["one that a newer read elsewhere shows closed", behind("CAI-70", [projectHolding("owner", [member("CAI-70", "todo")], "later"), readAt(1, "done")]), "idle"],
    ["one that another project's old read shows open", [[second], { ...behind("CAI-70", [readAt(-10, "todo")])[1], policyFor: () => ({ ...policy, staleAfterMs: 5 * 60_000 }) }], "idle"],
    ["a ticket nobody has read", behind("CAI-70"), "idle"],
    ["a circle of links and tasks", circle("CAI", "Ship it"), "Waits for CAI-1"],
    ["one whose first is a task without a ticket", circle("WEB", "Ship it"), "Waits for task 1.2 (Ship it)"],
    ["the same with a long title", circle("WEB", "x".repeat(1000)), `Waits for task 1.2 (${"x".repeat(200)})`],
  ];
  for (const [name, input, expected] of cases) assert.equal(reasonOf(...input), expected, name);
});

void test("the number of blocked tickets counts each open ticket once, for an open link or a confirmed earlier task, and the rows name the same tickets", () => {
  const members = [waiting, member("CAI-2", "todo", [blockedBy("CAI-50")]), member("CAI-3", "todo"), member("CAI-4", "doing"), member("CAI-5", "todo")];
  const plan = planOf(["1.1", "CAI-1"], ["1.2", "CAI-2", ["1.1"]], ["1.3", null, ["1.1"]], ["1.4", "CAI-3", ["1.1", "1.3"]], ["1.5", "CAI-4", ["1.1"]], ["1.6", "CAI-6"], ["1.7", "CAI-5", ["1.6"]]);
  const held = (keel: typeof plan, setup: StatusSetup = {}) => {
    const status = statusOf(members, { ...setup, plan: keel });
    const rows = detail(buildTrackedWorkPage({ ...crossInput([{ item: keeled, evidence: { ...evidence(members), keel } }]), ...setup, items: [{ item: keeled, evidence: { ...evidence(members), keel } }] })).members!;
    return [status.word === "in-progress" ? status.blocked : status.word, rows.filter(({ blockedBy: links, earlierTasks }) => links.length > 0 || earlierTasks !== undefined).map(({ identifier, earlierTasks }) => [identifier, earlierTasks])];
  };
  const { plan: old, ...stale } = oldPlan(plan);
  // A lane at work on CAI-4 keeps the project In progress, so its blocked count still reads on the status.
  const working: StatusSetup = { claims: [claim("CAI-4", "working")] };
  assert.deepEqual(held(plan, working), [3, [["CAI-1", undefined], ["CAI-2", [{ task: "1.1", ticket: "CAI-1" }]], ["CAI-3", [{ task: "1.1", ticket: "CAI-1" }, { task: "1.3" }]]]]);
  assert.deepEqual(held(old as typeof plan, { ...stale, ...working }), [2, [["CAI-1", undefined], ["CAI-2", undefined]]], "an old plan counts nothing");
});

void test("a switched-off machine is named in a Blocked status, and a machine that may hide a lane prevents it", () => {
  const blocked = { word: "blocked", reason: "Waits for CAI-50" } as const;
  const moving = { word: "in-progress", blocked: 1, needYou: 0 } as const;
  const cases: readonly [string, StatusSetup, ReturnType<typeof statusOf>][] = [
    ["offline", { fleet: silent("offline") }, { ...blocked, notConnected: ["studio"] }],
    ["never seen since the start", { fleet: silent("never-connected") }, { ...blocked, notConnected: ["studio"] }],
    ["offline just after a start", { fleet: silent("offline"), hostStarting: true }, moving],
    ["every machine connected just after a start", { hostStarting: true }, blocked],
    ["connected with no list", { fleet: silent("roster-not-sent") }, moving],
    ["connected with an old list", { fleet: silent("roster-stale") }, moving],
    ["no lane data", { fleet: undefined }, moving],
  ];
  for (const [name, setup, expected] of cases) assert.deepEqual(statusOf([waiting], setup), expected, name);
});

void test("Blocked needs a fresh read of the tickets and of the plan, and no open pull request on a finished ticket", () => {
  const limit = (staleAfterMs: number) => ({ policyFor: () => ({ ...policy, staleAfterMs }), evaluatedAt: T0 + 60_000 });
  const lost = (role: "membership" | "keel") => ({ lostAttempts: new Map([[requestKey({ role, subject: keeled.projectRef, scope: role === "keel" ? keelScope : { role } }), {}]]) });
  const failedRows = (rows: ItemEvidence): ItemEvidence => ({ ...rows, membership: rows.membership.map((read) => ({ ...read, latest: { ...read.latest, outcome: "failed", failure: "linear: 502" } })) });
  const pullRequest = (state: "open" | "closed-unmerged") => (rows: ItemEvidence): ItemEvidence =>
    ({ ...rows, merges: rows.merges.map(({ subject, rows: [read] }) => ({ subject, rows: [row(read!.scope, { repositoryRef: ref("cairn", "github"), state })] })) });
  const archivedPr = (rows: ItemEvidence): ItemEvidence =>
    ({ ...rows, merges: rows.merges.map(({ subject, rows: [read] }) => ({ subject, rows: [row(read!.scope, { repositoryRef: ref("cairn", "github"), state: "open", archived: true })] })) });
  const linksFailed = (rows: ItemEvidence): ItemEvidence => ({ ...rows, merges: [], links: rows.links.map(({ subject, rows: [read] }) => ({ subject, rows: [failed(read!, "linear: 502")] })) });
  const prFailed = (rows: ItemEvidence): ItemEvidence => ({ ...rows, merges: rows.merges.map(({ subject, rows: [read] }) => ({ subject, rows: [failed(read!, "github: 502")] })) });
  /** One minute after the links' read and eleven after the finish; `sequence` 2 means a later read than the one that found the link. */
  const unreadPr = (sequence: number, membership: number): StatusSetup => ({
    evaluatedAt: T0 + 60_000, policyFor: () => ({ ...policy, derive: { ...policy.derive, refreshIntervalMs: { project: membership, membership } } }),
    change: (rows) => ({ ...rows, merges: [], links: rows.links.map(({ subject, rows: [read] }) => ({ subject, rows: [{ ...read!, confirmed: { ...read!.confirmed!, sequence } }] })) }),
  });
  const event: StatusSetup = { plan: planFor("CAI-3", "a vendor reply") };
  const cases: readonly [string, Parameters<typeof statusOf>, string][] = [
    ["at the stale limit", [[waiting], limit(60_000)], "Waits for CAI-50"],
    ["past it", [[waiting], limit(59_999)], "in-progress"],
    ["the latest read failed", [[waiting], { change: failedRows }], "in-progress"],
    ["the latest read was dropped", [[waiting], lost("membership")], "in-progress"],
    ["the plan's latest read was dropped", [[member("CAI-3", "todo")], { ...event, ...lost("keel") }], "idle"],
    ["a finished ticket's pull request is open", [[waiting], { change: pullRequest("open") }], "in-progress"],
    ["it is closed", [[waiting], { change: pullRequest("closed-unmerged") }], "Waits for CAI-50"],
    ["it is open in an archived repository", [[waiting], { change: archivedPr }], "Waits for CAI-50"],
    ["a finished ticket's links were never read", [[waiting], { change: (rows) => ({ ...rows, links: [] }) }], "in-progress"],
    ["their first read failed", [[waiting], { change: linksFailed }], "in-progress"],
    ["a linked pull request was never read, one interval after its link", [[waiting], unreadPr(1, 60_000)], "in-progress"],
    ["longer ago", [[waiting], unreadPr(1, 59_999)], "Waits for CAI-50"],
    ["its links were read again, one interval after the finish", [[waiting], unreadPr(2, 11 * 60_000)], "in-progress"],
    ["longer after it", [[waiting], unreadPr(2, 11 * 60_000 - 1)], "Waits for CAI-50"],
    ["its first read failed", [[waiting], { change: prFailed }], "in-progress"],
  ];
  for (const [name, input, expected] of cases) assert.equal(reasonOf(...input), expected, name);
});

void test("a project that has not begun stays Not started with its need-you count, until a lane works in it", () => {
  const notBegun = { change: (rows: ItemEvidence): ItemEvidence => ({ ...rows, ...evidence([waiting]) }), asks: ["CAI-1"] };
  assert.deepEqual(statusOf([], notBegun), { word: "not-started", needYou: 1 });
  assert.deepEqual(statusOf([], { ...notBegun, claims: [claim("CAI-1", "idle")] }), { word: "not-started", needYou: 1 });
  assert.deepEqual(statusOf([], { ...notBegun, claims: [claim("CAI-1", "working")] }), { word: "in-progress", blocked: 1, needYou: 1 });
});

void test("a blocker outside the project counts as closed once a newer read says so, from another tracked project or the host's own", () => {
  const holder = (state: string, minutes: number, name = "owner") => {
    const owner = projectHolding(name, [member("CAI-50", state)], "later");
    const [read] = owner.evidence.membership;
    return { ...owner, evidence: { ...owner.evidence, membership: [{ ...read!, confirmed: { ...read!.confirmed!, readAt: iso(minutes) } }] } };
  };
  const elsewhere = (state: string, minutes: number): StatusSetup => ({ others: [holder(state, minutes)] });
  const answered = (category: WorkflowCategory, minutes: number): StatusSetup => ({ outsideTickets: () => new Map([["CAI-50", { failure: null,
    answer: { readAt: iso(minutes), ticket: { issueId: "CAI-50", key: "CAI-50", url: "https://localhost/issue/CAI-50", statusName: category, category } } }]]) });
  const cases: readonly [string, StatusSetup, string][] = [
    ["a newer read shows it closed", elsewhere("done", 1), "idle"],
    ["an older read does", elsewhere("done", -1), "Waits for CAI-50"],
    ["a newer read shows it open", elsewhere("todo", 1), "Waits for CAI-50"],
    ["two projects hold it, the older read first", { others: [holder("todo", 1), holder("done", 2, "second")] }, "idle"],
    ["the same with the older read closed", { others: [holder("done", 1), holder("todo", 2, "second")] }, "Waits for CAI-50"],
    ["the host's newer read shows it canceled", answered("canceled", 1), "idle"],
    ["the host's older read does", answered("canceled", -1), "Waits for CAI-50"],
    ["the host's newer read shows it open", answered("started", 1), "Waits for CAI-50"],
  ];
  for (const [name, setup, expected] of cases) assert.equal(reasonOf([waiting], setup), expected, name);
});

type Waits = NonNullable<Parameters<typeof buildTrackedWorkPage>[0]["readyWaits"]> extends ReadonlyMap<string, infer Answer> ? Answer : never;
const answer = (waits: readonly string[], cannotTell: readonly string[] = [], judged: Waits["judged"] = "yes"): Waits => ({
  waits: waits.map((id) => ({ issueRef: ref(id), planKey: id, since: iso(0) })),
  cannotTell: cannotTell.map((id) => ({ issueRef: ref(id), planKey: id, reason: "lanes-not-read" })), switchedOff: [], judged,
});
type NextSetup = Readonly<{ outsideTickets?: () => OutsideEntries; items?: Parameters<typeof page>[0]; ready?: Waits; next?: readonly string[]; plan?: ReturnType<typeof planOf>; tracked?: TrackedItem; policyFor?: () => ConnectionPolicy; claims?: readonly AssignmentClaim[] }>;
const nextOf = (members: readonly Member[], { ready, next, plan = planOf(["1.1", "CAI-1"]), tracked = keeled, ...input }: NextSetup = {}) => {
  const keel = next === undefined ? plan : plan.map((read) => {
    const snapshot = { ...read.confirmed!.snapshot!, next: [...next] };
    return { ...read, confirmed: { ...read.confirmed!, snapshot } as typeof read.confirmed, lastGood: { ...read.lastGood!, snapshot } };
  });
  const full: Parameters<typeof buildTrackedWorkPage>[0] = { request: ALL, evaluatedAt: T0, items: [{ item: tracked, evidence: { ...evidence(members), keel } }], policyFor: () => policy,
    neglectWindowMs: new Map(), claims: [], ...(ready === undefined ? {} : { readyWaits: new Map([[tracked.itemId, ready]]) }), ...input };
  const [built, summary] = [buildTrackedWorkPage(full), buildTrackedWorkSummary(full)];
  assert.equal(encodeTrackedWorkPage(built).ok, true);
  const { nextStep, noNextStep } = detail(built);
  if (summary.selection.kind !== "project") return assert.fail("no summary");
  assert.deepEqual([summary.selection.detail.nextStep, summary.selection.detail.noNextStep], [nextStep, noNextStep]);
  return noNextStep ?? (nextStep === null ? null : `${nextStep.identifier} ${nextStep.why}`);
};
const step = (id: string, priorityRank: number): Member => ({ ...member(id, "todo"), priorityRank });

void test("unplanned backlog tickets do not become the next step of a planned project", () => {
  const backlog = member("IDEA-1", "backlog");
  assert.equal(nextOf([backlog], { plan: planOf(), ready: answer(["IDEA-1"]) }), null);
  assert.equal(nextOf([backlog], { plan: [], tracked: item("a"), ready: answer(["IDEA-1"]) }), "IDEA-1 undefined");
});

void test("a planned backlog ticket remains the next step", () => {
  const backlog = member("IDEA-1", "backlog");
  assert.equal(nextOf([backlog], { plan: planOf(["1.1", "IDEA-1"]), ready: answer(["IDEA-1"]) }), "IDEA-1 0");
});

void test("a ticket that waits for an earlier task is never next, and ready tickets go by the plan's order rule", () => {
  const members = [step("CAI-1", 4), step("CAI-2", 1), step("CAI-3", 3)];
  const plan = planOf(["1.1", "CAI-3"], ["1.2", "CAI-1"], ["1.3", "CAI-2", ["1.2"]]);
  assert.equal(nextOf(members, { plan }), "CAI-1 1", "without a lane answer the page's ready tasks are the candidates");
  assert.equal(nextOf(members, { plan, ready: answer(["CAI-3", "CAI-1"]) }), "CAI-1 1");
  assert.equal(nextOf([step("CAI-1", 4), step("CAI-2", 1)], { ready: answer(["CAI-2", "CAI-1"]) }), "CAI-1 0", "a ticket without a row comes after the plan's, whatever its priority");
  assert.equal(nextOf(members, { plan, ready: answer(["CAI-3"]) }), "CAI-3 0", "a ticket somebody is on is not in the waits");
  assert.equal(nextOf(members, { plan, next: ["1.1"] }), "CAI-3 listed");
  assert.equal(nextOf(members, { plan, next: ["1.3"] }), "CAI-1 1", "listing a ticket that waits does not make it ready");
  const outside: OutsideEntries = answeredAt(0, "unstarted");
  const across = planOf(["1.1", "PER-1"], ["1.2", "CAI-1"]);
  assert.equal(nextOf(members, { plan: across, outsideTickets: () => outside }), "PER-1 0", "a ready ticket that no tracked project holds");
});

void test("a ticket that could not be checked hides no certain next step, and with none it is named", () => {
  const members = [step("CAI-1", 1), step("CAI-2", 2), step("CAI-3", 3)];
  const plan = planOf(["1.1", "CAI-1"], ["1.2", "CAI-2"], ["1.3", "CAI-3"]);
  const notRead = { state: "not-read" } as const;
  assert.deepEqual(nextOf(members, { plan: [], ready: answer(["CAI-1"]) }), notRead, "a plan never read");
  assert.deepEqual(nextOf(members, { ...oldPlan(plan), plan: oldPlan(plan).plan! }), notRead, "an old read of the plan");
  assert.equal(nextOf(members, { plan, ready: answer(["CAI-2"], [], "lanes-not-read") }), "CAI-2 0", "a doubt elsewhere hides no listed wait");
  assert.deepEqual(nextOf(members, { plan, ready: answer([], [], "lanes-not-read") }), notRead);
  assert.partialDeepStrictEqual(nextOf(members, { plan, ready: answer([], ["CAI-1"], "lanes-not-read") }), { state: "not-read", ticket: "CAI-1" }, "a doubt elsewhere still names the first that could not be judged");
  assert.equal(nextOf(members, { plan, ready: answer(["CAI-2"], ["CAI-1"]) }), "CAI-2 0", "one it cannot judge is ahead");
  assert.partialDeepStrictEqual(nextOf(members, { plan, ready: answer([], ["CAI-3"]) }), { state: "not-read", ticket: "CAI-3" }, "none is certain");
  assert.equal(nextOf(members, { plan, ready: answer(["CAI-2"], ["CAI-3"]) }), "CAI-2 0", "one behind changes nothing");
  assert.equal(nextOf(members, { plan: planOf(["1.1", "PER-9"], ["1.2", "CAI-1"]) }), "CAI-1 0", "without lanes, an unread ticket ahead");
  assert.equal(nextOf(members, { plan: planOf(["1.1", "CAI-1"], ["1.2", "PER-9"]) }), "CAI-1 0", "without lanes, an unread ticket behind");
});

void test("the next step names the event after a prerequisite releases its dependents", () => {
  const waiting = { ...member("TEST-1", "done"), workflowStateName: "Queued for rollout" };
  const members = [waiting, member("TEST-2", "todo")];
  const plan = planOf(["1.1", "TEST-1"], ["1.2", "TEST-2", ["1.1"], { waitsFor: "a vendor reply" }]);
  const workflow = [row({ role: "workflow", repository: KEEL_SOURCE.repository }, { version: 1, postMerge: { onMerge: waiting.workflowStateName, onDeploy: "Shipped" } })];
  const items = [{ item: keeled, evidence: { ...evidence(members), keel: plan, workflow } }];
  assert.deepEqual(nextOf(members, { plan, items, ready: answer([]) }), { state: "nothing-ready", task: "1.2", after: [], event: "a vendor reply" });
});

void test("with nothing ready the next step names what the first open task waits for", () => {
  const members = [member("CAI-1", "doing"), member("CAI-2", "todo"), member("CAI-3", "todo")];
  const chain = planOf(["6.50", "CAI-1"], ["6.51", "CAI-2", ["6.50"]]);
  assert.deepEqual(nextOf(members, { plan: chain, ready: answer([]) }), { state: "nothing-ready", task: "6.51", after: ["6.50"] });
  const between = planOf(["6.50", "CAI-1"], ["6.49", "CAI-4", ["6.50"]], ["6.51", "CAI-2", ["6.49"]]);
  assert.deepEqual(nextOf([...members, member("CAI-4", "done")], { plan: between, ready: answer([]) }), { state: "nothing-ready", task: "6.51", after: ["6.50"] }, "behind a finished task");
  const event = planOf(["6.50", "CAI-1"], ["6.51", "CAI-2", [], { waitsFor: "three green nights" }]);
  assert.deepEqual(nextOf(members, { plan: event, ready: answer([]) }), { state: "nothing-ready", task: "6.51", after: [], event: "three green nights" });
  assert.equal(nextOf(members, { plan: chain, ready: answer([]), claims: [claim("CAI-2", "working")] }), null, "every open task is being worked on");
  const elsewhere = planOf(["6.50", "CAI-1"], ["6.51", "CAI-70", ["6.50"]]);
  const holding = { items: [{ item: keeled, evidence: { ...evidence(members), keel: elsewhere } }, projectHolding("owner", [member("CAI-70", "todo")], "later")] };
  assert.equal(nextOf(members, { plan: elsewhere, ready: answer([]), claims: [claim("CAI-70", "working")], ...holding }), null, "a lane holds another project's ticket");
  const two = planOf(["6.48", "CAI-1"], ["6.49", "CAI-4", ["6.48"]], ["6.50", "CAI-3"], ["6.51", "CAI-2", ["6.49", "6.50"]]);
  assert.deepEqual(nextOf([...members, member("CAI-4", "done")], { plan: two, ready: answer([]), claims: [claim("CAI-3", "working")] }),
    { state: "nothing-ready", task: "6.51", after: ["6.50", "6.48"] }, "every open task directly in the way");
  assert.equal(nextOf([member("CAI-1", "done")], { ready: answer([]) }), null, "no open task");
});

void test("CAI-7389: a planned ticket that is held or cannot be judged is not ready on its row or as the next step", () => {
  const unreadBlockers: OutsideEntries = new Map([["PER-1", { failure: null, answer: { readAt: iso(0),
    ticket: { issueId: "uuid-1", key: "PER-1", url: "https://localhost/issue/PER-1", statusName: "Todo", category: "unstarted", descriptionWait: null } } }]]);
  const cases = [
    ["open blocker", [member("CAI-1", "todo", [blockedByLink("CAI-9")]), member("CAI-9", "todo")], "CAI-1", new Map(), ["waiting", undefined, { state: "nothing-ready", task: "1.1", after: [], event: "CAI-9" }]],
    ["leading wait", [{ ...member("CAI-1", "todo"), descriptionWait: "next release" }], "CAI-1", new Map(), ["waiting", undefined, { state: "nothing-ready", task: "1.1", after: [], event: "next release" }]],
    ["unread blockers", [], "PER-1", unreadBlockers, ["not-read", "never-read", { state: "not-read", ticket: "PER-1", why: "not read yet" }]],
    ["free", [member("CAI-1", "todo")], "CAI-1", new Map(), ["ready", undefined, "CAI-1 0"]],
  ] as const;
  for (const [name, members, ticket, outside, expected] of cases) {
    const plan = planOf(["1.1", ticket]);
    const input = { ...crossInput([{ item: keeled, evidence: { ...evidence(members), keel: plan } }]), outsideTickets: () => outside };
    const [shown] = detail(buildTrackedWorkPage(input)).keel!.tasks;
    const next = nextOf(members, { plan, outsideTickets: () => outside });
    assert.deepEqual([shown?.state, shown?.notRead, next], expected, name);
    assert.equal(shown?.waitsFor, typeof next === "object" && next !== null && "event" in next ? next.event : undefined, `${name}: the row says why`);
  }
});

void test("CAI-7389: an unread row gives the reason of the ticket that could not be read", () => {
  const ticketOf = (input: Parameters<typeof buildTrackedWorkPage>[0]) => detail(buildTrackedWorkPage(input)).keel!.tasks.map(({ state, notRead }) => [state, notRead]);
  const referring = (ticket: string) => ({ item: keeled, evidence: crossKeel([ticket]) });
  const holder = projectHolding("owner", [member("CAI-9", "todo")]);
  const [membership] = holder.evidence.membership;
  const stale = { ...holder, evidence: { ...holder.evidence, membership: [{ ...membership!, latest: { ...membership!.latest, readAt: iso(-10) }, confirmed: { ...membership!.confirmed!, readAt: iso(-10) } }] } };
  const strict = () => ({ ...policy, staleAfterMs: 5 * 60_000 });
  assert.deepEqual(ticketOf({ ...crossInput([referring("CAI-9"), stale]), policyFor: strict }), [["not-read", "too-old"]], "another project's ticket");
  const answer = answeredAt(0, "unstarted").get("PER-1")!.answer;
  const failed: OutsideEntries = new Map([["PER-1", { answer, failure: { at: iso(0), reason: "offline" } }]]);
  assert.deepEqual(ticketOf({ ...crossInput([referring("PER-1")]), outsideTickets: () => failed }), [["not-read", "failed"]], "a fresh answer with a failed second try");
  const finished = answeredAt(0, "completed").get("PER-1")!.answer;
  const after = { item: keeled, evidence: crossKeel(["PER-1", "CAI-2"], evidence([member("CAI-2", "todo")])) };
  const doneButFailed: OutsideEntries = new Map([["PER-1", { answer: finished, failure: { at: iso(0), reason: "offline" } }]]);
  assert.deepEqual(ticketOf({ ...crossInput([after]), outsideTickets: () => doneButFailed }), [["done", undefined], ["not-read", "failed"]], "the row after it");
});

const readinessRows = (items: Parameters<typeof page>[0]) => readinessOf(keeled, items[0]!.evidence, [], boardOf(items), new Map(),
  { now: T0, staleAfterMs: null, hasTeam: () => true, holderIsCurrent: () => true }).readiness.filter(({ unplanned }) => !unplanned).map(({ planKey, ready }) => [planKey, ready]);

void test("a skipped holder uses its own stale limit in another project's plan", () => {
  const holder = projectHolding("holder", [member("FAKE-19", "todo")]);
  const [membership] = holder.evidence.membership;
  const skipped = { ...holder, evidence: { ...holder.evidence, membership: [{ ...membership!, latest: { ...membership!.latest, readAt: iso(-20) },
    confirmed: { ...membership!.confirmed!, readAt: iso(-20) } }] } };
  const asker = { item: keeled, evidence: crossKeel(["FAKE-19"]) };
  const input = { ...crossInput([asker, skipped]), policyFor: (_connectionId: string, itemId?: string) => ({ ...policy, staleAfterMs: (itemId === "holder" ? 34 : 18) * 60_000 }) };
  assert.deepEqual(detail(buildTrackedWorkPage(input)).keel!.tasks.map(({ state, notRead }) => [state, notRead]), [["ready", undefined]]);
});

void test("a skipped holder keeps dependency and wait notes on another project's plan", () => {
  const waiting = { ...member("FAKE-19", "todo", [blockedByLink("FAKE-20")]), descriptionWait: "release" };
  const holder = projectHolding("holder", [waiting, member("FAKE-20", "todo")]);
  const [membership] = holder.evidence.membership;
  const skipped = { ...holder, evidence: { ...holder.evidence, membership: [{ ...membership!, latest: { ...membership!.latest, readAt: iso(-20) }, confirmed: { ...membership!.confirmed!, readAt: iso(-20) } }] } };
  const asking = crossKeel(["FAKE-19", "FAKE-20"]);
  const input = { ...crossInput([{ item: keeled, evidence: asking }, skipped]), policyFor: (_connectionId: string, itemId?: string) => ({ ...policy, staleAfterMs: (itemId === "holder" ? 34 : 18) * 60_000 }) };
  assert.deepEqual(detail(buildTrackedWorkPage(input)).notes.map(({ code }) => code).filter((code) => code === "dependency-disagrees" || code === "wait-missing-from-keel"), ["wait-missing-from-keel", "dependency-disagrees"]);
});

void test("CAI-7389: the rows and their ready count agree with readinessOf, also beside a lane answer", () => {
  const members = [member("CAI-1", "todo"), member("CAI-2", "todo", [blockedByLink("CAI-9")]), member("CAI-3", "todo"), member("CAI-9", "todo")];
  const items = [{ item: keeled, evidence: { ...evidence(members), keel: planOf(["1.1", "CAI-1"], ["1.2", "CAI-2"], ["1.3", "CAI-3"]) } }];
  // CAI-3 has somebody on it, so only the rows and readinessOf still call it ready.
  const { keel, readyTickets: waiting } = detail(buildTrackedWorkPage({ ...crossInput(items), readyWaits: new Map([["a", answer(["CAI-1"])]]) }));
  assert.deepEqual(keel!.tasks.map(({ ticket, state }) => [ticket?.identifier, state === "ready"]), readinessRows(items));
  assert.deepEqual([keel!.tasks.filter(({ state }) => state === "ready").length, waiting?.map(({ identifier }) => identifier)], [2, ["CAI-1"]]);
});

void test("CAI-7389: a ticket that two projects list has one holder for its row and for readinessOf", () => {
  const blocked = member("CAI-9", "todo", [blockedByLink("CAI-8")]);
  // By item ID "x" comes first; on the rail "y" does, because it is in an earlier tier.
  const items = [{ item: keeled, evidence: crossKeel(["CAI-9"]) }, projectHolding("x", [member("CAI-9", "todo")], "later"), projectHolding("y", [blocked, member("CAI-8", "todo")])];
  const [shown] = detail(buildTrackedWorkPage(crossInput(items))).keel!.tasks;
  assert.deepEqual([shown?.state, readinessRows(items)], ["waiting", [["CAI-9", false]]]);
});

void test("CAI-7389: a ticket without a plan task is judged by its own blockers and description", () => {
  const members = [member("CAI-1", "todo"), member("CAI-2", "todo", [blockedByLink("CAI-1")])];
  const rows = evidence(members);
  const { verdictOf } = ticketVerdicts({ item: keeled, evidence: rows, keel: KEEL_SNAPSHOT, present: members, placed: { tracked: new Map(), outside: new Set() },
    planned: new Map(), answered: new Map(), outside: new Map(), blockerState: blockerStateReader([{ evidence: rows }], undefined), holderIsCurrent: () => true });
  assert.deepEqual(["CAI-1", "CAI-2", "PER-7"].map((ticket) => verdictOf({ name: ticket, key: ticket, issue: members.find(({ identifier }) => identifier === ticket)?.issueRef ?? null }).kind), ["ready", "held", "not-read"]);
});

void test("CAI-7389: a failed or limited read of the plan or the tickets is the reason its ready row gives", () => {
  const plan = planOf(["1.1", "CAI-1"]);
  const rows = evidence([member("CAI-1", "todo")]);
  const failed = <Role extends "keel" | "membership">(read: StoredObservation<Role>, failure: string): StoredObservation<Role> =>
    ({ ...read, latest: { ...read.latest, outcome: "failed", failure } });
  const cases = [
    ["the plan's read failed", { ...rows, keel: [failed(plan[0]!, "offline")] }, "failed"],
    ["the tickets' read hit Linear's hour", { ...rows, keel: plan, membership: [failed(rows.membership[0]!, "hourly-request-budget")] }, "hourly-limit"],
  ] as const;
  for (const [name, reads, reason] of cases) {
    const [shown] = detail(buildTrackedWorkPage(crossInput([{ item: keeled, evidence: reads }]))).keel!.tasks;
    assert.deepEqual([shown?.state, shown?.notRead], ["not-read", reason], name);
  }
});

void test("CAI-7389: a row with more blockers than its line holds is cut after a whole key", () => {
  const keys = Array.from({ length: 30 }, (_slot, index) => `CAI-${100 + index}`);
  const members = [member("CAI-1", "todo", keys.map(blockedByLink)), ...keys.map((key) => member(key, "todo"))];
  const [shown] = keelOf(members, planOf(["1.1", "CAI-1"])).keel!.tasks;
  assert.equal(shown?.waitsFor, keys.slice(0, 22).join(", "));
});

void test("CAI-7389: an old read of the plan calls no planned ticket ready", () => {
  const { plan, policyFor } = oldPlan(planOf(["1.1", "CAI-1"]));
  const input = { ...crossInput([{ item: keeled, evidence: { ...evidence([member("CAI-1", "todo")]), keel: plan! } }]), policyFor: policyFor! };
  const [shown] = detail(buildTrackedWorkPage(input)).keel!.tasks;
  assert.deepEqual([shown?.state, shown?.notRead], ["not-read", "too-old"]);
});

void test("a project without a plan names its next step by priority among its ready tickets, with no reason", () => {
  assert.equal(nextOf([step("CAI-1", 4), step("CAI-2", 1), step("CAI-3", 0)], { plan: [], tracked: item("a"), ready: answer(["CAI-3", "CAI-1", "CAI-2"]) }), "CAI-2 undefined");
});

const cairnRepo = ref("trig-point/cairn", "github");
const DAY = 24 * 60;
type DonePull = Readonly<{ pr: string; took?: number; merged?: number; head?: string | null }>;
/** A project with one done ticket for each pull request, merged `merged` minutes from now after `took` minutes; without `took` it has no opening time. */
function delivered(itemId: string, pulls: readonly DonePull[], open: readonly Member[] = []): Readonly<{ item: TrackedItem; evidence: ItemEvidence }> {
  const ids = pulls.map((_pull, index) => `${itemId}-${index}`);
  const rows = evidence([...ids.map((id) => member(id, "done")), ...open], pulls.map(({ pr }, index) => [ids[index]!, [pr]]));
  const merges = pulls.map(({ pr, took, merged = -60, head }, index) => {
    const { completion } = member(ids[index]!, "done");
    const read = row<"merge">({ role: "merge", memberRef: ref(ids[index]!), completion: completion!, linkGeneration: 1 },
      { repositoryRef: { ...cairnRepo, externalId: pr.split("#")[0]!.toLowerCase() }, state: "merged", deliveredRevision: "r1", ...(took === undefined ? {} : { openedAt: iso(merged - took) }),
        ...(head === undefined ? {} : { headOid: head }) });
    return { subject: ref(pr, "github"), rows: [{ ...read, confirmed: { ...read.confirmed!, sourceChangedAt: iso(merged) } }] };
  });
  return { item: item(itemId), evidence: { ...rows, merges } };
}
const pulls = (many: number, first = 1): DonePull[] => Array.from({ length: many }, (_slot, index) => ({ pr: `trig-point/cairn#${first + index}`, took: 10 * (index + 1) }));
function statusRow(state: "open" | "closed" | "merged", times: Readonly<{ openedAt?: string; mergedAt?: string }> = {}, readMinute = 0): StoredObservation<"pr-status"> {
  const read = row<"pr-status">({ role: "pr-status" }, { repositoryRef: cairnRepo, state, draft: false, checks: "none", headOid: "a".repeat(40), ...times });
  return { ...read, latest: { ...read.latest, readAt: iso(readMinute) }, confirmed: { ...read.confirmed!, readAt: iso(readMinute) } };
}

type OneRead = Readonly<{ at: number; failure?: string }>;
/** A row whose good read began at `good` (null for none) and whose newest attempt is `latest`. */
function aged<Role extends EvidenceRole>(read: StoredObservation<Role>, good: number | null, latest: OneRead): StoredObservation<Role> {
  const times = (minute: number) => ({ startedAt: iso(minute), readAt: iso(minute) });
  return { ...read, latest: { ...read.latest, ...times(latest.at), ...(latest.failure === undefined ? {} : { outcome: "failed" as const, failure: latest.failure }) },
    ...(good === null ? { confirmed: null, lastGood: null } : { confirmed: { ...read.confirmed!, ...times(good) } }) };
}
/** A project with one ticket done at `doneAt` that links #70, whose links read is `links` and whose merge read is `merge`. */
function doneTicket(doneAt: number, links: readonly [number | null, OneRead], merge?: readonly [number | null, OneRead]): Readonly<{ item: TrackedItem; evidence: ItemEvidence }> {
  const sourceChangedAt = iso(doneAt);
  const completion = { sourceChangedAt, sequence: 1, startedAt: sourceChangedAt };
  const done: Member = { ...member("late", "done"), sourceChangedAt, completedAt: sourceChangedAt, completion };
  const prRef = ref("trig-point/cairn#70", "github");
  const rows = evidence([done]);
  return { item: item("late"), evidence: { ...rows,
    links: [{ subject: done.issueRef, rows: [aged(row<"links">({ role: "links", completion }, { links: [{ prRef, linkGeneration: 1 }] }), ...links)] }],
    merges: merge === undefined ? [] : [{ subject: prRef, rows: [aged(row<"merge">({ role: "merge", memberRef: done.issueRef, completion, linkGeneration: 1 }, { repositoryRef: cairnRepo, state: "open" }), ...merge)] }] } };
}

void test("opening to merge counts each merged pull request of every project once, and says what it could not count", () => {
  const started = [member("open-1", "doing")];
  const ofOpen = (status: StoredObservation<"pr-status">, pr = "trig-point/cairn#90"): Partial<PageInput> => ({ openTicketReads: () => ({ ready: false,
    links: row<"open-links">({ role: "open-links" }, { links: [{ prRef: ref(pr, "github") }] }) }), prStatusOf: () => status });
  const failedProject = projectHolding("failed", []);
  const [membership] = failedProject.evidence.membership;
  const failed = { ...failedProject, evidence: { ...failedProject.evidence, membership: [{ ...membership!, latest: { ...membership!.latest, outcome: "failed", failure: "timeout" } as const, confirmed: null, lastGood: null }] } };
  const minutes = (median: number, slowest: number) => ({ state: "measured", medianMs: median * 60_000, slowestTenthMs: slowest * 60_000 });
  const nineAndOpen = [delivered("a", pulls(9), started)];
  const limited: Partial<PageInput> = { policyFor: () => ({ ...policy, staleAfterMs: 10 * 60_000 }) };
  const old = doneTicket(-8 * DAY, [0, { at: 0 }], [0, { at: 0 }]);
  const [oldMerge] = old.evidence.merges;
  const lateMerge = { ...old, evidence: { ...old.evidence, merges: [{ ...oldMerge!, rows: oldMerge!.rows.map((read) => ({ ...read, confirmed: { ...read.confirmed!, outcome: "read" as const, sourceChangedAt: iso(-60),
    snapshot: { repositoryRef: cairnRepo, state: "merged" as const, deliveredRevision: "r1", openedAt: iso(-160) } } })) }] } };
  const cases: readonly [string, PageInput["items"], Partial<PageInput>, object][] = [
    ["an even number of durations", [delivered("a", pulls(10))], {}, { ...minutes(55, 90), measured: 10, total: 10, incomplete: false, oldestReadAt: iso(0) }],
    ["over two projects", [delivered("a", pulls(5)), delivered("b", pulls(6, 6))], {}, { ...minutes(30, 50), measured: 11, total: 11 }],
    ["fewer than ten", [delivered("a", pulls(9))], {}, { state: "too-few", measured: 9, total: 9 }],
    ["none merged", [delivered("a", [], started)], ofOpen(statusRow("open")), { state: "none-merged", total: 0, incomplete: false }],
    ["a failed membership read", [delivered("a", pulls(10)), failed], {}, { ...minutes(55, 90), measured: 10, total: 10, incomplete: true }],
    ["nothing but a failed membership read", [failed], {}, { state: "not-read", total: 0, incomplete: true, oldestReadAt: null }],
    ["one without an opening time", [delivered("a", [...pulls(10), { pr: "trig-point/cairn#50" }])], {}, { state: "measured", measured: 10, total: 11, noOpeningTime: 1 }],
    ["a merged one of an open ticket", nineAndOpen, ofOpen(statusRow("merged", { openedAt: iso(-160), mergedAt: iso(-60) })), { ...minutes(55, 90), measured: 10, total: 10 }],
    ["one that two tickets link, once with a capital letter", [delivered("a", [...pulls(10), { pr: "Trig-Point/Cairn#1", took: 10 }])], {}, { ...minutes(55, 90), measured: 10, total: 10 }],
    ["one read as merged at two times", [delivered("a", [...pulls(10), { pr: "Trig-Point/Cairn#1", took: 10, merged: -61 }])], {}, { state: "too-few", measured: 9, total: 10, timesNotKnown: 1 }],
    ["one read as open and as merged", nineAndOpen, ofOpen(statusRow("open"), "trig-point/cairn#1"), { state: "too-few", measured: 9, total: 9, notRead: 0 }],
    ["merged exactly seven days ago", [delivered("a", [...pulls(9), { pr: "trig-point/cairn#50", took: 100, merged: -7 * DAY }])], {}, { ...minutes(55, 90), measured: 10, total: 10 }],
    ["merged a minute before that", [delivered("a", [...pulls(9), { pr: "trig-point/cairn#50", took: 100, merged: -7 * DAY - 1 }])], {}, { state: "too-few", measured: 9, total: 9 }],
    ["a merged row stored without times", nineAndOpen, ofOpen(statusRow("merged")), { state: "too-few", measured: 9, total: 10, timesNotKnown: 1 }],
    ["a merged row without times, read before the window", nineAndOpen, ofOpen(statusRow("merged", {}, -8 * DAY)), { state: "too-few", measured: 9, total: 9, timesNotKnown: 0 }],
    ["last read open, too long ago", nineAndOpen, { ...ofOpen(statusRow("open", {}, -21)), policyFor: () => ({ ...policy, staleAfterMs: 10 * 60_000 }) }, { state: "too-few", measured: 9, total: 10, notRead: 1, incomplete: true, oldestReadAt: iso(-21) }],
    ["a ticket done before the window, its links old and its pull request never read", [delivered("a", pulls(10)), doneTicket(-8 * DAY, [-9 * DAY, { at: -9 * DAY, failure: "timeout" }])], limited, { measured: 10, total: 10, notRead: 0, incomplete: false, oldestReadAt: iso(0) }],
    ["a merge inside the window of a ticket done before it", [delivered("a", pulls(9)), lateMerge], limited, { ...minutes(55, 90), measured: 10, total: 10, incomplete: false }],
    ["old links read after the ticket was done", [delivered("a", pulls(10)), doneTicket(-3 * DAY, [-3 * DAY + 1, { at: -2 * DAY, failure: "timeout" }], [0, { at: 0 }])], limited, { total: 10, incomplete: false, oldestReadAt: iso(0) }],
    ["old links read before the ticket was done", [delivered("a", pulls(10)), doneTicket(-3 * DAY, [-3 * DAY - 1, { at: -3 * DAY - 1 }], [0, { at: 0 }])], limited, { total: 10, incomplete: true, oldestReadAt: iso(-3 * DAY - 1) }],
    ["a repository the host may not read", [delivered("a", pulls(10)), doneTicket(-DAY, [0, { at: 0 }], [null, { at: -DAY, failure: "no-access" }])], limited, { measured: 10, total: 11, noAccess: 1, notRead: 0, incomplete: false }],
    ["a repository refused after a good read", [delivered("a", pulls(10)), doneTicket(-DAY, [0, { at: 0 }], [-1, { at: 0, failure: "no-access" }])], limited, { measured: 10, total: 10, noAccess: 0, incomplete: true }],
    ["another failure", [delivered("a", pulls(10)), doneTicket(-DAY, [0, { at: 0 }], [null, { at: 0, failure: "timeout" }])], limited, { measured: 10, total: 11, noAccess: 0, notRead: 1, incomplete: true }],
    ["nothing but a repository the host may not read", [doneTicket(-DAY, [0, { at: 0 }], [null, { at: 0, failure: "no-access" }])], limited, { state: "not-read", total: 1, noAccess: 1, incomplete: false }],
    ["a done ticket whose merge is not read yet, seen as merged before", [delivered("a", pulls(9)), doneTicket(-DAY, [0, { at: 0 }])], { ...limited, prStatusOf: () => statusRow("merged", { openedAt: iso(-160), mergedAt: iso(-60) }) }, { ...minutes(55, 90), measured: 10, total: 10, notRead: 0, incomplete: false }],
    ["a done ticket whose merge is not read yet, last seen as open", [delivered("a", pulls(9)), doneTicket(-DAY, [0, { at: 0 }])], { ...limited, prStatusOf: () => statusRow("open") }, { measured: 9, total: 10, notRead: 1, incomplete: true }],
    ["a started ticket's old links", nineAndOpen, { ...limited, openTicketReads: () => ({ ready: false, links: aged(row<"open-links">({ role: "open-links" }, { links: [] }), -8 * DAY, { at: -8 * DAY }) }) }, { incomplete: true, oldestReadAt: iso(-8 * DAY) }],
  ];
  const input = { request: ALL, evaluatedAt: T0, policyFor: () => policy, neglectWindowMs: new Map(), claims: [], mergeReader: true };
  for (const [name, items, options, expected] of cases) {
    const built = buildTrackedWorkSummary({ ...input, items, ...options });
    assert.partialDeepStrictEqual(built.numbers?.openToMerge, expected, name);
    assert.equal(encodeTrackedWorkSummary(built).ok, true, name);
  }
  assert.equal(buildTrackedWorkSummary({ ...input, items: [delivered("a", pulls(10))], mergeReader: false }).numbers, undefined, "nothing reads GitHub");
});

void test("a stored opening time or head never enters the page's merge object", () => {
  for (const pull of [{ pr: "trig-point/cairn#1", took: 10, head: "a".repeat(40) }, { pr: "trig-point/cairn#1", head: null }]) {
    const built = page([delivered("a", [pull])]);
    assert.deepEqual(detail(built).pullRequests[0]?.merge, { repositoryRef: cairnRepo, state: "merged", deliveredRevision: "r1" });
    const encoded = encodeTrackedWorkPage(built);
    assert.equal(encoded.ok, true, encoded.ok ? "" : encoded.detail);
  }
});

void test("the review tokens are the medians of the merged pull requests with known counts, and name every gap", () => {
  const merged = (many: number, more: readonly DonePull[] = []) => [delivered("a", [...pulls(many), ...more])];
  type Counts = StoredSnapshot<"review-tokens">["pullRequests"][number];
  // The cached counts do not rise with the rows, so a median of unsorted counts is wrong.
  const counts = (number: number, change: Partial<Counts> = {}): Counts => ({ repository: "Trig-Point/cairn", number, rounds: 1, counted: 2, uncounted: 0, withoutPool: 0, newInput: 100 * number, cachedInput: 10 * ([5, 2, 3, 4, 1][number - 1] ?? number), output: number, ...change });
  const all = (many: number) => Array.from({ length: many }, (_slot, index) => counts(index + 1));
  const read = (pullRequests: Counts[], failure?: string) => row<"review-tokens">({ role: "review-tokens" }, { pullRequests, unnamedRounds: [{ repository: "trig-point/cairn", rounds: 2 }], ...failure === undefined ? {} : { failure } });
  const failed = aged(read(all(10)), 0, { at: 0, failure: "timeout" });
  const nothing = { counted: 0, newInput: null, cachedInput: null, output: null };
  const medians = (atLeastNew = false, atLeast = false) => ({ state: "measured", newInput: { median: 550, atLeast: atLeastNew }, cachedInput: { median: 55, atLeast }, output: { median: 6, atLeast } });
  const cases: readonly [string, PageInput["items"], StoredObservation<"review-tokens">, object][] = [
    ["ten known", merged(10), read(all(10)), { ...medians(), measured: 10, total: 10, runsCounted: 20, runs: 20, unnamedRounds: 2, incomplete: false, readAt: iso(0) }],
    ["a run without counts", merged(10), read([...all(9), counts(10, { uncounted: 1 })]), { ...medians(true, true), runsCounted: 20, runs: 21 }],
    ["a run without a pool", merged(10), read([...all(9), counts(10, { withoutPool: 1 })]), medians(true)],
    ["one of each gap", merged(15), read([...all(10), counts(11, { ...nothing, rounds: null }), counts(12, { ...nothing, rounds: 0 }), counts(13, { ...nothing, uncounted: 1 }), counts(14, { newInput: null, withoutPool: 2 })]),
      { ...medians(), measured: 10, total: 15, repositoryNotKnown: 1, noRound: 1, noCounts: 1, noPool: 1, notRead: 1, incomplete: true }],
    ["under ten", merged(9), read(all(9)), { state: "too-few", measured: 9, total: 9, incomplete: false }],
    ["a part of the read failed", merged(10), read(all(10), "timeout"), { ...medians(), incomplete: true }],
    ["the whole read failed", merged(10), failed, { ...medians(), incomplete: true }],
    ["read more than two hours ago", merged(10), aged(read(all(10)), -121, { at: -121 }), { ...medians(), incomplete: true, readAt: iso(-121) }],
    ["none merged", merged(0), read([]), { state: "none-merged", total: 0, incomplete: false }],
    ["none merged since the last read", merged(0), read(all(10)), { state: "none-merged", total: 0, unnamedRounds: 0, readAt: null }],
    ["only merged ones that the last read does not cover", merged(10), read([]), { state: "not-read", total: 10, unnamedRounds: 0, readAt: null }],
    ["two whose merge is not known", [...merged(10), doneTicket(-DAY, [0, { at: 0 }], [null, { at: 0, failure: "no-access" }]), delivered("b", [], [member("open-1", "doing")])], read(all(10)), { ...medians(), total: 10, mergeNoAccess: 1, mergeNotRead: 1, incomplete: true }],
    ["never read well", merged(10), aged(read([]), null, { at: 0, failure: "timeout" }), { state: "not-read", total: 10, notRead: 10, incomplete: true, readAt: null }],
  ];
  const input = { request: ALL, evaluatedAt: T0, policyFor: () => policy, neglectWindowMs: new Map(), claims: [], mergeReader: true };
  for (const [name, items, reviewTokens, expected] of cases) {
    const openTicketReads: PageInput["openTicketReads"] = () => ({ ready: false, links: row<"open-links">({ role: "open-links" }, { links: [{ prRef: ref("trig-point/cairn#90", "github") }] }) });
    const built = buildTrackedWorkSummary({ ...input, items, reviewTokens, openTicketReads });
    assert.partialDeepStrictEqual(built.numbers?.reviewTokens, expected, name);
    assert.equal(encodeTrackedWorkSummary(built).ok, true, name);
  }
  assert.equal(buildTrackedWorkSummary({ ...input, items: merged(10) }).numbers?.reviewTokens, undefined, "the review store was never asked");
  const many = [delivered("a", [...pulls(201).map((pull, index) => ({ ...pull, merged: -index - 1 })), { pr: "Trig-Point/Cairn#201", merged: -1 }].reverse())];
  const list = reviewTokensList(read(all(1)), mergedInWindow({ ...input, items: many }), T0);
  assert.deepEqual([list.mergesNotRead, list.rows.length, list.leftOut, list.rows.slice(0, 2).map(({ number, gap, mergedAt }) => [number, gap, mergedAt])], [false, 200, 1, [[1, null, iso(-1)], [2, "not-read", iso(-2)]]]);
  assert.equal(encodeReviewTokensList(list).ok, true);
  const refused = doneTicket(-DAY, [0, { at: 0 }], [null, { at: 0, failure: "no-access" }]);
  const window = (items: PageInput["items"]) => mergedInWindow({ ...input, items });
  for (const [name, missing, expected] of [["nothing merged", window(merged(0)), false], ["a repository without access", window([refused]), true],
    ["a merge not read", { ...window(merged(0)), notRead: 1 }, true], ["an incomplete read beside a merged one", { ...window(merged(1)), incomplete: true }, true]] as const) {
    assert.equal(reviewTokensList(read(all(1)), missing, T0).mergesNotRead, expected, name);
  }
});

type Recorded = NonNullable<StoredSnapshot<"review-tokens">["pullRequests"][number]["recorded"]>;
const [HEAD_A, HEAD_B] = ["a".repeat(40), "b".repeat(40)];
const recordedAt = (minutes: number, commit = HEAD_A, judged = true) => ({ recordedAt: iso(minutes), commit, judged });
const reviewsOf = (answers: readonly (readonly [string, Recorded | undefined])[]) => row<"review-tokens">({ role: "review-tokens" }, { unnamedRounds: [],
  pullRequests: answers.map(([pr, recorded]) => ({ repository: pr.split("#")[0]!, number: Number(pr.split("#")[1]), rounds: recorded?.length ?? 0,
    counted: 0, uncounted: 0, withoutPool: 0, newInput: null, cachedInput: null, output: null, ...(recorded === undefined ? {} : { recorded }) })) });
const reviewedAtMerge = (items: PageInput["items"], reviewTokens?: StoredObservation<"review-tokens">) => {
  const built = buildTrackedWorkSummary({ request: ALL, evaluatedAt: T0, policyFor: () => policy, neglectWindowMs: new Map(), claims: [], mergeReader: true, items, reviewTokens });
  assert.equal(encodeTrackedWorkSummary(built).ok, true);
  return built.numbers?.reviewedAtMerge;
};
const none = { atReviewed: 0, atOther: 0, neverReviewed: 0, commitNotKnown: 0, resultNotRecorded: 0 };
const complete = { noAccess: 0, notRead: 0, incomplete: false };

void test("each pull request merged in the window is in one count, by the last review round recorded before its merge", () => {
  // Each merged 60 minutes ago.
  const cases: readonly [string, string | null | undefined, Recorded, keyof typeof none][] = [
    ["reviewed", HEAD_A, [recordedAt(-90, HEAD_B), recordedAt(-70)], "atReviewed"],
    ["recorded at the merge", HEAD_A, [recordedAt(-60)], "atReviewed"],
    ["recorded in the second GitHub names for the merge", HEAD_A, [recordedAt(-60 + 1 / 120)], "atReviewed"],
    ["listed out of order", HEAD_A, [recordedAt(-70), recordedAt(-90, HEAD_B)], "atReviewed"],
    ["pushed after the review", HEAD_B, [recordedAt(-70)], "atOther"],
    ["a later round judged another commit", HEAD_A, [recordedAt(-90), recordedAt(-70, HEAD_B)], "atOther"],
    ["the approval was recorded after the merge", HEAD_A, [recordedAt(-90, HEAD_B), recordedAt(-59)], "atOther"],
    ["only a round recorded after the merge", HEAD_A, [recordedAt(-59)], "neverReviewed"],
    ["no round", undefined, [], "neverReviewed"],
    ["a merge stored in today's form", undefined, [recordedAt(-70)], "commitNotKnown"],
    ["GitHub gave no commit", null, [recordedAt(-70)], "commitNotKnown"],
    ["a round that names a branch", HEAD_A, [recordedAt(-70, "agent/branch")], "commitNotKnown"],
    ["no commit and no recorded result", undefined, [recordedAt(-70, HEAD_A, false)], "commitNotKnown"],
    ["a result that was not recorded", HEAD_A, [recordedAt(-90), recordedAt(-70, HEAD_A, false)], "resultNotRecorded"],
  ];
  for (const [name, head, recorded, counted] of cases) {
    const items = [delivered("a", [{ pr: "trig-point/cairn#1", ...(head === undefined ? {} : { head }) }])];
    assert.deepEqual(reviewedAtMerge(items, reviewsOf([["Trig-Point/cairn#1", recorded]])), { state: "read", ...none, [counted]: 1, ...complete }, name);
  }
});

void test("a merge without a time is commit not known with a round, and never reviewed without one", () => {
  const merged = [1, 2].map((number) => ({ repository: "trig-point/cairn", number, mergedAt: null, headOid: HEAD_A, ticket: { gap: "links-not-read" as const } }));
  assert.deepEqual(reviewedAtMergeOf(reviewsOf([["trig-point/cairn#1", [recordedAt(-70)]], ["trig-point/cairn#2", []]]), { start: 0, merged, noAccess: 0, notRead: 0, incomplete: false }),
    { state: "read", ...none, commitNotKnown: 1, neverReviewed: 1, ...complete });
});

void test("two pull requests with one number in two repositories are each judged by their own rounds", () => {
  const items = [delivered("a", [{ pr: "trig-point/cairn#1", head: HEAD_A }, { pr: "trig-point/other#1", head: HEAD_A }])];
  assert.deepEqual(reviewedAtMerge(items, reviewsOf([["trig-point/cairn#1", [recordedAt(-70)]], ["trig-point/other#1", []]])),
    { state: "read", ...none, atReviewed: 1, neverReviewed: 1, ...complete });
});

void test("a review store or a merge that cannot be read is said, and never counted as zero", () => {
  const items = [delivered("a", [{ pr: "trig-point/cairn#1", head: HEAD_A }])];
  const good = reviewsOf([["trig-point/cairn#1", [recordedAt(-70)]]]);
  const notRead = { state: "not-read", ...complete };
  assert.deepEqual(reviewedAtMerge(items), notRead, "the review store was never asked");
  assert.deepEqual(reviewedAtMerge(items, aged(good, null, { at: 0, failure: "timeout" })), notRead, "never read well");
  assert.deepEqual(reviewedAtMerge(items, aged(good, -10, { at: 0, failure: "timeout" })), notRead, "the newest read failed");
  assert.deepEqual(reviewedAtMerge(items, reviewsOf([])), notRead, "no answer for the pull request");
  assert.deepEqual(reviewedAtMerge(items, reviewsOf([["trig-point/cairn#1", undefined]])), notRead, "an answer stored before the rounds were read");
  const refused = doneTicket(-DAY, [0, { at: 0 }], [null, { at: 0, failure: "no-access" }]);
  assert.deepEqual(reviewedAtMerge([...items, refused], good), { state: "read", ...none, atReviewed: 1, ...complete, noAccess: 1 });
  assert.deepEqual(reviewedAtMerge([refused], good), { state: "not-read", ...complete, noAccess: 1 });
  assert.deepEqual(reviewedAtMerge([delivered("a", [])]), { state: "read", ...none, ...complete }, "nothing merged");
  assert.deepEqual(reviewedAtMerge([delivered("a", [])], aged(good, -10, { at: 0, failure: "timeout" })), notRead, "nothing merged and the newest read failed");
  assert.deepEqual(reviewedAtMergeOf(good, { start: 0, merged: [], noAccess: 0, notRead: 0, incomplete: true }), { ...notRead, incomplete: true }, "nothing merged and an incomplete read");
});

void test("a status read's head never stands in for the merge's own", () => {
  const openTicketReads: PageInput["openTicketReads"] = () => ({ ready: false, links: row<"open-links">({ role: "open-links" }, { links: [{ prRef: ref("trig-point/cairn#90", "github") }] }) });
  const built = buildTrackedWorkSummary({ request: ALL, evaluatedAt: T0, policyFor: () => policy, neglectWindowMs: new Map(), claims: [], mergeReader: true,
    items: [delivered("a", [], [member("open-1", "doing")])], openTicketReads, prStatusOf: () => statusRow("merged", { mergedAt: iso(-60) }),
    reviewTokens: reviewsOf([["trig-point/cairn#90", [recordedAt(-70)]]]) });
  assert.deepEqual(built.numbers?.reviewedAtMerge, { state: "read", ...none, commitNotKnown: 1, ...complete });
});

void test("a row of the review token list carries no recorded rounds", () => {
  const input = { request: ALL, evaluatedAt: T0, policyFor: () => policy, neglectWindowMs: new Map(), claims: [], mergeReader: true, items: [delivered("a", pulls(1))] };
  const list = reviewTokensList(reviewsOf([["trig-point/cairn#1", [recordedAt(-70)]]]), mergedInWindow(input), T0);
  assert.equal("recorded" in list.rows[0]!, false);
  assert.equal(encodeReviewTokensList(list).ok, true);
});

void test("the build tokens count a merged pull request that is the only one of its only ticket, and name why another is left out", () => {
  type Pull = StoredSnapshot<"build-tokens">["pullRequests"][number];
  const session = (change: Partial<Pull["sessions"][number]> = {}): Pull["sessions"][number] =>
    ({ nodeId: "box", agentKind: "claude", sessionId: "s1", spans: [[0, 1]], counts: { newInput: 100, cachedInput: 10, output: 1 }, gap: null, unknownTime: false, final: true, askedAt: iso(0), ...change });
  const stored = (many: number, last: Pull["sessions"] = [session()]) => row<"build-tokens">({ role: "build-tokens" }, { pullRequests: Array.from({ length: many }, (_slot, index): Pull =>
    ({ repository: "Trig-Point/cairn", number: index + 1, sessions: index === many - 1 ? last : [session()] })) });
  /** A project whose one ticket, done at minute -200, links these pull requests, each with its merge read's state; null for one never read. */
  const ticketWith = (id: string, states: Readonly<Record<number, "merged" | "open" | "archived" | "closed-unmerged" | "superseded-unmerged" | null>>, readMinute = 0) => {
    const completion = { sourceChangedAt: iso(-200), sequence: 1, startedAt: iso(-200) };
    const prs = Object.keys(states).map((number) => `trig-point/cairn#${number}`);
    const rows = evidence([{ ...member(id, "done"), sourceChangedAt: iso(-200), completedAt: iso(-200), completion }], [[id, prs]]);
    const scope = { role: "merge", memberRef: ref(id), completion, linkGeneration: 1 } as const;
    const merges = Object.entries(states).flatMap(([number, state]) => {
      if (state === null) return [];
      const read = row<"merge">(scope, state === "merged" ? { repositoryRef: cairnRepo, state, deliveredRevision: "r1" } : state === "archived" ? { repositoryRef: cairnRepo, state: "open", archived: true } : { repositoryRef: cairnRepo, state });
      return [{ subject: ref(`trig-point/cairn#${number}`, "github"), rows: [{ ...read, confirmed: { ...read.confirmed!, sourceChangedAt: iso(-60) } }] }];
    });
    return { item: item(id), evidence: { ...rows, merges, links: rows.links.map((link) => ({ ...link, rows: link.rows.map((read) => aged(read, readMinute, { at: readMinute })) })) } };
  };
  const staleMerges = <Project extends ReturnType<typeof ticketWith>>(project: Project) => ({ ...project, evidence: { ...project.evidence,
    merges: project.evidence.merges.map((merge) => ({ ...merge, rows: merge.rows.map((read) => aged(read, -100, { at: -100 })) })) } });
  const ten = delivered("a", pulls(10));
  const medians = (atLeast = false) => ({ state: "measured", newInput: { median: 100, atLeast }, cachedInput: { median: 10, atLeast }, output: { median: 1, atLeast } });
  const left = (gap: string) => ({ ...medians(), measured: 10, total: 11, leftOut: [{ gap, pullRequests: 1 }] });
  const cases: readonly [string, PageInput["items"], StoredObservation<"build-tokens">, object][] = [
    ["ten counted, two of them beside one closed without a merge", [delivered("a", pulls(8)), ticketWith("b", { 9: "merged", 50: "closed-unmerged" }), ticketWith("c", { 10: "merged", 51: "superseded-unmerged" })], stored(10), { ...medians(), measured: 10, total: 10, leftOut: [], sessions: 10, inFull: 10, notInFull: [], incomplete: false }],
    ["two merged ones of one ticket", [delivered("a", pulls(10)), ticketWith("b", { 11: "merged", 12: "merged" })], stored(12), { ...medians(), total: 12, leftOut: [{ gap: "several-pull-requests", pullRequests: 2 }] }],
    ["one beside an open one", [ten, ticketWith("b", { 11: "merged", 50: "open" })], stored(11), left("several-pull-requests")],
    ["one beside an open one of an archived repository", [ten, ticketWith("b", { 11: "merged", 50: "archived" })], stored(11), { ...medians(), measured: 11, total: 11, leftOut: [], sessions: 11, inFull: 11, notInFull: [], incomplete: false, readAt: iso(0) }],
    ["beside an archived one whose read is old", [ten, staleMerges(ticketWith("b", { 11: "merged", 50: "archived" }))], stored(11), { ...medians(), measured: 11, total: 11, leftOut: [], sessions: 11, inFull: 11, notInFull: [], incomplete: false, readAt: iso(0) }],
    ["one beside an unread one", [ten, ticketWith("b", { 11: "merged", 50: null })], stored(11), left("links-not-read")],
    ["one of two tickets", [ten, ticketWith("b", { 11: "merged" }), ticketWith("c", { 11: "merged" })], stored(11), left("several-tickets")],
    ["one that a second ticket links, with no state stored for it", [ten, ticketWith("b", { 11: "merged" }), ticketWith("c", { 11: null })], stored(11), left("links-not-read")],
    ["links read too long ago", [ten, ticketWith("b", { 11: "merged" }, -100)], stored(11), left("links-not-read")],
    ["a session without a count", [ten], stored(10, [session(), session({ sessionId: "s2", counts: null, gap: "no-reader" })]), { ...medians(true), sessions: 11, inFull: 10, notInFull: [{ gap: "no-reader", sessions: 1 }] }],
    ["only a session without a count", [delivered("a", pulls(11))], stored(11, [session({ counts: null, gap: "machine-off" })]), left("no-counts")],
    ["a moved session", [ten], stored(10, [session({ counts: { newInput: 60, cachedInput: 6, output: 1 } }), session({ nodeId: "lab", counts: { newInput: 40, cachedInput: 4, output: 0 } })]), { ...medians(), sessions: 10, inFull: 10 }],
    ["time on an unknown ticket", [ten], stored(10, [session({ unknownTime: true })]), { ...medians(true), notInFull: [{ gap: "ticket-unknown", sessions: 1 }] }],
    ["no session", [delivered("a", pulls(11))], stored(11, []), left("no-session")],
    ["one that was never asked about", [delivered("a", pulls(11))], stored(10), { ...left("not-read"), incomplete: true }],
    ["under ten", [delivered("a", pulls(9))], stored(9), { state: "too-few", measured: 9, total: 9 }],
    ["read more than two hours ago", [ten], aged(stored(10), -121, { at: -121 }), { ...medians(), incomplete: true, readAt: iso(-121) }],
  ];
  const input = { request: ALL, evaluatedAt: T0, policyFor: () => ({ ...policy, staleAfterMs: 10 * 60_000 }), neglectWindowMs: new Map(), claims: [], mergeReader: true };
  for (const [name, items, buildTokens, expected] of cases) {
    const built = buildTrackedWorkSummary({ ...input, items, buildTokens });
    assert.partialDeepStrictEqual(built.numbers?.buildTokens, expected, name);
    assert.equal(encodeTrackedWorkSummary(built).ok, true, name);
  }
  assert.equal(buildTrackedWorkSummary({ ...input, items: [ten] }).numbers?.buildTokens, undefined, "no machine was ever asked");
});

void test("a blocker reopened in a newer read by issue ID blocks the project under its current key, and pre-change outside entries are due at once", () => {
  const closedLink = member("CAI-1", "todo", [{ issueRef: ref("CAI-50"), identifier: "CAI-50", category: "completed", stateName: "Done" }]);
  const reopenedHolder = (() => {
    const owner = projectHolding("owner", [{ ...member("CAI-50", "doing"), identifier: "OPS-50" }], "later");
    const [read] = owner.evidence.membership;
    return { ...owner, evidence: { ...owner.evidence, membership: [{ ...read!, confirmed: { ...read!.confirmed!, readAt: iso(1) } }] } };
  })();
  assert.equal(reasonOf([closedLink], { others: [reopenedHolder] }), "Waits for OPS-50");
  const reopenedOutside: OutsideEntries = new Map([["OLD-50", { failure: null,
    answer: { readAt: iso(2), ticket: { issueId: "CAI-50", key: "NEW-50", url: "https://localhost/issue/NEW-50", statusName: "In Progress", category: "started" } } }]]);
  assert.equal(reasonOf([closedLink], { outsideTickets: () => reopenedOutside }), "Waits for NEW-50");
  const legacy: OutsideEntries = new Map([
    ["PER-1", { failure: null, answer: { readAt: iso(0), ticket: { issueId: "u1", key: "PER-1", url: "https://localhost/issue/PER-1", statusName: "Todo", category: "unstarted" } } }],
    ["PER-2", { failure: null, answer: { readAt: iso(0), ticket: { issueId: "u2", key: "PER-2", url: "https://localhost/issue/PER-2", statusName: "Todo", category: "unstarted", blockedBy: [{ issueId: "b1", identifier: "CAI-9", category: "started" }], descriptionWait: "next release" } } }],
  ]);
  const roundTripped = decodeOutsideEntries(encodeOutsideEntries(legacy));
  assert.deepEqual(roundTripped, legacy);
  assert.deepEqual(dueOutsideKeys(new Set(["PER-1", "PER-2"]), roundTripped, () => false), ["PER-1"], "legacy entry without blockers and descriptionWait is due at once");
});

void test("a newer ticket read's blockedBy updates a blocker's state, and the page Blocked by list and count follow blockerStateReader", () => {
  const closedInOldRead = member("CAI-1", "todo", [{ issueRef: ref("CAI-50"), identifier: "CAI-50", category: "completed", stateName: "Done" }]);
  const openInOldRead = member("CAI-2", "todo", [{ issueRef: ref("CAI-51"), identifier: "CAI-51", category: "started", stateName: "In Progress" }]);
  const openUnblocked = member("CAI-3", "doing");
  const newerPeer = (() => {
    const peer = projectHolding("peer", [member("CAI-60", "todo", [
      { issueRef: ref("CAI-50"), identifier: "OPS-50", category: "started", stateName: "In Progress" },
      { issueRef: ref("CAI-51"), identifier: "CAI-51", category: "completed", stateName: "Done" },
    ])], "later");
    const [read] = peer.evidence.membership;
    return { ...peer, evidence: { ...peer.evidence, membership: [{ ...read!, confirmed: { ...read!.confirmed!, readAt: iso(1) } }] } };
  })();
  const built = buildTrackedWorkPage({
    request: ALL, evaluatedAt: T0, items: [{ item: item("a"), evidence: evidence([closedInOldRead, openInOldRead, openUnblocked]) }, newerPeer],
    policyFor: () => policy, neglectWindowMs: new Map(), claims: [], fleet: ON,
  });
  const body = detail(built);
  assert.deepEqual(body.members?.find(({ identifier }) => identifier === "CAI-1")?.blockedBy.map(({ identifier, category }) => [identifier, category]), [["OPS-50", "started"]]);
  assert.deepEqual(body.members?.find(({ identifier }) => identifier === "CAI-2")?.blockedBy, []);
  assert.deepEqual(built.rail[0]?.status, { word: "idle", reason: "Ready tickets waiting for a lane", blocked: 1 });
});

void test("a project's failed reads name another project's plan that was never read, with its change and failure", () => {
  const broken = { item: { ...item("b", "now", 1), words: "Other\nplan", keelSource: KEEL_SOURCE }, evidence: { ...evidence([]), project: [], keel: [failed(row(keelScope, KEEL_SNAPSHOT), "forbidden\nby policy")] } };
  assert.deepEqual(detail(judgedPage([{ item: item("a"), evidence: evidence([]) }, broken])).failedReads,
    [{ read: "keel", subject: `Other plan: ${KEEL_SOURCE.changeId}`, failure: "forbidden by policy" }]);
});

void test("a plan's names are still asked of Linear after its link broke", () => {
  const rows = evidence([member("CAI-1", "todo")]);
  const [read] = rows.project;
  assert.ok(read !== undefined && "latest" in read);
  const broken = { ...rows, keel: planOf(["1.1", "PER-9"]), project: [{ ...read, confirmed: { ...read.confirmed!, snapshot: { ...read.confirmed!.snapshot!, keelLinkUnreadable: true as const } } }] };
  // The project's link named the plan, so no source is stored on the item.
  assert.deepEqual([...plannedTickets([{ item: item("a"), evidence: broken }]).outside], ["PER-9"]);
});

void test("another project that cannot be read is named with why, and one just added as not read yet", () => {
  const other = { ...item("b", "now", 1), words: "Other work" };
  const unread = evidence([]);
  const [read] = unread.project;
  const never = { ...read!, latest: { ...read!.latest, outcome: "failed" as const, failure: "not-found" }, confirmed: null, lastGood: null };
  const linkBroken = { ...read!, confirmed: { ...read!.confirmed!, snapshot: { ...read!.confirmed!.snapshot!, keelLinkUnreadable: true as const } } };
  const rows = [
    ["its project read failed for good", [never], [{ read: "project", subject: "Other work", failure: "not-found" }]],
    ["its Keel link cannot be read", [linkBroken], [{ read: "keel", subject: "Tracker", failure: "keel-link-unreadable" }]],
    ["just added", [], [{ read: "project", subject: "Other work", failure: null }]],
  ] as const;
  for (const [name, project, expected] of rows) {
    const shown = detail(judgedPage([{ item: item("a"), evidence: evidence([]) }, { item: other, evidence: { ...unread, project: project as typeof unread.project } }]));
    assert.deepEqual(shown.failedReads, expected, name);
  }
});

void test("another project's unknown ticket is named, and so is the old ticket list of one that holds a planned ticket", () => {
  const other = { ...item("b", "now", 1), words: "Other work", keelSource: KEEL_SOURCE };
  const planned = (ticket: string) => [row(keelScope, { ...KEEL_SNAPSHOT, tasks: [{ ...KEEL_SNAPSHOT.tasks[0]!, ticket, checked: false }] })];
  const own = { ...evidence([]), keel: planned("CAI-7") };
  const theirs = { ...evidence([member("CAI-7", "todo")]), keel: planned("NOPE-1") };
  const old = { ...theirs, membership: theirs.membership.map((read) => ({ ...read, latest: { ...read.latest, outcome: "failed" as const, failure: "linear: 502" } })) };
  const causes = (evidenceOfOther: ItemEvidence, outside: OutsideEntries) => detail(judgedPage([{ item: { ...item("a"), keelSource: KEEL_SOURCE }, evidence: own }, { item: other, evidence: evidenceOfOther }], outside))
    .failedReads?.map(({ read, failure }) => [read, failure]);
  const answer = (failure: Readonly<{ at: string; reason: string }> | null): OutsideEntries => new Map([["NOPE-1", { failure, answer: failure === null ? { readAt: iso(0), ticket: null } : null }]]);
  assert.deepEqual(causes(old, answer({ at: iso(0), reason: "linear: 500" })), [["keel", "unknown ticket NOPE-1"], ["membership", "linear: 502"]]);
  assert.deepEqual(causes(theirs, new Map()), [["keel", null]], "never asked is only not read yet");
  assert.equal(causes(theirs, answer(null)), undefined, "Linear has no such ticket, so nothing is in doubt");
});

const renamedLinks = [{ githubId: 7, present: "new-owner/engine", first: "trig-point/cairn", names: ["trig-point/cairn", "new-owner/engine"] }];
const renamedReviews = () => row(reviewsScope, { pullRequests: [lastRound(2)], tickets: [], links: renamedLinks });
const openMerge = (repository: string) => ({ state: "open", repositoryRef: ref(repository, "github") }) as StoredSnapshot<"merge">;
const completedPulls = (pulls: readonly (readonly [string, string])[]) => {
  const built = detail(buildTrackedWorkPage({ ...reviewInput(renamedReviews()), startedPrReads: new Map(),
    items: [{ item: item("a"), evidence: evidence(pulls.map(([ticket]) => member(ticket, "done")), pulls.map(([ticket, pr]) => [ticket, [pr]]),
      pulls.map(([, pr]) => [pr, openMerge("trig-point/cairn")])) }] }));
  return new Map(built.pullRequests.map(({ issueRef, name, url, reviewRound }) => [issueRef.externalId, { name, url, reviewRound }]));
};

void test("a pull request filed under a renamed repository's first name shows its reviews under the present name and address", () => {
  const shown = completedPulls([["CAI-2", "trig-point/cairn#1"]]).get("CAI-2");
  assert.deepEqual([shown!.name, shown!.url], ["new-owner/engine#1", `https://${GITHUB_HOST}/new-owner/engine/pull/1`]);
  assert.match(shown!.reviewRound ?? "", /SHIP/u);
});

void test("a row still stored under the present name finds the same review", () => {
  const shown = completedPulls([["CAI-2", "new-owner/engine#1"]]).get("CAI-2");
  assert.match(shown!.reviewRound ?? "", /SHIP/u);
});

void test("a stranger's pull request of the same number under a former name gets neither our review nor our name", () => {
  const pulls = completedPulls([["CAI-2", "trig-point/cairn#1"], ["CAI-3", unjoinedExternalId("trig-point/cairn#1", "mismatch")]]);
  const stranger = pulls.get("CAI-3");
  assert.deepEqual([stranger!.name, stranger!.url, stranger!.reviewRound], ["trig-point/cairn#1", `https://${GITHUB_HOST}/trig-point/cairn/pull/1`, undefined]);
  assert.match(pulls.get("CAI-2")!.reviewRound ?? "", /SHIP/u);
});

void test("a failed read of a renamed repository's pull request is listed under its present address, an unjoined one as written", () => {
  const done = member("CAI-1", "done");
  const prs = ["trig-point/cairn#5", unjoinedExternalId("trig-point/cairn#6", "mismatch")];
  const merges = prs.map((pr) => ({ subject: ref(pr, "github"), rows: [failed(row({ role: "merge", memberRef: done.issueRef, completion: done.completion!, linkGeneration: 1 }, "absent"), "rate-limited")] }));
  const body = detail(buildTrackedWorkPage({ ...reviewInput(renamedReviews()),
    items: [{ item: item("a"), evidence: { ...evidence([done], [["CAI-1", prs]]), merges } }] }));
  assert.deepEqual(body.failedReads?.map(({ subject }) => subject), ["new-owner/engine#5", "trig-point/cairn#6"]);
});
