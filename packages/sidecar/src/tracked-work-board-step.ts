import type { AgentStateMessage } from "@cairn/contract";
import type { BOARD_ACTION_WORDS, BOARD_STEP_WORDS, BOARD_STOP_WORDS } from "@cairn/contract/tracked-work-page";
import type { ApproachCheck, ReviewRound, StoredSnapshot, TicketClass, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { PullRequestWorkers } from "./pull-request-agents.ts";
import type { LaneDoubt, PullRequestDoubt } from "./tracked-work-ready-waits.ts";
import { judgeReadiness, type DescriptionWait, type OpenBlockers, type ReadinessVerdict } from "./tracked-work-readiness.ts";
import { isOpen } from "./tracked-work-state.ts";

/** Each step with what its answer never looked at. */
export const BOARD_STEPS = {
  "approach-check": ["check-running-or-older", "account-limit", "container-ticket"],
  "copy-requirements": ["container-ticket"],
  "start-build": ["free-places", "account-limit", "container-ticket"],
  "start-review-round": ["round-running", "finding-outcomes", "account-limit", "unpushed-work"],
  "send-findings-back": ["finding-outcomes", "account-limit", "unpushed-work"],
  "clear-to-merge": ["required-checks", "base-and-mergeability", "finding-outcomes", "unpushed-work"],
  "clean-up": ["unpushed-work"],
  "nothing-to-do": [],
} as const satisfies Readonly<Record<keyof typeof BOARD_STEP_WORDS, readonly string[]>>;

/** Every stop with its group and the one action that clears it. `unread` marks "could not check". */
export const BOARD_STOPS = {
  "tickets-not-read": { group: "broken", action: "read-linear", unread: true },
  "plan-not-read": { group: "broken", action: "read-plan", unread: true },
  "earlier-task-not-read": { group: "broken", action: "read-earlier-ticket", unread: true },
  "questions-not-read": { group: "broken", action: "read-questions", unread: true },
  "lanes-not-read": { group: "broken", action: "read-lanes", unread: true },
  "lane-state-unknown": { group: "broken", action: "look-at-lane", unread: true },
  "lane-not-visible": { group: "broken", action: "connect-machine", unread: true },
  "pull-requests-not-read": { group: "broken", action: "read-pull-requests", unread: true },
  "checks-not-read": { group: "broken", action: "read-checks", unread: true },
  "review-not-read": { group: "broken", action: "read-reviews", unread: true },
  "review-too-old": { group: "broken", action: "read-reviews", unread: true },
  "review-result-not-recorded": { group: "broken", action: "record-round", unread: true },
  "review-worst-not-recorded": { group: "broken", action: "record-round", unread: true },
  "review-touches-not-recorded": { group: "broken", action: "record-round", unread: true },
  "review-findings-not-recorded": { group: "broken", action: "record-round", unread: true },
  "class-not-read": { group: "broken", action: "read-linear", unread: true },
  "approach-not-read": { group: "broken", action: "read-reviews", unread: true },
  "requirements-not-recorded": { group: "broken", action: "look-for-requirements", unread: true },
  "merge-not-read": { group: "broken", action: "read-merge", unread: true },
  "start-not-confirmed": { group: "broken", action: "confirm-or-end-start", unread: false },
  "same-stop-again": { group: "broken", action: "find-cause", unread: false },
  "waits-for-task": { group: "waits", action: "finish-earlier-task", unread: false },
  "waits-for-event": { group: "waits", action: "take-event-out-of-plan", unread: false },
  "waits-for-blocker": { group: "waits", action: "finish-blocker", unread: false },
  "checks-pending": { group: "waits", action: "wait-for-checks", unread: false },
  "two-lanes": { group: "decision", action: "close-one-lane", unread: false },
  "two-pull-requests": { group: "decision", action: "close-one-pull-request", unread: false },
  "operator-question": { group: "decision", action: "answer-question", unread: false },
  "lane-asks": { group: "decision", action: "answer-lane", unread: false },
  "lane-blocked": { group: "decision", action: "unblock-lane", unread: false },
  "lane-without-pull-request": { group: "decision", action: "look-at-ticket", unread: false },
  "started-without-work": { group: "decision", action: "look-at-ticket", unread: false },
  "pull-request-closed": { group: "decision", action: "look-at-ticket", unread: false },
  "no-lane": { group: "decision", action: "start-fix-lane", unread: false },
  "findings-without-lane": { group: "decision", action: "start-fix-lane", unread: false },
  "failed-checks-without-lane": { group: "decision", action: "start-fix-lane", unread: false },
  "no-checks": { group: "decision", action: "start-checks", unread: false },
  "hold-without-findings": { group: "decision", action: "decide-on-hold", unread: false },
  "head-not-reviewed": { group: "decision", action: "decide-on-new-commits", unread: false },
  "round-needs-operator": { group: "decision", action: "ask-operator", unread: false },
  "step-needs-operator": { group: "decision", action: "ask-operator", unread: false },
  "draft": { group: "decision", action: "mark-ready-or-close", unread: false },
  "review-no-result": { group: "decision", action: "run-reviewers", unread: false },
  "not-in-plan": { group: "decision", action: "add-to-plan", unread: false },
  "no-pull-request-task": { group: "decision", action: "do-task-by-hand", unread: false },
  "no-class": { group: "decision", action: "set-class", unread: false },
  "class-label-differs": { group: "decision", action: "correct-label", unread: false },
  "approach-not-approved": { group: "decision", action: "run-new-check", unread: false },
  "open-after-finish": { group: "decision", action: "merge-or-close", unread: false },
  "finished-without-merge": { group: "decision", action: "look-at-ticket", unread: false },
  "not-covered": { group: "decision", action: "judge-ticket", unread: false },
  "waits-for-description": { group: "waits", action: "take-wait-out-of-ticket", unread: false },
} as const satisfies Readonly<Record<keyof typeof BOARD_STOP_WORDS, Readonly<{ group: string; action: keyof typeof BOARD_ACTION_WORDS; unread: boolean }>>>;

/** Raise it with every change that can give another answer for the same facts: a stop of an older version is never taken as cleared. */
export const BOARD_RULES_VERSION = 8;

type StepKind = keyof typeof BOARD_STEPS;
type StopType = keyof typeof BOARD_STOPS;
type NotJudged = (typeof BOARD_STEPS)[StepKind][number] | "unconfirmed-start-or-message" | "question-without-ticket" | "may-need-no-pull-request" | "merges-main-only" | "commits-since-review" | "silent-machines";
/** These come back in normal work, so a second one is no sign that the first was not cleared. */
export const RETURNING_STOPS: ReadonlySet<string> = new Set(["lane-asks", "lane-blocked", "operator-question", "round-needs-operator", "step-needs-operator"]);
type Lane = Readonly<{ node: string; name: string }>;
/** `start` marks a lane start that is on its way. */
type Target = Readonly<{ ticket: string; start?: "sending"; pullRequest?: string; commit?: string; round?: number; lane?: Lane; run?: string; checks?: "failed" }>;
type Facts = Readonly<Record<string, unknown>>;
type Judged =
  | Readonly<{ kind: "step"; step: StepKind; target: Target; notJudged: readonly NotJudged[] }>
  | Readonly<{ kind: "stop"; type: StopType; group: (typeof BOARD_STOPS)[StopType]["group"]; action: string; facts: Facts; cause: string; notJudged: readonly NotJudged[] }>;
/** `cause` names a stop by the ticket's issue, without commit, time or machine, so a later stop can be matched to it. */
export type BoardAnswer = Judged & Readonly<{ oldestReadMs: number | null; agents?: BoardInput["agents"] }>;

/** A value with the time it was read, null for a live list, or why it could not be read. */
export type Read<Value, Doubt = string> = Readonly<{ value: Value; readAt: string | null }> | Readonly<{ doubt: Doubt }>;
export type PlanTask = Readonly<{ task: string; ticketClass: TicketClass | null; noPr: boolean; hold: Readonly<{ task: string; ticket: string | null }> | Readonly<{ event: string }> | "not-read" | null }>;
type PullRequest = Readonly<{ id: string; head: string; draft: boolean; checks: StoredSnapshot<"pr-status">["checks"]; readAt: string; review: Read<ReviewRound | "not-needed" | null, "not-read" | "failed" | "too-old" | "older-than-work"> }>;

/** One ticket's facts. "not-recorded" is no answer: an open start may lack its ticket, and nobody looked for the requirements. */
export type BoardInput = Readonly<{
  now: number;
  /** The issue's reference, which stays when the ticket gets a new key. */
  issue: string;
  key: string;
  ticket: Read<Readonly<{ category: WorkflowCategory; classLabels: readonly TicketClass[] | null; blockedBy: OpenBlockers; descriptionWait: DescriptionWait; postMerge?: true }>>;
  /** Every plan task that names the ticket; null when no plan does and its project has none. */
  plan: Read<readonly PlanTask[] | null>;
  /** "sending" is a start on its way, "held" one that nobody confirmed. */
  unconfirmed: "none" | "sending" | "held" | "not-recorded";
  /**
   * `state` is the raw one, and `onRun` says that the lane waits for a run. `lastSeenOn` names the machines that are not
   * connected and last had a lane of this ticket that was not seen to end; `silent` names all others not connected.
   */
  lanes: Readonly<{ seen: readonly (Lane & Readonly<{ state: AgentStateMessage["state"]; onRun: boolean }>)[]; doubt: LaneDoubt | null; lastSeenOn: readonly string[]; silent: readonly string[] }>;
  questions: Read<readonly string[]>;
  /** Who works on each open pull request, also agents of other tickets. None is here on a host that has no agents to ask. */
  agents: readonly (Readonly<{ pullRequest: string }> & PullRequestWorkers)[];
  /**
   * `closed` is a pull request closed unmerged with no other in its place. Checks read too long ago arrive as "unknown", never as "passed".
   * The two "older-than-work" doubts name the read that is older than a lane's last work on the ticket.
   */
  pullRequests: Readonly<{ open: readonly PullRequest[]; closed: string | null; doubt: PullRequestDoubt | "links-older-than-work" | "pull-request-older-than-work" | null; readAt: string | null }>;
  /** Read only for a finished ticket. The doubt "no-longer-read" says that no later read will come. */
  delivery: Read<Readonly<{ open: readonly string[]; merged: string | null }>>;
  approach: Read<ApproachCheck | null>;
  requirements: Readonly<{ run: string; inTicket: boolean }> | "not-recorded";
}>;

/** `clearedCauses` are the causes of earlier stops that were confirmed as cleared. */
export type BoardSettings = Readonly<{ operatorFromRound: number; operatorSteps: ReadonlySet<Exclude<StepKind, "nothing-to-do">>; clearedCauses: ReadonlySet<string> }>;

const needsFix = ({ worst, touches }: ReviewRound): boolean => isSerious({ worst, touches }) || worst === "high" || worst === "medium";
const isSerious = ({ worst, touches }: Pick<ReviewRound, "worst" | "touches">): boolean => worst === "critical" || touches.some((touch) => touch !== "not-recorded");

function roundGap({ result, worst, touches }: ReviewRound): StopType | null {
  // A count without an answer comes before what the findings say: neither may clear a merge or start a fix lane.
  if (result === "no-result") return "review-no-result";
  if (result === "findings-not-recorded") return "review-findings-not-recorded";
  if (result === "not-recorded") return "review-result-not-recorded";
  if (worst === "not-recorded") return "review-worst-not-recorded";
  return touches.includes("not-recorded") ? "review-touches-not-recorded" : null;
}

/** The one next step or the one stop of a ticket. Pure: it reads no store and no clock, and starts nothing. */
export function boardStep(input: BoardInput, settings: BoardSettings): BoardAnswer {
  const { issue, key, lanes, pullRequests } = input;
  const readTimes: number[] = [];
  const used = (readAt: string | null): void => { if (readAt !== null) readTimes.push(Date.parse(readAt)); };
  const judged = judge();
  const oldestReadMs = readTimes.length === 0 ? null : input.now - Math.min(...readTimes);
  return { ...judged, oldestReadMs, ...input.agents.length === 0 ? {} : { agents: input.agents } };

  /** `known` names the cause; `seen` holds what may differ when the same stop comes back. */
  function stop(type: StopType, known: Facts = {}, seen: Facts = {}, notJudged: readonly NotJudged[] = []): Judged {
    const cause = JSON.stringify([issue, type, known]);
    const { group, action, unread } = BOARD_STOPS[type];
    // "No lane" returns whenever a named agent ends, yet still counts only after its five minutes.
    if (group !== "waits" && !unread && type !== "no-lane" && type !== "review-no-result" && !RETURNING_STOPS.has(type) && settings.clearedCauses.has(cause)) {
      return { kind: "stop", type: "same-stop-again", ...groupAndAction("same-stop-again"), facts: { ...known, ...seen, stop: type }, cause, notJudged };
    }
    return { kind: "stop", type, group, action, facts: { ...known, ...seen }, cause, notJudged };
  }

  function step(kind: StepKind, target: Omit<Target, "ticket"> = {}, more: readonly NotJudged[] = []): Judged {
    if (kind === "nothing-to-do") return { kind: "step", step: kind, target: { ticket: key, ...target }, notJudged: more };
    const unconfirmed: NotJudged[] = input.unconfirmed === "not-recorded" ? ["unconfirmed-start-or-message"] : [];
    const silent: NotJudged[] = lanes.silent.length + lanes.lastSeenOn.length > 0 ? ["silent-machines"] : [];
    const notJudged = [...BOARD_STEPS[kind], "question-without-ticket", ...unconfirmed, ...silent, ...more] as const;
    if (settings.operatorSteps.has(kind)) return stop("step-needs-operator", { step: kind }, target, notJudged);
    return { kind: "step", step: kind, target: { ticket: key, ...target }, notJudged };
  }

  function judge(): Judged {
    const { ticket, plan } = input;
    if ("doubt" in ticket) return stop("tickets-not-read", {}, ticket);
    used(ticket.readAt);
    if (!isOpen(ticket.value.category)) return finished();
    if ("doubt" in plan) return stop("plan-not-read", {}, plan);
    used(plan.readAt);
    const unclear = whoHasIt();
    if (unclear !== null) return unclear;
    const [lane] = lanes.seen;
    const busy = atWork();
    if (busy !== null) return busy;
    used(pullRequests.readAt);
    const [open] = pullRequests.open;
    if (open !== undefined) return pullRequests.doubt === null ? openPullRequest(open, lane) : pullRequestsUnread();
    const started = ticket.value.category === "started";
    if ((lane !== undefined || started) && pullRequests.doubt !== null) return pullRequestsUnread();
    if (pullRequests.closed !== null && pullRequests.doubt === null) return pullRequestClosed(pullRequests.closed);
    if (isPostMerge(input)) return step("nothing-to-do");
    if (lane !== undefined) return stop("lane-without-pull-request", {}, { lane: laneRef(lane) });
    if (started) return stop("started-without-work", {}, { machines: lanes.silent });
    return notStarted(ticket.value, plan.value);
  }

  function atWork(): Judged | null {
    const [lane] = lanes.seen;
    if (lane !== undefined && works(lane)) return step("nothing-to-do", { lane: laneRef(lane) });
    return input.unconfirmed === "sending" ? step("nothing-to-do", { start: "sending" }) : null;
  }

  /** The stops that hold for every ticket: a start in doubt, two of something, a question, or a lane nobody can judge. */
  function whoHasIt(): Judged | null {
    const { questions } = input;
    if (input.unconfirmed === "held") return stop("start-not-confirmed");
    if (lanes.seen.length > 1) return stop("two-lanes", {}, { lanes: lanes.seen.map(laneRef) });
    if (lanes.seen.length === 0 && lanes.lastSeenOn.length > 0) return stop("lane-not-visible", {}, { machines: lanes.lastSeenOn });
    // With a read in doubt, one of the two may be closed or merged by now.
    if (pullRequests.open.length > 1 && pullRequests.doubt === null) {
      for (const { readAt } of [pullRequests, ...pullRequests.open]) used(readAt);
      return stop("two-pull-requests", { pullRequests: pullRequests.open.map(({ id }) => id) });
    }
    if ("doubt" in questions) return stop("questions-not-read", {}, questions);
    used(questions.readAt);
    if (questions.value.length > 0) return stop("operator-question", { questions: questions.value });
    for (const lane of lanes.seen) {
      if (lane.state === "question") return stop("lane-asks", {}, { lane: laneRef(lane) });
      if (lane.state === "blocked") return stop("lane-blocked", {}, { lane: laneRef(lane) });
      if (lane.state === "unknown") return stop("lane-state-unknown", {}, { lane: laneRef(lane) });
    }
    return lanes.doubt === null ? null : stop("lanes-not-read", {}, { doubt: lanes.doubt, machines: lanes.silent });
  }

  function finished(): Judged {
    const { delivery } = input;
    if ("doubt" in delivery) return stop("merge-not-read", {}, delivery);
    used(delivery.readAt);
    if (delivery.value.open.length > 0) return stop("open-after-finish", { pullRequests: delivery.value.open });
    const [lane] = lanes.seen;
    if (lane === undefined && lanes.doubt === null && lanes.lastSeenOn.length === 0 && input.unconfirmed !== "held") return atWork() ?? step("nothing-to-do");
    const unclear = whoHasIt();
    if (unclear !== null) return unclear;
    const busy = atWork();
    if (busy !== null) return busy;
    const { merged } = delivery.value;
    if (merged !== null && isPostMerge(input)) return step("nothing-to-do");
    return merged === null ? stop("finished-without-merge", {}, { lane: laneRef(lane!) }) : step("clean-up", { lane: laneRef(lane!), pullRequest: merged });
  }

  function pullRequestsUnread(): Judged {
    return stop("pull-requests-not-read", {}, { doubt: pullRequests.doubt });
  }

  function pullRequestClosed(pullRequest: string): Judged {
    return stop("pull-request-closed", { pullRequest });
  }

  function openPullRequest(pullRequest: PullRequest, lane: Lane | undefined): Judged {
    const { id, head, draft, review } = pullRequest;
    used(pullRequest.readAt);
    if ("doubt" in review) return stop(review.doubt === "not-read" || review.doubt === "failed" ? "review-not-read" : "review-too-old", { pullRequest: id }, review);
    used(review.readAt);
    if (review.value === "not-needed") return draft ? stop("draft", { pullRequest: id }, { head }) : checked(pullRequest, lane);
    const round = review.value;
    const sendBack = (): Judged => sendToLane("findings-without-lane", pullRequest, lane, { round: round!.number });
    if (draft) {
      if (round?.result !== "HOLD" || round.commit !== head || roundGap(round) !== null || !needsFix(round)) return stop("draft", { pullRequest: id }, { head });
      return sendBack();
    }
    if (round === null) return startRound(pullRequest, 1);
    const { number, result, worst, touches, commit } = round;
    const about = { pullRequest: id, round: number, result, worst, touches };
    const gap = roundGap(round);
    if (gap !== null) return stop(gap, about, { commit, ...(round.missing && { missing: round.missing }) });
    if (commit !== head) {
      // Repairs after a passed round get no new round, whatever they touch; only a critical finding keeps it from passing.
      // A short or named commit may be the head itself, so only a full ID is known to be an earlier one.
      if (result === "SHIP" && worst !== "critical" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit)) return checked(pullRequest, lane, number, ["commits-since-review", "round-running"]);
      return isSerious(round) ? startRound(pullRequest, number + 1) : stop("head-not-reviewed", about, { commit, head }, ["merges-main-only"]);
    }
    if (needsFix(round)) return sendBack();
    return result === "HOLD" ? stop("hold-without-findings", about, { commit }) : checked(pullRequest, lane, number);
  }

  function startRound({ id, head }: PullRequest, round: number): Judged {
    if (round >= settings.operatorFromRound) return stop("round-needs-operator", { pullRequest: id, round }, { head });
    if (lanes.seen.length === 0 && workersOf(input, id)?.state === "nobody") return stop("no-lane", { pullRequest: id }, { head });
    return step("start-review-round", { pullRequest: id, commit: head, round });
  }

  function sendToLane(without: "findings-without-lane" | "failed-checks-without-lane", { id, head }: PullRequest, lane: Lane | undefined, what: Pick<Target, "round" | "checks">): Judged {
    const workers = workersOf(input, id);
    const to = lane ?? workers?.agents[0];
    // An agent named for the pull request stays out of the target, so naming another one does not start the step again.
    if (to !== undefined) return step("send-findings-back", { pullRequest: id, commit: head, ...lane && { lane: laneRef(lane) }, ...what });
    if (workers?.state === "not-known") return stop("lanes-not-read", {}, { doubt: workers.reason, pullRequest: id, head, ...what });
    return stop(without, { pullRequest: id, ...what }, { head });
  }

  function checked(pullRequest: PullRequest, lane: Lane | undefined, round?: number, more: readonly NotJudged[] = []): Judged {
    const { id, head, checks } = pullRequest;
    switch (checks) {
      case "pending": return stop("checks-pending", { pullRequest: id }, { head });
      case "failed": return sendToLane("failed-checks-without-lane", pullRequest, lane, { checks });
      case "unknown": return stop("checks-not-read", { pullRequest: id }, { head });
      case "none": return stop("no-checks", { pullRequest: id, missing: "all" }, { head });
      case "passed": return step("clear-to-merge", { pullRequest: id, commit: head, ...(round === undefined ? {} : { round }) }, more);
    }
  }

  function notStarted({ category, classLabels, blockedBy, descriptionWait }: Extract<BoardInput["ticket"], { value: unknown }>["value"], tasks: readonly PlanTask[] | null): Judged {
    const holds = (tasks ?? []).flatMap(({ hold }) => hold === null ? [] : [hold]);
    const verdict = judgeReadiness({
      planTasks: holds.filter((hold): hold is Extract<NonNullable<PlanTask["hold"]>, { task: string }> => hold !== "not-read" && "task" in hold),
      planEvents: holds.flatMap((hold) => hold !== "not-read" && "event" in hold ? [hold.event] : []),
      earlierTaskUnread: holds.includes("not-read"),
      descriptionWait,
      blockers: blockedBy,
    });
    if (verdict.kind !== "ready") return readinessStop(verdict);
    const byHand = tasks?.find(({ noPr }) => noPr);
    if (byHand !== undefined) return stop("no-pull-request-task", { task: byHand.task });
    if (category === "triage") return stop("not-covered", { category });
    if (pullRequests.doubt !== null) return pullRequestsUnread();
    if (classLabels === null) return stop("class-not-read");
    const planned = (tasks ?? []).flatMap(({ ticketClass }) => ticketClass ?? []);
    if (classLabels.length + planned.length === 0) return stop("no-class");
    if (classLabels.includes("judgment")) return approachOf(tasks);
    return planned.includes("judgment") ? stop("class-label-differs", { labels: classLabels, plan: "judgment" }) : build(tasks);
  }

  function readinessStop(verdict: Exclude<ReadinessVerdict, Readonly<{ kind: "ready" }>>): Judged {
    if (verdict.kind === "not-read") {
      return verdict.missing === "earlier-task" ? stop("earlier-task-not-read")
        : stop("tickets-not-read", {}, { doubt: verdict.missing === "description" ? "description-not-read" : "blockers-not-read" });
    }
    switch (verdict.by) {
      case "plan-task": return stop("waits-for-task", { task: verdict.task, ticket: verdict.ticket });
      case "plan-event": return stop("waits-for-event", { event: verdict.event });
      case "description": return stop("waits-for-description", { wait: verdict.wait });
      case "blocker": return stop("waits-for-blocker", { blockers: verdict.blockers });
    }
  }

  function approachOf(tasks: readonly PlanTask[] | null): Judged {
    const { approach, requirements } = input;
    if ("doubt" in approach) return stop("approach-not-read", {}, approach);
    used(approach.readAt);
    if (approach.value === null) return step("approach-check");
    const { runId: run, result, approved, asked } = approach.value;
    if (result === "not-approved") return stop("approach-not-approved", {}, { run, approved, asked });
    if (result === "approved") return build(tasks, run);
    // An answer about an older check says nothing about the requirements of this one.
    if (requirements === "not-recorded" || requirements.run !== run) return stop("requirements-not-recorded", {}, { run });
    return requirements.inTicket ? build(tasks, run) : step("copy-requirements", { run });
  }

  function build(tasks: readonly PlanTask[] | null, run?: string): Judged {
    return step("start-build", run === undefined ? {} : { run }, tasks === null || tasks.length === 0 ? ["may-need-no-pull-request"] : []);
  }
}

export const groupAndAction = (type: StopType) => ({ group: BOARD_STOPS[type].group, action: BOARD_STOPS[type].action });
const workersOf = ({ agents }: BoardInput, id: string) => agents.find(({ pullRequest }) => pullRequest === id);
const laneRef = ({ node, name }: Lane): Lane => ({ node, name });
const works = ({ state, onRun }: BoardInput["lanes"]["seen"][number]): boolean => state === "running" || state === "starting" || (state === "waiting" && onRun);

/** What a cause names, as `stop` wrote it. */
type Named = Readonly<{ pullRequest?: string; pullRequests?: readonly string[]; questions?: readonly string[]; round?: number }>;
type Question = (input: BoardInput, named: Named, settings: Omit<BoardSettings, "clearedCauses">) => boolean;

const tasksOf = ({ plan }: BoardInput): readonly PlanTask[] | undefined => "value" in plan ? plan.value ?? [] : undefined;
const labelsOf = ({ ticket }: BoardInput): readonly TicketClass[] | null => "value" in ticket ? ticket.value.classLabels : null;
const isStarted = ({ ticket }: BoardInput): boolean => "doubt" in ticket || ticket.value.category === "started";
const isNotBegun = ({ ticket }: BoardInput): boolean => "value" in ticket && isOpen(ticket.value.category) && ticket.value.category !== "started";
/** What was read of a finished ticket's pull requests. */
const deliveryOf = ({ ticket, delivery }: BoardInput) => "value" in ticket && !isOpen(ticket.value.category) && "value" in delivery ? delivery.value : undefined;
export const areLanesRead = ({ lanes }: BoardInput): boolean => lanes.doubt === null && lanes.lastSeenOn.length === 0;
const hasNoLane = (input: BoardInput): boolean => areLanesRead(input) && input.lanes.seen.length === 0;

/** The open pull requests, undefined when they were not read. The host hands over a finished ticket's only as its delivery. */
export function openOnes(input: BoardInput): readonly string[] | undefined {
  const { ticket, pullRequests: { open, doubt, readAt } } = input;
  if ("value" in ticket && !isOpen(ticket.value.category)) return deliveryOf(input)?.open;
  return "doubt" in ticket || doubt !== null || readAt === null ? undefined : open.map(({ id }) => id);
}

const hasPullRequest: Question = (input) => (openOnes(input)?.length ?? 0) > 0 || (deliveryOf(input)?.merged ?? null) !== null;
const isPostMerge = ({ ticket }: BoardInput) => "value" in ticket && ticket.value.postMerge === true;
const atMostOneOpen: Question = (input) => (openOnes(input)?.length ?? 2) <= 1;
const noneOpen: Question = (input, { pullRequests = [] }) => openOnes(input)?.every((id) => !pullRequests.includes(id)) === true;

/** The named pull request is not open any more, or its own read says so. */
const ofPullRequest = (says: (pullRequest: PullRequest, round: ReviewRound | null, named: Named) => boolean,
  ofWorkers: (workers: ReturnType<typeof workersOf>) => boolean = () => false): Question => (input, named) => {
  const open = openOnes(input);
  if (open === undefined) return false;
  if (!open.includes(named.pullRequest!) || ofWorkers(workersOf(input, named.pullRequest!))) return true;
  const found = input.pullRequests.doubt === null ? input.pullRequests.open.find(({ id }) => id === named.pullRequest) : undefined;
  return found !== undefined && says(found, "value" in found.review && found.review.value !== "not-needed" ? found.review.value : null, named);
};
const checksAre = (...wanted: readonly PullRequest["checks"][]): Question => ofPullRequest(({ checks }) => wanted.includes(checks));
const reviewIsRead = ofPullRequest(({ review }) => "value" in review);
const newerRound = ofPullRequest((_, round, named) => round !== null && round.number > named.round!);

/** Every lane is seen in a known state that is none of `states`; which lane the stop was about is not in its cause. */
const lanesAreNot = (...states: readonly AgentStateMessage["state"][]): Question => (input) =>
  areLanesRead(input) && input.lanes.seen.length > 0 && input.lanes.seen.every(({ state }) => state !== "unknown" && !states.includes(state));

/** One hold hides the others of its task, so none may be left. A started or finished ticket shows none although nobody read the earlier tickets. */
const isNotHeld: Question = (input) => isNotBegun(input) && tasksOf(input)?.every(({ hold }) => hold === null) === true;
/** A blocker can get a new key, so none may be left. Absent blockers were not read and clear nothing. */
const isNotBlocked: Question = (input) => "value" in input.ticket && input.ticket.value.blockedBy !== undefined && input.ticket.value.blockedBy.length === 0;
/** Null means the description was read with no leading wait; starting the ticket also ends the wait. */
const isNoDescriptionWait: Question = (input) => "value" in input.ticket && (!isNotBegun(input) || input.ticket.value.descriptionWait === null);

/** The ticket was read with a class, and neither its labels nor its plan say judgment, so no approach check is asked for. */
const needsNoApproach: Question = (input) => {
  const [labels, tasks] = [labelsOf(input), tasksOf(input)];
  if (labels === null || tasks === undefined) return false;
  const classes = [...labels, ...tasks.flatMap(({ ticketClass }) => ticketClass ?? [])];
  return classes.length > 0 && !classes.includes("judgment");
};
const areRequirementsRecorded: Question = ({ approach, requirements }) => "value" in approach && approach.value !== null
  && (approach.value.result === "approved" || (requirements !== "not-recorded" && requirements.run === approach.value.runId));
const either = (...questions: readonly Question[]): Question => (...given) => questions.some((question) => question(...given));

/** For a stop whose own fact the input does not tell. */
const staysUntilTicketEnds: Question = () => false;
type Line = Readonly<{ isGone: Question; outlivesTicket?: true }>;

/**
 * The one question for each kind of stop: was the fact that it is about read, and does it say that the stop is over? Any
 * doubt is a no, since a stop that stays costs little. A new kind does not compile without its line. A ticket that
 * ended ends its stops too, except those with `outlivesTicket`, whose fact is not about the ticket's work.
 */
const STOP_IS_GONE: Readonly<Record<Exclude<StopType, "same-stop-again">, Line>> = {
  "tickets-not-read": { isGone: (input) => "value" in input.ticket && (!isNotBegun(input) || (input.ticket.value.blockedBy !== undefined && input.ticket.value.descriptionWait !== undefined)) },
  "plan-not-read": { isGone: ({ plan }) => "value" in plan, outlivesTicket: true },
  "earlier-task-not-read": { isGone: isNotHeld },
  "questions-not-read": { isGone: ({ questions }) => "value" in questions, outlivesTicket: true },
  "lanes-not-read": { isGone: areLanesRead, outlivesTicket: true },
  "lane-state-unknown": { isGone: lanesAreNot() },
  "lane-not-visible": { isGone: areLanesRead, outlivesTicket: true },
  "pull-requests-not-read": { isGone: (input) => openOnes(input) !== undefined },
  "checks-not-read": { isGone: checksAre("passed", "failed", "pending", "none") },
  "review-not-read": { isGone: reviewIsRead },
  "review-too-old": { isGone: reviewIsRead },
  "review-result-not-recorded": { isGone: ofPullRequest((_, round) => round !== null && round.result !== "not-recorded") },
  "review-no-result": { isGone: ofPullRequest((_, round) => round !== null && round.result !== "no-result" && round.result !== "not-recorded") },
  "review-findings-not-recorded": { isGone: ofPullRequest((_, round) => round !== null && round.result !== "findings-not-recorded" && round.result !== "not-recorded") },
  "review-worst-not-recorded": { isGone: ofPullRequest((_, round) => round !== null && round.worst !== "not-recorded") },
  "review-touches-not-recorded": { isGone: ofPullRequest((_, round) => round !== null && !round.touches.includes("not-recorded")) },
  "class-not-read": { isGone: (input) => labelsOf(input) !== null },
  "approach-not-read": { isGone: either(({ approach }) => "value" in approach, needsNoApproach) },
  "requirements-not-recorded": { isGone: either(areRequirementsRecorded, needsNoApproach) },
  "merge-not-read": { isGone: (input) => deliveryOf(input) !== undefined },
  "start-not-confirmed": { isGone: ({ unconfirmed }) => unconfirmed === "none" || unconfirmed === "sending", outlivesTicket: true },
  "waits-for-task": { isGone: isNotHeld },
  "waits-for-event": { isGone: isNotHeld },
  "waits-for-blocker": { isGone: isNotBlocked },
  "checks-pending": { isGone: checksAre("passed", "failed") },
  "two-lanes": { isGone: (input) => areLanesRead(input) && input.lanes.seen.length <= 1, outlivesTicket: true },
  "two-pull-requests": { isGone: atMostOneOpen },
  "operator-question": { isGone: ({ questions }, { questions: asked = [] }) => "value" in questions && questions.value.every((id) => !asked.includes(id)), outlivesTicket: true },
  "lane-asks": { isGone: lanesAreNot("question", "blocked") },
  "lane-blocked": { isGone: lanesAreNot("question", "blocked") },
  // A lane without a pull request gives this stop also on a ticket that is not started.
  "lane-without-pull-request": { isGone: either(hasPullRequest, isPostMerge, (input) => !isStarted(input) && hasNoLane(input)), outlivesTicket: true },
  "started-without-work": { isGone: either(hasPullRequest, isPostMerge, (input) => !isStarted(input)) },
  // So does a closed pull request, so the ticket's state says nothing here.
  "pull-request-closed": { isGone: hasPullRequest },
  "no-lane": { isGone: ofPullRequest(() => false, (workers) => workers?.state === "worker" || workers?.state === "orchestrator") },
  "findings-without-lane": { isGone: newerRound },
  "failed-checks-without-lane": { isGone: checksAre("passed") },
  "no-checks": { isGone: checksAre("passed", "failed", "pending") },
  "hold-without-findings": { isGone: newerRound },
  "head-not-reviewed": { isGone: ofPullRequest(({ head }, round) => round?.commit === head) },
  "round-needs-operator": { isGone: either((_, { round }, { operatorFromRound }) => round! < operatorFromRound, ofPullRequest((_, round, named) => round !== null && round.number >= named.round!)) },
  "step-needs-operator": { isGone: staysUntilTicketEnds },
  "draft": { isGone: ofPullRequest(({ draft }) => !draft) },
  "not-in-plan": { isGone: staysUntilTicketEnds },
  "no-pull-request-task": { isGone: (input) => (tasksOf(input)?.length ?? 0) > 0 && tasksOf(input)!.every(({ noPr }) => !noPr) },
  "no-class": { isGone: (input) => (labelsOf(input)?.length ?? 0) > 0 || tasksOf(input)?.some(({ ticketClass }) => ticketClass !== null) === true },
  "class-label-differs": { isGone: either((input) => labelsOf(input)?.includes("judgment") === true, needsNoApproach) },
  "approach-not-approved": { isGone: either(({ approach }) => "value" in approach && approach.value !== null && approach.value.result !== "not-approved", needsNoApproach) },
  "open-after-finish": { isGone: noneOpen },
  "finished-without-merge": { isGone: (input) => (deliveryOf(input)?.merged ?? null) !== null, outlivesTicket: true },
  "not-covered": { isGone: staysUntilTicketEnds },
  "waits-for-description": { isGone: isNoDescriptionWait },
};
/** A later version may no longer have the type of a stored cause, and then it has no line. */
const lineOf = (type: string): Line | undefined => Object.hasOwn(STOP_IS_GONE, type) ? (STOP_IS_GONE as Readonly<Record<string, Line>>)[type] : undefined;

/** Whether the fact that an earlier stop is about was read and says that the stop is over, or its ticket ended with nothing left on it. */
export function isStopGone(cause: string, input: BoardInput, settings: Omit<BoardSettings, "clearedCauses">): boolean {
  const [, type, named] = JSON.parse(cause) as [string, string, Named];
  const line = lineOf(type);
  if (line === undefined) return false;
  const hasEnded = deliveryOf(input)?.open.length === 0 && hasNoLane(input);
  return line.isGone(input, named, settings) || (hasEnded && line.outlivesTicket !== true);
}

/** The same for a ticket that was read as finished with nothing left on it, for which no facts are loaded. */
export function endsWithTicket(cause: string): boolean {
  const [, type] = JSON.parse(cause) as [string, string];
  const line = lineOf(type);
  return line !== undefined && line.outlivesTicket !== true;
}
