import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProjectDetail } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

import { chooseView, mapKeel, mapViews, type MapInput } from "../src/shared/keel-map/keelMap.ts";
import type { mapPreset as MapPreset, MapView as MapViewComponent, viewKey as ViewKey } from "../src/features/tracked-work/map/MapView.tsx";
import type { mapInputOf as MapInputOf, mapUnavailable as MapUnavailable } from "../src/features/tracked-work/map/mapInput.ts";
import type { ProjectView as ProjectViewComponent, shownView as ShownView } from "../src/features/tracked-work/ProjectView.tsx";
import { UI_ZOOM_PERCENTS } from "../src/features/settings/uiZoom.ts";
import { projectNoteLines, recordText } from "../src/features/tracked-work/railText.ts";
import { mapFixture } from "./support/keel-map-sample.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let mapInputOf: typeof MapInputOf;
let mapUnavailable: typeof MapUnavailable;
let MapView: typeof MapViewComponent;
let viewKey: typeof ViewKey;
let mapPreset: typeof MapPreset;
let ProjectView: typeof ProjectViewComponent;
let shownView: typeof ShownView;
before(async () => {
  const [input, view, project] = await loadWebSsrModules([
    "/src/features/tracked-work/map/mapInput.ts", "/src/features/tracked-work/map/MapView.tsx", "/src/features/tracked-work/ProjectView.tsx",
  ]) as [{ mapInputOf: typeof MapInputOf; mapUnavailable: typeof MapUnavailable }, { mapPreset: typeof MapPreset; MapView: typeof MapViewComponent; viewKey: typeof ViewKey }, { ProjectView: typeof ProjectViewComponent; shownView: typeof ShownView }];
  ({ mapInputOf, mapUnavailable } = input);
  ({ mapPreset, MapView, viewKey } = view);
  ({ ProjectView, shownView } = project);
});

const detail: ProjectDetail = webV1WorstCasePage.selection.kind === "project" ? webV1WorstCasePage.selection.detail : assert.fail("the Web V1 sample selects a project");
const tasksOf = (shown: ProjectDetail) => mapInputOf(shown)?.tasks ?? assert.fail("the detail has a keel");
const visibleText = (markup: string) => markup.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim();

void test("a task shows a ticket key only where the page maps it and holds the ticket, and its section reads as number and title", () => {
  const tasks = tasksOf(detail);
  const mapping = detail.taskMapping[0] ?? assert.fail("the sample maps tasks");
  const member = detail.members?.find((entry) => entry.issueRef.externalId === mapping.issueRef.externalId) ?? assert.fail("the mapped ticket is a member");
  assert.equal(tasks.find((task) => task.task === mapping.task)?.ticket, member.identifier);
  assert.equal(tasks.filter((task) => task.ticket !== null).length, detail.taskMapping.filter((entry) => detail.members?.some((held) => held.issueRef.externalId === entry.issueRef.externalId)).length);
  assert.equal(tasks.find((task) => task.task === "1.0")?.section.label, "1. Foundations: contract, config, web scaffold");
  assert.deepEqual(tasksOf({ ...detail, members: null }).filter((task) => task.ticket !== null), []);
  assert.equal(tasksOf({ ...detail, keel: { ...detail.keel!, sections: [] } })[0]?.section.label, "Section 1");
  assert.equal(mapInputOf({ ...detail, keel: null }), null);
  const keel = detail.keel!;
  const waiting = { ...keel.tasks[0]!, state: "in-flight" as const, releasesDependents: true as const };
  assert.equal(tasksOf({ ...detail, keel: { ...keel, tasks: [waiting] } })[0]?.releasesDependents, true);
});

void test("Map is disabled with its reason: no keel, or the Keel section not set up", () => {
  const none = { ...detail, keel: null };
  assert.deepEqual([mapUnavailable(detail, new Set()), mapUnavailable(none, new Set()), mapUnavailable(none, new Set(["keel"]))], [null, "No keel", "Keel not set up"]);
  assert.deepEqual([shownView("map", null), shownView("map", "No keel"), shownView("issues", null)], ["map", "issues", "issues"]);
});

void test("each Map view gets its own diagram key, so a view change remounts the diagram and fits it again", () => {
  const views = mapViews(mapFixture).map((choice) => viewKey(choice.view));
  assert.ok(views.length > 2, "the sample offers folded, section and wave views");
  assert.equal(new Set(views).size, views.length);
  assert.equal(viewKey({ kind: "folded" }), viewKey({ kind: "folded" }));
});

void test("the map's boxes scale their width with every zoom setting, a naming box wider", () => {
  const widths = (naming: boolean) => UI_ZOOM_PERCENTS.map((percent) => `${percent}: ${mapPreset(percent, naming).nodeWidth}`);
  assert.deepEqual(widths(false), ["80: 176", "90: 198", "100: 220", "110: 242", "125: 275", "150: 330"]);
  assert.deepEqual(widths(true), ["80: 240", "90: 270", "100: 300", "110: 330", "125: 375", "150: 450"]);
});

void test("the project view keeps the task panel outside both tabs, and the Map tab shows only its own view", () => {
  const entry = trackedWorkSamplePage().rail[0] ?? assert.fail("the sample has a project");
  const markup = renderToStaticMarkup(createElement(ProjectView, {
    entry, mapUnavailable: null, issues: createElement("i", { "data-issues": "" }), map: createElement("i", { "data-map": "" }), taskPanel: createElement("i", { "data-panel": "" }),
  }));
  assert.match(markup, /data-issues=""/u);
  assert.match(markup, /data-panel=""/u);
  assert.doesNotMatch(markup, /data-map=""/u);
  assert.match(markup, /<\/div><i data-panel=""><\/i><\/div>$/u, "the panel follows the tab content as its sibling");
});

void test("CAI-6641: the header shows one line for each owner without access, apart from the failed reads", () => {
  const entry = trackedWorkSamplePage().rail[0] ?? assert.fail("the sample has a project");
  const notes = projectNoteLines({ ...detail, noAccess: ["acme", "example-org"], failedReads: [{ read: "merge", subject: "other/app#1", failure: "rate-limited" }], notes: [] }, null);
  const shown = visibleText(renderToStaticMarkup(createElement(ProjectView, { entry, notes })));
  assert.match(shown, /No access to acme on GitHub No access to example-org on GitHub Not read for this project PR other\/app#1 not read: rate-limited/u);
});

void test("the project view lists its workflow read problem", () => {
  const problem = ".cairn/workflow.json not read: not valid JSON";
  const missing = '.cairn/workflow.json: no status "Waiting" in any team';
  const notes = projectNoteLines({ ...detail, workflow: { statuses: [], problems: [{ kind: "read", text: problem }, { kind: "status", text: missing }] } }, null);
  assert.ok(notes.failedReads.includes(problem));
  assert.ok(notes.notes.includes(missing));
  assert.equal(notes.failedReads.includes(missing), false);
  const access = projectNoteLines({ ...detail, noAccess: ["example"], workflow: { statuses: [], problems: [{ kind: "access", owner: "example", text: "no access" }] } }, null);
  assert.deepEqual([access.noAccess, access.failedReads], [["No access to example on GitHub"], []]);
  assert.equal(projectNoteLines({ ...detail, workflow: { statuses: [], problems: [] } }, null).failedReads.includes(problem), false);
});

void test("the header names only the recorded parts of who added the project and who set its orchestrator", () => {
  const entry = trackedWorkSamplePage().rail[0] ?? assert.fail("the sample has a project");
  const director = { kind: "director", name: "example-director" } as const;
  const shown = (record: Parameters<typeof recordText>[0]) =>
    [...renderToStaticMarkup(createElement(ProjectView, { entry, record: recordText(record) })).matchAll(/<p class="tracked-work-project__meta">([^<]*)<\/p>/gu)].map((paragraph) => paragraph[1]);
  assert.equal(recordText({}), undefined);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ProjectView, { entry, record: recordText({}) })), /Added by|Orchestrator set by|not recorded|<p class="tracked-work-project__meta"><\/p>/u);
  assert.deepEqual([
    shown({ addedBy: { kind: "operator" } }), shown({ orchestratorSetBy: { kind: "director", name: null } }),
    shown({ addedBy: { kind: "initiative" }, orchestratorSetBy: director }), shown({ addedBy: director, orchestratorSetBy: { kind: "operator" } }),
  ], [
    ["Added by: operator"], ["Orchestrator set by: director"],
    ["Added by: initiative · Orchestrator set by: example-director"], ["Added by: example-director · Orchestrator set by: operator"],
  ]);
});

type ViewProps = Parameters<typeof MapViewComponent>[0];
/** The Not linked list is part of a section or wave view, so these draw the sample's section that has one. */
const mapMarkup = (input: ViewProps["input"], notInKeel = 0, initialView: ViewProps["initialView"] = { kind: "section", section: "beta" }) =>
  renderToStaticMarkup(createElement(MapView, { input, notInKeel, initialView, onOpenTask: () => undefined }));

void test("the map offers every view, shows the not-in-keel count, and lists unlinked tasks with only a ticketed one openable", () => {
  const markup = mapMarkup({ ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.task === "2.3" ? { ...task, ticket: "CAI-9" } : task)) }, 2);
  assert.match(markup, /data-keel-line="">2 tickets not in the keel</u);
  assert.deepEqual([...markup.matchAll(/<option[^>]*>([^<]*)<\/option>/gu)].map((option) => option[1]), ["All sections and waves", "Alpha", "Beta", "Wave 1", "Wave 2", "Wave 3"]);
  assert.match(visibleText(markup), /Not linked to other tasks 1 2\.3 CAI-9 Waiting/u);
  assert.match(markup, /<button type="button"><code>2\.3<\/code> CAI-9<\/button>/u);
  assert.doesNotMatch(mapMarkup(mapFixture), /data-keel-line|<button type="button"><code>/u);
  assert.match(mapMarkup(mapFixture), /<li class="tracked-map__tray-task" data-state="waiting"><code>2\.3<\/code>/u);
});

void test("CAI-6114: the Not linked tray starts collapsed behind a pill that shows its count", () => {
  const markup = mapMarkup(mapFixture);
  assert.match(markup, /<button type="button" class="tracked-map__tray-toggle" aria-expanded="false" aria-controls="([^"]+)">Not linked \(1\)<\/button><section id="\1" aria-label="Not linked" class="tracked-map__tray" hidden="">/u);
});

void test("CAI-6114: a keel with every task linked shows no Not linked pill", () => {
  const markup = mapMarkup({ ...mapFixture, tasks: mapFixture.tasks.filter((task) => task.task !== "2.3") });
  assert.match(markup, /tracked-map__canvas/u);
  assert.doesNotMatch(markup, /Not linked/u);
});

void test("the view of everything has no Not linked list, and says so when every task is done", () => {
  const whole = (input: ViewProps["input"]) => mapMarkup(input, 0, { kind: "folded" });
  assert.doesNotMatch(whole(mapFixture), /Not linked|All 6 tasks done/u);
  const done = whole({ ...mapFixture, tasks: mapFixture.tasks.map((task) => ({ ...task, state: "done" })) });
  assert.match(done, />All 6 tasks done</u);
  assert.match(done, /tracked-map__canvas/u);
});

void test("a stacked box is no wider than the map and the waves run downwards", () => {
  const stacked = mapPreset(150, true, 390);
  assert.deepEqual([stacked.nodeWidth, stacked.elkOptions["elk.direction"], mapPreset(150, true).elkOptions["elk.direction"]], [415, "DOWN", "RIGHT"]);
});

void test("CAI-7813: a task's name drops its own ticket key, and keeps another ticket's key", () => {
  const mapping = detail.taskMapping[0] ?? assert.fail("the sample maps tasks");
  const key = detail.members!.find((member) => member.issueRef.externalId === mapping.issueRef.externalId)!.identifier;
  const name = (title: string, number = mapping.task) =>
    tasksOf({ ...detail, keel: { ...detail.keel!, tasks: detail.keel!.tasks.map((task) => (task.task === number ? { ...task, title } : task)) } }).find((task) => task.task === number)?.name;
  assert.deepEqual([name(`${key}: ship the form`), name("OTHER-9: ship the form"), name("ship the form")], ["ship the form", "OTHER-9: ship the form", "ship the form"]);
});

void test("CAI-7813: the header keeps every warning in one counted line and folds the rest into Details", () => {
  const entry = trackedWorkSamplePage().rail[0] ?? assert.fail("the sample has a project");
  const notes = { noAccess: ["No access to acme on GitHub"], failedReads: ["PR other/app#1 not read: rate-limited"], notes: ["A note"] };
  const markup = renderToStaticMarkup(createElement(ProjectView, { entry, notes, mapUnavailable: null, record: "Added by: operator" }));
  assert.match(markup, /<p class="tracked-work-project__warnings" title="No access to acme on GitHub\nPR other\/app#1 not read: rate-limited"><span class="tracked-work-project__warnings-count">2 warnings<\/span><span class="tracked-work-project__warnings-text">: No access to acme on GitHub; PR other\/app#1 not read: rate-limited<\/span><\/p>/u);
  const [shown, folded] = markup.split(/<div id="[^"]*" class="tracked-work-project__details" hidden="">/u);
  assert.doesNotMatch(shown!, /Added by|A note/u);
  assert.match(folded ?? "", /Added by: operator[^]*A note/u);
});

void test("a keel with no links says there is nothing to draw and still lists its tasks", () => {
  const markup = mapMarkup({ criticalPath: [], tasks: mapFixture.tasks.map((task) => ({ ...task, dependsOn: [] })) });
  assert.match(markup, /Nothing linked to draw/u);
  assert.doesNotMatch(markup, /tracked-map__canvas/u);
  assert.match(visibleText(markup), /Not linked to other tasks 3 /u);
});

void test("CAI-5729: a Keel link that does not parse gives Map its reason, and a project with a keel gives none", () => {
  const none = { ...detail, keel: null };
  assert.deepEqual([mapUnavailable({ ...none, keelLinkUnreadable: true }, new Set()), mapUnavailable({ ...none, keelLinkUnreadable: true }, new Set(["keel"])), mapUnavailable({ ...detail, keelLinkUnreadable: true }, new Set())],
    ["Keel link is not an OpenSpec change on GitHub", "Keel link is not an OpenSpec change on GitHub", null]);
});

const parted = (letters: readonly string[]): MapInput => ({
  ...mapFixture,
  tasks: [...mapFixture.tasks, ...letters.map((part, index) => ({ ...mapFixture.tasks[3]!, task: `4.${index + 1}`, ticket: null, dependsOn: ["2.1"], wave: 3, part }))],
});

void test("CAI-5779: the Map tab says how many lanes are free, and an absent reading is unknown", () => {
  const line = (freeLanes?: Parameters<typeof MapViewComponent>[0]["freeLanes"]) =>
    /<p class="tracked-map__lanes" role="status"[^>]*>([^<]*)<\/p>/u.exec(renderToStaticMarkup(createElement(MapView, { input: mapFixture, notInKeel: 0, onOpenTask: () => undefined, freeLanes })))?.[1];
  assert.deepEqual([line(), line({ kind: "unknown" }), line({ kind: "known", count: 0 }), line({ kind: "known", count: 1 }), line({ kind: "known", count: 12 })],
    ["Free lanes unknown", "Free lanes unknown", "No lanes free", "1 lane free", "12 lanes free"]);
});

void test("CAI-5779: parts show only for a known count above 0, each wave lists its parts by length then letter, and a vanished part falls back to its wave, then to folded", () => {
  const withPart = { ...detail, keel: { ...detail.keel!, tasks: detail.keel!.tasks.map((task, index) => (index === 0 ? { ...task, part: "A" } : task)) } };
  assert.deepEqual([undefined, { kind: "unknown" }, { kind: "known", count: 0 }, { kind: "known", count: 2 }].map((freeLanes) =>
    mapInputOf(withPart, freeLanes as Parameters<typeof mapInputOf>[1])?.tasks[0]?.part), [undefined, undefined, undefined, "A"]);
  const choices = mapViews(parted(["AA", "B", "A", "Z"]));
  assert.deepEqual(choices.filter((choice) => choice.view.kind === "wave").map((choice) => choice.label), ["Wave 1", "Wave 2", "Wave 3", "Wave 3A", "Wave 3B", "Wave 3Z", "Wave 3AA"]);
  const partView = { kind: "wave", wave: 3, part: "AA" } as const;
  assert.equal(choices[chooseView(choices, partView)]?.label, "Wave 3AA");
  const fewer = mapViews(parted(["A"]));
  assert.equal(fewer[chooseView(fewer, partView)]?.label, "Wave 3");
  assert.equal(fewer[chooseView(fewer, { kind: "wave", wave: 9, part: "A" })]?.label, "All sections and waves");
});

void test("CAI-5779: a part view draws its own tasks with muted neighbors, and an unlinked task of that part joins its tray with the part shown", () => {
  const input = parted(["A", "B"]);
  const unlinked = { ...input, tasks: [...input.tasks, { ...mapFixture.tasks[5]!, task: "4.9", dependsOn: [], part: "B" }] };
  const map = mapKeel(unlinked, { kind: "wave", wave: 3, part: "B" });
  assert.deepEqual(map.nodes.map((node) => [node.id, node.muted === true]), [["task:2.1", true], ["task:4.2", false]]);
  assert.deepEqual(map.tray.map((task) => task.task), ["4.9"]);
  const markup = renderToStaticMarkup(createElement(MapView, { input: unlinked, notInKeel: 0, initialView: { kind: "section", section: "beta" }, onOpenTask: () => undefined, freeLanes: { kind: "known", count: 1 } }));
  assert.match(visibleText(markup), /4\.9 Waiting Wave 3B/u);
});

void test("CAI-6069: a wait goes from the page task to its Map card and to the unlinked tray", () => {
  const waitsFor = "three green nights";
  const [first] = detail.keel!.tasks;
  assert.equal(mapInputOf({ ...detail, keel: { ...detail.keel!, tasks: [{ ...first!, waitsFor }] } })?.tasks[0]?.waitsFor, waitsFor);
  const input = { ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.state === "waiting" ? { ...task, waitsFor } : task)) };
  const card = mapKeel(input, { kind: "wave", wave: 3 }).nodes.find((node) => node.id === "task:2.2");
  assert.deepEqual(card?.chips?.at(-1), { text: "Waits for: three green nights", tone: "neutral", title: "Waits for: three green nights" });
  assert.match(card?.ariaLabel ?? "", /waiting, Waits for: three green nights, wave 3$/u);
  assert.match(visibleText(mapMarkup(input)), /2\.3 Waits for: three green nights/u);
  const unread = { ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.state === "waiting" ? { ...task, afterUnread: [{ ticket: "PER-1", state: "not-read" as const }] } : task)) };
  assert.match(visibleText(mapMarkup(unread)), /2\.3 After PER-1 \(not read\)/u);
  assert.match(visibleText(mapMarkup(mapFixture)), /2\.3 Waiting/u);
});

void test("a card and the unlinked list say why a ticket was not read and which such tickets come before a task", () => {
  const [first] = detail.keel!.tasks;
  const notes = { state: "not-read" as const, notRead: "failed" as const, afterUnread: [{ ticket: "PER-1", state: "not-found" as const }] };
  const placed = mapInputOf({ ...detail, keel: { ...detail.keel!, tasks: [{ ...first!, ...notes }] } })!.tasks[0]!;
  const unread = { state: placed.state, notRead: placed.notRead!, afterUnread: placed.afterUnread! };
  const input = { ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.state === "waiting" ? { ...task, ...unread } : task)) };
  const card = mapKeel(input, { kind: "wave", wave: 3 }).nodes.find((node) => node.id === "task:2.2");
  assert.deepEqual(card?.chips?.map(({ text }) => text), ["Not read", "Read failed", "After PER-1 (not found)"]);
  assert.match(card?.ariaLabel ?? "", /not read, Read failed, After PER-1 \(not found\), wave 3$/u);
  assert.match(visibleText(mapMarkup(input)), /2\.3 Not read Read failed After PER-1 \(not found\)/u);
});

void test("CAI-6188: a ticket outside the project shows its key, owner and live state on the card and in the tray, and an absent field reads through the task mapping", () => {
  const mapping = detail.taskMapping[0] ?? assert.fail("the sample maps tasks");
  const tracked = { where: "tracked", identifier: "ACME-7", itemId: "billing", projectName: "Billing", category: "started", workflowStateName: "In Review", url: detail.members![0]!.url } as const;
  const shown = (ticket: NonNullable<ProjectDetail["keel"]>["tasks"][number]["ticket"], state: "done" | "in-flight" | "waiting", more: Partial<MapInput["tasks"][number]> = {}) => {
    const tasks = detail.keel!.tasks.map((task) => (task.task === mapping.task ? { ...task, state, ticket } : task));
    const input = tasksOf({ ...detail, keel: { ...detail.keel!, tasks } }).find((task) => task.task === mapping.task) ?? assert.fail("the task is in the input");
    const placed = { ...input, ...more, task: "2.1", dependsOn: ["1.1"], section: mapFixture.tasks[3]!.section };
    const map = mapKeel({ ...mapFixture, tasks: mapFixture.tasks.map((task) => (task.task === "2.1" ? placed : task)) }, { kind: "section", section: "beta" });
    const node = map.nodes.find((entry) => entry.id === "task:2.1");
    const tray = visibleText(mapMarkup({ criticalPath: [], tasks: [{ ...placed, dependsOn: [] }] }));
    return [node?.label, node?.chips?.map((chip) => chip.text).join(", "), node?.ariaLabel?.replace(/, wave .*$/u, ""), /Not linked to other tasks 1 (.*?)(?: Wave.*)? Nothing/u.exec(tray)?.[1], map.targets.get("task:2.1")?.kind];
  };
  const key = detail.members!.find((member) => member.issueRef.externalId === mapping.issueRef.externalId)!.identifier;
  assert.deepEqual(shown(tracked, "in-flight"), ["2.1 ACME-7 · Billing", "In flight, In Review", "Task 2.1, ACME-7, Billing, in flight, In Review", "2.1 ACME-7 Billing In flight In Review", "task"]);
  assert.deepEqual(shown(tracked, "in-flight", { warning: { reason: "open-prerequisite", tasks: ["1.1"] }, waitsFor: "a reply" }).slice(1, 3),
    ["In flight, Stalled, In Review, Waits for: a reply", "Task 2.1, ACME-7, Billing, in flight, In Review, stalled: Waits on 1.1, Waits for: a reply"], "the other clauses stay");
  assert.deepEqual(shown({ ...tracked, category: "canceled", workflowStateName: "Canceled" }, "done"), ["2.1 ACME-7 · Billing", "Done, Canceled", "Task 2.1, ACME-7, Billing, done, Canceled", "2.1 ACME-7 Billing Done Canceled", "task"]);
  assert.deepEqual(shown({ where: "external", identifier: "EXT-3" }, "waiting"), ["2.1 EXT-3 · External", "Waiting", "Task 2.1, EXT-3, External, waiting", "2.1 EXT-3 External Waiting", "task"]);
  assert.deepEqual(shown(undefined, "waiting"), [`2.1 ${key}`, "Waiting", `Task 2.1, ${key}, waiting`, `2.1 ${key} Waiting`, "task"]);
});

void test("CAI-6174: a task with no ticket in the Not linked list shows its number, title and No ticket with nothing to open", () => {
  const markup = mapMarkup({ criticalPath: [], tasks: [{ ...mapFixture.tasks[5]!, title: "Example export runbook" }] });
  assert.match(visibleText(markup), /Not linked to other tasks 1 2\.3 Example export runbook No ticket Waiting/u);
  assert.doesNotMatch(markup, /<button type="button"><code>/u);
  assert.doesNotMatch(mapMarkup(mapFixture), /No ticket/u);
});
