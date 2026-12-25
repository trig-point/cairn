import type { AgentStateMessage } from "@cairn/contract";
import type { ApproachCheck, ReviewRound, StoredSnapshot, TicketClass, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { LaneDoubt, PullRequestDoubt } from "./tracked-work-ready-waits.ts";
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
} as const;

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
  "findings-without-lane": { group: "decision", action: "start-fix-lane", unread: false },
  "failed-checks-without-lane": { group: "decision", action: "start-fix-lane", unread: false },
  "no-checks": { group: "decision", action: "start-checks", unread: false },
  "hold-without-findings": { group: "decision", action: "decide-on-hold", unread: false },
  "head-not-reviewed": { group: "decision", action: "decide-on-new-commits", unread: false },
  "round-needs-operator": { group: "decision", action: "ask-operator", unread: false },
  "step-needs-operator": { group: "decision", action: "ask-operator", unread: false },
  "draft": { group: "decision", action: "mark-ready-or-close", unread: false },
  "not-in-plan": { group: "decision", action: "add-to-plan", unread: false },
  "no-pull-request-task": { group: "decision", action: "do-task-by-hand", unread: false },
  "no-class": { group: "decision", action: "set-class", unread: false },
  "class-label-differs": { group: "decision", action: "correct-label", unread: false },
  "approach-not-approved": { group: "decision", action: "run-new-check", unread: false },
  "open-after-finish": { group: "decision", action: "merge-or-close", unread: false },
  "finished-without-merge": { group: "decision", action: "look-at-ticket", unread: false },
  "not-covered": { group: "decision", action: "judge-ticket", unread: false },
} as const;

/** Raise it with every change that can give another answer for the same facts: a stop of an older version is never taken as cleared. */
export const BOARD_RULES_VERSION = 1;

type StepKind = keyof typeof BOARD_STEPS;
type StopType = keyof typeof BOARD_STOPS;
type NotJudged = (typeof BOARD_STEPS)[StepKind][number] | "unconfirmed-start-or-message" | "question-without-ticket" | "may-need-no-pull-request" | "merges-main-only" | "silent-machines";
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
export type BoardAnswer = Judged & Readonly<{ oldestReadMs: number | null }>;

/** A value with the time it was read, null for a live list, or why it could not be read. */
export type Read<Value, Doubt = string> = Readonly<{ value: Value; readAt: string | null }> | Readonly<{ doubt: Doubt }>;
export type PlanTask = Readonly<{ task: string; ticketClass: TicketClass | null; noPr: boolean; hold: Readonly<{ task: string; ticket: string | null }> | Readonly<{ event: string }> | "not-read" | null }>;
type PullRequest = Readonly<{ id: string; head: string; draft: boolean; checks: StoredSnapshot<"pr-status">["checks"]; readAt: string; review: Read<ReviewRound | null, "not-read" | "failed" | "too-old" | "older-than-work"> }>;

/** One ticket's facts. "not-recorded" is no answer: an open start may lack its ticket, and nobody looked for the requirements. */
export type BoardInput = Readonly<{
  now: number;
  /** The issue's reference, which stays when the ticket gets a new key. */
  issue: string;
  key: string;
  ticket: Read<Readonly<{ category: WorkflowCategory; classLabels: readonly TicketClass[] | null; urgent: boolean; blockedBy: readonly string[] }>>;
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
  return { ...judged, oldestReadMs: readTimes.length === 0 ? null : input.now - Math.min(...readTimes) };

  /** `known` names the cause; `seen` holds what may differ when the same stop comes back. */
  function stop(type: StopType, known: Facts = {}, seen: Facts = {}, notJudged: readonly NotJudged[] = []): Judged {
    const cause = JSON.stringify([issue, type, known]);
    const { group, action, unread } = BOARD_STOPS[type];
    if (group !== "waits" && !unread && !RETURNING_STOPS.has(type) && settings.clearedCauses.has(cause)) {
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
    if (gap !== null) return stop(gap, about, { commit });
    // A result counts only for the commit it judged, so a SHIP never clears a later one.
    if (commit !== head) return isSerious(round) ? startRound(pullRequest, number + 1) : stop("head-not-reviewed", about, { commit, head }, ["merges-main-only"]);
    if (needsFix(round)) return sendBack();
    return result === "HOLD" ? stop("hold-without-findings", about, { commit }) : checked(pullRequest, lane, number);
  }

  function startRound({ id, head }: PullRequest, round: number): Judged {
    return round >= settings.operatorFromRound ? stop("round-needs-operator", { pullRequest: id, round }, { head }) : step("start-review-round", { pullRequest: id, commit: head, round });
  }

  function sendToLane(without: "findings-without-lane" | "failed-checks-without-lane", { id, head }: PullRequest, lane: Lane | undefined, what: Pick<Target, "round" | "checks">): Judged {
    return lane === undefined ? stop(without, { pullRequest: id, ...what }, { head }) : step("send-findings-back", { pullRequest: id, commit: head, lane: laneRef(lane), ...what });
  }

  function checked(pullRequest: PullRequest, lane: Lane | undefined, round: number): Judged {
    const { id, head, checks } = pullRequest;
    switch (checks) {
      case "pending": return stop("checks-pending", { pullRequest: id }, { head });
      case "failed": return sendToLane("failed-checks-without-lane", pullRequest, lane, { checks });
      case "unknown": return stop("checks-not-read", { pullRequest: id }, { head });
      case "none": return stop("no-checks", { pullRequest: id, missing: "all" }, { head });
      case "passed": return step("clear-to-merge", { pullRequest: id, commit: head, round });
    }
  }

  function notStarted({ category, classLabels, urgent, blockedBy }: Extract<BoardInput["ticket"], { value: unknown }>["value"], tasks: readonly PlanTask[] | null): Judged {
    if (tasks?.length === 0 && !urgent) return stop("not-in-plan");
    const holds = (tasks ?? []).flatMap(({ hold }) => hold === null ? [] : [hold]);
    for (const hold of holds) {
      if (hold === "not-read") continue;
      return "event" in hold ? stop("waits-for-event", hold) : stop("waits-for-task", hold);
    }
    if (holds.length > 0) return stop("earlier-task-not-read");
    if (blockedBy.length > 0) return stop("waits-for-blocker", { blockers: blockedBy });
    const byHand = tasks?.find(({ noPr }) => noPr);
    if (byHand !== undefined) return stop("no-pull-request-task", { task: byHand.task });
    if (category === "triage") return stop("not-covered", { category });
    // Only a planned ticket has its pull requests read again before it is started, so without a task the last read of a closed one stands.
    if (pullRequests.doubt !== null) return pullRequests.closed !== null && !tasks?.length ? pullRequestClosed(pullRequests.closed) : pullRequestsUnread();
    if (classLabels === null) return stop("class-not-read");
    const planned = (tasks ?? []).flatMap(({ ticketClass }) => ticketClass ?? []);
    if (classLabels.length + planned.length === 0) return stop("no-class");
    if (classLabels.includes("judgment")) return approachOf(tasks);
    return planned.includes("judgment") ? stop("class-label-differs", { labels: classLabels, plan: "judgment" }) : build(tasks);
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
const laneRef = ({ node, name }: Lane): Lane => ({ node, name });
const works = ({ state, onRun }: BoardInput["lanes"]["seen"][number]): boolean => state === "running" || state === "starting" || (state === "waiting" && onRun);

/** What can take the place of a stop's answer while its condition still holds. "work" is a lane, a pull request or a started or finished ticket. */
type Hiding = "finished" | "start" | "other-lane" | "silent-lane" | "lane-state" | "lanes-doubt" | "question" | "other-pull-request" | "draft" | "review"
  | "not-started" | "work" | "not-in-plan" | "urgent" | "other-hold" | "hold" | "blocker" | "by-hand" | "triage";
type Needed = "starts" | "lanes" | "questions" | "pull-requests" | "delivery" | "reviews" | "checks" | "check-result" | "class" | "approach";
/** `needs` are the reads that must not be in doubt; the ticket and its plan always are such reads. What a needed read covers is not in `hiddenBy` again. */
type Clearing = Readonly<{ hiddenBy: readonly Hiding[]; needs?: readonly Needed[] }>;

const PULL_REQUESTS = ["pull-requests", "delivery"] as const;
const BEFORE_PULL_REQUESTS = ["start", "other-lane", "silent-lane", "question", "lane-state", "lanes-doubt"] as const;
const BEFORE_ONE_PULL_REQUEST = [...BEFORE_PULL_REQUESTS, "other-pull-request"] as const;
const WITHOUT_LANE = ["start", "silent-lane", "question", "lanes-doubt", "other-pull-request", "draft"] as const;
const BEFORE_HOLDS = ["start", "silent-lane", "question", "lanes-doubt", "work"] as const;
const BEFORE_CLASS = [...BEFORE_HOLDS, "hold", "blocker", "by-hand", "triage"] as const;
const OF_REVIEW: Clearing = { hiddenBy: [...BEFORE_ONE_PULL_REQUEST, "draft"], needs: [...PULL_REQUESTS, "reviews"] };
const OF_CHECKS: Clearing = { hiddenBy: [...BEFORE_ONE_PULL_REQUEST, "draft", "review"], needs: [...PULL_REQUESTS, "checks"] };
const OF_LANE_STATE: Clearing = { hiddenBy: ["finished", "start", "other-lane", "question", "other-pull-request"], needs: ["lanes"] };

/** One line for each stop that a cause can name, so a new stop does not compile without its own. */
const CLEARING: Readonly<Record<Exclude<StopType, "same-stop-again">, Clearing>> = {
  "tickets-not-read": { hiddenBy: [] },
  "plan-not-read": { hiddenBy: ["finished"] },
  "earlier-task-not-read": { hiddenBy: [...BEFORE_HOLDS, "other-hold"] },
  "questions-not-read": { hiddenBy: ["finished"], needs: ["questions"] },
  "lanes-not-read": { hiddenBy: ["finished"], needs: ["lanes"] },
  "lane-state-unknown": OF_LANE_STATE,
  "lane-not-visible": { hiddenBy: ["finished"], needs: ["lanes"] },
  "pull-requests-not-read": { hiddenBy: [...BEFORE_PULL_REQUESTS, "not-started"], needs: ["delivery"] },
  "checks-not-read": { hiddenBy: [], needs: [...PULL_REQUESTS, "checks"] },
  "review-not-read": { hiddenBy: [], needs: [...PULL_REQUESTS, "reviews"] },
  "review-too-old": { hiddenBy: [], needs: [...PULL_REQUESTS, "reviews"] },
  "review-result-not-recorded": OF_REVIEW,
  "review-worst-not-recorded": OF_REVIEW,
  "review-touches-not-recorded": OF_REVIEW,
  "class-not-read": { hiddenBy: ["work"], needs: ["class"] },
  "approach-not-read": { hiddenBy: ["work"], needs: ["approach"] },
  "requirements-not-recorded": { hiddenBy: [...BEFORE_CLASS, "not-in-plan"], needs: ["class", "approach"] },
  "merge-not-read": { hiddenBy: [] },
  "start-not-confirmed": { hiddenBy: ["finished"], needs: ["starts"] },
  "waits-for-task": { hiddenBy: [...BEFORE_HOLDS, "other-hold"] },
  "waits-for-event": { hiddenBy: [...BEFORE_HOLDS, "other-hold"] },
  // A blocker or question that is left keeps its stop by name.
  "waits-for-blocker": { hiddenBy: ["work"] },
  "checks-pending": OF_CHECKS,
  "two-lanes": { hiddenBy: ["finished", "start"], needs: ["lanes"] },
  "two-pull-requests": { hiddenBy: [], needs: PULL_REQUESTS },
  "operator-question": { hiddenBy: ["finished"], needs: ["questions"] },
  "lane-asks": OF_LANE_STATE,
  "lane-blocked": OF_LANE_STATE,
  "lane-without-pull-request": { hiddenBy: ["start", "other-lane", "question", "lane-state"], needs: ["lanes", ...PULL_REQUESTS] },
  "started-without-work": { hiddenBy: ["start", "silent-lane", "question", "lanes-doubt"], needs: ["pull-requests"] },
  "pull-request-closed": { hiddenBy: BEFORE_PULL_REQUESTS, needs: PULL_REQUESTS },
  "findings-without-lane": { hiddenBy: WITHOUT_LANE, needs: [...PULL_REQUESTS, "reviews"] },
  "failed-checks-without-lane": { hiddenBy: [...WITHOUT_LANE, "review"], needs: [...PULL_REQUESTS, "check-result"] },
  "no-checks": OF_CHECKS,
  "hold-without-findings": OF_REVIEW,
  "head-not-reviewed": OF_REVIEW,
  "round-needs-operator": OF_REVIEW,
  // The kept step can be any one, so everything before each of them counts.
  "step-needs-operator": { hiddenBy: [...BEFORE_ONE_PULL_REQUEST, "draft", "not-in-plan", "hold", "blocker", "by-hand", "triage"], needs: [...PULL_REQUESTS, "reviews", "checks", "class", "approach"] },
  "draft": { hiddenBy: [...BEFORE_ONE_PULL_REQUEST, "review"], needs: PULL_REQUESTS },
  "not-in-plan": { hiddenBy: [...BEFORE_HOLDS, "urgent"] },
  "no-pull-request-task": { hiddenBy: [...BEFORE_HOLDS, "hold", "blocker"] },
  "no-class": { hiddenBy: [...BEFORE_CLASS, "not-in-plan"], needs: ["class"] },
  "class-label-differs": { hiddenBy: BEFORE_CLASS, needs: ["class"] },
  "approach-not-approved": { hiddenBy: [...BEFORE_CLASS, "not-in-plan"], needs: ["class", "approach"] },
  "open-after-finish": { hiddenBy: [], needs: ["delivery"] },
  "finished-without-merge": { hiddenBy: ["start", "other-lane", "question", "lane-state", "other-pull-request"], needs: ["lanes", "delivery"] },
  "not-covered": { hiddenBy: [...BEFORE_HOLDS, "not-in-plan", "hold", "blocker", "by-hand"] },
};

const withLanes = (input: BoardInput, lanes: Partial<BoardInput["lanes"]>): BoardInput => ({ ...input, lanes: { ...input.lanes, ...lanes } });
const withOpen = (input: BoardInput, open: readonly PullRequest[]): BoardInput => ({ ...input, pullRequests: { ...input.pullRequests, open } });
type TicketFacts = Extract<BoardInput["ticket"], { value: unknown }>["value"];
const withTicket = (input: BoardInput, change: (ticket: TicketFacts) => Partial<TicketFacts>): BoardInput =>
  "doubt" in input.ticket ? input : { ...input, ticket: { ...input.ticket, value: { ...input.ticket.value, ...change(input.ticket.value) } } };
const withTasks = (input: BoardInput, change: Partial<PlanTask>): BoardInput =>
  "doubt" in input.plan || input.plan.value === null ? input : { ...input, plan: { ...input.plan, value: input.plan.value.map((task) => ({ ...task, ...change })) } };
const idle = (lane: BoardInput["lanes"]["seen"][number]) => ({ ...lane, state: "waiting", onRun: false } as const);

/** The input without one hiding fact. Of several lanes, pull requests or holds, each alone is looked at. */
const WITHOUT: Readonly<Record<Hiding, (input: BoardInput) => BoardInput | readonly BoardInput[]>> = {
  "finished": (input) => withTicket(input, ({ category }) => isOpen(category) ? {} : { category: "started" }),
  "start": (input) => ({ ...input, unconfirmed: "none" }),
  "other-lane": (input) => input.lanes.seen.length < 2 ? input : input.lanes.seen.map((lane) => withLanes(input, { seen: [lane] })),
  "silent-lane": (input) => withLanes(input, { lastSeenOn: [] }),
  "lane-state": (input) => withLanes(input, { seen: input.lanes.seen.map(idle) }),
  "lanes-doubt": (input) => withLanes(input, { doubt: null }),
  "question": (input) => ({ ...input, questions: { value: [], readAt: null } }),
  "other-pull-request": (input) => input.pullRequests.open.length < 2 ? input : input.pullRequests.open.map((pullRequest) => withOpen(input, [pullRequest])),
  "draft": (input) => withOpen(input, input.pullRequests.open.map((pullRequest) => ({ ...pullRequest, draft: false }))),
  "review": (input) => withOpen(input, input.pullRequests.open.map((pullRequest) =>
    ({ ...pullRequest, review: { value: { number: 1, result: "SHIP", commit: pullRequest.head, at: pullRequest.readAt, worst: "none", touches: [] }, readAt: null } }))),
  "not-started": (input) => withTicket(input, ({ category }) => isOpen(category) ? { category: "started" } : {}),
  "work": (input) => withTicket({ ...withLanes(input, { seen: [] }), pullRequests: { open: [], closed: null, doubt: null, readAt: null } },
    ({ category }) => category === "started" || !isOpen(category) ? { category: "unstarted" } : {}),
  "not-in-plan": (input) => withTicket(input, () => ({ urgent: true })),
  "urgent": (input) => withTicket(input, () => ({ urgent: false })),
  "other-hold": (input) => "doubt" in input.plan || (input.plan.value?.length ?? 0) < 2 ? input : input.plan.value!.map((task) => ({ ...input, plan: { value: [task], readAt: null } })),
  "hold": (input) => withTasks(input, { hold: null }),
  "blocker": (input) => withTicket(input, () => ({ blockedBy: [] })),
  "by-hand": (input) => withTasks(input, { noPr: false }),
  "triage": (input) => withTicket(input, ({ category }) => category === "triage" ? { category: "unstarted" } : {}),
};

const checksOf = ({ pullRequests }: BoardInput) => pullRequests.open.map(({ checks }) => checks);
const IN_DOUBT: Readonly<Record<Needed, (input: BoardInput) => boolean>> = {
  "starts": ({ unconfirmed }) => unconfirmed === "not-recorded",
  "lanes": ({ lanes }) => lanes.doubt !== null || lanes.lastSeenOn.length > 0,
  "questions": ({ questions }) => "doubt" in questions,
  "pull-requests": ({ ticket, pullRequests }) => "value" in ticket && isOpen(ticket.value.category) && pullRequests.doubt !== null,
  "delivery": ({ ticket, delivery }) => "value" in ticket && !isOpen(ticket.value.category) && "doubt" in delivery,
  "reviews": ({ pullRequests }) => pullRequests.open.some(({ review }) => "doubt" in review),
  "checks": (input) => checksOf(input).includes("unknown"),
  "check-result": (input) => checksOf(input).some((checks) => checks === "unknown" || checks === "pending"),
  "class": ({ ticket }) => "value" in ticket && ticket.value.classLabels === null,
  "approach": ({ approach }) => "doubt" in approach,
};

type Named = Readonly<{ pullRequest?: string; pullRequests?: readonly string[]; questions?: readonly string[]; blockers?: readonly string[] }>;
/** A cause as `stop` wrote it. A later version may no longer have its type, and then it has no line. */
function causeOf(cause: string): Readonly<{ named: ReadonlySet<string>; clearing: Clearing | undefined }> {
  const [, type, { pullRequest, pullRequests = [], questions = [], blockers = [] }] = JSON.parse(cause) as [string, string, Named];
  return { named: new Set([...pullRequest === undefined ? [] : [pullRequest], ...pullRequests, ...questions, ...blockers]), clearing: (CLEARING as Readonly<Record<string, Clearing>>)[type] };
}

/** Whether the condition of an earlier stop is gone: no fact that can hide it does, its lane counts as idle, and it is still not the answer. */
export function isStopGone(cause: string, input: BoardInput, settings: Omit<BoardSettings, "clearedCauses">): boolean {
  const { named, clearing } = causeOf(cause);
  const { ticket, plan, delivery, questions, pullRequests } = input;
  if (clearing === undefined || "doubt" in ticket || "doubt" in plan || clearing.needs?.some((read) => IN_DOUBT[read](input))) return false;
  // One more or one less of several gives another cause, while what the stop named may still be there.
  const left = [...ticket.value.blockedBy, ..."value" in questions ? questions.value : [], ...!isOpen(ticket.value.category) && "value" in delivery ? delivery.value.open : []];
  if (left.some((id) => named.has(id)) || pullRequests.open.filter(({ id }) => named.has(id)).length > 1) return false;
  const rested = withLanes(input, { seen: input.lanes.seen.map((lane) => works(lane) ? idle(lane) : lane) });
  return clearing.hiddenBy.reduce<readonly BoardInput[]>((inputs, hiding) => inputs.flatMap(WITHOUT[hiding]), [rested]).every((shown) => {
    const answer = boardStep(shown, { ...settings, clearedCauses: new Set() });
    return answer.kind === "step" || answer.cause !== cause;
  });
}

/** Whether a stop is gone once its ticket is finished with nothing left on it, when no facts are loaded for it any more. */
export function endsWithTicket(cause: string): boolean {
  const { clearing } = causeOf(cause);
  return clearing !== undefined && !clearing.hiddenBy.some((hiding) => hiding === "finished" || hiding === "work");
}
