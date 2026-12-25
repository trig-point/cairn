import assert from "node:assert/strict";
import test from "node:test";
import { planKeel, type KeelMember } from "../src/keel-plan.ts";
import { earlierTasks, orderReadyTasks, splitWaves } from "../src/keel.ts";

const task = (id: string, dependsOn: readonly string[] = [], ticket: string | null = null, checked = false) => ({ task: id, checked, ticket, dependsOn });
const graph = [
  task("3.10", [], "CAI-11"),
  task("3.2", [], "CAI-12"),
  task("4.1", ["3.2"], "CAI-21"),
  task("4.2", ["3.10"], "CAI-22"),
];
const openMembers: KeelMember[] = ["CAI-11", "CAI-21", "CAI-22"].map((identifier) => ({ identifier, category: "started" }));

await test("critical paths break ties by task ID and the ready set follows finished prerequisites", () => {
  assert.deepEqual(planKeel(graph, null).criticalPath.map((step) => step.task), ["3.2", "4.1"]);
  assert.deepEqual(planKeel([task("3.10"), task("3.2c-i"), task("3.2c")], null).criticalPath, [{ task: "3.2c", state: "open" }]);
  const plan = planKeel(graph, [...openMembers, { identifier: "CAI-12", category: "canceled" }]);
  assert.deepEqual(plan.openCriticalPath, [{ task: "3.10", state: "open" }, { task: "4.2", state: "open" }]);
  assert.deepEqual(plan.ready, ["3.10", "4.1"]);
});

await test("a ticket with unknown membership is never ready and never finished by its checkbox", () => {
  const checkedBase = [task("1.1", [], "CAI-11", true), task("1.2", ["1.1"], "CAI-12")];
  for (const members of [null, [{ identifier: "CAI-12", category: "unstarted" }] satisfies KeelMember[]]) {
    const plan = planKeel(checkedBase, members);
    assert.deepEqual(plan.tasks.map((entry) => entry.state), ["unknown", members === null ? "unknown" : "open"]);
    assert.deepEqual(plan.ready, []);
  }
});

await test("resolved tickets finish a task with unread membership and local membership still wins", () => {
  const tasks = [task("1.1", [], "CAI-11"), task("1.2", ["1.1"], "CAI-12"), task("1.3", [], "CAI-13")];
  const resolved = [{ identifier: "cai-11", category: "canceled" }, { identifier: "CAI-12", category: "unstarted" }] satisfies KeelMember[];
  const unread = planKeel(tasks, null, resolved);
  assert.deepEqual(unread.tasks.map(({ state, wave }) => [state, wave]), [["finished", 1], ["open", 2], ["unknown", 1]]);
  assert.deepEqual(unread.ready, ["1.2"]);
  const local = planKeel(tasks, [{ identifier: "cai-11", category: "started" }], resolved);
  assert.deepEqual([local.tasks[0]?.state, local.ready], ["open", ["1.1"]]);
});

await test("a task is released only when its whole prerequisite chain is finished", () => {
  const chain = [task("1.1", [], "CAI-11"), task("1.2", ["1.1"], null, true), task("1.3", ["1.2"]), task("1.4", [])];
  for (const [members, ready] of [
    [null, ["1.4"]],
    [[{ identifier: "CAI-11", category: "started" }], ["1.1", "1.4"]],
    [[{ identifier: "CAI-11", category: "completed" }], ["1.3", "1.4"]],
  ] as const) {
    const plan = planKeel(chain, members);
    assert.equal(plan.tasks[1]!.state, "finished");
    assert.deepEqual(plan.ready, ready, JSON.stringify(members));
  }
});

await test("CAI-6069: an open task that waits for an event is not ready, with or without a ticket, and keeps its state, wave and path", () => {
  const members: KeelMember[] = [{ identifier: "CAI-12", category: "unstarted" }, { identifier: "CAI-13", category: "completed" }];
  const free = [task("1.1"), task("1.2", [], "CAI-12"), task("1.3", [], "CAI-13"), task("1.4", ["1.3"])];
  const held = free.map((entry) => (entry.task === "1.4" ? entry : { ...entry, waitsFor: "three green nights" }));
  const plan = planKeel(held, members);
  assert.deepEqual(plan.ready, ["1.4"], "a finished task's own wait holds nothing back");
  assert.deepEqual({ ...plan, ready: [] }, { ...planKeel(free, members), ready: [] });
  assert.deepEqual(planKeel(free, members).ready, ["1.1", "1.2", "1.4"]);
});

await test("a task with more dependencies than Math.max takes as arguments still plans", () => {
  const wide = Array.from({ length: 200_000 }, (_, index) => task(`2.${index + 1}`));
  const plan = planKeel([...wide, task("3.1", wide.map((entry) => entry.task))], null);
  assert.equal(plan.tasks.at(-1)!.wave, 2);
  assert.deepEqual(plan.criticalPath.map((step) => step.task), ["2.1", "3.1"]);
});

type State = Parameters<typeof splitWaves>[0][number]["state"];
const node = (id: string, wave: number, state: State = "ready", dependsOn: readonly string[] = []) => ({ task: id, wave, state, dependsOn });
const wide = (count: number) => Array.from({ length: count }, (_, index) => node(`1.${index + 1}`, 1));
const lettersOf = (tasks: Parameters<typeof splitWaves>[0], freeLanes: number | null) => Object.fromEntries(splitWaves(tasks, freeLanes));

await test("a task whose ticket was not read or not found gets no part and takes no place in one", () => {
  const unread = [node("1.1", 1, "not-read"), node("1.2", 1, "not-found"), node("1.3", 1), node("1.4", 1, "waiting"), node("1.5", 1)];
  assert.deepEqual(lettersOf(unread, 1), { "1.3": "A", "1.5": "B", "1.4": "C" });
});

await test("a wave splits into parts of at most the free-lane count, blockers of the next wave first, then ready, then file order", () => {
  const mixed = [
    node("1.1", 1), node("1.2", 1, "waiting"), node("1.3", 1, "done"), node("1.4", 1, "in-flight"), node("1.5", 1), node("1.6", 1),
    node("2.1", 2, "waiting", ["1.5"]), node("2.2", 2, "done", ["1.2"]), node("3.1", 3, "waiting", ["2.1"]),
  ];
  for (const [name, tasks, freeLanes, expected] of [
    ["unknown keeps every wave whole", mixed, null, {}],
    ["zero keeps every wave whole", mixed, 0, {}],
    ["a non-integer count keeps every wave whole", mixed, 1.5, {}],
    ["an exact fit keeps the wave whole; done and in-flight are never counted", mixed, 4, {}],
    // A ready blocker, then a waiting one (a done dependent still makes 1.2 a blocker), then ready non-blockers.
    ["blockers past the count spill into B ahead of non-blockers", mixed, 1, { "1.5": "A", "1.2": "B", "1.1": "C", "1.6": "D" }],
    ["two blockers with count 1 take A and B", [node("1.1", 1), node("1.2", 1), node("1.3", 1), node("2.1", 2, "waiting", ["1.2", "1.3"])], 1, { "1.2": "A", "1.3": "B", "1.1": "C" }],
    ["a fitting wave stays whole beside a splitting one, and the last wave splits without blockers", [...wide(2), node("2.1", 2, "waiting", ["1.1"]), node("2.2", 2, "waiting"), node("2.3", 2)], 2, { "2.3": "A", "2.1": "A", "2.2": "B" }],
  ] as const) {
    assert.deepEqual(lettersOf(tasks, freeLanes), expected, name);
  }
});

await test("CAI-6069: a task that waits for an event takes no lane and no part, and what it depends on still goes first", () => {
  const waitsFor = "three green nights";
  const tasks = [node("1.1", 1), node("1.2", 1), { ...node("1.3", 1, "waiting"), waitsFor }, { ...node("2.1", 2, "waiting", ["1.2"]), waitsFor }];
  assert.deepEqual(lettersOf(tasks, 2), {}, "two startable tasks fit two lanes");
  assert.deepEqual(lettersOf(tasks, 1), { "1.2": "A", "1.1": "B" });
});

await test("part letters are bijective past Z: AA follows Z and BA follows AZ", () => {
  const letters = [...splitWaves(wide(53), 1).values()];
  assert.deepEqual([letters[0], letters[25], letters[26], letters[51], letters[52]], ["A", "Z", "AA", "AZ", "BA"]);
  assert.equal(new Set(letters).size, 53);
});

void test("the earlier tasks of a task are its whole chain in plan order, each after its own dependencies, without the task itself", () => {
  const tasks = Object.entries({ "1.1": ["2.1"], "1.2": [], "1.3": [], "2.1": [], "3.1": ["1.2", "1.1"], "3.2": ["3.1"], "4.1": ["4.3"], "4.2": [], "4.3": [], "5.1": ["4.2", "4.3"] }).map(([task, dependsOn]) => ({ task, dependsOn }));
  const earlier = (task: string) => earlierTasks(tasks, task).map((entry) => entry.task);
  assert.deepEqual(earlier("5.1"), ["4.2", "4.3"], "4.1 is outside the chain and moves nothing in it");
  assert.deepEqual([earlier("3.1"), earlier("3.2"), earlier("1.3")], [["2.1", "1.1", "1.2"], ["2.1", "1.1", "1.2", "3.1"], []]);
});

await test("ready tasks go by the plan's list, then the tasks waiting behind, then the class, then the plan", () => {
  type Row = Parameters<typeof orderReadyTasks>[0][number];
  const row = (id: string, dependsOn: readonly string[] = [], more: Partial<Row> = {}): Row => ({ task: id, dependsOn, complexity: null, finished: false, ...more });
  const rows = [
    row("1.1"), row("1.2", [], { complexity: "mechanical" }), row("1.3", [], { complexity: "judgment" }), row("1.4", [], { complexity: "standard" }),
    row("1.5"), row("1.6"), row("1.7"), row("2.1", ["1.5"]), row("2.2", ["2.1"]), row("2.3", ["1.6"]), row("2.4", ["1.7"], { finished: true }),
  ];
  const ready = new Set(["1.1", "1.2", "1.3", "1.4", "1.5", "1.6", "1.7"]);
  const order = (next: readonly string[] = []) => orderReadyTasks(rows, ready, next).map(({ task, why }) => `${task} ${why}`);
  assert.deepEqual(order(), ["1.5 2", "1.6 1", "1.3 0", "1.4 0", "1.2 0", "1.1 0", "1.7 0"]);
  assert.deepEqual(order(["2.2", "1.1", "1.4"]).slice(0, 3), ["1.1 listed", "1.4 listed", "1.5 2"]);
});
