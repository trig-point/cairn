import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { dispatchReviewHistoryTool, openReviewHistory, openReviewRoundWriter, provisionReviewReceipts, type ReviewToolStore } from "../src/index.ts";
import type { StoredRiskAnswer } from "../src/risk/index.ts";

const ddl = readFileSync(new URL("./fixtures/revision-5-a22f0896.sql", import.meta.url), "utf8");
const day = "2026-12-22";
const noon = (date = day) => `${date}T17:00:00.000Z`;
const later = "2026-12-30T12:00:00.000Z";
const gateway = "glm-5.3-gw";
const quickSeats = ["codex-gpt-6.2-sol", "sonnet", "conventions"];

type Level = StoredRiskAnswer["level"];
type Found = { by: string; also?: string[]; severity?: "high" | "medium"; text?: string };
type Round = { pr: number; at?: string; commit?: string; seats?: string[]; silent?: string[]; found?: Found[]; label?: string };
const commitOf = (pr: number) => pr.toString(16).padStart(40, "0");

function store(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "risk-daily-"));
  const databasePath = join(directory, "history.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`BEGIN; ${ddl}; COMMIT`);
  database.close();
  provisionReviewReceipts({ databasePath, environment: {} });
  const writer = openReviewRoundWriter({ databasePath, environment: {} });
  context.after(() => {
    writer.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let count = 0;
  const round = ({ pr, at = noon(), commit = commitOf(pr), seats = [...quickSeats, gateway], silent = [], found = [], label }: Round) => {
    const result = writer.recordRound({
      repo: "owner/repo", correlationId: label ?? `round-${count += 1}`, targetRef: commit, pr, changedFiles: [],
      findings: found.map((finding, index) => ({ id: `finding-${count}-${index}`, summary: finding.text ?? "a serious fault",
        severity: finding.severity ?? "high", locations: [], foundBy: finding.by, corroboratedBy: finding.also ?? [], assessment: "accepted" })),
      census: [...seats, ...silent].map((seatId) => ({ seatId, inspected: [],
        outcome: silent.includes(seatId) ? { status: "unavailable", reason: "no answer" } : { status: "reviewed", text: "VERDICT: SHIP", usage: null } })),
    }, at);
    assert.ok(result.ok, JSON.stringify(result));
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
    const part = report(date).risk;
    assert.ok(part !== "unreadable");
    return part;
  };
  const looks = () => risk().day.map((change) => change.look);
  let calls = 0;
  const callWrong = (arguments_: Record<string, unknown>) => {
    const reply = dispatchReviewHistoryTool({ name: "review_risk_wrong", arguments: arguments_, operationId: `wrong-${calls += 1}` },
      { write: (request: Parameters<ReviewToolStore["write"]>[0]) => writer.writeWithReceipt({ callerNodeId: "host", operationId: `wrong-${calls}` }, request) } as ReviewToolStore);
    assert.ok(reply.outcome === "tool-result");
    return reply.result.isError === true;
  };
  return { databasePath, round, answer, report, risk, looks, callWrong };
}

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
  assert.equal(callWrong({ number: 1, takeBack: true }), false);
  assert.match(report().markdown, /None\. To call one wrong/u);
});
