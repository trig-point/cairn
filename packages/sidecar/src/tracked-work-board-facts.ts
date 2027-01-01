import { waitingOnRun } from "@cairn/contract";
import { isFinalMergeSnapshot, pullRequestReview, REVIEWS_SUBJECT, ticketApproach, type ExternalRef, type Observation, type StoredSnapshot, type TrackedItem, type WorkflowCategory } from "@cairn/contract/tracked-work";
import type { PullRequestAgents } from "./pull-request-agents.ts";
import type { TicketAsk } from "./operator-asks.ts";
import { SESSION_TICKET_LIMITS, type SessionTicketStore } from "./session-ticket-store.ts";
import { ReservationRefused, type LaneReservations } from "./spawn/reservations.ts";
import type { BoardInput, PlanTask, Read } from "./tracked-work-board-step.ts";
import { isPlanMissing, keelObservation, planReads } from "./tracked-work-keel-notes.ts";
import { PR_STATUS_MAX_AGE_MS, REVIEWS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { outsideCategories, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import type { FleetReading } from "./tracked-work-owners.ts";
import { namesOfReviews, type RepositoryNames } from "./repository-names.ts";
import { deliveryReader, LINK_SWEEP_MS, PULL_REQUEST_REF, railOrder } from "./tracked-work-page.ts";
import { confirmedPrStatus, ticketPrReads } from "./tracked-work-pr-status.ts";
import { descriptionWaitOf, openBlockers, outsideBlockerSnapshots } from "./tracked-work-readiness.ts";
import { NOT_STARTED, countedFor, newestReads, planDoubt, planNaming, ticketNaming, type HasTeam, type PlanDoubt } from "./tracked-work-plan-reading.ts";
import { boardOf, laneDoubt, lanesOn, laneNames, machinesOff, pullRequestsOf, readinessOf } from "./tracked-work-ready-waits.ts";
import { confirmedPostMerge, isCurrentRead, isOpen, keelLinkUnreadable, newestConfirmed, refKey, resolvePostMerge, waitsAfterMerge, type ItemEvidence } from "./tracked-work-state.ts";
import { blockerStateReader } from "./tracked-work-status.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";
import { requirementsOfTickets, ticketsWithRequirements } from "./tracked-work-ticket-requirements.ts";

/** Leaves room for two late reads of the review store. */
const REVIEWS_MAX_AGE_MS = 3 * REVIEWS_INTERVAL_MS;

export type BoardSources = Readonly<{
  store: TrackedWorkStore;
  hasTeam: HasTeam;
  /** A caller that loads several projects passes one reader, so each connection is read once. */
  outsideTickets?: (connectionId: string) => OutsideEntries;
  /** Asked once for each tracked project, so a caller that loads several projects can keep the answers. */
  evidenceOf: (item: TrackedItem) => ItemEvidence;
  /** Undefined when the lanes could not be read, as `questions` is when the open questions could not. */
  fleet: FleetReading | undefined;
  questions: readonly Pick<TicketAsk, "id" | "ticket">[] | undefined;
  sessions: Pick<SessionTicketStore, "sessionsOf">;
  /** Undefined when who works on the pull requests cannot be read. */
  workersOf?: ReturnType<PullRequestAgents["reader"]> | undefined;
  /** Undefined on a host that keeps no record of starts. */
  starts: Pick<LaneReservations, "openStartsForTicket" | "openStartsWithoutTicket"> | undefined;
  staleAfterMs: (connectionId: string, itemId?: string) => number | null | undefined;
  now: number;
  startedAt: number;
}>;

type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Entry = Readonly<{ item: TrackedItem; evidence: ItemEvidence }>;
type Found = Readonly<{ member: Member; entry: Entry }>;
/** `keys` are every name the ticket is known by, in upper case. */
type Ticket = Readonly<{ issueRef: ExternalRef; ref: string; key: string; planKey: string; keys: readonly string[]; found: Found | undefined }>;
/** `named` holds the keys of the plan's last accepted read, also when that read no longer counts; null when there may be a plan and none was ever read. */
type PlanRead = Readonly<{ doubt: string | null; none: boolean; readAt: string | null; issues: readonly (string | null)[]; names: ((issueRef: ExternalRef) => boolean) | null; tasks: ReadonlyMap<string, PlanTask>; tickets: readonly Readonly<{ issueRef: ExternalRef; planKey: string }>[] }>;
/** `mergedMs` is the latest known merge among an open ticket's pull requests. */
type Work = Pick<BoardInput, "pullRequests" | "delivery"> & Readonly<{ mergedMs: number; knownOpen: boolean }>;

/**
 * `incomplete` is the reason why a ticket may be missing, so no inputs are never taken for a project without tickets.
 * The last two name the finished tickets outside the plan that may still have an open pull request: `finishedNotRead` those
 * that a later read will answer (completed ones, also while their project's tickets are not read), and
 * `finishedNoLongerRead` those whose pull requests nobody reads again (cancelled ones). `finished` gives, by issue, what is
 * known of each finished ticket that is in no input.
 */
export type BoardFacts = Readonly<{ inputs: readonly BoardInput[]; knownOpen: ReadonlySet<string>; incomplete: string | null; finishedNotRead: readonly string[]; finishedNoLongerRead: readonly string[]; finished: ReadonlyMap<string, "nothing-left" | "not-read" | "no-longer-read"> }>;

/**
 * What `boardStep` needs for each ticket of one project's plan, each open member, and each finished one with something
 * left. After a failed newest read the last good answer does not count, except a ticket's requirements while the ticket
 * is unchanged. Nor does a read of its links, pull requests or their reviews from before the last work on it, unless that
 * read found the merge of a finished one. It writes and sends nothing.
 */
export function loadBoardFacts(item: TrackedItem, sources: BoardSources): BoardFacts {
  const { store, fleet, questions, now, startedAt } = sources;
  const { connectionId } = item.projectRef;
  const entries = store.listItems().map((tracked): Entry => ({ item: tracked, evidence: sources.evidenceOf(tracked) }));
  const own = entries.find((entry) => entry.item.itemId === item.itemId)!;
  const others = entries.filter((entry) => entry !== own);
  const current = new Set(entries.filter(({ item: tracked, evidence }) => {
    const limit = sources.staleAfterMs(tracked.projectRef.connectionId, tracked.itemId);
    return limit !== undefined && isCurrentRead(evidence.membership[0], now, limit);
  }).map((entry) => entry.item.itemId));
  const board = boardOf(entries);
  const outsideOf = sources.outsideTickets ?? ((id: string) => store.outsideTickets(id));
  const outside = outsideOf(connectionId);
  const categories = outsideCategories(outside, now, sources.staleAfterMs(connectionId) ?? null);
  const ticketsNamed = ticketNaming(entries, connectionId, outside, { now, staleAfterMs: sources.staleAfterMs(connectionId) ?? null, hasTeam: sources.hasTeam });
  const naming = planNaming(item, entries, ticketsNamed);
  const plan = planOf(own);
  const otherPlans = others.filter((entry) => entry.item.abandonment === null && entry.item.projectRef.connectionId === connectionId).map(planOf);
  const projectMembers = new Map(entries.map((entry) => [entry, new Map(membersOf(entry.evidence).map((member) => [refKey(member.issueRef), member]))]));
  const newest = newestReads(railOrder(entries), item.itemId);
  const members = new Map([...newest].map(([key, read]): [string, Found] => [key, { member: read.member, entry: entries.find((entry) => entry.item.itemId === read.itemId)! }]));
  const names = laneNames(ticketsNamed);
  const waits = new Map(store.readyWaits(item.itemId).map((row) => [refKey(row.issueRef), row]));
  const reviews = store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
  const blockerState = blockerStateReader(countedFor(entries, item.itemId), outsideOf);
  const statuses = new Map<string, Observation<"pr-status">>();
  const deliveries = new Map<Entry, ReturnType<typeof deliveryOf>>();
  const workflows = new Map(entries.map((entry) => [entry, resolvePostMerge(entry.item, entry.evidence)]));
  let renamed: RepositoryNames | undefined;
  const off = machinesOff(fleet);

  const planned = new Map(plan.tickets.map(({ issueRef, planKey }) => [refKey(issueRef), ticketNamed(issueRef, planKey)]));
  const unplanned = membersOf(own.evidence).filter(({ issueRef }) => !planned.has(refKey(issueRef)) && members.get(refKey(issueRef))?.entry === own).map(({ issueRef, identifier }) => ticketNamed(issueRef, identifier));
  const requirements = requirementsOf([...planned.values(), ...unplanned]);
  const sessions = sources.sessions.sessionsOf([...planned.values(), ...unplanned].flatMap(({ keys }) => keys));
  const sessionsByKey = sessions.kind === "read" ? Map.groupBy(sessions.sessions, ({ key }) => key) : undefined;
  const sessionsOf = ({ keys }: Ticket) => sessionsByKey && keys.flatMap((key) => sessionsByKey.get(key) ?? []);
  const work = new Map([...planned.values(), ...unplanned].map((ticket) => [ticket.ref, workOf(ticket)]));
  const waiting = ({ found }: Ticket) => found !== undefined && waitsAfterMerge(found.member, workflows.get(found.entry)!.waiting);
  const isFinished = ({ found }: Ticket) => !isOpen(found!.member.category);
  const ticketless = unlessRefused(() => sources.starts?.openStartsWithoutTicket());
  const isLeft = (ticket: Ticket) => {
    if (waiting(ticket)) return true;
    const { delivery } = work.get(ticket.ref)!;
    return ("value" in delivery && delivery.value.open.length > 0) || lanesOn(ticket.issueRef, { fleet, ...names }).length > 0
      || (sessionsOf(ticket) ?? []).some(({ open }) => open) || ["held", "sending"].includes(startsOf(ticket));
  };
  const tickets = [...planned.values(), ...unplanned.filter((ticket) => !isFinished(ticket) || isLeft(ticket))];
  const finished = unplanned.filter((ticket) => isFinished(ticket) && !isLeft(ticket));
  const isInDoubt = (ticket: Ticket) => "doubt" in work.get(ticket.ref)!.delivery;
  const finishedInDoubt = finished.filter(isInDoubt);
  const willBeRead = ({ found }: Ticket) => found!.member.category === "completed";
  const knownRefs = new Set(tickets.map(({ ref }) => ref));
  return {
    inputs: tickets.map(inputOf),
    knownOpen: new Set([...work].flatMap(([ref, value]) => value.knownOpen ? [ref] : [])),
    incomplete: !current.has(item.itemId) ? "tickets-not-read" : plan.doubt ?? (sessionsByKey === undefined ? "sessions-not-read"
      : plan.issues.some((ref) => ref === null || !knownRefs.has(ref)) ? "plan-ticket-not-read" : null),
    finishedNotRead: finishedInDoubt.filter(willBeRead).map(({ key }) => key),
    finishedNoLongerRead: finishedInDoubt.filter((ticket) => !willBeRead(ticket)).map(({ key }) => key),
    finished: new Map(finished.map((ticket) => [ticket.ref, stateOf(ticket)])),
  };

  /** Nothing is left only when the ticket, its pull requests, its lanes and its lane starts were all read. */
  function stateOf(ticket: Ticket): "nothing-left" | "not-read" | "no-longer-read" {
    if (isInDoubt(ticket)) return willBeRead(ticket) ? "not-read" : "no-longer-read";
    return current.has(item.itemId) && lanesOf(ticket).doubt === null && startsOf(ticket) === "none" ? "nothing-left" : "not-read";
  }

  function lanesOf(ticket: Ticket) {
    const { issueRef, ref } = ticket;
    const seen = lanesOn(issueRef, { fleet, ...names });
    const past = sessionsOf(ticket);
    const open = new Set((past ?? []).flatMap((session) => session.open ? [session.nodeId] : []));
    // A session still open on a connected machine that shows no lane of this ticket may be a lane whose ticket got lost.
    const unseen = past === undefined || [...open].some((node) => !off.has(node) && !seen.some(({ nodeId }) => nodeId === node));
    return { seen, open, doubt: laneDoubt(issueRef, waits.get(ref), { fleet, ...names, now, startedAt }) ?? (unseen ? "lane-ticket-not-read" as const : null) };
  }

  function ticketNamed(issueRef: ExternalRef, planKey: string): Ticket {
    const ref = refKey(issueRef);
    const found = members.get(ref);
    const keys = ticketsNamed.namesOf(issueRef, [planKey]);
    const key = found?.member.identifier ?? keys.flatMap((name) => outside.get(name)?.answer?.ticket?.key ?? [])[0] ?? planKey;
    return { issueRef, ref, key, planKey, keys, found };
  }

  function inputOf(ticket: Ticket): BoardInput {
    const { issueRef, ref, key } = ticket;
    const { seen, open, doubt } = lanesOf(ticket);
    const { pullRequests, delivery, mergedMs } = work.get(ref)!;
    const machines = (wanted: boolean) => [...off].filter(([node]) => open.has(node) === wanted).map(([, machine]) => machine).sort();
    return {
      now, issue: ref, key, ticket: ticketOf(ticket, mergedMs, "value" in delivery && delivery.value.merged !== null), plan: plansOf(ticket), unconfirmed: startsOf(ticket),
      lanes: { seen: seen.map(({ nodeId: node, message: { name, state, activeRun } }) => ({ node, name, state, onRun: waitingOnRun(state === "waiting", activeRun) !== undefined })),
        doubt, lastSeenOn: machines(true), silent: machines(false) },
      questions: questions === undefined ? { doubt: "not-read" } : { value: questions.filter((question) => ticketsNamed.isNameOf(issueRef, question.ticket)).map(({ id }) => id), readAt: null },
      // A finished ticket's open pull requests come only with its delivery.
      agents: ("value" in delivery ? delivery.value.open : pullRequests.open.map(({ id }) => id)).flatMap(agentsOf),
      pullRequests, delivery, approach: approachOf(key), requirements: requirements.get(issueRef.externalId) ?? "not-recorded",
    };
  }

  function agentsOf(id: string): BoardInput["agents"][number][] {
    const match = PULL_REQUEST_REF.exec(id);
    if (match === null || sources.workersOf === undefined) return [];
    return [{ pullRequest: id, ...sources.workersOf({ repository: `${match[1]!}/${match[2]!}`, number: Number(match[3]) }) }];
  }

  function approachOf(key: string): BoardInput["approach"] {
    return fromReviews(reviews, now, ticketApproach(reviews, key, now), (answer) => answer.state === "check" ? answer.check : null);
  }

  /** By Linear's issue id, only for a ticket with a current answer about its last check. */
  function requirementsOf(asked: readonly Ticket[]): ReadonlyMap<string, BoardInput["requirements"]> {
    const found = asked.flatMap((ticket) => ticket.found?.member ?? []);
    const checks = new Map(found.map(({ identifier }) => { const approach = approachOf(identifier); return [identifier, "value" in approach ? approach.value : null]; }));
    const wanted = ticketsWithRequirements(found, checks).map(({ issueId, updatedAt, check }) => ({ issueId, updatedAt, checkRun: check.runId }));
    const stored = store.ticketRequirements(connectionId);
    const holders = new Map(asked.flatMap(({ found }) => found === undefined ? [] : [[found.member.issueRef.externalId, found.entry.item] as const]));
    return new Map(wanted.flatMap((entry) => {
      const { issueId, checkRun: run } = entry, holder = holders.get(issueId)!;
      const limit = sources.staleAfterMs(holder.projectRef.connectionId, holder.itemId) ?? null;
      const outcome = requirementsOfTickets(stored, [entry], now, limit).get(issueId)?.outcome;
      return outcome === undefined || outcome === "not-read" ? [] : [[issueId, { run, inTicket: outcome === "in-ticket" }] as const];
    }));
  }

  function planOf({ item: tracked, evidence }: Entry): PlanRead {
    const staleAfterMs = sources.staleAfterMs(tracked.projectRef.connectionId, tracked.itemId) ?? null;
    const keel = keelObservation(tracked, evidence);
    const read = readinessOf(tracked, evidence, [], board, outside, { now, staleAfterMs, outsideStaleAfterMs: sources.staleAfterMs(tracked.projectRef.connectionId) ?? null, hasTeam: sources.hasTeam, holderIsCurrent: (holder) => current.has(holder.itemId) });
    const [project] = evidence.project;
    const lastProject = newestConfirmed(evidence.project);
    const names = naming.plans.find(({ itemId }) => itemId === tracked.itemId)!;
    const accepted = keel === undefined ? names.snapshot === null ? null : newestConfirmed(evidence.keel ?? []) : "latest" in keel ? keel.confirmed : null;
    // The project's link names the plan, unless the item stores its own.
    const linkFailed = tracked.keelSource === null && project?.latest.outcome === "failed";
    const reads = keel === undefined ? undefined : planReads({ keel, membership: evidence.membership[0] ?? { outcome: "unread" }, now, staleAfterMs });
    // A confirmed missing file names no ticket, so it puts none in doubt.
    const isMissing = isPlanMissing(keel);
    const isWithoutPlan = project?.latest.outcome === "read" && (staleAfterMs === null || now - Date.parse(project.latest.readAt) <= staleAfterMs)
      && !keelLinkUnreadable(tracked, lastProject);
    return {
      doubt: linkFailed ? "project-failed" : reads === undefined ? isWithoutPlan ? null : "keel-link-not-read" : reads.kind === "current" || isMissing ? null : `${reads.notes[0]!.read}-${reads.notes[0]!.reason}`,
      none: keel === undefined || isMissing, readAt: accepted?.readAt ?? null,
      issues: (names.snapshot?.tasks ?? []).flatMap(({ ticket }) => {
        const named = ticket === null ? undefined : ticketsNamed.named(ticket);
        return named === undefined || named.kind === "no-ticket" ? [] : [named.kind === "issue" ? refKey(named.issueRef) : null];
      }),
      names: names.unread !== null ? null : names.names,
      tasks: new Map(read.readiness.flatMap(({ issueRef, inPlan }) => inPlan === undefined ? [] : [[refKey(issueRef), {
        task: inPlan.task.task, ticketClass: inPlan.task.complexity, noPr: inPlan.task.noPr !== null, hold: inPlan.hold }] as const])),
      tickets: read.readiness.filter(({ unplanned }) => unplanned !== true),
    };
  }

  /** A merge often moves its ticket, so an open ticket last read before it is unknown. */
  function ticketOf({ keys, found }: Ticket, mergedMs: number, completedMerge: boolean): BoardInput["ticket"] {
    const beforeMerge = (category: WorkflowCategory, readAt: string) => isOpen(category) && Date.parse(readAt) <= mergedMs;
    if (found === undefined) {
      // Whichever of the issue's names Linear was asked by.
      const asked = keys.find((name) => outside.has(name)) ?? keys[0]!;
      if ((outside.get(asked)?.failure ?? null) !== null) return { doubt: "failed" };
      const category = categories.get(asked);
      const answer = outside.get(asked)?.answer;
      const outsideTicket = answer?.ticket ?? null;
      if (category === undefined || answer == null || outsideTicket === null) return { doubt: "not-read" };
      if (beforeMerge(category, answer.readAt)) return { doubt: "older-than-merge" };
      const readMs = Date.parse(answer.readAt);
      const blockedBy = outsideTicket.blockedBy === undefined ? undefined
        : openBlockers(outsideBlockerSnapshots(connectionId, outsideTicket.blockedBy), null, blockerState, readMs);
      return { value: { category, classLabels: null, blockedBy, descriptionWait: descriptionWaitOf(outsideTicket.descriptionWait) }, readAt: answer.readAt };
    }
    if (!current.has(found.entry.item.itemId)) return { doubt: "not-current" };
    const { category, classLabels = null, blockedBy, descriptionWait } = found.member;
    const { startedAt: beganAt, readAt } = newestConfirmed(found.entry.evidence.membership)!;
    // A project's tickets are read page by page, so this one may have been read when that began.
    if (beforeMerge(category, beganAt)) return { doubt: "older-than-merge" };
    const readMs = Date.parse(readAt);
    const open = openBlockers(blockedBy, projectMembers.get(found.entry)!, blockerState, readMs);
    const postMerge = confirmedPostMerge(found.member, workflows.get(found.entry)!, completedMerge || Number.isFinite(mergedMs));
    return { value: { category, classLabels, blockedBy: open, descriptionWait: descriptionWaitOf(descriptionWait), ...(postMerge ? { postMerge: true } : {}) }, readAt };
  }

  function plansOf({ ref, issueRef, keys, found }: Ticket): BoardInput["plan"] {
    const holding = [plan, ...otherPlans].filter(({ doubt, tasks }) => doubt === null && tasks.has(ref));
    const category = found?.member.category ?? keys.flatMap((name) => categories.get(name) ?? [])[0];
    const isNotBegun = category === undefined || NOT_STARTED.has(category) || category === "triage";
    const of = ({ doubt, names }: PlanRead): PlanDoubt => doubt === null ? { kind: "clear" } : { kind: "unread", reason: doubt,
      names: names === null ? "unknown" : names(issueRef) ? "named" : "not-named" };
    const doubt = planDoubt(of(plan), otherPlans.map(of), holding.length > 0, isNotBegun, naming.isDoubled(issueRef), naming.mayBeNamed);
    if (doubt !== null) return { doubt };
    const [readAt = plan.readAt] = holding.map((read) => read.readAt).sort();
    return { value: holding.length === 0 && plan.none ? null : holding.map(({ tasks }) => tasks.get(ref)!), readAt };
  }

  function startsOf(ticket: Ticket): BoardInput["unconfirmed"] {
    const past = sessionsOf(ticket);
    return unconfirmedOf(ticket.keys, past && new Set([...past, ...lanesOn(ticket.issueRef, { fleet, ...names })].map(({ nodeId }) => nodeId)));
  }

  /** `nodes` are the machines where this ticket had a lane, undefined when nobody can tell. */
  function unconfirmedOf(keys: readonly string[], nodes: ReadonlySet<string> | undefined): BoardInput["unconfirmed"] {
    const open = unlessRefused(() => sources.starts && keys.map((key) => sources.starts!.openStartsForTicket(key)));
    const states = open?.flatMap(({ starts }) => starts.map(({ state }) => state)) ?? [];
    if (states.length > 0) return states.includes("unconfirmed") ? "held" : "sending";
    if (open === undefined || ticketless === undefined || open.some(({ ticketNotRecorded }) => ticketNotRecorded > 0)) return "not-recorded";
    const mayBeIts = ticketless.some((node) => nodes === undefined || (node === null ? nodes.size > 0 : nodes.has(node)));
    return mayBeIts ? "not-recorded" : "none";
  }

  /**
   * When a lane last worked on the ticket: when a listed one last changed its state, or the latest end of a session that is
   * gone. NaN when a listed lane's time is missing, and no read is after that.
   */
  function workedMsOf(ticket: Ticket): number {
    const seen = lanesOn(ticket.issueRef, { fleet, ...names });
    const gone = (sessionsOf(ticket) ?? []).filter(({ nodeId, open }) => !open || !seen.some((lane) => lane.nodeId === nodeId));
    return Math.max(-Infinity, ...seen.map(({ message }) => Date.parse(message.changedAt ?? "")), ...gone.map(({ lastSeenMs }) => lastSeenMs + SESSION_TICKET_LIMITS.lastSeenLagMs));
  }

  function workOf(ticket: Ticket): Work {
    const { issueRef, found } = ticket;
    const workedMs = workedMsOf(ticket);
    const isOlder = (readAt: string) => !(Date.parse(readAt) > workedMs);
    if (found?.member.category === "completed") {
      const read = deliveries.get(found.entry) ?? deliveryOf(found.entry);
      deliveries.set(found.entry, read);
      const delivery = read(found.member);
      // A lane nearly always works a little after its merge, and a merge is final, so only a read without one needs a later read.
      const isDoubtful = "value" in delivery && delivery.value.merged === null && delivery.readAt !== null && isOlder(delivery.readAt);
      return { pullRequests: { open: [], closed: null, doubt: null, readAt: null }, mergedMs: -Infinity, knownOpen: false,
        delivery: isDoubtful ? { doubt: "older-than-work" } : delivery };
    }
    const reads = ticketPrReads(store, issueRef, statusOf);
    const readAt = reads.confirmed?.readAt ?? null;
    const rows = reads.confirmed?.pullRequests ?? [];
    const all = rows.map(({ prRef, row }) => ({ id: prRef.externalId, status: confirmedPrStatus(row) })).sort(byId);
    const current = reads.confirmed === null || isOlder(reads.confirmed.readAt) ? null : { ...reads.confirmed, pullRequests: rows.filter(({ row }) => {
      const status = confirmedPrStatus(row);
      return status?.snapshot.state === "open" && !isOlder(status.readAt);
    }) };
    const knownOpen = current !== null && pullRequestsOf({ ...reads, confirmed: current }, now).cover !== null;
    // Without a merge time, the read that saw the merge is the latest it can have been.
    const mergedMs = Math.max(-Infinity, ...all.flatMap(({ status }) => status?.snapshot.state === "merged" ? [Date.parse(status.snapshot.mergedAt ?? status.readAt)] : []));
    // A merge is final, so only the other pull requests need a read after the work.
    const older = readAt !== null && isOlder(readAt) ? "links-older-than-work"
      : all.some(({ status }) => status !== null && status.snapshot.state !== "merged" && isOlder(status.readAt)) ? "pull-request-older-than-work" : null;
    // A known open pull request ends a wait, but a failed read or a doubt about a second one still counts here.
    const doubt = reads.latest === "failed" || rows.some(({ row }) => "latest" in row && row.latest.outcome === "failed") ? "pull-requests-failed" : reads.latest === "refused" ? "pull-requests-refused"
      : rows.map((pullRequest) => pullRequestsOf({ latest: "read", confirmed: { ...reads.confirmed!, pullRequests: [pullRequest] } }, now).doubt).find((found) => found !== null) ?? pullRequestsOf(reads, now).doubt ?? older;
    const open = all.flatMap(({ id, status }) => status?.snapshot.state === "open" ? [openPullRequest(id, status, isOlder)] : []);
    const closed = all.every(({ status }) => status?.snapshot.state === "closed") ? all[0]?.id ?? null : null;
    // `delivery` counts for a finished ticket only, and one that comes here is cancelled or in no tracked project, so nobody reads its links again.
    return { pullRequests: { open, closed, doubt, readAt }, mergedMs, knownOpen, delivery: doubt === null ? { value: { open: open.map(({ id }) => id), merged: null }, readAt } : { doubt: "no-longer-read" } };
  }

  function openPullRequest(id: string, { snapshot: { headOid: head, baseBranch, draft, checks }, readAt }: NonNullable<ReturnType<typeof confirmedPrStatus>>, isOlder: (readAt: string) => boolean): BoardInput["pullRequests"]["open"][number] {
    const match = PULL_REQUEST_REF.exec(id);
    const read = match === null ? { doubt: "not-read" } as const
      : fromReviews(reviews, now, pullRequestReview(reviews, { repository: (renamed ??= namesOfReviews(reviews)).first(`${match[1]!}/${match[2]!}`), number: Number(match[3]) }, head, now, baseBranch),
        (answer) => answer.state === "round" ? answer.round : answer.state === "not-needed" ? answer.state : null);
    const review = "value" in read && read.readAt !== null && isOlder(read.readAt) ? { doubt: "older-than-work" } as const : read;
    return { id, head, draft, checks: now - Date.parse(readAt) > PR_STATUS_MAX_AGE_MS || isOlder(readAt) ? "unknown" : checks, readAt, review };
  }

  /** Tickets can share a pull request, and its row is read once. */
  function statusOf(prRef: ExternalRef): Observation<"pr-status"> {
    const row = statuses.get(refKey(prRef)) ?? store.readObservation(prRef, { role: "pr-status" });
    statuses.set(refKey(prRef), row);
    return row;
  }

  /** What became of a completed member's pull requests. A merge is final; the links and an open pull request are read again every sweep. */
  function deliveryOf({ item: tracked, evidence }: Entry): (member: Member) => BoardInput["delivery"] {
    const staleAfterMs = sources.staleAfterMs(tracked.projectRef.connectionId, tracked.itemId) ?? null;
    const read = deliveryReader(evidence, renamed ??= namesOfReviews(reviews));
    const links = new Map(evidence.links.map(({ subject, rows }) => [refKey(subject), rows]));
    const merges = new Map(evidence.merges.map(({ subject, rows }) => [refKey(subject), rows]));
    return (member) => {
      const { stage, pullRequests } = read(member);
      if (stage === "pending" || stage === "unknown") return { doubt: stage };
      const ref = refKey(member.issueRef);
      const open = pullRequests.flatMap(({ prRef }) => merges.get(refKey(prRef)) ?? []).filter(({ scope, confirmed }) =>
        refKey(scope.memberRef) === ref && confirmed?.outcome === "read" && !isFinalMergeSnapshot(confirmed.snapshot));
      const rows = [...links.get(ref) ?? [], ...open];
      if (rows.some(({ latest }) => latest.outcome === "failed")) return { doubt: "failed" };
      const [readAt = null] = rows.map(({ latest }) => latest.readAt).sort();
      if (staleAfterMs !== null && readAt !== null && now - Date.parse(readAt) > LINK_SWEEP_MS + staleAfterMs) return { doubt: "too-old" };
      const inState = (state: string) => pullRequests.filter(({ merge }) => merge?.state === state).map(({ prRef }) => prRef.externalId).sort();
      return { value: { open: inState("open"), merged: stage === "merged" ? inState("merged")[0]! : null }, readAt };
    };
  }
}

const membersOf = (evidence: ItemEvidence): Member[] => (newestConfirmed(evidence.membership)?.snapshot?.members ?? []).filter((member) => member.presence === "present");

/** A fixed order, so the same two pull requests always give the same cause. */
const byId = (left: Readonly<{ id: string }>, right: Readonly<{ id: string }>): number => left.id < right.id ? -1 : 1;

/** Undefined when the record of starts refuses to be read. */
function unlessRefused<Value>(read: () => Value): Value | undefined {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof ReservationRefused)) throw error;
    return undefined;
  }
}

/** An answer of the review store that a later failed read or its age puts in doubt is no answer. */
function fromReviews<Answer extends Readonly<{ state: string }>, Value>(reviews: Observation<"reviews">, now: number, answer: Answer, valueOf: (answer: Answer) => Value): Read<Value, "not-read" | "failed" | "too-old"> {
  if (answer.state === "not-read" || !("latest" in reviews)) return { doubt: "not-read" };
  if (answer.state === "failed") return { doubt: "failed" };
  const { readAt } = reviews.latest;
  return now - Date.parse(readAt) > REVIEWS_MAX_AGE_MS ? { doubt: "too-old" } : { value: valueOf(answer), readAt };
}
