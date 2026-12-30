import assert from "node:assert/strict";
import test from "node:test";
import { COUNTED_ROUND_RESULTS, type ReviewRound } from "@cairn/contract/tracked-work";
import { BOARD_ACTION_WORDS, BOARD_STEP_WORDS, BOARD_STOP_WORDS } from "@cairn/contract/tracked-work-page";
import { BOARD_STEPS, BOARD_STOPS, boardStep, endsWithTicket, isStopGone, type BoardInput, type BoardSettings } from "../src/tracked-work-board-step.ts";

const [REVIEWED, REVIEWED_B] = ["a".repeat(40), "b".repeat(40)];
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const read = <Value,>(value: Value, minutes = 1) => ({ value, readAt: ago(minutes) });

type Ticket = Extract<BoardInput["ticket"], { value: unknown }>["value"];
type Task = NonNullable<Extract<BoardInput["plan"], { value: unknown }>["value"]>[number];
type PullRequest = BoardInput["pullRequests"]["open"][number];
type State = BoardInput["lanes"]["seen"][number]["state"];

const ticket = (patch: Partial<Ticket> = {}) => ({ ticket: read<Ticket>({ category: "unstarted", classLabels: ["standard"], blockedBy: [], descriptionWait: null, ...patch }) });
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
type Workers = BoardInput["agents"][number];
const workers = (state: Workers["state"], names: readonly string[] = [], pullRequest = "o/r#7"): Workers => ({ pullRequest, state, agents: names.map((name) => ({ name, node: "host-a" })) });
const delivery = (open: readonly string[], merged: string | null) => ({ ...DONE, delivery: read({ open, merged }) });

const inputOf = (patch: Partial<BoardInput>): BoardInput => ({ now: NOW, issue: "issue-1", key: "CAI-1", ...ticket(), ...plan({}), unconfirmed: "none", ...lanes([]), questions: { value: [], readAt: null }, ...noPull({}),
  delivery: { doubt: "pending" }, approach: read(null), requirements: "not-recorded", agents: [], ...patch });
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
  "review-worst-not-recorded": "broken record-round unread", "review-touches-not-recorded": "broken record-round unread",
  "review-findings-not-recorded": "broken record-round unread", "review-no-result": "decision run-reviewers", "class-not-read": "broken read-linear unread",
  "approach-not-read": "broken read-reviews unread", "requirements-not-recorded": "broken look-for-requirements unread", "merge-not-read": "broken read-merge unread",
  "start-not-confirmed": "broken confirm-or-end-start", "same-stop-again": "broken find-cause",
  "waits-for-task": "waits finish-earlier-task", "waits-for-event": "waits take-event-out-of-plan", "waits-for-blocker": "waits finish-blocker", "checks-pending": "waits wait-for-checks",
  "two-lanes": "decision close-one-lane", "two-pull-requests": "decision close-one-pull-request", "operator-question": "decision answer-question", "lane-asks": "decision answer-lane",
  "lane-blocked": "decision unblock-lane", "lane-without-pull-request": "decision look-at-ticket", "started-without-work": "decision look-at-ticket", "pull-request-closed": "decision look-at-ticket",
  "no-lane": "decision start-fix-lane", "findings-without-lane": "decision start-fix-lane", "failed-checks-without-lane": "decision start-fix-lane", "no-checks": "decision start-checks", "hold-without-findings": "decision decide-on-hold",
  "head-not-reviewed": "decision decide-on-new-commits", "round-needs-operator": "decision ask-operator", "step-needs-operator": "decision ask-operator", draft: "decision mark-ready-or-close",
  "not-in-plan": "decision add-to-plan", "no-pull-request-task": "decision do-task-by-hand", "no-class": "decision set-class", "class-label-differs": "decision correct-label",
  "approach-not-approved": "decision run-new-check", "open-after-finish": "decision merge-or-close", "finished-without-merge": "decision look-at-ticket", "not-covered": "decision judge-ticket",
  "waits-for-description": "waits take-wait-out-of-ticket",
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
  ["the same, but not in the plan", "pull-requests-not-read", { ...CLOSED_IN_DOUBT, ...plan() }],
  ["the same, but in a project without a plan", "pull-requests-not-read", { ...CLOSED_IN_DOUBT, plan: read(null) }],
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
  ["not in the project's plan", "start-build", plan()],
  ["a project without a plan", "start-build", { plan: read(null) }],
  ["one of two plans waits for a task", "waits-for-task", plan({}, { hold: { task: "1.0", ticket: "CAI-9" } })],
  ["waits for an event, pull requests never read", "waits-for-event", { ...plan({ hold: { event: "a release" } }), ...noPull({ doubt: "pull-requests-not-read" }) }],
  ["an earlier ticket could not be read", "earlier-task-not-read", plan({ hold: "not-read" })],
  ["the description says it waits", "waits-for-description", ticket({ descriptionWait: { words: "a release" } })],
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
  ["the stored reviews give no result", "review-no-result", pull(round("no-result", "A", "none"))],
  ["a review's findings are in no round", "review-findings-not-recorded", pull(round("findings-not-recorded", "A", "none"))],
  ["SHIP, a low finding touches keys", "send-findings-back", { ...pull(round("SHIP", "A", "low", { touches: ["keys"] })), ...IDLE }],
  ["SHIP, high open", "send-findings-back", { ...pull(round("SHIP", "A", "high")), ...IDLE }],
  ["findings and no lane", "findings-without-lane", pull(round("HOLD", "A", "medium"))],
  ["never reviewed, and nobody works on it", "no-lane", { ...pull(null), agents: [workers("nobody")] }],
  ["HOLD with only low open", "hold-without-findings", { ...pull(round("HOLD", "A", "low")), ...IDLE }],
  ["another commit after passed findings that touch money", "clear-to-merge", pull(round("SHIP", REVIEWED_B, "low", { touches: ["money"] }))],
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
  ["then SHIP on B, medium open, head D after two merges of main", "clear-to-merge", { ...pull(round("SHIP", REVIEWED_B, "medium", { number: 2 }), { head: "D" }), ...IDLE }],
  ["round 2 is HOLD on A with medium open, head B", "head-not-reviewed", pull(round("HOLD", "A", "medium", { number: 2 }), { head: "B" }), { operatorFromRound: 3 }],
  ["round 2 is HOLD on A with critical open, head B", "round-needs-operator", pull(round("HOLD", "A", "critical", { number: 2 }), { head: "B" }), { operatorFromRound: 3 }],
  ["SHIP on A, nothing open, head A, checks passed", "clear-to-merge", pull(round("SHIP", "A", "none"))],
  ["the same with checks pending", "checks-pending", pull(round("SHIP", "A", "none"), { checks: "pending" })],
  ["SHIP on A with low open, head B", "clear-to-merge", pull(round("SHIP", REVIEWED, "low"), { head: "B" })],
  ["SHIP on A with medium open, head B, checks passed", "clear-to-merge", pull(round("SHIP", REVIEWED, "medium"), { head: "B" })],
  ["the same with checks pending on B", "checks-pending", pull(round("SHIP", REVIEWED, "medium"), { head: "B", checks: "pending" })],
  ["the same with checks failed on B", "failed-checks-without-lane", pull(round("SHIP", REVIEWED, "medium"), { head: "B", checks: "failed" })],
  ["the same with checks unread on B", "checks-not-read", pull(round("SHIP", REVIEWED, "medium"), { head: "B", checks: "unknown" })],
  ["the same with no checks on B", "no-checks", pull(round("SHIP", REVIEWED, "medium"), { head: "B", checks: "none" })],
  ["SHIP on A, high open that touches keys, head B", "clear-to-merge", pull(round("SHIP", REVIEWED, "high", { touches: ["keys"] }), { head: "B" })],
  ["a short commit of the head itself, high open", "head-not-reviewed", pull(round("SHIP", "aaaaaaa", "high"), { head: REVIEWED })],
  ["HOLD on A with a low finding that touches keys, head B", "start-review-round", pull(round("HOLD", REVIEWED, "low", { touches: ["keys"] }), { head: "B" })],
  ["SHIP on A with touches not recorded, head B", "review-touches-not-recorded", pull(round("SHIP", REVIEWED, "low", { touches: ["not-recorded"] }), { head: "B" })],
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
  assert.deepEqual([...Object.keys(STEPS), ...Object.keys(STOPS)].filter((name) => !reached.has(name)), ["same-stop-again", "not-in-plan"]);
});

void test("the pull requests and tickets of Dec 24 get the step or stop that was right", () => {
  assert.deepEqual(outcomes(REPLAY), expected(REPLAY));
});

void test("who works on an open pull request decides where its findings go, and nobody gets a stop only in place of a review", () => {
  const held = pull(round("HOLD", "A", "medium"));
  const sent = answer({ ...held, agents: [workers("orchestrator", ["boss"])] });
  assert.deepEqual(sent.kind === "step" && [sent.step, sent.target.lane], ["send-findings-back", undefined]);
  const failed = pull(round("SHIP", "A", "none"), { checks: "failed" });
  assert.equal(nameOf(answer({ ...failed, agents: [workers("worker", ["other"])] })), "send-findings-back");
  const unknown = answer({ ...held, agents: [{ ...workers("not-known"), reason: "a machine is not connected" }] });
  assert.deepEqual(unknown.kind === "stop" && [unknown.type, unknown.facts.doubt], ["lanes-not-read", "a machine is not connected"]);
  assert.equal(nameOf(answer({ ...pull(null), agents: [workers("not-known")] })), "start-review-round");
  const nobody = [workers("nobody")];
  const unattended = { ...pull(null), agents: nobody };
  const stopped = answer(unattended);
  assert.equal(stopped.kind === "stop" && nameOf(answer(unattended, { clearedCauses: new Set([stopped.cause]) })), "no-lane");
  assert.equal(nameOf(answer({ ...pull(round("SHIP", "A", "none")), agents: nobody })), "clear-to-merge");
  const unanswered = pull(round("no-result", "A", "none"));
  const waiting = answer(unanswered);
  assert.equal(waiting.kind === "stop" && nameOf(answer(unanswered, { clearedCauses: new Set([waiting.cause]) })), "review-no-result");
  assert.equal(nameOf(answer({ ...pull(null), ...IDLE, agents: nobody })), "start-review-round");
  const two = [workers("worker", ["first"]), workers("nobody", [], "o/r#8")];
  const both = answer({ ...STARTED, ...opened("o/r#7", "o/r#8"), agents: two });
  assert.deepEqual([nameOf(both), both.agents], ["two-pull-requests", two]);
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
  const repaired = answer(pull(round("SHIP", REVIEWED_B, "medium")));
  assert.ok(repaired.kind === "step");
  assert.deepEqual([repaired.step, repaired.target.commit, repaired.notJudged.slice(-2)], ["clear-to-merge", "A", ["commits-since-review", "round-running"]]);
  const unreviewed = answer(pull(round("HOLD", "B", "low")));
  assert.ok(unreviewed.kind === "stop");
  assert.deepEqual([unreviewed.facts, unreviewed.notJudged], [{ pullRequest: "o/r#7", round: 1, result: "HOLD", worst: "low", touches: [], commit: "B", head: "A" }, ["merges-main-only"]]);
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

void test("the board's step, stop and action names are the ones the shared words cover", () => {
  const steps = ["approach-check", "copy-requirements", "start-build", "start-review-round", "send-findings-back", "clear-to-merge", "clean-up", "nothing-to-do"];
  const stops = ["tickets-not-read", "plan-not-read", "earlier-task-not-read", "questions-not-read", "lanes-not-read", "lane-state-unknown", "lane-not-visible", "pull-requests-not-read",
    "checks-not-read", "review-not-read", "review-too-old", "review-result-not-recorded", "review-worst-not-recorded", "review-touches-not-recorded", "review-findings-not-recorded", "class-not-read", "approach-not-read",
    "requirements-not-recorded", "merge-not-read", "start-not-confirmed", "same-stop-again", "waits-for-task", "waits-for-event", "waits-for-blocker", "checks-pending", "two-lanes",
    "two-pull-requests", "operator-question", "lane-asks", "lane-blocked", "lane-without-pull-request", "started-without-work", "pull-request-closed", "no-lane", "findings-without-lane",
    "failed-checks-without-lane", "no-checks", "hold-without-findings", "head-not-reviewed", "round-needs-operator", "step-needs-operator", "draft", "review-no-result", "not-in-plan", "no-pull-request-task",
    "no-class", "class-label-differs", "approach-not-approved", "open-after-finish", "finished-without-merge", "not-covered", "waits-for-description"];
  assert.deepEqual([Object.keys(BOARD_STEPS), Object.keys(BOARD_STEP_WORDS), Object.keys(BOARD_STOPS), Object.keys(BOARD_STOP_WORDS)], [steps, steps, stops, stops]);
  assert.deepEqual([...new Set(Object.values(BOARD_STOPS).map(({ action }) => action))].sort(), Object.keys(BOARD_ACTION_WORDS).sort());
});

type Change = (input: BoardInput) => Partial<BoardInput>;
const ticketAs = (patch: Partial<Ticket>): Change => ({ ticket: old }) => "value" in old ? { ticket: { ...old, value: { ...old.value, ...patch } } } : {};
const tasksAs = (change: (tasks: readonly Task[]) => readonly Task[]): Change => ({ plan: old }) => "value" in old ? { plan: { ...old, value: change(old.value ?? []) } } : {};
const heldBy = (hold: Task["hold"]) => tasksAs((tasks) => tasks.map((task) => ({ ...task, hold })));
const pullsAs = (patch: Partial<PullRequest>): Change => ({ pullRequests: old }) => ({ pullRequests: { ...old, open: old.open.map((open) => ({ ...open, ...patch })) } });
const opened = (...ids: readonly string[]) => ({ pullRequests: { ...TWO_OPEN, open: ids.map((id) => ({ ...TWO_OPEN.open[0]!, id })) } });
/** The host hands over a finished ticket's pull requests as its delivery only. */
const ended = (delivered: BoardInput["delivery"]): Change => (input) => ({ ...DONE, delivery: delivered, pullRequests: { open: [], closed: null, doubt: null, readAt: null }, ...ticketAs({ category: "completed" })(input) });
/** What can happen to a ticket, whatever its stop is. */
const HAPPENS: Readonly<Record<string, Change>> = {
  finished: ended(read({ open: [], merged: "o/r#7" })), "merge-unread": ended({ doubt: "pending" }), "finished-open": ended(read({ open: ["o/r#21"], merged: null })),
  started: ticketAs({ category: "started" }), triage: ticketAs({ category: "triage" }), blocked: ticketAs({ blockedBy: ["CAI-8"] }), "other-label": ticketAs({ classLabels: ["mechanical"] }),
  outside: ticketAs({ classLabels: null, blockedBy: undefined, descriptionWait: undefined }), "ticket-unread": () => ({ ticket: { doubt: "failed" } }), "plan-unread": () => ({ plan: { doubt: "stale" } }), "questions-unread": () => ({ questions: { doubt: "failed" } }),
  "approach-unread": () => ({ approach: { doubt: "failed" } }), "lanes-unread": ({ lanes: old }) => ({ lanes: { ...old, doubt: "lanes-not-read" } }), "links-unread": () => noPull({ doubt: "pull-requests-failed" }),
  "pulls-unread": ({ pullRequests: old }) => ({ pullRequests: { ...old, doubt: "pull-requests-failed" } }), "review-unread": pullsAs({ review: { doubt: "failed" } }), "checks-unread": pullsAs({ checks: "unknown" }),
  held: () => ({ unconfirmed: "held" }), sending: () => ({ unconfirmed: "sending" }), "starts-unread": () => ({ unconfirmed: "not-recorded" }), question: () => ({ questions: { value: ["ask-9"], readAt: null } }),
  turn: () => lanes(["running"]), idle: () => IDLE, asks: () => lanes(["question"]), "state-unknown": () => lanes(["unknown"]), asleep: () => HIDDEN, "more-lanes": ({ lanes: { seen } }) => lanes([...seen.map(({ state }) => state), "waiting", "waiting"]),
  "more-pulls": ({ pullRequests: { open } }) => ({ pullRequests: { ...TWO_OPEN, open: [...open, ...opened("o/r#11", "o/r#12").pullRequests.open] } }), "other-pulls": () => opened("o/r#8", "o/r#9"), "pull-closed": () => noPull({ closed: "o/r#7" }),
  passed: pullsAs({ checks: "passed" }), "new-head": pullsAs({ head: "Z" }), "new-round": pullsAs({ review: read(round("SHIP", "A", "none", { number: 9 })) }), draft: pullsAs({ draft: true }),
  unplanned: tasksAs(() => []), "second-task": tasksAs((tasks) => [{ task: "0.1", ticketClass: null, noPr: false, hold: null }, ...tasks]), "by-hand": tasksAs((tasks) => tasks.map((task) => ({ ...task, noPr: true }))),
  "held-by-event": heldBy({ event: "another release" }), "held-by-earlier": heldBy({ task: "0.9", ticket: "CAI-7" }), "hold-unread": heldBy("not-read"),
};
const withChecks = (checks: PullRequest["checks"]) => pull(round("SHIP", "A", "none"), { checks });
const SHIPPED = withChecks("passed");
const OVER = "finished finished-open other-pulls pull-closed";
const LANES_READ = "turn asks idle state-unknown";
/** For each stop: facts that give it, a change that solves it, and every one of the things above that says it is over. All others leave it. */
type Ending = readonly [given: Partial<BoardInput>, solved: Partial<BoardInput>, gone: string];
const ENDINGS: Readonly<Record<string, Ending>> = {
  "tickets-not-read": [{ ticket: { doubt: "failed" } }, ticket(), "finished merge-unread finished-open"],
  "plan-not-read": [{ plan: { doubt: "stale" } }, plan({}), ""],
  "earlier-task-not-read": [plan({ hold: "not-read" }), plan({}), "finished unplanned"],
  "questions-not-read": [{ questions: { doubt: "failed" } }, { questions: read([]) }, "question"],
  "lanes-not-read": [lanes([], { doubt: "lanes-not-read" }), lanes([]), `${LANES_READ} more-lanes`],
  "lane-state-unknown": [lanes(["unknown"]), IDLE, "turn asks idle"],
  "lane-not-visible": [HIDDEN, lanes([]), `${LANES_READ} more-lanes`],
  "pull-requests-not-read": [{ ...STARTED, ...noPull({ doubt: "pull-requests-failed" }) }, noPull({}), `${OVER} more-pulls`],
  "checks-not-read": [withChecks("unknown"), SHIPPED, `${OVER} passed`],
  "review-not-read": [pull({ doubt: "failed" }), SHIPPED, `${OVER} new-round`],
  "review-too-old": [pull({ doubt: "too-old" }), SHIPPED, `${OVER} new-round`],
  "review-result-not-recorded": [pull(round("not-recorded", "A", "none")), SHIPPED, `${OVER} new-round`],
  "review-worst-not-recorded": [pull(round("SHIP", "A", "not-recorded")), SHIPPED, `${OVER} new-round`],
  "review-touches-not-recorded": [pull(round("SHIP", "A", "none", { touches: ["not-recorded"] })), SHIPPED, `${OVER} new-round`],
  "review-no-result": [pull(round("no-result", "A", "none")), SHIPPED, `${OVER} new-round`],
  "review-findings-not-recorded": [pull(round("findings-not-recorded", "A", "none")), SHIPPED, `${OVER} new-round`],
  "class-not-read": [ticket({ classLabels: null }), ticket(), "finished other-label"],
  "approach-not-read": [{ ...JUDGMENT, approach: { doubt: "not-read" } }, check("not-approved"), "finished other-label"],
  "requirements-not-recorded": [check("approved-with-requirements"), { requirements: { run: "run-2", inTicket: false } }, "finished other-label"],
  "merge-not-read": [DONE, DONE_ALONE, "finished finished-open"],
  "start-not-confirmed": [{ unconfirmed: "held" }, { unconfirmed: "none" }, "sending"],
  "waits-for-task": [plan({ hold: { task: "1.0", ticket: "CAI-9" } }), plan({}), "finished unplanned"],
  "waits-for-event": [plan({ hold: { event: "a release" } }), plan({}), "finished unplanned"],
  "waits-for-blocker": [ticket({ blockedBy: ["CAI-9"] }), ticket(), "finished"],
  "checks-pending": [withChecks("pending"), withChecks("failed"), `${OVER} passed`],
  "two-lanes": [lanes(["waiting", "waiting"]), lanes([]), LANES_READ],
  "two-pull-requests": [{ ...STARTED, ...opened("o/r#7", "o/r#8") }, opened("o/r#8"), "finished finished-open pull-closed"],
  "operator-question": [{ questions: { value: ["ask-1", "ask-2"], readAt: null } }, { questions: read([]) }, "question"],
  "lane-asks": [lanes(["question"]), IDLE, "turn idle"],
  "lane-blocked": [lanes(["blocked"]), IDLE, "turn idle"],
  "lane-without-pull-request": [{ ...STARTED, ...IDLE }, { ...ticket(), ...lanes([]) }, "finished finished-open more-pulls other-pulls"],
  "started-without-work": [STARTED, opened("o/r#8"), "finished merge-unread finished-open triage more-pulls other-pulls"],
  "pull-request-closed": [{ ...STARTED, ...noPull({ closed: "o/r#7" }) }, opened("o/r#7"), "finished finished-open more-pulls other-pulls"],
  "no-lane": [{ ...pull(null), agents: [workers("nobody")] }, { agents: [workers("worker", ["lane-9"])] }, OVER],
  "findings-without-lane": [pull(round("SHIP", "A", "high")), pull(round("SHIP", "A", "high", { number: 2 })), `${OVER} new-round`],
  "failed-checks-without-lane": [withChecks("failed"), SHIPPED, `${OVER} passed`],
  "no-checks": [withChecks("none"), withChecks("pending"), `${OVER} passed`],
  "hold-without-findings": [pull(round("HOLD", "A", "low")), pull(round("HOLD", "A", "high", { number: 2 })), `${OVER} new-round`],
  "head-not-reviewed": [pull(round("HOLD", "B", "low")), pull(round("HOLD", "A", "high")), `${OVER} new-round`],
  "round-needs-operator": [pull(round("HOLD", "B", "critical", { number: 3 })), pull(round("HOLD", "B", "critical", { number: 4 })), `${OVER} new-round`],
  "step-needs-operator": [SHIPPED, DONE_ALONE, "finished"],
  draft: [pull(round("SHIP", "A", "none"), { draft: true }), withChecks("failed"), OVER],
  "no-pull-request-task": [plan({ noPr: true }), plan({}), "finished"],
  "no-class": [{ ...ticket({ classLabels: [] }), ...plan({ ticketClass: null }) }, plan({ ticketClass: "mechanical" }), "finished other-label"],
  "class-label-differs": [plan({ ticketClass: "judgment" }), JUDGMENT, "finished unplanned"],
  "approach-not-approved": [check("not-approved"), check("approved-with-requirements"), "finished other-label"],
  "open-after-finish": [delivery(["o/r#7", "o/r#8"], null), DONE_ALONE, "finished finished-open started triage"],
  "finished-without-merge": [{ ...delivery([], null), ...IDLE }, delivery([], "o/r#7"), "finished"],
  "not-covered": [ticket({ category: "triage" }), DONE_ALONE, "finished"],
  "waits-for-description": [ticket({ descriptionWait: { words: "a release" } }), ticket(), "finished merge-unread finished-open started"],
};
const SETTINGS_KEPT: BoardSettings = { ...SETTINGS, operatorSteps: new Set(["clear-to-merge"]) };
function stopFrom(given: Partial<BoardInput>) {
  const stopped = answer(given, SETTINGS_KEPT);
  return stopped.kind === "stop" ? stopped : assert.fail("no stop");
}
const goneAfter = (given: Partial<BoardInput>, after: Partial<BoardInput>, settings = SETTINGS_KEPT) => isStopGone(stopFrom(given).cause, inputOf(after), settings);

void test("every stop is over once its own fact was read and says so, and nothing else that happens ends it", () => {
  const words = (list: string) => list.split(" ").filter((word) => word !== "").sort();
  assert.deepEqual(Object.keys(ENDINGS).sort(), Object.keys(STOPS).filter((type) => type !== "same-stop-again" && type !== "not-in-plan").sort());
  for (const [type, [given, solved, gone]] of Object.entries(ENDINGS)) {
    const before = inputOf(given);
    const { type: stopped, cause } = stopFrom(given);
    assert.deepEqual([stopped, isStopGone(cause, before, SETTINGS_KEPT), isStopGone(cause, { ...before, ...solved }, SETTINGS_KEPT)], [type, false, true]);
    const ends = Object.entries(HAPPENS).filter(([, change]) => isStopGone(cause, { ...before, ...change(before) }, SETTINGS_KEPT));
    assert.deepEqual(ends.map(([what]) => what).sort(), words(gone), type);
  }
});

void test("a changed answer alone ends no stop", async (context) => {
  const hold = (task: string) => plan({ hold: { task, ticket: `CAI-${task}` } });
  const outside = ticket({ classLabels: null, blockedBy: undefined, descriptionWait: undefined });
  const asks = (...value: readonly string[]) => ({ questions: { value, readAt: null } });
  const rows: Readonly<Record<string, readonly [given: Partial<BoardInput>, after: Partial<BoardInput>]>> = {
    "a lane's state turns unknown": [lanes(["question"]), lanes(["unknown"])],
    "an earlier task cannot be read": [hold("1.0"), plan({ hold: "not-read" })],
    "a second earlier task comes before the first": [hold("1.0"), hold("0.9")],
    "a ticket outside the tracked projects": [ticket({ blockedBy: ["CAI-9"] }), outside],
    "a pull request opens on a finished ticket with a lane": [{ ...delivery([], null), ...IDLE }, { ...delivery(["o/r#8"], null), ...IDLE }],
    "7 and 8 were open, and now 8 and 9": [{ ...STARTED, ...opened("o/r#7", "o/r#8") }, { ...STARTED, ...opened("o/r#8", "o/r#9") }],
    "another wrong label": [plan({ ticketClass: "judgment" }), { ...plan({ ticketClass: "judgment" }), ...ticket({ classLabels: ["mechanical"] }) }],
    "the label goes while the plan still says judgment": [check("not-approved"), { ...ticket(), ...plan({ ticketClass: "judgment" }) }],
    "one of two questions is answered": [asks("ask-1", "ask-2"), asks("ask-2")],
    "one of two pull requests of a finished ticket is closed": [delivery(["o/r#7", "o/r#8"], null), delivery(["o/r#8"], null)],
    "a draft is still open after its ticket finished": [pull(null, { draft: true }), delivery(["o/r#7"], null)],
    "the machine that was not read goes offline": [lanes([], { doubt: "machine-list-not-current" }), HIDDEN],
    "a started ticket's plan shows no hold": [hold("1.0"), { ...STARTED, ...plan({}) }],
    "a finished ticket's plan shows no hold while its lane is there": [hold("1.0"), { ...DONE_ALONE, ...plan({}), ...IDLE }],
    "main is merged while the finding is open": [pull(round("SHIP", "A", "high")), pull(round("SHIP", "A", "high"), { head: "B" })],
    "the lane that asked may be out of sight": [lanes(["question"]), lanes(["waiting"], { doubt: "machine-list-not-current" })],
    "the lane that asked is blocked now": [lanes(["question"]), lanes(["blocked"])],
    "the requirements were looked for after an older check": [check("approved-with-requirements"), { ...check("approved-with-requirements"), requirements: { run: "run-1", inTicket: true } }],
    "the ticket has no class at all any more": [check("not-approved"), { ...ticket({ classLabels: [] }), ...plan({ ticketClass: null }) }],
    "a finished ticket still has its lane": [ticket({ classLabels: null }), { ...DONE_ALONE, ...ticket({ category: "completed", classLabels: null }), ...IDLE }],
    "an idle lane stays on a ticket that is not started any more": [{ ...STARTED, ...IDLE }, IDLE],
  };
  for (const [name, [given, after]] of Object.entries(rows)) await context.test(name, () => assert.equal(goneAfter(given, after), false));
});

void test("a stop about an approach ends without a read of it once the ticket needs none, and a round's stop once the setting allows the round", () => {
  const neverAsked = { ...ticket(), approach: { doubt: "not-read" } } as const;
  for (const given of [{ ...JUDGMENT, approach: { doubt: "failed" } } as const, check("not-approved"), check("approved-with-requirements")]) {
    assert.deepEqual([goneAfter(given, neverAsked), goneAfter(given, { ...JUDGMENT, approach: { doubt: "not-read" } })], [true, false]);
  }
  const third = pull(round("HOLD", "B", "critical", { number: 3 }));
  assert.deepEqual([4, 5].map((operatorFromRound) => goneAfter(third, third, { ...SETTINGS, operatorFromRound })), [false, true]);
});

void test("a stop that no longer has a line is never over, and a finished ticket with nothing left ends only the stops about its work", () => {
  for (const type of ["an-older-stop", "constructor"]) {
    const cause = JSON.stringify(["issue-1", type, {}]);
    assert.deepEqual([isStopGone(cause, inputOf(DONE_ALONE), SETTINGS), endsWithTicket(cause)], [false, false], type);
  }
  assert.deepEqual((["question", "blocked", "unknown"] as const).map((state) => goneAfter(lanes([state]), DONE_ALONE)), [true, true, true], "its lane ended in that state");
  const stays = ["plan-not-read", "questions-not-read", "lanes-not-read", "lane-not-visible", "start-not-confirmed", "two-lanes", "operator-question", "lane-without-pull-request", "finished-without-merge"];
  assert.deepEqual(Object.keys(ENDINGS).filter((type) => !endsWithTicket(JSON.stringify(["issue-1", type, {}]))).sort(), stays.sort());
});

void test("readiness follows plan task, plan event, description wait, blocker, unread, then ready, and wait text cannot imitate unread", () => {
  const orderRows: readonly Row[] = [
    ["plan task beats plan event and description", "waits-for-task", { ...plan({ hold: { event: "release" } }, { hold: { task: "1.0", ticket: "CAI-9" } }), ...ticket({ descriptionWait: { words: "later" }, blockedBy: ["CAI-8"] }) }],
    ["plan event beats description and blocker", "waits-for-event", { ...plan({ hold: { event: "release" } }), ...ticket({ descriptionWait: { words: "later" }, blockedBy: ["CAI-8"] }) }],
    ["description beats blocker and unread earlier task", "waits-for-description", { ...plan({ hold: "not-read" }), ...ticket({ descriptionWait: { words: "not-read" }, blockedBy: ["CAI-8"] }) }],
    ["blocker beats unread earlier task and unread description", "waits-for-blocker", { ...plan({ hold: "not-read" }), ...ticket({ descriptionWait: undefined, blockedBy: ["CAI-8"] }) }],
    ["unread earlier task beats unread description", "earlier-task-not-read", { ...plan({ hold: "not-read" }), ...ticket({ descriptionWait: undefined, blockedBy: undefined }) }],
    ["unread description beats ready", "tickets-not-read", ticket({ descriptionWait: undefined, blockedBy: [] })],
    ["unread blockers beats ready", "tickets-not-read", ticket({ descriptionWait: null, blockedBy: undefined })],
  ];
  assert.deepEqual(outcomes(orderRows), expected(orderRows));
  const unreadDesc = answer(ticket({ descriptionWait: undefined, blockedBy: [] }));
  const unreadBlockers = answer(ticket({ descriptionWait: null, blockedBy: undefined }));
  assert.ok(unreadDesc.kind === "stop" && unreadBlockers.kind === "stop");
  assert.deepEqual([unreadDesc.facts, unreadBlockers.facts], [{ doubt: "description-not-read" }, { doubt: "blockers-not-read" }]);
  const waitText = answer(ticket({ descriptionWait: { words: "not-read" } }));
  assert.ok(waitText.kind === "stop");
  assert.deepEqual([waitText.type, waitText.action, waitText.facts], ["waits-for-description", "take-wait-out-of-ticket", { wait: "not-read" }]);
  assert.equal(goneAfter(ticket({ blockedBy: ["CAI-9"] }), ticket({ classLabels: null, blockedBy: [], descriptionWait: null })), true, "read outside ticket with no blockers clears waits-for-blocker");
  assert.equal(goneAfter(ticket({ descriptionWait: { words: "later" } }), ticket({ descriptionWait: undefined })), false, "unread description never clears waits-for-description");
  assert.equal(goneAfter(ticket({ descriptionWait: { words: "later" } }), ticket({ category: "started", descriptionWait: { words: "later" } })), true, "starting the ticket clears waits-for-description even if text stays");
  assert.equal(goneAfter(ticket({ descriptionWait: undefined }), ticket({ descriptionWait: undefined })), false, "unread description keeps tickets-not-read uncleared");
  assert.equal(goneAfter(ticket({ descriptionWait: undefined }), ticket({ descriptionWait: null, blockedBy: [] })), true, "reading both clears tickets-not-read");
});

void test("every result of a round decides the step, and a count without an answer never clears or starts a fix", () => {
  const stops: Readonly<Record<ReviewRound["result"], string>> = { SHIP: "clear-to-merge", HOLD: "hold-without-findings",
    "no-result": "review-no-result", "findings-not-recorded": "review-findings-not-recorded", "not-recorded": "review-result-not-recorded" };
  for (const result of Object.values(COUNTED_ROUND_RESULTS)) {
    assert.equal(nameOf(answer(pull(round(result, "A", "none")))), stops[result], result);
  }
  const head = "b".repeat(40), older = "c".repeat(40);
  for (const result of ["no-result", "findings-not-recorded"] as const) {
    // Serious open findings and a lane that waits would start a fix for any other result.
    const serious = round(result, head, "critical", { touches: ["keys"], missing: ["two companies"] });
    const ofOlder = { ...serious, commit: older };
    assert.equal(nameOf(answer({ ...pull(serious, { head }), ...IDLE })), stops[result], `${result}, at the head`);
    assert.equal(nameOf(answer({ ...pull(ofOlder, { head }), ...IDLE })), stops[result], `${result}, older commit`);
    assert.equal(nameOf(answer({ ...pull(serious, { head, draft: true }), ...IDLE })), "draft", `${result}, draft`);
    const named = answer(pull(serious, { head }));
    assert.deepEqual(named.kind === "stop" && named.facts.missing, ["two companies"]);
  }
});

void test("a draft with passing checks and no review needed stays a draft", () => {
  const review = read("not-needed" as const, 4);
  assert.equal(nameOf(answer(pull(review, { draft: true }))), "draft");
  assert.equal(nameOf(answer(pull(review))), "clear-to-merge");
});
