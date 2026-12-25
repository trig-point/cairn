import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewRound } from "@cairn/contract/tracked-work";
import { BOARD_STEPS, BOARD_STOPS, boardStep, endsWithTicket, isStopGone, type BoardInput, type BoardSettings } from "../src/tracked-work-board-step.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const read = <Value,>(value: Value, minutes = 1) => ({ value, readAt: ago(minutes) });

type Ticket = Extract<BoardInput["ticket"], { value: unknown }>["value"];
type Task = NonNullable<Extract<BoardInput["plan"], { value: unknown }>["value"]>[number];
type PullRequest = BoardInput["pullRequests"]["open"][number];
type State = BoardInput["lanes"]["seen"][number]["state"];

const ticket = (patch: Partial<Ticket> = {}) => ({ ticket: read<Ticket>({ category: "unstarted", classLabels: ["standard"], urgent: false, blockedBy: [], ...patch }) });
const STARTED = ticket({ category: "started" });
const JUDGMENT = ticket({ classLabels: ["judgment"] });
const DONE = ticket({ category: "completed" });
const plan = (...tasks: Partial<Task>[]) => ({ plan: read(tasks.map((task): Task => ({ task: "1.1", ticketClass: "standard", noPr: false, hold: null, ...task }))) });
const lanes = (states: readonly State[], more: Partial<BoardInput["lanes"]> = {}, onRun = false) =>
  ({ lanes: { seen: states.map((state, index) => ({ node: "host-a", name: `lane-${index + 1}`, state, onRun })), doubt: null, lastSeenOn: [], silent: [], ...more } });
const IDLE = lanes(["waiting"]);
/** The ticket's own lane was last seen on a machine that is off now, or only some other machine is off. */
const HIDDEN = lanes([], { lastSeenOn: ["host-b"] });
const ELSEWHERE = lanes([], { silent: ["host-b"] });
const round = (result: ReviewRound["result"], commit: string, worst: ReviewRound["worst"], patch: Partial<ReviewRound> = {}): ReviewRound => ({ number: 1, result, commit, at: ago(30), worst, touches: [], ...patch });
/** One open pull request at head A whose checks passed, on a started ticket. */
const pull = (review: ReviewRound | null | PullRequest["review"], patch: Partial<PullRequest> = {}) => ({ ...STARTED, pullRequests: { closed: null, doubt: null, readAt: ago(2), open: [
  { id: "o/r#7", head: "A", draft: false, checks: "passed" as const, readAt: ago(3), review: review !== null && ("doubt" in review || "value" in review) ? review : read(review, 4), ...patch }] } });
const noPull = (patch: Partial<BoardInput["pullRequests"]>) => ({ pullRequests: { open: [], closed: null, doubt: null, readAt: ago(2), ...patch } });
const check = (result: "approved" | "approved-with-requirements" | "not-approved") => ({ ...JUDGMENT, approach: read({ runId: "run-2", result, approved: 2, asked: 2, at: ago(60) }) });
const delivery = (open: readonly string[], merged: string | null) => ({ ...DONE, delivery: read({ open, merged }) });

const inputOf = (patch: Partial<BoardInput>): BoardInput => ({ now: NOW, issue: "issue-1", key: "CAI-1", ...ticket(), ...plan({}), unconfirmed: "none", ...lanes([]), questions: { value: [], readAt: null }, ...noPull({}),
  delivery: { doubt: "pending" }, approach: read(null), requirements: "not-recorded", ...patch });
const SETTINGS: BoardSettings = { operatorFromRound: 4, operatorSteps: new Set(), clearedCauses: new Set() };
const answer = (patch: Partial<BoardInput>, settings: Partial<BoardSettings> = {}) => boardStep(inputOf(patch), { ...SETTINGS, ...settings });
const nameOf = (result: ReturnType<typeof answer>) => result.kind === "step" ? result.step : result.type;

type Row = readonly [rule: string, expected: string, patch: Partial<BoardInput>, settings?: Partial<BoardSettings>];
const outcomes = (rows: readonly Row[]) => rows.map(([rule, , patch, settings]) => [rule, nameOf(answer(patch, settings))]);
const expected = (rows: readonly Row[]) => rows.map(([rule, name]) => [rule, name]);

const STOPS: Readonly<Record<string, string>> = {
  "tickets-not-read": "broken read-linear unread", "plan-not-read": "broken read-plan unread", "earlier-task-not-read": "broken read-earlier-ticket unread",
  "questions-not-read": "broken read-questions unread", "lanes-not-read": "broken read-lanes unread", "lane-state-unknown": "broken look-at-lane unread",
  "lane-not-visible": "broken connect-machine unread", "pull-requests-not-read": "broken read-pull-requests unread", "checks-not-read": "broken read-checks unread",
  "review-not-read": "broken read-reviews unread", "review-too-old": "broken read-reviews unread", "review-result-not-recorded": "broken record-round unread",
  "review-worst-not-recorded": "broken record-round unread", "review-touches-not-recorded": "broken record-round unread", "class-not-read": "broken read-linear unread",
  "approach-not-read": "broken read-reviews unread", "requirements-not-recorded": "broken look-for-requirements unread", "merge-not-read": "broken read-merge unread",
  "start-not-confirmed": "broken confirm-or-end-start", "same-stop-again": "broken find-cause",
  "waits-for-task": "waits finish-earlier-task", "waits-for-event": "waits take-event-out-of-plan", "waits-for-blocker": "waits finish-blocker", "checks-pending": "waits wait-for-checks",
  "two-lanes": "decision close-one-lane", "two-pull-requests": "decision close-one-pull-request", "operator-question": "decision answer-question", "lane-asks": "decision answer-lane",
  "lane-blocked": "decision unblock-lane", "lane-without-pull-request": "decision look-at-ticket", "started-without-work": "decision look-at-ticket", "pull-request-closed": "decision look-at-ticket",
  "findings-without-lane": "decision start-fix-lane", "failed-checks-without-lane": "decision start-fix-lane", "no-checks": "decision start-checks", "hold-without-findings": "decision decide-on-hold",
  "head-not-reviewed": "decision decide-on-new-commits", "round-needs-operator": "decision ask-operator", "step-needs-operator": "decision ask-operator", draft: "decision mark-ready-or-close",
  "not-in-plan": "decision add-to-plan", "no-pull-request-task": "decision do-task-by-hand", "no-class": "decision set-class", "class-label-differs": "decision correct-label",
  "approach-not-approved": "decision run-new-check", "open-after-finish": "decision merge-or-close", "finished-without-merge": "decision look-at-ticket", "not-covered": "decision judge-ticket",
};
const STEPS: Readonly<Record<string, string>> = {
  "approach-check": "check-running-or-older account-limit container-ticket", "copy-requirements": "container-ticket", "start-build": "free-places account-limit container-ticket",
  "start-review-round": "round-running finding-outcomes account-limit unpushed-work", "send-findings-back": "finding-outcomes account-limit unpushed-work",
  "clear-to-merge": "required-checks base-and-mergeability finding-outcomes unpushed-work", "clean-up": "unpushed-work", "nothing-to-do": "",
};

const DONE_ALONE = delivery([], "o/r#7");
const CLOSED_IN_DOUBT = noPull({ closed: "o/r#7", doubt: "pull-request-older-than-work" });
const TWO_OPEN = { ...pull(null).pullRequests, open: [...pull(null).pullRequests.open, ...pull(null, { id: "o/r#8" }).pullRequests.open] };
const RULES: readonly Row[] = [
  ["the ticket list could not be read", "tickets-not-read", { ticket: { doubt: "failed" } }],
  ["the plan could not be read", "plan-not-read", { plan: { doubt: "stale" } }],
  ["a start is not confirmed", "start-not-confirmed", { unconfirmed: "held", ...lanes(["running", "running"]) }],
  ["two lanes, one of them at work", "two-lanes", lanes(["running", "waiting"])],
  ["a start is on its way", "nothing-to-do", { unconfirmed: "sending" }],
  ["a start is on its way beside an idle lane", "nothing-to-do", { ...IDLE, unconfirmed: "sending" }],
  ["two open pull requests", "two-pull-requests", { ...IDLE, pullRequests: TWO_OPEN }],
  ["two open pull requests, one read in doubt", "pull-requests-not-read", { ...IDLE, pullRequests: { ...TWO_OPEN, doubt: "pull-request-older-than-work" } }],
  ["two open pull requests, one read in doubt, and a lane works", "nothing-to-do", { ...lanes(["running"]), pullRequests: { ...TWO_OPEN, doubt: "pull-request-older-than-work" } }],
  ["an open question beside a working lane", "operator-question", { ...lanes(["running"]), questions: { value: ["ask-1"], readAt: null } }],
  ["the questions could not be read", "questions-not-read", { questions: { doubt: "failed" } }],
  ["a lane asks", "lane-asks", lanes(["question"])],
  ["a lane is blocked", "lane-blocked", lanes(["blocked"])],
  ["a lane's state is unknown", "lane-state-unknown", lanes(["unknown"])],
  ["a second lane may be hidden", "lanes-not-read", lanes(["running"], { doubt: "machine-list-not-current" })],
  ["a lane works on findings", "nothing-to-do", { ...pull(round("HOLD", "A", "critical")), ...lanes(["running"]) }],
  ["a lane starts", "nothing-to-do", { ...pull(null), ...lanes(["starting"]) }],
  ["a lane waits for its run", "nothing-to-do", { ...pull(null), ...lanes(["waiting"], {}, true) }],
  ["the plan holds a ticket with a lane", "nothing-to-do", { ...lanes(["running"]), ...plan({ hold: { event: "a release" } }) }],
  ["a second pull request may be hidden", "pull-requests-not-read", { pullRequests: { ...pull(null).pullRequests, doubt: "pull-requests-too-old" } }],
  ["started, and its pull requests were not read", "pull-requests-not-read", { ...STARTED, ...noPull({ doubt: "pull-requests-failed" }) }],
  ["started, and its pull request was closed", "pull-request-closed", { ...STARTED, ...noPull({ closed: "o/r#7" }) }],
  ["ready, and its closed pull request was read before the last work", "pull-requests-not-read", CLOSED_IN_DOUBT],
  ["the same, and the plan holds it", "waits-for-event", { ...CLOSED_IN_DOUBT, ...plan({ hold: { event: "a release" } }) }],
  ["the same, and a blocker is open", "waits-for-blocker", { ...CLOSED_IN_DOUBT, ...ticket({ blockedBy: ["CAI-9"] }) }],
  ["the same, but not in the plan", "not-in-plan", { ...CLOSED_IN_DOUBT, ...plan() }],
  ["the same, but Urgent and not in the plan, so no read follows", "pull-request-closed", { ...CLOSED_IN_DOUBT, ...ticket({ urgent: true }), ...plan() }],
  ["the same, but in a project without a plan, so no read follows", "pull-request-closed", { ...CLOSED_IN_DOUBT, plan: read(null) }],
  ["an idle lane without a pull request", "lane-without-pull-request", { ...STARTED, ...IDLE }],
  ["started, and another machine is silent", "started-without-work", { ...STARTED, ...ELSEWHERE }],
  ["its lane was on a silent machine, findings open", "lane-not-visible", { ...pull(round("HOLD", "A", "high")), ...HIDDEN }],
  ["another machine is silent, findings open", "findings-without-lane", { ...pull(round("HOLD", "A", "high")), ...ELSEWHERE }],
  ["its lane was on a silent machine, clear otherwise", "lane-not-visible", { ...pull(round("SHIP", "A", "none")), ...HIDDEN }],
  ["another machine is silent, clear otherwise", "clear-to-merge", { ...pull(round("SHIP", "A", "none")), ...ELSEWHERE }],
  ["its lane was on a silent machine, and the plan holds it", "lane-not-visible", { ...HIDDEN, ...plan({ hold: { event: "a release" } }) }],
  ["ready, and another machine is silent", "start-build", ELSEWHERE],
  ["merged, and its lane was on a silent machine", "lane-not-visible", { ...delivery([], "o/r#7"), ...HIDDEN }],
  ["merged, and another machine is silent", "nothing-to-do", { ...delivery([], "o/r#7"), ...ELSEWHERE }],
  ["merged, its lane is idle and another machine is silent", "clean-up", { ...delivery([], "o/r#7"), ...lanes(["waiting"], { silent: ["host-b"] }) }],
  ["its lane is idle here, and one was on a silent machine", "clear-to-merge", { ...pull(round("SHIP", "A", "none")), ...lanes(["waiting"], { lastSeenOn: ["host-b"] }) }],
  ["ready, no lane seen, and the lanes were not read", "lanes-not-read", lanes([], { doubt: "lanes-not-read" })],
  ["started, with nothing to see", "started-without-work", { ...STARTED, ...plan({ hold: { event: "a release" } }) }],
  ["not in the project's plan", "not-in-plan", plan()],
  ["Urgent and not in the plan", "start-build", { ...ticket({ urgent: true }), ...plan() }],
  ["a project without a plan", "start-build", { plan: read(null) }],
  ["one of two plans waits for a task", "waits-for-task", plan({}, { hold: { task: "1.0", ticket: "CAI-9" } })],
  ["waits for an event, pull requests never read", "waits-for-event", { ...plan({ hold: { event: "a release" } }), ...noPull({ doubt: "pull-requests-not-read" }) }],
  ["an earlier ticket could not be read", "earlier-task-not-read", plan({ hold: "not-read" })],
  ["an open blocker in Linear", "waits-for-blocker", ticket({ blockedBy: ["CAI-9"] })],
  ["a task without a pull request", "no-pull-request-task", plan({ noPr: true })],
  ["in triage", "not-covered", ticket({ category: "triage" })],
  ["ready, and its pull requests were not read", "pull-requests-not-read", noPull({ doubt: "pull-requests-not-read" })],
  ["the labels were not read", "class-not-read", ticket({ classLabels: null })],
  ["neither a label nor the plan has a class", "no-class", { ...ticket({ classLabels: [] }), ...plan({ ticketClass: null }) }],
  ["only the plan says judgment", "class-label-differs", plan({}, { ticketClass: "judgment" })],
  ["only the label says judgment", "approach-check", JUDGMENT],
  ["the check could not be read", "approach-not-read", { ...JUDGMENT, approach: { doubt: "not-read" } }],
  ["the check did not approve", "approach-not-approved", check("not-approved")],
  ["the check approved", "start-build", check("approved")],
  ["requirements, and nobody recorded whether they are in the ticket", "requirements-not-recorded", check("approved-with-requirements")],
  ["requirements of an older check are in the ticket", "requirements-not-recorded", { ...check("approved-with-requirements"), requirements: { run: "run-1", inTicket: true } }],
  ["requirements are not in the ticket", "copy-requirements", { ...check("approved-with-requirements"), requirements: { run: "run-2", inTicket: false } }],
  ["requirements are in the ticket", "start-build", { ...check("approved-with-requirements"), requirements: { run: "run-2", inTicket: true } }],
  ["the review was not read", "review-not-read", pull({ doubt: "failed" })],
  ["the review read is old", "review-too-old", pull({ doubt: "too-old" })],
  ["the review was read before the last work", "review-too-old", pull({ doubt: "older-than-work" })],
  ["a draft whose review was read before the last work", "review-too-old", { ...pull({ doubt: "older-than-work" }, { draft: true }), ...IDLE }],
  ["the round has no result", "review-result-not-recorded", pull(round("not-recorded", "A", "none"))],
  ["nobody recorded what the findings touch", "review-touches-not-recorded", pull(round("SHIP", "A", "none", { touches: ["not-recorded"] }))],
  ["SHIP, a low finding touches keys", "send-findings-back", { ...pull(round("SHIP", "A", "low", { touches: ["keys"] })), ...IDLE }],
  ["SHIP, high open", "send-findings-back", { ...pull(round("SHIP", "A", "high")), ...IDLE }],
  ["findings and no lane", "findings-without-lane", pull(round("HOLD", "A", "medium"))],
  ["HOLD with only low open", "hold-without-findings", { ...pull(round("HOLD", "A", "low")), ...IDLE }],
  ["another commit after findings that touch money", "start-review-round", pull(round("SHIP", "B", "low", { touches: ["money"] }))],
  ["never reviewed, and every round needs the operator", "round-needs-operator", pull(null), { operatorFromRound: 1 }],
  ["a draft that shipped", "draft", { ...pull(round("SHIP", "A", "none"), { draft: true }), ...IDLE }],
  ["a draft held on another commit", "draft", { ...pull(round("HOLD", "B", "high"), { draft: true }), ...IDLE }],
  ["a draft held on this commit", "send-findings-back", { ...pull(round("HOLD", "A", "high"), { draft: true }), ...IDLE }],
  ["checks failed", "send-findings-back", { ...pull(round("SHIP", "A", "none"), { checks: "failed" }), ...IDLE }],
  ["checks failed and no lane", "failed-checks-without-lane", pull(round("SHIP", "A", "none"), { checks: "failed" })],
  ["checks unknown", "checks-not-read", pull(round("SHIP", "A", "none"), { checks: "unknown" })],
  ["no checks", "no-checks", pull(round("SHIP", "A", "none"), { checks: "none" })],
  ["the operator keeps merges", "step-needs-operator", pull(round("SHIP", "A", "none")), { operatorSteps: new Set(["clear-to-merge"] as const) }],
  ["finished, and the merge was not read", "merge-not-read", DONE],
  ["finished with an open pull request", "open-after-finish", { ...delivery(["o/r#8"], "o/r#7"), ...IDLE }],
  ["finished, a start is not confirmed", "start-not-confirmed", { ...delivery([], "o/r#7"), unconfirmed: "held" }],
  ["finished, and a start is on its way beside its idle lane", "nothing-to-do", { ...delivery([], "o/r#7"), ...IDLE, unconfirmed: "sending" }],
  ["finished and nobody on it, without a plan read", "nothing-to-do", { ...delivery([], "o/r#7"), plan: { doubt: "stale" } }],
  ["finished, and its lane still works", "nothing-to-do", { ...delivery([], "o/r#7"), ...lanes(["running"]) }],
  ["merged, and its lane is idle", "clean-up", { ...delivery([], "o/r#7"), ...IDLE }],
  ["finished without a merge, and its lane is idle", "finished-without-merge", { ...delivery([], null), ...IDLE }],
];

const REPLAY: readonly Row[] = [
  ["HOLD on A, head A, medium open, idle lane", "send-findings-back", { ...pull(round("HOLD", "A", "medium")), ...IDLE }],
  ["then SHIP on B, medium open, head D after two merges of main", "head-not-reviewed", { ...pull(round("SHIP", "B", "medium", { number: 2 }), { head: "D" }), ...IDLE }],
  ["round 2 is HOLD on A with medium open, head B", "head-not-reviewed", pull(round("HOLD", "A", "medium", { number: 2 }), { head: "B" }), { operatorFromRound: 3 }],
  ["round 2 is HOLD on A with critical open, head B", "round-needs-operator", pull(round("HOLD", "A", "critical", { number: 2 }), { head: "B" }), { operatorFromRound: 3 }],
  ["SHIP on A, nothing open, head A, checks passed", "clear-to-merge", pull(round("SHIP", "A", "none"))],
  ["the same with checks pending", "checks-pending", pull(round("SHIP", "A", "none"), { checks: "pending" })],
  ["SHIP on A with low open, head B", "head-not-reviewed", pull(round("SHIP", "A", "low"), { head: "B" })],
  ["SHIP on A, critical open, head B", "start-review-round", pull(round("SHIP", "A", "critical"), { head: "B" })],
  ["no recorded round", "start-review-round", pull(null)],
  ["a round without severity", "review-worst-not-recorded", pull(round("SHIP", "A", "not-recorded"))],
  ["judgment without a recorded check", "approach-check", { ...JUDGMENT, ...plan({ ticketClass: "judgment" }) }],
  ["judgment, approved with requirements", "requirements-not-recorded", check("approved-with-requirements")],
  ["waits for another task of the plan", "waits-for-task", plan({ hold: { task: "9.6", ticket: "CAI-9" } })],
  ["standard, and ready since a minute", "start-build", {}],
];

void test("the steps and the stops, with each group and action, are exactly the written list", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(BOARD_STEPS).map(([name, words]) => [name, words.join(" ")])), STEPS);
  assert.deepEqual(Object.fromEntries(Object.entries(BOARD_STOPS).map(([name, { group, action, unread }]) => [name, `${group} ${action}${unread ? " unread" : ""}`])), STOPS);
});

void test("each rule gives its one step or stop, and the rows reach every one of them", () => {
  assert.deepEqual(outcomes(RULES), expected(RULES));
  const reached = new Set([...RULES, ...REPLAY].map(([, name]) => name));
  assert.deepEqual([...Object.keys(STEPS), ...Object.keys(STOPS)].filter((name) => !reached.has(name)), ["same-stop-again"]);
});

void test("the pull requests and tickets of Dec 24 get the step or stop that was right", () => {
  assert.deepEqual(outcomes(REPLAY), expected(REPLAY));
});

void test("a step names its target, the age of its oldest read and what nobody judged", () => {
  const sent = answer({ ...pull(round("HOLD", "A", "medium", { number: 2 })), ...IDLE, ticket: { ...STARTED.ticket, readAt: ago(9) }, unconfirmed: "not-recorded" });
  assert.deepEqual(sent, { kind: "step", step: "send-findings-back", target: { ticket: "CAI-1", pullRequest: "o/r#7", commit: "A", lane: { node: "host-a", name: "lane-1" }, round: 2 },
    notJudged: ["finding-outcomes", "account-limit", "unpushed-work", "question-without-ticket", "unconfirmed-start-or-message"], oldestReadMs: 9 * 60_000 });
  const targetOf = (...given: Parameters<typeof answer>) => { const result = answer(...given); return result.kind === "step" ? result.target : result.type; };
  assert.deepEqual(targetOf(pull(round("SHIP", "B", "critical"))), { ticket: "CAI-1", pullRequest: "o/r#7", commit: "A", round: 2 });
  assert.deepEqual(targetOf(pull(round("SHIP", "A", "none"))), { ticket: "CAI-1", pullRequest: "o/r#7", commit: "A", round: 1 });
  assert.deepEqual(targetOf({ ...pull(round("SHIP", "A", "none"), { checks: "failed" }), ...IDLE }), { ticket: "CAI-1", pullRequest: "o/r#7", commit: "A", lane: { node: "host-a", name: "lane-1" }, checks: "failed" });
  assert.deepEqual(targetOf({ ...delivery([], "o/r#7"), ...IDLE }), { ticket: "CAI-1", pullRequest: "o/r#7", lane: { node: "host-a", name: "lane-1" } });
  for (const patch of [{}, DONE_ALONE]) assert.deepEqual(targetOf({ ...patch, unconfirmed: "sending" }), { ticket: "CAI-1", start: "sending" });
  assert.deepEqual(answer(ELSEWHERE).notJudged, ["free-places", "account-limit", "container-ticket", "question-without-ticket", "silent-machines"]);
  const [kept, alone, hidden] = [answer(ELSEWHERE, { operatorSteps: new Set(["start-build"]) }), answer({ ...STARTED, ...ELSEWHERE }), answer(HIDDEN)];
  assert.ok(kept.kind === "stop" && alone.kind === "stop" && hidden.kind === "stop");
  assert.deepEqual([kept.type, kept.notJudged], ["step-needs-operator", answer(ELSEWHERE).notJudged]);
  assert.deepEqual([alone.facts, hidden.facts], [{ machines: ["host-b"] }, { machines: ["host-b"] }]);
  const minutesOld = (patch: Partial<BoardInput>) => answer(patch).oldestReadMs! / 60_000;
  const [first] = pull(null).pullRequests.open;
  assert.equal(minutesOld({ questions: read([], 7) }), 7);
  assert.equal(minutesOld({ pullRequests: { ...pull(null).pullRequests, open: [first!, { ...first!, id: "o/r#8", readAt: ago(8) }] } }), 8);
  assert.equal(minutesOld({ ...delivery([], "o/r#7"), ...IDLE, questions: read([], 7) }), 7);
  assert.equal(minutesOld({ ...DONE, delivery: read({ open: [], merged: "o/r#7" }, 6) }), 6);
  assert.deepEqual(answer({ plan: read(null) }).notJudged.at(-1), "may-need-no-pull-request");
  const unreviewed = answer(pull(round("SHIP", "B", "low")));
  assert.ok(unreviewed.kind === "stop");
  assert.deepEqual([unreviewed.facts, unreviewed.notJudged], [{ pullRequest: "o/r#7", round: 1, result: "SHIP", worst: "low", touches: [], commit: "B", head: "A" }, ["merges-main-only"]]);
});

void test("a cleared stop that comes back on another commit or machine is a stop of its own, unless it waits, could not be checked or returns in normal work", () => {
  const again = (first: Partial<BoardInput>, second: Partial<BoardInput>, settings: Partial<BoardSettings> = {}) => {
    const stopped = answer(first, settings);
    assert.ok(stopped.kind === "stop");
    return nameOf(answer(second, { ...settings, clearedCauses: new Set([stopped.cause]) }));
  };
  const held = (commit: string) => pull(round("HOLD", commit, "low"), { head: commit });
  const failed = (commit: string, checks: "none" | "pending" | "unknown") => pull(round("SHIP", commit, "none"), { head: commit, checks });
  assert.equal(again(held("A"), held("B")), "same-stop-again");
  assert.equal(again({ ...STARTED, ...IDLE }, { ...STARTED, lanes: { ...IDLE.lanes, seen: [{ ...IDLE.lanes.seen[0]!, node: "host-b" }] } }), "same-stop-again");
  assert.equal(again(held("A"), { ...held("A"), key: "NEW-1" }), "same-stop-again", "the ticket has a new key");
  assert.equal(again(held("A"), { ...held("A"), issue: "issue-2" }), "hold-without-findings", "another ticket");
  assert.equal(again(held("A"), failed("A", "none")), "no-checks");
  assert.equal(again(failed("A", "pending"), failed("A", "pending")), "checks-pending");
  assert.equal(again(failed("A", "unknown"), failed("A", "unknown")), "checks-not-read");
  const returning: readonly Row[] = [
    ["a lane asks again", "lane-asks", lanes(["question"])],
    ["a lane is blocked again", "lane-blocked", lanes(["blocked"])],
    ["the same question is open again", "operator-question", { questions: { value: ["ask-1"], readAt: null } }],
    ["a round needs the operator again", "round-needs-operator", pull(null), { operatorFromRound: 1 }],
    ["a step needs the operator again", "step-needs-operator", {}, { operatorSteps: new Set(["start-build"] as const) }],
  ];
  assert.deepEqual(returning.map(([rule, , patch, settings]) => [rule, again(patch, patch, settings)]), expected(returning));
});

type Change = (input: BoardInput) => Partial<BoardInput>;
const ticketAs = (patch: Partial<Ticket>): Change => ({ ticket: old }) => "value" in old ? { ticket: { ...old, value: { ...old.value, ...patch } } } : {};
const tasksAs = (change: (tasks: readonly Task[]) => readonly Task[]): Change => ({ plan: old }) => "value" in old ? { plan: { ...old, value: change(old.value ?? []) } } : {};
const pullsAs = (patch: Partial<PullRequest>): Change => ({ pullRequests: old }) => ({ pullRequests: { ...old, open: old.open.map((open) => ({ ...open, ...patch })) } });
const EVENT_TASK: Task = { task: "0.1", ticketClass: null, noPr: false, hold: { event: "another release" } };
/** What can happen to a ticket, whatever its stop is. */
const HAPPENS: Readonly<Record<string, Change>> = {
  // A finished ticket's own pull requests are read as its delivery only.
  finished: (input) => ({ ...DONE_ALONE, ...noPull({}), ...ticketAs({ category: "completed" })(input) }), "merge-unread": (input) => ({ ...DONE, delivery: { doubt: "pending" }, ...noPull({}), ...ticketAs({ category: "completed" })(input) }),
  started: ticketAs({ category: "started" }), triage: ticketAs({ category: "triage" }), blocked: ticketAs({ blockedBy: ["CAI-8"] }), urgent: ticketAs({ urgent: true }),
  "ticket-unread": () => ({ ticket: { doubt: "failed" } }), "plan-unread": () => ({ plan: { doubt: "stale" } }), "questions-unread": () => ({ questions: { doubt: "failed" } }),
  "lanes-unread": ({ lanes: old }) => ({ lanes: { ...old, doubt: "lanes-not-read" } }), "pulls-unread": ({ pullRequests: old }) => ({ pullRequests: { ...old, doubt: "pull-requests-failed" } }),
  "links-unread": () => noPull({ doubt: "pull-requests-failed" }), "starts-unread": () => ({ unconfirmed: "not-recorded" }), "class-unread": ticketAs({ classLabels: null }), "approach-unread": () => ({ approach: { doubt: "failed" } }),
  "review-unread": pullsAs({ review: { doubt: "failed" } }), "checks-unread": pullsAs({ checks: "unknown" }),
  held: () => ({ unconfirmed: "held" }), sending: () => ({ unconfirmed: "sending" }), question: () => ({ questions: { value: ["ask-9"], readAt: null } }),
  turn: () => lanes(["running"]), asks: () => lanes(["question"]), asleep: () => HIDDEN, "more-lanes": ({ lanes: { seen } }) => lanes([...seen.map(({ state }) => state), "waiting", "waiting"]),
  "more-pulls": ({ pullRequests: old }) => ({ pullRequests: { ...TWO_OPEN, open: [...old.open, ...TWO_OPEN.open.map((open, index) => ({ ...open, id: `o/r#${index + 11}` }))] } }), draft: pullsAs({ draft: true }),
  unplanned: tasksAs(() => []), event: tasksAs((tasks) => [EVENT_TASK, ...tasks]), "by-hand": tasksAs((tasks) => tasks.map((task) => ({ ...task, noPr: true }))),
};
const checksAre = (checks: PullRequest["checks"]) => pull(round("SHIP", "A", "none"), { checks });
const SHIPPED = checksAre("passed");
const REVIEWED = pull(round("SHIP", "A", "low", { number: 4 }));
const UNREAD = "ticket-unread plan-unread";
const BEFORE_LANES = `${UNREAD} merge-unread held asleep more-lanes more-pulls`;
const NOBODY_FREE = `${UNREAD} questions-unread lanes-unread held sending question asleep`;
const AT_WORK = `${NOBODY_FREE} turn asks more-lanes`;
const ON_PULL = `${AT_WORK} merge-unread pulls-unread links-unread more-pulls`;
const ON_REVIEW = `${ON_PULL} review-unread`;
const HELD_BACK = `${AT_WORK} finished merge-unread started more-pulls`;
const BEFORE_BUILD = `${HELD_BACK} pulls-unread links-unread triage blocked unplanned event by-hand`;
/** For each stop: facts that give it, a change after which its condition is gone, what hides it while it stays, and what else ends it. Any other change leaves it the answer. */
type Ending = readonly [given: Partial<BoardInput>, solved: Partial<BoardInput>, hidden: string, gone: string];
const ENDINGS: Readonly<Record<string, Ending>> = {
  "tickets-not-read": [{ ticket: { doubt: "failed" } }, ticket(), "", "finished merge-unread"],
  "plan-not-read": [{ plan: { doubt: "stale" } }, plan({}), "ticket-unread finished merge-unread", ""],
  "earlier-task-not-read": [plan({ hold: "not-read" }), plan({}), `${HELD_BACK} event`, "unplanned"],
  "questions-not-read": [{ questions: { doubt: "failed" } }, { questions: read([]) }, `${BEFORE_LANES} finished`, "question"],
  "lanes-not-read": [lanes([], { doubt: "lanes-not-read" }), lanes([]), `${UNREAD} merge-unread questions-unread held question asleep more-pulls`, "turn asks more-lanes"],
  "lane-state-unknown": [lanes(["unknown"]), IDLE, `${BEFORE_LANES} questions-unread question`, "turn asks"],
  "lane-not-visible": [HIDDEN, lanes([]), `${UNREAD} merge-unread held`, "turn asks more-lanes"],
  "pull-requests-not-read": [{ ...STARTED, ...noPull({ doubt: "pull-requests-failed" }) }, noPull({}), `${AT_WORK} merge-unread triage`, "finished more-pulls"],
  "checks-not-read": [checksAre("unknown"), SHIPPED, `${ON_REVIEW} draft`, "finished"],
  "review-not-read": [pull({ doubt: "failed" }), SHIPPED, ON_PULL, "finished"],
  "review-too-old": [pull({ doubt: "too-old" }), SHIPPED, ON_REVIEW, "finished"],
  "review-result-not-recorded": [pull(round("not-recorded", "A", "none")), SHIPPED, `${ON_REVIEW} draft`, "finished"],
  "review-worst-not-recorded": [pull(round("SHIP", "A", "not-recorded")), SHIPPED, `${ON_REVIEW} draft`, "finished"],
  "review-touches-not-recorded": [pull(round("SHIP", "A", "none", { touches: ["not-recorded"] })), SHIPPED, `${ON_REVIEW} draft`, "finished"],
  "class-not-read": [ticket({ classLabels: null }), ticket(), BEFORE_BUILD, ""],
  "approach-not-read": [{ ...JUDGMENT, approach: { doubt: "not-read" } }, check("approved"), `${BEFORE_BUILD} class-unread`, ""],
  "requirements-not-recorded": [check("approved-with-requirements"), { requirements: { run: "run-2", inTicket: true } }, `${BEFORE_BUILD} class-unread approach-unread`, ""],
  "merge-not-read": [DONE, DONE_ALONE, "ticket-unread", "finished started triage"],
  "start-not-confirmed": [{ unconfirmed: "held" }, { unconfirmed: "none" }, `${UNREAD} merge-unread starts-unread`, "sending"],
  "waits-for-task": [plan({ hold: { task: "1.0", ticket: "CAI-9" } }), plan({}), `${HELD_BACK} event`, "unplanned"],
  "waits-for-event": [plan({ hold: { event: "a release" } }), plan({}), `${HELD_BACK} event`, "unplanned"],
  "waits-for-blocker": [ticket({ blockedBy: ["CAI-9"] }), ticket(), `${HELD_BACK} unplanned event`, "blocked"],
  "checks-pending": [checksAre("pending"), SHIPPED, `${ON_REVIEW} checks-unread draft`, "finished"],
  "two-lanes": [lanes(["waiting", "waiting"]), IDLE, `${UNREAD} merge-unread held asleep`, "turn asks"],
  "two-pull-requests": [{ ...STARTED, pullRequests: TWO_OPEN }, SHIPPED, `${BEFORE_LANES} pulls-unread links-unread`, "finished"],
  "operator-question": [{ questions: { value: ["ask-1"], readAt: null } }, { questions: read([]) }, `${BEFORE_LANES} finished questions-unread`, "question"],
  "lane-asks": [lanes(["question"]), IDLE, `${BEFORE_LANES} questions-unread question`, "turn"],
  "lane-blocked": [lanes(["blocked"]), IDLE, `${BEFORE_LANES} questions-unread question`, "turn asks"],
  "lane-without-pull-request": [{ ...STARTED, ...IDLE }, SHIPPED, `${AT_WORK} merge-unread pulls-unread links-unread`, "finished more-pulls"],
  "started-without-work": [STARTED, SHIPPED, `${NOBODY_FREE} pulls-unread links-unread`, "finished merge-unread triage turn asks more-lanes more-pulls"],
  "pull-request-closed": [{ ...STARTED, ...noPull({ closed: "o/r#7" }) }, SHIPPED, `${AT_WORK} merge-unread pulls-unread links-unread`, "finished more-pulls"],
  "findings-without-lane": [pull(round("SHIP", "A", "high")), IDLE, `${NOBODY_FREE} merge-unread pulls-unread links-unread more-pulls review-unread draft`, "finished turn asks more-lanes"],
  "failed-checks-without-lane": [checksAre("failed"), IDLE, `${NOBODY_FREE} merge-unread pulls-unread links-unread more-pulls review-unread checks-unread draft`, "finished turn asks more-lanes"],
  "no-checks": [checksAre("none"), SHIPPED, `${ON_REVIEW} checks-unread draft`, "finished"],
  "hold-without-findings": [pull(round("HOLD", "A", "low")), SHIPPED, `${ON_REVIEW} draft`, "finished"],
  "head-not-reviewed": [pull(round("SHIP", "B", "low")), SHIPPED, `${ON_REVIEW} draft`, "finished"],
  "round-needs-operator": [pull(round("HOLD", "B", "critical", { number: 3 })), REVIEWED, `${ON_REVIEW} draft`, "finished"],
  "step-needs-operator before a build": [check("approved"), check("not-approved"), `${NOBODY_FREE} merge-unread pulls-unread links-unread triage blocked unplanned event by-hand class-unread approach-unread`, "finished started turn asks more-lanes more-pulls"],
  "step-needs-operator": [SHIPPED, pull(round("SHIP", "B", "low")), `${ON_REVIEW} checks-unread draft`, "finished"],
  draft: [pull(round("SHIP", "A", "none"), { draft: true }), SHIPPED, ON_REVIEW, "finished"],
  "not-in-plan": [plan(), plan({}), `${HELD_BACK} urgent`, "event"],
  "no-pull-request-task": [plan({ noPr: true }), plan({}), `${HELD_BACK} blocked event`, "unplanned"],
  "no-class": [{ ...ticket({ classLabels: [] }), ...plan({ ticketClass: null }) }, ticket(), `${BEFORE_BUILD} class-unread`, ""],
  "class-label-differs": [plan({ ticketClass: "judgment" }), check("approved"), `${BEFORE_BUILD.replace(" unplanned", "")} class-unread`, "unplanned"],
  "approach-not-approved": [check("not-approved"), check("approved"), `${BEFORE_BUILD} class-unread approach-unread`, ""],
  "open-after-finish": [delivery(["o/r#8"], "o/r#7"), DONE_ALONE, "ticket-unread merge-unread", "finished started triage"],
  "finished-without-merge": [{ ...delivery([], null), ...IDLE }, lanes([]), `${AT_WORK} merge-unread more-pulls`.replace("plan-unread ", ""), "finished started triage"],
  "not-covered": [ticket({ category: "triage" }), ticket(), `${AT_WORK} more-pulls blocked unplanned event by-hand`, "finished merge-unread started"],
};

void test("every stop is cleared once its condition is gone, and by nothing that only hides it", () => {
  const words = (list: string) => list.split(" ").filter((word) => word !== "").sort();
  assert.deepEqual([...new Set(Object.keys(ENDINGS).map((name) => name.split(" ")[0]!))].sort(), Object.keys(STOPS).filter((type) => type !== "same-stop-again").sort());
  for (const [type, [given, solved, hidden, gone]] of Object.entries(ENDINGS)) {
    const settings: BoardSettings = { ...SETTINGS, operatorSteps: new Set(["clear-to-merge", "start-build"] as const) };
    const before = inputOf(given);
    const stopped = boardStep(before, settings);
    assert.ok(stopped.kind === "stop" && stopped.type === type.split(" ")[0], type);
    const { cause } = stopped;
    assert.ok(isStopGone(cause, { ...before, ...solved }, settings), `${type} is solved`);
    const found = { hidden: [] as string[], gone: [] as string[] };
    for (const [what, change] of Object.entries(HAPPENS)) {
      const after = { ...before, ...change(before) };
      const answered = boardStep(after, settings);
      const isGone = isStopGone(cause, after, settings);
      if (answered.kind === "stop" && answered.cause === cause) assert.ok(!isGone, `${type} is still the answer after ${what}`);
      else found[isGone ? "gone" : "hidden"].push(what);
    }
    assert.deepEqual({ hidden: found.hidden.sort(), gone: found.gone.sort() }, { hidden: words(hidden), gone: words(gone) }, type);
  }
});

void test("a stop that named two of something stays while one of them is left, or the other two are", () => {
  const goneAfter = (first: Partial<BoardInput>, second: Partial<BoardInput>) => {
    const stopped = answer(first);
    assert.ok(stopped.kind === "stop");
    return isStopGone(stopped.cause, inputOf(second), SETTINGS);
  };
  const asks = (...value: string[]) => ({ questions: { value, readAt: null } });
  const opened = (...ids: string[]) => ({ ...STARTED, pullRequests: { ...TWO_OPEN, open: ids.map((id) => ({ ...TWO_OPEN.open[0]!, id })) } });
  assert.deepEqual([goneAfter(asks("ask-1", "ask-2"), asks("ask-2")), goneAfter(asks("ask-1"), asks("ask-1", "ask-2")), goneAfter(asks("ask-1"), asks("ask-2"))], [false, false, true]);
  assert.deepEqual([goneAfter(ticket({ blockedBy: ["CAI-8", "CAI-9"] }), ticket({ blockedBy: ["CAI-9"] })), goneAfter(ticket({ blockedBy: ["CAI-8"] }), ticket({ blockedBy: ["CAI-9"] }))], [false, true]);
  assert.deepEqual([goneAfter(opened("o/r#7", "o/r#8"), opened("o/r#7", "o/r#8", "o/r#9")), goneAfter(opened("o/r#7", "o/r#8"), opened("o/r#7"))], [false, true]);
  assert.deepEqual([goneAfter(delivery(["o/r#7", "o/r#8"], null), delivery(["o/r#8"], null)), goneAfter(pull(null, { draft: true }), delivery(["o/r#7"], null))], [false, false]);
});

void test("a stop that no longer has a line is never cleared, and a finished ticket with nothing left ends only the stops that its work gave it", () => {
  const cause = JSON.stringify(["issue-1", "an-older-stop", {}]);
  assert.deepEqual([isStopGone(cause, inputOf({}), SETTINGS), endsWithTicket(cause)], [false, false]);
  const stays = ["plan-not-read", "earlier-task-not-read", "questions-not-read", "lanes-not-read", "lane-state-unknown", "lane-not-visible", "class-not-read", "approach-not-read", "requirements-not-recorded", "start-not-confirmed",
    "waits-for-task", "waits-for-event", "waits-for-blocker", "two-lanes", "operator-question", "lane-asks", "lane-blocked", "not-in-plan", "no-pull-request-task", "no-class", "class-label-differs", "approach-not-approved", "not-covered"];
  assert.deepEqual(Object.keys(ENDINGS).filter((name) => !endsWithTicket(JSON.stringify(["issue-1", name.split(" ")[0], {}]))).sort(), stays.sort());
});
