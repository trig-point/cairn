import assert from "node:assert/strict";
import test from "node:test";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, KeelNote, Observation, ScopeFor, StoredSnapshot, TrackedItem, WorkflowCategory } from "@cairn/contract/tracked-work";
import { checkKeel, KEEL_BEHIND_MEMBERSHIP_MS, type KeelCheckInput } from "../src/tracked-work-keel-notes.ts";
import { planResolver } from "../src/tracked-work-plan-reading.ts";
import { issueKeyOf } from "../src/tracked-work-state.ts";
import { KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";

const T0 = Date.parse("2026-12-11T10:00:00.000Z");
const STALE_AFTER_MS = 75 * 60_000;
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

type Present = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Task = StoredSnapshot<"keel">["tasks"][number];

function observed<Role extends "keel" | "membership">(scope: ScopeFor<Role>, snapshot: StoredSnapshot<Role>, readAt = at(0)): Observation<Role> {
  const times = { sequence: 1, startedAt: readAt, readAt, sourceChangedAt: null };
  return { scope, latest: { ...times, outcome: "read", failure: null }, confirmed: { ...times, outcome: "read", snapshot }, lastGood: { ...times, snapshot } };
}

function member(identifier: string, category: WorkflowCategory, blockers: readonly string[] = []): Present {
  const completedAt = category === "completed" ? at(-60_000) : null;
  return {
    issueRef: { connectionId: "linear", externalId: `id-${identifier}` }, presence: "present", identifier, title: identifier, url: `${new URL(LINEAR_GRAPHQL_ENDPOINT).origin}/issue/${identifier}`,
    teamId: "team", workflowStateId: category, workflowStateName: category, category, priorityRank: null, transitions: [],
    blockedBy: blockers.map((blocker) => ({ issueRef: { connectionId: "linear", externalId: `id-${blocker}` }, identifier: blocker, category: "started", stateName: "Doing" })),
    sourceChangedAt: at(-60_000), completedAt, completion: completedAt === null ? null : { sourceChangedAt: completedAt, sequence: 1, startedAt: completedAt },
  };
}

function task(number: string, ticket: string | null, options: Partial<Pick<Task, "checked" | "dependsOn" | "noPr" | "waitsFor">> = {}): Task {
  return { task: number, section: 1, title: `Task ${number}`, text: `Task ${number}`, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard", ...options };
}

const keelRead = (tasks: readonly Task[], readAt?: string) => observed({ role: "keel", ...KEEL_SOURCE }, { sections: [{ section: 1, title: "Build" }], tasks: [...tasks] }, readAt);
const membershipRead = (members: readonly Present[], readAt?: string) => observed({ role: "membership" }, { members: [...members] }, readAt);
const ITEM = { itemId: "item-1", projectRef: { connectionId: "linear", externalId: "project-1" }, abandonment: null } as TrackedItem;
const check = (tasks: readonly Task[], members: readonly Present[], overrides: Partial<KeelCheckInput> = {}) => {
  const input = { keel: keelRead(tasks), membership: membershipRead(members), now: T0, staleAfterMs: STALE_AFTER_MS,
    blockerState: ({ identifier, category }: Parameters<KeelCheckInput["blockerState"]>[0]) => ({ open: category !== "completed" && category !== "canceled", identifier }), ...overrides };
  // The projects that hold the sample's other tickets are among the lists the plan is resolved from.
  const holders = [...overrides.resolved?.values() ?? []].map(({ member: held }, index) => ({
    item: { ...ITEM, itemId: `item-${index + 2}` }, evidence: { membership: [membershipRead([held])] } }));
  return checkKeel({ resolve: planResolver([{ item: ITEM, evidence: { membership: [input.membership] } }, ...holders])(ITEM), ...input });
};
const ref = (identifier: string) => ({ connectionId: "linear", externalId: `id-${identifier}` });

/** A keel and project that agree on tickets, states and edges; each test breaks one thing. */
const AGREED_TASKS = [task("1.1", "CAI-1", { checked: true }), task("1.2", "CAI-2", { dependsOn: ["1.1"] })];
const AGREED_MEMBERS = [member("CAI-1", "completed"), member("CAI-2", "started", ["CAI-1"])];

void test("CAI-5430: a keel and project that agree give no notes", () => {
  assert.deepEqual(check(AGREED_TASKS, AGREED_MEMBERS), []);
});

void test("CAI-5430: an open task with no ticket gives task-without-ticket, and a ticked, OPS or SPIKE task without one does not", () => {
  const tasks = [...AGREED_TASKS, task("1.3", null), task("1.4", null, { checked: true }), task("1.5", null, { noPr: "OPS" }), task("1.6", null, { noPr: "SPIKE" })];
  assert.deepEqual(check(tasks, AGREED_MEMBERS), [{ code: "task-without-ticket", task: "1.3" }]);
});

void test("CAI-6069: a task without a ticket gives no note while it waits for an event, and a ticket without a row is still named", () => {
  const tasks = (waitsFor?: string) => [...AGREED_TASKS, task("1.3", null, waitsFor === undefined ? {} : { waitsFor })];
  const members = [...AGREED_MEMBERS, member("CAI-9", "unstarted")];
  const unkeeled = { code: "ticket-not-in-keel", issueRef: ref("CAI-9") };
  assert.deepEqual(check(tasks("three green nights"), members), [unkeeled]);
  assert.deepEqual(check(tasks(), members), [{ code: "task-without-ticket", task: "1.3" }, unkeeled]);
});

void test("an open ticket wait missing from the plan gives a note", () => {
  const waiting = { ...member("CAI-3", "unstarted"), descriptionWait: "deployment" };
  const rows = [...AGREED_TASKS, task("1.3", "CAI-3")];
  const members = [...AGREED_MEMBERS, waiting];
  assert.deepEqual(check(rows, members), [{ code: "wait-missing-from-keel", task: "1.3", issueRef: ref("CAI-3"), ticket: "CAI-3" }]);
  assert.deepEqual(check([...AGREED_TASKS, task("1.3", "CAI-3", { waitsFor: "deployment" })], members), []);
  assert.deepEqual(check(rows, [...AGREED_MEMBERS, { ...waiting, descriptionWait: null }]), []);
  assert.deepEqual(check([...AGREED_TASKS, task("1.3", "CAI-3", { checked: true })], [...AGREED_MEMBERS, { ...waiting, category: "completed" }]), []);
  const resolved = new Map([[issueKeyOf(waiting.issueRef), { member: waiting, membership: membershipRead([waiting]) }]]);
  assert.deepEqual(check(rows, AGREED_MEMBERS, { resolved }), [{ code: "wait-missing-from-keel", task: "1.3", issueRef: ref("CAI-3"), ticket: "CAI-3" }]);
});

void test("an explicit wait kind is not overridden by a trigger in its words", () => {
  const waiting = { ...member("CAI-3", "unstarted"), descriptionWait: "Trigger: foo", descriptionWaitKind: "wait" as const };
  assert.deepEqual(check([...AGREED_TASKS, task("1.3", "CAI-3")], [...AGREED_MEMBERS, waiting]),
    [{ code: "wait-missing-from-keel", task: "1.3", issueRef: ref("CAI-3"), ticket: "CAI-3" }]);
});

void test("a trigger-gated wait gives a Known issues note for stored and newly read waits", () => {
  const waits = [{ descriptionWait: "demand", descriptionWaitKind: "trigger" as const }, ...["Trigger: demand", "Its trigger: demand", "**Trigger:** demand", "**Trigger**: demand"]
    .map((descriptionWait) => ({ descriptionWait }))];
  for (const wait of waits) {
    const waiting = { ...member("CAI-3", "unstarted"), ...wait };
    assert.deepEqual(check([...AGREED_TASKS, task("1.3", "CAI-3")], [...AGREED_MEMBERS, waiting]),
      [{ code: "wait-missing-from-keel", task: "1.3", issueRef: ref("CAI-3"), ticket: "CAI-3", trigger: true }], wait.descriptionWait);
  }
});

void test("CAI-5430: a keel ticket that is not a project member gives keel-ticket-not-member naming the task and ticket", () => {
  assert.deepEqual(check([...AGREED_TASKS, task("1.3", "CAI-77")], AGREED_MEMBERS), [{ code: "keel-ticket-not-member", task: "1.3", ticket: "CAI-77" }]);
});

void test("CAI-6187: a resolved ticket gives no membership or state note, while unavailable reads still warn", () => {
  const tasks = [task("1.1", "CAI-77", { checked: true }), task("1.2", "CAI-2", { dependsOn: ["1.1"] })];
  const resolved = new Map([[issueKeyOf(ref("CAI-77")), { member: member("CAI-77", "unstarted"), membership: membershipRead([]) }]]);
  assert.deepEqual(check(tasks, [member("CAI-2", "started")], { resolved }), []);
  assert.deepEqual(check(tasks, [], { resolved, membership: { outcome: "unread" } }),
    [{ code: "keel-check-unavailable", read: "membership", reason: "unread", failure: null }]);
});

void test("CAI-5430: an open member the keel never names gives ticket-not-in-keel by name, and a triage, Done or canceled one does not", () => {
  const members = [...AGREED_MEMBERS, member("CAI-8", "backlog"), member("CAI-9", "started"), member("CAI-10", "triage"), member("CAI-11", "completed"), member("CAI-12", "canceled")];
  assert.deepEqual(check(AGREED_TASKS, members), [{ code: "ticket-not-in-keel", issueRef: ref("CAI-8") }, { code: "ticket-not-in-keel", issueRef: ref("CAI-9") }]);
});

void test("CAI-5430: task-state-disagrees for a ticked task whose ticket is canceled or open, and for an unticked task whose ticket is Done or canceled", () => {
  const cases: readonly (readonly [boolean, WorkflowCategory, boolean])[] = [
    [true, "completed", false], [true, "canceled", true], [true, "started", true], [false, "completed", true], [false, "canceled", true], [false, "unstarted", false],
  ];
  for (const [checked, category, disagrees] of cases) {
    const expected: KeelNote[] = disagrees ? [{ code: "task-state-disagrees", task: "1.3", issueRef: ref("CAI-3"), checked }] : [];
    assert.deepEqual(check([...AGREED_TASKS, task("1.3", "CAI-3", { checked })], [...AGREED_MEMBERS, member("CAI-3", category)]), expected, `${checked ? "ticked" : "unticked"} and ${category}`);
  }
});

const onlyInLinear = (number: string, ticket: string, blocker: string, planHasReverse = false): KeelNote => ({ code: "dependency-disagrees", task: number, ticket, blocker, planHasReverse });
const dependencies = (...args: Parameters<typeof check>) => check(...args).filter(({ code }) => code === "dependency-disagrees");
/** Four tasks in a chain through one without a ticket, and one task beside it. */
const CHAIN = [task("1.1", "CAI-1"), task("1.2", null, { noPr: "OPS", dependsOn: ["1.1"] }), task("1.3", "CAI-3", { dependsOn: ["1.2"] }), task("1.4", "CAI-4", { dependsOn: ["1.3"] }), task("1.5", "CAI-5")];
const linked = (blocked: string, blocker: string, categories: Readonly<Record<string, WorkflowCategory>> = {}) =>
  ["CAI-1", "CAI-3", "CAI-4", "CAI-5"].map((identifier) => member(identifier, categories[identifier] ?? "unstarted", identifier === blocked ? [blocker] : []));

void test("a Linear link gives a line only when the plan does not order its two tickets that way, directly or through other tasks", () => {
  const cases: readonly (readonly [string, string, string, readonly KeelNote[]])[] = [
    ["the plan has it directly, and its other dependencies are only in the plan", "CAI-4", "CAI-3", []],
    ["the plan has it through two tasks, one without a ticket", "CAI-4", "CAI-1", []],
    ["the plan has no order", "CAI-5", "CAI-1", [onlyInLinear("1.5", "CAI-5", "CAI-1")]],
    ["the plan has the reverse", "CAI-3", "CAI-4", [onlyInLinear("1.3", "CAI-3", "CAI-4", true)]],
    ["the plan has the reverse through other tasks", "CAI-1", "CAI-4", [onlyInLinear("1.1", "CAI-1", "CAI-4", true)]],
    ["the blocker is not in the plan", "CAI-5", "OPS-40", []],
  ];
  for (const [name, blocked, blocker, expected] of cases) assert.deepEqual(check(CHAIN, linked(blocked, blocker)), expected, name);
});

void test("a finished ticket at either end of a Linear link gives no line, and the newest read of the blocker decides", () => {
  for (const finished of ["completed", "canceled"] as const) {
    assert.deepEqual(dependencies(CHAIN, linked("CAI-5", "CAI-1", { "CAI-1": finished })), [], `blocker ${finished}`);
    assert.deepEqual(dependencies(CHAIN, linked("CAI-5", "CAI-1", { "CAI-5": finished })), [], `blocked ticket ${finished}`);
  }
  const closedAt = (readAt: number) => ({ blockerState: ({ identifier, category }: { identifier: string; category: WorkflowCategory }, since: number) => ({
    open: identifier === "CAI-1" && readAt > since ? false : category !== "completed" && category !== "canceled", identifier,
  }) });
  assert.deepEqual(dependencies(CHAIN, linked("CAI-5", "CAI-1"), closedAt(T0 + 1)), [], "a newer read shows the blocker closed");
  assert.deepEqual(dependencies(CHAIN, linked("CAI-5", "CAI-1"), closedAt(T0)), [onlyInLinear("1.5", "CAI-5", "CAI-1")], "that read is not newer");
  const readElsewhere = (linkCategory: WorkflowCategory, ownCategory: WorkflowCategory, linkReadAt: number, closedReadAt = -Infinity) => {
    const blocked = member("CAI-5", "unstarted", ["CAI-1"]);
    const holder = { member: { ...blocked, blockedBy: blocked.blockedBy.map((link) => ({ ...link, category: linkCategory })) }, membership: membershipRead([], at(linkReadAt)) };
    const own = linked("", "", { "CAI-1": ownCategory }).filter(({ identifier }) => identifier !== "CAI-5");
    return dependencies(CHAIN, own, { resolved: new Map([[issueKeyOf(ref("CAI-5")), holder]]), ...closedAt(T0 + closedReadAt) });
  };
  const line = [onlyInLinear("1.5", "CAI-5", "CAI-1")];
  assert.deepEqual(readElsewhere("completed", "unstarted", 1), [], "the newer link says finished, the older own read open");
  assert.deepEqual(readElsewhere("completed", "unstarted", -2), line, "the older link says finished, the newer own read open again");
  assert.deepEqual(readElsewhere("unstarted", "unstarted", -2, -1), line, "a third read that is older than the own read does not count");
});

const failedAfter = <Role extends "keel" | "membership">(observation: Observation<Role>, failure: string): Observation<Role> =>
  "latest" in observation ? { ...observation, latest: { ...observation.latest, sequence: 2, outcome: "failed", failure } } : observation;
const unavailable = (read: "keel" | "membership", reason: string, failure: string | null = null) => [{ code: "keel-check-unavailable", read, reason, failure }];

void test("CAI-5430: a keel read that is unread, failed, rejected or stale gives keel-check-unavailable naming it, never zero notes", () => {
  const drifted = [...AGREED_TASKS, task("1.3", null)];
  const cases: readonly (readonly [string, Observation<"keel">, ReturnType<typeof unavailable>])[] = [
    ["unread", { outcome: "unread" }, unavailable("keel", "unread")],
    ["failed after an accepted read", failedAfter(keelRead(drifted), "keel-truncated"), unavailable("keel", "failed", "keel-truncated")],
    ["rejected for one ticket in two tasks", failedAfter(keelRead(drifted), "keel-rejected:duplicate-ticket"), unavailable("keel", "failed", "keel-rejected:duplicate-ticket")],
    ["older than the stale limit", keelRead(drifted, at(-STALE_AFTER_MS - 1)), unavailable("keel", "stale")],
  ];
  for (const [name, keel, expected] of cases) assert.deepEqual(check([], AGREED_MEMBERS, { keel }), expected, name);
  const atLimit = { keel: keelRead(drifted, at(-STALE_AFTER_MS)), membership: membershipRead(AGREED_MEMBERS, at(-STALE_AFTER_MS)) };
  assert.deepEqual(check([], AGREED_MEMBERS, atLimit), [{ code: "task-without-ticket", task: "1.3" }], "at the limit it is current");
});

void test("CAI-5430: a keel whose first read failed names that failure, never a bare unread", () => {
  const firstFailed = (failure: string): Observation<"keel"> => ({
    scope: { role: "keel", ...KEEL_SOURCE }, latest: { sequence: 1, startedAt: at(0), readAt: at(0), sourceChangedAt: null, outcome: "failed", failure }, confirmed: null, lastGood: null,
  });
  for (const failure of ["keel-not-found", "keel-truncated", "keel-rejected:duplicate-ticket", "unauthorized"]) {
    assert.deepEqual(check([], AGREED_MEMBERS, { keel: firstFailed(failure) }), unavailable("keel", "failed", failure), failure);
  }
});

void test("CAI-5430: a keel read trailing the membership read by more than the allowed gap gives keel-check-unavailable", () => {
  const membership = membershipRead(AGREED_MEMBERS, at(0));
  const trailing = (gapMs: number) => check([], AGREED_MEMBERS, { keel: keelRead(AGREED_TASKS, at(-gapMs)), membership });
  assert.deepEqual(trailing(KEEL_BEHIND_MEMBERSHIP_MS), []);
  assert.deepEqual(trailing(KEEL_BEHIND_MEMBERSHIP_MS + 1), unavailable("keel", "behind-membership"));
  // Pinned to the chosen 15 minutes, so changing the constant either way turns one of these red.
  const chosenGapMs = 15 * 60_000;
  assert.deepEqual([trailing(chosenGapMs), trailing(chosenGapMs + 1)], [[], unavailable("keel", "behind-membership")]);
});

void test("CAI-5430: a membership read that is unread, absent, failed or stale gives keel-check-unavailable naming it", () => {
  const absent: Observation<"membership"> = { scope: { role: "membership" }, latest: { sequence: 1, startedAt: at(0), readAt: at(0), sourceChangedAt: null, outcome: "absent", failure: null }, confirmed: { sequence: 1, startedAt: at(0), readAt: at(0), sourceChangedAt: null, outcome: "absent", snapshot: null }, lastGood: null };
  const cases: readonly (readonly [string, Observation<"membership">, ReturnType<typeof unavailable>])[] = [
    ["unread", { outcome: "unread" }, unavailable("membership", "unread")],
    ["absent", absent, unavailable("membership", "absent")],
    ["failed", failedAfter(membershipRead(AGREED_MEMBERS), "rate-limited"), unavailable("membership", "failed", "rate-limited")],
    ["stale", membershipRead(AGREED_MEMBERS, at(-STALE_AFTER_MS - 1)), unavailable("membership", "stale")],
  ];
  for (const [name, membership, expected] of cases) assert.deepEqual(check(AGREED_TASKS, AGREED_MEMBERS, { membership }), expected, name);
  assert.deepEqual(check([], [], { keel: { outcome: "unread" }, membership: { outcome: "unread" } }), [...unavailable("keel", "unread"), ...unavailable("membership", "unread")], "both reads named");
  const old = { keel: keelRead(AGREED_TASKS, at(-1e9)), membership: membershipRead(AGREED_MEMBERS, at(-1e9)) };
  assert.deepEqual(check(AGREED_TASKS, AGREED_MEMBERS, { ...old, staleAfterMs: null }), [], "a null limit never makes a read stale");
});

void test("a blocker closed in the link and reopened in a newer read by issue ID restores dependency-disagrees under its current key", () => {
  const blocked = member("CAI-5", "unstarted", ["CAI-1"]);
  const closedLink = { ...blocked, blockedBy: blocked.blockedBy.map((link) => ({ ...link, category: "completed" as const })) };
  const members = [...linked("", "").filter(({ identifier }) => identifier !== "CAI-5" && identifier !== "CAI-1"), closedLink];
  const reopenedAt = (readAt: number) => ({
    blockerState: ({ issueRef, identifier, category }: { issueRef: ExternalRef; identifier: string; category: WorkflowCategory }, since: number) =>
      issueRef.externalId === "id-CAI-1" && readAt > since ? { open: true, identifier: "OPS-1" } : { open: category !== "completed" && category !== "canceled", identifier },
  });
  assert.deepEqual(dependencies(CHAIN, members, reopenedAt(T0)), []);
  assert.deepEqual(dependencies(CHAIN, members, reopenedAt(T0 + 1)), [onlyInLinear("1.5", "CAI-5", "OPS-1")]);
});
