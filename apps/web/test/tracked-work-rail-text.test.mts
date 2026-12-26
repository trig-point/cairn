import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LINEAR_WEB_ORIGIN } from "@cairn/contract";
import type { BoardList } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage } from "@cairn/contract/tracked-work-page/testing";

import { boardStopsText } from "../src/features/tracked-work/boardList.ts";
import { failedReadText, noteText, notReportingText, ORCHESTRATOR_STATE_TEXT, orchestratorText, SAVE_TEXT, statusText } from "../src/features/tracked-work/railText.ts";
import type { ProjectRail as ProjectRailComponent } from "../src/features/tracked-work/ProjectRail.tsx";
import type { LinearPausedLines as LinearPausedLinesComponent, NumberLines as NumberLinesComponent } from "../src/features/tracked-work/NotReportingLines.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

let ProjectRail!: typeof ProjectRailComponent;
let LinearPausedLines!: typeof LinearPausedLinesComponent;
let NumberLines!: typeof NumberLinesComponent;
before(async () => {
  [{ ProjectRail }, { LinearPausedLines, NumberLines }] = await loadWebSsrModules(["/src/features/tracked-work/ProjectRail.tsx", "/src/features/tracked-work/NotReportingLines.tsx"]) as [{ ProjectRail: typeof ProjectRailComponent }, { LinearPausedLines: typeof LinearPausedLinesComponent; NumberLines: typeof NumberLinesComponent }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

void test("CAI-5415: every read and note code has its own line, written out", () => {
  const issue = { connectionId: "linear", externalId: "issue-uuid-1" };
  const name = () => "CAI-1";
  assert.deepEqual((["project", "membership", "keel"] as const).map((read) => failedReadText({ read, subject: read === "keel" ? "tracked-work-items" : null, failure: "timeout" })),
    ["Project not read: timeout", "Issue list not read: timeout", "Keel tracked-work-items not read: timeout"]);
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

void test("CAI-5693: each reason code has its own text, written out pair by pair", () => {
  assert.equal(notReportingText("offline"), "Offline. Start the machine or its Cairn connector.");
  assert.equal(notReportingText("never-connected"), "Never connected. Finish setup on this machine.");
  assert.equal(notReportingText("connector-too-old"), "Cairn is too old here to report lanes. Update Cairn on this machine.");
  assert.equal(notReportingText("roster-not-sent"), "Has not sent its lane list. If this lasts, check Herdr and Cairn there.");
  assert.equal(notReportingText("roster-stale"), "Lane list is out of date. Check the machine's connection.");
  assert.equal(notReportingText("host-not-set-up"), "This host has no connector set up.");
});

void test("a Blocked project shows its reason, its need-you count and the machines not connected", () => {
  const shown = (status: Parameters<typeof statusText>[0]) => { const { word, detail } = statusText(status); return [word, detail]; };
  assert.deepEqual(shown({ word: "blocked", reason: "Waits for CAI-50" }), ["Blocked", "Waits for CAI-50"]);
  assert.deepEqual(shown({ word: "blocked", reason: "Waiting on you", needYou: 1, notConnected: ["laptop", "studio"] }), ["Blocked", "Waiting on you · 1 needs you · laptop, studio not connected"]);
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
  assert.deepEqual(SAVE_TEXT, { refused: "Could not save", unknown: "Not known if saved" });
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

void test("CAI-6971: the stops line names the three most frequent that need a decision or are broken, and waits never hide them", () => {
  const list: BoardList = { readAt: "2026-12-25T18:06:00.000Z", unreadable: [], skipped: [], damaged: [], damagedLeftOut: 0,
    projects: [{ itemId: "muse", name: "Muse", named: true, recordedMs: 1, recordedPercent: 0, entries: [], leftOut: 0 }],
    stops: [{ group: "waits", types: [{ type: "waits-for-task", count: 99 }] }, { group: "decision", types: [{ type: "draft", count: 2 }, { type: "no-class", count: 1 }] },
      { group: "broken", types: [{ type: "lane-blocked", count: 4 }, { type: "a-newer-stop", count: 3 }] }] };
  const groups = ["Waits: Waits for an earlier task 99", "Needs a decision: Pull request is a draft 2, No ticket class 1", "Broken: Lane is blocked 4, a-newer-stop 3"];
  assert.deepEqual(boardStopsText(list), { line: "Stops, 7 days: Lane is blocked 4, a-newer-stop 3, Pull request is a draft 2", detail: groups });
  assert.equal(boardStopsText({ ...list, stops: list.stops.slice(0, 1) })?.line, "Stops, 7 days: none need a decision or are broken");
  assert.deepEqual(boardStopsText({ ...list, unreadable: ["projects"], projects: [] }), { line: "Stops, 7 days: not read", detail: [] });
  assert.equal(boardStopsText({ ...list, projects: [{ itemId: "muse", name: "Muse", named: false, overLimit: false }] }), null);
  const [muse] = list.projects;
  assert.ok(muse?.named);
  const silent = { ...muse, itemId: "nova", name: "Nova", recordedMs: 0 };
  const quiet = { ...list, stops: list.stops.slice(0, 1) };
  const counted = "Lane is blocked 4, a-newer-stop 3, Pull request is a draft 2";
  const rows: readonly [string, Parameters<typeof boardStopsText>[0], string, string?][] = [
    ["nothing recorded", { ...list, projects: [{ ...muse, recordedMs: 0 }] }, "nothing recorded yet", "Nothing recorded yet: Muse"],
    ["damaged", { ...list, damaged: ["CAI-9"] }, `${counted} (incomplete)`, "Entries that cannot be read: CAI-9"],
    ["damaged left out", { ...list, damaged: ["CAI-9"], damagedLeftOut: 2 }, `${counted} (incomplete)`, "Entries that cannot be read: CAI-9 and 2 more"],
    ["over the limit", { ...list, projects: [muse, { itemId: "late", name: "Late", named: false, overLimit: true }] }, `${counted} (incomplete)`, "Over the limit: Late"],
    ["one of several silent", { ...list, projects: [muse, silent] }, `${counted} (incomplete)`, "Nothing recorded yet: Nova"],
    ["no counts and incomplete", { ...quiet, projects: [muse, silent] }, "none seen (incomplete)", "Nothing recorded yet: Nova"],
  ];
  for (const [name, input, found, missing] of rows) {
    const text = boardStopsText(input);
    assert.deepEqual([text?.line, text?.detail.at(-1)], [`Stops, 7 days: ${found}`, missing], name);
  }
  const retry = createElement("button", null, "Retry");
  const markup = renderToStaticMarkup(createElement(NumberLines, { numbers: undefined, stops: { line: "Stops, 7 days: not read", detail: null, action: retry } }));
  assert.match(markup, /<span>Stops, 7 days: not read<\/span><button>Retry<\/button>/u);
});
