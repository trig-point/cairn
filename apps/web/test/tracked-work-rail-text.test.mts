import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LINEAR_WEB_ORIGIN } from "@cairn/contract";
import { chromium } from "playwright";
import type { BoardList, RailEntry, TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage } from "@cairn/contract/tracked-work-page/testing";
import { failedReadText } from "@cairn/contract/tracked-work-page";

import type { TrackedWorkPageView as TrackedWorkPageViewComponent } from "../src/app/pages/TrackedWorkPage.tsx";
import { boardStopsText } from "../src/features/tracked-work/boardList.ts";
import { INITIATIVE_STATE_ORDER, initiativeReading, initiatives, partitionDoneProjects, readyNote } from "../src/features/tracked-work/initiativeModel.ts";
import type { InitiativeSummary as InitiativeSummaryComponent } from "../src/features/tracked-work/InitiativeSummary.tsx";
import { effectiveWorkflow, noteText, notReportingText, ORCHESTRATOR_STATE_TEXT, orchestratorText, SAVE_TEXT, statusText, workflowDraftValue, workflowSourceText } from "../src/features/tracked-work/railText.ts";
import type { SourceIndicators as SourceIndicatorsComponent } from "../src/features/tracked-work/SourceIndicators.tsx";
import type { ProjectRail as ProjectRailComponent } from "../src/features/tracked-work/ProjectRail.tsx";
import type { LinearPausedLines as LinearPausedLinesComponent, NumberLines as NumberLinesComponent } from "../src/features/tracked-work/NotReportingLines.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

interface DoneRailHarnessModules {
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
  readonly createRoot: (container: HTMLElement) => { render: (children: unknown) => void };
}

interface DoneRailWindowState {
  readonly selected: string[];
  readonly renderDoneRail: (selectedId: string | null) => void;
}

declare global {
  interface Window {
    doneRail: DoneRailWindowState;
  }
}

let ProjectRail!: typeof ProjectRailComponent;
let InitiativeSummary!: typeof InitiativeSummaryComponent;
let LinearPausedLines!: typeof LinearPausedLinesComponent;
let NumberLines!: typeof NumberLinesComponent;
before(async () => {
  [{ ProjectRail }, { LinearPausedLines, NumberLines }, { InitiativeSummary }] = await loadWebSsrModules(["/src/features/tracked-work/ProjectRail.tsx", "/src/features/tracked-work/NotReportingLines.tsx", "/src/features/tracked-work/InitiativeSummary.tsx"]) as [{ ProjectRail: typeof ProjectRailComponent }, { LinearPausedLines: typeof LinearPausedLinesComponent; NumberLines: typeof NumberLinesComponent }, { InitiativeSummary: typeof InitiativeSummaryComponent }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

void test("CAI-5415: every read and note code has its own line, written out", () => {
  const issue = { connectionId: "linear", externalId: "issue-uuid-1" };
  const name = () => "CAI-1";
  assert.deepEqual((["project", "membership", "keel"] as const).map((read) => failedReadText({ read, subject: read === "keel" ? "tracked-work-items" : null, failure: "timeout" })),
    ["Project not read: timeout", "Issue list not read: timeout", "Keel tracked-work-items not read: timeout"]);
  assert.equal(failedReadText({ read: "project", subject: "Other work", failure: null }), "Project Other work not read yet");
  assert.equal(failedReadText({ read: "checks", subject: "example-org/app#7", failure: "workflow runs http-403" }), "Checks for example-org/app#7 not read: workflow runs http-403");
  assert.deepEqual([
    noteText({ code: "review-state-not-set", subject: issue }, name),
    noteText({ code: "keel-check-unavailable", read: "membership", reason: "stale", failure: null }, name),
    noteText({ code: "keel-check-unavailable", read: "keel", reason: "failed", failure: "keel-rejected:duplicate" }, name),
    noteText({ code: "task-without-ticket", task: "1.3" }, name),
    noteText({ code: "keel-ticket-not-member", task: "1.4", ticket: "CAI-9" }, name),
    noteText({ code: "task-state-disagrees", task: "1.2", subject: issue, checked: true }, name),
    noteText({ code: "task-state-disagrees", task: "1.2", subject: issue, checked: false }, name),
    noteText({ code: "dependency-disagrees", task: "1.2", ticket: "CAI-2", blocker: "CAI-1", planHasReverse: false }, name),
    noteText({ code: "dependency-disagrees", task: "1.2", ticket: "CAI-2", blocker: "CAI-1", planHasReverse: true }, name),
  ], [
    "Review state not set for CAI-1", "Keel check skipped: issue list out of date", "Keel check skipped: keel not read: keel-rejected:duplicate",
    "Task 1.3 has no ticket", "Task 1.4 names CAI-9, not a project issue", "Task 1.2 is ticked but CAI-1 is not done",
    "Task 1.2 is not ticked but CAI-1 is closed", "CAI-1 blocks CAI-2 only in Linear", "CAI-1 blocks CAI-2 in Linear, the plan has the reverse",
  ]);
});

void test("a ticket wait missing from the plan names the task and ticket", () => {
  const subject = { connectionId: "linear", externalId: "issue-uuid-1" };
  assert.equal(noteText({ code: "wait-missing-from-keel", task: "1.2", subject, ticket: "CAI-1" }, () => "CAI-1"), "Task 1.2 omits CAI-1's wait");
});

void test("a cross-project missing wait shows the ticket key instead of its UUID", () => {
  const subject = { connectionId: "linear", externalId: "uuid-from-linear" };
  assert.equal(noteText({ code: "wait-missing-from-keel", task: "1.2", subject, ticket: "CAI-9" }, (ref) => ref.externalId), "Task 1.2 omits CAI-9's wait");
});

void test("a trigger-gated ticket note points to Known issues", () => {
  const subject = { connectionId: "linear", externalId: "uuid-from-linear" };
  assert.equal(noteText({ code: "wait-missing-from-keel", task: "1.2", subject, ticket: "CAI-9", trigger: true }, (ref) => ref.externalId),
    "Task 1.2 (CAI-9) is trigger-gated and belongs in Known issues");
});

void test("CAI-5693: each reason code has its own text, written out pair by pair", () => {
  assert.equal(notReportingText("offline"), "Offline. Start the machine or its Harborwall connector.");
  assert.equal(notReportingText("never-connected"), "Never connected. Finish setup on this machine.");
  assert.equal(notReportingText("connector-too-old"), "Harborwall is too old here to report lanes. Update Harborwall on this machine.");
  assert.equal(notReportingText("roster-not-sent"), "Has not sent its lane list. If this lasts, check Herdr and Harborwall there.");
  assert.equal(notReportingText("roster-stale"), "Lane list is out of date. Check the machine's connection.");
  assert.equal(notReportingText("host-not-set-up"), "This host has no connector set up.");
});

void test("a Blocked project shows its reason, its need-you count and the machines not connected", () => {
  const shown = (status: Parameters<typeof statusText>[0]) => { const { word, detail } = statusText(status); return [word, detail]; };
  assert.deepEqual(shown({ word: "blocked", reason: "Waits for CAI-50" }), ["Blocked", "Waits for CAI-50"]);
  assert.deepEqual(shown({ word: "blocked", reason: "Waiting on you", needYou: 1, notConnected: ["laptop", "studio"] }), ["Blocked", "Waiting on you · 1 needs you · laptop, studio not connected"]);
});

void test("CAI-8032: an idle project shows its reason and counts, and a ready one shows Ready to deploy", () => {
  const shown = (status: Parameters<typeof statusText>[0]) => { const { word, tone, detail } = statusText(status); return [word, tone, detail]; };
  assert.deepEqual(shown({ word: "idle", reason: "In review with no lane or open PR" }), ["Idle", "tone-caution", "In review with no lane or open PR"]);
  assert.deepEqual(shown({ word: "idle", reason: "Ready tickets waiting for a lane", blocked: 2, needYou: 1, notConnected: ["studio"] }),
    ["Idle", "tone-caution", "Ready tickets waiting for a lane · 2 blocked · 1 needs you · studio not connected"]);
  assert.deepEqual(shown({ word: "ready-to-deploy" }), ["Ready to deploy", "tone-ok", null]);
  assert.deepEqual(shown({ word: "ready-to-deploy", needYou: 2 }), ["Ready to deploy", "tone-ok", "2 need you"]);
});

void test("the page shows one line for each connection Linear has paused, and none otherwise", () => {
  const lines = (connections: readonly string[] | undefined) => [...renderToStaticMarkup(createElement(LinearPausedLines, { connections: connections === undefined ? undefined : [...connections] }))
    .matchAll(/<li[^>]*>(.*?)<\/li>/gu)].map(([, body]) => body!.replace(/<[^>]*>/gu, ""));
  assert.deepEqual([lines(["personal", "work"]), lines(undefined)], [["personal Linear updates paused", "work Linear updates paused"], []]);
});

void test("a number above the projects opens to its detail, and none leaves no list", () => {
  const openToMerge = { state: "too-few", measured: 4, total: 5, noOpeningTime: 1, timesNotKnown: 0, noAccess: 0, notRead: 0, incomplete: false, oldestReadAt: "2026-12-25T18:06:00.000Z" } as const;
  const reviewTokens = { state: "too-few", measured: 4, total: 5, repositoryNotKnown: 0, noRound: 1, noCounts: 0, noPool: 0, notRead: 0, runsCounted: 9, runs: 9, unnamedRounds: 0, mergeNoAccess: 0, mergeNotRead: 0, incomplete: false, readAt: "2026-12-25T18:06:00.000Z" } as const;
  const markup = (numbers: Parameters<typeof NumberLinesComponent>[0]["numbers"]) => renderToStaticMarkup(createElement(NumberLines, { numbers }));
  assert.deepEqual([...markup({ openToMerge, reviewTokens }).matchAll(/<summary>(.*?)<\/summary>(.*?)<\/details>/gu)].flatMap((found) => found.slice(1)), ["Opening to merge: too few to tell (4 of 5)",
    "Last 7 days, pull requests linked to a ticket. Left out: 1 with no opening time. Oldest read Dec 25, 1:06 PM ET",
    "Review tokens: too few to tell (4 of 5)", "Last 7 days, merged pull requests linked to a ticket. Left out: 1 with no review round. Counted 9 of 9 seat runs. Not counted: the judge, Claude&#x27;s cache writes, seats without a meter. Read Dec 25, 1:06 PM ET"]);
  assert.equal(markup(undefined), "");
});

void test("CAI-5428: the rail shows a stored name with its state or machine, and the lanes' orchestrator only when none is stored", () => {
  const boss = { agentId: "a1", name: "boss", node: "mini" };
  const named = (state: "ambiguous" | "unknown" | "not-running") => orchestratorText({ orchestrator: null, namedOrchestrator: { name: "providers-orch", state } });
  assert.deepEqual([named("ambiguous"), named("unknown"), named("not-running")],
    ["providers-orch · More than one running", "providers-orch · Status unknown", "providers-orch · Not running"]);
  assert.equal(orchestratorText({ orchestrator: boss, namedOrchestrator: { name: "boss", state: "running" } }), "boss · mini");
  assert.deepEqual([orchestratorText({ orchestrator: boss }), orchestratorText({ orchestrator: null })], ["boss (from lanes) · mini", "No orchestrator"]);
});

void test("CAI-5428: the page's orchestrator state and save tables hold exactly these words", () => {
  assert.deepEqual(ORCHESTRATOR_STATE_TEXT, { ambiguous: "More than one running", unknown: "Status unknown", "not-running": "Not running" });
  assert.deepEqual(SAVE_TEXT, { refused: "Could not save", unknown: "Not known if saved", "saved-role-missing": "Saved, but its role isn't Orchestrator" });
});

void test("CAI-5523: a rail entry names its Linear workspace only while the rail holds two", () => {
  const page = trackedWorkSamplePage();
  const sample = page.rail[0] ?? assert.fail("the sample has a rail");
  const entry = (itemId: string, workspace: string | null) => ({
    ...sample, itemId,
    project: workspace === null ? null : { name: itemId, url: `${LINEAR_WEB_ORIGIN}/${workspace}/project/${itemId}-0123456789ab` },
  });
  const labels = (...rail: ReturnType<typeof entry>[]) => {
    const markup = renderToStaticMarkup(createElement(ProjectRail, { page: { ...page, rail }, selectedId: null, onSelect: () => {} }));
    return [...markup.matchAll(/<button[^>]*data-project="([^"]*)"[^>]*>(.*?)<\/button>/gu)]
      .map(([, itemId, body]) => [itemId, /title="([^"]*)">\1</u.exec(body ?? "")?.[1] ?? null]);
  };
  assert.deepEqual(labels(entry("alpha", "acme"), entry("beta", "globex"), entry("gamma", null)), [["alpha", "acme"], ["beta", "globex"], ["gamma", null]]);
  assert.deepEqual(labels(entry("alpha", "acme"), entry("beta", "acme")), [["alpha", null], ["beta", null]]);
  assert.deepEqual(labels(entry("alpha", "acme"), entry("gamma", null)), [["alpha", null], ["gamma", null]]);
});

void test("a project's row counts its waiting tickets with the oldest time, and keeps cannot tell and none apart", () => {
  const page = trackedWorkSamplePage();
  const sample = page.rail[0] ?? assert.fail("the sample has a rail");
  const lines = (readyWaits: typeof sample.readyWaits) => renderToStaticMarkup(createElement(ProjectRail, { page: { ...page, rail: [{ ...sample, readyWaits }] }, selectedId: null, onSelect: () => {} }))
    .replace(/<[^>]+>/gu, "\n").split("\n").filter((line) => /ready, no lane|Cannot tell|not connected/u.test(line));
  assert.deepEqual(lines({ waiting: 3, longestSince: "2026-12-22T12:00:00.000Z", cannotTell: 2, notConnected: ["mini", "win"], judged: "yes" }),
    ["3 ready, no lane, oldest seen Dec 22, 7:00 AM ET", "Cannot tell if waiting: 2 tickets", "mini, win not connected"]);
  assert.deepEqual(lines({ waiting: 0, longestSince: null, cannotTell: 1, notConnected: [], judged: "yes" }), ["Cannot tell if waiting: 1 ticket"]);
  const none = { waiting: 0, longestSince: null, cannotTell: 0, notConnected: [] };
  assert.deepEqual(lines({ ...none, judged: "readiness-not-confirmed" }), ["Cannot tell if tickets wait: plan or tickets not up to date"]);
  assert.deepEqual(lines({ ...none, waiting: 1, longestSince: "2026-12-22T12:00:00.000Z", judged: "readiness-not-confirmed" }),
    ["1 ready, no lane, oldest seen Dec 22, 7:00 AM ET", "Cannot tell if other tickets wait: plan or tickets not up to date"]);
  assert.deepEqual([lines({ ...none, judged: "yes" }), lines({ ...none, judged: "no-plan" }), lines(undefined)], [[], [], []]);
});

void test("CAI-7813: a failed stops refresh marks folded Numbers while keeping the last reading", () => {
  const list: BoardList = {
    readAt: "2026-12-25T18:06:00.000Z", unreadable: [], skipped: [], damaged: [], damagedLeftOut: 0, stops: [],
    projects: [{ itemId: "muse", name: "Muse", named: true, recordedMs: 1, recordedPercent: 100, entries: [], leftOut: 0 }],
  };
  const reading = boardStopsText(list, true)!;
  const markup = renderToStaticMarkup(createElement(NumberLines, { numbers: undefined, stops: { ...reading, detail: reading.detail?.join(" ") } }));
  assert.match(markup, /aria-expanded="false"[^>]*>Numbers, 1 incomplete</u);
  assert.match(markup, /<summary>Stops, 7 days: none seen \(100% recorded, last read failed\)<\/summary>/u);
  assert.equal(boardStopsText(list, false)?.notRead, undefined);
  assert.equal(boardStopsText({ ...list, projects: [] }, true)?.notRead, true);
});

void test("CAI-6971: the closed stops line is written out for every mix of stops, reading and gap", () => {
  const muse: BoardList["projects"][number] = { itemId: "muse", name: "Muse", named: true, recordedMs: 1, recordedPercent: 100, entries: [], leftOut: 0 };
  const list: BoardList = { readAt: "2026-12-25T18:06:00.000Z", unreadable: [], skipped: [], damaged: [], damagedLeftOut: 0, projects: [muse], stops: [] };
  const waits = [{ group: "waits", types: [{ type: "waits-for-task", count: 99 }] }];
  const broken = [{ group: "broken", types: [{ type: "lane-blocked", count: 4 }] }];
  const both = [...waits, ...broken];
  const skipped = { skipped: ["gone"] };
  const over = { projects: [muse, { itemId: "late", name: "Late", named: false, overLimit: true }] } satisfies Partial<BoardList>;
  const damaged = { damaged: ["CAI-9"] };
  const rows: readonly (readonly [BoardList["stops"], boolean, Partial<BoardList>, string])[] = [
    [waits, false, {}, "99 waits (100% recorded)"],
    [waits, false, skipped, "99 waits (100% recorded, 1 no longer on the board)"],
    [waits, false, over, "99 waits (100% recorded, 1 over the limit)"],
    [waits, false, damaged, "99 waits (100% recorded, 1 cannot be read)"],
    [waits, true, {}, "99 waits (100% recorded, last read failed)"],
    [waits, true, skipped, "99 waits (100% recorded, 1 no longer on the board, last read failed)"],
    [waits, true, over, "99 waits (100% recorded, 1 over the limit, last read failed)"],
    [waits, true, damaged, "99 waits (100% recorded, 1 cannot be read, last read failed)"],
    [broken, false, {}, "Lane is blocked 4 (100% recorded)"],
    [broken, false, skipped, "Lane is blocked 4 (100% recorded, 1 no longer on the board)"],
    [broken, false, over, "Lane is blocked 4 (100% recorded, 1 over the limit)"],
    [broken, false, damaged, "Lane is blocked 4 (100% recorded, 1 cannot be read)"],
    [broken, true, {}, "Lane is blocked 4 (100% recorded, last read failed)"],
    [broken, true, skipped, "Lane is blocked 4 (100% recorded, 1 no longer on the board, last read failed)"],
    [broken, true, over, "Lane is blocked 4 (100% recorded, 1 over the limit, last read failed)"],
    [broken, true, damaged, "Lane is blocked 4 (100% recorded, 1 cannot be read, last read failed)"],
    [both, false, {}, "Lane is blocked 4, 99 waits (100% recorded)"],
    [both, false, skipped, "Lane is blocked 4, 99 waits (100% recorded, 1 no longer on the board)"],
    [both, false, over, "Lane is blocked 4, 99 waits (100% recorded, 1 over the limit)"],
    [both, false, damaged, "Lane is blocked 4, 99 waits (100% recorded, 1 cannot be read)"],
    [both, true, {}, "Lane is blocked 4, 99 waits (100% recorded, last read failed)"],
    [both, true, skipped, "Lane is blocked 4, 99 waits (100% recorded, 1 no longer on the board, last read failed)"],
    [both, true, over, "Lane is blocked 4, 99 waits (100% recorded, 1 over the limit, last read failed)"],
    [both, true, damaged, "Lane is blocked 4, 99 waits (100% recorded, 1 cannot be read, last read failed)"],
    [[], false, {}, "none seen (100% recorded)"],
    [[], false, skipped, "none seen (100% recorded, 1 no longer on the board)"],
    [[], false, over, "none seen (100% recorded, 1 over the limit)"],
    [[], false, damaged, "none seen (100% recorded, 1 cannot be read)"],
    [[], true, {}, "none seen (100% recorded, last read failed)"],
    [[], true, skipped, "none seen (100% recorded, 1 no longer on the board, last read failed)"],
    [[], true, over, "none seen (100% recorded, 1 over the limit, last read failed)"],
    [[], true, damaged, "none seen (100% recorded, 1 cannot be read, last read failed)"],
  ];
  assert.deepEqual(rows.map(([stops, failed, change]) => boardStopsText({ ...list, stops, ...change }, failed)?.line), rows.map((row) => `Stops, 7 days: ${row[3]}`));
  const notRead = { line: "Stops, 7 days: not read", detail: null, notRead: true as const };
  assert.deepEqual([boardStopsText(null, true), boardStopsText({ ...list, unreadable: ["projects"], projects: [] }, false), boardStopsText(null, false),
    boardStopsText({ ...list, projects: [{ itemId: "muse", name: "Muse", named: false, overLimit: false }] }, false)], [notRead, notRead, null, null]);
  assert.deepEqual(boardStopsText({ ...list, stops: both, ...skipped }, false)?.detail,
    ["Waits: Waits for an earlier task 99 (100% recorded, 1 no longer on the board)", "Broken: Lane is blocked 4 (100% recorded, 1 no longer on the board)",
      "Muse: Recorded 0 min of the last 7 days (100%)", "Named but no longer on the board: gone"]);
  const retry = createElement("button", null, "Retry");
  const markup = renderToStaticMarkup(createElement(NumberLines, { numbers: undefined, stops: { ...notRead, action: retry } }));
  assert.match(markup, /<span>Stops, 7 days: not read<\/span><button>Retry<\/button>/u);
});

void test("CAI-7813: the numbers start folded and count failed and incomplete reads", () => {
  const stops = { line: "Stops, 7 days: not read", detail: null, notRead: true as const };
  const markup = renderToStaticMarkup(createElement(NumberLines, { numbers: {
    directorWait: { state: "not-read" },
    openToMerge: { state: "measured", measured: 3, total: 4, medianMs: 1000, slowestTenthMs: 2000,
      noOpeningTime: 0, timesNotKnown: 0, noAccess: 0, notRead: 1, incomplete: true, oldestReadAt: null },
  }, stops }));
  assert.match(markup, /aria-expanded="false"[^>]*>Numbers, 3 incomplete<\/button><ul[^>]*hidden=""/u);
});

type Status = RailEntry["status"];
const running = (needYou = 0): Status => ({ word: "in-progress", blocked: 0, needYou });
const blocked: Status = { word: "blocked", reason: "CAI-2 waits for CAI-1" };
const missing: Status = { word: "missing", reason: "Project not found" };
const unread: Status = { word: "not-read-yet" };
const unstarted: Status = { word: "not-started" };
const idleProject: Status = { word: "idle", reason: "Ready tickets waiting for a lane" };
const readyToDeploy: Status = { word: "ready-to-deploy" };
const finished: Status = { word: "done" };
const abandoned: Status = { word: "abandoned" };

/** A board whose projects all belong to one initiative, one project per status. */
function initiativePage(statuses: readonly Status[], change: (entry: RailEntry, index: number) => Partial<RailEntry> = () => ({})): TrackedWorkPage {
  const sample = trackedWorkSamplePage();
  const rail = statuses.map((status, index): RailEntry => {
    const entry: RailEntry = { ...sample.rail[0]!, itemId: `item-${index}`, words: `Project ${index}`, project: null, status, initiative: { id: "web", name: "Web V1" }, readyWaits: undefined };
    return { ...entry, ...change(entry, index) };
  });
  return { ...sample, rail, initiatives: [{ id: "web", name: "Web V1" }] };
}

void test("CAI-7359: an initiative's state is its projects' most urgent one, by one written order", () => {
  assert.deepEqual(INITIATIVE_STATE_ORDER, ["missing", "blocked", "needs-you", "not-read-yet", "in-progress", "ready-to-deploy", "idle", "not-started", "done", "abandoned"]);
  const rows: readonly [readonly Status[], string, string | null][] = [
    [[blocked, missing, running()], "Missing", null],
    [[running(2), blocked], "Blocked", null],
    [[unread, running(1)], "Needs you", "1 not read yet"],
    [[{ word: "not-started", needYou: 1 }, running()], "Needs you", null],
    [[unread, { word: "not-started", needYou: 1 }], "Needs you", "1 not read yet"],
    [[running(), unread, finished], "Not read yet", null],
    [[unstarted, running()], "In progress", null],
    [[readyToDeploy, idleProject], "Ready to deploy", null],
    [[idleProject, unstarted], "Idle", null],
    [[finished, finished, unstarted], "In progress", null],
    [[unstarted, abandoned], "Not started", null],
    [[finished, abandoned], "Done", null],
    [[abandoned, abandoned], "Abandoned", null],
  ];
  for (const [statuses, word, detail] of rows) {
    const { status } = initiativeReading(initiatives(initiativePage(statuses))[0]!);
    assert.deepEqual([status?.word, status?.detail], [word, detail], statuses.map((entry) => entry.word).join(", "));
  }
});

void test("CAI-7359: the head counts the missing, the blocked and those that need the operator", () => {
  const lines = [[blocked, missing, running(1), running(), unread], [running()], [{ word: "not-started", needYou: 1 } as const, finished]]
    .map((statuses) => initiativeReading(initiatives(initiativePage(statuses))[0]!).line);
  assert.deepEqual(lines, ["3 of 5 need attention", "Nothing needs attention", "1 of 2 needs attention"]);
});

const rail = (page: TrackedWorkPage, selectedId: string | null = null) =>
  renderToStaticMarkup(createElement(ProjectRail, { page, selectedId, onSelect: () => undefined, onRemove: () => Promise.resolve(true) }));

void test("CAI-7359: an initiative over two tiers stands once, in its first project's tier, and the other project says its own", () => {
  const sample = initiativePage([running(), running()], (_entry, index) => ({ tier: index === 0 ? "now" : "later" }));
  const markup = rail({ ...sample, tiers: [{ tier: "now", label: "Now" }, { tier: "later", label: "Later" }] });
  assert.equal(markup.split('data-initiative-head="web"').length, 2);
  assert.deepEqual([...markup.matchAll(/data-tier="([a-z]+)"/gu)].map((match) => match[1]), ["now"]);
  assert.match(markup, /data-project="item-1".*?Later · /u);
  assert.doesNotMatch(markup.slice(markup.indexOf('data-project="item-0"'), markup.indexOf('data-project="item-1"')), /Now · /u);
});

void test("CAI-7359: an initiative with no projects or no name yet has its head after the tiers, with nothing to fold", () => {
  const sample = trackedWorkSamplePage();
  const markup = rail({ ...sample, initiatives: [{ id: "empty", name: "Empty one" }, { id: "new", name: null }] });
  assert.match(markup, /data-initiative="empty".*?Empty one.*?No projects on the board.*?data-initiative="new".*?Not read yet/u);
  assert.ok(markup.indexOf('data-initiative="empty"') > markup.lastIndexOf("data-project="));
  assert.doesNotMatch(markup, /aria-label="(?:collapse|expand) (?:Empty one|Initiative)"/u);
});

void test("CAI-8035: an initiative's Done projects sit below its others in one collapsed group with their count", () => {
  const markup = rail(initiativePage([running(), finished, running(), finished]));
  assert.match(markup, /<button[^>]*aria-expanded="false"[^>]*data-done-toggle="web"/u);
  assert.match(markup, /Done \(2\)/u);
  assert.deepEqual([...markup.matchAll(/data-project="([^"]*)"/gu)].map(([, itemId]) => itemId), ["item-0", "item-2"]);
  assert.ok(markup.indexOf('data-project="item-2"') < markup.indexOf('data-done-toggle="web"'), "active projects stand above the Done group");
});

void test("CAI-8035: splitting an initiative's projects keeps each side in rail order", () => {
  const split = partitionDoneProjects(initiativePage([finished, running(), finished, unstarted]).rail);
  assert.deepEqual([split.active.map(({ itemId }) => itemId), split.done.map(({ itemId }) => itemId)], [["item-1", "item-3"], ["item-0", "item-2"]]);
  assert.deepEqual(partitionDoneProjects([]), { active: [], done: [] });
  assert.deepEqual(partitionDoneProjects(initiativePage([finished]).rail).active, []);
});

void test("CAI-8035: an initiative with no Done projects has no Done group", () => {
  const markup = rail(initiativePage([running(), unstarted]));
  assert.doesNotMatch(markup, /data-done-(?:group|toggle)/u);
  assert.doesNotMatch(markup, /Done \(\d+\)/u);
});

void test("CAI-8035: a selected Done project opens its initiative's Done group", () => {
  const markup = rail(initiativePage([running(), finished, running(), finished]), "item-3");
  assert.match(markup, /<button[^>]*aria-expanded="true"[^>]*data-done-toggle="web"/u);
  assert.deepEqual([...markup.matchAll(/data-project="([^"]*)"/gu)].map(([, itemId]) => itemId), ["item-0", "item-2", "item-1", "item-3"]);
  assert.match(markup, /<button[^>]*aria-current="true"[^>]*data-project="item-3"/u);
});

void test("CAI-8035: expanding the Done group shows its projects and selecting one reports it, and a manual fold holds until the selection moves", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async ({ origin, railPage }) => {
      const harnessModule = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as DoneRailHarnessModules;
      const railModule = await import(`${origin}/src/features/tracked-work/ProjectRail.tsx`) as { ProjectRail: never };
      const { createElement, createRoot } = harnessModule;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const selected: string[] = [];
      const renderDoneRail = (selectedId: string | null): void => {
        root.render(createElement(railModule.ProjectRail, { page: railPage, selectedId, onSelect: (itemId: string) => { selected.push(itemId); } }));
      };
      window.doneRail = { selected, renderDoneRail };
      renderDoneRail(null);
    }, { origin: sharedWebTestServerUrl(), railPage: initiativePage([running(), finished, running(), finished]) });
    const toggle = page.getByRole("button", { name: "Done (2)" });
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.deepEqual(await page.locator("[data-project]").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("data-project"))), ["item-0", "item-2"]);
    await toggle.click();
    await page.locator('[data-project="item-1"]').waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.deepEqual(await page.locator("[data-project]").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("data-project"))), ["item-0", "item-2", "item-1", "item-3"]);
    assert.equal(await toggle.getAttribute("aria-controls"), await page.evaluate(() => document.querySelector('[data-done-group="web"] > div')?.id ?? null));
    await page.locator('[data-project="item-3"]').click();
    await page.waitForFunction(() => window.doneRail.selected.length === 1);
    assert.deepEqual(await page.evaluate(() => window.doneRail.selected), ["item-3"]);
    await page.evaluate(() => { window.doneRail.renderDoneRail("item-1"); });
    await page.waitForFunction(() => document.querySelector('[data-project="item-1"]')?.getAttribute("aria-current") === "true");
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[data-done-toggle="web"]')?.getAttribute("aria-expanded") === "false");
    assert.equal(await page.locator('[data-project="item-1"]').count(), 0);
    await page.evaluate(() => { window.doneRail.renderDoneRail("item-0"); });
    await page.waitForFunction(() => document.querySelector('[data-project="item-0"]')?.getAttribute("aria-current") === "true");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await page.evaluate(() => { window.doneRail.renderDoneRail("item-1"); });
    await page.waitForFunction(() => document.querySelector('[data-done-toggle="web"]')?.getAttribute("aria-expanded") === "true", undefined, { timeout: 10000 });
    await page.waitForFunction(() => document.querySelector('[data-project="item-1"]')?.getAttribute("aria-current") === "true");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator('[data-project="item-1"]').count(), 1);
    assert.equal(await page.locator('[data-project="item-1"]').getAttribute("aria-current"), "true");
    assert.equal(await toggle.getAttribute("aria-controls"), await page.evaluate(() => document.querySelector('[data-done-group="web"] > div')?.id ?? null));
    await page.evaluate(() => { window.doneRail.renderDoneRail("item-3"); });
    await page.waitForFunction(() => document.querySelector('[data-done-toggle="web"]')?.getAttribute("aria-expanded") === "true");
    await page.waitForFunction(() => document.querySelector('[data-project="item-3"]')?.getAttribute("aria-current") === "true");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator('[data-project="item-3"]').count(), 1);
    await page.evaluate(() => { window.doneRail.renderDoneRail("item-0"); });
    await page.waitForFunction(() => document.querySelector('[data-project="item-0"]')?.getAttribute("aria-current") === "true");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await toggle.getAttribute("aria-controls"), null);
  } finally {
    await browser.close();
  }
});

const summary = (page: TrackedWorkPage, initiativeId: string) =>
  renderToStaticMarkup(createElement(InitiativeSummary, { page, initiativeId, onSelect: () => undefined })).replace(/<[^>]+>/gu, "|").replace(/\|+/gu, "|");

void test("CAI-7359: the summary counts done projects and lists what is waiting, blocked and without an orchestrator, an unread one as not known", () => {
  const waits = { waiting: 3, longestSince: "2026-12-01T00:00:00.000Z", cannotTell: 0, notConnected: [], judged: "yes" as const };
  const page = initiativePage([finished, blocked, unread, running()], (entry, index) => ({
    readyWaits: index === 2 ? undefined : { ...waits, waiting: index === 1 ? 3 : 0, longestSince: index === 1 ? waits.longestSince : null },
    orchestrator: index === 3 ? null : { agentId: "boss", name: "boss", node: "node" },
    namedOrchestrator: entry.namedOrchestrator,
  }));
  assert.equal(summary(page, "web"), "|Web V1|4 projects on the board · 1 done · 1 not read yet|Needs attention|Project 1| CAI-2 waits for CAI-1|Ready with no lane|Project 1| 3 tickets|Project 2| not known|No orchestrator|Project 3|");
});

void test("CAI-7359: the summary of an initiative that is not tracked says so", () => {
  assert.equal(summary(trackedWorkSamplePage(), "gone"), "|This initiative is not tracked|");
});

void test("CAI-7359: with nothing needing attention, unread projects are said instead of a claim about them", () => {
  const rows: readonly [readonly Status[], string, string | null][] = [
    [[unread, unread], "2 of 2 not read yet", null],
    [[unread, running()], "1 of 2 not read yet", null],
    [[unread, blocked], "1 of 2 needs attention", "1 not read yet"],
  ];
  for (const [statuses, line, detail] of rows) {
    const reading = initiativeReading(initiatives(initiativePage(statuses))[0]!);
    assert.deepEqual([reading.line, reading.status?.detail], [line, detail], statuses.map((entry) => entry.word).join(", "));
  }
});

void test("CAI-7359: a known number of ready tickets is always shown, with what cannot be told beside it", () => {
  const counted = (waiting: number, cannotTell: number, judged: "yes" | "no-plan" | "lanes-not-read" = "yes") =>
    ({ waiting, cannotTell, judged, longestSince: waiting === 0 ? null : "2026-12-01T00:00:00.000Z", notConnected: [] });
  const rows = [undefined, counted(3, 0), counted(3, 1), counted(1, 0, "lanes-not-read"), counted(0, 2), counted(0, 0, "lanes-not-read"), counted(0, 0), counted(0, 0, "no-plan")];
  const notes = rows.map((readyWaits) => readyNote(initiativePage([running()], () => ({ readyWaits })).rail[0]!));
  assert.equal(notes[0], "not known");
  assert.equal(notes[1], "3 tickets");
  assert.equal(notes[2], "3 tickets · Cannot tell if waiting: 1 ticket");
  assert.match(notes[3]!, /^1 ticket · Cannot tell if other tickets wait: /u);
  assert.equal(notes[4], "Cannot tell if waiting: 2 tickets");
  assert.match(notes[5]!, /^Cannot tell if tickets wait: /u);
  assert.deepEqual(notes.slice(6), [null, null]);
});

void test("CAI-7359: the summary names every project the head counts, with why", () => {
  const page = initiativePage([{ word: "blocked", reason: "CAI-2 waits for CAI-1", notConnected: ["laptop"] }, missing, running(1), running(), finished]);
  const text = summary(page, "web");
  assert.equal(initiativeReading(initiatives(page)[0]!).line, "3 of 5 need attention");
  assert.match(text, /\|Needs attention\|Project 0\| CAI-2 waits for CAI-1 · laptop not connected\|Project 1\| Project not found\|Project 2\| 1 needs you\|(?!Project)/u);
});

void test("CAI-7359: an initiative is removed from its summary, one without projects too, and never from the rail", () => {
  const page = { ...initiativePage([running()]), initiatives: [{ id: "web", name: "Web V1" }, { id: "new", name: null }] };
  const removable = (initiativeId: string) => renderToStaticMarkup(createElement(InitiativeSummary, { page, initiativeId, onSelect: () => undefined, onRemove: () => Promise.resolve(true) }));
  assert.match(removable("web"), /aria-label="Remove Web V1"/u);
  assert.match(removable("new"), /aria-label="Remove Initiative"/u);
  assert.doesNotMatch(rail(page), /aria-label="Remove /u);
});

void test("CAI-7359: a done or abandoned project is not listed as ready with no lane", () => {
  assert.doesNotMatch(summary(initiativePage([finished, abandoned]), "web"), /Ready with no lane/u);
});

void test("CAI-7359: the summary says once that lanes are not set up, and names a machine that is not connected as the rail does", () => {
  const page = initiativePage([running()], () => ({ readyWaits: { waiting: 1, cannotTell: 0, judged: "yes", longestSince: "2026-12-01T00:00:00.000Z", notConnected: ["laptop"] } }));
  assert.match(summary(page, "web"), /Ready with no lane\|Project 0\| 1 ticket · [^|]*laptop/u);
  const unset = summary({ ...page, notSetUp: ["lanes"] }, "web");
  assert.match(unset, /\|Lanes not set up\|/u);
  assert.doesNotMatch(unset, /Ready with no lane/u);
});

void test("a host without a Linear key shows one line that says to add one, linked to Settings", async () => {
  const [{ TrackedWorkPageView }] = await loadWebSsrModules(["/src/app/pages/TrackedWorkPage.tsx"]) as [{ TrackedWorkPageView: typeof TrackedWorkPageViewComponent }];
  const markup = renderToStaticMarkup(createElement(TrackedWorkPageView, { page: null, status: "Add a Linear key to see your projects" } as Parameters<typeof TrackedWorkPageViewComponent>[0]));
  assert.match(markup, /<p role="status" class="tracked-work__empty"><a [^>]*href="\/settings#linear-access"[^>]*>Add a Linear key to see your projects<\/a><\/p>/u);
});

void test("the source footer updates each last-read time independently of coverage", async () => {
  const [{ SourceIndicators }] = await loadWebSsrModules(["/src/features/tracked-work/SourceIndicators.tsx"]) as [{ SourceIndicators: typeof SourceIndicatorsComponent }];
  const snapshot = (lastReadAt: string | null) => ({ state: "connected", oldestConfirmedAt: "2026-01-01T13:00:00.000Z", lastReadAt, failedOrUnread: 0 } as const);
  const render = (sources: Parameters<typeof SourceIndicators>[0]["sources"]) => renderToStaticMarkup(createElement(SourceIndicators, { sources }));
  const github = snapshot("2026-01-01T14:00:00.000Z");
  const initial = render({ linear: snapshot("2026-01-01T15:00:00.000Z"), github });
  const refreshed = render({ linear: snapshot("2026-01-01T16:00:00.000Z"), github });
  assert.match(initial, /Linear.*all read since 1\/1 · last read Jan 1, 10:00 AM ET.*GitHub.*all read since 1\/1 · last read Jan 1, 9:00 AM ET/u);
  assert.match(refreshed, /Linear.*all read since 1\/1 · last read Jan 1, 11:00 AM ET.*GitHub.*all read since 1\/1 · last read Jan 1, 9:00 AM ET/u);
  const empty = { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 } as const;
  for (const sources of [null, { linear: empty, github: empty }]) {
    const markup = render(sources);
    assert.match(markup, /Linear.*not read yet.*GitHub.*not read yet/u);
    assert.doesNotMatch(markup, /last read|all read since/u);
  }
  assert.doesNotMatch(render({ linear: snapshot(null), github: empty }), /last read/u);
});

void test("workflowSourceText names the source of post-merge statuses in short words", () => {
  assert.equal(workflowSourceText(undefined), "Not read");
  assert.equal(workflowSourceText({ statuses: [], problems: [] }), "None");
  assert.equal(workflowSourceText({ statuses: [], problems: [{ kind: "read", text: "failed" }] }), "Not read");
  assert.equal(workflowSourceText({ statuses: [], problems: [{ kind: "access", text: "denied", owner: "example" }] }), "Not read");
  assert.equal(workflowSourceText({ statuses: ["Done"], problems: [] }), "Project repository");
  const repo = { kind: "repository", repository: "example/other" } as const;
  assert.equal(workflowSourceText({ statuses: ["Done"], problems: [], source: repo }), "example/other");
  assert.equal(workflowSourceText({ statuses: [], problems: [{ kind: "read", text: "not found", absent: true }], source: repo }), "example/other (none)");
  assert.equal(workflowSourceText({ statuses: [], problems: [{ kind: "read", text: "failed" }], source: repo }), "example/other (not read)");
  assert.equal(workflowSourceText({ statuses: [], problems: [{ kind: "access", text: "denied", owner: "example" }], source: repo }), "example/other (not read)");
  assert.equal(workflowSourceText({ statuses: ["Done"], problems: [], source: { kind: "statuses", postMerge: { onMerge: "Done" } } }), "Project list");
  assert.deepEqual(workflowDraftValue({ mode: "repository", repository: " example/other ", onMerge: "", statuses: "", onDeploy: "", onVerify: "" }), repo);
  assert.deepEqual(workflowDraftValue({ mode: "statuses", repository: "", onMerge: " Merged ", statuses: " Wait, hold \n Next ", onDeploy: "   ", onVerify: " Done " }),
    { kind: "statuses", postMerge: { statuses: ["Wait, hold", "Next"], onMerge: "Merged", onVerify: "Done" } });
  const prior = { statuses: ["Done"], problems: [], source: repo };
  assert.equal(workflowSourceText(effectiveWorkflow(prior, { kind: "saved", value: { kind: "repository", repository: "example/next" }, over: prior })), "example/next (not read)");
  assert.equal(effectiveWorkflow(prior, { kind: "saved", value: null, over: prior }), undefined);
  assert.equal(effectiveWorkflow({ statuses: ["Old"], problems: [] }, { kind: "saved", value: repo, over: prior })?.source, undefined);
});
