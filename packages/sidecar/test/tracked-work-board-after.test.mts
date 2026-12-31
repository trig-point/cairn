import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { REVIEW_TOKENS_SUBJECT, REVIEWS_SUBJECT } from "@cairn/contract/tracked-work";
import { BOARD_AFTER_MAX_BYTES, BOARD_AFTER_MAX_STEPS, boardListLines, decodeBoardListTolerant } from "@cairn/contract/tracked-work-page";
import { createReviewHistory, dispatchReviewHistoryTool, openReviewHistory, openReviewRoundWriter, provisionReviewReceipts, type ReviewToolStore } from "@cairn/review-store";
import { readReviewTokens, readReviews } from "../src/host-review-reads.ts";
import { boardReviewsToRead } from "../src/tracked-work-board-after.ts";
import type { BoardFinding, BoardPass } from "../src/tracked-work-board-record.ts";
import { createTrackedWorkDispositions, type TrackedWorkAccess } from "../src/tracked-work-read.ts";
import { at, fleetOf, host, issue, laneOn, MINUTE, PROJECT, pull, START } from "./support/tracked-work-board-host.mts";

const [HEAD, NEXT] = ["a".repeat(40), "b".repeat(40)];
const atMinute = (minute: number) => START + minute * MINUTE;
const time = (minute: number) => at(atMinute(minute));

/** One host with real stores. Times are minutes after noon, and the answer is read as the command prints it. */
function board(context: TestContext) {
  const run = host(context, { "CAI-1": "started", "CAI-2": "completed" });
  assert.equal(run.store.changeBoardSetting({ projects: [run.store.listItems()[0]!.itemId] }, { kind: "host-command" }).kind, "saved");
  const on = (minute: number, act: () => void) => { run.now = atMinute(minute); act(); };
  const pass = (minute: number, change: Partial<BoardPass> = {}, commits: readonly { pullRequest: string; head: string; readMs: number }[] = []) => on(minute, () => assert.deepEqual(run.store.saveBoardPass({ atMs: run.now, rulesVersion: 1, setting: 1,
    answers: [], ended: [], cleared: [], recorded: { project: PROJECT, continues: minute > 0, order: "not-judged", commits }, ...change }), { kind: "saved" }));
  const step = (minute: number, key: string, name: string, target: object = {}): BoardFinding => ({ subject: { kind: "ticket", ref: issue(key) }, ticketKey: key, projects: [PROJECT], firstSeenMs: atMinute(minute),
    answer: { kind: "step", step: name, target: { ticket: key, ...target }, notJudged: [], oldestReadMs: null } });
  const status = (minute: number, number: number, state: string, more: object = {}) => on(minute, () => run.commit(pull(number), { role: "pr-status" },
    { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state, draft: false, checks: "passed", headOid: HEAD, ...more } }));
  const reviews = (minute: number, snapshot: object) => on(minute, () => run.commit(REVIEWS_SUBJECT, { role: "reviews" }, { snapshot: { tickets: [], pullRequests: [], ...snapshot } }));
  const access = { store: () => run.store, connections: [{ connectionId: "linear" }] } as unknown as TrackedWorkAccess;
  const route = createTrackedWorkDispositions(access, { now: () => run.now, board: { sessions: run.sessions, fleet: () => run.fleet! } })["tracked-work.slice.get"];
  const answer = (minute: number) => {
    run.now = atMinute(minute);
    const sent: { slice?: string }[] = [];
    assert.ok(route.kind === "handler");
    void (route.handle as (message: unknown, context: unknown) => void)({ type: "tracked-work.slice.get", requestId: "r1", version: "1", request: JSON.stringify({ list: "board" }) }, { operatorAccess: TEST_OPERATOR_ACCESS, send: (message: object) => sent.push(message) });
    const read = decodeBoardListTolerant(sent[0]?.slice ?? assert.fail(JSON.stringify(sent)));
    return read.ok ? read.value : assert.fail(read.detail);
  };
  const linesAt = (minute: number) => { const lines = boardListLines(answer(minute), (stamp) => stamp.slice(11, 16)); 
    const start = lines.findIndex((line) => line.startsWith("What happened"));
    assert.equal(lines[start + 1], "  Shows what Cairn has stored. Something that was there only briefly, or while a machine or the host was away, can be missing. A lane stands only where it was first and last seen. Of an open pull request only the last review round is stored, and of a ticket only the last approach check.");
    return lines.slice(start + 2); };
  return { run, on, pass, step, status, reviews, answer, linesAt };
}
type Board = ReturnType<typeof board>;

/** One good reading of every source at 12:10, with the pull request in `state`. */
function readAll({ run, on, status, reviews }: Board, state: string) {
  on(10, () => run.links("CAI-1", 7));
  status(10, 7, state);
  reviews(10, { tickets: [{ ticket: "CAI-1", check: null }], pullRequests: [{ repository: "o/r", number: 7, round: null }] });
}
const endsAt20 = { ended: [{ subject: { kind: "ticket" as const, ref: issue("CAI-1") }, reason: "no-answer" as const }] };

const CASES: readonly (readonly [name: string, act: (board: Board) => void, lines: readonly string[]])[] = [
  ["each thing stands at its own time under the step in force then, and one that was only seen says so", ({ run, on, pass, step, status, reviews }) => {
    pass(5, { answers: [step(5, "CAI-1", "start-build")] });
    on(10, () => run.see(fleetOf([laneOn("box", "CAI-1", "running", "builder")])));
    on(12, () => run.links("CAI-1", 7));
    pass(15, {}, [{ pullRequest: "o/r#7", head: HEAD, readMs: atMinute(14) }]);
    pass(20, { answers: [step(20, "CAI-1", "clear-to-merge", { pullRequest: "o/r#7", commit: HEAD })] }, [{ pullRequest: "o/r#7", head: NEXT, readMs: atMinute(20) }]);
    on(30, () => run.see(fleetOf([laneOn("box", "CAI-1", "running", "builder")])));
    on(31, () => run.see(fleetOf()));
    status(40, 7, "merged", { mergedAt: time(35) });
    on(40, () => run.links("CAI-1", 7));
    reviews(41, { tickets: [{ ticket: "CAI-1", check: { runId: "run-1", result: "approved", approved: 2, asked: 2, at: time(8) } }],
      pullRequests: [{ repository: "o/r", number: 7, round: { number: 2, result: "SHIP", commit: NEXT, at: time(24), worst: "none", touches: [] } }] });
    on(41, () => run.commit(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, { snapshot: { unnamedRounds: [], pullRequests: [{ repository: "o/r", number: 7, rounds: 2, counted: 0, uncounted: 2, withoutPool: 0, newInput: null, cachedInput: null, output: null,
      recorded: [{ recordedAt: time(18), startedAt: time(16), commit: HEAD, judged: true }, { recordedAt: time(25), commit: NEXT, judged: true }] }] } }));
  }, [
    "  CAI-1  Clear to merge (o/r#7, commit aaaaaaaaa), first seen 12:20, until now",
    "    12:20  Commit first seen: o/r#7, commit bbbbbbbbb",
    "    12:25  Review round recorded: o/r#7 round 2, SHIP, commit bbbbbbbbb",
    "    12:30  Lane last seen: box/builder",
    "    12:35  Merged: o/r#7, head aaaaaaaaa",
    "  CAI-1  Start the build, first seen 12:05, until 12:20",
    "    12:08  Approach check ended: run-1, approved, 2 of 2",
    "    12:10  Lane first seen: box/builder",
    "    12:14  Commit first seen: o/r#7, commit aaaaaaaaa",
    "    12:16  Review round started: o/r#7 round 1, commit aaaaaaaaa",
  ]],
  ["a source that cannot be read now is named, and an unknown repository is one", ({ run, on, pass, step, status }) => {
    on(2, () => run.links("CAI-1", 7, 8));
    status(3, 7, "open");
    on(4, () => run.commit(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, { snapshot: { unnamedRounds: [], pullRequests: [{ repository: "o/r", number: 7, rounds: null, counted: 0, uncounted: 0, withoutPool: 0, newInput: null, cachedInput: null, output: null, recorded: [] }] } }));
    pass(5, { answers: [step(5, "CAI-1", "start-review-round")] });
    run.fleet = fleetOf([], { laptop: "offline" });
  }, [
    "  CAI-1  Start a review round, first seen 12:05, until now",
    "    Nothing new seen",
    "    Lanes of laptop machine not read",
    "    Pull requests of o/r#8 not read",
    "    Approach checks not read",
    "    Review rounds of o/r#7 not read",
    "    Review rounds of o/r#8 not read",
  ]],
  ["a step that a lane ran through says that nothing new was seen", ({ run, on, pass, step, reviews }) => {
    const seen = () => run.see(fleetOf([laneOn("box", "CAI-1", "running", "builder")]));
    on(2, () => { run.links("CAI-1"); seen(); });
    pass(5, { answers: [step(5, "CAI-1", "start-build")] });
    on(10, seen);
    pass(20, { answers: [step(20, "CAI-1", "clean-up")] });
    on(30, () => { seen(); run.links("CAI-1"); });
    reviews(30, { tickets: [{ ticket: "CAI-1", check: null }] });
  }, [
    "  CAI-1  Clean up after the merge, first seen 12:20, until now",
    "    12:30  Lane last seen: box/builder",
    "  CAI-1  Start the build, first seen 12:05, until 12:20",
    "    Nothing new seen",
  ]],
  ["an answer without the ticket or the pull request is not read, a removed link is gone, and a damaged commit costs only itself", ({ run, on, pass, step, status, reviews }) => {
    on(1, () => run.merged("CAI-2", 8, "open"));
    on(2, () => run.links("CAI-2", 7, 9));
    status(3, 7, "open");
    status(3, 8, "merged", { mergedAt: time(6) });
    on(3, () => run.commit(pull(9), { role: "pr-status" }, { outcome: "absent" }));
    reviews(4, {});
    on(4, () => run.commit(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, { snapshot: { unnamedRounds: [], pullRequests: [] } }));
    pass(5, { answers: [step(5, "CAI-2", "start-review-round")] }, [{ pullRequest: "o/r#7", head: HEAD, readMs: atMinute(5) }, { pullRequest: "o/r#7", head: NEXT, readMs: atMinute(5) }]);
    run.openRows().exec("UPDATE board_commits SET pull_request = ' ' WHERE rowid = 2");
  }, [
    "  CAI-2  Start a review round, first seen 12:05, until now",
    "    12:05  Commit first seen: o/r#7, commit aaaaaaaaa",
    "    Approach checks not read",
    "    Review rounds of o/r#7 not read",
    "    Review rounds of o/r#9 not read",
    "  Commits that cannot be read: 1",
  ]],
  ["a source that was last read before the step ended is not read since, although a later try failed", (own) => {
    own.pass(5, { answers: [own.step(5, "CAI-1", "clear-to-merge")] });
    readAll(own, "open");
    own.on(10, () => own.run.links("CAI-1", 7, 8));
    own.status(10, 8, "merged", { mergedAt: time(9) });
    own.on(12, () => own.run.fail(pull(7), { role: "pr-status" }));
    own.pass(20, endsAt20);
  }, [
    "  CAI-1  Clear to merge, first seen 12:05, until 12:20",
    "    12:09  Merged: o/r#8, head aaaaaaaaa",
    "    Pull requests not read since 12:10",
    "    Pull requests of o/r#7 not read since 12:10",
    "    Approach checks not read since 12:10",
    "    Review rounds of o/r#7 not read since 12:10",
    "    Review rounds of o/r#8 not read",
  ]],
  ["while a step is in force, a source counts as read until its newest try fails", (own) => {
    own.pass(5, { answers: [own.step(5, "CAI-1", "clear-to-merge")] });
    readAll(own, "open");
    own.on(12, () => own.run.fail(pull(7), { role: "pr-status" }));
  }, [
    "  CAI-1  Clear to merge, first seen 12:05, until now",
    "    Nothing new seen",
    "    Pull requests of o/r#7 not read since 12:10",
  ]],
  ["a finished ticket keeps its check while the host asks on, a pull request closed without a merge is read, and an end in a gap is the latest", (own) => {
    own.pass(5, { answers: [own.step(5, "CAI-1", "clear-to-merge")] });
    own.pass(20, { ...endsAt20, afterGap: [endsAt20.ended[0]!.subject] });
    own.on(30, () => own.run.links("CAI-1", 7));
    own.status(30, 7, "closed");
    own.reviews(30, { tickets: [{ ticket: "CAI-1", check: { runId: "run-1", result: "approved", approved: 2, asked: 2, at: time(8) } }], pullRequests: [{ repository: "o/r", number: 7, round: null }] });
  }, [
    "  CAI-1  Clear to merge, first seen 12:05, until 12:20 at the latest",
    "    12:08  Approach check ended: run-1, approved, 2 of 2",
  ]],
  ["a check whose answer is gone is not read", (own) => {
    own.pass(5, { answers: [own.step(5, "CAI-1", "start-build")] });
    own.on(30, () => own.run.links("CAI-1"));
    own.reviews(25, { tickets: [{ ticket: "CAI-1", check: { runId: "run-1", result: "approved", approved: 2, asked: 2, at: time(8) } }] });
    own.reviews(30, {});
  }, [
    "  CAI-1  Start the build, first seen 12:05, until now",
    "    Nothing new seen",
    "    Approach checks not read",
  ]],
  ["an open pull request of an archived repository is asked about as a closed one", ({ run, on, pass, step, status }) => {
    pass(5, { answers: [step(5, "CAI-1", "clear-to-merge")] });
    on(10, () => run.links("CAI-1", 7));
    status(10, 7, "open", { archived: true });
    assert.deepEqual(boardReviewsToRead(run.store, run.now, assert.fail).pullRequests, ["o/r#7"]);
  }, [
    "  CAI-1  Clear to merge, first seen 12:05, until now",
    "    Nothing new seen",
    "    Approach checks not read",
    "    Review rounds of o/r#7 not read",
  ]],
  ["a merge that two tickets link stands on both", ({ run, on, pass, step, status, reviews }) => {
    pass(5, { answers: [step(5, "CAI-1", "clear-to-merge"), step(5, "CAI-2", "clear-to-merge")] });
    on(10, () => { run.links("CAI-1", 7); run.links("CAI-2", 7); });
    status(10, 7, "merged", { mergedAt: time(9) });
    reviews(10, { tickets: ["CAI-1", "CAI-2"].map((ticket) => ({ ticket, check: null })), pullRequests: [{ repository: "o/r", number: 7, round: null }] });
  }, ["CAI-1", "CAI-2"].flatMap((key) => [`  ${key}  Clear to merge, first seen 12:05, until now`, "    12:09  Merged: o/r#7, head aaaaaaaaa"])],
  ["a step ends with its stored end, not with the ticket's next step, and a damaged one ends the step before it", ({ run, pass, step }) => {
    pass(5, { answers: [step(5, "CAI-1", "start-build"), step(5, "CAI-2", "start-build")] });
    pass(20, { ended: [{ subject: { kind: "ticket", ref: issue("CAI-1") }, reason: "no-answer" }] });
    pass(30, { answers: [step(30, "CAI-1", "clean-up"), step(30, "CAI-2", "clean-up")] });
    run.openRows().exec(`UPDATE board_entries SET ended_ms = ${atMinute(50)} WHERE ticket_key = 'CAI-2' AND ended_ms IS NOT NULL; UPDATE board_entries SET answer = 'cut' WHERE ticket_key = 'CAI-2' AND first_seen_ms = (SELECT max(first_seen_ms) FROM board_entries)`);
  }, [
    ...[["CAI-1", "Clean up after the merge", "12:30, until now"], ["CAI-1", "Start the build", "12:05, until 12:20"], ["CAI-2", "Start the build", "12:05, until 12:30"]].flatMap(([key, name, times]) =>
      [`  ${key}  ${name}, first seen ${times}`, "    Nothing new seen", "    Pull requests not read", "    Approach checks not read"]),
    "  Recorded steps that cannot be read: 1",
    "Entries that cannot be read: CAI-2",
  ]],
  ["a pull request that was closed, reopened and merged has the merge of its last reading, whichever read gave it", ({ run, on, pass, step, status }) => {
    pass(5, { answers: [step(5, "CAI-2", "clear-to-merge")] });
    const repositoryRef = { connectionId: "github", externalId: "o/r" };
    const merge = (minute: number, number: number, snapshot: object) => {
      on(minute - 1, () => run.merged("CAI-2", number, "open"));
      on(minute, () => run.commit(pull(number), run.store.listObservations("merge", pull(number))[0]!.scope, { readAt: time(minute + 3), sourceChangedAt: time(minute - 1), snapshot: { repositoryRef, ...snapshot } }));
    };
    merge(20, 9, { state: "closed-unmerged" });
    status(20, 8, "closed");
    merge(30, 8, { state: "merged", deliveredRevision: "c".repeat(40), headOid: NEXT });
    // Begun after the merge's reading, but read before it.
    status(32, 8, "open");
    status(35, 9, "merged", { mergedAt: time(34) });
    on(36, () => run.links("CAI-2", 8, 9));
  }, [
    "  CAI-2  Clear to merge, first seen 12:05, until now",
    "    12:29  Merged: o/r#8, commit ccccccccc, head bbbbbbbbb",
    "    12:34  Merged: o/r#9, head aaaaaaaaa",
    "    Approach checks not read",
    "    Review rounds of o/r#8 not read",
    "    Review rounds of o/r#9 not read",
  ]],
  ["a merge without its time stands at the reading that saw it, and an answer about its rounds after a failed part is not read", ({ run, on, pass, step, status }) => {
    pass(5, { answers: [step(5, "CAI-1", "clear-to-merge")] });
    on(10, () => run.links("CAI-1", 7));
    status(30, 7, "merged");
    on(31, () => run.commit(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, { snapshot: { unnamedRounds: [], failure: "busy", pullRequests: [{ repository: "o/r", number: 7, rounds: 0, counted: 0, uncounted: 0, withoutPool: 0, newInput: null, cachedInput: null, output: null, recorded: [] }] } }));
  }, [
    "  CAI-1  Clear to merge, first seen 12:05, until now",
    "    12:30  Seen merged: o/r#7, head aaaaaaaaa",
    "    Approach checks not read",
    "    Review rounds of o/r#7 not read",
  ]],
  ["a ticket that moved to another team keeps its lane and its check under the key its plan still names, each once", ({ run, on, pass, step, reviews }) => {
    pass(5, { answers: [{ ...step(5, "CAI-1", "start-build"), ticketKey: "NEW-1" }] });
    on(10, () => { run.outside("CAI-1", "started"); run.see(fleetOf([laneOn("box", "CAI-1", "running", "builder")])); });
    const lane = laneOn("box", "CAI-1", "running", "builder");
    on(20, () => run.see(fleetOf([{ ...lane, message: { ...lane.message, sessionId: "session-later" } }])));
    reviews(20, { tickets: ["NEW-1", "CAI-1"].map((ticket) => ({ ticket, check: { runId: "run-1", result: "approved", approved: 2, asked: 2, at: time(8) } })) });
  }, [
    "  NEW-1  Start the build, first seen 12:05, until now",
    "    12:08  Approach check ended: run-1, approved, 2 of 2",
    "    12:10  Lane first seen: box/builder",
    "    12:20  Lane last seen: box/builder",
    "    Pull requests not read",
  ]],
  ["a step recorded under the key from before a move has the lane and the check of the new key, which the host asks for too", ({ run, on, pass, step, reviews }) => {
    pass(5, { answers: [{ ...step(5, "CAI-1", "start-build"), ticketKey: "OLD-1" }] });
    run.store.saveOutsideTickets("linear", new Map([["OLD-1", { failure: null, answer: { readAt: time(6), ticket: { issueId: "id-CAI-1", key: "NEW-1", url: "https://localhost/issue/NEW-1", statusName: "Started", category: "started" } } }]]));
    on(10, () => { run.links("CAI-1"); run.see(fleetOf([laneOn("box", "NEW-1", "running", "builder")])); });
    const { tickets } = boardReviewsToRead(run.store, run.now, assert.fail);
    assert.deepEqual(tickets, ["OLD-1", "NEW-1"]);
    reviews(20, { tickets: tickets.map((ticket) => ({ ticket, check: ticket === "NEW-1" ? { runId: "run-1", result: "approved", approved: 2, asked: 2, at: time(8) } : null })) });
  }, [
    "  OLD-1  Start the build, first seen 12:05, until now",
    "    12:08  Approach check ended: run-1, approved, 2 of 2",
    "    12:10  Lane first seen: box/builder",
    "    12:10  Lane last seen: box/builder",
  ]],
];
for (const [name, act, lines] of CASES) void test(name, (context) => {
  const own = board(context);
  own.run.see(fleetOf());
  own.pass(0);
  act(own);
  assert.deepEqual(own.linesAt(60), lines);
});

void test("a merged pull request's round stands at its start as the review store answers it, and at its record without one", async (context) => {
  const { run, on, pass, step, status, reviews, linesAt } = board(context);
  const folder = mkdtempSync(join(tmpdir(), "board-rounds-"));
  const options = { databasePath: join(folder, "reviews.sqlite"), environment: {} };
  const database = new DatabaseSync(options.databasePath);
  database.exec(`BEGIN; ${readFileSync(new URL("../../review-store/test/revision-2.sql", import.meta.url), "utf8")} INSERT INTO store_meta VALUES ('schema_revision', '2'); COMMIT`);
  database.close();
  const writer = openReviewRoundWriter(options);
  for (const [commit, minute, startedAt] of [[HEAD, 22, time(16)], [NEXT, 25, undefined]] as const) {
    assert.equal(writer.recordRound({ correlationId: `round-${minute}`, repo: "o/r", targetRef: commit, pr: 7, changedFiles: [], findings: [],
      census: [{ seatId: "codex", inspected: [], outcome: { status: "unavailable", reason: "busy" }, ...startedAt && { startedAt, durationMs: 1, durationSource: "measured", timedOut: false } }] }, time(minute)).ok, true);
  }
  writer.close();
  const history = openReviewHistory(options);
  context.after(() => { history.close(); rmSync(folder, { recursive: true, force: true }); });
  const store: ReviewToolStore = { ...history, write: () => assert.fail("a read writes nothing") };
  pass(0);
  pass(5, { answers: [step(5, "CAI-1", "start-review-round")] });
  pass(20, { answers: [step(20, "CAI-1", "clear-to-merge")] });
  on(30, () => run.links("CAI-1", 7));
  status(30, 7, "merged", { mergedAt: time(28) });
  reviews(30, { tickets: [{ ticket: "CAI-1", check: null }] });
  const answer = await readReviewTokens((operation) => Promise.resolve(dispatchReviewHistoryTool(operation, store)), { pullRequests: [{ repository: "o/r", number: 7 }], since: time(0) }, null, new AbortController().signal, () => new Date(run.now));
  run.commit(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, answer);
  run.see(fleetOf());
  assert.deepEqual(linesAt(60), [
    "  CAI-1  Clear to merge, first seen 12:20, until now",
    "    12:25  Review round recorded: o/r#7 round 2, commit bbbbbbbbb",
    "    12:28  Merged: o/r#7, head aaaaaaaaa",
    "  CAI-1  Start a review round, first seen 12:05, until 12:20",
    "    12:16  Review round started: o/r#7 round 1, commit aaaaaaaaa",
  ]);
});

void test("a step that stands on commits nobody reviewed says so in its open line and in its history", (context) => {
  const { pass, step, linesAt, answer } = board(context);
  pass(0);
  const found = step(5, "CAI-1", "clear-to-merge");
  pass(5, { answers: [{ ...found, answer: { ...found.answer, notJudged: ["commits-since-review"] } }] });
  const text = "Clear to merge, later commits not reviewed";
  assert.ok(boardListLines(answer(6), (stamp) => stamp).some((line) => line.includes(`Step: ${text}, since`)));
  assert.ok(linesAt(6).some((line) => line.includes(`CAI-1  ${text}, first seen`)));
});

void test("this part keeps its own two limits, with the steps in force first, and goes before any open step when the reply is too large", (context) => {
  const read = (name: string, open: number, ended: number) => {
    const { pass, step, answer } = board(context);
    pass(0);
    const answers = (from: number, count: number, minute: number) => Array.from({ length: count }, (_, index) => step(minute, `BIG-${from + index}`, "start-build", { pullRequest: name }));
    pass(1, { answers: answers(0, open, 1) });
    pass(2, { answers: answers(open, ended, 2) });
    pass(3, { ended: answers(open, ended, 2).map(({ subject }) => ({ subject, reason: "no-answer" as const })) });
    const { after, projects: [project] } = answer(4);
    assert.ok(after !== undefined && after !== "not-read" && project?.named);
    assert.equal(after.steps.length + after.leftOut, open + ended);
    return { rows: after.steps, entries: [project.entries.length, project.leftOut] };
  };
  const { rows } = read("o/r#1", 3, 60);
  assert.deepEqual([rows.length, rows.slice(0, 4).map(({ until }) => until === null)], [BOARD_AFTER_MAX_STEPS, [true, true, true, false]]);
  const wide = read(`o/r#${"9".repeat(900)}`, 3, 60).rows;
  const bytes = wide.reduce((total, row) => total + Buffer.byteLength(JSON.stringify(row)), 0);
  assert.ok(wide.length < BOARD_AFTER_MAX_STEPS && bytes <= BOARD_AFTER_MAX_BYTES && bytes > BOARD_AFTER_MAX_BYTES - 2_000, `${wide.length} rows, ${bytes} bytes`);
  const full = read("o/r#1", 1_200, 0);
  assert.ok(full.rows.length < BOARD_AFTER_MAX_STEPS);
  assert.deepEqual(full.entries, [1_200, 0]);
});

void test("a table that cannot be read costs this part only", (context) => {
  const { run, pass, step, answer } = board(context);
  pass(0);
  pass(5, { answers: [step(5, "CAI-1", "start-build")] });
  run.openRows().exec("DROP TABLE board_commits");
  const list = answer(6);
  assert.equal(list.projects[0]?.named && list.projects[0].entries.length, 1);
  assert.equal(boardListLines(list, String).at(-1), "Could not read what happened");
});

void test("it reads only the commits of the record, and nothing beyond the steps when there is none", (context) => {
  const { run, pass, step, linesAt } = board(context);
  pass(0);
  run.openRows().exec("ALTER TABLE board_commits RENAME TO kept");
  assert.deepEqual(linesAt(1), ["  No step recorded"]);
  run.openRows().exec("ALTER TABLE kept RENAME TO board_commits");
  pass(5, { answers: [step(5, "CAI-1", "start-build")] });
  run.openRows().exec("DROP TABLE board_orders");
  assert.equal(linesAt(6)[0], "  CAI-1  Start the build, first seen 12:05, until now");
});

void test("what happened after a step names a renamed repository by its present name and finds its last round", (context) => {
  const { run, on, pass, step, status, reviews, linesAt } = board(context);
  pass(0);
  pass(5, { answers: [step(5, "CAI-1", "clear-to-merge", { pullRequest: "o/r#7", commit: HEAD })] });
  on(10, () => run.links("CAI-1", 7));
  status(10, 7, "open");
  reviews(10, { links: [{ githubId: 7, present: "new/engine", first: "o/r", names: ["o/r", "new/engine"] }], tickets: [{ ticket: "CAI-1", check: null }],
    pullRequests: [{ repository: "o/r", number: 7, round: { number: 1, result: "SHIP", commit: HEAD, at: time(8), worst: "none", touches: [] } }] });
  run.see(fleetOf());
  const lines = linesAt(20).join("\n");
  assert.match(lines, /Clear to merge \(new\/engine#7, commit/u);
  assert.doesNotMatch(lines, /o\/r#/u);
});

void test("CAI-8028: split review halves collapse into logical board timeline rounds without duplicate last-round entries", async (context) => {
  const { run, on, pass, step, status, linesAt } = board(context);
  const folder = mkdtempSync(join(tmpdir(), "board-split-rounds-"));
  const options = { databasePath: join(folder, "reviews.sqlite"), environment: {} };
  createReviewHistory(options.databasePath);
  provisionReviewReceipts(options);
  const writer = openReviewRoundWriter(options);
  context.after(() => { writer.close(); rmSync(folder, { recursive: true, force: true }); });
  let op = 0;
  const invoke = (operation: Parameters<typeof dispatchReviewHistoryTool>[0], recordedAt?: string) => {
    const history = openReviewHistory(options);
    try {
      return dispatchReviewHistoryTool(operation, { ...history, write: (req) => writer.writeWithReceipt({ callerNodeId: "box", operationId: `op-${++op}` }, req) }, recordedAt);
    } finally { history.close(); }
  };
  for (const [runId, commit, leftOut, minute] of [["r1a", HEAD, "src/b.ts", 16], ["r1b", HEAD, "src/a.ts", 18], ["r2a", NEXT, "src/b.ts", 22], ["r2b", NEXT, "src/a.ts", 24]] as const) {
    const atIso = time(minute);
    assert.equal(invoke({ name: "review_run_record", operationId: `run-${runId}`, arguments: {
      version: 1, runId, repository: "o/r", commit, tree: "c".repeat(40), targetBranch: "main", targetCommit: "d".repeat(40), mergeBase: "d".repeat(40),
      changedFiles: ["src/a.ts", "src/b.ts"], filesNotInPatch: [leftOut], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null,
      pullRequest: { repository: "o/r", number: 7 }, brief: { text: "Review", bytes: 6, sha256: "e".repeat(64) },
      seats: [
        { seatId: "codex-gpt-6.2-sol", askedModel: "gpt-6.2-sol", cannotRunHere: false, votes: true, status: "reviewed", verdict: "SHIP", text: "VERDICT: SHIP", startedAt: atIso, durationMs: 1, durationSource: "measured", timedOut: false },
        { seatId: "sonnet", askedModel: "sonnet", cannotRunHere: false, votes: true, status: "reviewed", verdict: "SHIP", text: "VERDICT: SHIP", startedAt: atIso, durationMs: 1, durationSource: "measured", timedOut: false },
      ],
      setUp: [{ seatId: "codex-gpt-6.2-sol", state: "set-up" }, { seatId: "sonnet", state: "set-up" }],
    } }, atIso).outcome, "tool-result");
    assert.equal(invoke({ name: "review_findings_record", operationId: `f-${runId}`, arguments: { runId, pr: 7, findings: [] } }, atIso).outcome, "tool-result");
  }
  pass(0);
  pass(5, { answers: [step(5, "CAI-1", "start-review-round")] });
  pass(20, { answers: [step(20, "CAI-1", "clear-to-merge")] });
  on(30, () => run.links("CAI-1", 7));
  status(30, 7, "merged", { mergedAt: time(28) });
  const readHost = (operation: Parameters<typeof dispatchReviewHistoryTool>[0]) => Promise.resolve(invoke(operation));
  run.commit(REVIEWS_SUBJECT, { role: "reviews" }, await readReviews(readHost, { pullRequests: [{ repository: "o/r", number: 7, head: NEXT }], tickets: ["CAI-1"] }, () => new Date(run.now)));
  run.commit(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, await readReviewTokens(readHost, { pullRequests: [{ repository: "o/r", number: 7 }], since: time(0) }, null, new AbortController().signal, () => new Date(run.now)));
  run.see(fleetOf());
  assert.deepEqual(linesAt(60), [
    "  CAI-1  Clear to merge, first seen 12:20, until now",
    "    12:22  Review round started: o/r#7 round 2, SHIP, commit bbbbbbbbb",
    "    12:28  Merged: o/r#7, head aaaaaaaaa",
    "  CAI-1  Start a review round, first seen 12:05, until 12:20",
    "    12:16  Review round started: o/r#7 round 1, commit aaaaaaaaa",
  ]);
});
