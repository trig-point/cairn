import { isDeepStrictEqual } from "node:util";
import { isClosedUnmerged, REVIEW_TOKENS_SUBJECT, REVIEWS_SUBJECT, type ExternalRef, type Observation } from "@cairn/contract/tracked-work";
import { BOARD_SHARE_MIN_CASES, BOARD_STEP_WORDS, BOARD_UNPROVABLE_STEPS, BOARD_WINDOW_DAYS, type BOARD_WHY_WORDS, type BoardComparison } from "@cairn/contract/tracked-work-page";
import type { SenderIdentityStore } from "./sender-identity.ts";
import { SESSION_TICKET_LIMITS, type SessionTicketStore } from "./session-ticket-store.ts";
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
type Why = keyof typeof BOARD_WHY_WORDS;
type Lane = Readonly<{ node: string; name: string | null }>;
type Source = "sessions" | "deliveries" | "pull-requests" | "rounds" | "checks";
/** One session's times on the ticket, over all its rows. `endedMs` is null while it goes on or its machine is only disconnected. */
type Session = Lane & Readonly<{ spans: readonly (readonly [fromMs: number, untilMs: number])[]; endedMs: number | null }>;
type Pull = Readonly<{ id: string; openedMs: number | null; isClosed: boolean; merged: Readonly<{ atMs: number | null; head: string | null }> | null }>;
/** What the sources say about one ticket. `reads` says up to when each is complete, `NEVER` for one that could not be read. */
export type TicketEvidence = Readonly<{
  reads: Readonly<Record<Source, number>>; sessions: readonly Session[]; pulls: readonly Pull[]; deliveriesMs: readonly number[];
  /** `startedMs` is null when only the time of the record is known. */
  rounds: readonly Readonly<{ pullRequest: string; commit: string; startedMs: number | null; doneMs: number }>[];
  check: Readonly<{ run: string; endedMs: number }> | null;
}>;
export type ComparisonInput = Readonly<{ nowMs: number; steps: readonly RecordedStep[]; recorded: BoardSteps["recorded"]; record: Pick<BoardEvidence, "orders" | "commits" | "damaged">; tickets: ReadonlyMap<string, TicketEvidence> }>;
/** `atMs` places the act, by its start when that is known; `overMs` is when it stopped to matter for a later step. */
type Act = Readonly<{ kind: StepKind; what: string; atMs: number | null; isHostClock: boolean; doneMs: number; overMs: number; target: Readonly<Record<string, unknown>>; lane?: Lane; doubt: Why | null }>;
type Judged = Readonly<{ result: "same" | "nothing-yet"; isOrderNotCompared?: boolean } | { result: "another" | "cannot-tell"; why: Why; act?: Act | undefined }>;
export type ComparedStep = Readonly<{ step: RecordedStep }> & Judged;

/** The acts that can decide each kind of step, and the sources that must have been read after them. */
const DECIDED_BY: Readonly<Record<StepKind, Readonly<{ acts: readonly StepKind[]; reads: readonly Source[] }>>> = {
  "approach-check": { acts: ["approach-check", "start-build"], reads: ["checks", "pull-requests", "sessions"] },
  "copy-requirements": { acts: ["copy-requirements", "start-build"], reads: ["pull-requests", "sessions"] },
  "start-build": { acts: ["start-build", "approach-check"], reads: ["pull-requests", "sessions"] },
  "start-review-round": { acts: ["start-review-round", "clear-to-merge"], reads: ["rounds", "pull-requests"] },
  "send-findings-back": { acts: ["send-findings-back", "start-review-round", "clear-to-merge"], reads: ["deliveries", "rounds", "pull-requests"] },
  "clear-to-merge": { acts: ["clear-to-merge", "start-review-round"], reads: ["pull-requests", "rounds"] },
  "clean-up": { acts: ["clean-up"], reads: ["sessions"] },
  "nothing-to-do": { acts: ["approach-check", "start-build", "start-review-round", "send-findings-back", "clear-to-merge", "clean-up"], reads: ["sessions", "deliveries", "rounds", "pull-requests"] },
};
const decidedBy = (step: string) => Object.hasOwn(DECIDED_BY, step) ? DECIDED_BY[step as StepKind] : undefined;
const isIdle = ({ step }: RecordedStep): boolean => step === "nothing-to-do";

const firstMsOf = ({ spans }: Session): number => Math.min(...spans.map(([fromMs]) => fromMs));
/** A stored last-seen time may be a minute early. */
const isOnAt = ({ spans }: Session, atMs: number, slackMs = 0): boolean => spans.some(([fromMs, untilMs]) => fromMs - slackMs <= atMs && atMs <= untilMs + SESSION_TICKET_LIMITS.lastSeenLagMs + slackMs);
const isSameLane = (left: Lane, right: Lane): boolean => left.node === right.node && left.name === right.name;

/** Who opened a pull request is not stored, so it is proven only when one session of the ticket was there. */
function buildOf({ id, openedMs, isClosed, merged }: Pull, sessions: readonly Session[]): Act {
  const there = openedMs === null ? [] : sessions.filter((session) => isOnAt(session, openedMs, CLOCK_TOLERANCE_MS));
  const [only] = there.length === 1 ? there : [];
  return { kind: "start-build", what: id, atMs: only === undefined ? openedMs : firstMsOf(only), isHostClock: only !== undefined, doneMs: openedMs ?? NEVER, overMs: isClosed ? NEVER : merged === null ? Infinity : merged.atMs ?? NEVER,
    target: {}, ...only === undefined ? {} : { lane: only }, doubt: openedMs === null ? "no-start" : there.length > 1 ? "several-sessions" : only === undefined ? "no-session" : null };
}

/** Each commit that followed a message to a session of the ticket. The host does not keep which commits only merge main. */
function sendsOf({ deliveriesMs, pulls }: TicketEvidence, { commits }: ComparisonInput["record"]): Act[] {
  return pulls.flatMap(({ id }) => {
    const own = commits.filter(({ pullRequest }) => pullRequest === id);
    return own.slice(1).flatMap(({ readMs: doneMs, head }, index): Act[] => {
      const atMs = deliveriesMs.find((sentMs) => sentMs > own[index]!.readMs && sentMs < doneMs);
      return atMs === undefined ? [] : [{ kind: "send-findings-back", what: `${id} ${head}`, atMs, isHostClock: true, doneMs, overMs: Infinity, target: { pullRequest: id }, doubt: "merge-of-main-not-known" }];
    });
  });
}

function actsOf(evidence: TicketEvidence, steps: readonly RecordedStep[], record: ComparisonInput["record"]): Act[] {
  const { sessions, pulls, rounds, check } = evidence;
  const at = (kind: StepKind, what: string, atMs: number | null, target: Act["target"], more: Partial<Act> = {}): Act => ({ kind, what, atMs, isHostClock: false, doneMs: atMs ?? NEVER, overMs: Infinity, target, doubt: atMs === null ? "no-start" : null, ...more });
  const firstMergeMs = Math.min(Infinity, ...pulls.flatMap(({ merged }) => merged?.atMs ?? []));
  return [
    ...pulls.map((pull) => buildOf(pull, sessions)),
    ...pulls.flatMap(({ id, merged }) => merged === null ? [] : [at("clear-to-merge", id, merged.atMs, { pullRequest: id, commit: merged.head }, merged.head === null ? { doubt: "head-not-known" } : {})]),
    ...rounds.map(({ pullRequest, commit, startedMs, doneMs }) => at("start-review-round", `${pullRequest} ${commit}`, startedMs ?? doneMs, { pullRequest, commit }, { doneMs, doubt: startedMs === null ? "no-start" : null })),
    ...check === null ? [] : [at("approach-check", check.run, check.endedMs, {}, { doubt: "no-start" })],
    // The board names a build after an approved run only once it has read the run's requirements in the ticket.
    ...steps.flatMap(({ step, target: { run }, firstSeenMs }) => step === "start-build" && typeof run === "string" ? [at("copy-requirements", run, firstSeenMs, { run }, { isHostClock: true })] : []),
    ...sendsOf(evidence, record),
    ...sessions.flatMap((session) => session.endedMs === null || session.endedMs < firstMergeMs ? [] : [at("clean-up", `${session.node}/${session.name ?? "?"}`, session.endedMs, { lane: { node: session.node, name: session.name } }, { isHostClock: true, lane: session,
      doubt: sessions.some((other) => other !== session && isSameLane(other, session) && (other.endedMs ?? Infinity) >= session.endedMs!) ? "several-sessions" : null })]),
  ];
}

/** Compares each recorded step with the first act that followed it. Pure, so a corrected rule can run again over the whole week. */
export function compareSteps(input: ComparisonInput): ComparedStep[] {
  const { nowMs, recorded, record, tickets } = input;
  const damaged = new Set(record.damaged.map(({ table }) => table));
  return [...Map.groupBy(input.steps, ({ ticket }) => refKey(ticket)).values()].flatMap((all): ComparedStep[] => {
    const steps = onceForEachCommit(all.toSorted((left, right) => left.firstSeenMs - right.firstSeenMs || left.entryId - right.entryId));
    const evidence = tickets.get(refKey(steps[0]!.ticket));
    if (evidence === undefined) return steps.map((step) => ({ step, result: "nothing-yet" as const }));
    const known = actsOf(evidence, steps, record);
    const named = steps.filter((step) => !isIdle(step));
    const settled = new Set<string>();
    const nameOf = ({ kind, what }: Act) => `${kind} ${what}`;
    // An act that settles a named step says nothing about the time without one, so those are judged last.
    const judged = new Map([...named, ...steps.filter(isIdle)].map((step) => [step, judge(step)]));
    return steps.map((step) => ({ step, ...judged.get(step)! }));

    function judge(step: RecordedStep): Judged {
      const rule = decidedBy(step.step);
      if (step.endedAfterGap !== false) return { result: "cannot-tell", why: step.endedAfterGap === null ? "end-not-kept" : "ended-after-gap" };
      if (rule === undefined) return { result: "cannot-tell", why: "unknown-step" };
      if (damaged.has("board_commits") && rule.acts.includes("send-findings-back")) return { result: "cannot-tell", why: "damaged" };
      if (isIdle(step) && step.endedMs === null) return { result: "nothing-yet" };
      const { firstSeenMs } = step;
      const acts = known.filter(({ kind, overMs }) => rule.acts.includes(kind) && overMs > firstSeenMs).map((act) => act.kind === "approach-check" ? provenCheck(act, step) : act);
      const undated = acts.find(({ atMs }) => atMs === null);
      if (undated !== undefined) return { result: "cannot-tell", why: "no-start", act: undated };
      const isNear = (atMs: number, { isHostClock }: Act) => !isHostClock && Math.abs(atMs - firstSeenMs) < CLOCK_TOLERANCE_MS;
      const close = acts.find((act) => isNear(act.atMs!, act));
      if (close !== undefined) return { result: "cannot-tell", why: "times-too-close", act: close };
      const early = acts.find((act) => act.atMs! <= firstSeenMs && isTheStep(act, step) && isStillEarly(act, step));
      if (early !== undefined) return settled.has(nameOf(early)) ? { result: "cannot-tell", why: "act-of-another-step", act: early } : { result: "another", why: "under-way", act: early };
      return settle(step, rule.reads, acts);
    }

    /** By the first act after the step was seen, once every source was read after that act. */
    function settle(step: RecordedStep, reads: readonly Source[], acts: readonly Act[]): Judged {
      const { firstSeenMs } = step;
      const untilMs = isIdle(step) ? step.endedMs! : Infinity;
      const next = acts.filter((act) => act.atMs! > firstSeenMs && (act.atMs! < untilMs || (isIdle(step) && act.doubt === "no-start"))
        && !(isIdle(step) && (settled.has(nameOf(act)) || isOwnLane(act, step)))).sort((left, right) => left.atMs! - right.atMs!);
      const [first, second] = next;
      const sinceMs = first === undefined ? isIdle(step) ? untilMs : firstSeenMs : Math.max(first.atMs!, first.doneMs);
      const times = step.projects.map((project) => recorded.filter((time) => refKey(time.project) === refKey(project)));
      const isRead = reads.every((source) => evidence!.reads[source] > sinceMs + CLOCK_TOLERANCE_MS) && times.every((own) => own.some(({ untilMs: lastMs }) => lastMs >= sinceMs));
      if (!isRead) return nowMs - sinceMs >= COMPARISON_CUTOFF_MS ? { result: "cannot-tell", why: "not-read", act: first } : { result: "nothing-yet" };
      if (first === undefined) return { result: isIdle(step) ? "same" : "nothing-yet" };
      const later = named.filter((other) => other.firstSeenMs > firstSeenMs && other.firstSeenMs < first.atMs!);
      if (later.length > 0 && !isIdle(step)) return { result: "cannot-tell", why: "act-of-another-step", act: first };
      settled.add(nameOf(first));
      const doubt = doubtOf(first, second, times);
      if (doubt !== null) return { result: "cannot-tell", why: doubt, act: first };
      if (!isTheStep(first, step)) return { result: "another", why: "another-act", act: first };
      return first.kind === "start-build" ? inOrder(step, first) : { result: "same" };
    }

    function doubtOf(first: Act, second: Act | undefined, times: readonly ComparisonInput["recorded"][]): Why | null {
      const isRecorded = times.every((own) => [first.atMs!, first.doneMs].every((atMs) => own.some(({ fromMs, untilMs }) => fromMs <= atMs && atMs <= untilMs)));
      if (!isRecorded) return "in-gap";
      return first.doubt ?? (second !== undefined && first.isHostClock !== second.isHostClock && second.atMs! - first.atMs! < CLOCK_TOLERANCE_MS ? "times-too-close" : null);
    }

    /** Only its end is stored, so it began after the step only when the one session that can have run it did. */
    function provenCheck(act: Act, { firstSeenMs, projects }: RecordedStep): Act {
      const { sessions } = evidence!;
      const began = sessions.map((session) => [session, firstMsOf(session)] as const).filter(([, fromMs]) => fromMs > firstSeenMs && fromMs <= act.doneMs + CLOCK_TOLERANCE_MS);
      const [only] = began;
      const isSeenLive = projects.every((project) => recorded.some((time) => refKey(time.project) === refKey(project) && time.fromMs < firstSeenMs && firstSeenMs <= time.untilMs));
      if (!isSeenLive || only === undefined || began.length > 1 || only[1] + CLOCK_TOLERANCE_MS >= act.doneMs || sessions.some((session) => isOnAt(session, firstSeenMs))) return act;
      return { ...act, atMs: only[1], isHostClock: true, doubt: null };
    }

    /** A lane that was there when the step was first seen had not ended, whatever an older one of that name did. */
    function isStillEarly(act: Act, step: RecordedStep): boolean {
      return act.kind !== "send-findings-back" && act.kind !== "copy-requirements"
        && !(act.kind === "clean-up" && evidence!.sessions.some((session) => isSameLane(session, act.lane!) && (session.endedMs ?? Infinity) > step.firstSeenMs));
    }

    function inOrder({ ticket, projects }: RecordedStep, { atMs, ...act }: Act): Judged {
      if (damaged.has("board_orders")) return { result: "cannot-tell", why: "damaged" };
      const places = projects.flatMap((project) => {
        const order = record.orders.findLast((stored) => refKey(stored.project) === refKey(project) && stored.atMs <= atMs!)?.order;
        const place = Array.isArray(order) ? order.findIndex(({ issue }) => issue !== null && refKey(issue as ExternalRef) === refKey(ticket)) : -1;
        return place === -1 ? [] : [place];
      });
      return places.length === 0 ? { result: "same", isOrderNotCompared: true } : places.includes(0) ? { result: "same" } : { result: "another", why: "out-of-order", act: { ...act, atMs } };
    }
  });
}

const isTheStep = ({ kind, target }: Act, step: RecordedStep): boolean => kind === step.step && Object.entries(target).every(([name, value]) => isDeepStrictEqual(step.target[name], value));
/** The lane at work is why there was nothing to do, so its own build is no act against that. */
const isOwnLane = ({ kind, lane }: Act, { target }: RecordedStep): boolean => kind === "start-build" && lane !== undefined && target.lane !== undefined && isSameLane(lane, target.lane as Lane);

/** The first entry of each step for a pull request and commit stands for all that came back. */
function onceForEachCommit(steps: readonly RecordedStep[]): RecordedStep[] {
  const seen = new Set<string>();
  return steps.filter(({ step, target: { pullRequest, commit } }) => {
    if (pullRequest === undefined || commit === undefined) return true;
    const name = JSON.stringify([step, pullRequest, commit]);
    return !seen.has(name) && seen.add(name);
  });
}

export type ComparisonSources = Readonly<{ sessions: Pick<SessionTicketStore, "forTickets" | "forSession" | "sessionsOf">; deliveries: Pick<SenderIdentityStore, "deliveriesTo"> }>;
type ComparisonDraft = Readonly<{ available: number; slice: (take: number) => BoardComparison }>;

/** The comparison over the days of the answer, for the steps that name one of `projects`, from what the host holds. */
export function readBoardComparison(store: TrackedWorkStore, sources: ComparisonSources, projects: readonly ExternalRef[], nowMs: number): ComparisonDraft {
  const sinceMs = nowMs - BOARD_WINDOW_DAYS * 24 * 60 * 60_000;
  const wanted = new Set(projects.map(refKey));
  const { steps, damaged, recorded } = store.boardSteps(sinceMs);
  const isWanted = (step: RecordedStep) => step.projects.some((project) => wanted.has(refKey(project)));
  const shared = readShared(store, sources, steps, nowMs);
  const tickets = new Map([...Map.groupBy(steps, ({ ticket }) => refKey(ticket))].filter(([, own]) => own.some(isWanted))
    .map(([key, own]) => [key, ticketEvidence(store, shared, own)]));
  const compared = compareSteps({ nowMs, steps, recorded, record: store.boardEvidence(), tickets }).filter(({ step }) => isWanted(step));
  // One whose projects cannot be read belongs to every answer, so none hides it.
  const lost = damaged.filter((entry) => entry.projects.length === 0 || entry.projects.some((project) => wanted.has(project)));
  const time = (atMs: number) => new Date(atMs).toISOString();
  const rows = [...compared.flatMap((entry): BoardComparison["rows"] => !("why" in entry) ? [] : [{
    ticket: entry.step.key, step: entry.step.step, since: time(entry.step.firstSeenMs), result: entry.result, why: entry.why, notJudged: [...entry.step.notJudged],
    act: entry.act === undefined ? null : { step: entry.act.kind, what: entry.act.what, at: entry.act.atMs === null ? null : time(entry.act.atMs) } }]),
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
  }) };
}

/** What every ticket shares, read once: per ticket it would be read hundreds of times. */
type Shared = Readonly<{ nowMs: number; sessions: ReadonlyMap<string, readonly KnownSession[]> | undefined; sentMs: ReadonlyMap<string, readonly number[]> | undefined; reviews: Observation<"reviews">; tokens: Observation<"review-tokens"> }>;
type KnownSession = Session & Readonly<{ sessionId: string | null }>;

function readShared(store: TrackedWorkStore, { sessions: table, deliveries }: ComparisonSources, steps: readonly RecordedStep[], nowMs: number): Shared {
  const keysOf = Map.groupBy(steps, ({ ticket }) => refKey(ticket));
  const sessions = sessionsByTicket(table, new Map([...keysOf].flatMap(([ticket, own]) => own.map(({ key }) => [key.toUpperCase(), ticket] as const))));
  const ids = [...sessions?.values() ?? []].flat().flatMap(({ sessionId }) => sessionId ?? []);
  const sent = deliveries.deliveriesTo(ids, Math.min(nowMs, ...steps.map(({ firstSeenMs }) => firstSeenMs)));
  return { nowMs, sessions, sentMs: sent && new Map([...Map.groupBy(sent, ({ sessionId }) => sessionId)].map(([sessionId, own]) => [sessionId, own.map(({ atMs }) => atMs)])),
    reviews: store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }), tokens: store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }) };
}

function ticketEvidence(store: TrackedWorkStore, shared: Shared, steps: readonly RecordedStep[]): TicketEvidence {
  const { nowMs, reviews, sentMs } = shared;
  const { ticket } = steps[0]!;
  const keys = new Set(steps.map(({ key }) => key.toUpperCase()));
  const sessions = shared.sessions?.get(refKey(ticket)) ?? [];
  const { pulls, readMs: pullsReadMs } = pullsOf(store, ticket);
  const { rounds, readMs: roundsReadMs } = roundsOf(shared, pulls);
  const asked = "latest" in reviews ? reviews.confirmed?.snapshot?.tickets?.find((entry) => keys.has(entry.ticket.toUpperCase())) : undefined;
  return {
    sessions, pulls, rounds, deliveriesMs: sessions.flatMap(({ sessionId }) => sentMs?.get(sessionId ?? "") ?? []).sort((left, right) => left - right),
    check: asked?.check ? { run: asked.check.runId, endedMs: Date.parse(asked.check.at) } : null,
    reads: { sessions: shared.sessions === undefined ? NEVER : nowMs, deliveries: sentMs === undefined || shared.sessions === undefined ? NEVER : nowMs, "pull-requests": pullsReadMs, rounds: roundsReadMs,
      checks: asked === undefined || !("latest" in reviews) ? NEVER : Date.parse(reviews.confirmed!.startedAt) },
  };
}

/** Undefined when the table could not be read. A move, a new tag or a short loss of the tag begins a new row for the same session. */
function sessionsByTicket(store: ComparisonSources["sessions"], ticketOf: ReadonlyMap<string, string>): Map<string, KnownSession[]> | undefined {
  const [rows, states] = [store.forTickets([...ticketOf.keys()]), store.sessionsOf([...ticketOf.keys()])];
  if (rows.kind !== "read" || states.kind !== "read") return undefined;
  const found = new Map<string, KnownSession[]>();
  const own = Map.groupBy(rows.rows.map((row, index) => ({ ...row, isOpen: states.sessions[index]!.open, ticket: ticketOf.get(states.sessions[index]!.key)! })), ({ ticket, nodeId, sessionId, name }) => JSON.stringify([ticket, sessionId ?? [nodeId, name]]));
  for (const parts of own.values()) {
    const last = parts.at(-1)!;
    const whole = last.sessionId === null ? undefined : store.forSession(last.sessionId);
    if (whole?.kind === "unavailable") return undefined;
    // It may have left the ticket and still be there.
    const isElsewhere = whole !== undefined && whole.rows.some(({ lastSeenMs }) => lastSeenMs > last.lastSeenMs);
    found.set(last.ticket, [...found.get(last.ticket) ?? [], { node: last.nodeId, name: last.name, sessionId: last.sessionId, spans: parts.map(({ firstSeenMs, lastSeenMs }) => [firstSeenMs, lastSeenMs] as const),
      endedMs: isElsewhere || parts.some(({ isOpen }) => isOpen) ? null : last.lastSeenMs }]);
  }
  return found;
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
    const isMerged = merge?.snapshot.state === "merged" || status?.snapshot.state === "merged";
    const state = merge?.snapshot.state ?? status?.snapshot.state ?? null;
    if (!isMerged && !isClosedUnmerged(state)) readMs = Math.min(readMs, Math.max(NEVER, ...[merge, status].map((read) => msOf(read?.startedAt) ?? NEVER)));
    // A status read's head can be older than the merged one, so only a merge read's counts.
    return state === null ? [] : [{ id: prRef.externalId, openedMs: msOf(merge?.snapshot.openedAt ?? status?.snapshot.openedAt), isClosed: !isMerged && isClosedUnmerged(state),
      merged: isMerged ? { atMs: msOf(merge?.sourceChangedAt ?? status?.snapshot.mergedAt), head: merge?.snapshot.headOid ?? null } : null }];
  });
  return { pulls, readMs };
}

/** All rounds of a merged pull request, and the last one of an open one. That answer does not say whether its time is a start. */
function roundsOf({ tokens, reviews }: Shared, pulls: readonly Pull[]): Readonly<{ rounds: TicketEvidence["rounds"]; readMs: number }> {
  const all = "latest" in tokens && tokens.confirmed?.snapshot?.failure === undefined ? tokens.confirmed : null;
  const last = "latest" in reviews ? reviews.confirmed : null;
  let readMs = Infinity;
  const rounds = pulls.flatMap(({ id }): TicketEvidence["rounds"][number][] => {
    const recorded = all?.snapshot?.pullRequests.find((entry) => pullKey(entry) === id.toLowerCase())?.recorded;
    const lastOne = last?.snapshot?.pullRequests.find((entry) => pullKey(entry) === id.toLowerCase());
    readMs = Math.min(readMs, recorded !== undefined ? Date.parse(all!.startedAt) : lastOne !== undefined ? Date.parse(last!.startedAt) : NEVER);
    if (recorded !== undefined) return recorded.map(({ commit, recordedAt, startedAt }) => ({ pullRequest: id, commit, startedMs: msOf(startedAt), doneMs: Date.parse(recordedAt) }));
    return lastOne?.round ? [{ pullRequest: id, commit: lastOne.round.commit, startedMs: null, doneMs: Date.parse(lastOne.round.at) }] : [];
  });
  return { rounds, readMs };
}
