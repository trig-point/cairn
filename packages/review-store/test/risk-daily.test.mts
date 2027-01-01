import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createReviewHistory, dispatchReviewHistoryTool, openReviewHistory, openReviewRoundWriter, type ReviewToolStore } from "../src/index.ts";
import { looks as lookTable } from "../src/risk/daily.ts";
import { hostJudgeClock } from "../src/judge-owner.ts";
import { reportData } from "../src/review-report.ts";
import type { StoredRiskAnswer } from "../src/risk/index.ts";

const day = "2026-12-22";
const noon = (date = day) => `${date}T17:00:00.000Z`;
const later = "2026-12-30T12:00:00.000Z";
const gateway = "glm-5.3-gw";
const quickSeats = ["codex-gpt-6.2-sol", "sonnet", "conventions"];

type Level = StoredRiskAnswer["level"];
type Found = { by: string; also?: string[]; severity?: "high" | "medium"; text?: string; assessment?: "accepted" | "false_positive" };
type Round = { pr: number; at?: string; commit?: string; seats?: string[]; silent?: string[]; found?: Found[]; label?: string; repo?: string; replaces?: string; started?: string; fastSeatIds?: string[]; askedModels?: Record<string, string> };
const commitOf = (pr: number) => pr.toString(16).padStart(40, "0");

function store(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "risk-daily-"));
  const databasePath = join(directory, "history.sqlite");
  createReviewHistory(databasePath);
  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  context.after(() => {
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let count = 0;
  const round = ({ pr, at = noon(), commit = commitOf(pr), seats = [...quickSeats, gateway], silent = [], found = [], label, repo = "owner/repo", replaces, started, fastSeatIds, askedModels }: Round) => {
    const result = writer.recordRound({
      repo, correlationId: label ?? `round-${count += 1}`, targetRef: commit, pr, changedFiles: [], ...(replaces && { supersedesRoundKey: replaces }),
      ...(fastSeatIds !== undefined && { fastSeatIds }),
      findings: found.map((finding, index) => ({ id: `finding-${count}-${index}`, summary: finding.text ?? "a serious fault",
        severity: finding.severity ?? "high", locations: [], foundBy: finding.by, corroboratedBy: finding.also ?? [], assessment: finding.assessment ?? "accepted" })),
      census: [...seats, ...silent].map((seatId) => ({ seatId, inspected: [], ...(askedModels?.[seatId] && { askedModel: askedModels[seatId] }),
        ...(started && { startedAt: started, durationMs: 1, durationSource: "measured" as const, timedOut: false }),
        outcome: silent.includes(seatId) ? { status: "unavailable", reason: "no answer" } : { status: "reviewed", text: "VERDICT: SHIP", usage: null } })),
    }, at);
    assert.ok(result.ok, JSON.stringify(result));
    return result.roundKey;
  };
  const answer = (pr: number, level: Level, extra: Partial<StoredRiskAnswer> = {}) => writer.recordRiskAnswer({
    repository: "owner/repo", commit: commitOf(pr), scoreVersion: 1, rulesVersion: 1, base: "main", mergeBase: null, pr, cutOff: noon(),
    askedBy: "panel-start", answeredAt: noon(), level, answer: { reasons: ["ordinary"], score: 0.2, causes: [] }, ...extra,
  });
  const report = (date = day) => {
    const reader = openReviewHistory({ databasePath, environment: {} });
    try {
      return reader.queryReport(date, later);
    } finally {
      reader.close();
    }
  };
  const risk = (date = day) => {
    const reading = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const part = reportData(reading, date, later, hostJudgeClock).risk;
      assert.ok(part !== "unreadable");
      return part;
    } finally {
      reading.close();
    }
  };
  const numbered = () => {
    const reading = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return reading.prepare("SELECT number, repo, pr FROM review_risk_change ORDER BY number").all().map((row) => [row.number, row.repo, row.pr]);
    } finally {
      reading.close();
    }
  };
  const looks = () => risk().day.map((change) => change.look);
  let calls = 0;
  const callWrong = (arguments_: Record<string, string | number | boolean>) => {
    const reply = dispatchReviewHistoryTool({ name: "review_risk_wrong", arguments: arguments_, operationId: `wrong-${calls += 1}` },
      { write: (request: Parameters<ReviewToolStore["write"]>[0]) => writer.writeWithReceipt({ callerNodeId: "host", operationId: `wrong-${calls}` }, request) } as ReviewToolStore);
    assert.ok(reply.outcome === "tool-result");
    return reply.result.isError === true;
  };
  return { databasePath, writer, round, answer, report, risk, looks, numbered, callWrong };
}

void test("daily risk prefers scoped answers and the latest reading of the reviewed head", (context) => {
  const { round, answer, risk } = store(context);
  const pr = 1;
  const mergeBase = "b".repeat(40);
  const scoped = { mergeBase, scope: { pr, targetBranch: "main", mergeBase } };
  answer(pr, "none", { answeredAt: noon("2026-12-25") });
  answer(pr, "quick", scoped);
  const next = "c".repeat(40);
  answer(pr, "full", { ...scoped, mergeBase: next, scope: { ...scoped.scope, mergeBase: next }, answeredAt: noon("2026-12-23") });
  round({ pr });
  assert.equal(risk().day[0]?.level, "full");
});

void test("a serious finding only a gateway seat named is missed, and one Sonnet also named is not", (context) => {
  const { round, answer, risk } = store(context);
  answer(1, "quick");
  answer(2, "quick");
  round({ pr: 1, found: [{ by: gateway }] });
  round({ pr: 2, found: [{ by: gateway, also: ["sonnet"] }] });
  assert.deepEqual(risk().day.map((change) => [change.number, change.look]), [[1, "too little"], [2, "right, a quick reader found it"]]);
});

void test("the line under too little shows the finding no quick seat named, not the first serious one", (context) => {
  const { round, answer, report } = store(context);
  answer(1, "quick");
  round({ pr: 1, found: [{ by: "sonnet", text: "named by a quick seat" }, { by: gateway, text: "named by the gateway only" }] });
  const { markdown } = report();
  assert.match(markdown, /\*\*1\*\* \[owner\/repo#1\].*, quick: named by the gateway only/u);
});

void test("can't tell has its own word where a quick seat gave no review or only a quick panel ran", (context) => {
  const { round, answer, looks } = store(context);
  answer(1, "quick");
  answer(2, "quick");
  answer(3, "full");
  answer(4, "full");
  round({ pr: 1, seats: ["codex-gpt-6.2-sol", "conventions", gateway], silent: ["sonnet"], found: [{ by: gateway }] });
  round({ pr: 2, seats: quickSeats });
  round({ pr: 3, seats: quickSeats });
  round({ pr: 4 });
  assert.deepEqual(looks(), ["can't tell, a quick reviewer gave no review", "can't tell, only a quick panel ran",
    "can't tell, only a quick panel ran", "careful: nothing serious found"]);
});

void test("two rounds of one pull request are one change, and a later serious finding turns right into too little", (context) => {
  const { round, answer, risk, report } = store(context);
  answer(1, "quick");
  round({ pr: 1 });
  assert.deepEqual(risk().day.map((change) => change.look), ["right, the full panel found no more"]);
  round({ pr: 1, at: noon("2026-12-23"), commit: commitOf(99), found: [{ by: "sonnet" }] });
  round({ pr: 1, at: noon("2026-12-23"), label: "backfill:owner/repo#1:codex", commit: commitOf(98) });
  assert.deepEqual(risk().day.map((change) => [change.look, change.rounds.length]), [["too little", 2]]);
  assert.equal(risk("2026-12-23").day.length, 0);
  assert.match(report().markdown, /\*\*1\*\* .*, quick: a serious fault \(found by sonnet, only in a later round\)/u);
  answer(2, "quick");
  round({ pr: 2, found: [{ by: "sonnet" }] });
  round({ pr: 2, at: noon("2026-12-23"), commit: commitOf(97), found: [{ by: "sonnet" }] });
  assert.equal(risk().day.find((change) => change.pr === 2)!.look, "right, a quick reader found it");
});

void test("the round of a change is chosen as the replay chooses it", (context) => {
  const { round, answer, report } = store(context);
  answer(1, "quick", { answer: { reasons: ["dangerous-place"], score: 0.2, causes: [], places: [{ path: "src/store/schema.ts", kind: "data", reason: "stored data" }] } });
  round({ pr: 1, at: "2026-12-22T15:00:00.000Z", label: "review (bot)", found: [{ by: "sonnet" }] });
  round({ pr: 1, label: "owner/repo#1", commit: `main@${commitOf(1)}` });
  const { markdown } = report();
  assert.match(markdown, /\| 1 \| \[owner\/repo#1\]\([^)]*\/pull\/1\), 12:00 PM ET \| quick \| touches stored data \(schema\.ts\); score 0\.20 \| full panel: nothing \| right, the full panel found no more \|/u);
});

void test("a serious finding in a change at none sets the count of a hundred back to zero", (context) => {
  const { round, answer, risk } = store(context);
  for (const pr of [1, 2, 3, 4]) answer(pr, "none", pr === 4 ? { answer: { reasons: ["harmless-text"], causes: [] } } : {});
  for (const pr of [1, 3, 4]) round({ pr, at: noon(`2026-12-2${pr}`) });
  round({ pr: 2, at: noon("2026-12-22"), found: [{ by: gateway }] });
  const { count, of, reset } = risk().asking;
  assert.deepEqual([count, of, reset?.number], [1, 100, 2]);
});

void test("a time without answers says so, shares leave the undecided out, and a day with none is not zero percent", (context) => {
  const { round, answer, report } = store(context);
  assert.match(report().markdown, /No risk decisions are recorded\./u);
  answer(1, "full");
  answer(2, null, { answer: { reasons: ["unread-change"], causes: ["Error: No GitHub token for owner: missing"] } });
  round({ pr: 1 });
  round({ pr: 2 });
  round({ pr: 3 });
  const { markdown } = report();
  assert.match(markdown, /\| This day \| 0 \(0%\) \| 0 \(0%\) \| 1 \(100%\) \| 1 \| 1 \| 2 \/ 0 \|/u);
  assert.match(markdown, /This computer can't read the repository of: 2/u);
  const quiet = report("2026-12-10").markdown;
  assert.match(quiet, /\| This day \| no answers \| no answers \| no answers \|/u);
  assert.match(quiet, /No change got its first review on this day\./u);
});

void test("a risk table that cannot be read is said in its own words, and the panel figures stay", (context) => {
  const { round, answer, report, databasePath } = store(context);
  answer(1, "full");
  round({ pr: 1 });
  const database = new DatabaseSync(databasePath);
  database.exec("ALTER TABLE review_risk_change ADD COLUMN extra TEXT");
  database.close();
  const { markdown, day: panel } = report();
  assert.match(markdown, /The risk decisions could not be read from the review store\./u);
  assert.equal(panel.rounds, 1);
});

void test("a decision called wrong is shown, replaced and taken back, and an unknown number is refused", (context) => {
  const { round, answer, report, callWrong } = store(context);
  answer(1, "quick");
  round({ pr: 1 });
  assert.equal(callWrong({ number: 1, level: "full", words: "it moved the data" }), false);
  assert.equal(callWrong({ number: 1, level: "none", words: "only text moved" }), false);
  const { markdown } = report();
  assert.match(markdown, /\*\*1\*\* .* should have been none: "only text moved"/u);
  assert.doesNotMatch(markdown, /it moved the data/u);
  assert.match(markdown, /\| called WRONG \|/u);
  assert.equal(callWrong({ number: 7, level: "full", words: "no such line" }), true);
  answer(1, "quick", { repository: "owner/other", commit: commitOf(50) });
  assert.equal(callWrong({ number: 2, level: "full", words: "the other repository" }), false);
  assert.match(report().markdown, /\*\*1\*\* .* should have been none: "only text moved"/u);
  assert.equal(callWrong({ number: 2, takeBack: true }), false);
  round({ pr: 1, label: "a|label", silent: ["sonnet"], seats: [gateway], commit: commitOf(51) });
  assert.match(report().markdown, /selected by a\\\|label,/u);
  assert.equal(callWrong({ number: 1, takeBack: true }), false);
  assert.match(report().markdown, /None\. To call one wrong/u);
});

void test("a finding that a correction turned wrong no longer counts", (context) => {
  const { round, answer, looks } = store(context);
  answer(1, "none");
  const replaces = round({ pr: 1, found: [{ by: "sonnet" }] });
  assert.deepEqual(looks(), ["too little"]);
  round({ pr: 1, replaces, found: [{ by: "sonnet", assessment: "false_positive" }] });
  assert.deepEqual(looks(), ["right"]);
});

void test("one pull request is one change after a rename and under a short name", (context) => {
  const { writer, round, answer, risk, numbered } = store(context);
  answer(1, "quick", { repository: "owner/old" });
  answer(2, "quick", { repository: "repo" });
  assert.equal(writer.changeRepositoryLink({ action: "link", githubId: 7, from: "owner/old", to: "owner/repo" }).ok, true);
  round({ pr: 1 });
  round({ pr: 2 });
  assert.deepEqual(risk().day.map((change) => [change.repository, change.pr, change.number, change.rounds.length]),
    [["owner/repo", 1, 1, 1], ["owner/repo", 2, 2, 1]]);
  assert.equal(numbered().length, 2);
});

void test("a review is on the same day in both parts of the report", (context) => {
  const { round, answer, report, risk } = store(context);
  answer(1, "quick");
  round({ pr: 1, at: noon("2026-12-23"), started: noon() });
  assert.deepEqual([report().day.rounds, risk().day.length], [1, 1]);
});

void test("only a full first panel says a choice was right, at every level", (context) => {
  const { round, answer, risk } = store(context);
  answer(1, "none");
  answer(2, "quick");
  answer(3, "full");
  round({ pr: 1, seats: quickSeats });
  round({ pr: 2, seats: quickSeats, found: [{ by: "sonnet" }] });
  round({ pr: 3, seats: quickSeats, found: [{ by: "sonnet" }] });
  const only = "can't tell, only a quick panel ran";
  assert.deepEqual(risk().day.map((change) => change.look), [only, only, only]);
  assert.equal(risk().asking.count, 0);
});

void test("a finding only a bot or the caller named counts in no round", (context) => {
  const { round, answer, risk } = store(context);
  answer(1, "none");
  const seats = [...quickSeats, gateway, "coderabbit", "cubic", "caller:fable"];
  round({ pr: 1, seats, found: [{ by: "coderabbit" }, { by: "caller:fable" }] });
  round({ pr: 1, seats, at: noon("2026-12-23"), commit: commitOf(99), found: [{ by: "cubic", also: ["caller:fable"] }] });
  assert.deepEqual(risk().day.map((change) => [change.look, change.rounds.map((entry) => entry.found)]), [["right", [0, 0]]]);
});

void test("an answer read at another commit than the review's can't tell", (context) => {
  const { round, answer, looks, risk } = store(context);
  answer(1, "none", { answer: { reasons: ["ordinary"], causes: [], fromHead: true } });
  answer(2, "none");
  round({ pr: 1 });
  round({ pr: 2, commit: commitOf(99) });
  assert.deepEqual(looks(), ["can't tell, read at another commit", "can't tell, read at another commit"]);
  assert.equal(risk().asking.count, 0);
});

void test("a change gets its number when its review is recorded, answer or not", (context) => {
  const { round, answer, risk, numbered, callWrong } = store(context);
  answer(1, "quick", { pr: null });
  round({ pr: 5 });
  round({ pr: 6, label: "review (bot)" });
  round({ pr: 7, label: "bot-review:owner/repo#7:abc:coderabbit" });
  assert.deepEqual(numbered(), [[1, "owner/repo", 5]]);
  assert.equal(callWrong({ number: 1, level: "full", words: "it moved the data" }), false);
  assert.deepEqual(risk().day.map((change) => [change.number, change.level]), [[1, "missing"]]);
});

void test("a list over all days shows the newest twenty, and the reply carries counts and no changes", (context) => {
  const { round, answer, report } = store(context);
  for (let pr = 1; pr <= 22; pr += 1) {
    answer(pr, "none");
    round({ pr, at: `2026-12-22T15:${String(pr).padStart(2, "0")}:00.000Z`, found: [{ by: "sonnet" }] });
  }
  const { markdown, risk } = report();
  const list = markdown.split("too little, all days")[1]!.split("###")[0]!;
  assert.deepEqual([...list.matchAll(/^- \*\*(\d+)\*\*/gmu)].map((match) => Number(match[1])), Array.from({ length: 20 }, (_, index) => 22 - index));
  assert.match(list, /^- and 2 more$/mu);
  assert.ok(risk !== "unreadable");
  assert.equal(risk.tooLittle, 22);
  assert.doesNotMatch(JSON.stringify(risk), /owner\/repo/u);
});

void test("the reset line names a change that has no number by its pull request", (context) => {
  const { round, answer, report } = store(context);
  round({ pr: 1, found: [{ by: "sonnet" }] });
  answer(1, "none", { pr: null });
  assert.match(report().markdown, /The count went back to zero at \[owner\/repo#1\]/u);
});

void test("with a quick seat missing, nothing serious found is not yet right", (context) => {
  const { round, answer, risk } = store(context);
  const seats = ["codex-gpt-6.2-sol", "conventions", gateway];
  answer(1, "none");
  answer(2, "quick");
  round({ pr: 1, seats, silent: ["sonnet"] });
  round({ pr: 2, seats, silent: ["sonnet"] });
  const missing = "can't tell, a quick reviewer gave no review";
  assert.deepEqual(risk().day.map((change) => change.look), [missing, missing]);
  assert.equal(risk().asking.count, 0);
});

void test("a word on either number of a change a rename joined replaces the one word, under the older number", (context) => {
  const { writer, round, answer, risk, callWrong } = store(context);
  answer(1, "quick", { repository: "owner/old" });
  round({ pr: 1 });
  answer(1, "quick", { commit: commitOf(2) });
  assert.equal(writer.changeRepositoryLink({ action: "link", githubId: 7, from: "owner/old", to: "owner/repo" }).ok, true);
  const words = () => risk().wrong.listed.map((call) => [call.number, call.words]);
  assert.equal(callWrong({ number: 2, level: "full", words: "first word" }), false);
  assert.deepEqual(words(), [[1, "first word"]]);
  assert.equal(callWrong({ number: 1, level: "full", words: "second word" }), false);
  assert.deepEqual(words(), [[1, "second word"]]);
  assert.equal(callWrong({ number: 2, takeBack: true }), false);
  assert.deepEqual(words(), []);
  const reply = writer.writeWithReceipt({ callerNodeId: "host", operationId: "named" }, { operation: "risk-wrong", input: { number: 2, level: "full", words: "third" }, timestamp: later });
  assert.match(JSON.stringify(reply), /"number":1\b/u);
});

void test("a correction without seat times is on the day of the round it corrects, in both parts", (context) => {
  const { round, answer, report, risk } = store(context);
  answer(1, "quick");
  const replaces = round({ pr: 1 });
  round({ pr: 1, at: noon("2026-12-23"), replaces });
  assert.deepEqual([report().day.rounds, report("2026-12-23").day.rounds, risk().day.length], [1, 0, 1]);
});

void test("every level has its own look back", () => {
  assert.deepEqual(Object.entries(lookTable).map(([level, look]) => [level, look.name]), [["none", "noneLook"], ["quick", "quickLook"], ["full", "fullLook"]]);
});

void test("a risk table this build does not know costs no review record", (context) => {
  const { round, answer, report, databasePath } = store(context);
  answer(1, "quick");
  const database = new DatabaseSync(databasePath);
  database.exec("ALTER TABLE review_risk_change ADD COLUMN extra TEXT");
  database.close();
  context.mock.method(console, "error", () => undefined);
  round({ pr: 5 });
  const { markdown, day: panel } = report();
  assert.equal(panel.rounds, 1);
  assert.match(markdown, /The risk decisions could not be read from the review store\./u);
});

void test("a change at none called wrong sets the count back to zero until the word is taken back", (context) => {
  const { round, answer, risk, callWrong } = store(context);
  for (const pr of [1, 2, 3]) {
    answer(pr, "none");
    round({ pr, at: noon(`2026-12-2${pr}`) });
  }
  assert.equal(callWrong({ number: 2, level: "full", words: "it moved data" }), false);
  assert.deepEqual([risk().asking.count, risk().asking.reset?.number], [1, 2]);
  assert.equal(callWrong({ number: 2, takeBack: true }), false);
  assert.deepEqual([risk().asking.count, risk().asking.reset], [3, undefined]);
});

void test("only the full panel is said to have found it only where every quick seat reviewed", (context) => {
  const { round, answer, looks, report } = store(context);
  answer(1, "full");
  round({ pr: 1, seats: ["codex-gpt-6.2-sol", "conventions", gateway], silent: ["sonnet"], found: [{ by: gateway }] });
  assert.deepEqual(looks(), ["right"]);
  assert.match(report().markdown, /Found only by the full panel, this day\n\nNone\./u);
});

void test("daily risk uses the fast reviewers saved with the round", (context) => {
  const { round, answer, looks } = store(context);
  answer(1, "quick");
  round({ pr: 1, seats: ["sonnet", gateway, "codex-gpt-6.2-sol"], fastSeatIds: ["sonnet", gateway], found: [{ by: gateway }] });
  assert.deepEqual(looks(), ["right, a quick reader found it"]);
});

void test("conventions can review in a fast round that omitted it from the saved list", context => {
  const { round, answer, looks } = store(context);
  answer(1, "quick");
  round({ pr: 1, seats: quickSeats, fastSeatIds: quickSeats.slice(0, 2), found: [{ by: "conventions" }] });
  assert.deepEqual(looks(), ["can't tell, only a quick panel ran"]);
});

void test("daily risk matches a Helium fast reviewer across efforts", (context) => {
  const { round, answer, looks, risk } = store(context);
  const pinned = "hydrogen-agy";
  const derived = "review.gemini.high.gemini-helium";
  answer(1, "quick");
  round({ pr: 1, seats: [pinned, gateway], fastSeatIds: [derived], askedModels: { [pinned]: "gemini-helium" }, found: [{ by: pinned }] });
  assert.deepEqual(looks(), ["right, a quick reader found it"]);
  answer(2, "quick");
  round({ pr: 2, seats: [pinned, derived, gateway], fastSeatIds: [derived], askedModels: { [pinned]: "gemini-4-hydrogen" }, found: [{ by: pinned }] });
  answer(3, "quick");
  round({ pr: 3, seats: [derived, gateway], fastSeatIds: [pinned], found: [{ by: gateway }] });
  answer(4, "quick");
  round({ pr: 4, seats: [gateway], fastSeatIds: [pinned], silent: [derived], found: [{ by: gateway }] });
  assert.deepEqual(looks(), ["right, a quick reader found it", "too little", "too little", "can't tell, a quick reviewer gave no review"]);
  answer(5, "quick");
  round({ pr: 5, seats: [pinned, derived], fastSeatIds: [pinned], askedModels: { [pinned]: "gemini-helium" }, found: [{ by: pinned, also: [derived] }] });
  const [paired] = risk().day.find(change => change.pr === 5)?.rounds ?? [];
  assert.deepEqual([paired?.selected, paired?.reviewed, paired?.serious[0]?.by], [1, ["gemini-helium"], ["gemini-helium"]]);
});

void test("the saved Hydrogen fast seat follows the model evidence in that round", (context) => {
  const { round, answer, looks } = store(context);
  const pinned = "hydrogen-agy";
  answer(1, "quick");
  round({ pr: 1, seats: [pinned, gateway], fastSeatIds: [pinned], askedModels: { [pinned]: "gemini-4-hydrogen" }, found: [{ by: pinned }] });
  answer(2, "quick");
  round({ pr: 2, seats: [pinned, gateway], fastSeatIds: [pinned], found: [{ by: pinned }] });
  assert.deepEqual(looks(), ["right, a quick reader found it", "right, a quick reader found it"]);
});

void test("a malformed saved fast list is refused", (context) => {
  const { writer } = store(context);
  const result = writer.recordRound({ repo: "owner/repo", correlationId: "bad-fast", targetRef: commitOf(1), changedFiles: [],
    fastSeatIds: "sonnet" as unknown as string[], findings: [],
    census: [{ seatId: "sonnet", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }] }, noon());
  assert.equal(result.ok, false);
});
