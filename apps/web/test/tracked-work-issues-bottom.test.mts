import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ProjectDetail, TrackedWorkPage, TrackedWorkSection } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";
import { issuesByLane } from "../src/features/tracked-work/issues/issuesModel.ts";
import { latestCompletion, outsideKeel as outsideKeelModel } from "../src/features/tracked-work/issuesBottomModel.ts";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

type SectionProps = { detail: ProjectDetail; notSetUp?: ReadonlySet<TrackedWorkSection>; paging?: unknown; onOpenTask?: ((request: { kind: "task"; task: string } | { kind: "ticket"; issueRef: ProjectDetail["taskMapping"][number]["issueRef"] }) => void) | undefined; onOpenProjectTicket?: ((itemId: string, ticket: string) => void) | undefined };
let sections!: Record<"OtherOpenIssues" | "CompletedIssues" | "BlockedBy" | "PullRequests", ComponentType<SectionProps>>;
let links!: { AskLink: unknown };
let mergeWords!: Readonly<Record<string, string>>;
let stageWords!: Readonly<Record<string, string>>;
let hasOtherOpen!: (detail: ProjectDetail) => boolean;
let outsideKeel!: (detail: ProjectDetail) => { openUnassigned: readonly { identifier: string }[]; otherUnassigned: readonly { identifier: string }[] };
let issuesView!: typeof import("../src/features/tracked-work/issues/IssuesView.tsx").IssuesView;

before(async function loadSections() {
  let model: { MERGE_WORDS: typeof mergeWords; STAGE_WORDS: typeof stageWords; outsideKeel: typeof outsideKeel; hasOtherOpen: typeof hasOtherOpen };
  const loaded = await loadWebSsrModules([
    "/src/features/tracked-work/IssuesBottom.tsx", "/src/features/tracked-work/issues/links.tsx", "/src/features/tracked-work/issuesBottomModel.ts",
    "/src/features/tracked-work/issues/IssuesView.tsx",
  ]) as [typeof sections, typeof links, typeof model, { IssuesView: typeof issuesView }];
  [sections, links, model] = loaded;
  issuesView = loaded[3].IssuesView;
  mergeWords = model.MERGE_WORDS;
  stageWords = model.STAGE_WORDS;
  ({ outsideKeel, hasOtherOpen } = model);
}, { timeout: WEB_TEST_HANG_CEILING_MS });

function selected(page: TrackedWorkPage): ProjectDetail {
  assert.equal(page.selection.kind, "project");
  return page.selection.detail;
}

const text = (component: ComponentType<SectionProps>, props: SectionProps) =>
  renderToStaticMarkup(createElement(component, props)).replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ");

void test("a completed waiting row is grouped by status and excluded from completed history", () => {
  const base = selected(trackedWorkSamplePage("tracker"));
  const sample = base.members![0]!;
  const ticket = (identifier: string, completedAt: string) => ({
    ...sample, issueRef: { connectionId: "linear", externalId: identifier }, identifier, category: "completed" as const, completedAt, blockedBy: [],
  });
  const shipped = { ...ticket("TEST-1", "2026-12-05T22:00:00Z"), workflowStateName: "Shipped" };
  const waiting = { ...ticket("TEST-2", "2026-12-05T23:00:00Z"), workflowStateName: "In rollout", postMergeStatus: "In rollout" };
  const detail = { ...base, members: [shipped, waiting], assignments: [], taskMapping: [],
    workflow: { statuses: [waiting.workflowStateName, shipped.workflowStateName], problems: [] } };
  assert.deepEqual(issuesByLane(detail, null).map(({ postMergeStatus, rows }) => [postMergeStatus, rows.map(({ key }) => key)]),
    [[waiting.workflowStateName, [waiting.identifier]]]);
  assert.deepEqual(outsideKeelModel(detail).completed.map(({ identifier }) => identifier), [shipped.identifier]);
  assert.equal(latestCompletion(detail.members)?.identifier, shipped.identifier);
  const asks = [{ askId: "ask-test", title: "Check rollout", createdAt: waiting.completedAt, issueRef: waiting.issueRef }];
  assert.equal(issuesByLane({ ...detail, asks }, null)[0]?.rows[0]?.rowState, "needs-you");
});

void test("CAI-5413: the open and completed summaries count keel tasks and name the latest completion in Eastern time", () => {
  const worst = selected(webV1WorstCasePage);
  assert.match(text(sections.OtherOpenIssues, { detail: worst }), /^ Other open issues 297 100 ready · 81 waiting · 116 outside Ready 100 /u);
  assert.match(text(sections.CompletedIssues, { detail: worst }), /^ Completed issues 109 \d+\. /u);
  const installer = text(sections.CompletedIssues, { detail: selected(trackedWorkSamplePage("installer")) });
  assert.match(installer, /^ Completed issues 1 Latest CAI-5302, Dec 6, 9:00 AM ET CAI-5302 Installer final check names the failing step Merged $/u);
  const noKeel = selected(trackedWorkSamplePage("tracker"));
  assert.match(text(sections.OtherOpenIssues, { detail: noKeel }), /^ Other open issues 1 No keel · 1 outside CAI-5412 Issues view top half No lane $/u);
  const openMarkup = renderToStaticMarkup(createElement(sections.OtherOpenIssues, { detail: noKeel }));
  assert.match(openMarkup, /<\/summary><ul class="tw-rows"><li>(?:(?!<\/details>).)*CAI-5412/u, "with no keel the rows sit straight in the list");
  assert.doesNotMatch(openMarkup, /Outside the keel/u);
  assert.match(text(sections.CompletedIssues, { detail: noKeel }), /^ Completed issues 0 $/u);
  const unlaned = text(sections.OtherOpenIssues, { detail: { ...noKeel, assignments: [] } });
  assert.match(unlaned, /^ Other open issues 1 No keel · 1 outside CAI-5412 /u, "started tickets with no lane stay in the lanes above");
  const laned = { ...noKeel, assignments: [...noKeel.assignments, { ...noKeel.assignments[0]!, issueRef: { connectionId: "linear-personal", externalId: "CAI-5412" } }] };
  assert.match(text(sections.OtherOpenIssues, { detail: laned }), /^ Other open issues 0 No keel $/u, "a ticket with a lane stays in its lane above");
  const notRead = selected(trackedWorkSamplePage("muse"));
  assert.match(text(sections.OtherOpenIssues, { detail: notRead }), /^ Other open issues 0 No keel · Not read yet $/u);
  assert.match(text(sections.CompletedIssues, { detail: notRead }), /^ Completed issues 0 Not read yet $/u);
});

void test("CAI-5413: blockers list the project asks and an unread outside blocker as Other project", () => {
  const worst = text(sections.BlockedBy, { detail: selected(webV1WorstCasePage) });
  assert.match(worst, /Approve round 4 for cairn #1907\? CAI-2029 · lane-b · Dec 5, 5:40 PM ET/u);
  assert.match(worst, /Which machine hosts the gateway for the replica run\?/u);
  assert.match(worst, / 81 tasks waiting 9\.2 /u);
  const small = text(sections.BlockedBy, { detail: selected(trackedWorkSamplePage("tracker")) });
  assert.match(small, /Approve the rail layout\? CAI-5411 · build-cai-5411 · Dec 6, 9:00 AM ET/u);
  assert.match(small, /CAI-5411 · build-cai-5411 waits for CAI-5126 Other project/u);
  assert.match(text(sections.BlockedBy, { detail: selected(trackedWorkSamplePage("muse")) }), /Blocked tickets Not read yet/u);
});

void test("CAI-5554: Blocked tickets lists every open ticket with an open blocker, with or without a lane", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const [first, second] = tracker.members ?? [];
  assert.ok(first && second);
  const closed = { ...first, category: "completed", blockedBy: second.blockedBy } as const;
  const unlaned = text(sections.BlockedBy, { detail: { ...tracker, assignments: [], members: [closed, ...(tracker.members ?? []).slice(1)] } });
  assert.match(unlaned, /Blocked tickets 1 CAI-5411 waits for CAI-5126 Other project/u);
});

void test("CAI-8033: a blocker in another tracked project is a button naming it, an untracked one links to its Linear project, and an unknown one stays plain words", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const [first, second] = tracker.members ?? [];
  assert.ok(first && second);
  const [blocker] = second.blockedBy;
  assert.ok(blocker);
  const markup = (row: typeof blocker, open?: SectionProps["onOpenProjectTicket"]) => renderToStaticMarkup(createElement(sections.BlockedBy,
    { detail: { ...tracker, assignments: [], taskMapping: [], members: [{ ...first, category: "unstarted" as const, blockedBy: [row] }] }, onOpenProjectTicket: open }));
  const trackedRow = { ...blocker, title: "Ticket CAI-5126", projectName: "Billing", projectItemId: "billing" };
  assert.match(markup(trackedRow, () => undefined), /<button[^>]*title="Open CAI-5126 in Billing"[^>]*>Billing<\/button>/u, "tracked other project opens in place");
  assert.match(markup(trackedRow, () => undefined), /<button[^>]*aria-label="Open CAI-5126 in Billing"[^>]*>/u, "the button's accessible name carries the ticket key and its project");
  assert.doesNotMatch(markup(trackedRow), /<button[^>]*>Billing<\/button>/u, "without the opener it is plain words");
  assert.match(markup({ ...blocker, projectName: "Side quest", projectUrl: "https://localhost/cairn/project/sidequest" }),
    /<a[^>]*href="https:\/\/localhost\/cairn\/project\/sidequest"[^>]*>Side quest<\/a>/u, "untracked other project links to Linear");
  assert.match(markup(blocker), /<span class="tw-muted">Other project<\/span>/u, "unknown blocker falls back");
  assert.doesNotMatch(markup({ ...blocker, title: "Ticket CAI-5126" }), /Other project/u, "a same-project blocker shows no project");
});

void test("a counted ticket whose task is Not read or Not found says why its wait is not known in that row, and is not listed again", () => {
  const worst = selected(webV1WorstCasePage);
  const unread = (["not-read", "not-found"] as const).map((state, index) => ({ ...worst.keel!.tasks[0]!, task: `99.${index + 1}`, state, dependsOn: [],
    ticket: { where: "external" as const, identifier: `EXT-${index + 1}` }, ...(state === "not-read" ? { notRead: "never-read" as const } : {}) }));
  const readyTickets = unread.map(({ task, ticket }) => ({ issueRef: { connectionId: "linear", externalId: `id-${task}` }, identifier: ticket.identifier, task, reason: "readiness-not-confirmed" as const }));
  const markup = renderToStaticMarkup(createElement(sections.OtherOpenIssues, { detail: { ...worst, members: [], taskMapping: [], assignments: [], keel: { ...worst.keel!, tasks: unread }, readyTickets } }));
  const rows = markup.split("<li>").slice(1);
  assert.deepEqual(readyTickets.map(({ identifier }) => rows.filter((row) => row.includes(`>${identifier}</code>`)).map((row) => row.includes("Cannot tell if waiting: plan or tickets not up to date"))), [[true], [true]]);
  assert.doesNotMatch(markup, /Other ready tickets/u);
});

void test("Blocked tickets also lists a ticket that only the plan holds, with its open earlier tasks", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const [first] = tracker.members ?? [];
  assert.ok(first);
  const open = { ...first, category: "unstarted" as const, blockedBy: [] };
  const shown = (earlierTasks?: NonNullable<ProjectDetail["members"]>[number]["earlierTasks"]) => text(sections.BlockedBy, { detail: { ...tracker, assignments: [], taskMapping: [], members: [{ ...open, ...(earlierTasks === undefined ? {} : { earlierTasks }) }] } });
  assert.ok(shown([{ task: "4.1", ticket: "TEST-7" }, { task: "4.12" }]).includes(`Blocked tickets 1 ${first.identifier} waits for TEST-7 · Task 4.1 Task 4.12`));
  assert.match(shown(), /Blocked tickets 0 No blocked tickets/u);
  const [blocker] = tracker.members?.[1]?.blockedBy ?? [];
  assert.ok(blocker);
  const both = text(sections.BlockedBy, { detail: { ...tracker, assignments: [], taskMapping: [], members: [{ ...open, blockedBy: [blocker], earlierTasks: [{ task: "4.1", ticket: blocker.identifier }, { task: "4.12" }] }] } });
  assert.equal(both.split(blocker.identifier).length - 1, 1, both);
  assert.match(both, / Task 4\.12/u);
});

void test("blocked mapped tickets link their key and retain task access", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const member = tracker.members![1]!;
  const issueRef = { connectionId: "linear", externalId: "test-id" };
  const ticket = { ...member, identifier: "TEST-1", issueRef, url: `${new URL(member.url).origin}/issue/TEST-1` };
  const detail = { ...tracker, members: [ticket], taskMapping: [{ task: "1.1", issueRef }], assignments: [], asks: [{ ...tracker.asks[0]!, issueRef }] };
  const opened: unknown[] = [];
  const props = { detail, onOpenTask: (request: unknown) => opened.push(request) };
  const markup = renderToStaticMarkup(createElement(sections.BlockedBy, props));
  assert.ok(markup.includes(`href="${ticket.url}"`));
  assert.match(markup, /<a [^>]*><code>TEST-1<\/code><\/a>/u);
  assert.match(markup, /<button[^>]*>.*?1\.1.*?<\/button>/u);
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object" || !("props" in node)) return;
    const element = node as { type: unknown; props: { children?: unknown; onClick?: () => void } };
    if (element.type === "button" && element.props.children === "1.1") element.props.onClick?.();
    walk(element.props.children);
  };
  walk((sections.BlockedBy as (props: SectionProps) => unknown)(props));
  assert.deepEqual(opened, [{ kind: "task", task: "1.1" }, { kind: "task", task: "1.1" }]);
});

void test("asks name a mapped ticket by its key", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const member = tracker.members![1]!;
  const issueRef = { connectionId: "linear", externalId: "test-id" };
  const ticket = { ...member, identifier: "TEST-1", issueRef, url: `${new URL(member.url).origin}/issue/TEST-1` };
  const detail = { ...tracker, members: [ticket], taskMapping: [{ task: "1.1", issueRef }], asks: [{ ...tracker.asks[0]!, issueRef }] };
  const markup = renderToStaticMarkup(createElement(sections.BlockedBy, { detail, onOpenTask: () => undefined }));
  assert.ok(markup.includes(`href="${ticket.url}"`));
  assert.match(markup, /<a [^>]*><code>TEST-1<\/code><\/a>.*?Task <button[^>]*>1\.1<\/button>/u);
  assert.match(text(sections.BlockedBy, { detail }), /Approve the rail layout\? TEST-1 · Task 1\.1/u);
});

void test("earlier tasks show ticket keys first and link known addresses", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const member = tracker.members![0]!;
  const earlier = { ...member, issueRef: { connectionId: "linear", externalId: "earlier-id" }, identifier: "TEST-2", url: `${new URL(member.url).origin}/issue/TEST-2`, category: "unstarted" as const, blockedBy: [] };
  const blocked = { ...member, identifier: "TEST-1", category: "unstarted" as const, blockedBy: [], earlierTasks: [{ task: "1.1", ticket: "TEST-2" }, { task: "1.2", ticket: "TEST-3" }, { task: "1.3" }] };
  const detail = { ...tracker, assignments: [], taskMapping: [], members: [blocked, earlier] };
  const markup = renderToStaticMarkup(createElement(sections.BlockedBy, { detail }));
  assert.ok(markup.includes(`href="${earlier.url}"`));
  assert.match(markup, /<a [^>]*><code>TEST-2<\/code><\/a>.*?Task 1\.1/u);
  assert.match(text(sections.BlockedBy, { detail }), /waits for TEST-2 · Task 1\.1 TEST-3 · Task 1\.2 Task 1\.3/u);
  const worst = selected(webV1WorstCasePage);
  const task = { ...worst.keel!.tasks[0]!, task: "1.1", ticket: { where: "here" as const, identifier: "TEST-2" } };
  const renamed = { ...detail, keel: { ...worst.keel!, tasks: [task] }, taskMapping: [{ task: "1.1", issueRef: earlier.issueRef }],
    members: [{ ...blocked, earlierTasks: [{ task: "1.1", ticket: "TEST-8" }] }, earlier] };
  const renamedMarkup = renderToStaticMarkup(createElement(sections.BlockedBy, { detail: renamed, onOpenTask: () => undefined }));
  const blocker = { ...tracker.members![1]!.blockedBy[0]!, identifier: "TEST-2", issueRef: earlier.issueRef, url: earlier.url, title: earlier.title };
  const duplicate = { ...renamed, members: [{ ...renamed.members[0]!, blockedBy: [blocker] }, earlier] };
  const duplicateText = text(sections.BlockedBy, { detail: duplicate });
  assert.deepEqual([renamedMarkup.includes(`href="${earlier.url}"`), renamedMarkup.includes("TEST-8"), duplicateText.includes("TEST-8"),
    duplicateText.split("TEST-2").length - 1], [true, false, false, 1]);
  assert.match(renamedMarkup, /<a [^>]*><code>TEST-2<\/code><\/a>.*?Task <button[^>]*><code>1\.1<\/code><\/button>/u);
});

void test("waiting tasks name and link open prerequisites by ticket key", () => {
  const worst = selected(webV1WorstCasePage);
  const base = worst.keel!.tasks[0]!;
  const origin = new URL(worst.members![0]!.url).origin;
  const member = { ...worst.members![0]!, identifier: "TEST-4", url: `${origin}/issue/TEST-4`, blockedBy: [], earlierTasks: undefined };
  const collision = { ...member, identifier: "TEST-2", url: `${origin}/other/issue/TEST-2`, issueRef: { ...member.issueRef, connectionId: "another-linear" } };
  const tasks = [
    { ...base, task: "1.1", state: "ready" as const, dependsOn: [], ticket: { where: "external" as const, identifier: "TEST-2", url: `${origin}/issue/TEST-2` } },
    { ...base, task: "1.2", state: "ready" as const, dependsOn: [], ticket: { where: "external" as const, identifier: "TEST-3" } },
    { ...base, task: "1.3", state: "ready" as const, dependsOn: [], ticket: null },
    { ...base, task: "1.4", state: "ready" as const, dependsOn: [], ticket: { where: "here" as const, identifier: "TEST-4" } },
    { ...base, task: "1.5", state: "waiting" as const, dependsOn: ["1.1", "1.2", "1.3", "1.4"], ticket: null },
  ];
  const detail = { ...worst, members: [member, collision], taskMapping: [{ task: "1.4", issueRef: member.issueRef }], assignments: [], keel: { ...worst.keel!, tasks } };
  const markup = renderToStaticMarkup(createElement(sections.BlockedBy, { detail }));
  assert.ok(markup.includes(`href="${origin}/issue/TEST-2"`));
  assert.ok(markup.includes(`href="${member.url}"`));
  const linkedTickets = [...markup.matchAll(/<a href="([^"]+)"[^>]*><code>([^<]+)<\/code><\/a>/gu)].map((match) => [match[2], match[1]]);
  assert.deepEqual(linkedTickets, [["TEST-2", `${origin}/issue/TEST-2`], ["TEST-4", member.url]]);
  assert.match(text(sections.BlockedBy, { detail }), /waits for TEST-2 · Task 1\.1 , TEST-3 · Task 1\.2 , Task 1\.3, TEST-4 · Task 1\.4/u);
});

void test("CAI-5413: a waiting task lists only its unfinished prerequisites", () => {
  assert.match(text(sections.BlockedBy, { detail: selected(webV1WorstCasePage) }), / 15\.10 live acceptance of every 15\.x task .*? waits for Task 15\.9 /u);
});

void test("Blocked by omits an in-flight prerequisite that released its dependents", () => {
  const detail = selected(webV1WorstCasePage);
  const [base] = detail.keel!.tasks;
  const tasks = [
    { ...base!, task: "1.1", state: "in-flight" as const, releasesDependents: true as const, ticket: { where: "external" as const, identifier: "TEST-1" } },
    { ...base!, task: "1.2", state: "ready" as const, ticket: { where: "external" as const, identifier: "TEST-2" } },
    { ...base!, task: "1.3", state: "waiting" as const, dependsOn: ["1.1", "1.2"], waitsFor: "rollout window", ticket: null },
  ];
  const shown = text(sections.BlockedBy, { detail: { ...detail, keel: { ...detail.keel!, tasks } } });
  assert.match(shown, /waits for TEST-2 · Task 1\.2 Waits for: rollout window/u);
  assert.doesNotMatch(shown, /TEST-1 · Task 1\.1/u);
});

void test("Blocked tickets includes a rollout ticket with an open blocker", () => {
  const detail = selected(webV1WorstCasePage);
  const sample = detail.members!.find(({ blockedBy }) => blockedBy.length > 0)!;
  const waiting = { ...sample, identifier: "TEST-1", category: "completed" as const, postMergeStatus: "Queued for rollout" };
  const shown = text(sections.BlockedBy, { detail: { ...detail, members: [waiting], assignments: [], asks: [], taskMapping: [], keel: null } });
  assert.match(shown, /Blocked tickets 1 TEST-1 waits for/u);
});

void test("CAI-6069: a waiting row shows its open prerequisites, its event, both, or no tail when neither is known", () => {
  const worst = selected(webV1WorstCasePage);
  const [base] = worst.keel?.tasks ?? [];
  assert.ok(base && worst.keel);
  const row = (task: string, state: typeof base.state, dependsOn: string[], waitsFor?: string) => ({ ...base, task, title: `Title ${task}`, state, dependsOn, waitsFor, ticket: null });
  const tasks = [row("1.1", "done", []), row("1.2", "ready", []), row("1.3", "waiting", ["1.1", "1.2"]), row("1.4", "waiting", ["1.1"], "three green nights"), row("1.5", "waiting", ["1.2"], "a vendor reply"), row("1.6", "waiting", ["1.1"])];
  const detail = { ...worst, keel: { ...worst.keel, tasks } };
  assert.match(text(sections.BlockedBy, { detail }), / 4 tasks waiting 1\.3 Title 1\.3 No ticket waits for Task 1\.2 1\.4 Title 1\.4 No ticket Waits for: three green nights 1\.5 Title 1\.5 No ticket waits for Task 1\.2 Waits for: a vendor reply 1\.6 Title 1\.6 No ticket $/u);
  assert.match(text(sections.OtherOpenIssues, { detail }), / 1\.4 Title 1\.4 No ticket No lane Waits for: three green nights /u);
  const one = { ...detail, keel: { ...detail.keel, tasks: tasks.slice(0, 3) } };
  assert.match(text(sections.BlockedBy, { detail: one }), / 1 task waiting 1\.3 /u);
});

void test("CAI-5413: an ask opens through the app's ask link, not a page load", () => {
  const askIds: unknown[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object" || !("props" in node)) return;
    const { type, props } = node as { type: unknown; props: { askId?: unknown; children?: unknown } };
    if (type === links.AskLink) askIds.push(props.askId);
    walk(props.children);
  };
  walk((sections.BlockedBy as (props: SectionProps) => unknown)({ detail: selected(trackedWorkSamplePage("tracker")) }));
  assert.deepEqual(askIds, ["ask_sample"]);
});

void test("CAI-5413: each PR row shows its merge state and review round, Not found for a missing PR and Not read yet before a merge read", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const small = text(sections.PullRequests, { detail: tracker });
  assert.match(small, /cairn #2650 CAI-5410 Open Round 1: SHIP, current commit unknown cairn #2650 CAI-5411 Open Round 1: SHIP, current commit unknown cairn #2651 No link CAI-5411 Not found/u);
  assert.match(small, /^ Pull requests 2 PRs /u, "#2650 links two tickets and counts once");
  const [first, ...rest] = tracker.pullRequests;
  assert.ok(first);
  const unread = text(sections.PullRequests, { detail: { ...tracker, pullRequests: [{ ...first, merge: null }, ...rest] } });
  assert.match(unread, /cairn #2650 CAI-5410 Not read yet Round 1: SHIP, current commit unknown /u);
  assert.match(text(sections.PullRequests, { detail: selected(trackedWorkSamplePage("muse")) }), /^ Pull requests Not read yet $/u, "no confirmed membership");
  assert.match(text(sections.PullRequests, { detail: { ...tracker, pullRequests: [] } }), /^ Pull requests 0 PRs No pull requests $/u, "a confirmed empty list");
});

void test("CAI-5565: a PR row shows its title, and the section leaves an owner without access to the project header", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const [first, ...rest] = tracker.pullRequests;
  assert.ok(first);
  const shown = text(sections.PullRequests, { detail: { ...tracker, noAccess: ["acme"], pullRequests: [{ ...first, title: "Wire the merge phase" }, ...rest] } });
  assert.doesNotMatch(shown, /No access/u);
  assert.match(shown, /cairn #2650 Wire the merge phase CAI-5410/u);
});

void test("CAI-5554: while merge state is not set up, the Merge column is left out instead of reading Not read yet on every row", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const unread = { ...tracker, pullRequests: tracker.pullRequests.map((row) => ({ ...row, merge: null })) };
  const shown = text(sections.PullRequests, { detail: unread, notSetUp: new Set(["merge"]) });
  assert.match(shown, /^ Pull requests 2 PRs Pull request Task or ticket Review cairn #2650 CAI-5410 Round 1: SHIP, current commit unknown /u);
  assert.doesNotMatch(shown, /Merge|Not read yet/u);
});

void test("CAI-5481: every merge state has exactly one word, written out here by hand", () => {
  assert.deepStrictEqual({ ...mergeWords }, {
    open: "Open", merged: "Merged", "closed-unmerged": "Closed", "superseded-unmerged": "Superseded", missing: "Not found",
  });
});

void test("CAI-5636: open drift and other completed tickets have separate lists", () => {
  const worst = selected(webV1WorstCasePage);
  assert.ok(worst.keel !== null);
  assert.match(text(sections.OtherOpenIssues, { detail: worst }), / Outside the keel 116 /u);
  const [first] = worst.members ?? [];
  assert.ok(first);
  const done = { ...first, issueRef: { ...first.issueRef, externalId: "CAI-5636" }, identifier: "CAI-5636", category: "completed" as const };
  const completed = { ...worst, members: [...worst.members ?? [], done] };
  assert.match(text(sections.CompletedIssues, { detail: completed }), / Other completed tickets \d+ /u);

  const ticket = (identifier: string) => ({ ...first, identifier, issueRef: { ...first.issueRef, externalId: identifier }, title: `Ticket ${identifier}`,
    url: `${new URL(first.url).origin}/issue/${identifier}`, category: "unstarted" as const, keelDrift: undefined });
  const drift = { ...ticket("IDEA-1"), keelDrift: true as const };
  const backlog = { ...ticket("IDEA-2"), category: "backlog" as const };
  const blocker = ticket("IDEA-3");
  const crossProject = { ...ticket("IDEA-4"), inAnotherKeel: true as const };
  const owner = { ...worst, members: [drift, backlog, blocker, crossProject], taskMapping: [], assignments: [], keelNotes: { notInKeel: [drift.issueRef] },
    keel: { ...worst.keel, tasks: [] }, readyTickets: [{ issueRef: backlog.issueRef, identifier: backlog.identifier, task: null, since: webV1WorstCasePage.readAt }] };
  assert.deepEqual(outsideKeel(owner).openUnassigned.map(({ identifier }) => identifier), [drift.identifier]);
  assert.deepEqual(outsideKeel(owner).otherUnassigned.map(({ identifier }) => identifier), [backlog.identifier, blocker.identifier, crossProject.identifier]);
  const otherOpen = createElement(sections.OtherOpenIssues, { detail: owner });
  const markup = renderToStaticMarkup(createElement(issuesView, { detail: owner, fleetAgents: null, onOpenTask: () => undefined, otherOpen }));
  assert.match(markup, /1 ticket not in the keel/u);
  assert.match(markup, /Outside the keel<span class="tw-count">1<\/span>/u);
  assert.match(markup, /Other tickets<span class="tw-count">3<\/span>/u);
  for (const identifier of [drift.identifier, backlog.identifier, blocker.identifier, crossProject.identifier]) {
    assert.equal([...markup.matchAll(new RegExp(`>${identifier}<`, "gu"))].length, 1, identifier);
  }
  const onlyOther = { ...owner, members: [backlog, blocker], keelNotes: { notInKeel: [] } };
  const onlyOtherMarkup = renderToStaticMarkup(createElement(issuesView, { detail: onlyOther, fleetAgents: null, onOpenTask: () => undefined,
    otherOpen: createElement(sections.OtherOpenIssues, { detail: onlyOther }) }));
  assert.match(onlyOtherMarkup, /Other tickets<span class="tw-count">2<\/span>/u);
  assert.doesNotMatch(onlyOtherMarkup, /No open tickets/u);
  const laneTicket = { ...ticket("IDEA-5"), category: "started" as const, keelDrift: true as const };
  const laneAssignment = { ...worst.assignments[0]!, issueRef: laneTicket.issueRef, task: null };
  const mixed = { ...owner, members: [drift, laneTicket, backlog], assignments: [laneAssignment], nextStep: null,
    keelNotes: { notInKeel: [drift.issueRef, laneTicket.issueRef] } };
  const mixedMarkup = renderToStaticMarkup(createElement(issuesView, { detail: mixed, fleetAgents: null, onOpenTask: () => undefined,
    otherOpen: createElement(sections.OtherOpenIssues, { detail: mixed }) }));
  const bannerCount = Number(/(\d+) tickets not in the keel/u.exec(mixedMarkup)?.[1]);
  const foldCount = Number(/Outside the keel<span class="tw-count">(\d+)<\/span>/u.exec(mixedMarkup)?.[1]);
  const laneCount = [...mixedMarkup.matchAll(/Unkeeled/gu)].length;
  assert.deepEqual([bannerCount, foldCount, laneCount], [2, 1, 1]);
  assert.equal(bannerCount, foldCount + laneCount);
  assert.match(mixedMarkup, /data-row="IDEA-5"[^>]*>(?:(?!<\/li>).)*Unkeeled/u);
  for (const identifier of [drift.identifier, laneTicket.identifier, backlog.identifier]) {
    assert.equal([...mixedMarkup.matchAll(new RegExp(`>${identifier}<`, "gu"))].length, 1, identifier);
  }
});

void test("CAI-5636: with no keel, a loaded empty completed list reads No completed issues", () => {
  const noKeel = selected(trackedWorkSamplePage("tracker"));
  const control = { rows: [], open: true, ready: true, loaded: true, fetching: false, failed: false, more: false, show: () => undefined, hide: () => undefined, load: () => undefined };
  const paging = { summary: { completed: null }, completed: control };
  assert.match(text(sections.CompletedIssues, { detail: noKeel, paging }), /No completed issues $/u);
  assert.match(text(sections.CompletedIssues, { detail: selected(webV1WorstCasePage), paging }), /No other completed tickets $/u);
});

void test("CAI-5714: an asked Todo ticket or keel task reads Needs you with its ask, a closed one shows only under Asks, and Asks says not set up until read", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const todo = tracker.members?.find((member) => member.identifier === "CAI-5412") ?? assert.fail("the tracker sample has CAI-5412");
  const closed = { ...todo, identifier: "CAI-5413", issueRef: { ...todo.issueRef, externalId: "CAI-5413" }, category: "completed" as const };
  const ask = (askId: string, issueRef: ProjectDetail["asks"][number]["issueRef"]) => ({ askId, title: "Start it?", issueRef, createdAt: "2026-12-06T14:00:00.000Z" });
  const asked = { ...tracker, members: [...tracker.members ?? [], closed], asks: [ask("ask_todo", todo.issueRef), ask("ask_closed", closed.issueRef)] };
  const chips = (detail: ProjectDetail) => [...renderToStaticMarkup(createElement(sections.OtherOpenIssues, { detail }))
    .matchAll(/href="\/operator-asks\/([^"]+)"[^>]*><span[^>]*data-row-state="needs-you"/gu)].map((match) => match[1]);
  assert.deepEqual(chips(asked), ["ask_todo"]);
  const worst = selected(webV1WorstCasePage);
  const members = new Map((worst.members ?? []).map((member) => [member.issueRef.externalId, member]));
  const ready = worst.keel?.tasks.find((task) => task.state === "ready" && worst.taskMapping.some(({ task: mapped, issueRef }) => mapped === task.task && members.has(issueRef.externalId)));
  const readyRef = worst.taskMapping.find(({ task }) => task === ready?.task)?.issueRef ?? assert.fail("the worst case maps a ready task to a member");
  assert.deepEqual(chips({ ...worst, asks: [ask("ask_ready", readyRef)] }), ["ask_ready"]);
  assert.match(text(sections.BlockedBy, { detail: asked }), / Asks 2 Start it\? CAI-5412 · Dec 6, 9:00 AM ET Start it\? CAI-5413 · /u);
  assert.match(text(sections.BlockedBy, { detail: asked, notSetUp: new Set(["asks"]) }), / Asks Asks not set up Blocked tickets/u);
  assert.match(text(sections.BlockedBy, { detail: { ...tracker, asks: [] } }), / Asks 0 No asks Blocked tickets/u);
});

void test("CAI-5716: the stage words table holds exactly the five stages a finished ticket can have, each in its plain words", () => {
  assert.deepEqual(stageWords, { "completed-not-merged": "Completed, not merged", merged: "Merged", "done-without-pr": "Done without a PR", pending: "Coming soon", unknown: "Unknown" });
});

void test("CAI-6188: a task whose ticket is outside the project shows its key, owner and state, one in flight counts as open with no lane text, and one without the field reads as before", () => {
  const worst = selected(webV1WorstCasePage);
  const base = worst.keel!.tasks[0]!;
  const tracked = { where: "tracked", identifier: "ACME-7", itemId: "billing", projectName: "Billing", category: "started", workflowStateName: "In Review", url: worst.members![0]!.url } as const;
  const task = (number: string, state: typeof base.state, ticket?: typeof base.ticket) => ({ ...base, task: number, title: `Title ${number}`, state, dependsOn: [], ticket });
  const only = (...tasks: (typeof base)[]): ProjectDetail => ({ ...worst, members: [], taskMapping: [], assignments: [], keel: { ...worst.keel!, tasks } });
  const label = `${worst.keel!.sections.find(({ section }) => section === base.section)!.section}\\. .*? 1`;
  const inFlight = only(task("1.1", "in-flight", tracked), task("1.2", "in-flight"));
  assert.match(text(sections.OtherOpenIssues, { detail: inFlight }), new RegExp(`^ Other open issues 1 1 in flight · 0 ready · 0 waiting In flight 1 ${label} 1\\.1 Title 1\\.1 ACME-7 Billing In Review Linear Ready 0 Waiting 0 $`, "u"));
  assert.deepEqual([hasOtherOpen(inFlight), hasOtherOpen(only(task("1.2", "in-flight")))], [true, false]);
  const untracked = only(task("1.1", "in-flight", { where: "external", identifier: "EXT-3" }));
  assert.equal(hasOtherOpen(untracked), true);
  assert.match(text(sections.OtherOpenIssues, { detail: untracked }), new RegExp(`^ Other open issues 1 1 in flight · 0 ready · 0 waiting In flight 1 ${label} 1\\.1 Title 1\\.1 EXT-3 External Ready 0 Waiting 0 $`, "u"));
  const ready = text(sections.OtherOpenIssues, { detail: only(task("1.1", "ready", { ...tracked, projectName: null }), task("1.2", "ready", { where: "external", identifier: "EXT-3" }), task("1.3", "ready")) });
  assert.match(ready, / 1\.1 Title 1\.1 ACME-7 Other project In Review Linear 1\.2 Title 1\.2 EXT-3 External No lane 1\.3 Title 1\.3 No lane Waiting 0 $/u);
  const canceled = { ...tracked, category: "canceled", workflowStateName: "Canceled" } as const;
  assert.match(text(sections.CompletedIssues, { detail: only(task("1.1", "done", canceled)) }), / 1\.1 Title 1\.1 ACME-7 Billing Canceled Linear $/u);
  assert.match(text(sections.BlockedBy, { detail: only(task("1.1", "waiting", tracked)) }), / 1\.1 Title 1\.1 ACME-7 Billing In Review Linear /u);
});

void test("tasks whose ticket was not read or not found have their own lists with the reason, count as open, and are named by the tasks after them", () => {
  const worst = selected(webV1WorstCasePage);
  const base = worst.keel!.tasks[0]!;
  const row = (task: string, state: typeof base.state, more: Partial<typeof base> = {}) => ({ ...base, task, title: `Title ${task}`, dependsOn: [], state, ...more });
  const only = (...tasks: (typeof base)[]): ProjectDetail => ({ ...worst, members: [], taskMapping: [], assignments: [], keel: { ...worst.keel!, tasks } });
  const external = (identifier: string) => ({ where: "external", identifier }) as const;
  const unread = row("1.1", "not-read", { ticket: external("PER-1"), notRead: "too-old" });
  const missing = row("1.2", "not-found", { ticket: external("PER-2") });
  const after = row("1.3", "waiting", { afterUnread: [{ ticket: "PER-1", state: "not-read" }] });
  const open = text(sections.OtherOpenIssues, { detail: only(unread, missing, after) });
  assert.match(open, /^ Other open issues 3 0 ready · 1 waiting · 1 not read · 1 not found Ready 0 Waiting 1 .*? 1\.3 Title 1\.3 No lane After PER-1 \(not read\) Not read 1 .*? 1\.1 Title 1\.1 PER-1 External Last answer too old Not found 1 .*? 1\.2 Title 1\.2 PER-2 External $/u);
  assert.match(text(sections.BlockedBy, { detail: only(unread, missing, after) }), / 1 task waiting 1\.3 Title 1\.3 After PER-1 \(not read\) $/u);
  const held = only(row("1.0", "ready"), { ...unread, dependsOn: ["1.0"] }, { ...missing, waitsFor: "a vendor reply" });
  assert.match(text(sections.BlockedBy, { detail: held }), / 2 tasks waiting 1\.1 Title 1\.1 PER-1 External Not read waits for Task 1\.0 Last answer too old 1\.2 Title 1\.2 PER-2 External Not found Waits for: a vendor reply $/u);
  assert.deepEqual([unread, missing, row("1.4", "done")].map((task) => hasOtherOpen(only(task))), [true, true, false]);
});

void test("CAI-6174: a task with no ticket reads No ticket in every Issues list, done ones too, and a task whose ticket is not read does not", () => {
  const worst = selected(webV1WorstCasePage);
  const base = worst.keel!.tasks[0]!;
  const task = (number: string, state: typeof base.state, ticket?: null) => ({ ...base, task: number, title: `Title ${number}`, state, dependsOn: [], ticket });
  const only = (...tasks: (typeof base)[]): ProjectDetail => ({ ...worst, members: [], taskMapping: [], assignments: [], keel: { ...worst.keel!, tasks } });
  assert.match(text(sections.OtherOpenIssues, { detail: only(task("1.1", "ready", null), task("1.2", "ready")) }), / 1\.1 Title 1\.1 No ticket No lane 1\.2 Title 1\.2 No lane /u);
  assert.match(text(sections.CompletedIssues, { detail: only(task("1.1", "done", null), task("1.2", "done")) }), / 1\.1 Title 1\.1 No ticket 1\.2 Title 1\.2 $/u);
  assert.match(text(sections.BlockedBy, { detail: only(task("1.1", "waiting", null), task("1.2", "waiting")) }), / 1\.1 Title 1\.1 No ticket 1\.2 Title 1\.2 $/u);
});

void test("a ready row says since when nobody has been on its ticket, or why that is not known, and an unlisted one reads No lane", () => {
  const worst = selected(webV1WorstCasePage);
  const [waiting, unclear, other] = worst.keel!.tasks.filter((task) => task.state === "ready").map(({ task }) => task);
  const ref = { issueRef: { connectionId: "linear", externalId: "id-1" }, identifier: "CAI-1" };
  const markup = renderToStaticMarkup(createElement(sections.OtherOpenIssues, { detail: { ...worst, readyTickets: [
    { ...ref, task: waiting!, since: "2026-12-24T12:00:00.000Z" }, { ...ref, task: unclear!, reason: "lanes-not-read" }] } }));
  const row = (task: string) => markup.split("<li>").find((item) => item.includes(`<code>${task}</code>`))?.replace(/<[^>]+>/gu, " ") ?? "";
  assert.match(row(waiting!), /Ready, no lane, seen since Dec 24, 7:00 AM ET/u);
  assert.match(row(unclear!), /Cannot tell if waiting: lanes not read/u);
  assert.match(row(other!), /No lane/u);
  assert.doesNotMatch(row(other!), /Ready, no lane|Cannot tell/u);
});

void test("every ticket the project counts is on the page once with its key and its time or reason, whatever row it has", () => {
  const worst = selected(webV1WorstCasePage);
  const taskIn = (state: string) => worst.keel!.tasks.find((task) => task.state === state)!.task;
  const outside = outsideKeel(worst).openUnassigned[0]!;
  const ticket = (identifier: string, task: string | null) => ({ issueRef: { connectionId: "linear", externalId: `internal-${identifier}` }, identifier, task, reason: "readiness-not-confirmed" as const });
  // Only a task whose ticket another project holds has a row under In flight.
  const elsewhere = { ...worst.keel!.tasks[0]!, task: "99.1", state: "in-flight" as const, dependsOn: [],
    ticket: { where: "tracked" as const, identifier: "AAA-7", itemId: "billing", projectName: "Billing", category: "started" as const, workflowStateName: "In Progress", url: worst.members![0]!.url } };
  const readyTickets = [ticket("AAA-7", elsewhere.task), ticket("AAA-1", taskIn("ready")), ticket("AAA-2", taskIn("waiting")), ticket("AAA-3", taskIn("in-flight")), ticket("AAA-4", taskIn("done")), ticket("AAA-5", null),
    ticket("AAA-6", taskIn("ready")), { ...ticket(outside.identifier, null), issueRef: (outside as unknown as { issueRef: { connectionId: string; externalId: string } }).issueRef }];
  const markup = renderToStaticMarkup(createElement(sections.OtherOpenIssues, { detail: { ...worst, keel: { ...worst.keel!, tasks: [...worst.keel!.tasks, elsewhere] }, readyTickets } }));
  const rows = markup.split("<li>").filter((row) => row.includes("Cannot tell if waiting: plan or tickets not up to date"));
  assert.deepEqual(readyTickets.map(({ identifier }) => rows.filter((row) => row.includes(`>${identifier}</code>`)).length), readyTickets.map(() => 1));
  assert.doesNotMatch(markup, /internal-/u);
  assert.equal(hasOtherOpen({ ...selected(trackedWorkSamplePage("muse")), readyTickets: [ticket("AAA-5", null)] }), true);
});
