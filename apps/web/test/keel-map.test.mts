import assert from "node:assert/strict";
import test, { before } from "node:test";

import ElkBundled from "elkjs/lib/elk.bundled.js";
import { webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

import type { fromElkResult, toElkGraph } from "../src/shared/diagram/elk-graph.ts";
import { mapKeel, mapViews, type KeelMap, type MapInput } from "../src/shared/keel-map/keelMap.ts";
import { MAP_STYLE } from "../src/shared/keel-map/mapStyle.ts";
import type { MAP_PRESET } from "../src/features/tracked-work/map/MapView.tsx";
import type { mapInputOf as MapInputOf } from "../src/features/tracked-work/map/mapInput.ts";
import { columnsHold } from "./support/diagram-columns.mts";
import { mapFixture } from "./support/keel-map-sample.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type Loaded = [{ toElkGraph: typeof toElkGraph; fromElkResult: typeof fromElkResult }, { mapInputOf: typeof MapInputOf }, { MAP_PRESET: typeof MAP_PRESET }];
let graph: Loaded[0];
let mapInputOf: Loaded[1]["mapInputOf"];
let preset: Loaded[2]["MAP_PRESET"];
before(async () => {
  [graph, { mapInputOf }, { MAP_PRESET: preset }] = await loadWebSsrModules([
    "/src/shared/diagram/elk-graph.ts", "/src/features/tracked-work/map/mapInput.ts", "/src/features/tracked-work/map/MapView.tsx",
  ]) as Loaded;
});

const drawn = (map: KeelMap) => map.nodes.map((node) => [node.id, node.column, node.muted ?? false, node.chips?.[0]?.text]);
const edgesOf = (map: KeelMap) => map.edges.map((edge) => [edge.id, edge.critical]);
const columnOfEachTask = (map: KeelMap) => [...map.nodeOfTask].map(([task, id]) => [task, map.nodes.find((node) => node.id === id)?.column]);
const waveOfEachTask = (input: MapInput, map: KeelMap) => [...map.nodeOfTask.keys()].map((task) => [task, input.tasks.find((entry) => entry.task === task)?.wave]);

void test("the folded view holds every finished group in one box, draws each open group in its wave's column, and names the wave", () => {
  const map = mapKeel(mapFixture, { kind: "folded" });
  assert.deepEqual(drawn(map), [["fold:finished", 1, false, undefined], ["fold:alpha:2", 2, false, "0 of 1 done"], ["fold:beta:2", 2, false, "0 of 1 done"], ["fold:beta:3", 3, false, "0 of 2 done"]]);
  assert.deepEqual(map.nodes.map((node) => node.label), ["2 done", "Wave 2 · Alpha", "Wave 2 · Beta", "Wave 3 · Beta"]);
  assert.deepEqual(edgesOf(map), [["fold:finished->fold:alpha:2", false], ["fold:finished->fold:beta:2", false], ["fold:beta:2->fold:beta:3", true], ["fold:finished->fold:beta:3", false]]);
  assert.deepEqual([map.finished, map.focus], [2, "fold:beta:2"]);
  assert.deepEqual([...map.targets].slice(0, 2), [["fold:finished", { kind: "finished" }], ["fold:alpha:2", { kind: "section", section: "alpha" }]]);
});

void test("an opened finished box shows its groups as boxes of their own, with no arrow into a finished group", () => {
  const map = mapKeel(mapFixture, { kind: "folded" }, true);
  assert.deepEqual(drawn(map)[0], ["fold:alpha:1", 1, false, "2 of 2 done"]);
  assert.deepEqual([map.finished, edgesOf(map).map(([id]) => id).filter((id) => String(id).endsWith("fold:alpha:1"))], [2, []]);
  assert.ok(edgesOf(map).some(([id]) => id === "fold:alpha:1->fold:beta:2"));
  // Alpha's first wave has open work again and its second is finished; the only link between them starts at a finished task.
  const states = new Map<string, MapInput["tasks"][number]["state"]>([["1.2", "ready"], ["1.3", "done"]]);
  const mixed = mapKeel({ ...mapFixture, tasks: mapFixture.tasks.map((task) => ({ ...task, state: states.get(task.task) ?? task.state })) }, { kind: "folded" });
  assert.deepEqual([mixed.nodeOfTask.get("1.3"), edgesOf(mixed).filter(([id]) => String(id).endsWith("->fold:finished"))], ["fold:finished", []]);
});

void test("a box names its open tasks by ticket or number and title, says how many more do not fit, and names no finished task", () => {
  const extra = [1, 2, 3, 4, 5].map((index) => ({ ...mapFixture.tasks[2]!, task: `5.${index}`, name: `Extra ${index}`, ticket: index === 1 ? "CAI-7" : null }));
  const { nodes } = mapKeel({ ...mapFixture, tasks: [...mapFixture.tasks, ...extra] }, { kind: "folded" }, true);
  const box = nodes.find((node) => node.id === "fold:alpha:2");
  assert.deepEqual(box?.description?.split("\n"), ["1.3 Step 1.3", "CAI-7 Extra 1", "5.2 Extra 2", "5.3 Extra 3", "+2 more"]);
  assert.match(box?.ariaLabel ?? "", /Extra 5/u);
  assert.equal(box?.hover?.split("\n").slice(0, 2).join(" | "), "Wave 2 · Alpha | 0 of 6 done");
  assert.match(box?.hover ?? "", /\nCAI-7 Extra 1\n[^]*Extra 5$/u);
  assert.equal(nodes.find((node) => node.id === "fold:alpha:1")?.description, undefined);
});

void test("CAI-7813: a long reason stays one line of the box, for the page to wrap", () => {
  const waitsFor = "the operator to name a machine that can run the whole check from start to end";
  const input = { ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.task === "2.2" ? { ...task, waitsFor, dependsOn: [] } : task)) };
  const box = mapKeel(input, { kind: "folded" }).nodes.find((node) => node.id === "fold:beta:3");
  assert.deepEqual([box?.descriptionByLine, box?.description?.split("\n")[1]], [true, `  Waits for: ${waitsFor}`]);
});

void test("an open task that waits says for which tickets, events and unread tickets, and one that waits for nothing says nothing", () => {
  const input = { ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.task === "2.2" ? { ...task, waitsFor: "the operator", dependsOn: ["2.1", "1.1", "1.3"], afterUnread: [{ ticket: "1.3", state: "not-read" as const }] } : task)) };
  const lines = (id: string) => mapKeel(input, { kind: "folded" }).nodes.find((node) => node.id === id)?.description?.split("\n");
  assert.deepEqual(lines("fold:beta:3")?.slice(0, 3), ["2.2 Step 2.2", "  Waits for: CAI-1", "  Waits for: the operator"]);
  assert.equal(lines("fold:beta:3")?.[3], "  After 1.3 (not read)");
  assert.deepEqual(lines("fold:beta:2"), ["CAI-1 Step 2.1"]);
});

void test("a task whose direct dependencies are finished still says which open task further back holds it, each once", () => {
  const states = new Map<string, MapInput["tasks"][number]["state"]>([["1.1", "ready"], ["1.3", "done"], ["2.1", "done"]]);
  const input = { ...mapFixture, tasks: mapFixture.tasks.map((task) => ({ ...task, state: states.get(task.task) ?? task.state, dependsOn: task.task === "2.2" ? ["2.1", "1.3"] : task.dependsOn })) };
  assert.deepEqual(mapKeel(input, { kind: "folded" }).nodes.find((node) => node.id === "fold:beta:3")?.description?.split("\n").slice(0, 2), ["2.2 Step 2.2", "  Waits for: 1.1"]);
});

void test("the map follows dependencies through a task waiting for rollout", () => {
  const input = { ...mapFixture, tasks: mapFixture.tasks.map((task) => task.task === "2.1" ? { ...task, state: "in-flight" as const, releasesDependents: true as const, dependsOn: ["1.1"] }
    : task.task === "2.2" ? { ...task, dependsOn: ["2.1"] } : task.task === "1.1" ? { ...task, state: "ready" as const } : task) };
  assert.deepEqual(mapKeel(input, { kind: "folded" }).nodes.find((node) => node.id === "fold:beta:3")?.description?.split("\n").slice(0, 2),
    ["2.2 Step 2.2", "  Waits for: 1.1"]);
});

void test("one unread prerequisite is named once, also while this project's tickets are not read and it has no key on the map", () => {
  const input = { ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.task === "2.1" ? { ...task, ticket: null, state: "not-read" as const }
    : task.task === "2.2" ? { ...task, dependsOn: ["2.1"], afterUnread: [{ ticket: "CAI-9", state: "not-read" as const }] } : task)) };
  assert.deepEqual(mapKeel(input, { kind: "folded" }).nodes.find((node) => node.id === "fold:beta:3")?.description?.split("\n").slice(0, 2), ["2.2 Step 2.2", "  After CAI-9 (not read)"]);
});

void test("CAI-7089: a waiting card with a known reason leaves out Waiting, and one without keeps it", () => {
  const chips = (more: Partial<MapInput["tasks"][number]>) => mapKeel({ ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.task === "2.2" ? { ...task, ...more } : task)) }, { kind: "wave", wave: 3 })
    .nodes.find((node) => node.id === "task:2.2")?.chips?.map((chip) => chip.text);
  assert.deepEqual(chips({ waitsFor: "the operator" }), ["Waits for: the operator"]);
  assert.deepEqual(chips({ afterUnread: [{ ticket: "CAI-9", state: "not-read" }] }), ["After CAI-9 (not read)"]);
  // An open earlier task is only an arrow here, so the card has no words for it.
  assert.deepEqual(chips({}), ["Waiting"]);
  assert.deepEqual(chips({ state: "in-flight", waitsFor: "the operator" }), ["In flight", "Waits for: the operator"]);
});

void test("the map takes its marked path from the page's longest chain of open work", () => {
  const detail = webV1WorstCasePage.selection.kind === "project" ? webV1WorstCasePage.selection.detail : assert.fail("no project");
  const keel = { ...detail.keel!, criticalPath: ["9.1"], openCriticalPath: ["9.2", "9.3"] };
  assert.deepEqual(mapInputOf({ ...detail, keel })?.criticalPath, ["9.2", "9.3"]);
});

void test("an open task without links stands on the map, and a section view keeps it in Not linked", () => {
  const map = mapKeel(mapFixture, { kind: "folded" });
  assert.deepEqual([map.nodeOfTask.get("2.3"), map.tray], ["fold:beta:3", []]);
  assert.deepEqual(mapKeel(mapFixture, { kind: "section", section: "beta" }).tray.map((task) => task.task), ["2.3"]);
});

void test("a group with an unread ticket never folds away, and a project with every task done is one box", () => {
  const all = (state: "done" | "not-read", only?: string) => ({ ...mapFixture, tasks: mapFixture.tasks.map((task) => (only === undefined || task.task === only ? { ...task, state } : task)) });
  assert.ok(mapKeel(all("not-read", "1.2"), { kind: "folded" }).nodes.some((node) => node.id === "fold:alpha:1"));
  const done = mapKeel(all("done"), { kind: "folded" });
  assert.deepEqual([done.nodes.map((node) => node.label), done.edges, done.finished], [["6 done"], [], 6]);
});

void test("the wave view draws its tasks with their direct dependencies and dependents muted in their own columns, and only a task with a ticket opens", () => {
  const map = mapKeel(mapFixture, { kind: "wave", wave: 2 });
  assert.deepEqual(drawn(map), [
    ["task:1.1", 1, true, "Done"], ["task:1.2", 1, true, "Done"], ["task:1.3", 2, false, "In flight"], ["task:2.1", 2, false, "Ready"], ["task:2.2", 3, true, "Waiting"],
  ]);
  assert.deepEqual(edgesOf(map), [["task:1.1->task:1.3", false], ["task:1.1->task:2.1", false], ["task:1.2->task:2.1", false], ["task:2.1->task:2.2", true]]);
  assert.deepEqual([...map.targets], [["task:2.1", { kind: "task", task: "2.1" }]]);
  assert.equal(map.nodes.find((node) => node.id === "task:2.1")?.label, "2.1 CAI-1");
  assert.equal(map.nodes.find((node) => node.id === "task:1.3")?.label, "1.3");
  assert.deepEqual([map.focus, mapKeel(mapFixture, { kind: "wave", wave: 3 }).tray.map((task) => task.task), mapKeel(mapFixture, { kind: "wave", wave: 1 }).tray], ["task:2.1", ["2.3"], []]);
});

void test("a folded box counts its tasks whose ticket was not read or not found, and a box without one says nothing of it", () => {
  const states = new Map<string, MapInput["tasks"][number]["state"]>([["1.1", "not-read"], ["1.2", "not-found"], ["2.1", "not-read"]]);
  const { nodes } = mapKeel({ ...mapFixture, tasks: mapFixture.tasks.map((task) => ({ ...task, state: states.get(task.task) ?? task.state })) }, { kind: "folded" });
  assert.deepEqual(nodes.map((node) => node.chips?.map(({ text, tone }) => `${text} ${tone}`)), [
    ["0 of 2 done neutral", "1 not read warning", "1 not found critical"], ["0 of 1 done neutral"], ["0 of 1 done neutral", "1 not read warning"], ["0 of 2 done neutral"],
  ]);
  assert.equal(nodes[0]?.ariaLabel, "Wave 1 · Alpha, 0 of 2 done, 1 not read, 1 not found, open: 1.1 Step 1.1, 1.2 Step 1.2");
});

void test("the section view keeps a task linked only to another section in its wave's column, and has no focus when the next critical step is elsewhere", () => {
  const map = mapKeel(mapFixture, { kind: "section", section: "alpha" });
  assert.deepEqual(drawn(map).map(([id, column]) => [id, column]), [["task:1.1", 1], ["task:1.2", 1], ["task:1.3", 2]]);
  assert.deepEqual([edgesOf(map).map(([id]) => id), map.tray, map.focus], [["task:1.1->task:1.3"], [], null]);
  assert.deepEqual(mapKeel(mapFixture, { kind: "section", section: "beta" }).tray.map((task) => task.task), ["2.3"]);
});

void test("the views are everything folded, then each section, then each wave", () => {
  assert.deepEqual(mapViews(mapFixture).map((choice) => choice.label), ["All sections and waves", "Alpha", "Beta", "Wave 1", "Wave 2", "Wave 3"]);
});

void test("every keel state has its own label and tone", () => {
  assert.deepEqual(Object.entries(MAP_STYLE.states).map(([state, { label, tone }]) => [state, label, tone]), [
    ["done", "Done", "success"], ["in-flight", "In flight", "info"], ["ready", "Ready", "warning"], ["waiting", "Waiting", "neutral"],
    ["not-read", "Not read", "warning"], ["not-found", "Not found", "critical"],
  ]);
});

async function columnsHoldUnderElk(map: KeelMap): Promise<boolean> {
  const request = graph.toElkGraph(map.nodes, map.edges, preset);
  assert.ok(request.ok);
  return columnsHold(map.nodes, graph.fromElkResult(await new ElkBundled.default().layout(request.graph), request.graph));
}

void test("on the Web V1 page keel every view keeps each task in its wave's column, folds one box per section and wave, and trays nothing", async () => {
  const detail = webV1WorstCasePage.selection.kind === "project" ? webV1WorstCasePage.selection.detail : assert.fail("the Web V1 sample selects a project");
  const input = mapInputOf(detail) ?? assert.fail("the Web V1 sample has a keel");
  const edgeCount = input.tasks.reduce((total, task) => total + task.dependsOn.length, 0);
  const dependedOn = new Set(input.tasks.flatMap((task) => task.dependsOn));
  const unlinked = input.tasks.filter((task) => task.dependsOn.length === 0 && !dependedOn.has(task.task)).map((task) => task.task);
  const folds = new Set(input.tasks.map((task) => `${task.section.id}:${task.wave}`));
  assert.ok(edgeCount > 0 && unlinked.length > 0);

  const folded = mapKeel(input, { kind: "folded" }, true);
  assert.deepEqual([folded.nodes.length, folded.tray], [folds.size, []]);
  const choices = mapViews(input).slice(1);
  const views = choices.map((choice) => mapKeel(input, choice.view));
  const waveViews = choices.flatMap((choice) => choice.view.kind === "wave" ? [mapKeel(input, choice.view)] : []);
  assert.equal(waveViews.reduce((total, map) => total + map.edges.length, 0), 2 * edgeCount);
  for (const map of [folded, ...views]) assert.deepEqual(columnOfEachTask(map), waveOfEachTask(input, map));
  assert.equal(await columnsHoldUnderElk(folded), true);
});

void test("CAI-6173: a stalled in-flight task shows Stalled on its node with the reason in its label, copied from the page keel", () => {
  const stalled = { ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.task === "1.3" ? { ...task, warning: { reason: "open-prerequisite", tasks: ["1.1"] } } as const : task)) };
  const node = mapKeel(stalled, { kind: "wave", wave: 2 }).nodes.find((entry) => entry.id === "task:1.3");
  assert.deepEqual(node?.chips?.map((entry) => [entry.text, entry.title]), [["In flight", undefined], ["Stalled", "Waits on 1.1"]]);
  assert.match(node?.ariaLabel ?? "", /in flight, stalled: Waits on 1\.1,/u);
  assert.equal(mapKeel(mapFixture, { kind: "wave", wave: 2 }).nodes.find((entry) => entry.id === "task:1.3")?.chips?.length, 1);
  const detail = webV1WorstCasePage.selection.kind === "project" ? webV1WorstCasePage.selection.detail : assert.fail("no project");
  const [first] = detail.keel!.tasks;
  const keel = { ...detail.keel!, tasks: detail.keel!.tasks.map((task) => (task === first ? { ...task, state: "in-flight", warning: { reason: "no-lane-or-pr" } } as const : task)) };
  assert.deepEqual(mapInputOf({ ...detail, keel })?.tasks[0]?.warning, { reason: "no-lane-or-pr" });
});

void test("CAI-6174: a task the page says has no ticket shows its title and No ticket on its card, and a task whose ticket is not read shows neither", () => {
  const detail = webV1WorstCasePage.selection.kind === "project" ? webV1WorstCasePage.selection.detail : assert.fail("no project");
  const base = detail.keel!.tasks[0]!;
  const longTitle = "Write the example runbook for the nightly export so that a new owner can follow it unaided";
  const task = (number: string, ticket?: NonNullable<typeof base.ticket> | null) => ({ ...base, task: number, title: longTitle, state: "done" as const, dependsOn: [], ticket });
  const tasks = mapInputOf({ ...detail, taskMapping: [], keel: { ...detail.keel!, tasks: [task("2.3", null), task("2.4"), task("2.5", { where: "external", identifier: "EXT-3" })] } })!.tasks;
  const map = mapKeel({ criticalPath: [], tasks: [{ ...tasks[0]!, dependsOn: [] }, { ...tasks[1]!, dependsOn: ["2.3"] }, { ...tasks[2]!, dependsOn: ["2.3"] }] }, { kind: "section", section: tasks[0]!.section.id });
  assert.deepEqual(map.nodes.map((node) => [node.label, node.title, node.chips?.map((chip) => chip.text), node.ariaLabel.replace(/, wave .*$/u, "")]), [
    [`2.3 ${longTitle}`, `2.3 ${longTitle}`, ["Done", "No ticket"], `Task 2.3, ${longTitle}, no ticket, done`],
    ["2.4", undefined, ["Done"], "Task 2.4, done"],
    ["2.5 EXT-3 · External", undefined, ["Done"], "Task 2.5, EXT-3, External, done"],
  ]);
  assert.deepEqual([...map.targets.keys()], ["task:2.5"]);
  const split = mapKeel({ criticalPath: [], tasks: [{ ...tasks[0]!, dependsOn: [] }, { ...tasks[0]!, task: "2.6", state: "waiting", part: "A", waitsFor: "a reply", dependsOn: ["2.3"] }] }, { kind: "section", section: tasks[0]!.section.id });
  assert.deepEqual(split.nodes[1]?.chips?.map((chip) => [chip.text, chip.title]), [["Wave 1A", undefined], ["No ticket", "No ticket"], ["Waits for: a reply", "Waits for: a reply"]]);
});
