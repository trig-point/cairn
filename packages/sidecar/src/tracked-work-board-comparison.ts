import { isDeepStrictEqual } from "node:util";
import { isClosedUnmerged, REVIEW_TOKENS_SUBJECT, REVIEWS_SUBJECT, type ExternalRef, type Observation } from "@cairn/contract/tracked-work";
import { BOARD_SHARE_MIN_CASES, BOARD_STEP_WORDS, BOARD_UNPROVABLE_STEPS, BOARD_WINDOW_DAYS, type BOARD_ACT_WORDS, type BOARD_WHY_WORDS, type BoardComparison } from "@cairn/contract/tracked-work-page";
import type { SenderIdentityStore } from "./sender-identity.ts";
import { SESSION_TICKET_LIMITS, type LaneRow, type SessionTicketStore } from "./session-ticket-store.ts";
import type { BoardEvidence, BoardSteps, RecordedStep } from "./tracked-work-board-record.ts";
import { refKey } from "./tracked-work-keys.ts";
import { confirmedPrStatus } from "./tracked-work-pr-status.ts";
import { pullKey } from "./tracked-work-review-tokens.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** Two times of different clocks that lie closer than this have no known order. */
export const CLOCK_TOLERANCE_MS = 30_000;
/** How long a result waits for a source to be read before nobody can tell. */
export const COMPARISON_CUTOFF_MS = 24 * 60 * 60_000;
const NEVER = -Infinity;

type StepKind = keyof typeof BOARD_STEP_WORDS;
type ActKind = keyof typeof BOARD_ACT_WORDS;
type Why = keyof typeof BOARD_WHY_WORDS;
type Lane = Readonly<{ node: string; name: string | null }>;
type Source = "sessions" | "deliveries" | "pull-requests" | "rounds" | "checks";
/** The earliest and the latest time at which something can have happened. Both are the same when the time is known. */
type Span = readonly [fromMs: number, untilMs: number];
/** One session's times on the ticket, over all its rows. `gone` says when its lane ended, and is null while the lane goes on or its machine is only disconnected. */
type Session = Lane & Readonly<{ spans: readonly Span[]; gone: Span | null }>;
/** `over` says when it was merged or closed. `head` is null when the merged commit is not known. */
type Pull = Readonly<{ id: string; openedMs: number | null; state: "open" | "merged" | "closed"; over: Span; head: string | null }>;
/** What the sources say about one ticket. `reads` says up to when each is complete, `NEVER` for one that could not be read. */
export type TicketEvidence = Readonly<{
  reads: Readonly<Record<Source, number>>; sessions: readonly Session[]; pulls: readonly Pull[]; deliveriesMs: readonly number[];
  /** `startedMs` is null when only the time of the record is known, and `commit` for the rounds before the last one, which only their number tells of. */
  rounds: readonly Readonly<{ pullRequest: string; commit: string | null; startedMs: number | null; doneMs: number }>[];
  check: Readonly<{ run: string; endedMs: number }> | null;
}>;
/** A ticket whose evidence is damaged has null. */
export type ComparisonInput = Readonly<{ nowMs: number; steps: readonly RecordedStep[]; recorded: BoardSteps["recorded"]; record: Pick<BoardEvidence, "orders" | "commits" | "damaged">; tickets: ReadonlyMap<string, TicketEvidence | null> }>;
type Moment = Readonly<{ span: Span; clock: "host" | "github" | "reviews" }>;
/** `span` is when it began, and `unplaced` says why that is not known. `over` is when it stopped to matter for a later step. `doubt` says why it may not be what it looks like. */
type Act = Moment & Readonly<{ kind: ActKind; what: string; doneMs: number; over: Span; target: Readonly<Record<string, unknown>>; unplaced: Why | null; doubt: Why | null }>;
type Judged = Readonly<{ result: "same" | "nothing-yet"; isOrderNotCompared?: boolean } | { result: "another" | "cannot-tell"; why: Why; act?: Act | undefined }>;
export type ComparedStep = Readonly<{ step: RecordedStep }> & Judged;

/** The sources that must have been read to know every act of a kind. */
const SOURCES_OF: Readonly<Record<ActKind, readonly Source[]>> = {
  "approach-check": ["checks", "sessions"],
  "copy-requirements": [],
  "start-build": ["pull-requests", "sessions"],
  "start-review-round": ["rounds", "pull-requests"],
  "send-findings-back": ["deliveries", "sessions", "pull-requests"],
  "clear-to-merge": ["pull-requests"],
  "clean-up": ["sessions", "pull-requests"],
};
/** The kinds of acts that can decide each kind of step. */
const DECIDED_BY: Readonly<Record<StepKind, readonly ActKind[]>> = {
  "approach-check": ["approach-check", "start-build"],
  "copy-requirements": ["copy-requirements", "start-build"],
  "start-build": ["start-build", "approach-check"],
  "start-review-round": ["start-review-round", "clear-to-merge"],
  "send-findings-back": ["send-findings-back", "start-review-round", "clear-to-merge"],
  "clear-to-merge": ["clear-to-merge", "start-review-round"],
  "clean-up": ["clean-up"],
  "nothing-to-do": ["approach-check", "start-build", "start-review-round", "send-findings-back", "clear-to-merge", "clean-up"],
};
const decidedBy = (step: string) => Object.hasOwn(DECIDED_BY, step) ? DECIDED_BY[step as StepKind] : undefined;
const isIdle = ({ step }: RecordedStep): boolean => step === "nothing-to-do";

const hostMoment = (atMs: number): Moment => ({ span: [atMs, atMs], clock: "host" });
/** Certain only when no time of the one can lie before a time of the other. */
const isAfter = (later: Moment, earlier: Moment): boolean => later.span[0] > earlier.span[1] + (later.clock === earlier.clock ? 0 : CLOCK_TOLERANCE_MS);
const isExact = ({ span }: Moment): boolean => span[0] === span[1];
const firstMsOf = ({ spans }: Session): number => Math.min(...spans.map(([fromMs]) => fromMs));
/** A stored last-seen time may be a minute early. */
const isOnAt = ({ spans }: Session, atMs: number, slackMs = 0): boolean => spans.some(([fromMs, untilMs]) => fromMs - slackMs <= atMs && atMs <= untilMs + SESSION_TICKET_LIMITS.lastSeenLagMs + slackMs);

const actOf = (kind: ActKind, what: string, clock: Moment["clock"], span: Span, more: Partial<Act> = {}): Act =>
  ({ kind, what, clock, span, doneMs: span[1], over: [Infinity, Infinity], target: {}, unplaced: span[0] === span[1] ? null : "no-start", doubt: null, ...more });

/** Who opened a pull request is not stored, so its build's start is known only when one session of the ticket was there. */
function buildOf({ id, openedMs, over }: Pull, sessions: readonly Session[]): Act {
  const doneMs = openedMs ?? over[1];
  const there = openedMs === null ? [] : sessions.filter((session) => isOnAt(session, openedMs, CLOCK_TOLERANCE_MS));
  const fromMs = there.length === 0 ? NEVER : Math.min(...there.map(firstMsOf));
  if (there.length === 1) return actOf("start-build", id, "host", [fromMs, fromMs], { doneMs, over });
  return actOf("start-build", id, "github", [fromMs, doneMs], { over, unplaced: openedMs === null ? "no-start" : there.length > 1 ? "several-sessions" : "no-session" });
}

/** Each commit that followed a message to a session of the ticket. The host does not keep which commits only merge main. */
function sendsOf({ deliveriesMs, pulls }: TicketEvidence, { commits }: ComparisonInput["record"]): Act[] {
  return pulls.flatMap(({ id }) => {
    const own = commits.filter(({ pullRequest }) => pullRequest === id);
    return own.slice(1).flatMap(({ readMs: doneMs, head }, index): Act[] => {
      const atMs = deliveriesMs.find((sentMs) => sentMs > own[index]!.readMs && sentMs < doneMs);
      return atMs === undefined ? [] : [actOf("send-findings-back", `${id} ${head}`, "host", [atMs, atMs], { doneMs, over: [doneMs, doneMs], target: { pullRequest: id }, doubt: "merge-of-main-not-known" })];
    });
  });
}

/** The board names a build after an approved run only once it has read the run's requirements in the ticket, so they came after it last asked for them. */
function copiesOf(steps: readonly RecordedStep[]): Act[] {
  return steps.flatMap(({ step, target: { run }, firstSeenMs }) => {
    if (step !== "start-build" || typeof run !== "string") return [];
    const asked = steps.findLast((other) => other.step === "copy-requirements" && other.target.run === run && other.firstSeenMs < firstSeenMs);
    const span: Span = [asked === undefined ? NEVER : asked.firstSeenMs + 1, firstSeenMs];
    return [actOf("copy-requirements", run, "host", span, { over: [firstSeenMs, firstSeenMs], target: { run }, unplaced: null })];
  });
}

function actsOf(evidence: TicketEvidence, steps: readonly RecordedStep[], record: ComparisonInput["record"], isShared: (pull: string) => boolean): Act[] {
  const { sessions, pulls, rounds, check } = evidence;
  const merged = pulls.filter(({ state }) => state === "merged");
  const firstMergeMs = Math.min(Infinity, ...merged.map(({ over }) => over[0]));
  /** Nobody knows which of its tickets an act on a shared pull request was for. */
  const ofPull = (pull: string, act: Act): Act => isShared(pull) ? { ...act, doubt: "act-of-another-step" } : act;
  return [
    ...pulls.map((pull) => ofPull(pull.id, buildOf(pull, sessions))),
    ...merged.map(({ id, over, head }) => ofPull(id, actOf("clear-to-merge", id, "github", over, { target: { pullRequest: id, commit: head }, doubt: head === null ? "head-not-known" : null }))),
    ...rounds.map(({ pullRequest, commit, startedMs, doneMs }) => ofPull(pullRequest, actOf("start-review-round", `${pullRequest} ${commit ?? "earlier"}`, "reviews", startedMs === null ? [NEVER, doneMs] : [startedMs, startedMs],
      { doneMs, target: { pullRequest, commit }, doubt: commit === null ? "no-start" : null }))),
    ...check === null ? [] : [actOf("approach-check", check.run, "reviews", [NEVER, check.endedMs])],
    ...copiesOf(steps),
    ...sendsOf(evidence, record).map((act) => ofPull(String(act.target.pullRequest), act)),
    ...sessions.flatMap(({ node, name, gone }) => gone === null || gone[1] < firstMergeMs ? [] : [actOf("clean-up", `${node}/${name ?? "?"}`, "host", gone, { target: { lane: { node, name } }, unplaced: isExact({ span: gone, clock: "host" }) ? null : "several-sessions" })]),
  ];
}

/**
 * Compares each recorded step with the first act that followed it. A step is the same only when no act that could decide
 * it can lie between the step and that act. Pure, so a corrected rule can run again over the whole week.
 */
export function compareSteps(input: ComparisonInput): ComparedStep[] {
  const { nowMs, recorded, record, tickets } = input;
  const damaged = new Set(record.damaged.map(({ table }) => table));
  const linked = Map.groupBy([...tickets.values()].flatMap((evidence) => evidence?.pulls ?? []), ({ id }) => id);
  return [...Map.groupBy(input.steps, ({ ticket }) => refKey(ticket)).values()].flatMap((all): ComparedStep[] => {
    const steps = onceForEachCommit(all.toSorted((left, right) => left.firstSeenMs - right.firstSeenMs || left.entryId - right.entryId));
    const evidence = tickets.get(refKey(steps[0]!.ticket));
    if (!evidence) return steps.map((step) => ({ step, result: "cannot-tell" as const, why: "damaged" as const }));
    const { reads, sessions } = evidence;
    const known = actsOf(evidence, steps, record, (pull) => (linked.get(pull)?.length ?? 0) > 1);
    const named = steps.filter((step) => !isIdle(step));
    const settled = new Set<string>();
    const nameOf = ({ kind, what }: Act) => `${kind} ${what}`;
    // An act that settles a named step says nothing about the time without one, so those are judged last.
    const judged = new Map([...named, ...steps.filter(isIdle)].map((step) => [step, judge(step)]));
    return steps.map((step) => ({ step, ...judged.get(step)! }));

    function judge(step: RecordedStep): Judged {
      const kinds = decidedBy(step.step);
      if (step.endedAfterGap !== false) return { result: "cannot-tell", why: step.endedAfterGap === null ? "end-not-kept" : "ended-after-gap" };
      if (kinds === undefined) return { result: "cannot-tell", why: "unknown-step" };
      if (damaged.has("board_commits") && kinds.includes("send-findings-back")) return { result: "cannot-tell", why: "damaged" };
      if (isIdle(step) && step.endedMs === null) return { result: "nothing-yet" };
      const since = hostMoment(step.firstSeenMs);
      const until = hostMoment(isIdle(step) ? step.endedMs! : Infinity);
      const acts = known.filter((act) => kinds.includes(act.kind) && !isAfter(since, { span: act.over, clock: act.clock }) && !(isIdle(step) && settled.has(nameOf(act))))
        .map((act) => act.kind === "approach-check" ? placedCheck(act, step) : act);
      const early = acts.filter((act) => isAfter(since, act) && canBeTheStep(act, step));
      if (early.length > 0) return underWay(early, since);
      return settle(step, kinds, since, until, acts.filter((act) => !isAfter(since, act) && !isAfter(act, until)).sort((left, right) => left.span[1] - right.span[1]));
    }

    function underWay(early: readonly Act[], since: Moment): Judged {
      const sure = early.find(({ doubt, over, clock }) => doubt === null && isAfter({ span: over, clock }, since));
      if (sure === undefined) return { result: "cannot-tell", why: early[0]!.doubt ?? "no-end", act: early[0] };
      if (settled.has(nameOf(sure))) return { result: "cannot-tell", why: "act-of-another-step", act: sure };
      settled.add(nameOf(sure));
      return { result: "another", why: "under-way", act: sure };
    }

    /** By the first of the acts that can have begun after the step was seen, once every source was read after it. */
    function settle(step: RecordedStep, kinds: readonly ActKind[], since: Moment, until: Moment, acts: readonly Act[]): Judged {
      const [first] = acts;
      const sinceMs = first === undefined ? isIdle(step) ? step.endedMs! : step.firstSeenMs : Math.max(...[step.firstSeenMs, first.span[1], first.doneMs].filter(Number.isFinite));
      const times = step.projects.map((project) => recorded.filter((time) => refKey(time.project) === refKey(project)));
      const isRead = kinds.flatMap((kind) => SOURCES_OF[kind]).every((source) => reads[source] > sinceMs + CLOCK_TOLERANCE_MS) && times.every((own) => own.some(({ untilMs }) => untilMs >= sinceMs));
      if (!isRead) return nowMs - sinceMs >= COMPARISON_CUTOFF_MS ? { result: "cannot-tell", why: "not-read", act: first } : { result: "nothing-yet" };
      if (first === undefined && !isIdle(step)) return { result: "nothing-yet" };
      if (!times.every((own) => own.some(({ fromMs, untilMs }) => fromMs <= step.firstSeenMs && sinceMs <= untilMs))) return { result: "cannot-tell", why: "in-gap", act: first };
      if (first === undefined) return { result: "same" };
      const doubt = doubtOf(acts, since, until);
      if (doubt !== null) return { result: "cannot-tell", why: doubt, act: first };
      if (!isIdle(step) && named.some(({ firstSeenMs }) => firstSeenMs > step.firstSeenMs && firstSeenMs < first.span[1])) return { result: "cannot-tell", why: "act-of-another-step", act: first };
      settled.add(nameOf(first));
      if (!isTheStep(first, step)) return { result: "another", why: "another-act", act: first };
      return first.kind === "start-build" ? inOrder(step, first) : { result: "same" };
    }

    /** Null when the first act surely began after the step, inside its time, and before each other act. */
    function doubtOf([first, ...others]: readonly Act[], since: Moment, until: Moment): Why | null {
      const act = first!;
      const why = act.doubt ?? act.unplaced;
      if (why !== null) return why;
      if (!isAfter(act, since) || !isAfter(until, act)) return isExact(act) ? "times-too-close" : "no-start";
      const between = others.find((other) => !isAfter(other, act) && !(isExact(other) && other.kind === act.kind && isDeepStrictEqual([other.span, other.target], [act.span, act.target])));
      return between === undefined ? null : between.unplaced ?? (isExact(between) && isExact(act) ? "times-too-close" : "no-start");
    }

    /** Only its end is stored. It began after the step when the one session that can have run it did. */
    function placedCheck(act: Act, { firstSeenMs, projects }: RecordedStep): Act {
      const endedMs = act.span[1];
      const began = sessions.map(firstMsOf).filter((fromMs) => fromMs > firstSeenMs && fromMs <= endedMs + CLOCK_TOLERANCE_MS);
      const isSeenLive = projects.every((project) => recorded.some((time) => refKey(time.project) === refKey(project) && time.fromMs < firstSeenMs && firstSeenMs <= time.untilMs));
      if (!isSeenLive || began.length !== 1 || began[0]! + CLOCK_TOLERANCE_MS >= endedMs || sessions.some((session) => isOnAt(session, firstSeenMs))) return act;
      return { ...act, span: [began[0]!, endedMs], unplaced: null };
    }

    function inOrder({ ticket, projects }: RecordedStep, act: Act): Judged {
      if (damaged.has("board_orders")) return { result: "cannot-tell", why: "damaged" };
      const places = projects.flatMap((project) => {
        const order = record.orders.findLast((stored) => refKey(stored.project) === refKey(project) && stored.atMs <= act.span[0])?.order;
        const place = Array.isArray(order) ? order.findIndex(({ issue }) => issue !== null && refKey(issue as ExternalRef) === refKey(ticket)) : -1;
        return place === -1 ? [] : [place];
      });
      return places.length === 0 ? { result: "same", isOrderNotCompared: true } : places.includes(0) ? { result: "same" } : { result: "another", why: "out-of-order", act };
    }
  });
}

const isTheStep = ({ kind, target }: Act, step: RecordedStep): boolean => kind === step.step && Object.entries(target).every(([name, value]) => isDeepStrictEqual(step.target[name], value));
/** Also true when a part of the act that would tell is not known. */
const canBeTheStep = (act: Act, step: RecordedStep): boolean => isTheStep({ ...act, target: Object.fromEntries(Object.entries(act.target).filter(([, value]) => value !== null)) }, step);

/** The first entry of each step for a pull request and commit stands for all that came back. */
function onceForEachCommit(steps: readonly RecordedStep[]): RecordedStep[] {
  const seen = new Set<string>();
  return steps.filter(({ step, target: { pullRequest, commit } }) => {
    if (pullRequest === undefined || commit === undefined) return true;
    const name = JSON.stringify([step, pullRequest, commit]);
    return !seen.has(name) && seen.add(name);
  });
}

export type ComparisonSources = Readonly<{ sessions: Pick<SessionTicketStore, "forTickets" | "forLanes">; deliveries: Pick<SenderIdentityStore, "deliveriesTo"> }>;
type ComparisonDraft = Readonly<{ available: number; slice: (take: number) => BoardComparison }>;

/** The comparison over the days of the answer, for the steps that name one of `projects`, from what the host holds. */
export function readBoardComparison(store: TrackedWorkStore, sources: ComparisonSources, projects: readonly ExternalRef[], nowMs: number, onError: (error: unknown) => void): ComparisonDraft {
  const wanted = new Set(projects.map(refKey));
  const { steps, damaged, recorded } = store.boardSteps(nowMs - BOARD_WINDOW_DAYS * 24 * 60 * 60_000);
  const shared = readShared(store, sources, steps, nowMs);
  const tickets = new Map([...Map.groupBy(steps, ({ ticket }) => refKey(ticket))].map(([key, own]) => [key, evidenceOrNull(own)]));
  const compared = compareSteps({ nowMs, steps, recorded, record: store.boardEvidence(), tickets }).filter(({ step }) => step.projects.some((project) => wanted.has(refKey(project))));
  // One whose projects cannot be read belongs to every answer, so none hides it.
  const lost = damaged.filter((entry) => entry.projects.length === 0 || entry.projects.some((project) => wanted.has(project)));
  const time = (atMs: number) => new Date(atMs).toISOString();
  const rows = [...compared.flatMap((entry): BoardComparison["rows"] => !("why" in entry) ? [] : [{
    ticket: entry.step.key, step: entry.step.step, since: time(entry.step.firstSeenMs), result: entry.result, why: entry.why, notJudged: [...entry.step.notJudged],
    act: entry.act === undefined ? null : { step: entry.act.kind, what: entry.act.what, at: isExact(entry.act) ? time(entry.act.span[0]) : null } }]),
  ...lost.map(({ entryId, key }) => ({ ticket: key ?? `entry ${entryId}`, step: "damaged", since: null, result: "cannot-tell" as const, why: "damaged", notJudged: [], act: null }))]
    .sort((left, right) => Number(left.result === "cannot-tell") - Number(right.result === "cannot-tell") || String(left.since).localeCompare(String(right.since)));
  const count = (result: Judged["result"], kind: string) => compared.filter((entry) => entry.result === result && entry.step.step === kind).length;
  const kinds = [...new Set([...Object.keys(BOARD_STEP_WORDS), ...compared.map(({ step }) => step.step)])].map((step) => {
    const [same, another, cannotTell] = [count("same", step), count("another", step), count("cannot-tell", step)];
    const cases = same + another + cannotTell;
    const isProvable = !(BOARD_UNPROVABLE_STEPS as readonly string[]).includes(step);
    return { step, same, another, cannotTell, nothingYet: count("nothing-yet", step), isProvable, sharePercent: isProvable && cases >= BOARD_SHARE_MIN_CASES ? Math.floor(same * 100 / cases) : null };
  });
  const reasons = Map.groupBy(rows.filter(({ result }) => result === "cannot-tell"), ({ why }) => why);
  return { available: rows.length, slice: (take) => ({
    kinds, damaged: lost.length, rows: rows.slice(0, take), rowsLeftOut: Math.max(0, rows.length - take), harm: "not-judged",
    reasons: [...reasons].map(([why, own]) => ({ why, count: own.length })).sort((left, right) => right.count - left.count || left.why.localeCompare(right.why)),
    orderNotCompared: compared.filter((entry) => entry.result === "same" && entry.isOrderNotCompared).length,
    openLong: compared.filter(({ step }) => step.endedMs === null && nowMs - step.firstSeenMs > COMPARISON_CUTOFF_MS).length,
    gaps: [...Map.groupBy(recorded, ({ project }) => refKey(project))].reduce((total, [key, own]) => total + (wanted.has(key) ? own.length - 1 : 0), 0),
    unnamedRounds: unnamedRoundsOf(shared, compared.flatMap(({ step }) => tickets.get(refKey(step.ticket))?.pulls ?? [])),
  }) };

  /** Damage to what is stored about one ticket leaves the others comparable. */
  function evidenceOrNull(own: readonly RecordedStep[]): TicketEvidence | null {
    try {
      return ticketEvidence(store, shared, own[0]!.ticket);
    } catch (error) {
      onError(error);
      return null;
    }
  }
}

/** What every ticket shares, read once: per ticket it would be read hundreds of times. */
type Shared = Readonly<{ nowMs: number; keys: ReadonlyMap<string, ReadonlySet<string>>; sessions: ReadonlyMap<string, readonly KnownSession[]> | undefined; sentMs: ReadonlyMap<string, readonly number[]> | undefined; withoutCheck: ReadonlySet<string>; reviews: Observation<"reviews">; tokens: Observation<"review-tokens"> }>;
type KnownSession = Session & Readonly<{ sessionId: string | null }>;

function readShared(store: TrackedWorkStore, { sessions: table, deliveries }: ComparisonSources, steps: readonly RecordedStep[], nowMs: number): Shared {
  const own = new Set(steps.map(({ ticket }) => refKey(ticket)));
  const keys = new Map([...keysByTicket(store, steps)].filter(([ticket]) => own.has(ticket)));
  const sessions = sessionsByTicket(table, keys);
  const ids = [...sessions?.values() ?? []].flat().flatMap(({ sessionId }) => sessionId ?? []);
  const sent = deliveries.deliveriesTo(ids, Math.min(nowMs, ...steps.map(({ firstSeenMs }) => firstSeenMs)));
  const projects = new Map(steps.flatMap((step) => step.projects.map((project) => [refKey(project), project] as const)));
  // Only a judgment ticket gets an approach check. A step that asked for one says that the ticket was judgment then.
  const memberships = [...projects.values()].map((project) => store.readObservation(project, { role: "membership" }));
  const members = memberships.flatMap((read) => "latest" in read ? read.confirmed?.snapshot?.members ?? [] : []).flatMap((member) => member.presence === "present" && member.classLabels?.length && !member.classLabels.includes("judgment") ? [refKey(member.issueRef)] : []);
  const judged = new Set(steps.flatMap(({ ticket, step }) => step === "approach-check" || step === "copy-requirements" ? [refKey(ticket)] : []));
  return { nowMs, keys, sessions, sentMs: sent && new Map([...Map.groupBy(sent, ({ sessionId }) => sessionId)].map(([sessionId, own]) => [sessionId, own.map(({ atMs }) => atMs)])),
    withoutCheck: new Set(members.filter((ticket) => !judged.has(ticket))),
    reviews: store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }), tokens: store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }) };
}

/** Every key a ticket goes by: that of its steps and, after a move to another team, the older one that the plan still names. */
function keysByTicket(store: TrackedWorkStore, steps: readonly RecordedStep[]): Map<string, ReadonlySet<string>> {
  const connections = new Set(steps.map(({ ticket }) => ticket.connectionId));
  const named = [...steps.map(({ ticket, key }) => [refKey(ticket), key] as const),
    ...store.listItems().flatMap(({ itemId }) => store.readyWaits(itemId)).map(({ issueRef, planKey }) => [refKey(issueRef), planKey] as const),
    ...[...connections].flatMap((connectionId) => [...store.outsideTickets(connectionId)].flatMap(([key, { answer }]) => answer?.ticket ? [[refKey({ connectionId, externalId: answer.ticket.issueId }), key] as const] : []))];
  return new Map([...Map.groupBy(named, ([ticket]) => ticket)].map(([ticket, own]) => [ticket, new Set(own.map(([, key]) => key.toUpperCase()))]));
}

function ticketEvidence(store: TrackedWorkStore, shared: Shared, ticket: ExternalRef): TicketEvidence {
  const { nowMs, reviews, sentMs } = shared;
  const ref = refKey(ticket);
  const sessions = shared.sessions?.get(ref) ?? [];
  const { pulls, readMs: pullsReadMs } = pullsOf(store, ticket);
  const { rounds, readMs: roundsReadMs } = roundsOf(shared, pulls);
  const asked = "latest" in reviews ? reviews.confirmed?.snapshot?.tickets?.find((entry) => shared.keys.get(ref)!.has(entry.ticket.toUpperCase())) : undefined;
  const areSessionsRead = shared.sessions !== undefined;
  return {
    sessions, pulls, rounds, deliveriesMs: sessions.flatMap(({ sessionId }) => sentMs?.get(sessionId ?? "") ?? []).sort((left, right) => left - right),
    check: asked?.check ? { run: asked.check.runId, endedMs: Date.parse(asked.check.at) } : null,
    reads: { sessions: areSessionsRead ? nowMs : NEVER, "pull-requests": pullsReadMs, rounds: roundsReadMs,
      // A message to a session without an ID cannot be found.
      deliveries: areSessionsRead && sentMs !== undefined && sessions.every(({ sessionId }) => sessionId !== null) ? nowMs : NEVER,
      checks: asked !== undefined && "latest" in reviews ? Date.parse(reviews.confirmed!.startedAt) : shared.withoutCheck.has(ref) ? nowMs : NEVER },
  };
}

/** Undefined when the table could not be read. A move, a new tag or a short loss of the tag begins a new row for the same session. */
function sessionsByTicket(store: ComparisonSources["sessions"], keys: ReadonlyMap<string, ReadonlySet<string>>): Map<string, KnownSession[]> | undefined {
  const ticketOf = new Map([...keys].flatMap(([ticket, own]) => [...own].map((key) => [key, ticket] as const)));
  const read = store.forTickets([...ticketOf.keys()]);
  if (read.kind !== "read") return undefined;
  const lanes = store.forLanes(read.rows);
  if (lanes.kind !== "read") return undefined;
  const found = new Map<string, KnownSession[]>();
  const own = Map.groupBy(read.rows.map((row) => ({ ...row, ticket: row.reading.kind === "ticket" ? ticketOf.get(row.reading.key)! : "" })), ({ ticket, nodeId, sessionId, name }) => JSON.stringify([ticket, sessionId ?? [nodeId, name]]));
  const [byName, bySession] = [Map.groupBy(lanes.rows, laneName), Map.groupBy(lanes.rows, ({ sessionId }) => sessionId)];
  for (const parts of own.values()) {
    const { ticket, nodeId: node, name, sessionId } = parts.at(-1)!;
    found.set(ticket, [...found.get(ticket) ?? [], { node, name, sessionId, spans: parts.map(({ firstSeenMs, lastSeenMs }) => [firstSeenMs, lastSeenMs] as const), gone: goneOf(parts.at(-1)!, byName, bySession) }]);
  }
  return found;
}

const laneName = ({ nodeId, name }: Pick<LaneRow, "nodeId" | "name">): string => JSON.stringify([nodeId, name]);

/** The session may have gone on with another ticket, and after it the lane with another session. Whether that was still the same lane is not stored. */
function goneOf(row: Pick<LaneRow, "nodeId" | "name" | "sessionId">, byName: ReadonlyMap<string, readonly LaneRow[]>, bySession: ReadonlyMap<string | null, readonly LaneRow[]>): Span | null {
  const lane = byName.get(laneName(row)) ?? [];
  const own = row.sessionId === null ? lane.filter(({ sessionId }) => sessionId === null) : bySession.get(row.sessionId) ?? [];
  if (own.some(({ open }) => open)) return null;
  const lastMs = Math.max(...own.map(({ lastSeenMs }) => lastSeenMs));
  const later = lane.filter((other) => !own.includes(other) && (other.open || other.lastSeenMs >= lastMs));
  // Without a name nobody can say which later session was the same lane.
  return [lastMs, row.name === null || later.some(({ open }) => open) ? Infinity : Math.max(lastMs, ...later.map(({ lastSeenMs }) => lastSeenMs))];
}

const msOf = (time: string | null | undefined): number | null => time ? Date.parse(time) : null;

/** The pull requests of every link read of the ticket. A pull request that is not open is not read again, so its last read stays complete. */
function pullsOf(store: TrackedWorkStore, ticket: ExternalRef): Readonly<{ pulls: Pull[]; readMs: number }> {
  const links = [...store.listObservations("open-links", ticket), ...store.listObservations("links", ticket)].flatMap(({ confirmed }) => confirmed?.outcome === "read" ? [confirmed] : []);
  let readMs = Math.max(NEVER, ...links.map(({ startedAt }) => Date.parse(startedAt)));
  const refs = new Map(links.flatMap(({ snapshot }) => snapshot.links.map(({ prRef }) => [refKey(prRef), prRef] as const)));
  const pulls = [...refs.values()].flatMap((prRef): Pull[] => {
    const status = confirmedPrStatus(store.readObservation(prRef, { role: "pr-status" }));
    const merges = store.listObservations("merge", prRef).flatMap(({ confirmed }) => confirmed?.outcome === "read" ? [confirmed] : []);
    const merge = merges.find(({ snapshot }) => snapshot.state === "merged") ?? merges[0];
    const last = merge ?? status;
    const isMerged = merge?.snapshot.state === "merged" || status?.snapshot.state === "merged";
    const state = isMerged ? "merged" : isClosedUnmerged(last?.snapshot.state ?? null) ? "closed" : "open";
    if (state === "open") readMs = Math.min(readMs, Math.max(NEVER, ...[merge, status].map((read) => msOf(read?.startedAt) ?? NEVER)));
    if (!last) return [];
    const openedMs = msOf(merge?.snapshot.openedAt ?? status?.snapshot.openedAt);
    const mergedMs = isMerged ? msOf(merge?.sourceChangedAt ?? status?.snapshot.mergedAt) : null;
    // When it was closed is not stored, only the read that saw it so.
    const over: Span = state === "open" ? [Infinity, Infinity] : mergedMs === null ? [openedMs ?? NEVER, Date.parse(last.readAt)] : [mergedMs, mergedMs];
    // A status read's head can be older than the merged one, so only a merge read's counts.
    return [{ id: prRef.externalId, openedMs, state, over, head: isMerged ? merge?.snapshot.headOid ?? null : null }];
  });
  return { pulls, readMs };
}

/** All rounds of a merged pull request. Of an open one the host knows the last round and how many there were, but no start. */
function roundsOf({ tokens, reviews }: Shared, pulls: readonly Pull[]): Readonly<{ rounds: TicketEvidence["rounds"]; readMs: number }> {
  const all = confirmedTokens(tokens);
  const last = "latest" in reviews ? reviews.confirmed : null;
  let readMs = Infinity;
  const rounds = pulls.flatMap(({ id }): TicketEvidence["rounds"][number][] => {
    const recorded = all?.snapshot?.pullRequests.find((entry) => pullKey(entry) === id.toLowerCase())?.recorded;
    const lastOne = last?.snapshot?.pullRequests.find((entry) => pullKey(entry) === id.toLowerCase());
    readMs = Math.min(readMs, recorded !== undefined ? Date.parse(all!.startedAt) : lastOne !== undefined ? Date.parse(last!.startedAt) : NEVER);
    if (recorded !== undefined) return recorded.map(({ commit, recordedAt, startedAt }) => ({ pullRequest: id, commit, startedMs: msOf(startedAt), doneMs: Date.parse(recordedAt) }));
    if (!lastOne?.round) return [];
    const { number, commit, at } = lastOne.round;
    const round = { pullRequest: id, commit, startedMs: null, doneMs: Date.parse(at) };
    return number > 1 ? [round, { ...round, commit: null }] : [round];
  });
  return { rounds, readMs };
}

const confirmedTokens = (tokens: Observation<"review-tokens">) => "latest" in tokens && tokens.confirmed?.snapshot?.failure === undefined ? tokens.confirmed : null;

/** Null when the count of a repository of these pull requests was not read. */
function unnamedRoundsOf({ tokens }: Shared, pulls: readonly Pull[]): number | null {
  const read = confirmedTokens(tokens)?.snapshot;
  const asked = new Set(read?.pullRequests.map(({ repository }) => repository.toLowerCase()));
  const shown = new Set(pulls.map(({ id }) => id.slice(0, id.lastIndexOf("#")).toLowerCase()));
  if ([...shown].some((repository) => !asked.has(repository))) return null;
  return (read?.unnamedRounds ?? []).reduce((total, { repository, rounds }) => total + (shown.has(repository.toLowerCase()) ? rounds : 0), 0);
}
