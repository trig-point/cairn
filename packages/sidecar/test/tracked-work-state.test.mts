import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import fc from "fast-check";
import {
  scopeKey,
  type CompletionObservation,
  type DerivePolicy,
  type DerivedResult,
  type EvidenceRole,
  type ExternalRef,
  type RefreshScope,
  type ScopeFor,
  type SourceSnapshot,
  type StoredSnapshot,
  type TrackedItem,
  type TrackedState,
  type WorkflowCategory,
} from "@cairn/contract/tracked-work";
import { decideMergeMove, deriveTrackedWork, type ItemEvidence } from "../src/tracked-work-state.ts";
import { TrackedWorkStore, type RefreshTicket, type StoredObservation } from "../src/tracked-work-store.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-05T10:00:00.000Z");
const iso = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();
const ref = (externalId: string, connectionId = "linear"): ExternalRef => ({ connectionId, externalId });
const prRef = (id: string): ExternalRef => ref(id, "github");
const projectRef = ref("project");
const repoA = ref("repo-a", "github");

const githubActor = { type: "integration", subType: "github" };
const mergeState = { id: "landed", category: "completed" } as const;
const mergeTarget = "waiting-for-release";
const githubChange = { toStateId: mergeState.id, at: T0, sourceActor: githubActor };

for (const [scenario, history, state, expected, expired, sentAt] of [
  ["GitHub set the current completed status at merge", [githubChange], mergeState, "write"],
  ["a newer unrelated history row does not hide the GitHub status change", [{ ...githubChange, at: T0 + 1, toStateId: null }, githubChange], mergeState, "write"],
  ["the ticket is already in the target", [{ ...githubChange, toStateId: mergeTarget }], { ...mergeState, id: mergeTarget }, "pending"],
  ["the target change came after the send", [{ ...githubChange, toStateId: mergeTarget }], { ...mergeState, id: mergeTarget }, "target", false, T0 - 1],
  ["the target change came before the send", [{ ...githubChange, toStateId: mergeTarget }], { ...mergeState, id: mergeTarget }, "pending", false, T0 + 1],
  ["the target was set before the merge", [{ ...githubChange, toStateId: mergeTarget, at: T0 - 1 }], { ...mergeState, id: mergeTarget }, "pending"],
  ["a person set the same completed status after GitHub", [githubChange, { ...githubChange, at: T0 + 1, sourceActor: null }], mergeState, "left"],
  ["an API caller set the completed status", [{ ...githubChange, sourceActor: { type: "oauthClient", subType: null } }], mergeState, "left"],
  ["the history has no status changes", [{ ...githubChange, toStateId: null }], mergeState, "pending"],
  ["GitHub changed the status before the merge", [{ ...githubChange, at: T0 - 1 }], mergeState, "pending"],
  ["GitHub changed the status before the merge and the wait expired", [{ ...githubChange, at: T0 - 1 }], mergeState, "left", true],
  ["the newest status change does not match the current state", [githubChange], { ...mergeState, id: "other" }, "pending"],
  ["GitHub set a status outside the completed category", [githubChange], { ...mergeState, category: "started" }, "left"],
  ["two newest status changes share a timestamp", [githubChange, { ...githubChange, sourceActor: null }], mergeState, "pending"],
] as const) {
  void test(`a merge move decides when ${scenario}`, () => {
    const decision = decideMergeMove(state, history, T0, mergeTarget, expired, sentAt);
    assert.equal(typeof decision === "object" ? decision.kind : decision, expected);
  });
}

void test("only unclear history becomes unknown when the merge wait ends", () => {
  const earlier = { ...githubChange, at: T0 - 1, sourceActor: null };
  assert.equal(decideMergeMove(mergeState, [earlier], T0, mergeTarget, true), "left");
  assert.equal(decideMergeMove({ ...mergeState, id: mergeTarget }, [{ ...earlier, toStateId: mergeTarget }], T0, mergeTarget, true), "target");
  assert.deepEqual(decideMergeMove({ ...mergeState, id: mergeTarget }, [{ ...githubChange, toStateId: mergeTarget }], T0, mergeTarget, false, T0 - 1), { kind: "target", at: T0 });
  assert.equal(decideMergeMove(mergeState, [], T0, mergeTarget, true), "cannot-tell");
  assert.equal(decideMergeMove(mergeState, [githubChange, { ...githubChange, sourceActor: null }], T0, mergeTarget, true), "cannot-tell");
});

const policy: DerivePolicy = {
  refreshIntervalMs: { project: HOUR, membership: HOUR },
  reviewStates: new Map([["team", new Set(["review"])]]),
};

type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type MergeSnapshot = StoredSnapshot<"merge">;

let nextSequence = 0;
/** A stored row as the store returns it; a failure keeps the prior row's confirmed and last good results. */
function row<Role extends EvidenceRole>(
  scope: ScopeFor<Role>,
  result: "failed" | "absent" | StoredSnapshot<Role>,
  at = 0,
  prior?: StoredObservation<Role>,
): StoredObservation<Role> {
  const times = { sequence: ++nextSequence, startedAt: iso(at), readAt: iso(at), sourceChangedAt: null };
  if (result === "failed") {
    return { scope, latest: { ...times, outcome: "failed", failure: "timed out" }, confirmed: prior?.confirmed ?? null, lastGood: prior?.lastGood ?? null };
  }
  if (result === "absent") {
    return { scope, latest: { ...times, outcome: "absent", failure: null }, confirmed: { ...times, outcome: "absent", snapshot: null }, lastGood: prior?.lastGood ?? null };
  }
  return { scope, latest: { ...times, outcome: "read", failure: null }, confirmed: { ...times, outcome: "read", snapshot: result }, lastGood: { ...times, snapshot: result } };
}
/** Read, then confirmed absent, then a failed attempt, as the store keeps them in one row. */
const readAbsentFailed = <Role extends EvidenceRole>(scope: ScopeFor<Role>, snapshot: StoredSnapshot<Role>): StoredObservation<Role> =>
  row(scope, "failed", 0, row(scope, "absent", 0, row(scope, snapshot)));

const projectSnapshot = { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work" };
const completionAt = (sequence: number): CompletionObservation => ({ sourceChangedAt: iso(-sequence), sequence, startedAt: iso(-sequence) });
function member(id: string, category: WorkflowCategory, options: { stateId?: string; teamId?: string; completion?: CompletionObservation; transitions?: Member["transitions"] } = {}): Member {
  const completion = category === "completed" ? options.completion ?? completionAt(1) : null;
  return {
    issueRef: ref(id), presence: "present", identifier: id, title: `Ship ${id}`, url: `https://linear.app/cairn/issue/${id}`,
    teamId: options.teamId ?? "team", workflowStateId: options.stateId ?? category, workflowStateName: options.stateId ?? category, category,
    priorityRank: null, transitions: options.transitions ?? [], blockedBy: [], sourceChangedAt: iso(-1), completedAt: completion?.sourceChangedAt ?? null, completion,
  };
}
const merged = (revision: string, repositoryRef = repoA): MergeSnapshot => ({ repositoryRef, state: "merged", deliveredRevision: revision });
const unmerged = (state: "open" | "closed-unmerged" | "superseded-unmerged"): MergeSnapshot => ({ repositoryRef: repoA, state });

type ScenarioMember = Member | { issueRef: ExternalRef; presence: "absent" };
type Scenario = Readonly<{
  abandoned?: boolean;
  project?: "read" | "absent" | "failed" | "none";
  membership?: readonly ScenarioMember[] | "absent" | "failed" | "none";
  readAt?: number;
  projectAt?: number;
  membershipAt?: number;
  /** The latest membership read failed after the listed members were read. */
  membershipFailed?: boolean;
  links?: Readonly<Record<string, readonly string[] | "failed">>;
  merges?: Readonly<Record<string, MergeSnapshot | "absent" | "failed">>;
  extra?: Partial<Record<"links" | "merges", ItemEvidence["links" | "merges"]>>;
}>;

const LINK_GENERATION = 5;
function completedMembers(scenario: Scenario): Member[] {
  const members: readonly ScenarioMember[] = typeof scenario.membership === "object" ? scenario.membership : [member("A", "completed")];
  return members.filter((candidate): candidate is Member => candidate.presence === "present" && candidate.category === "completed");
}
const mergeScope = (memberRef: ExternalRef, completion: CompletionObservation, linkGeneration = LINK_GENERATION): ScopeFor<"merge"> =>
  ({ role: "merge", memberRef, completion, linkGeneration });

/** Rows under the scopes the current reads require, unless a test adds others through `extra`. */
function evidence(scenario: Scenario): ItemEvidence {
  const at = scenario.readAt ?? 0;
  const project = scenario.project ?? "read";
  const membership = scenario.membership ?? [member("A", "completed")];
  const completed = completedMembers(scenario);
  const links = Object.entries(scenario.links ?? {}).map(([id, prs]) => {
    const owner = completed.find((candidate) => candidate.identifier === id);
    assert.ok(owner?.completion, `scenario links name completed member ${id}`);
    const snapshot = prs === "failed" ? "failed" : { links: prs.map((pr) => ({ prRef: prRef(pr), linkGeneration: LINK_GENERATION })) };
    return { subject: owner.issueRef, rows: [row({ role: "links", completion: owner.completion }, snapshot)] };
  });
  const merges = Object.entries(scenario.merges ?? {}).map(([pr, result]) => ({
    subject: prRef(pr),
    rows: completed.filter((linker) => {
      const listed = scenario.links?.[linker.identifier];
      return Array.isArray(listed) && listed.includes(pr);
    }).map((linker) => row(mergeScope(linker.issueRef, linker.completion!), result)),
  }));
  return {
    project: project === "none" ? [] : [row({ role: "project" }, project === "read" ? projectSnapshot : project, scenario.projectAt ?? at)],
    membership: membership === "none" ? [] : [membershipRow(membership, scenario.membershipAt ?? at, scenario.membershipFailed === true)],
    links: [...links, ...(scenario.extra?.links ?? []) as ItemEvidence["links"]],
    merges: [...merges, ...(scenario.extra?.merges ?? []) as ItemEvidence["merges"]],
  };
}

function membershipRow(membership: Exclude<Scenario["membership"], "none" | undefined>, at: number, failedAfter: boolean): StoredObservation<"membership"> {
  const read = row({ role: "membership" }, typeof membership === "object" ? { members: [...membership] } : membership, at);
  return failedAfter ? row({ role: "membership" }, "failed", at, read) : read;
}

const trackedItem = (abandoned = false): TrackedItem => ({
  projectRef, words: "Ship the board", tier: "now", doneCheck: { kind: "merged-prs" },
  itemId: "item-1", abandonment: abandoned ? { recordedAt: iso(0) } : null, registeredAt: iso(-HOUR), version: 3,
});
const deriveFrom = (stored: ItemEvidence, at = 0): DerivedResult => deriveTrackedWork({ item: trackedItem(), evidence: stored, evaluatedAt: T0 + at, policy });
function derive(scenario: Scenario, at = 0, derivePolicy = policy): DerivedResult {
  return deriveTrackedWork({ item: trackedItem(scenario.abandoned), evidence: evidence(scenario), evaluatedAt: T0 + at, policy: derivePolicy });
}
const requests = (result: DerivedResult): string[] => result.refreshRequests.map((request) => `${request.role} ${request.subject.externalId} ${request.reason}`);
const verdict = (result: DerivedResult): string => `${result.state} at ${result.decidedAtStep}`;
const codes = (result: DerivedResult): string[] => result.notes.map((note) => note.code);

type Case = readonly [string, Scenario | ItemEvidence, string, string[], number?];
function assertCases(cases: readonly Case[]): void {
  for (const [name, input, expected, expectedRequests, at = 0] of cases) {
    const result = "project" in input && Array.isArray(input.project) ? deriveFrom(input as ItemEvidence, at) : derive(input as Scenario, at);
    assert.deepEqual([verdict(result), requests(result)], [expected, expectedRequests], name);
  }
}

// Each expiry test reads its own role at 0 and the other required reads at 1, so only that role can be past its interval.
const done: Scenario = { links: { A: ["P1"] }, merges: { P1: merged("r1") }, readAt: 1 };

void test("a completed waiting status only overrides a Done delivery decision", () => {
  const pending = member("A", "completed", { stateId: "Queued for rollout" });
  const workflow = [row({ role: "workflow", repository: "example/project" }, { version: 1,
    postMerge: { onMerge: pending.workflowStateName, onDeploy: "Shipped" } })];
  const reads = (scenario: Scenario) => ({ ...evidence({ ...scenario, membership: [pending] }), workflow });
  const links = { A: ["P1"] };
  assertCases([
    ["unread links", reads({}), "in-review at 4", ["links A unread"]],
    ["no linked PRs", reads({ links: { A: [] } }), "in-progress at 4", []],
    ["unread merge", reads({ links }), "in-review at 5", ["merge P1 unread"]],
    ["missing PR", reads({ links, merges: { P1: "absent" } }), "missing at 5", []],
    ["open PR", reads({ links, merges: { P1: unmerged("open") } }), "in-review at 5", []],
    ["confirmed merge", reads(done), "in-progress at 5", []],
    ["same ticket without the workflow", evidence({ ...done, membership: [pending] }), "done at 5", []],
  ]);
});

void test("project reads and absences ask for a new read one millisecond past their interval and keep the state", () => {
  const absent: Scenario = { project: "absent", membership: "none", projectAt: 0, readAt: 1 };
  assertCases([
    ["a project read at exactly the interval is current", { ...done, projectAt: 0 }, "done at 5", [], HOUR],
    ["a project read one millisecond past it is stale and still decides", { ...done, projectAt: 0 }, "done at 5", ["project project stale"], HOUR + 1],
    ["a fresh project absence is Missing before membership is read", absent, "missing at 2", ["membership project unread"], HOUR],
    ["an expired project absence stays Missing and asks for a new read", absent, "missing at 2", ["project project stale", "membership project unread"], HOUR + 1],
  ]);
  assert.deepEqual(derive(absent, HOUR + 1).refreshRequests[0]?.scope, { role: "project" });
});

void test("membership reads and absences ask for a new read one millisecond past their interval and keep the state", () => {
  const absent: Scenario = { membership: "absent", membershipAt: 0, readAt: 1 };
  assertCases([
    ["a membership read at exactly the interval is current", { ...done, membershipAt: 0 }, "done at 5", [], HOUR],
    ["a membership read one millisecond past it is stale and still decides", { ...done, membershipAt: 0 }, "done at 5", ["membership project stale"], HOUR + 1],
    ["a fresh membership absence is Missing", absent, "missing at 2", [], HOUR],
    ["an expired membership absence stays Missing", absent, "missing at 2", ["membership project stale"], HOUR + 1],
    ["a readable empty membership is Not started at step 2", { membership: [] }, "not-started at 2", [], HOUR],
  ]);
});

void test("a failed or stale latest attempt never changes the state, and only a confirmed absence gives Missing", () => {
  const working: Scenario = { membership: [member("A", "started"), member("B", "completed")], links: { B: ["P1"] } };
  const pr = mergeScope(ref("A"), completionAt(1));
  assertCases([
    ["no project or membership read is Not read yet", { project: "none", membership: "none" }, "not-read-yet at 2", ["project project unread", "membership project unread"]],
    ["only failed reads are Not read yet", { project: "failed", membership: "failed" }, "not-read-yet at 2", ["project project failed", "membership project failed"]],
    ["a failed membership read after a good one keeps In progress", { ...working, membershipFailed: true }, "in-progress at 3", ["membership project failed"]],
    ["a failed link read while work is open asks for nothing", { ...working, links: { B: "failed" } }, "in-progress at 3", []],
    ["a project read, then absent, then failed is Missing", { ...evidence(done), project: [readAbsentFailed({ role: "project" }, projectSnapshot)] }, "missing at 2", ["project project failed"]],
    ["a PR read, then absent, then failed is Missing", { ...evidence(done), merges: [{ subject: prRef("P1"), rows: [readAbsentFailed(pr, merged("r1"))] }] }, "missing at 5", ["merge P1 failed"]],
    ["a failed merge read after a merged one keeps Done", { ...evidence(done), merges: [{ subject: prRef("P1"), rows: [row(pr, "failed", 0, row(pr, merged("r1")))] }] }, "done at 5", ["merge P1 failed"]],
  ]);
});

void test("Done needs a confirmed merge result for every linked PR, and an open PR keeps the item In review", () => {
  const recompleted = member("A", "completed", { completion: completionAt(7) });
  assertCases([
    ["an open PR is In review", { links: { A: ["P1"] }, merges: { P1: unmerged("open") } }, "in-review at 5", []],
    ["a closed unmerged PR alone is In progress", { links: { A: ["P1"] }, merges: { P1: unmerged("closed-unmerged") } }, "in-progress at 5", []],
    ["a superseded unmerged PR alone is In progress", { links: { A: ["P1"] }, merges: { P1: unmerged("superseded-unmerged") } }, "in-progress at 5", []],
    ["a merged PR is Done", { links: { A: ["P1"] }, merges: { P1: merged("r1") } }, "done at 5", []],
    ["a merged PR beside an open one is In review", { links: { A: ["P1", "P2"] }, merges: { P1: merged("r1"), P2: unmerged("open") } }, "in-review at 5", []],
    ["an unread merge is In review", { links: { A: ["P1"] } }, "in-review at 5", ["merge P1 unread"]],
    ["a failed first merge read is In review", { links: { A: ["P1"] }, merges: { P1: "failed" } }, "in-review at 5", ["merge P1 failed"]],
    ["unread links for a recompleted member are In review", { membership: [recompleted], extra: { links: [{ subject: ref("A"), rows: [row({ role: "links", completion: completionAt(1) }, { links: [] })] }] } }, "in-review at 4", ["links A stale"]],
  ]);
});

void test("a shared PR needs an agreeing confirmed result from every linking member", () => {
  const memberA = member("A", "completed", { completion: completionAt(1) });
  const memberB = member("B", "completed", { completion: completionAt(2) });
  const shared: Scenario = { membership: [memberA, memberB], links: { A: ["P1"], B: ["P1"] } };
  const withRows = (...rows: StoredObservation<"merge">[]): Scenario => ({ ...shared, extra: { merges: [{ subject: prRef("P1"), rows }] } });
  const forA = row(mergeScope(memberA.issueRef, completionAt(1)), merged("r1"));
  const cases: readonly Case[] = [
    ["member B with no row of its own is In review", withRows(forA), "in-review at 5", ["merge P1 unread"]],
    ["member B with only an older scope is In review", withRows(forA, row(mergeScope(memberB.issueRef, completionAt(2), 1), merged("r1"))), "in-review at 5", ["merge P1 stale"]],
    ["two merged rows with different revisions disagree", withRows(forA, row(mergeScope(memberB.issueRef, completionAt(2)), merged("r2"))), "in-review at 5", ["merge P1 inconsistent", "merge P1 inconsistent"]],
    ["a present row beside an absent one disagrees", withRows(forA, row(mergeScope(memberB.issueRef, completionAt(2)), "absent")), "in-review at 5", ["merge P1 inconsistent", "merge P1 inconsistent"]],
    ["agreeing confirmed rows are Done", { ...shared, merges: { P1: merged("r1") } }, "done at 5", []],
  ];
  assertCases(cases);
  const disagreement = derive(cases[2]![1] as Scenario);
  assert.deepEqual(new Set(disagreement.refreshRequests.map((request) => request.scope.role === "merge" ? request.scope.memberRef.externalId : "")), new Set(["A", "B"]));
});

void test("spec scenarios decide state at the right step", () => {
  const backToUnstarted = [{ fromStateId: "doing", fromCategory: "started" as const, toStateId: "todo", toCategory: "unstarted" as const, changedAt: iso(-1) }];
  assertCases([
    ["every member canceled is Abandoned with no PR reads", { membership: [member("A", "canceled")] }, "abandoned at 3", []],
    ["an unmapped team in a started state is In progress", { membership: [member("A", "started", { teamId: "other" })] }, "in-progress at 3", []],
    ["an open member in mapped review is In review", { membership: [member("A", "started", { stateId: "review" }), member("B", "unstarted")] }, "in-review at 3", []],
    ["a move from started back to unstarted is recorded progress", { membership: [member("A", "unstarted", { transitions: backToUnstarted }), member("B", "unstarted")] }, "in-progress at 3", []],
    ["a merge row from before a re-added link is In review", { links: { A: ["P1"] }, extra: { merges: [{ subject: prRef("P1"), rows: [
      row(mergeScope(ref("A"), completionAt(1), 1), unmerged("closed-unmerged")),
    ] }] } }, "in-review at 5", ["merge P1 stale"]],
    ["a dangling link is Missing", { links: { A: ["P1"] }, merges: { P1: "absent" } }, "missing at 5", []],
    ["a failed merge read beside a dangling link is Missing", { links: { A: ["P1", "P2"] }, merges: { P1: "absent", P2: "failed" } }, "missing at 5", ["merge P2 failed"]],
    ["a merged replacement of a superseded PR is Done", { links: { A: ["P1", "P2"] }, merges: { P1: unmerged("superseded-unmerged"), P2: merged("r2") } }, "done at 5", []],
    ["a listed member confirmed absent is Missing", { membership: [member("A", "started"), { issueRef: ref("B"), presence: "absent" }] }, "missing at 2", []],
    ["a canceled member's merged PR adds nothing to the done check", { membership: [member("A", "completed"), member("B", "canceled")], links: { A: [] }, extra: {
      links: [{ subject: ref("B"), rows: [row({ role: "links", completion: completionAt(9) }, { links: [{ prRef: prRef("P9"), linkGeneration: 1 }] })] }],
      merges: [{ subject: prRef("P9"), rows: [row(mergeScope(ref("B"), completionAt(9), 1), merged("r9"))] }],
    } }, "done at 4", []],
    ["an abandoned item asks for no reads", { abandoned: true, project: "failed", links: { A: ["P1"] }, merges: { P1: "failed" } }, "abandoned at 1", []],
  ]);
});

void test("evidence notes follow the newest authoritative read of each subject, whatever its scope", () => {
  const memberA = member("A", "completed");
  const memberB = member("B", "completed", { completion: completionAt(2) });
  const linkScope: ScopeFor<"links"> = { role: "links", completion: memberA.completion! };
  const scopeOf = (owner: Member): ScopeFor<"merge"> => mergeScope(owner.issueRef, owner.completion!);
  const listsP1 = row(linkScope, { links: [{ prRef: prRef("P1"), linkGeneration: LINK_GENERATION }] });
  const absentP1 = row(scopeOf(memberA), "absent");
  const stored = (links: StoredObservation<"links">, merges: readonly StoredObservation<"merge">[]): Scenario => ({
    extra: { links: [{ subject: memberA.issueRef, rows: [links] }], merges: [{ subject: prRef("P1"), rows: merges }] },
  });
  const shared = (first: StoredObservation<"merge">, second: StoredObservation<"merge">): Scenario => ({
    membership: [memberA, memberB], links: { A: ["P1"], B: ["P1"] }, extra: { merges: [{ subject: prRef("P1"), rows: [first, second] }] },
  });
  const cases: readonly [string, Scenario, string, string[]][] = [
    ["a dangling link shows Linked PR missing", { links: { A: ["P1"] }, merges: { P1: "absent" } }, "missing at 5", ["linked-pr-missing"]],
    ["a failed merge read beside a dangling link keeps its note", { links: { A: ["P1", "P2"] }, merges: { P1: "absent", P2: "failed" } }, "missing at 5", ["linked-pr-missing"]],
    ["a failed merge retry keeps Linked PR missing", stored(listsP1, [row(scopeOf(memberA), "failed", 0, absentP1)]), "missing at 5", ["linked-pr-missing"]],
    ["a failed link retry keeps Linked PR missing", stored(row(linkScope, "failed", 0, listsP1), [absentP1]), "missing at 5", ["linked-pr-missing"]],
    ["a link read without the PR clears Linked PR missing", stored(row(linkScope, { links: [] }), [absentP1]), "done at 4", []],
    ["a shared PR's newer absence shows Linked PR missing", shared(row(scopeOf(memberA), merged("r1")), row(scopeOf(memberB), "absent")), "in-review at 5", ["linked-pr-missing"]],
    ["a shared PR's newer read clears it", shared(row(scopeOf(memberB), "absent"), row(scopeOf(memberA), merged("r1"))), "in-review at 5", []],
    ["a canceled member's merged PR adds no note", { membership: [memberA, member("C", "canceled")], links: { A: [] }, extra: {
      links: [{ subject: ref("C"), rows: [row({ role: "links", completion: completionAt(9) }, { links: [{ prRef: prRef("P9"), linkGeneration: 1 }] })] }],
      merges: [{ subject: prRef("P9"), rows: [row(mergeScope(ref("C"), completionAt(9), 1), merged("r9"))] }],
    } }, "done at 4", []],
  ];
  for (const [name, scenario, expected, expectedNotes] of cases) {
    const result = derive(scenario);
    assert.deepEqual([verdict(result), codes(result)], [expected, expectedNotes], name);
  }
});

const named = (id: string, teamId: string, stateId: string, workflowStateName: string, category: WorkflowCategory = "started"): Member =>
  ({ ...member(id, category, { teamId, stateId }), workflowStateName });

void test("CAI-5907: a team with no review-state entry and an open member in \"In Review\" derives in-review and raises no review-state-not-set note", () => {
  const result = derive({ membership: [named("A", "other", "s-review", "In Review")] }, 0, { ...policy, reviewStates: new Map() });
  assert.deepEqual([verdict(result), codes(result)], ["in-review at 3", []]);
});

void test("CAI-5907: the same with the state named \" IN REVIEW \" (case and spacing) derives in-review", () => {
  assert.equal(verdict(derive({ membership: [named("A", "other", "s-review", " IN REVIEW ")] })), "in-review at 3");
});

void test("CAI-5907: a team with an explicit entry ignores the name: a member in a state named \"In Review\" whose ID is not listed is not in review", () => {
  assert.equal(verdict(derive({ membership: [named("A", "team", "s-review", "In Review")] })), "in-progress at 3");
});

void test("CAI-5907: on a team with no entry, a member in another state is not in review, a canceled member in \"In Review\" adds no progress, and no review-state-not-set note is raised", () => {
  const result = derive({ membership: [named("A", "other", "s-doing", "In Progress")] });
  const canceled = derive({ membership: [member("A", "unstarted", { teamId: "other" }), named("B", "other", "s-review", "In Review", "canceled")] });
  assert.deepEqual([verdict(result), codes(result), verdict(canceled), codes(canceled)], ["in-progress at 3", [], "not-started at 3", []]);
});

void test("CAI-5910: on a team with no entry, an unstarted member whose only progress is an earlier move into a state named \"In Review\" rolls up as in-progress, and not-started with the names nulled", () => {
  const into = { fromStateId: "s-todo", fromCategory: "unstarted", fromStateName: "Todo", toStateId: "s-review", toCategory: "unstarted", toStateName: "In Review", changedAt: iso(-3) } as const;
  const back = { fromStateId: "s-review", fromCategory: "unstarted", fromStateName: "In Review", toStateId: "s-todo", toCategory: "unstarted", toStateName: "Todo", changedAt: iso(-2) } as const;
  const rolled = (transitions: Member["transitions"]) => verdict(derive({ membership: [member("A", "unstarted", { teamId: "other", stateId: "s-todo", transitions })] }));
  const nulled = [into, back].map((transition) => ({ ...transition, fromStateName: null, toStateName: null }));
  assert.deepEqual([rolled([into, back]), rolled(nulled)], ["in-progress at 3", "not-started at 3"]);
});

// The reference model below answers from the generated history and the host's own observation order, never from rows.

type ModelRead = {
  role: EvidenceRole;
  subject: string;
  memberRef: string | null;
  scope: string;
  sequence: number;
  startedAt: string;
  beganAt: number;
  committedAt: number | null;
  outcome: "read" | "absent" | "failed";
  data: unknown;
};
type WorldMember = { stateId: string; inProject: boolean; lost: boolean; completedAt: string | null; changedAt: string; transitions: Member["transitions"]; everLinked: boolean };
type World = {
  members: Map<string, WorldMember>;
  links: Map<string, Set<string>>;
  prs: Map<string, MergeSnapshot>;
  revisions: Map<string, number>;
};
type SourceMember = Extract<SourceSnapshot<"membership">["members"][number], { presence: "present" }>;

const STATE_CATEGORY = new Map<string, WorkflowCategory>([
  ["backlog", "backlog"], ["todo", "unstarted"], ["doing", "started"], ["review", "started"], ["done", "completed"], ["dropped", "canceled"],
]);
const MEMBER_TEAM = new Map([["M1", "team"], ["M2", "team"], ["M3", "other"]]);
const PR_REPO = new Map([["P1", "repo-a"], ["P2", "repo-a"], ["P3", "repo-b"]]);
const MEMBER_IDS = [...MEMBER_TEAM.keys()];
const PR_IDS = [...PR_REPO.keys(), "P4"];
const LONG = 1e12;
const modelPolicy: DerivePolicy = { ...policy, refreshIntervalMs: { project: LONG, membership: LONG } };

type ReadRole = Exclude<EvidenceRole, "deploy">;
type Event =
  | { kind: "move"; member: number; to: string }
  | { kind: "join"; member: number }
  | { kind: "leave"; member: number }
  | { kind: "lose"; member: number }
  | { kind: "find"; member: number }
  | { kind: "link"; member: number; pr: number }
  | { kind: "unlink"; member: number; pr: number }
  | { kind: "merge" | "close"; pr: number }
  | { kind: "abandon"; on: boolean }
  | { kind: "read" | "begin"; role: ReadRole | "request"; pick: number; fail: boolean }
  | { kind: "commit"; which: number; fail: boolean }
  | { kind: "sweep" };

const readRole = fc.constantFrom<ReadRole | "request">("request", "request", "request", "membership", "links", "merge", "project");
const eventArbitrary: fc.Arbitrary<Event> = fc.oneof(
  { weight: 9, arbitrary: fc.record({ kind: fc.constant("read" as const), role: readRole, pick: fc.nat(8), fail: fc.nat(4).map((roll) => roll === 0) }) },
  { weight: 7, arbitrary: fc.record({ kind: fc.constant("move" as const), member: fc.nat(2), to: fc.constantFrom("done", "done", "done", "doing", "review", "todo", "dropped") }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("join" as const, "leave" as const, "lose" as const, "find" as const), member: fc.nat(2) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("link" as const, "link" as const, "unlink" as const), member: fc.nat(2), pr: fc.nat(3) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("merge" as const, "merge" as const, "close" as const), pr: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("abandon" as const), on: fc.nat(7).map((roll) => roll === 0) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("begin" as const), role: readRole, pick: fc.nat(8), fail: fc.constant(false) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("commit" as const), which: fc.nat(3), fail: fc.nat(4).map((roll) => roll === 0) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "sweep" as const }) },
);

type Start = { states: readonly string[]; links: readonly (readonly number[])[]; merged: readonly boolean[] };
type Pending = { ticket: RefreshTicket<EvidenceRole>; entry: ModelRead };

/** Drives the real store the way the host loop would, choosing reads from current scopes and the reducer's requests. */
class Harness {
  readonly store: TrackedWorkStore;
  readonly itemId: string;
  readonly log: ModelRead[] = [];
  readonly pending: Pending[] = [];
  readonly world: World = {
    members: new Map(),
    links: new Map(MEMBER_IDS.map((id) => [id, new Set<string>()])),
    prs: new Map([...PR_REPO].map(([id, repo]) => [id, { repositoryRef: ref(repo, "github"), state: "open" }])),
    revisions: new Map(),
  };
  tick = 0;

  constructor(start: Start) {
    MEMBER_IDS.forEach((id, index) => {
      const linked = start.links[index]!.map((pr) => PR_IDS[pr]!);
      const stateId = start.states[index] === "dropped" && linked.length > 0 ? "done" : start.states[index]!;
      this.world.members.set(id, { stateId, inProject: id !== "M3", lost: false, completedAt: stateId === "done" ? iso(0) : null, changedAt: iso(0), transitions: [], everLinked: linked.length > 0 });
      this.world.links.set(id, new Set(linked));
    });
    start.merged.forEach((merge, pr) => {
      if (merge) this.apply({ kind: "merge", pr });
    });
    this.tick = 0;
    const opened = TrackedWorkStore.open(join(tmpdir(), "tracked-work-model", "memory.sqlite"), {
      databaseFactory: () => new DatabaseSync(":memory:"),
      now: () => new Date(T0),
    });
    assert.equal(opened.kind, "opened");
    this.store = opened.store;
    const registered = this.store.register({ projectRef, words: "Model", tier: "now", doneCheck: { kind: "merged-prs" } });
    assert.equal(registered.kind, "registered");
    this.itemId = registered.itemId;
  }

  now(): string {
    return iso(this.tick * 60_000);
  }

  evidence(order: "forward" | "reversed"): ItemEvidence {
    const arrange = <Value,>(values: readonly Value[]): Value[] => order === "forward" ? [...values] : [...values].reverse();
    return {
      project: arrange(this.store.listObservations("project", projectRef)),
      membership: arrange(this.store.listObservations("membership", projectRef)),
      links: arrange(MEMBER_IDS.map((id) => ({ subject: ref(id), rows: arrange(this.store.listObservations("links", ref(id))) }))),
      merges: arrange(PR_IDS.map((id) => ({ subject: prRef(id), rows: arrange(this.store.listObservations("merge", prRef(id))) }))),
    };
  }

  derive(): DerivedResult {
    const item = this.store.item(this.itemId)!;
    const input = { item, evaluatedAt: T0 + this.tick * 60_000, policy: modelPolicy };
    const result = deriveTrackedWork({ ...input, evidence: this.evidence("forward") });
    assert.deepEqual(deriveTrackedWork({ ...input, evidence: this.evidence("reversed") }), result, "input order changes the result");
    return result;
  }

  begin(subject: ExternalRef, scope: RefreshScope): Pending {
    this.tick += 1;
    const begun = this.store.beginRefresh(subject, scope, this.now());
    assert.equal(begun.kind, "begun");
    const entry: ModelRead = {
      role: scope.role, subject: subject.externalId, memberRef: scope.role === "merge" ? scope.memberRef.externalId : null, scope: scopeKey(scope),
      sequence: begun.ticket.sequence, startedAt: begun.ticket.startedAt, beganAt: this.tick, committedAt: null, outcome: "failed", data: null,
    };
    this.log.push(entry);
    return { ticket: begun.ticket, entry };
  }

  commit({ ticket, entry }: Pending, fail: boolean): void {
    this.tick += 1;
    const readAt = this.now();
    const snapshot = fail ? null : this.observe(ticket);
    const result = snapshot === null
      ? { outcome: "failed" as const, failure: "timed out", readAt }
      : snapshot === "absent" ? { outcome: "absent" as const, readAt, sourceChangedAt: null } : { outcome: "read" as const, snapshot, readAt, sourceChangedAt: null };
    this.store.commitRefresh(ticket, result);
    Object.assign(entry, { committedAt: this.tick, outcome: result.outcome, data: snapshot === "absent" ? null : snapshot });
  }

  /** Current scopes as the host loop names them from confirmed rows, plus the reducer's requests. */
  candidates(result: DerivedResult): { subject: ExternalRef; scope: RefreshScope }[] {
    const membership = this.store.readObservation(projectRef, { role: "membership" });
    const listed = "confirmed" in membership ? membership.confirmed?.snapshot?.members ?? [] : [];
    const current = listed.flatMap((entry) => entry.presence === "present" && entry.completion !== null ? [{ issueRef: entry.issueRef, completion: entry.completion }] : [])
      .flatMap(({ issueRef, completion }): { subject: ExternalRef; scope: RefreshScope }[] => {
        const links = this.store.readObservation(issueRef, { role: "links", completion });
        const prs = "confirmed" in links ? links.confirmed?.snapshot?.links ?? [] : [];
        return [{ subject: issueRef, scope: { role: "links", completion } },
          ...prs.map((link) => ({ subject: link.prRef, scope: mergeScope(issueRef, completion, link.linkGeneration) }))];
      });
    const all = [
      { subject: projectRef, scope: { role: "project" } as RefreshScope },
      { subject: projectRef, scope: { role: "membership" } as RefreshScope },
      ...result.refreshRequests,
      ...current,
    ];
    return [...new Map(all.map((entry) => [`${entry.subject.externalId} ${scopeKey(entry.scope)}`, entry])).values()];
  }

  observe(ticket: RefreshTicket<EvidenceRole>): SourceSnapshot<EvidenceRole> | "absent" {
    const { world } = this;
    switch (ticket.scope.role) {
      case "project":
        return projectSnapshot;
      case "membership":
        return { members: [...world.members].filter(([, entry]) => entry.inProject).map(([id, entry]): ListedMember => entry.lost ? { issueRef: ref(id), presence: "absent" } : ({
          issueRef: ref(id), presence: "present" as const, identifier: id, title: `Ship ${id}`, url: `https://linear.app/cairn/issue/${id}`,
          teamId: MEMBER_TEAM.get(id)!, workflowStateId: entry.stateId, workflowStateName: entry.stateId,
          category: STATE_CATEGORY.get(entry.stateId)!, priorityRank: null, transitions: entry.transitions, blockedBy: [],
          sourceChangedAt: entry.changedAt, completedAt: entry.completedAt,
        })) };
      case "links":
        return { links: [...world.links.get(ticket.subject.externalId)!].sort().map((id) => ({ prRef: prRef(id) })) };
      case "merge":
        return world.prs.get(ticket.subject.externalId) ?? "absent";
      case "deploy":
        throw new Error("The model never reads deploy evidence");
    }
  }

  apply(event: Event): void {
    switch (event.kind) {
      case "read":
      case "begin":
        return this.readEvent(event);
      case "sweep":
        // The host asks with scopes from an evaluation taken just before each read, as the model assumes.
        for (let index = 0, options = this.candidates(this.derive()); index < options.length; index += 1, options = this.candidates(this.derive())) {
          this.commit(this.begin(options[index]!.subject, options[index]!.scope), false);
        }
        return;
      case "commit":
        if (this.pending.length > 0) this.commit(this.pending.splice(event.which % this.pending.length, 1)[0]!, event.fail);
        return;
      case "abandon":
        this.tick += 1;
        this.store.updateInputs(this.itemId, this.store.item(this.itemId)!.version, { abandoned: event.on });
        return;
      case "merge":
      case "close":
        this.tick += 1;
        return this.prEvent(event.kind, PR_IDS[event.pr]!);
      default:
        this.tick += 1;
        return this.memberEvent(event, this.world.members.get(MEMBER_IDS[event.member]!)!, MEMBER_IDS[event.member]!);
    }
  }

  readEvent(event: Extract<Event, { kind: "read" | "begin" }>): void {
    const result = this.derive();
    const options = event.role === "request" ? result.refreshRequests : this.candidates(result).filter((entry) => entry.scope.role === event.role);
    const fallback = options.length > 0 ? options : this.candidates(result);
    const chosen = fallback[event.pick % fallback.length]!;
    const pending = this.begin(chosen.subject, chosen.scope);
    if (event.kind === "read") this.commit(pending, event.fail);
    else this.pending.push(pending);
  }

  prEvent(kind: "merge" | "close", id: string): void {
    const current = this.world.prs.get(id)!;
    if (current.state !== "open") return;
    if (kind === "close") return void this.world.prs.set(id, { ...current, state: "closed-unmerged" });
    const repo = current.repositoryRef.externalId;
    const revision = (this.world.revisions.get(repo) ?? 0) + 1;
    this.world.revisions.set(repo, revision);
    this.world.prs.set(id, { repositoryRef: current.repositoryRef, state: "merged", deliveredRevision: `${repo}@${revision}` });
  }

  memberEvent(event: Extract<Event, { member: number }>, entry: WorldMember, id: string): void {
    const at = this.now();
    if (event.kind === "move") {
      if (entry.stateId === event.to || (event.to === "dropped" && entry.everLinked)) return;
      const change = { fromStateId: entry.stateId, fromCategory: STATE_CATEGORY.get(entry.stateId)!, toStateId: event.to, toCategory: STATE_CATEGORY.get(event.to)!, changedAt: at };
      Object.assign(entry, { transitions: [...entry.transitions, change], stateId: event.to, completedAt: event.to === "done" ? at : null, changedAt: at });
    } else if (event.kind === "join" || event.kind === "leave") entry.inProject = event.kind === "join";
    else if (event.kind === "lose" || event.kind === "find") entry.lost = event.kind === "lose";
    else if (event.kind === "unlink") this.world.links.get(id)!.delete(PR_IDS[event.pr]!);
    else if (STATE_CATEGORY.get(entry.stateId) !== "canceled") {
      this.world.links.get(id)!.add(PR_IDS[event.pr]!);
      entry.everLinked = true;
    }
  }
}

/** Rows keep the highest sequence committed so far, so a slower read that started earlier never replaces a newer one. */
function accepted(reads: readonly ModelRead[]): ModelRead[] {
  const kept: ModelRead[] = [];
  for (const read of [...reads].filter((entry) => entry.committedAt !== null).sort((left, right) => left.committedAt! - right.committedAt!)) {
    if (read.sequence > (kept.at(-1)?.sequence ?? 0)) kept.push(read);
  }
  return kept;
}

type Reason = "unread" | "stale" | "failed";
/** The newest accepted read that was not a failure decides; the newest accepted attempt decides whether to ask again. */
function outcomeOf(group: readonly ModelRead[], anyForSubject: boolean): { reason: Reason | null; confirmed: ModelRead | null } {
  const kept = accepted(group);
  const latest = kept.at(-1) ?? null;
  const confirmed = kept.filter((read) => read.outcome !== "failed").at(-1) ?? null;
  return { reason: latest === null ? (anyForSubject ? "stale" : "unread") : latest.outcome === "failed" ? "failed" : null, confirmed };
}

type Stamp = { completion: CompletionObservation; observedAt: number };
type Expected = { state: TrackedState; step: number; requests: string[]; notes: string[] };
type Reads = (role: EvidenceRole, subject?: string) => ModelRead[];
type LinkState = { id: string; stamp: Stamp; reason: Reason | null; confirmed: ModelRead | null; prs: { id: string; generation: number; observedAt: number }[] };
type PrState = { kind: "pending" | "absent" | "open" | "closed" | "merged"; requests: string[] };
type ListedMember = SourceSnapshot<"membership">["members"][number];

const requestKey = (role: EvidenceRole, subject: ExternalRef, scope: RefreshScope, reason: string): string => JSON.stringify([role, subject, scopeKey(scope), reason]);
const closedCategory = (category: WorkflowCategory | null): boolean => category === "completed" || category === "canceled";
const workedOn = (category: WorkflowCategory | null): boolean => category === "started" || category === "completed";

/** When the host first saw each member's current completion: the membership read that observed it, and when it committed. */
function completionStamps(membershipReads: readonly ModelRead[]): Map<string, Stamp> {
  const stamps = new Map<string, Stamp>();
  let previous = new Map<string, string | null>();
  for (const read of accepted(membershipReads).filter((entry) => entry.outcome === "read")) {
    const members = (read.data as { members: ListedMember[] }).members
      .map((entry) => ({ id: entry.issueRef.externalId, completedAt: entry.presence === "present" ? entry.completedAt : null }));
    for (const entry of members) {
      if (entry.completedAt === null) stamps.delete(entry.id);
      else if (previous.get(entry.id) !== entry.completedAt || !stamps.has(entry.id)) {
        stamps.set(entry.id, { completion: { sourceChangedAt: entry.completedAt, sequence: read.sequence, startedAt: read.startedAt }, observedAt: read.committedAt! });
      }
    }
    for (const id of stamps.keys()) if (!members.some((entry) => entry.id === id)) stamps.delete(id);
    previous = new Map(members.map((entry) => [entry.id, entry.completedAt]));
  }
  return stamps;
}

/** A link read counts only if it began after the host saw the completion; a PR's link holds from the read that first listed it. */
function linkState(of: Reads, id: string, stamp: Stamp): LinkState {
  const group = of("links", id).filter((read) => read.beganAt > stamp.observedAt);
  const firstListed = new Map<string, { generation: number; observedAt: number }>();
  let listed = new Set<string>();
  for (const read of accepted(group).filter((candidate) => candidate.outcome === "read")) {
    const now = new Set((read.data as { links: { prRef: ExternalRef }[] }).links.map((link) => link.prRef.externalId));
    for (const pr of now) if (!listed.has(pr)) firstListed.set(pr, { generation: read.sequence, observedAt: read.committedAt! });
    listed = now;
  }
  const { reason, confirmed } = outcomeOf(group, of("links", id).some((read) => read.committedAt !== null));
  return { id, stamp, reason, confirmed, prs: confirmed?.outcome === "read" ? [...listed].map((pr) => ({ id: pr, ...firstListed.get(pr)! })) : [] };
}

/** A merge read counts for a member only if it began after that member's current link to the PR was seen. */
function prState(of: Reads, links: readonly LinkState[], id: string): PrState {
  const perMember = links.flatMap((link) => link.prs.filter((pr) => pr.id === id).map((pr) => {
    const forMember = of("merge", id).filter((read) => read.memberRef === link.id);
    const scope: RefreshScope = { role: "merge", memberRef: ref(link.id), completion: link.stamp.completion, linkGeneration: pr.generation };
    return { scope, ...outcomeOf(forMember.filter((read) => read.beganAt > pr.observedAt), forMember.some((read) => read.committedAt !== null)) };
  }));
  const requests = perMember.flatMap((check) => check.reason === null ? [] : [requestKey("merge", prRef(id), check.scope, check.reason)]);
  if (perMember.some((check) => check.confirmed === null)) return { kind: "pending", requests };
  const seen = new Set(perMember.map((check) => check.confirmed!.outcome === "absent" ? "absent" : JSON.stringify(check.confirmed!.data)));
  if (seen.size > 1) return { kind: "pending", requests: perMember.map((check) => requestKey("merge", prRef(id), check.scope, "inconsistent")) };
  const snapshot = perMember[0]!.confirmed!.outcome === "absent" ? null : perMember[0]!.confirmed!.data as MergeSnapshot;
  return { kind: snapshot === null ? "absent" : snapshot.state === "open" || snapshot.state === "merged" ? snapshot.state : "closed", requests };
}

/** Membership, links and merges as the latest confirmed reads see them. */
function walk(of: Reads) {
  const membership = outcomeOf(of("membership"), false);
  const listed = membership.confirmed?.outcome === "read" ? (membership.confirmed.data as { members: ListedMember[] }).members : [];
  const members = listed.filter((entry): entry is SourceMember => entry.presence === "present");
  const stamps = completionStamps(of("membership"));
  const completed = members.filter((entry) => entry.category === "completed");
  const links = completed.map((entry) => linkState(of, entry.issueRef.externalId, stamps.get(entry.issueRef.externalId)!));
  const prIds = [...new Set(links.flatMap((link) => link.prs.map((pr) => pr.id)))];
  return { membership, listed, members, completed, links, verdicts: prIds.map((id) => prState(of, links, id)) };
}

/** What the store keeps as a subject's newest confirmed result: the highest sequence any scope accepted without failing. */
function newestConfirmedRead(reads: readonly ModelRead[]): ModelRead | null {
  const scopes = new Map<string, ModelRead[]>();
  for (const read of reads) scopes.set(read.scope, [...(scopes.get(read.scope) ?? []), read]);
  const kept = [...scopes.values()].flatMap(accepted).filter((read) => read.outcome !== "failed");
  return kept.sort((left, right) => left.sequence - right.sequence).at(-1) ?? null;
}

/** Notes come from each subject's newest confirmed result in any scope, never the scope that decides state. */
function modelNotes(of: Reads): string[] {
  const listed = (newestConfirmedRead(of("membership"))?.data as { members: ListedMember[] } | null)?.members ?? [];
  const members = listed.filter((entry): entry is SourceMember => entry.presence === "present");
  const notes: string[] = [];
  const linkReads = members.filter((entry) => entry.category === "completed").map((entry) => newestConfirmedRead(of("links", entry.issueRef.externalId)));
  const prIds = [...new Set(linkReads.flatMap((read) => read?.outcome === "read" ? (read.data as { links: { prRef: ExternalRef }[] }).links.map((link) => link.prRef.externalId) : []))];
  notes.push(...prIds.filter((id) => newestConfirmedRead(of("merge", id))?.outcome === "absent").map((id) => `linked-pr-missing ${id}`));
  return notes.sort();
}

/** The tasks.md table, from the history alone: when the host first saw each completion and link, and what each read saw. */
function model(log: readonly ModelRead[], abandoned: boolean): Expected {
  const of: Reads = (role, subject) => log.filter((read) => read.role === role && (subject === undefined || read.subject === subject));
  const project = outcomeOf(of("project"), false);
  const { membership, listed, members, completed, links, verdicts } = walk(of);
  const linear = [project, membership];

  const open = members.filter((entry) => !closedCategory(entry.category));
  const progressed = members.some((entry) => workedOn(entry.category) || entry.transitions.some((change) =>
    workedOn(change.toCategory) || workedOn(change.fromCategory) || (closedCategory(change.fromCategory) && !closedCategory(change.toCategory))));
  const asked: Record<2 | 4 | 5, string[]> = {
    2: [["project", project.reason], ["membership", membership.reason]].flatMap(([role, reason]) => reason ? [requestKey(role as EvidenceRole, projectRef, { role } as RefreshScope, reason)] : []),
    4: links.flatMap((link) => link.reason === null ? [] : [requestKey("links", ref(link.id), { role: "links", completion: link.stamp.completion }, link.reason)]),
    5: verdicts.flatMap((pr) => pr.requests),
  };
  const table: readonly { step: number; applies: () => boolean; state: TrackedState }[] = [
    { step: 1, applies: () => abandoned, state: "abandoned" },
    { step: 2, applies: () => linear.some((read) => read.confirmed?.outcome === "absent"), state: "missing" },
    { step: 2, applies: () => linear.some((read) => read.confirmed === null), state: "not-read-yet" },
    { step: 2, applies: () => listed.length > members.length, state: "missing" },
    { step: 2, applies: () => members.length === 0, state: "not-started" },
    { step: 3, applies: () => open.some((entry) => entry.teamId === "team" && entry.workflowStateId === "review"), state: "in-review" },
    { step: 3, applies: () => open.length > 0 && progressed, state: "in-progress" },
    { step: 3, applies: () => open.length > 0, state: "not-started" },
    { step: 3, applies: () => completed.length === 0, state: "abandoned" },
    { step: 4, applies: () => links.some((link) => link.confirmed?.outcome === "absent"), state: "missing" },
    { step: 4, applies: () => links.some((link) => link.confirmed === null), state: "in-review" },
    { step: 4, applies: () => verdicts.length === 0, state: "done" },
    { step: 5, applies: () => verdicts.some((pr) => pr.kind === "absent"), state: "missing" },
    { step: 5, applies: () => verdicts.every((pr) => pr.kind === "closed"), state: "in-progress" },
    { step: 5, applies: () => verdicts.some((pr) => pr.kind !== "closed" && pr.kind !== "merged"), state: "in-review" },
    { step: 5, applies: () => true, state: "done" },
  ];
  const decided = table.find((candidate) => candidate.applies())!;
  const requests = ([2, 4, 5] as const).filter((step) => step <= decided.step && decided.step > 1).flatMap((step) => asked[step]);
  return { state: decided.state, step: decided.step, requests: [...new Set(requests)].sort(), notes: modelNotes(of) };
}

function actual(result: DerivedResult): Expected {
  return {
    state: result.state,
    step: result.decidedAtStep,
    requests: result.refreshRequests.map((entry) => JSON.stringify([entry.role, entry.subject, scopeKey(entry.scope), entry.reason])).sort(),
    notes: result.notes.map((note) => `${note.code} ${("issueRef" in note ? note.issueRef : note.prRef).externalId}`).sort(),
  };
}

function check(harness: Harness): DerivedResult {
  const result = harness.derive();
  const item = harness.store.item(harness.itemId)!;
  assert.deepEqual(actual(result), model(harness.log, item.abandonment !== null));
  return result;
}

const read = (role: ReadRole | "request", pick = 0): Event => ({ kind: "read", role, pick, fail: false });
const backlog: Start = { states: ["backlog", "backlog", "backlog"], links: [[], [], []], merged: [false, false, false] };
const completeM1: Event[] = [{ kind: "move", member: 0, to: "done" }, { kind: "move", member: 1, to: "dropped" }, read("membership")];
const bothDone: Event[] = [{ kind: "move", member: 0, to: "done" }, { kind: "move", member: 1, to: "done" }, { kind: "link", member: 0, pr: 0 }];
const fixedHistories: [Start, Event[]][] = [
  // The fixed red control: a linked PR that is still open keeps the item In review until a merge read sees it merged.
  [backlog, [...completeM1, { kind: "link", member: 0, pr: 0 }, read("request"), read("request"), read("request"), { kind: "merge", pr: 0 }, read("merge")]],
  // A second member links the same PR after the first member's merge read.
  [backlog, [...bothDone, read("membership"), read("request"), read("request"), read("request"), { kind: "link", member: 1, pr: 0 }, read("links", 1), read("request"), read("request")]],
  // Two members share a PR that merges between their merge reads, so their confirmed rows disagree.
  [backlog, [...bothDone, { kind: "link", member: 1, pr: 0 }, read("membership"), read("request"), read("request"), read("request"), { kind: "merge", pr: 0 }, read("request"), read("request"), read("request")]],
  // A link fetch begun before the host observed a recompletion commits under the old completion.
  [backlog, [...completeM1, { kind: "begin", role: "links", pick: 0, fail: false }, { kind: "move", member: 0, to: "doing" }, { kind: "move", member: 0, to: "done" },
    read("membership"), { kind: "commit", which: 0, fail: false }, read("request")]],
  // The first recorded transition moves a started member back to unstarted beside an unstarted sibling.
  [{ states: ["doing", "backlog", "dropped"], links: [[], [], []], merged: [false, false, false] }, [{ kind: "move", member: 0, to: "todo" }, read("membership")]],
  // A dangling link keeps its note through a failed merge retry, then a failed link retry.
  [backlog, [...completeM1, { kind: "link", member: 0, pr: 3 }, read("request"), read("request"),
    { kind: "read", role: "merge", pick: 0, fail: true }, { kind: "read", role: "links", pick: 0, fail: true }]],
  // A member confirmed absent beside a completed sibling stays Missing through a failed membership read.
  [{ states: ["done", "dropped", "dropped"], links: [[0], [], []], merged: [true, false, false] },
    [read("request"), read("request"), read("request"), { kind: "lose", member: 1 }, read("membership"), { kind: "read", role: "membership", pick: 0, fail: true }]],
];

/** Replays one history, checking the reducer against the model after every event, then lets requested reads succeed. */
function runHistory(start: Start, events: readonly Event[]): void {
  const harness = new Harness(start);
  try {
    for (const scope of [{ role: "project" }, { role: "membership" }] as const) harness.commit(harness.begin(projectRef, scope), false);
    for (const event of events) {
      harness.apply(event);
      check(harness);
    }
    for (const pending of harness.pending.splice(0)) harness.commit(pending, false);
    let result = check(harness);
    for (const fresh of [{ role: "project" }, { role: "membership" }] as const) harness.commit(harness.begin(projectRef, fresh), false);
    for (let round = 0; round < 10 && (result = check(harness)).refreshRequests.length > 0; round += 1) {
      for (const wanted of result.refreshRequests) harness.commit(harness.begin(wanted.subject, wanted.scope), false);
    }
    assert.deepEqual(result.refreshRequests, [], "requested reads succeeded but the item still asks for reads");
  } finally {
    harness.store.close();
  }
}

void test("the reducer matches an independent model over histories driven through the real store, and settles", () => {
  const initial: fc.Arbitrary<Start> = fc.record({
    states: fc.array(fc.constantFrom("done", "done", "done", "doing", "review", "backlog", "dropped"), { minLength: 3, maxLength: 3 }),
    links: fc.array(fc.uniqueArray(fc.nat(3), { maxLength: 2 }), { minLength: 3, maxLength: 3 }),
    merged: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
  });
  fc.assert(fc.property(initial, fc.array(eventArbitrary, { minLength: 10, maxLength: 60 }), runHistory), { numRuns: 200, examples: fixedHistories });
});

// Replays fixed note histories through the real store. The model checks every host-loop step; a function step
// acts outside the loop (a world change, or a read under a superseded scope), so only its own expectation applies.
type ReplayAction = Event | ((harness: Harness) => void);
type ReplayStep = ReplayAction | readonly [action: ReplayAction, expected: string, notes: readonly string[]];
const isChecked = (step: ReplayStep): step is readonly [ReplayAction, string, readonly string[]] => Array.isArray(step);
const failedRequest: Event = { kind: "read", role: "request", pick: 0, fail: true };
const setPr = (id: string, state: MergeSnapshot | null) => (harness: Harness): void => {
  if (state === null) harness.world.prs.delete(id);
  else harness.world.prs.set(id, state);
};

function replay(name: string, steps: readonly ReplayStep[]): void {
  const harness = new Harness(backlog);
  try {
    for (const scope of [{ role: "project" }, { role: "membership" }] as const) harness.commit(harness.begin(projectRef, scope), false);
    steps.forEach((step, index) => {
      const [action, expected, notes] = isChecked(step) ? step : [step, null, null];
      if (typeof action === "function") action(harness);
      else harness.apply(action);
      const result = harness.derive();
      if (expected !== null) assert.deepEqual([verdict(result), actual(result).notes], [expected, notes], `${name}, step ${index + 1}`);
      if (typeof action !== "function") check(harness);
    });
  } finally {
    harness.store.close();
  }
}

const danglingP4: ReplayStep[] = [...completeM1, { kind: "link", member: 0, pr: 3 }, read("request")];
const recompleteM1: ReplayStep[] = [
  { kind: "move", member: 0, to: "doing" }, { kind: "move", member: 0, to: "done" }, read("membership"),
  [read("request"), "in-review at 5", ["linked-pr-missing P4"]],
];
const p4Missing = (action: Event): ReplayStep => [action, "missing at 5", ["linked-pr-missing P4"]];

void test("a shared PR's note follows its newest confirmation from any linking member", () => {
  replay("shared PR", [
    ...bothDone, { kind: "link", member: 1, pr: 0 }, read("membership"), read("request"), read("request"), read("request"),
    setPr("P1", null),
    [read("request"), "in-review at 5", ["linked-pr-missing P1"]],
    setPr("P1", unmerged("open")),
    [read("request"), "in-review at 5", []],
  ]);
});

void test("a recompleted member's failed merge retry keeps Linked PR missing", () => {
  replay("recompletion with a failed retry", [...danglingP4, p4Missing(read("request")), ...recompleteM1, [failedRequest, "in-review at 5", ["linked-pr-missing P4"]]]);
});

void test("a newer successful PR read under an older scope clears Linked PR missing", () => {
  let oldScope: RefreshScope | null = null;
  replay("converse", [
    ...danglingP4, (harness) => void (oldScope = harness.derive().refreshRequests[0]!.scope),
    p4Missing(read("request")), ...recompleteM1, p4Missing(read("request")),
    setPr("P4", unmerged("open")),
    [(harness) => harness.commit(harness.begin(prRef("P4"), oldScope!), false), "missing at 5", []],
  ]);
});
