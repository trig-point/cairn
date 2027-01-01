import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PageClassChanges, ProjectDetail } from "@cairn/contract/tracked-work-page";
import { webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";
import type { TaskDetailBody as TaskDetailBodyType } from "../src/features/tracked-work/TaskDetailPanel.tsx";
import type { taskDetail as taskDetailType } from "../src/features/tracked-work/taskDetail.ts";
import type { splitTaskText as splitTaskTextType } from "../src/features/tracked-work/taskText.ts";
import type { withCompleted as withCompletedType } from "../src/features/tracked-work/summaryPage.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let TaskDetailBody: typeof TaskDetailBodyType;
let taskDetail: typeof taskDetailType;
let splitTaskText: typeof splitTaskTextType;
let withCompleted: typeof withCompletedType;
before(async () => {
  const [panel, model, text, summary] = await loadWebSsrModules([
    "/src/features/tracked-work/TaskDetailPanel.tsx",
    "/src/features/tracked-work/taskDetail.ts",
    "/src/features/tracked-work/taskText.ts",
    "/src/features/tracked-work/summaryPage.ts",
  ]);
  ({ withCompleted } = summary as { withCompleted: typeof withCompletedType });
  ({ TaskDetailBody } = panel as { TaskDetailBody: typeof TaskDetailBodyType });
  ({ taskDetail } = model as { taskDetail: typeof taskDetailType });
  ({ splitTaskText } = text as { splitTaskText: typeof splitTaskTextType });
});

const selection = webV1WorstCasePage.selection;
const detail = selection.kind === "project" ? selection.detail : assert.fail("the Web V1 sample selects a project");

/** The panel body for a real Web V1 task, rendered outside the dialog portal. */
function body(task: string): string {
  const view = taskDetail(detail, { kind: "task", task }) ?? assert.fail(`no task ${task}`);
  return renderToStaticMarkup(createElement(TaskDetailBody, { view }));
}

// Gate-required (approach prompt tests for P5).
void test("task 11.11's title drops the OPS prefix and shows the OPS chip", () => {
  const markup = body("11.11");
  const title = /<h2>(.*?)<\/h2>/u.exec(markup)?.[1] ?? "";
  assert.match(title, /^wipe-and-reinstall gate, run on the replica/u);
  assert.doesNotMatch(markup, /OPS \(no PR\)/u);
  assert.match(markup, />OPS<\/span>/u);
});

// Gate-required (approach prompt tests for P5).
void test("task 11.11's parts are labelled in order after the fields, quotes kept and inline code as code", () => {
  const markup = body("11.11");
  const order = ["Prerequisites", "Ticket", ">What it does<", ">Operator<", ">Done<"].map((text) => markup.indexOf(text));
  assert.ok(order.every((position, index) => position > (order[index - 1] ?? -1)), `out of order: ${order.join(", ")}`);
  assert.match(markup, /&quot;win-box\/m1 install, uninstall, small corpus, I am pulling the plug, no backup&quot;/u);
  assert.match(markup, /<code>cairn uninstall<\/code>/u);
});

// Gate-required (approach prompt tests for P5).
void test("the longest Web V1 line clamps with Show more and a short line does not", () => {
  assert.equal(webV1Line("7.0").length, 1611);
  assert.match(body("7.0"), /data-clamped="true".*>Show more<\/button>/su);
  assert.doesNotMatch(body("1.1"), /Show more|data-clamped="true"/u);
});

void test("a task line with no recognized parts is one unlabelled body", () => {
  assert.deepEqual(taskDetail(detail, { kind: "task", task: "1.1" })?.parts.map((part) => part.label), [null]);
});

void test("a dated Done note after a closing parenthesis gets the Done label", () => {
  const line = "Final check through the plane: an agent of each installed kind started, prompted, answered and killed on each machine, then the tester's browser look (CAI-2868) Done 2026-10-22: its ticket is Done in Linear.";
  assert.deepEqual(splitTaskText(line), [
    { label: "What it does", markdown: "Final check through the plane: an agent of each installed kind started, prompted, answered and killed on each machine, then the tester's browser look (CAI-2868)" },
    { label: "Done", markdown: "Done 2026-10-22: its ticket is Done in Linear." },
  ]);
});

void test("a task with no proven ticket shows its task-only lane and reads Unknown for its ticket", () => {
  const view = taskDetail(detail, { kind: "task", task: "9.12" });
  assert.equal(view?.ticket, null);
  assert.equal(view?.lane, "lane-c · Working");
  assert.match(body("9.12"), /<dt[^>]*>Ticket<\/dt><dd[^>]*>Unknown<\/dd>/u);
  assert.equal(taskDetail(detail, { kind: "task", task: "10.13" })?.lane, "Unknown");
});

void test("a ticket opened without a keel task shows Unkeeled, its title and link, with no task text", () => {
  const request = { kind: "ticket", issueRef: { connectionId: "linear-personal", externalId: "CAI-3931" } } as const;
  const view = taskDetail(detail, request);
  assert.ok(view);
  assert.equal(taskDetail({ ...detail, keel: null, members: detail.members?.map((member) => ({ ...member, keelDrift: undefined })) ?? null }, request)?.keel, null);
  assert.equal(view.title, "Flake: Windows backup tests hit the 150-second file limit");
  const markup = renderToStaticMarkup(createElement(TaskDetailBody, { view }));
  assert.match(markup, /<dt[^>]*>Keel task<\/dt><dd[^>]*>Unkeeled<\/dd>/u);
  assert.equal(view.ticket?.identifier, "CAI-3931");
  assert.deepEqual(view.parts, []);
  const finished = { ...detail, readyTickets: [], assignments: [], members: detail.members!.map((entry) =>
    entry.issueRef.externalId === request.issueRef.externalId ? { ...entry, category: "completed" as const } : entry) };
  const finishedView = taskDetail(finished, request) ?? assert.fail("no finished ticket");
  assert.equal(finishedView.lane, null);
  assert.doesNotMatch(renderToStaticMarkup(createElement(TaskDetailBody, { view: finishedView })), /<dt[^>]*>Lane<\/dt>/u);
  const mappedRef = detail.taskMapping.find(({ task }) => task === "9.8")?.issueRef ?? assert.fail("no mapped ticket");
  const finishedTask = { ...detail, readyTickets: [], assignments: [], members: detail.members!.map((entry) =>
    entry.issueRef.externalId === mappedRef.externalId ? { ...entry, category: "completed" as const } : entry) };
  const taskView = taskDetail(finishedTask, { kind: "task", task: "9.8" }) ?? assert.fail("no finished task");
  assert.equal(taskView.lane, null);
  const waiting = { ...finishedTask, assignments: [{ issueRef: mappedRef, task: "9.8", lane: { agentId: "test-agent", name: "rollout", node: "box" },
    rowState: "idle" as const, since: null }], members: finishedTask.members.map((entry) => entry.issueRef.externalId === mappedRef.externalId
    ? { ...entry, postMergeStatus: "Queued for rollout" } : entry) };
  assert.equal(taskDetail(waiting, { kind: "task", task: "9.8" })?.lane, "rollout · Idle");
  assert.doesNotMatch(renderToStaticMarkup(createElement(TaskDetailBody, { view: taskView })), /<dt[^>]*>Lane<\/dt>/u);
});

void test("a ticket panel shows Unkeeled only when the host flags drift", () => {
  const original = detail.members!.find((member) => member.keelDrift) ?? assert.fail("the sample has drift");
  const issueRef = { connectionId: "linear", externalId: "IDEA-1" };
  const ticket = { ...original, issueRef, identifier: "IDEA-1" };
  const request = { kind: "ticket", issueRef } as const;
  assert.equal(taskDetail({ ...detail, members: [{ ...ticket, keelDrift: true }] }, request)?.keel, "Unkeeled");
  assert.equal(taskDetail({ ...detail, members: [{ ...ticket, keelDrift: undefined }] }, request)?.keel, null);
});

void test("a task's own lanes win over its ticket's lanes and all of them are listed", () => {
  const ticketRef = detail.taskMapping.find((entry) => entry.task === "9.8")?.issueRef ?? assert.fail("the sample maps task 9.8 to a ticket");
  const lane = (name: string) => ({ agentId: `sample-${name}`, name, node: "linux-host" });
  const shared: ProjectDetail = { ...detail, assignments: [
    { issueRef: ticketRef, task: null, lane: lane("lane-y"), rowState: "working", since: null },
    { issueRef: null, task: "9.8", lane: lane("lane-z"), rowState: "idle", since: null },
    { issueRef: null, task: "9.8", lane: lane("lane-w"), rowState: "blocked", since: null },
  ] };
  assert.equal(taskDetail(shared, { kind: "task", task: "9.8" })?.lane, "lane-z · Idle, lane-w · Blocked");
});

void test("a task or ticket the detail does not hold gives no panel content", () => {
  assert.equal(taskDetail({ ...detail, keel: null }, { kind: "task", task: "11.11" }), null);
  assert.equal(taskDetail({ ...detail, members: null }, { kind: "ticket", issueRef: { connectionId: "linear-personal", externalId: "CAI-3931" } }), null);
});

function webV1Line(task: string): string {
  return detail.keel?.tasks.find((entry) => entry.task === task)?.line ?? "";
}

void test("CAI-5462: a keel task, an outside ticket and a completed-slice ticket each show their class history in Eastern time, with who and why or why not", () => {
  const changes: PageClassChanges = { earlier: 2, unreadableComments: 1, records: [
    { record: "none", changedAt: "2026-12-07T01:44:33.544Z", from: "standard", to: "judgment" },
    { record: "matched", changedAt: "2026-12-07T18:21:02.011Z", from: "judgment", to: "mechanical", actor: "tracker-orch", reason: "raise trigger 2" },
    { record: "not-read", changedAt: "2026-12-08T01:00:00.000Z", from: "mechanical", to: "standard" },
    { record: "truncated", changedAt: "2026-12-08T02:00:00.000Z", from: "standard", to: "judgment" },
    { record: "unreadable", changedAt: "2026-12-08T03:00:00.000Z" },
  ] };
  const ticketRef = detail.taskMapping.find((entry) => entry.task === "9.8")?.issueRef ?? assert.fail("the sample maps task 9.8 to a ticket");
  const outsideRef = { connectionId: "linear-personal", externalId: "CAI-3931" };
  const withHistory = { ...detail, members: detail.members!.map((entry) => entry.issueRef.externalId === ticketRef.externalId || entry.issueRef.externalId === "CAI-3931" ? { ...entry, classChanges: changes } : entry) };
  const completed = { ...detail.members!.find((entry) => entry.issueRef.externalId === "CAI-3931")!, issueRef: { connectionId: "linear-personal", externalId: "CAI-9999" },
    identifier: "CAI-9999", category: "completed", completedAt: webV1WorstCasePage.readAt, classChanges: changes } as const;
  const joined = withCompleted(withHistory, [completed]);
  const retained = { ...withHistory, members: [...withHistory.members, { ...completed, classChanges: undefined }] };
  const loaded = withCompleted(retained, [completed]);
  const completedRequest = { kind: "ticket", issueRef: completed.issueRef } as const;
  assert.equal(taskDetail(retained, completedRequest)?.history, null);
  assert.equal(loaded.members?.filter(({ identifier }) => identifier === completed.identifier).length, 1);
  const views = [taskDetail(withHistory, { kind: "task", task: "9.8" }), taskDetail(withHistory, { kind: "ticket", issueRef: outsideRef }),
    taskDetail(joined, completedRequest), taskDetail(loaded, completedRequest)];
  for (const view of views) {
    assert.deepEqual(view?.history?.lines.map(({ when, change, actor, reason }) => [when, change, actor, reason]), [
      ["Dec 6, 8:44 PM ET", "standard to judgment", null, "no reason recorded"],
      ["Dec 7, 1:21 PM ET", "judgment to mechanical", "tracker-orch", "raise trigger 2"],
      ["Dec 7, 8:00 PM ET", "mechanical to standard", null, "reason not read"],
      ["Dec 7, 9:00 PM ET", "standard to judgment", null, "too many comments to read the reason"],
      ["Dec 7, 10:00 PM ET", "Class change unreadable", null, null],
    ]);
    assert.deepEqual(view?.history?.notes, ["2 earlier class changes not shown", "1 reclassification comment unreadable"]);
  }
  const markup = renderToStaticMarkup(createElement(TaskDetailBody, { view: views[0]! }));
  assert.match(markup, />History<\/h3>.*no reason recorded.*tracker-orch: raise trigger 2/su);
  assert.doesNotMatch(markup, /null/u);
  assert.equal(taskDetail(detail, { kind: "task", task: "9.8" })?.history, null);
  assert.doesNotMatch(body("9.8"), />History</u);
});

void test("the panel says why a ticket was not read and which such tickets come before the task", () => {
  const shown = (more: object) => {
    const keel = { ...detail.keel!, tasks: detail.keel!.tasks.map((task) => (task.task === "1.1" ? { ...task, ...more } : task)) };
    const markup = renderToStaticMarkup(createElement(TaskDetailBody, { view: taskDetail({ ...detail, keel }, { kind: "task", task: "1.1" }) ?? assert.fail("no task 1.1") }));
    return ["State", "Order"].map((name) => new RegExp(`<dt[^>]*>${name}</dt><dd[^>]*>(.*?)</dd>`, "u").exec(markup)?.[1]);
  };
  assert.deepEqual(shown({ state: "not-read", notRead: "failed", afterUnread: [{ ticket: "PER-1", state: "not-found" }] }), ["Not read: Read failed", "After PER-1 (not found)"]);
  assert.deepEqual(shown({ state: "not-found" }), ["Not found", undefined]);
});

void test("CAI-6069: the panel shows the event a task waits for, and no such field without one", () => {
  const keel = { ...detail.keel!, tasks: detail.keel!.tasks.map((task) => (task.task === "1.1" ? { ...task, waitsFor: "three green nights" } : task)) };
  const view = taskDetail({ ...detail, keel }, { kind: "task", task: "1.1" }) ?? assert.fail("no task 1.1");
  assert.match(renderToStaticMarkup(createElement(TaskDetailBody, { view })), /<dt[^>]*>Waits for<\/dt><dd[^>]*>three green nights<\/dd>/u);
  assert.doesNotMatch(body("1.1"), /Waits for/u);
});

void test("CAI-6188: the panel names a ticket outside the project and points at its project instead of a lane, and only a tracked one is a control", () => {
  const tracked = { where: "tracked", identifier: "ACME-7", itemId: "billing", projectName: "Billing", category: "started", workflowStateName: "In Review", url: detail.members![0]!.url } as const;
  const panel = (ticket: NonNullable<ProjectDetail["keel"]>["tasks"][number]["ticket"], onOpenProjectTicket?: () => void, state?: NonNullable<ProjectDetail["keel"]>["tasks"][number]["state"]) => {
    const tasks = detail.keel!.tasks.map((task) => (task.task === "10.13" ? { ...task, ticket, state: state ?? task.state } : task));
    const view = taskDetail({ ...detail, keel: { ...detail.keel!, tasks } }, { kind: "task", task: "10.13" }) ?? assert.fail("no task 10.13");
    const markup = renderToStaticMarkup(createElement(TaskDetailBody, { view, onOpenProjectTicket }));
    const field = (name: string) => new RegExp(`<dt[^>]*>${name}</dt><dd[^>]*>(.*?)</dd>`, "u").exec(markup)?.[1] ?? assert.fail(`no ${name}`);
    const ticketField = field("Ticket");
    return [/<dt[^>]*>Lane<\/dt><dd[^>]*>(.*?)<\/dd>/u.exec(markup)?.[1] ?? null, ticketField.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim(), /<button[^>]*title="([^"]*)"/u.exec(ticketField)?.[1], /href="([^"]*)"/u.exec(ticketField)?.[1]];
  };
  const open = () => undefined;
  assert.deepEqual(panel(tracked, open), ["See Billing", "ACME-7 Billing In Review Linear", "Open ACME-7 in Billing", tracked.url]);
  assert.deepEqual(panel(tracked), ["See Billing", "ACME-7 Billing In Review Linear", undefined, tracked.url]);
  assert.deepEqual(panel({ where: "external", identifier: "EXT-3" }, open), ["Unknown", "EXT-3 External", undefined, undefined]);
  assert.deepEqual(panel({ where: "external", identifier: "EXT-3", url: tracked.url }, open), ["Unknown", "EXT-3 External", undefined, tracked.url], "Linear's address opens an outside ticket");
  assert.deepEqual(panel(undefined, open), ["Unknown", "Unknown", undefined, undefined]);
  assert.deepEqual([
    panel(tracked, open, "done"), panel({ where: "external", identifier: "EXT-3" }, open, "done"),
    panel({ ...tracked, category: "canceled", workflowStateName: "Canceled" }, open, "done"),
  ], [
    [null, "ACME-7 Billing In Review Linear", "Open ACME-7 in Billing", tracked.url],
    [null, "EXT-3 External", undefined, undefined],
    [null, "ACME-7 Billing Canceled Linear", "Open ACME-7 in Billing", tracked.url],
  ]);
});

void test("CAI-6286: the opened task shows its row's state word and checks link while its lane reads Idle", () => {
  const issueRef = detail.taskMapping.find((entry) => entry.task === "9.8")?.issueRef ?? assert.fail("the sample maps task 9.8 to a ticket");
  const lane = { agentId: "sample-lane-y", name: "lane-y", node: "linux-host" };
  const pull = (checks: "failed" | "pending") => [{ prRef: { connectionId: "github-personal", externalId: "12" }, name: "#12", url: "https://localhost/pull/12", state: "open" as const, draft: false as const, checks }];
  const cases: readonly [string, string, ReturnType<typeof pull>, string | undefined][] = [["CI failed", "Started", pull("failed"), "https://localhost/pull/12/checks"], ["In CI", "Started", pull("pending"), "https://localhost/pull/12/checks"], ["In review", "In Review", [], undefined]];
  for (const [word, workflowStateName, pullRequests, checks] of cases) {
    const members = detail.members!.map((entry) => entry.issueRef.externalId === issueRef.externalId ? { ...entry, category: "started" as const, workflowStateName, pullRequests } : entry);
    const idle: ProjectDetail = { ...detail, members, pullRequests: [], assignments: [{ issueRef, task: "9.8", lane, rowState: "idle", since: null }] };
    const view = taskDetail(idle, { kind: "task", task: "9.8" }) ?? assert.fail("no task 9.8");
    const board = /<dt[^>]*>On board<\/dt><dd[^>]*>(.*?)<\/dd>/u.exec(renderToStaticMarkup(createElement(TaskDetailBody, { view })))?.[1] ?? "";
    assert.deepEqual([board.replace(/<[^>]+>/gu, ""), /href="([^"]*)"/u.exec(board)?.[1], view.lane], [word, checks, "lane-y · Idle"], word);
  }
});

void test("the panel of a waiting or in-flight task, and of a ticket without a task, says why its wait is not known", () => {
  const reason = "lanes-not-read" as const;
  const issueRef = { connectionId: "linear", externalId: "id-1" };
  for (const state of ["waiting", "in-flight"]) {
    const { task } = detail.keel?.tasks.find((entry) => entry.state === state) ?? assert.fail(state);
    assert.equal(taskDetail({ ...detail, readyTickets: [{ issueRef, identifier: "CAI-1", task, reason }] }, { kind: "task", task })?.lane, "Cannot tell if waiting: lanes not read", state);
  }
  const request = { kind: "ticket", issueRef: { connectionId: "linear-personal", externalId: "CAI-3931" } } as const;
  assert.equal(taskDetail({ ...detail, readyTickets: [{ issueRef: request.issueRef, identifier: "CAI-3931", task: null, reason }] }, request)?.lane, "Cannot tell if waiting: lanes not read");
});

void test("the panel of a ready task says the same wait as its row", () => {
  const { task } = detail.keel?.tasks.find(({ state }) => state === "ready") ?? assert.fail("no ready task");
  const readyTickets = [{ issueRef: { connectionId: "linear", externalId: "id-1" }, identifier: "CAI-1", task, since: "2026-12-24T12:00:00.000Z" }];
  assert.equal(taskDetail({ ...detail, readyTickets }, { kind: "task", task })?.lane, "Ready, no lane, seen since Dec 24, 7:00 AM ET");
});
