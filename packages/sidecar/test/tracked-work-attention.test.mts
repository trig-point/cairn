import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import fc from "fast-check";
import type {
  DerivePolicy,
  EvidenceRole,
  ExternalRef,
  ScopeFor,
  SourceSnapshot,
  StoredSnapshot,
  TrackedItem,
  WorkflowCategory,
} from "@cairn/contract/tracked-work";
import { deriveAttention, type AssignmentClaim, type Attention } from "../src/tracked-work-attention.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { deriveTrackedWork, type ItemEvidence } from "../src/tracked-work-state.ts";
import { TrackedWorkStore, type StoredObservation } from "../src/tracked-work-store.ts";

const MINUTE = 60_000;
const WINDOW = 30 * MINUTE;
const T0 = Date.parse("2026-12-05T10:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * MINUTE).toISOString();
const ref = (externalId: string, connectionId = "linear"): ExternalRef => ({ connectionId, externalId });
const projectRef = ref("project");
const repo = ref("repo-a", "github");
const neglectWindowMs: ReadonlyMap<string, number> = new Map([["now", WINDOW], ["later", 10 * WINDOW]]);
const policy: DerivePolicy = { refreshIntervalMs: { project: 1e12, membership: 1e12 }, reviewStates: new Map([["team", new Set(["review"])]]) };

type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Transition = Member["transitions"][number];
const CATEGORY: ReadonlyMap<string, WorkflowCategory> = new Map([["todo", "unstarted"], ["doing", "started"], ["review", "started"], ["done", "completed"], ["dropped", "canceled"]]);

let nextSequence = 0;
function row<Role extends EvidenceRole>(scope: ScopeFor<Role>, snapshot: StoredSnapshot<Role> | "failed" | "absent", sourceChangedAt: string | null = null, prior?: StoredObservation<Role>): StoredObservation<Role> {
  const times = { sequence: ++nextSequence, startedAt: iso(0), readAt: iso(0), sourceChangedAt };
  const kept = { confirmed: prior?.confirmed ?? null, lastGood: prior?.lastGood ?? null };
  if (snapshot === "failed") return { scope, latest: { ...times, outcome: "failed", failure: "timed out" }, ...kept };
  if (snapshot === "absent") return { scope, latest: { ...times, outcome: "absent", failure: null }, confirmed: { ...times, outcome: "absent", snapshot: null }, lastGood: kept.lastGood };
  return { scope, latest: { ...times, outcome: "read", failure: null }, confirmed: { ...times, outcome: "read", snapshot }, lastGood: { ...times, snapshot } };
}

const move = (from: string | null, to: string, at: number): Transition => ({
  fromStateId: from, fromCategory: from === null ? null : CATEGORY.get(from)!, toStateId: to, toCategory: CATEGORY.get(to)!, changedAt: iso(at),
});
const projectSnapshot = { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work" };
function member(id: string, state: string, options: Partial<Pick<Member, "priorityRank" | "transitions" | "blockedBy">> & { completedAt?: number; editedAt?: number } = {}): Member {
  const category = CATEGORY.get(state)!;
  const completedAt = category === "completed" ? iso(options.completedAt ?? -600) : null;
  return {
    issueRef: ref(id), presence: "present", identifier: id, title: `Ship ${id}`, url: `https://linear.app/cairn/issue/${id}`,
    teamId: "team", workflowStateId: state, workflowStateName: state, category,
    priorityRank: options.priorityRank ?? null, transitions: options.transitions ?? [], blockedBy: options.blockedBy ?? [],
    sourceChangedAt: iso(options.editedAt ?? -600), completedAt,
    completion: completedAt === null ? null : { sourceChangedAt: completedAt, sequence: 1, startedAt: iso(-600) },
  };
}

/** Rows for one item: members, and optionally one merged PR linked by the first completed member. */
function evidenceFor(members: readonly Member[], mergedAt?: number): ItemEvidence {
  const evidence: ItemEvidence = { project: [row({ role: "project" }, projectSnapshot)], membership: [row({ role: "membership" }, { members: [...members] })], links: [], merges: [] };
  const completed = members.find((candidate) => candidate.category === "completed");
  if (completed === undefined) return evidence;
  const completion = completed.completion!;
  const merge = { role: "merge", memberRef: completed.issueRef, completion, linkGeneration: 1 } as const;
  return {
    ...evidence,
    links: [{ subject: completed.issueRef, rows: [row({ role: "links", completion }, { links: mergedAt === undefined ? [] : [{ prRef: ref("P1", "github"), linkGeneration: 1 }] })] }],
    merges: mergedAt === undefined ? [] : [{ subject: ref("P1", "github"), rows: [row(merge, { repositoryRef: repo, state: "merged", deliveredRevision: "r1" }, iso(mergedAt))] }],
  };
}

const item = (tier = "now", abandoned = false): TrackedItem => ({
  projectRef, words: "Ship", tier, doneCheck: { kind: "merged-prs" }, itemId: "item-1",
  abandonment: abandoned ? { recordedAt: iso(0) } : null, registeredAt: iso(0), version: 1,
});
type Options = { tier?: string; abandoned?: boolean; claims?: readonly AssignmentClaim[] };
const input = (evidence: ItemEvidence, at: number, options: Options = {}) => ({
  item: item(options.tier, options.abandoned), evidence, evaluatedAt: T0 + at, policy, neglectWindowMs, claims: options.claims ?? [],
});
const attention = (evidence: ItemEvidence, atMinutes: number, options: Options = {}): Attention => deriveAttention(input(evidence, atMinutes * MINUTE, options));

void test("staleness counts from registration, then from the latest genuine progress, at the window and one millisecond past it", () => {
  const startAt = (at: number): Member => member("A", "doing", { transitions: [move("todo", "doing", at)] });
  const done = evidenceFor([member("A", "done", { completedAt: 5 })], 12);
  const cases: readonly [string, ItemEvidence, number, Options?][] = [
    ["no progress counts from registration", evidenceFor([member("A", "todo")]), 0],
    ["a start after registration", evidenceFor([startAt(20)]), 20],
    ["a start before registration still counts", evidenceFor([startAt(-20)]), -20],
    ["a move into mapped review", evidenceFor([member("A", "review", { transitions: [move("doing", "review", 40)] })]), 40],
    ["a move between unmapped started states is not progress", evidenceFor([member("A", "doing", { transitions: [move("todo", "doing", 10), move("review", "doing", 40)] })]), 10],
    ["a completion", evidenceFor([member("A", "done", { completedAt: 15, transitions: [move("doing", "done", 15)] })]), 15],
    ["a reopening into an unstarted state", evidenceFor([member("A", "todo", { transitions: [move("done", "todo", 25)] })]), 25],
    ["cancelling an unstarted issue is not progress", evidenceFor([member("A", "dropped", { transitions: [move("todo", "dropped", 25)] })]), 0],
    ["a later cancellation keeps the earlier start", evidenceFor([member("A", "dropped", { transitions: [move("todo", "doing", 5), move("doing", "dropped", 25)] })]), 5],
    ["a description edit is not progress", evidenceFor([member("A", "doing", { transitions: [move("todo", "doing", 5)], editedAt: 50 })]), 5],
    ["a merge, and a Done item still goes stale", done, 12],
    ["an abandoned item still goes stale", evidenceFor([startAt(20)]), 20, { abandoned: true }],
  ];
  for (const [name, evidence, anchorMinutes, options] of cases) {
    const fresh = deriveAttention(input(evidence, (anchorMinutes + 30) * MINUTE, options));
    const stale = deriveAttention(input(evidence, (anchorMinutes + 30) * MINUTE + 1, options));
    assert.equal(fresh.staleness.anchorAt, iso(anchorMinutes), name);
    assert.deepEqual([fresh.staleness.status, stale.staleness.status], ["fresh", "stale"], name);
  }
  assert.equal(deriveTrackedWork(input(done, 0)).state, "done");
  assert.equal(attention(evidenceFor([member("A", "todo")]), 0).staleness.anchor, "registration");
  assert.equal(attention(evidenceFor([startAt(20)]), 0).staleness.anchor, "progress");
});

const REGISTERED = -60;
const asRead = ({ completion, ...source }: Member): SourceSnapshot<"membership">["members"][number] => {
  void completion;
  return source;
};

/** One item over a real store, fed reads in order and evaluated from the rows the page loads for it. */
class Reads {
  readonly store: TrackedWorkStore;
  readonly itemId: string;
  minute = 100;

  constructor() {
    const opened = TrackedWorkStore.open(join(tmpdir(), "tracked-work-attention", "memory.sqlite"), { databaseFactory: () => new DatabaseSync(":memory:"), now: () => new Date(T0 + REGISTERED * MINUTE) });
    if (opened.kind !== "opened") assert.fail(opened.kind);
    this.store = opened.store;
    const registered = this.store.register({ projectRef, words: "Ship", tier: "now", doneCheck: { kind: "merged-prs" } });
    this.itemId = registered.kind === "registered" ? registered.itemId : assert.fail(registered.kind);
  }

  commit<Role extends EvidenceRole>(subject: ExternalRef, scope: ScopeFor<Role>, snapshot: SourceSnapshot<Role> | "absent" | "failed"): void {
    this.minute += 1;
    const begun = this.store.beginRefresh(subject, scope, iso(this.minute));
    if (begun.kind !== "begun") assert.fail(begun.kind);
    const times = { readAt: iso(this.minute), sourceChangedAt: null };
    const result = snapshot === "failed" ? { outcome: "failed", failure: "timed out", readAt: times.readAt } as const
      : snapshot === "absent" ? { outcome: "absent", ...times } as const : { outcome: "read", snapshot, ...times } as const;
    assert.deepEqual(this.store.commitRefresh(begun.ticket, result), { kind: "accepted" });
  }

  membership(members: readonly Member[] | "absent" | "failed"): void {
    this.commit(projectRef, { role: "membership" }, typeof members === "string" ? members : { members: members.map(asRead) });
  }

  stored(id: string): Member {
    const membership = this.store.readObservation(projectRef, { role: "membership" });
    const found = "confirmed" in membership && membership.confirmed?.outcome === "read" ? membership.confirmed.snapshot.members.find((entry) => entry.issueRef.externalId === id) : undefined;
    return found?.presence === "present" ? found : assert.fail(`${id} is not a present member`);
  }

  anchor(reviewStates = policy.reviewStates): string {
    const item = this.store.item(this.itemId)!;
    const evidence = loadItemEvidence(this.store, item);
    return deriveAttention({ item, evidence, evaluatedAt: T0, policy: { ...policy, reviewStates }, neglectWindowMs, claims: [] }).staleness.anchorAt;
  }
}

/** Reads each step in order with an open sibling B beside the listed members. */
function readsOf(steps: readonly (readonly Member[] | "absent" | "failed")[]): Reads {
  const reads = new Reads();
  for (const step of steps) reads.membership(typeof step === "string" ? step : [...step, member("B", "todo")]);
  return reads;
}

void test("CAI-5480: a member canceled after completion keeps its completion as the anchor when the cancel read's history starts at the cancellation, with or without a confirmed links read", () => {
  for (const linked of [false, true]) {
    const reads = readsOf([[member("A", "done", { completedAt: 15, transitions: [move("todo", "doing", 5), move("doing", "done", 15)] })]]);
    if (linked) reads.commit(ref("A"), { role: "links", completion: reads.stored("A").completion! }, { links: [] });
    reads.membership([member("A", "dropped", { transitions: [move("done", "dropped", 40)] }), member("B", "todo")]);
    assert.equal(reads.anchor(), iso(15), `linked: ${linked}`);
    reads.store.close();
  }
});

void test("CAI-5480: a started member canceled keeps its start as the anchor when the cancel read's history starts at the cancellation", () => {
  const reads = readsOf([[member("A", "doing", { transitions: [move("todo", "doing", 20)] })], [member("A", "dropped", { transitions: [move("doing", "dropped", 45)] })]]);
  assert.equal(reads.anchor(), iso(20));
  reads.store.close();
});

void test("CAI-5480: a completed member whose only earlier evidence is its completion time keeps it as the anchor after a cancellation", () => {
  const reads = readsOf([[member("A", "done", { completedAt: 15 })], [member("A", "dropped", { transitions: [move("done", "dropped", 40)] })]]);
  assert.equal(reads.anchor(), iso(15));
  reads.store.close();
});

void test("CAI-5480: a retained move into a mapped review state anchors, the same move under an unmapped policy does not, and a retained backlog-to-todo move before an unstarted cancel does not", () => {
  const review = readsOf([[member("A", "review", { transitions: [move("doing", "review", 30)] })], [member("A", "dropped", { transitions: [move("review", "dropped", 50)] })]]);
  assert.deepEqual([review.anchor(), review.anchor(new Map())], [iso(30), iso(REGISTERED)]);
  const triaged: Transition = { fromStateId: "backlog", fromCategory: "backlog", toStateId: "todo", toCategory: "unstarted", changedAt: iso(30) };
  const unstarted = readsOf([[member("A", "todo", { transitions: [triaged] })], [member("A", "dropped", { transitions: [move("todo", "dropped", 50)] })]]);
  assert.deepEqual([unstarted.stored("A").retainedHistory?.transitions, unstarted.anchor()], [[triaged], iso(REGISTERED)]);
  for (const reads of [review, unstarted]) reads.store.close();
});

const intoReview = (toStateId: string, at: number): Transition => ({
  fromStateId: "doing", fromCategory: "started", fromStateName: "In Progress", toStateId, toCategory: "started", toStateName: "In Review", changedAt: iso(at),
});
const reviewMember = (transition: Transition): Member => ({ ...member("A", "doing", { transitions: [transition] }), workflowStateId: transition.toStateId, workflowStateName: "In Review" });
const anchorUnder = (evidence: ItemEvidence, reviewStates: DerivePolicy["reviewStates"]): string =>
  deriveAttention({ ...input(evidence, 0), policy: { ...policy, reviewStates } }).staleness.anchorAt;

void test("CAI-5910: an unconfigured team's member moving from In Progress to In Review at T anchors staleness at T", () => {
  assert.equal(anchorUnder(evidenceFor([reviewMember(intoReview("s-review", 40))]), new Map()), iso(40));
});

void test("CAI-5910: on a configured team a move into a state named In Review whose ID is not configured is not progress", () => {
  assert.equal(anchorUnder(evidenceFor([reviewMember(intoReview("s-review", 40))]), policy.reviewStates), iso(0));
  assert.equal(anchorUnder(evidenceFor([reviewMember(intoReview("review", 40))]), policy.reviewStates), iso(40));
});

void test("CAI-5910: a stored snapshot whose transitions carry no names reads back through the store with today's anchors", () => {
  const nameless = readsOf([[member("A", "review", { transitions: [move("doing", "review", 30)] })]]);
  assert.deepEqual(nameless.stored("A").transitions, [move("doing", "review", 30)]);
  assert.deepEqual([nameless.anchor(), nameless.anchor(new Map())], [iso(30), iso(REGISTERED)]);
  nameless.store.close();
});

void test("CAI-5480: a member started, canceled, reopened into an unstarted state and canceled again anchors at the reopen through a failed read and another accepted read", () => {
  const canceledAgain = [member("A", "dropped", { transitions: [move("todo", "dropped", 40)] })];
  const reads = readsOf([
    [member("A", "doing", { transitions: [move("todo", "doing", 10)] })],
    [member("A", "dropped", { transitions: [move("doing", "dropped", 20)] })],
    [member("A", "todo", { transitions: [move("dropped", "todo", 30)] })],
    canceledAgain,
  ]);
  const anchors = [reads.anchor()];
  reads.membership("failed");
  anchors.push(reads.anchor());
  reads.membership([...canceledAgain, member("B", "todo")]);
  assert.deepEqual([...anchors, reads.anchor()], [iso(30), iso(30), iso(30)]);
  reads.store.close();
});

void test("CAI-5480: a canceled member's anchor holds across a confirmed project absence, and a completed member returning after it gets a fresh completion identity", () => {
  const completed = member("C", "done", { completedAt: 5, transitions: [move("doing", "done", 5)] });
  const canceled = [member("A", "dropped", { transitions: [move("doing", "dropped", 20)] }), completed];
  const reads = readsOf([[member("A", "doing", { transitions: [move("todo", "doing", 10)] }), completed], canceled]);
  const before = reads.stored("C").completion;
  reads.commit(projectRef, { role: "project" }, "absent");
  reads.membership("absent");
  reads.membership([...canceled, member("B", "todo")]);
  const after = reads.stored("C").completion;
  assert.equal(reads.anchor(), iso(10));
  assert.deepEqual([after?.sourceChangedAt, after!.sequence > before!.sequence], [before?.sourceChangedAt, true]);
  reads.store.close();
});

const lane = (agentId: string, node = "m1") => ({ agentId, name: `lane-${agentId}`, node });
const claim = (ticketKey: string, agentId: string, options: Partial<AssignmentClaim> = {}): AssignmentClaim => ({
  lane: lane(agentId), orchestrator: lane(`orch-${agentId}`), connectionId: "linear", ticketKey, live: true, startedAt: iso(0), rowState: "working", ...options,
});

void test("open lanes lead while finished tickets leave assignments and reopened tickets return", () => {
  const claims = [claim("A-1", "shared", { orchestrator: lane("active") }), claim("A-2", "shared", { orchestrator: lane("active") }),
    claim("A-3", "finished", { orchestrator: lane("finished") }), claim("A-4", "canceled", { orchestrator: lane("finished") })];
  const read = (state: string) => attention(evidenceFor([member("A-1", "todo"), member("A-2", "done"), member("A-3", state), member("A-4", "dropped")]), 0, { claims });
  const cases = [
    ["done", ["A-1"], 1, lane("active")],
    ["todo", ["A-1", "A-3"], 2, lane("finished")],
  ] as const;
  for (const [state, assignments, count, orchestrator] of cases) {
    const result = read(state);
    assert.deepEqual(result.assignments.map(({ issueRef }) => issueRef.externalId), assignments, state);
    assert.deepEqual(result.lanes, { inUse: count, orchestrator }, state);
  }
  const finished = attention(evidenceFor([member("A-2", "done"), member("A-3", "done"), member("A-4", "dropped")]), 0, { claims });
  assert.deepEqual(finished.lanes, { inUse: 0, orchestrator: lane("finished") }, "finished lanes choose the crew when no open lane exists");
  assert.deepEqual(finished.assignments, []);
  const noOpenOrchestrator = attention(evidenceFor([member("A-1", "todo"), member("A-3", "done")]), 0, {
    claims: [claim("A-1", "unowned", { orchestrator: null }), claim("A-3", "finished", { orchestrator: lane("finished") })],
  });
  assert.deepEqual(noOpenOrchestrator.lanes, { inUse: 1, orchestrator: lane("finished") }, "a lane without a crew does not hide the finished lane's crew");
});

void test("lanes count each open ticket's claiming lane once and choose the orchestrator holding most lanes", () => {
  const members = [member("CAI-1", "todo"), member("CAI-2", "todo"), member("CAI-3", "done")];
  const lanesFor = (claims: readonly AssignmentClaim[]) => attention(evidenceFor(members), 0, { claims }).lanes;
  const held = [claim("CAI-1", "a", { orchestrator: lane("big") }), claim("CAI-2", "a", { orchestrator: lane("big") }), claim("CAI-3", "b", { orchestrator: lane("big") }), claim("CAI-1", "c", { orchestrator: lane("small") }), claim("CAI-2", "d", { orchestrator: lane("big") })];
  assert.deepEqual(lanesFor(held), { inUse: 3, orchestrator: lane("big") }, "a lane on two tickets counts once, and a claim on a completed ticket does not count");
  const tied = [claim("CAI-1", "a", { orchestrator: lane("zeta"), startedAt: null }), claim("CAI-2", "b", { orchestrator: lane("alpha"), startedAt: null })];
  assert.deepEqual(lanesFor(tied), lanesFor([...tied].reverse()), "a tie does not depend on the order claims arrive");
  assert.deepEqual(lanesFor([claim("CAI-1", "a", { orchestrator: null }), claim("CAI-2", "a", { live: false })]), { inUse: 1, orchestrator: null }, "a lane with no orchestrator still counts; a lane not live does not");
});

void test("the next step is the first open member by priority and is owned only by a current full-key lane claim", () => {
  const members = [member("CAI-3", "todo", { priorityRank: 1 }), member("CAI-2", "doing", { priorityRank: 1 }), member("CAI-1", "doing"), member("CAI-4", "done", { priorityRank: 0 })];
  const owner = (claims: readonly AssignmentClaim[]) => attention(evidenceFor(members), 0, { claims }).work?.nextStep?.owner;
  assert.equal(attention(evidenceFor(members), 0).work?.nextStep?.identifier, "CAI-2", "priority first, then identifier, no priority last");
  assert.deepEqual(owner([claim("CAI-2", "x")]), { kind: "lane", lane: lane("x"), orchestrator: lane("orch-x"), otherClaims: [] });
  assert.equal(owner([claim("cai-2", "x")])?.kind, "lane", "a lowercase full key is the same key");
  const unowned: readonly [string, AssignmentClaim][] = [
    ["an unrelated bare-number lane", claim("2", "x")],
    ["a departed lane", claim("CAI-2", "x", { live: false })],
    ["a key on another connection", claim("CAI-2", "x", { connectionId: "other-linear" })],
  ];
  for (const [name, candidate] of unowned) assert.deepEqual(owner([candidate]), { kind: "unowned" }, name);

  const contested = [claim("CAI-2", "early", { startedAt: iso(1) }), claim("CAI-2", "late", { startedAt: iso(5) }), claim("CAI-2", "never", { startedAt: null })];
  const expected = { kind: "lane", lane: lane("late"), orchestrator: lane("orch-late"), otherClaims: [lane("early"), lane("never")] };
  assert.deepEqual(owner(contested), expected, "two current claims: the latest start wins and the others stay visible");
  assert.deepEqual(owner([...contested].reverse()), expected, "the choice does not depend on claim order");

  const afterClose = [member("CAI-3", "todo", { priorityRank: 1 }), member("CAI-2", "done", { priorityRank: 1, completedAt: 3 }), member("CAI-1", "doing")];
  const moved = attention(evidenceFor(afterClose), 0, { claims: [claim("CAI-2", "x")] }).work?.nextStep;
  assert.deepEqual([moved?.identifier, moved?.owner.kind], ["CAI-3", "unowned"]);
  assert.equal(attention(evidenceFor([member("CAI-4", "done")]), 0).work?.nextStep, null, "no open member, no next step");
});

void test("an open member is blocked only by an open issue, and blocking never changes the state", () => {
  const blocker = (id: string, category: WorkflowCategory) => ({ issueRef: ref(id), identifier: id, category, stateName: category });
  const members = [
    member("C", "todo", { blockedBy: [blocker("Y", "completed")] }),
    member("A", "doing", { blockedBy: [blocker("W", "unstarted"), blocker("X", "started"), blocker("Y", "completed"), blocker("Z", "canceled")] }),
    member("B", "done", { blockedBy: [blocker("X", "started")] }),
  ];
  const blocked = attention(evidenceFor(members), 0).work?.blocked;
  assert.deepEqual(blocked?.map((entry) => [entry.issueRef, entry.identifier, entry.blockedBy.map((each) => each.identifier)]), [[ref("A"), "A", ["W", "X"]]]);
  assert.equal(attention({ ...evidenceFor(members), project: [row({ role: "project" }, "absent")] }, 0, { claims: [claim("A", "x")] }).work, null, "a confirmed project absence clears blockers, next step and owner");
  for (const list of [members, members.filter((entry) => entry.identifier !== "C")]) {
    const unblocked = list.map((entry) => ({ ...entry, blockedBy: [] }));
    assert.deepEqual(deriveTrackedWork(input(evidenceFor(list), 0)), deriveTrackedWork(input(evidenceFor(unblocked), 0)));
    assert.equal(deriveTrackedWork(input(evidenceFor(list), 0)).state, "in-progress", "a blocked open member keeps the item in progress");
    assert.deepEqual(attention(evidenceFor(unblocked), 0).work?.blocked, [], "a removed relation unblocks");
  }
});

// The reference model answers from the generated world, never from stored rows.

type WorldMember = Readonly<{
  state: string; rank: number | null; transitions: readonly Transition[]; completedAt: number;
  blockers: readonly Readonly<{ target: number; category: WorkflowCategory }>[];
  pr: Readonly<{ state: "open" | "closed-unmerged" | "merged"; mergedAt: number }> | null;
}>;
type World = Readonly<{
  members: readonly WorldMember[]; evaluateAfter: number;
  claims: readonly Readonly<{ member: number; form: "full" | "lower" | "bare" | "other"; live: boolean; lane: number; startedAt: number | null }>[];
}>;

const STATE_IDS = [...CATEGORY.keys()];
const IDS = ["CAI-1", "CAI-2", "CAI-3"];
const memberArbitrary: fc.Arbitrary<WorldMember> = fc.record({
  state: fc.constantFrom(...STATE_IDS),
  rank: fc.option(fc.nat(2)),
  steps: fc.array(fc.record({ to: fc.constantFrom(...STATE_IDS), at: fc.integer({ min: -60, max: 60 }) }), { maxLength: 3 }),
  completedAt: fc.integer({ min: -60, max: 60 }),
  blockers: fc.array(fc.record({ target: fc.nat(3), category: fc.constantFrom<WorkflowCategory>("unstarted", "started", "completed", "canceled") }), { maxLength: 3 }),
  pr: fc.option(fc.record({ state: fc.constantFrom("open" as const, "closed-unmerged" as const, "merged" as const), mergedAt: fc.integer({ min: -60, max: 60 }) })),
}).map(({ steps, ...rest }) => {
  const sorted = [...steps].sort((left, right) => left.at - right.at);
  const transitions = sorted.map((step, index) => move(index === 0 ? null : sorted[index - 1]!.to, step.to, step.at)).filter((change) => change.fromStateId !== change.toStateId);
  return { ...rest, transitions };
});
const worldArbitrary: fc.Arbitrary<World> = fc.record({
  members: fc.array(memberArbitrary, { minLength: 3, maxLength: 3 }),
  evaluateAfter: fc.integer({ min: 0, max: 120 }),
  claims: fc.array(fc.record({
    member: fc.nat(2), form: fc.constantFrom("full" as const, "full" as const, "lower" as const, "bare" as const, "other" as const),
    live: fc.nat(3).map((roll) => roll > 0), lane: fc.nat(2), startedAt: fc.option(fc.integer({ min: -60, max: 60 })),
  }), { maxLength: 4 }),
});

/** Reads every current scope through the real store, as the host's scheduled refresh does, then evaluates. */
class Harness {
  readonly store: TrackedWorkStore;
  readonly itemId: string;
  world: World;
  minute = 100;
  edits = 0;

  constructor(world: World) {
    this.world = world;
    const opened = TrackedWorkStore.open(join(tmpdir(), "tracked-work-attention", "memory.sqlite"), { databaseFactory: () => new DatabaseSync(":memory:"), now: () => new Date(T0) });
    assert.equal(opened.kind, "opened");
    this.store = opened.store;
    const registered = this.store.register({ projectRef, words: "Model", tier: "now", doneCheck: { kind: "merged-prs" } });
    assert.equal(registered.kind, "registered");
    this.itemId = registered.itemId;
  }

  read<Role extends EvidenceRole>(subject: ExternalRef, scope: ScopeFor<Role>): StoredSnapshot<Role> | null {
    this.minute += 1;
    const begun = this.store.beginRefresh(subject, scope, iso(this.minute));
    assert.equal(begun.kind, "begun");
    const { snapshot, sourceChangedAt } = this.observe(subject, scope);
    this.store.commitRefresh(begun.ticket, { outcome: "read", snapshot, readAt: iso(this.minute), sourceChangedAt });
    const stored = this.store.readObservation(subject, scope);
    return "confirmed" in stored ? stored.confirmed?.snapshot ?? null : null;
  }

  observe(subject: ExternalRef, scope: ScopeFor<EvidenceRole>): { snapshot: SourceSnapshot<EvidenceRole>; sourceChangedAt: string | null } {
    const { members } = this.world;
    const index = IDS.indexOf(subject.externalId.replace(/^P/u, ""));
    switch (scope.role) {
      case "project":
        return { snapshot: projectSnapshot, sourceChangedAt: null };
      case "membership":
        return { sourceChangedAt: null, snapshot: { members: members.map((entry, position) => ({
          issueRef: ref(IDS[position]!), presence: "present" as const, identifier: IDS[position]!, title: `Ship ${IDS[position]!}`,
          url: `https://linear.app/cairn/issue/${IDS[position]!}`, teamId: "team", workflowStateId: entry.state, workflowStateName: entry.state,
          category: CATEGORY.get(entry.state)!, priorityRank: entry.rank, transitions: [...entry.transitions],
          blockedBy: entry.blockers.map((blocker) => ({ issueRef: ref(IDS[blocker.target] ?? "EXT-9"), identifier: IDS[blocker.target] ?? "EXT-9", category: blocker.category, stateName: blocker.category })),
          sourceChangedAt: iso(200 + this.edits), completedAt: CATEGORY.get(entry.state) === "completed" ? iso(entry.completedAt) : null,
        })) } };
      case "links":
        return { sourceChangedAt: null, snapshot: { links: members[index]!.pr === null ? [] : [{ prRef: ref(`P${IDS[index]}`, "github") }] } };
      case "merge": {
        const pr = members[index]!.pr!;
        if (pr.state !== "merged") return { snapshot: { repositoryRef: repo, state: pr.state }, sourceChangedAt: iso(150 + this.edits) };
        return { snapshot: { repositoryRef: repo, state: "merged", deliveredRevision: "r1" }, sourceChangedAt: iso(pr.mergedAt) };
      }
      case "deploy":
        assert.fail("V1 has no deploy read");
    }
  }

  settle(): void {
    this.read(projectRef, { role: "project" });
    const membership = this.read(projectRef, { role: "membership" });
    for (const entry of membership?.members ?? []) {
      if (entry.presence !== "present" || entry.completion === null) continue;
      const { issueRef: memberRef, completion } = entry;
      for (const { prRef, linkGeneration } of this.read(memberRef, { role: "links", completion })?.links ?? []) {
        this.read(prRef, { role: "merge", memberRef, completion, linkGeneration });
      }
    }
  }

  evidence(): ItemEvidence {
    return loadItemEvidence(this.store, this.store.item(this.itemId)!);
  }

  claims(): AssignmentClaim[] {
    return this.world.claims.map((entry) => {
      const key = { full: IDS[entry.member]!, lower: IDS[entry.member]!.toLowerCase(), bare: IDS[entry.member]!.split("-")[1]!, other: IDS[entry.member]! }[entry.form];
      return claim(key, `a${entry.lane}`, { live: entry.live, connectionId: entry.form === "other" ? "other-linear" : "linear", startedAt: entry.startedAt === null ? null : iso(entry.startedAt) });
    });
  }

  input(evaluateAt: number, evidence = this.evidence()) {
    return { item: this.store.item(this.itemId)!, evidence, evaluatedAt: T0 + evaluateAt * MINUTE, policy, neglectWindowMs, claims: this.claims() };
  }
}

type Expected = { anchorAt: string; status: string; next: string | null; owner: string; others: string[]; blocked: [string, string[]][] };

function model(world: World, evaluateAt: number): Expected {
  const category = (entry: WorldMember): WorkflowCategory => CATEGORY.get(entry.state)!;
  const closed = (value: WorkflowCategory | null) => value === "completed" || value === "canceled";
  const events: number[] = [];
  for (const entry of world.members) {
    for (const change of entry.transitions) {
      const start = change.toCategory === "started" && change.fromCategory !== "started";
      const review = change.toStateId === "review" && change.fromStateId !== "review";
      const completion = change.toCategory === "completed" && change.fromCategory !== "completed";
      const reopening = closed(change.fromCategory) && !closed(change.toCategory);
      if (start || review || completion || reopening) events.push(Date.parse(change.changedAt));
    }
    if (category(entry) === "completed") events.push(T0 + entry.completedAt * MINUTE);
    if (category(entry) === "completed" && entry.pr?.state === "merged") events.push(T0 + entry.pr.mergedAt * MINUTE);
  }
  const anchor = events.length === 0 ? T0 : Math.max(...events);
  const status = T0 + evaluateAt * MINUTE - anchor > WINDOW ? "stale" : "fresh";

  const open = IDS.filter((_, position) => !closed(category(world.members[position]!)));
  const rank = (id: string) => world.members[IDS.indexOf(id)]!.rank ?? Infinity;
  const next = [...open].sort((left, right) => rank(left) - rank(right) || (left < right ? -1 : 1))[0] ?? null;
  const claims = world.claims.filter((entry) => entry.live && (entry.form === "full" || entry.form === "lower") && IDS[entry.member] === next);
  const latest = (entry: (typeof claims)[number]) => entry.startedAt ?? -Infinity;
  const lanes = [...claims].sort((left, right) => latest(right) - latest(left) || left.lane - right.lane).map((entry) => `a${entry.lane}`);
  const blocked = open.flatMap((id): [string, string[]][] => {
    const names = world.members[IDS.indexOf(id)]!.blockers.filter((blocker) => !closed(blocker.category)).map((blocker) => IDS[blocker.target] ?? "EXT-9");
    return names.length === 0 ? [] : [[id, names]];
  });
  return { anchorAt: new Date(anchor).toISOString(), status, next, owner: lanes[0] ?? "unowned", others: lanes.slice(1), blocked };
}

function actual({ staleness, work }: Attention): Expected {
  assert.ok(work !== null, "membership is confirmed after settling");
  const owner = work.nextStep?.owner;
  return {
    anchorAt: staleness.anchorAt, status: staleness.status, next: work.nextStep?.identifier ?? null,
    owner: owner?.kind === "lane" ? owner.lane.agentId : "unowned", others: owner?.kind === "lane" ? owner.otherClaims.map((entry) => entry.agentId) : [],
    blocked: work.blocked.map((entry) => [entry.identifier, entry.blockedBy.map((each) => each.identifier)]),
  };
}

void test("staleness, next step, owner and blockers match an independent model over the real store", () => {
  const dropped = fc.array(fc.nat(3), { minLength: 3, maxLength: 3 });
  fc.assert(fc.property(worldArbitrary, dropped, (world, drops) => {
    const harness = new Harness(world);
    try {
      harness.settle();
      const evaluateAt = harness.minute + world.evaluateAfter;
      const result = deriveAttention(harness.input(evaluateAt));
      assert.deepEqual(actual(result), model(world, evaluateAt));

      harness.edits += 30;
      harness.settle();
      assert.deepEqual(deriveAttention(harness.input(evaluateAt)), result, "repeated reads and edits move the anchor or the work");

      harness.world = { ...world, members: world.members.map((entry, index) => ({ ...entry, transitions: entry.transitions.slice(drops[index]) })) };
      harness.edits += 30;
      harness.settle();
      assert.deepEqual(deriveAttention(harness.input(evaluateAt)).staleness, result.staleness, "a read whose history starts later never moves the anchor earlier");
    } finally {
      harness.store.close();
    }
  }), { numRuns: 150 });
});
