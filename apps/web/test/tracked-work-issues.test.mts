import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LINEAR_WEB_ORIGIN } from "@cairn/contract";
import { GITHUB_HOST } from "@cairn/contract/config";
import type { BrowserContext, Page } from "playwright";
import { decodeTrackedWorkSummary, type BoardList, type PageMember, type ProjectDetail, type RowState, type TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";
import type { FleetAgent, IssuesView as IssuesViewComponent, orchestratorMenu as orchestratorMenuFunction, orchestratorNames as orchestratorNamesFunction, ProjectView as ProjectViewComponent, TaskOpenRequest } from "../src/features/tracked-work/index.ts";
import { boardStopsText, boardTabView } from "../src/features/tracked-work/boardList.ts";
import { askOn } from "../src/features/tracked-work/issues/issuesModel.ts";
import { pageFromSummary } from "../src/features/tracked-work/summaryPage.ts";
import { ceiling, withBrowser } from "./layout-range-browser-helpers.mts";
import { closeDashboardPage, openDashboardPage, storyFleet } from "./support/fleet-dashboard-page.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { summaryPage } from "./support/tracked-work-summary.mts";

let IssuesView: typeof IssuesViewComponent;
let ProjectView: typeof ProjectViewComponent;
let orchestratorMenu: typeof orchestratorMenuFunction;
let orchestratorNames: typeof orchestratorNamesFunction;
before(async () => {
  const [feature] = await loadWebSsrModules(["/src/features/tracked-work/index.ts"]);
  ({ IssuesView, ProjectView, orchestratorMenu, orchestratorNames } = feature as typeof import("../src/features/tracked-work/index.ts"));
});

const selected = (page: TrackedWorkPage): ProjectDetail => {
  assert.equal(page.selection.kind, "project");
  return page.selection.detail;
};
const fleet: readonly FleetAgent[] = [
  { machine: "m5", id: "sample-lane-a", sessionId: "session-lane-a", occurrenceId: "occurrence-lane-a" },
  { machine: "mini-host", id: "sample-lane-d", sessionId: null, occurrenceId: "occurrence-lane-d" },
];

function render(detail: ProjectDetail, fleetAgents: readonly FleetAgent[] | null = fleet, onOpenTask: (request: TaskOpenRequest) => void = () => undefined): string {
  return renderToStaticMarkup(createElement(IssuesView, { detail, fleetAgents, onOpenTask }));
}

const row = (html: string, key: string): string => {
  const match = new RegExp(`<li class="tracked-issues__row" data-row="${key}">(.*?)</li>`, "u").exec(html);
  assert.ok(match?.[1], `row ${key} renders`);
  return match[1];
};
const chip = (rowHtml: string) => /<span class="tracked-issues__state">(?:<a[^>]*href="([^"]*)"[^>]*>)?<span[^>]*data-row-state="([^"]+)"/u.exec(rowHtml);
const lanes = (html: string) => [...html.matchAll(/<section aria-label="([^"]+)" class="group-box tracked-issues__lane">/gu)].map((match) => match[1]);
const rowKeys = (html: string) => [...html.matchAll(/data-row="([^"]+)"/gu)].map((match) => match[1]);

void test("unclaimed merged tickets follow declared status order and keep their chips", () => {
  const base = selected(webV1WorstCasePage);
  const sample = base.members!.find((member) => member.category === "started")!;
  const ticket = (identifier: string, postMergeStatus?: string) => ({ ...sample, issueRef: { connectionId: "linear", externalId: identifier }, identifier,
    workflowStateName: postMergeStatus ?? "Working", blockedBy: [], ...(postMergeStatus === undefined ? {} : { postMergeStatus }) });
  const merged = ticket("TEST-1", "Verifying");
  const waiting = ticket("TEST-2", "Pending deploy");
  const coding = ticket("TEST-3");
  const claimed = ticket("TEST-4", "Verifying");
  const assignment = { ...base.assignments[0]!, issueRef: claimed.issueRef };
  const detail = { ...base, members: [merged, coding, waiting, claimed], assignments: [assignment], asks: [], taskMapping: [],
    workflow: { statuses: ["Pending deploy", "Verifying", "Done"], problems: [] } };
  const html = render(detail);
  assert.deepEqual(lanes(html), [assignment.lane.name, "No lane", "Pending deploy", "Verifying"]);
  assert.match(html, /<div class="tracked-issues__lane-head"><span>Pending deploy<\/span>/u);
  assert.match(html, /<div class="tracked-issues__lane-head"><span>Verifying<\/span>/u);
  assert.deepEqual(rowKeys(html), ["TEST-4", "TEST-3", "TEST-2", "TEST-1"]);
  const pending = { ...waiting, pullRequests: [{ prRef: { connectionId: "github", externalId: "example/project#1" }, name: "example/project#1", url: `https://${GITHUB_HOST}/example/project/pull/1`, state: "open" as const, draft: false, checks: "pending" as const }] };
  assert.match(row(render({ ...detail, members: [pending], assignments: [] }), "TEST-2"), /In CI/u);
  const failed = { ...pending, pullRequests: pending.pullRequests.map((pull) => ({ ...pull, checks: "failed" as const })) };
  assert.match(row(render({ ...detail, members: [failed], assignments: [] }), "TEST-2"), /CI failed/u);
  const blocked = { ...waiting, blockedBy: [base.members!.find((member) => member.blockedBy.length > 0)!.blockedBy[0]!] };
  assert.match(row(render({ ...detail, members: [blocked], assignments: [] }), "TEST-2"), /Blocked/u);
  const ask = { ...base.asks[0]!, issueRef: waiting.issueRef };
  assert.match(row(render({ ...detail, members: [blocked], assignments: [], asks: [ask] }), "TEST-2"), /Needs you/u);
  const withoutWorkflow = render({ ...detail, workflow: undefined, members: [coding], assignments: [] });
  assert.deepEqual(lanes(withoutWorkflow), ["No lane"]);
});

void test("an unmapped ticket shows Unkeeled only when the host flags drift", () => {
  const base = selected(webV1WorstCasePage);
  const original = base.members!.find((member) => member.keelDrift) ?? assert.fail("the sample has drift");
  const issueRef = { connectionId: "linear", externalId: "IDEA-1" };
  const ticket = { ...original, issueRef, identifier: "IDEA-1", category: "started" as const };
  const view = (keelDrift: true | undefined) => ({ ...base, members: [{ ...ticket, keelDrift }], assignments: [], taskMapping: [] });
  assert.match(row(render(view(true)), "IDEA-1"), /Unkeeled/u);
  assert.doesNotMatch(row(render(view(undefined)), "IDEA-1"), /Unkeeled/u);
});

void test("the worst case lists its in-flight tickets under their five lanes, outside tickets included", () => {
  const html = render(selected(webV1WorstCasePage));
  assert.deepEqual(lanes(html), ["lane-a", "lane-b", "lane-c", "lane-d", "lane-e"]);
  assert.equal(rowKeys(html).length, 16);
  assert.match(row(html, "CAI-3931"), /<span class="tracked-issues__muted">Unkeeled<\/span>/u);
  assert.match(row(html, "CAI-2024"), /Unkeeled<\/span>.*href="https:\/\/[^/"]+\/cairn-tracked-work-sample\/issue\/CAI-2024"/u);
  assert.match(row(html, "10.1"), /<code>10\.1<\/code>.*>Unknown<\/span>.*Windows service module/u);
});

void test("each chip opens its verified target and stays plain without one", () => {
  const html = render(selected(webV1WorstCasePage));
  // External targets are compared by path, after checking they leave the app over https.
  const expected: [string, string, string | undefined][] = [
    ["CAI-2029", "needs-you", "/operator-asks/ask_W1A"],
    ["CAI-2026", "in-review", undefined],
    ["CAI-1925", "blocked", "https:/cairn-tracked-work-sample/issue/CAI-5126"],
    ["CAI-2024", "working", "/agents/session-lane-a?node=m5&amp;occurrence=occurrence-lane-a"],
    ["CAI-2042", "blocked", "https:/cairn-tracked-work-sample/issue/CAI-2024"],
    ["10.1", "working", "/agents/on/mini-host/sample-lane-d?occurrence=occurrence-lane-d"],
    ["CAI-2047", "working", undefined],
  ];
  for (const [ticket, state, href] of expected) {
    const found = chip(row(html, ticket));
    assert.deepEqual([found?.[2], found?.[1]?.replace(/^https:\/\/[^/]+/u, "https:")], [state, href], ticket);
  }
});

void test("a started ticket's row shows one line for each open pull request's last review round", () => {
  const detail = selected(webV1WorstCasePage);
  const base = { prRef: { connectionId: "github", externalId: "trig-point/cairn#12" }, name: "trig-point/cairn#12", url: `https://${GITHUB_HOST}/trig-point/cairn/pull/12`, draft: false, checks: "none" } as const;
  const pulls = [{ ...base, state: "open", shortName: "#12", reviewRound: "Round 2: SHIP" }, { ...base, state: "merged", prRef: { connectionId: "github", externalId: "trig-point/cairn#13" } }] as const;
  const members = detail.members!.map((member) => (member.identifier === "CAI-2024" ? { ...member, pullRequests: [...pulls] } : member));
  const lines = [...row(render({ ...detail, members }), "CAI-2024").matchAll(/class="tracked-issues__review[^"]*" title="([^"]*)"><a [^>]*href="([^"]*)"[^>]*>([^<]*)/gu)];
  assert.deepEqual(lines.map(([, title, href, shown]) => [title, href, shown]), [["#12 Round 2: SHIP", `https://${GITHUB_HOST}/trig-point/cairn/pull/12`, "#12 Round 2: SHIP"]]);
  assert.doesNotMatch(row(render(detail), "CAI-2024"), /tracked-issues__review/u);
});

void test("a task title opens its keel task and an outside ticket opens itself", () => {
  const requests: TaskOpenRequest[] = [];
  // No fleet and no asks, so no router-aware link sits in the tree this walk calls into. CAI-2024 gets a proven task.
  const sample = selected(webV1WorstCasePage);
  const headless = { connectionId: "linear-personal", externalId: "CAI-2024" };
  const detail = {
    ...sample,
    asks: [],
    taskMapping: [...sample.taskMapping, { task: "9.1", issueRef: headless }],
    keelNotes: { notInKeel: sample.keelNotes.notInKeel.filter((ref) => ref.externalId !== headless.externalId) },
  };
  const buttons: { onClick: () => void; title: string }[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object" || !("props" in node)) return;
    const { props, type } = node as { props: { onClick?: () => void; title?: string; children?: unknown }; type: unknown };
    if (typeof type === "function") return walk((type as (input: unknown) => unknown)(props));
    if (type === "button" && props.onClick && props.title) buttons.push({ onClick: props.onClick, title: props.title });
    walk(props.children);
  };
  walk(IssuesView({ detail, fleetAgents: null, onOpenTask: (request) => requests.push(request) }));
  buttons.find((button) => button.title === "Headless session in config")?.onClick();
  buttons.find((button) => button.title.startsWith("Flake: Windows backup"))?.onClick();
  buttons.find((button) => button.title === "Windows service module")?.onClick();
  assert.deepEqual(requests, [
    { kind: "task", task: "9.1" },
    { kind: "ticket", issueRef: { connectionId: "linear-personal", externalId: "CAI-3931" } },
    { kind: "task", task: "10.1" },
  ]);
});

void test("the keel line counts tickets not in the keel, or is absent when none are", () => {
  const detail = selected(webV1WorstCasePage);
  const keelLine = (html: string) => /data-keel-line="">([^<]*)</u.exec(html)?.[1] ?? null;
  assert.equal(keelLine(render(detail)), "130 tickets not in the keel");
  assert.equal(keelLine(render({ ...detail, keelNotes: { notInKeel: [] } })), null);
});

void test("started tickets no lane claims stay listed, and a project without a keel leaves the keel cell empty", () => {
  const detail = selected(webV1WorstCasePage);
  const html = render({ ...detail, assignments: [], keel: null, taskMapping: [] }, null);
  assert.deepEqual(lanes(html), ["No lane"]);
  // The 14 started tickets stay; a backlog ticket such as CAI-2856 is left to the sections below.
  assert.equal(rowKeys(html).length, 14);
  assert.ok(rowKeys(html).includes("CAI-3931") && !rowKeys(html).includes("CAI-2856"));
  assert.match(row(html, "CAI-2024"), /^<span class="tracked-issues__keel-cell"><\/span>.*<span class="tracked-issues__state">In Progress<\/span>$/u);
  // Before membership is read, lanes keep their rows unjoined and an empty section claims no tickets.
  const noMembers = { ...detail, members: null, nextStep: null, pullRequests: [] };
  const unjoined = render(noMembers);
  assert.deepEqual(lanes(unjoined), ["lane-a", "lane-b", "lane-c", "lane-d", "lane-e"]);
  assert.match(row(unjoined, "CAI-2024"), /<span class="tracked-issues__ticket tracked-issues__muted">Unknown<\/span>/u);
  assert.doesNotMatch(render({ ...noMembers, assignments: [] }), /No open tickets/u);
});

void test("No open tickets shows only when the lanes and Other open issues are both empty", () => {
  const tracker = selected(trackedWorkSamplePage("tracker"));
  const backlogOnly = { ...tracker, assignments: [], members: (tracker.members ?? []).filter((member) => member.category === "backlog") };
  assert.doesNotMatch(render(backlogOnly), /No open tickets/u, "a backlog ticket is listed under Other open issues");
  assert.match(render(selected(trackedWorkSamplePage("installer"))), /No open tickets/u);
});

void test("a started ticket keeps its blocker chip and link after its lane exits", () => {
  const detail = selected(webV1WorstCasePage);
  const html = render({ ...detail, assignments: detail.assignments.filter((assignment) => assignment.issueRef?.externalId !== "CAI-1925") });
  const found = chip(row(html, "CAI-1925"));
  assert.deepEqual([found?.[2], found?.[1]?.replace(/^https:\/\/[^/]+/u, "https:")], ["blocked", "https:/cairn-tracked-work-sample/issue/CAI-5126"]);
});

void test("the next step shows its task, ticket and lane, or no step", () => {
  const detail = selected(webV1WorstCasePage);
  const next = (html: string) => /<section aria-label="Next step"[^>]*>(.*?)<\/section>/u.exec(html)?.[1] ?? "";
  assert.match(next(render(detail)), /Unkeeled<\/span>.*<code>CAI-2856<\/code>.*`cairn setup` core.*No lane/u);
  assert.match(next(render(selected(trackedWorkSamplePage()))), /CAI-5412.*No lane/u);
  assert.match(next(render({ ...detail, nextStep: null })), /No next step/u);
});

void test("the next step reads not read yet until membership is read, and no next step only once it is", () => {
  const detail = selected(webV1WorstCasePage);
  const next = (html: string) => /<section aria-label="Next step"[^>]*>(.*?)<\/section>/u.exec(html)?.[1] ?? "";
  assert.equal(next(render({ ...detail, members: null, nextStep: null })), "<strong>Next step</strong><span>Not read yet</span>");
  assert.equal(next(render({ ...detail, nextStep: null })), "<strong>Next step</strong><span>No next step</span>");
});

void test("the next step says why, what nothing ready waits for, or that it was not read", () => {
  const detail = selected(webV1WorstCasePage);
  const next = (html: string) => /<section aria-label="Next step"[^>]*>(.*?)<\/section>/u.exec(html)?.[1] ?? "";
  assert.match(next(render({ ...detail, nextStep: { ...detail.nextStep!, why: 3 } })), /3 tasks wait behind it/u);
  const [planned] = detail.keel!.tasks;
  const elsewhere = { ...detail, keel: { ...detail.keel!, tasks: [{ ...planned!, task: "9.9", title: "Held elsewhere",
    ticket: { where: "tracked" as const, itemId: "other", projectName: "Other", identifier: "PER-7", category: "unstarted" as const, workflowStateName: "Todo", url: detail.members![0]!.url } }] } };
  assert.match(next(render({ ...elsewhere, nextStep: { issueRef: { connectionId: "linear", externalId: "per-7" }, identifier: "PER-7" } })), /Open task 9\.9.*PER-7.*Held elsewhere/u);
  assert.equal(next(render({ ...detail, nextStep: null, noNextStep: { state: "not-read" } })), "<strong>Next step</strong><span>not read</span>");
  assert.equal(next(render({ ...detail, nextStep: null, noNextStep: { state: "not-read", ticket: "PER-7", why: "read failed" } })), "<strong>Next step</strong><span title=\"read failed\">PER-7 not read</span>");
  assert.equal(next(render({ ...detail, nextStep: null, noNextStep: { state: "nothing-ready", task: "6.51", after: ["6.50"] } })),
    "<strong>Next step</strong><span>Nothing ready: 6.51 waits for 6.50</span>");
});

void test("the side column opens only for a slot that renders something", () => {
  const detail = selected(webV1WorstCasePage);
  const columns = (slots: object) => renderToStaticMarkup(createElement(IssuesView, { detail, fleetAgents: null, onOpenTask: () => undefined, ...slots }));
  assert.doesNotMatch(columns({ blockedBy: null, pullRequests: false }), /data-side=""/u);
  assert.match(columns({ blockedBy: createElement("section", null, "Blocked by") }), /data-side="".*<section>Blocked by<\/section>/u);
});

void test("CAI-5714: an ask on a started ticket opens the oldest ask over its blocker, the blocker returns once the ask is gone, and a question-only lane opens its lane", () => {
  const detail = selected(webV1WorstCasePage);
  const unclaimed = { ...detail, assignments: detail.assignments.filter((assignment) => assignment.issueRef?.externalId !== "CAI-1925") };
  const issueRef = unclaimed.members?.find((member) => member.identifier === "CAI-1925")?.issueRef ?? assert.fail("the worst case has CAI-1925");
  const ask = (askId: string) => ({ askId, title: "Which blocker first?", issueRef, createdAt: "2026-12-06T14:00:00.000Z" });
  const question = unclaimed.assignments.map((assignment) => (assignment.issueRef?.externalId === "CAI-2024" ? { ...assignment, rowState: "needs-you" as const } : assignment));
  const inReviewState = (blocked: boolean) => (unclaimed.members ?? []).map((member) => (member.identifier === "CAI-1925"
    ? { ...member, workflowStateName: "In Review", ...(blocked ? {} : { blockedBy: [] }) } : member));
  const cases: readonly [string, ProjectDetail, string, readonly [string | undefined, string | undefined]][] = [
    ["asked", { ...unclaimed, asks: [ask("ask_OLD"), ask("ask_NEW")] }, "CAI-1925", ["needs-you", "/operator-asks/ask_OLD"]],
    ["In Review and asked: Needs you outranks In review", { ...unclaimed, members: inReviewState(false), asks: [ask("ask_OLD")] }, "CAI-1925", ["needs-you", "/operator-asks/ask_OLD"]],
    ["In Review, answered: In review", { ...unclaimed, members: inReviewState(false), asks: [] }, "CAI-1925", ["in-review", undefined]],
    ["In Review with an open blocker: Blocked outranks In review", { ...unclaimed, members: inReviewState(true), asks: [] }, "CAI-1925", ["blocked", "https:/cairn-tracked-work-sample/issue/CAI-5126"]],
    ["answered", { ...unclaimed, asks: [] }, "CAI-1925", ["blocked", "https:/cairn-tracked-work-sample/issue/CAI-5126"]],
    ["question lane", { ...unclaimed, assignments: question, asks: [] }, "CAI-2024", ["needs-you", "/agents/session-lane-a?node=m5&amp;occurrence=occurrence-lane-a"]],
  ];
  for (const [name, input, ticket, expected] of cases) {
    const found = chip(row(render(input), ticket));
    assert.deepEqual([found?.[2], found?.[1]?.replace(/^https:\/\/[^/]+/u, "https:")], expected, name);
  }
  const member = unclaimed.members?.find((entry) => entry.identifier === "CAI-1925") ?? assert.fail("the worst case has CAI-1925");
  const eligible = (["started", "unstarted", "backlog", "triage", "completed", "canceled"] as const).map((category) => askOn([ask("ask_OLD")], { ...member, category })?.askId ?? null);
  assert.deepEqual(eligible, ["ask_OLD", "ask_OLD", "ask_OLD", "ask_OLD", null, null], "a closed ticket's ask gives no chip, as the sidecar's rule");
});

type MemberPullRequest = NonNullable<PageMember["pullRequests"]>[number];
const ready = (number: number, checks: MemberPullRequest["checks"], fields: Partial<MemberPullRequest> = {}): MemberPullRequest => ({
  prRef: { connectionId: "github", externalId: `trig-point/cairn#${number}` }, name: `trig-point/cairn#${number}`,
  url: `https://localhost/pull/${number}`, state: "open", draft: false, checks, ...fields,
});
const checksOf = (number: number) => `https://localhost/pull/${number}/checks`;

/** The chip and its link for the sample's CAI-5410, read from a decoded summary; `lane` is its lane's state, or null for no lane. */
function decodedChip(lane: RowState | null, fields: Partial<PageMember>, asked = false): readonly [string | undefined, string | undefined] {
  const summary = summaryPage("tracker");
  const { detail } = summary.selection;
  const issueRef = { connectionId: "linear-personal", externalId: "CAI-5410" };
  const [claim] = detail.assignments.filter((assignment) => assignment.issueRef?.externalId === "CAI-5410");
  const changed = {
    ...detail,
    members: detail.members!.map((member) => (member.identifier === "CAI-5410" ? { ...member, ...fields } : member)),
    assignments: lane === null ? [] : [{ ...claim!, rowState: lane }],
    asks: asked ? [{ askId: "ask_CI", title: "Merge it?", issueRef, createdAt: summary.readAt }] : [],
  };
  const decoded = decodeTrackedWorkSummary(JSON.stringify({ ...summary, selection: { kind: "project", detail: changed } }));
  assert.ok(decoded.ok, "the summary decodes");
  const found = chip(row(render(selected(pageFromSummary(decoded.value).page)), "CAI-5410"));
  return [found?.[2], found?.[1]];
}

void test("CAI-6286: checks of a ready pull request rank below an ask, a blocker and a busy lane, and above In review and an idle lane", () => {
  const blockedBy = [{ issueRef: { connectionId: "linear-personal", externalId: "CAI-5126" }, identifier: "CAI-5126", category: "started", title: null, projectName: null, url: null }] satisfies PageMember["blockedBy"];
  const inReview = { workflowStateName: "In Review" };
  const running = { pullRequests: [ready(12, "pending")] };
  const failed = { pullRequests: [ready(12, "failed")] };
  const cases: readonly [string, Parameters<typeof decodedChip>, ReturnType<typeof decodedChip>][] = [
    ["no lane, asked", [null, { ...inReview, ...failed, blockedBy }, true], ["needs-you", "/operator-asks/ask_CI"]],
    ["no lane, blocked", [null, { ...inReview, ...failed, blockedBy }], ["blocked", undefined]],
    ["no lane, failed", [null, { ...inReview, ...failed }], ["ci-failed", checksOf(12)]],
    ["no lane, running", [null, { ...inReview, ...running }], ["in-ci", checksOf(12)]],
    ["no lane, In Review only", [null, inReview], ["in-review", undefined]],
    ["no lane, no pull request", [null, {}], [undefined, undefined]],
    ["idle lane, failed", ["idle", { ...inReview, ...failed }], ["ci-failed", checksOf(12)]],
    ["idle lane, running", ["idle", { ...inReview, ...running }], ["in-ci", checksOf(12)]],
    ["idle lane, In Review only", ["idle", inReview], ["in-review", undefined]],
    ["idle lane, no pull request", ["idle", {}], ["idle", undefined]],
    ...(["needs-you", "unknown", "working", "waiting-on-run"] as const).map((lane): (typeof cases)[number] => [`${lane} lane, failed`, [lane, { ...inReview, ...failed }], [lane, undefined]]),
  ];
  for (const [name, input, expected] of cases) assert.deepEqual(decodedChip(...input), expected, name);
});

void test("CAI-6286: of several pull requests a failed one wins over a running one, then the lowest, and only an open, ready one of a started ticket counts", () => {
  const cases: readonly [string, Partial<PageMember>, ReturnType<typeof decodedChip>][] = [
    ["failed before a lower running one", { pullRequests: [ready(11, "pending"), ready(13, "failed"), ready(12, "failed")] }, ["ci-failed", checksOf(12)]],
    ["the lowest running one", { pullRequests: [ready(10, "passed"), ready(13, "pending"), ready(12, "pending")] }, ["in-ci", checksOf(12)]],
    ["a failed draft beside a running one", { pullRequests: [ready(11, "failed", { draft: true }), ready(12, "pending")] }, ["in-ci", checksOf(12)]],
    ["a pull request without a link", { pullRequests: [ready(12, "failed", { url: null })] }, ["ci-failed", undefined]],
    ["a draft", { pullRequests: [ready(12, "pending", { draft: true })] }, [undefined, undefined]],
    ["closed and merged", { pullRequests: [ready(11, "failed", { state: "closed" }), ready(12, "pending", { state: "merged" })] }, [undefined, undefined]],
    ["passed, none and unknown", { pullRequests: [ready(11, "passed"), ready(12, "none"), ready(13, "unknown")] }, [undefined, undefined]],
  ];
  for (const [name, fields, expected] of cases) assert.deepEqual(decodedChip(null, fields), expected, name);
  assert.deepEqual(decodedChip("idle", { category: "unstarted", workflowStateName: "Todo", pullRequests: [ready(12, "failed")] }), ["idle", undefined], "a ticket not started");
});

void test("CAI-6286: the two CI chips read In CI and CI failed", () => {
  const detail = selected(trackedWorkSamplePage());
  const text = (checks: MemberPullRequest["checks"]) => {
    const members = detail.members!.map((member) => (member.identifier === "CAI-5410" ? { ...member, pullRequests: [ready(12, checks)] } : member));
    return /data-row-state="[^"]+"><span aria-hidden="true" class="([^"]+)"><\/span>([^<]*)</u.exec(row(render({ ...detail, assignments: [], members }), "CAI-5410"))?.slice(1);
  };
  assert.deepEqual(text("pending"), ["overview-dot tracked-issues__dot--in-ci", "In CI"]);
  assert.deepEqual(text("failed"), ["overview-dot tracked-issues__dot--ci-failed", "CI failed"]);
});

void test("CAI-6644: a lane waiting on its run shows Waiting on run with the Working dot, also on a ticket In Review", () => {
  const detail = selected(webV1WorstCasePage);
  const assignments = detail.assignments.map((assignment) => (assignment.issueRef?.externalId === "CAI-2024" ? { ...assignment, rowState: "waiting-on-run" as const } : assignment));
  const members = (detail.members ?? []).map((member) => (member.identifier === "CAI-2024" ? { ...member, workflowStateName: "In Review" } : member));
  const found = row(render({ ...detail, assignments, members, asks: [] }), "CAI-2024");
  assert.equal(chip(found)?.[2], "waiting-on-run");
  assert.match(found, /class="overview-dot overview-dot--working"><\/span>Waiting on run<\/span>/u);
});

void test("CAI-6173: a stalled keel task shows Stalled beside its task with the reason as a tooltip", () => {
  const detail = selected(webV1WorstCasePage);
  // CAI-2024 is a started ticket outside the keel; mapping it to the first task gives it a keel cell.
  const issueRef = { connectionId: "linear-personal", externalId: "CAI-2024" };
  const task = detail.keel!.tasks[0]!.task;
  const keel = { ...detail.keel!, tasks: detail.keel!.tasks.map((entry) => (entry.task === task ? { ...entry, state: "in-flight", warning: { reason: "no-lane-or-pr" } } as const : entry)) };
  const html = render({ ...detail, keel, taskMapping: [...detail.taskMapping, { task, issueRef }] });
  assert.match(row(html, "CAI-2024"), /<span class="tracked-issues__stalled" title="No lane or PR">Stalled<\/span>/u);
  assert.doesNotMatch(render(detail), /tracked-issues__stalled/u);
});

void test("CAI-5428: a lane of another orchestrator names it in the lane head, only while the project has a stored name", () => {
  const sampleDetail = selected(trackedWorkSamplePage());
  const [mine, theirs] = sampleDetail.assignments;
  assert.ok(mine && theirs);
  const leader = (name: string) => ({ agentId: name, name, node: "mini" });
  const detail = { ...sampleDetail, assignments: [{ ...mine, orchestrator: leader("providers-orch") }, { ...theirs, orchestrator: leader("other-orch") }] };
  const others = (namedOrchestrator?: string) => [...renderToStaticMarkup(createElement(IssuesView, { detail, namedOrchestrator, fleetAgents: null, onOpenTask: () => undefined }))
    .matchAll(/data-other-crew="">([^<]*(?:<!-- -->)?[^<]*)</gu)].map((match) => match[1]!.replace("<!-- -->", ""));
  assert.deepEqual(others("providers-orch"), ["Orchestrator: other-orch"]);
  assert.deepEqual(others(), []);
});

void test("CAI-5428: the picker offers each live leader and restored orchestrator once by its real name, and no lane, unnamed, starting, stub, offline or not yet confirmed row", () => {
  const live = { feed: "live", liveness: "live" } as const;
  const named = (name: string, fields: object = {}) => ({ ...live, name, agentName: name, ...fields });
  const restored = (name: string, fields: object = {}) => ({ ...live, name, agentName: null, publishedName: "unnamed agent (w1:p1)", ...fields });
  const leaders = [named("web-orch"), named("cairn-director"), named("web-orch"), named("unnamed agent (w1:p2)", { agentName: null }), named("starting-orch", { liveness: "pending" }), named("gone-orch", { rosterPending: true })];
  const agents = [...leaders, named("build-lane"), restored("providers-orch"), restored("old-lane"), restored("orch-helper", { role: "lane" }), restored("ended-orch", { rosterPending: true }), restored("stub-orch", { isParentStub: true }), restored("offline-orch", { feed: "unreachable" })];
  assert.deepEqual(orchestratorNames(leaders, agents), ["cairn-director", "providers-orch", "web-orch"]);
});

void test("CAI-5428: the menu holds a choice while it saves, goes back with Could not save on a refusal, and always lists the stored name", () => {
  const guessed = trackedWorkSamplePage().rail[0]!;
  const entry = { ...guessed, orchestrator: null, namedOrchestrator: { name: "providers-orch", state: "not-running" as const } };
  const shown = (...input: Parameters<typeof orchestratorMenu>) => { const { value, state, problem } = orchestratorMenu(...input); return [value, state, problem]; };
  assert.deepEqual(orchestratorMenu(entry, ["web-orch"], { kind: "none" }),
    { value: "providers-orch", names: ["providers-orch", "web-orch"], notSet: "Not set", state: "Not running", problem: null });
  assert.deepEqual(shown(entry, ["web-orch"], { kind: "saving", name: "web-orch" }), ["web-orch", null, null]);
  assert.deepEqual(shown(entry, ["web-orch"], { kind: "refused" }), ["providers-orch", "Not running", "Could not save"]);
  assert.deepEqual(shown(entry, ["web-orch"], { kind: "unknown", name: null, over: entry }), ["providers-orch", "Not running", "Not known if saved"]);
  assert.deepEqual(shown({ ...entry }, ["web-orch"], { kind: "unknown", name: null, over: entry }), ["providers-orch", "Not running", null], "the next page answers it");
  assert.deepEqual(shown(entry, ["web-orch"], { kind: "saved", name: null, over: entry }), [null, null, null], "shown until the next page answers");
  assert.deepEqual(shown({ ...entry }, ["web-orch"], { kind: "saved", name: null, over: entry }), ["providers-orch", "Not running", null], "the next page decides");
  assert.equal(orchestratorMenu(guessed, [], { kind: "none" }).notSet, `Not set: ${guessed.orchestrator!.name} (from lanes)`);
  const header = renderToStaticMarkup(createElement(ProjectView, { entry, orchestrators: { names: ["web-orch"], onSet: () => Promise.resolve("saved" as const) } }));
  assert.match(header, /<option value="providers-orch" selected="">providers-orch<\/option><option value="web-orch">/u);
});

void test("orchestrator menu shows Saved, but its role isn't Orchestrator for saved-role-missing until another name is stored", () => {
  const guessed = trackedWorkSamplePage().rail[0]!;
  const entry = { ...guessed, orchestrator: null, namedOrchestrator: { name: "saved-lane", state: "running" as const } };
  const pick = { kind: "saved-role-missing" as const, name: "saved-lane", over: entry };
  const expectedProblem = "Saved, but its role isn't Orchestrator";
  assert.equal(orchestratorMenu(entry, ["saved-lane"], pick).problem, expectedProblem);
  // Stays visible after the refresh returns a new entry with the same stored name, and clears once another name is stored.
  assert.equal(orchestratorMenu({ ...entry }, ["saved-lane"], pick).problem, expectedProblem);
  const replaced = { ...entry, namedOrchestrator: { name: "other-orch", state: "running" as const } };
  assert.equal(orchestratorMenu(replaced, ["saved-lane", "other-orch"], pick).problem, null);
});

void test("CAI-5428: choosing a name on the page sends it, disables the menu until the answer, and then shows the stored name, also when the project is too large to show", ceiling, async () => {
  await withBrowser(async (browser) => {
    for (const project of ["review-service", "tracker"]) {
      const page = await openDashboardPage(browser, { width: 1280, height: 800 }, { trackedWork: true, route: `/tracked-work?project=${project}`,
        snapshot: storyFleet((rows) => rows.map((row, index) => (index === 0 ? { ...row, name: "web-orch", agentName: "web-orch", role: "orchestrator" } : row))) });
      const menu = page.getByRole("combobox", { name: "Orchestrator" });
      await menu.waitFor();
      await page.evaluate(() => { window.holdReply = true; });
      await menu.selectOption("web-orch");
      assert.deepEqual([await menu.isDisabled(), await menu.inputValue()], [true, "web-orch"], project);
      await page.evaluate(() => window.releaseReply?.());
      await page.locator("[data-orchestrator-state]").getByText("Not running").waitFor();
      assert.deepEqual([await menu.isDisabled(), await menu.inputValue()], [false, "web-orch"], project);
      await closeDashboardPage(page);
    }
  });
});

void test("CAI-6069: an in-flight row whose task waits for an event shows it, and other rows do not", () => {
  const detail = selected(webV1WorstCasePage);
  const issueRef = { connectionId: "linear-personal", externalId: "CAI-2024" };
  const task = detail.keel!.tasks[0]!.task;
  const keel = { ...detail.keel!, tasks: detail.keel!.tasks.map((entry) => (entry.task === task ? { ...entry, state: "in-flight", waitsFor: "three green nights" } as const : entry)) };
  const html = render({ ...detail, keel, taskMapping: [...detail.taskMapping, { task, issueRef }] });
  assert.match(row(html, "CAI-2024"), />Waits for: three green nights<\/span>$/u);
  assert.equal(html.split("Waits for:").length, 2);
});

void test("an in-flight row names the unread ticket its task comes after", () => {
  const detail = selected(webV1WorstCasePage);
  const issueRef = { connectionId: "linear-personal", externalId: "CAI-2024" };
  const task = detail.keel!.tasks[0]!.task;
  const afterUnread = [{ ticket: "PER-1", state: "not-read" as const }];
  const keel = { ...detail.keel!, tasks: detail.keel!.tasks.map((entry) => (entry.task === task ? { ...entry, state: "in-flight" as const, afterUnread } : entry)) };
  assert.match(row(render({ ...detail, keel, taskMapping: [...detail.taskMapping, { task, issueRef }] }), "CAI-2024"), />After PER-1 \(not read\)<\/span>$/u);
});

const urlSearch = (page: Page) => page.evaluate(() => (window.dashboardHistory!.location as unknown as Location).search);
/** The router drops a used ticket in a later step than the one that opens the panel. */
const ticketDropped = (page: Page) => page.waitForFunction(() => !(window.dashboardHistory!.location as unknown as Location).search.includes("ticket"));
const wide = { width: 1280, height: 800 };

/** Runs in the page: the host fails its next slice read, and each later summary carries a new Completed revision, as after a completion. */
function failNextSlice(): void {
  const host = window.realSizeHost!;
  host.troubleNext("oversize");
  const { answer } = host;
  host.answer = (message) => {
    const reply = answer(message);
    if (message.type !== "tracked-work.summary.get") return reply;
    return JSON.parse(JSON.stringify(reply).replaceAll("completed-revision-001", "completed-revision-002")) as typeof reply;
  };
}

void test("CAI-6188: the key in a row or its panel opens the ticket in its own project once, and choosing projects by hand afterwards opens nothing", ceiling, async () => {
  const sample = selected(trackedWorkSamplePage("antigravity"));
  const base = selected(webV1WorstCasePage).keel!.tasks[0]!;
  const ticket = { where: "tracked", identifier: "CAI-5301", itemId: "review-service", projectName: "Review", category: "started", workflowStateName: "In Progress", url: selected(webV1WorstCasePage).members![0]!.url } as const;
  const keel: NonNullable<ProjectDetail["keel"]> = { sections: [{ section: base.section, title: "Build" }], criticalPath: [], openCriticalPath: [], tasks: [{ ...base, task: "1.1", title: "Shared work", state: "in-flight", dependsOn: [], ticket }] };
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkDetail: { ...sample, keel } });
    const choose = async (project: string) => {
      await page.locator(`[data-project="${project}"].tracked-work-rail__project`).click();
      await page.locator(`.tracked-issues[data-project="${project}"]`).waitFor();
    };
    for (const place of [".tw-rows", "[role=dialog]"]) {
      for (const summary of [/^Other open issues/u, /^In flight/u, /Build/u]) await page.locator("summary").filter({ hasText: summary }).click();
      if (place !== ".tw-rows") await page.getByRole("button", { name: "Shared work" }).click();
      const key = page.locator(place).getByRole("button", { name: /CAI-5301/u });
      assert.equal(await key.count(), 1, place);
      await key.click();
      await page.getByRole("dialog", { name: "Review rounds on every fleet machine" }).waitFor();
      await ticketDropped(page);
      assert.match(await urlSearch(page), /project=review-service/u);
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await choose("antigravity");
    }
    await choose("review-service");
    assert.equal(await page.getByRole("dialog").count(), 0);
    await closeDashboardPage(page);
  });
});

void test("CAI-6188: a ticket in the URL opens from the summary or through the Completed slices, stays while membership is unread, and otherwise goes and opens nothing", ceiling, async () => {
  await withBrowser(async (browser) => {
    const paged = async (search: string) => {
      const page = await openDashboardPage(browser, wide, { realSize: "paged", route: `/tracked-work?${search}` });
      await ticketDropped(page);
      await page.locator(".tracked-issues").waitFor();
      const reads = await page.evaluate(() => window.realSizeHost?.asked ?? []);
      const titles = await page.getByRole("dialog").getByRole("heading", { level: 2 }).allInnerTexts();
      await closeDashboardPage(page);
      return { slices: reads.filter((read) => read.startsWith("completed")), title: titles[0]?.slice(0, 8) };
    };
    const [open, completed, absent, noProject, notKey] = await Promise.all([paged("project=web-v1&ticket=CAI-1000"), paged("project=web-v1&ticket=CAI-1060"),
      paged("project=web-v1&ticket=CAI-9"), paged("ticket=CAI-1000"), paged("project=web-v1&ticket=nonsense")]);
    assert.deepEqual([noProject, notKey], [{ slices: [], title: undefined }, { slices: [], title: undefined }]);
    assert.deepEqual(open, { slices: [], title: "Ship 0: " });
    assert.deepEqual(completed, { slices: ["completed first", "completed t1_50"], title: "Ship 60:" });
    assert.deepEqual([absent.slices.length, absent.title], [Math.ceil(1162 / 50), undefined]);
    // CAI-1001 is in the first slice, which fails once, so the list that loads after the refresh holds it.
    const failing = await openDashboardPage(browser, wide, { realSize: "paged", route: "/tracked-work?project=web-v1" });
    await failing.locator(".tracked-issues").waitFor();
    await failing.evaluate(failNextSlice);
    await failing.evaluate(() => window.dashboardHistory!.push("/tracked-work?project=web-v1&ticket=CAI-1001"));
    await failing.locator(".tw-more").filter({ hasText: "Retry" }).waitFor();
    await failing.evaluate(() => window.dispatchEvent(new Event("online")));
    await failing.locator(".tw-more").filter({ hasText: /^More$/u }).waitFor();
    assert.equal(await failing.getByRole("dialog").count(), 0, "a failed slice ends the lookup");
    await ticketDropped(failing);
    await closeDashboardPage(failing);
    for (const [project, words, kept] of [["muse", "Not read yet", true], ["ghost", "Project not found", false], ["tracker", "Too large to show", false]] as const) {
      const page = await openDashboardPage(browser, wide, { trackedWork: true, route: `/tracked-work?project=${project}&ticket=CAI-5412` });
      await page.getByText(words).first().waitFor();
      if (!kept) await ticketDropped(page);
      assert.deepEqual([(await urlSearch(page)).includes("ticket=CAI-5412"), await page.getByRole("dialog").count()], [kept, 0], project);
      await closeDashboardPage(page);
    }
  });
});

/** Settles the oldest held read, which must be the project's own. */
const settle = (page: Page, project: string | null, how: "answer" | "fail") => page.evaluate(async ([asked, outcome]) => {
  const read = window.heldReads?.shift();
  if (read?.project !== asked) throw new Error(`Held read is for ${String(read?.project)}`);
  await read[outcome]();
}, [project, how] as const);

void test("CAI-7088: each click marks its project at once over a loading line, only the last one's answer shows, a failure is said for it, and a project opened before shows at once", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work?project=antigravity" });
    const shown = () => page.evaluate(() => ({
      marked: document.querySelector("[aria-current=true][data-project]")?.getAttribute("data-project"),
      project: document.querySelector(".tracked-issues")?.getAttribute("data-project") ?? null,
      says: [...document.querySelectorAll("p[role=status]")].map((line) => line.textContent),
    }));
    const click = (project: string) => page.locator(`[data-project="${project}"].tracked-work-rail__project`).click();
    const loading = (marked: string) => ({ marked, project: null, says: ["Loading tracked work"] });
    await page.locator(".tracked-issues").waitFor();
    await page.evaluate(() => { window.heldReads = []; });
    await click("review-service");
    assert.deepEqual(await shown(), loading("review-service"));
    await click("muse");
    assert.deepEqual(await shown(), loading("muse"));
    await settle(page, "review-service", "answer");
    assert.deepEqual(await shown(), loading("muse"), "the first click's late answer");
    await settle(page, "muse", "fail");
    assert.deepEqual(await shown(), { marked: "muse", project: null, says: ["Could not read tracked work"] });
    await click("muse");
    assert.deepEqual(await shown(), loading("muse"), "a click on the failed project asks again");
    await settle(page, "muse", "answer");
    assert.deepEqual(await shown(), { marked: "muse", project: "muse", says: [] });
    await click("antigravity");
    assert.deepEqual(await shown(), { marked: "antigravity", project: "antigravity", says: [] }, "opened before");
    await settle(page, "antigravity", "fail");
    assert.deepEqual(await shown(), { marked: "antigravity", project: "antigravity", says: ["Could not read tracked work"] });
    await closeDashboardPage(page);
  });
});

void test("CAI-7088: an address without a project marks the rail's first row while it loads, also right after that row is removed", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work?project=antigravity" });
    const shown = () => page.evaluate(() => [document.querySelector("[aria-current=true][data-project]")?.getAttribute("data-project"), document.querySelector("p[role=status]")?.textContent]);
    await page.locator(".tracked-issues").waitFor();
    await page.evaluate(() => { window.heldReads = []; window.dashboardHistory!.push("/tracked-work"); });
    await page.waitForFunction(() => window.heldReads!.length > 0);
    assert.deepEqual(await shown(), ["tracker", "Loading tracked work"]);
    await settle(page, null, "answer");
    await page.getByRole("button", { name: "Remove Sample tracker" }).click();
    await page.getByRole("group", { name: "Remove Sample tracker" }).getByRole("button", { name: "Remove" }).click();
    await page.waitForFunction(() => window.heldReads!.length > 0);
    assert.deepEqual(await shown(), ["review-service", "Loading tracked work"]);
    await closeDashboardPage(page);
  });
});

void test("CAI-7359: removing an initiative from its summary leaves no selection in the address and keeps the project that stays", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work" });
    await page.getByRole("textbox", { name: "Linear project or initiative URL" }).fill(`${LINEAR_WEB_ORIGIN}/cairn/initiative/launch-a1b2c3d4e5f6`);
    await page.getByRole("button", { name: "Track", exact: true }).click();
    await page.locator("[data-initiative-head=launch]").click();
    await page.getByRole("button", { name: "Remove Launch 1.0" }).click();
    await page.getByRole("group", { name: "Remove Launch 1.0" }).getByRole("button", { name: "Remove" }).click();
    await page.locator("[data-project=launch-core]").waitFor({ state: "detached" });
    await page.locator(".tracked-work-initiative__name").waitFor({ state: "detached" });
    assert.deepEqual([...new URLSearchParams(await urlSearch(page))], []);
    assert.equal(await page.locator("[data-project=launch-web]").count(), 1);
    await closeDashboardPage(page);
  });
});

void test("CAI-7358: removing an initiative keeps a selected project that stays on the board in the address", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work" });
    await page.getByRole("textbox", { name: "Linear project or initiative URL" }).fill(`${LINEAR_WEB_ORIGIN}/cairn/initiative/launch-a1b2c3d4e5f6`);
    await page.getByRole("button", { name: "Track", exact: true }).click();
    await page.locator("[data-initiative-head=launch]").click();
    await page.getByRole("button", { name: "Remove Launch 1.0" }).click();
    await page.evaluate(() => { window.holdReply = true; });
    await page.getByRole("group", { name: "Remove Launch 1.0" }).getByRole("button", { name: "Remove" }).click();
    await page.waitForFunction(() => window.releaseReply !== undefined);
    // A project is chosen while the removal runs.
    await page.locator("[data-project=launch-web]").click();
    await page.locator(".tracked-work-initiative").waitFor({ state: "detached" });
    await page.evaluate(async () => { await window.releaseReply!(); });
    await page.locator("[data-project=launch-core]").waitFor({ state: "detached" });
    assert.deepEqual([...new URLSearchParams(await urlSearch(page))], [["project", "launch-web"]]);
    await closeDashboardPage(page);
  });
});

void test("CAI-7359: a folded initiative stays folded after a reload, and its head opens the summary and then a project", ceiling, async () => {
  await withBrowser(async (browser) => {
    const track = async (context?: { storageState: Awaited<ReturnType<BrowserContext["storageState"]>> }) => {
      const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work", trackedWorkDetail: { ...selected(trackedWorkSamplePage("antigravity")), itemId: "launch-web" }, ...(context === undefined ? {} : { context }) });
      await page.getByRole("textbox", { name: "Linear project or initiative URL" }).fill(`${LINEAR_WEB_ORIGIN}/cairn/initiative/launch-a1b2c3d4e5f6`);
      await page.getByRole("button", { name: "Track", exact: true }).click();
      await page.locator("[data-initiative-head=launch]").waitFor();
      return page;
    };
    const first = await track();
    await first.getByRole("button", { name: "collapse Launch 1.0" }).click();
    await first.locator("[data-project=launch-core]").waitFor({ state: "detached" });
    const stored = await first.evaluate(() => localStorage.getItem("tracked-work.initiative-folded.launch"));
    assert.equal(stored, "1");
    const storageState = await first.context().storageState();
    await closeDashboardPage(first);

    // A new page with the first one's storage, as after a reload.
    const again = await track({ storageState });
    assert.equal(await again.getByRole("button", { name: "expand Launch 1.0" }).count(), 1);
    assert.equal(await again.locator("[data-project=launch-core]").count(), 0);
    await again.locator("[data-initiative-head=launch]").click();
    await again.locator(".tracked-work-initiative").waitFor();
    assert.equal(new URLSearchParams(await urlSearch(again)).get("initiative"), "launch");
    await again.getByRole("button", { name: "expand Launch 1.0" }).click();
    await again.locator("[data-project=launch-core]").click();
    await again.locator(".tracked-work-initiative").waitFor({ state: "detached" });
    assert.deepEqual([...new URLSearchParams(await urlSearch(again))], [["project", "launch-core"]]);
    await again.locator("[data-initiative-head=launch]").click();
    await again.locator(".tracked-work-initiative").waitFor();
    await again.evaluate(() => { window.dashboardHistory!.back(); });
    await again.locator(".tracked-work-initiative").waitFor({ state: "detached" });
    assert.deepEqual([...new URLSearchParams(await urlSearch(again))], [["project", "launch-core"]]);
    // Folded over the project the address names, the head carries the selection's mark.
    await again.getByRole("button", { name: "collapse Launch 1.0" }).click();
    assert.equal(await again.locator("[data-initiative-head=launch]").getAttribute("aria-current"), null);
    await again.evaluate(() => { window.dashboardHistory!.push("/tracked-work?project=launch-web"); });
    await again.getByRole("tab").first().waitFor();
    assert.equal(await again.locator("[data-initiative-head=launch]").getAttribute("aria-current"), "true");
    await closeDashboardPage(again);
  });
});

void test("CAI-7359: a selected initiative says once that a read is running, and then that it failed", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work?project=tracker" });
    await page.getByRole("textbox", { name: "Linear project or initiative URL" }).fill(`${LINEAR_WEB_ORIGIN}/cairn/initiative/launch-a1b2c3d4e5f6`);
    await page.getByRole("button", { name: "Track", exact: true }).click();
    await page.locator("[data-initiative-head=launch]").waitFor();
    const said = () => page.evaluate(() => [...document.querySelectorAll("p.tracked-work__empty[role=status]")].map((line) => line.textContent));
    await page.evaluate(() => { window.heldReads = []; });
    await page.locator("[data-initiative-head=launch]").click();
    await page.waitForFunction(() => window.heldReads!.length > 0);
    assert.deepEqual(await said(), ["Loading tracked work"]);
    await settle(page, null, "fail");
    assert.deepEqual(await said(), ["Could not read tracked work"]);
    await closeDashboardPage(page);
  });
});

void test("CAI-7088: a ticket from a link waits while its project shows kept content, through a failed read too, and opens with the answer", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { trackedWork: true, route: "/tracked-work?project=review-service" });
    await page.locator('.tracked-issues[data-project="review-service"]').waitFor();
    await page.locator('[data-project="antigravity"].tracked-work-rail__project').click();
    await page.locator('.tracked-issues[data-project="antigravity"]').waitFor();
    await page.evaluate(() => { window.heldReads = []; window.dashboardHistory!.push("/tracked-work?project=review-service&ticket=CAI-5301"); });
    await page.waitForFunction(() => window.heldReads!.length > 0);
    const waiting = async () => [await page.locator('.tracked-issues[data-project="review-service"]').count(), await page.getByRole("dialog").count(), (await urlSearch(page)).includes("ticket=CAI-5301")];
    assert.deepEqual(await waiting(), [1, 0, true], "kept content, its read in flight");
    await settle(page, "review-service", "fail");
    assert.deepEqual(await waiting(), [1, 0, true], "after a failed read");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(() => window.heldReads!.length > 0);
    await settle(page, "review-service", "answer");
    await page.getByRole("dialog", { name: "Review rounds on every fleet machine" }).waitFor();
    await closeDashboardPage(page);
  });
});

void test("CAI-7088: an open list offers nothing to press from a failed read until the project's read answers", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, wide, { realSize: "paged", route: "/tracked-work?project=web-v1" });
    await page.locator("summary").filter({ hasText: /^Completed issues/u }).click();
    const more = page.locator(".tw-more").filter({ hasText: /^More$/u });
    await more.waitFor();
    await page.evaluate(() => { window.heldReads = []; window.dispatchEvent(new Event("online")); });
    await page.waitForFunction(() => window.heldReads!.length > 0);
    await settle(page, "web-v1", "fail");
    assert.equal(await more.count(), 0, "after the failed read");
    await page.locator('[data-project="web-v1"].tracked-work-rail__project').click();
    await page.getByText("Could not read tracked work").waitFor({ state: "detached" });
    assert.equal(await more.count(), 0, "while it is read again");
    await settle(page, "web-v1", "answer");
    await more.waitFor();
    await closeDashboardPage(page);
  });
});

void test("CAI-6971: the Next steps tab says why it has no rows, and lists each entry and each step as the host saw it", () => {
  const list: BoardList = {
    readAt: "T9", unreadable: ["limit"], skipped: [], stops: [], damaged: ["CAI-9"], damagedLeftOut: 1,
    projects: [
      { itemId: "muse", name: "Muse", named: true, recordedMs: 3_600_000, recordedPercent: 0, leftOut: 2, entries: [
        { ticket: null, kind: "stop", name: "plan-not-read", action: "read-plan", since: "T1" },
        { ticket: "CAI-1", kind: "step", name: "start-build", action: null, since: "T2" },
      ] },
      { itemId: "nova", name: "Nova", named: false, overLimit: false },
      { itemId: "late", name: "Late", named: false, overLimit: true },
    ],
    after: { leftOut: 3, damaged: 1, damagedCommits: 2, note: "Note.", steps: [
      { ticket: "CAI-1", step: "start-build", about: "", firstSeen: "T2", until: null, untilAtLatest: false, seen: [], notRead: [{ source: "lanes", on: "m2", lastRead: "T3" }] },
      { ticket: "CAI-2", step: "clean-up", about: "head abc", firstSeen: "T4", until: "T5", untilAtLatest: true, seen: [{ at: "T6", what: "merged", about: "abc" }], notRead: [] },
    ] },
  };
  const [muse] = list.projects;
  assert.ok(muse?.named && list.after !== "not-read" && list.after !== undefined);
  const step = list.after.steps[1]!;
  const blocked = [{ group: "broken", types: [{ type: "lane-blocked", count: 4 }] }];
  const sentences = (found: boolean, recordedMs: number, recordedPercent: number, change: Partial<BoardList> = {}, leftOut = 0, failed = false) => {
    const input: BoardList = { ...list, unreadable: [], damaged: [], damagedLeftOut: 0, stops: found ? blocked : [{ group: "broken", types: [] }],
      projects: [{ ...muse, recordedMs, recordedPercent, leftOut, entries: [] }],
      after: { leftOut, damaged: 0, damagedCommits: 0, note: "Note.", steps: found ? [step] : [] }, ...change };
    const shown = boardTabView(input, "muse", String, failed);
    assert.ok(shown.after !== null && shown.after !== "not-read");
    return [boardStopsText(input, failed)!.line, shown.empty, shown.after.summary ?? shown.after.leftOut[0] ?? null];
  };
  assert.deepEqual(sentences(false, 60_000, 0), ["Stops, 7 days: none seen (under 1% recorded)", "No open step or stop recorded (under 1% recorded)", "No step recorded (under 1% recorded)"],
    "one minute recorded of seven days, nothing found");
  const one = { ...list, unreadable: [], damaged: [], damagedLeftOut: 0, stops: [], projects: [{ ...muse, recordedMs: 1, recordedPercent: 100, leftOut: 0, entries: [] }],
    after: { leftOut: 0, damaged: 0, damagedCommits: 0, note: "Note.", steps: [] } };
  const tab = (change: Partial<BoardList>, failed: boolean) => {
    const shown = boardTabView({ ...one, ...change }, "muse", String, failed);
    assert.ok(shown.after !== null && shown.after !== "not-read");
    return { ...shown, after: shown.after };
  };
  const waits = [{ group: "waits", types: [{ type: "waits-for-task", count: 99 }] }];
  const many = [{ group: "broken", types: ["a", "b", "c", "d"].map((type, index) => ({ type, count: 5 - index })) }];
  assert.deepEqual({
    "waits only": boardStopsText({ ...one, stops: waits }, false)?.line,
    "a fourth type": boardStopsText({ ...one, stops: many }, false)?.line,
    "a failed refresh": boardStopsText({ ...one, stops: waits }, true)?.line,
    "a project left the board": boardStopsText({ ...one, skipped: ["gone"] }, false)?.line,
    "only projects over the limit": boardStopsText({ ...one, projects: [{ itemId: "late", name: "Late", named: false, overLimit: true }] }, false)?.line,
    "nothing seen, read failed": tab({ after: { ...one.after, steps: [{ ...step, seen: [] }] } }, true).after.steps[0]!.seen[0],
    "damaged entries under the steps": tab({ damaged: ["CAI-9"], damagedLeftOut: 1 }, false).after.summary,
    "no rows but some left out": tab({ projects: [{ ...one.projects[0]!, leftOut: 3 }] }, false).empty,
    "entries left out of a list, and no stop": (() => {
      const cut = { projects: [{ ...one.projects[0]!, leftOut: 3 }], stops: ["decision", "broken", "waits"].map((group) => ({ group, types: [] })) };
      const stops = boardStopsText({ ...one, ...cut }, false)!;
      return [stops.line, ...stops.detail!.slice(0, 3), tab(cut, false).empty];
    })(),
    "one of two with nothing recorded": boardStopsText({ ...one, projects: [...one.projects, { ...muse, itemId: "nova", name: "Nova", recordedMs: 0, recordedPercent: 0, leftOut: 0, entries: [] }] }, false)?.line,
    "nothing seen, commits unreadable": tab({ after: { ...one.after, damagedCommits: 2, steps: [{ ...step, seen: [] }] } }, false).after.steps[0]!.seen[0],
  }, {
    "waits only": "Stops, 7 days: 99 waits (100% recorded)",
    "a fourth type": "Stops, 7 days: a 5, b 4, c 3, 2 other (100% recorded)",
    "a failed refresh": "Stops, 7 days: 99 waits (100% recorded, last read failed)",
    "a project left the board": "Stops, 7 days: none seen (100% recorded, 1 no longer on the board)",
    "only projects over the limit": "Stops, 7 days: none seen (nothing recorded yet, 1 over the limit)",
    "nothing seen, read failed": "Nothing new seen (in what Harborwall stored, last read failed)",
    "damaged entries under the steps": "No step recorded (100% recorded, 2 cannot be read)",
    "no rows but some left out": "No open step or stop shown (100% recorded, 3 left out)",
    "entries left out of a list, and no stop": [
      "Stops, 7 days: none seen (100% recorded)",
      "Needs a decision: none seen (100% recorded)",
      "Broken: none seen (100% recorded)",
      "Waits: none seen (100% recorded)",
      "No open step or stop shown (100% recorded, 3 left out)",
    ],
    "one of two with nothing recorded": "Stops, 7 days: none seen (under 1% recorded, 1 with nothing recorded yet)",
    "nothing seen, commits unreadable": "Nothing new seen (in what Harborwall stored, 2 cannot be read)",
  });
  // For each: what the tab's empty sentence and the steps' sentence stand on.
  const rows: readonly (readonly [string, Parameters<typeof sentences> extends [boolean, ...infer Rest] ? Rest : never, string, string])[] = [
    ["never recorded", [0, 0], "nothing recorded yet", "nothing recorded yet"],
    ["1%", [1, 1], "1% recorded", "1% recorded"],
    ["100%", [1, 100], "100% recorded", "100% recorded"],
    ["damaged", [1, 100, { damaged: ["CAI-9"], damagedLeftOut: 1 }], "100% recorded, 2 cannot be read", "100% recorded, 2 cannot be read"],
    ["failed read", [1, 100, {}, 0, true], "100% recorded, last read failed", "100% recorded, last read failed"],
    ["a field fell back", [1, 100, { unreadable: ["limit"] }], "100% recorded, setting fell back", "100% recorded, setting fell back"],
  ];
  for (const [name, basis, empty, after] of rows) {
    const failed = basis[4] === true;
    const nothing = sentences(false, ...basis).slice(1);
    assert.deepEqual(nothing, [failed ? null : `No open step or stop recorded (${empty})`, failed ? null : `No step recorded (${after})`], `${name}, nothing found`);
    const some = sentences(true, ...basis)[2];
    assert.equal(some, `1 step shown (${after})`, `${name}, something found`);
    for (const line of [...nothing, some]) if (line !== null) assert.doesNotMatch(line, /(?:^|: )(?:none|0)[^(]*$/u, name);
  }
  const fellBack = "Board setting fields that fell back: limit";
  const view = boardTabView(list, "muse", (time) => time, false);
  assert.deepEqual(view.notes, [fellBack, "Recorded 1 h of the last 7 days (0%)", "2 more left out", "Entries that cannot be read: CAI-9 and 1 more"]);
  assert.deepEqual(view.rows?.map(({ ticket, what, clear, since }) => [ticket, what, clear, since]), [
    [null, "Stop: Plan not read", "To clear: Get the plan read again", "since T1"],
    ["CAI-1", "Step: Start the build", null, "since T2"],
  ]);
  assert.ok(view.after !== null && view.after !== "not-read");
  assert.deepEqual([view.after.summary, view.after.note, view.after.leftOut], ["2 steps shown (under 1% recorded, 5 cannot be read, 3 left out, 1 over the limit, setting fell back)", "Note.", ["3 more steps left out", "Recorded steps that cannot be read: 1", "Commits that cannot be read: 2"]]);
  assert.deepEqual(view.after.steps.map(({ ticket, what, seen, notRead }) => [ticket, what, seen, notRead]), [
    ["CAI-1", "Start the build, first seen T2, until now", ["Nothing new seen (1 source not read, 5 cannot be read)"], ["Lanes of m2 not read since T3"]],
    ["CAI-2", "Clean up after the merge (head abc), first seen T4, until T5 at the latest", ["T6  Merged: abc"], []],
  ]);
  assert.equal(boardTabView({ ...list, unreadable: ["projects"] }, "muse", String, false).retry, true);
  assert.equal(boardTabView({ ...list, after: "not-read" }, "muse", String, false).after, "not-read");
  assert.equal(boardTabView({ ...list, after: undefined }, "muse", String, false).after, null);
  for (const [itemId, change, line] of [["nova", {}, "The board setting does not name this project"], ["late", {}, "Over the limit"],
    ["gone", {}, "Project not in the board's answer"], ["muse", { unreadable: ["projects"] as string[] }, "Named projects not read"]] as const) {
    const none = boardTabView({ ...list, ...change }, itemId, String, false);
    assert.deepEqual([none.notes.at(-1), none.rows, none.after], [line, null, null], line);
  }
});

void test("a next step row says who works on each open pull request, and never calls an unread one No lane", () => {
  const agents = (state: string, pullRequest: string, ...names: readonly (readonly [string, string?])[]) =>
    ({ pullRequest, state, agents: names.map(([name, ticket]) => ({ name, node: "m1", ...ticket === undefined ? {} : { ticket } })) });
  const lines = (...pullRequests: ReturnType<typeof agents>[]) => rowOf("no-lane", "start-fix-lane", ...pullRequests);
  const rowOf = (name: string, action: string, ...pullRequests: ReturnType<typeof agents>[]) => boardTabView({ readAt: "T", unreadable: [], skipped: [], stops: [], damaged: [], damagedLeftOut: 0, projects: [
    { itemId: "muse", name: "Muse", named: true, recordedMs: 1, recordedPercent: 1, leftOut: 0, entries: [{ ticket: "CAI-1", kind: "stop", name, action, since: "T1", pullRequests }] }] }, "muse", String, false)
    .rows!.flatMap(({ what, clear, workers }) => [what, clear, ...workers]);
  assert.deepEqual(lines(agents("nobody", "o/r#7")), ["Stop: No lane", "To clear: Name or start an agent"]);
  assert.deepEqual(rowOf("draft", "mark-ready-or-close", agents("nobody", "o/r#7")).at(-1), "No lane");
  assert.deepEqual(lines(agents("worker", "o/r#7", ["builder", "CAI-2"]), agents("orchestrator", "o/r#8", ["boss"]), agents("not-known", "o/r#9")).slice(2),
    ["#7: Lane builder (CAI-2)", "#8: Orchestrator boss", "#9: Lane not known"]);
});
