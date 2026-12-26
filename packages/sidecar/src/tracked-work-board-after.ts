import { REVIEW_TOKENS_SUBJECT, REVIEWS_SUBJECT, type ExternalRef } from "@cairn/contract/tracked-work";
import { BOARD_WINDOW_DAYS, boardAfterSchema, type BOARD_SEEN_WORDS, type BOARD_SOURCE_WORDS, type BoardAfter } from "@cairn/contract/tracked-work-page";
import type { SessionTicketStore } from "./session-ticket-store.ts";
import type { BoardEntry } from "./tracked-work-board-record.ts";
import { refKey } from "./tracked-work-keys.ts";
import type { FleetReading } from "./tracked-work-owners.ts";
import { confirmedPrStatus } from "./tracked-work-pr-status.ts";
import { pullKey } from "./tracked-work-review-tokens.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

export type AfterSources = Readonly<{ sessions: Pick<SessionTicketStore, "forTickets" | "sessionsOf" | "lastStamped">; fleet: () => FleetReading }>;
type Fact = Readonly<{ atMs: number; what: keyof typeof BOARD_SEEN_WORDS; about: string }>;
/** A source is known up to `readMs`, and not at all when that is null. With `isKeptFrom`, only from then on: the host keeps just the newest. */
type Read = Readonly<{ source: keyof typeof BOARD_SOURCE_WORDS; readMs: number | null; on?: string; isKeptFrom?: true }>;
type Seen = Readonly<{ facts: readonly Fact[]; reads: readonly Read[] }>;

const msOf = (time: string): number => Date.parse(time);
const timeOf = (atMs: number): string => new Date(atMs).toISOString();
const shortCommit = (commit: string): string => `commit ${/^[0-9a-f]{40}/u.test(commit) ? commit.slice(0, 9) : commit}`;
const laneText = (node: string, name: unknown): string => `${node}/${typeof name === "string" ? name : "no name"}`;

/** Each step of the days of the answer, newest first, beside what the host saw on its ticket until the next one. It credits and judges nothing. */
export function readBoardAfter(store: TrackedWorkStore, sources: AfterSources, projects: readonly ExternalRef[], nowMs: number): Readonly<{ available: number; slice: (take: number) => BoardAfter }> {
  const wanted = new Set(projects.map(refKey));
  const { steps, damaged } = store.boardSteps(nowMs - BOARD_WINDOW_DAYS * 24 * 60 * 60_000);
  const isWanted = (step: BoardEntry) => step.projects.some((project) => wanted.has(refKey(project)));
  const byTicket = [...Map.groupBy(steps, ({ subject }) => refKey(subject.ref)).values()].filter((own) => own.some(isWanted));
  const seenOf = ticketReader(store, sources, byTicket.flat());
  const rows = byTicket.flatMap((own) => {
    const seen = seenOf(own[0]!.subject.ref);
    return own.flatMap((step, index) => isWanted(step) ? [rowOf(step, own[index + 1]?.firstSeenMs ?? null, seen, nowMs)] : []);
  }).sort((left, right) => right.since.localeCompare(left.since));
  const slice = (take: number) => ({ steps: rows.slice(0, take), leftOut: Math.max(0, rows.length - take), damaged });
  // A text that the contract refuses costs this part, not the whole list.
  boardAfterSchema.parse(slice(rows.length));
  return { available: rows.length, slice };
}

function rowOf({ ticketKey, answer, firstSeenMs }: BoardEntry, nextMs: number | null, { facts, reads }: Seen, nowMs: number): BoardAfter["steps"][number] {
  const { step, target } = answer as Extract<BoardEntry["answer"], { kind: "step" }>;
  const { pullRequest, commit, run, lane } = target as Partial<Record<string, string>> & { lane?: { node: string; name: unknown } };
  return {
    ticket: ticketKey!, step, since: timeOf(firstSeenMs), until: nextMs === null ? null : timeOf(nextMs),
    about: [pullRequest, commit && shortCommit(commit), run && `check ${run}`, lane && `lane ${laneText(lane.node, lane.name)}`].filter(Boolean).join(", "),
    seen: facts.filter(({ atMs }) => atMs >= firstSeenMs && atMs < (nextMs ?? Infinity)).sort((left, right) => left.atMs - right.atMs).map(({ atMs, what, about }) => ({ at: timeOf(atMs), what, about })),
    notRead: reads.filter(({ readMs, isKeptFrom }) => readMs === null || (isKeptFrom ? firstSeenMs < readMs : readMs < (nextMs ?? nowMs)))
      .map(({ source, readMs, on = null, isKeptFrom }) => ({ source, on, since: readMs === null || isKeptFrom ? null : timeOf(readMs) })),
  };
}

/** Reads once what all tickets share, then gives what is stored about one of them. */
function ticketReader(store: TrackedWorkStore, { sessions, fleet }: AfterSources, steps: readonly BoardEntry[]): (ticket: ExternalRef) => Seen {
  const keys = keysByTicket(store, steps);
  const names = [...keys.values()].flatMap((own) => [...own]);
  const [rows, states] = [sessions.forTickets(names), sessions.sessionsOf(names)];
  const lanes = rows.kind === "read" && states.kind === "read" ? Map.groupBy(rows.rows.map((row, index) => ({ ...row, ...states.sessions[index]! })), ({ key }) => key) : undefined;
  const lastStamped = sessions.lastStamped();
  const laneReads: Read[] = lanes === undefined ? [{ source: "lanes", readMs: null }]
    : [...fleet().notReporting].map(([node, { machine }]) => ({ source: "lanes", on: machine, readMs: lastStamped.get(node) ?? null }));
  const { commits, damaged } = store.boardEvidence();
  const commitReads: Read[] = damaged.some(({ table }) => table === "board_commits") ? [{ source: "commits", readMs: null }] : [];
  const reviews = confirmedOf(store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }));
  const tokens = confirmedOf(store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }));

  return (ticket) => {
    const own = [...keys.get(refKey(ticket))!];
    const { pulls, readMs } = pullsOf(store, ticket);
    const parts = [...pulls.flatMap(({ id, facts }) => [{ facts, reads: [] }, roundsOf(id)]), checkOf(own)];
    return {
      facts: [...own.flatMap((key) => lanes?.get(key) ?? []).flatMap(({ nodeId, name, firstSeenMs, lastSeenMs, open }): Fact[] => [{ atMs: firstSeenMs, what: "lane-first-seen", about: laneText(nodeId, name) },
        ...open ? [] : [{ atMs: lastSeenMs, what: "lane-last-seen" as const, about: laneText(nodeId, name) }]]),
      ...commits.filter(({ pullRequest }) => pulls.some(({ id }) => id === pullRequest)).map(({ pullRequest, head, readMs: atMs }): Fact => ({ atMs, what: "commit-seen", about: `${pullRequest}, ${shortCommit(head)}` })),
      ...parts.flatMap(({ facts }) => facts)],
      reads: [...laneReads, { source: "pull-requests", readMs }, ...commitReads, ...parts.flatMap(({ reads }) => reads)],
    };
  };

  /** All rounds of a merged pull request. Of an open one the host has only the last, whose time is its start when known. */
  function roundsOf(id: string): Seen {
    const recorded = tokens?.snapshot?.pullRequests.find((entry) => pullKey(entry) === id.toLowerCase())?.recorded;
    const last = reviews?.snapshot?.pullRequests.find((entry) => pullKey(entry) === id.toLowerCase());
    const readAt = recorded !== undefined ? tokens!.snapshot!.failure === undefined ? tokens!.startedAt : undefined : last && reviews!.startedAt;
    const round = last?.round;
    return {
      facts: [...(recorded ?? []).flatMap(({ commit, startedAt, recordedAt }): Fact[] => [...startedAt === undefined ? [] : [{ atMs: msOf(startedAt), what: "round-started" as const, about: `${id}, ${shortCommit(commit)}` }],
        { atMs: msOf(recordedAt), what: "round-recorded", about: `${id}, ${shortCommit(commit)}` }]),
      ...round ? [{ atMs: msOf(round.at), what: "last-round" as const, about: `${id} round ${round.number}, ${round.result}, ${shortCommit(round.commit)}` }] : []],
      reads: [{ source: "rounds", on: id, readMs: readAt === undefined ? null : msOf(readAt) },
        ...recorded === undefined && round && round.number > 1 ? [{ source: "earlier-rounds" as const, on: id, readMs: msOf(round.at), isKeptFrom: true as const }] : []],
    };
  }

  function checkOf(own: readonly string[]): Seen {
    const asked = reviews?.snapshot?.tickets?.find((entry) => own.includes(entry.ticket.toUpperCase()));
    if (!asked) return { facts: [], reads: [{ source: "checks", readMs: null }] };
    const reads: Read[] = [{ source: "checks", readMs: msOf(reviews!.startedAt) }];
    if (asked.check === null) return { facts: [], reads };
    const { runId, result, approved, asked: seats, at } = asked.check;
    return { facts: [{ atMs: msOf(at), what: "check-ended", about: `${runId}, ${result}, ${approved} of ${seats}` }], reads: [...reads, { source: "earlier-checks", readMs: msOf(at), isKeptFrom: true }] };
  }
}

const confirmedOf = <Confirmed>(read: Readonly<{ confirmed: Confirmed | null } | { outcome: "unread" }>): Confirmed | null => "confirmed" in read ? read.confirmed : null;

/** Every key a ticket goes by: that of its steps and, after a move to another team, the older one that the plan still names. */
function keysByTicket(store: TrackedWorkStore, steps: readonly BoardEntry[]): ReadonlyMap<string, ReadonlySet<string>> {
  const keys = new Map(steps.map(({ subject }) => [refKey(subject.ref), new Set<string>()]));
  for (const { subject, ticketKey } of steps) keys.get(refKey(subject.ref))!.add(ticketKey!.toUpperCase());
  for (const { itemId } of store.listItems()) for (const { issueRef, planKey } of store.readyWaits(itemId)) keys.get(refKey(issueRef))?.add(planKey.toUpperCase());
  for (const connectionId of new Set(steps.map(({ subject }) => subject.ref.connectionId))) for (const [key, { answer }] of store.outsideTickets(connectionId)) {
    if (answer?.ticket) keys.get(refKey({ connectionId, externalId: answer.ticket.issueId }))?.add(key.toUpperCase());
  }
  return keys;
}

/** The pull requests of every link read, each by its newest good reading. Only a merged one can't change any more. */
function pullsOf(store: TrackedWorkStore, ticket: ExternalRef): Readonly<{ pulls: readonly Readonly<{ id: string; facts: readonly Fact[] }>[]; readMs: number | null }> {
  const links = [...store.listObservations("open-links", ticket), ...store.listObservations("links", ticket)].flatMap(({ confirmed }) => confirmed?.outcome === "read" ? [confirmed] : []);
  const refs = new Map(links.flatMap(({ snapshot }) => snapshot.links.map(({ prRef }) => [refKey(prRef), prRef] as const)));
  let readMs = Math.max(-Infinity, ...links.map(({ startedAt }) => msOf(startedAt)));
  const pulls = [...refs.values()].map((prRef) => {
    const id = prRef.externalId;
    const status = confirmedPrStatus(store.readObservation(prRef, { role: "pr-status" }));
    const readings = [...store.listObservations("merge", prRef).flatMap(({ confirmed }) => confirmed?.outcome === "read" ? [{ ...confirmed, mergedAt: confirmed.sourceChangedAt, head: confirmed.snapshot.headOid ?? null }] : []),
      // A status read's commit can be older than the merged one, so it is not given as that.
      ...status === null ? [] : [{ ...status, mergedAt: status.snapshot.mergedAt ?? null, head: null }]].sort((left, right) => msOf(right.startedAt) - msOf(left.startedAt));
    const [last] = readings;
    if (last?.snapshot.state !== "merged") {
      readMs = Math.min(readMs, last === undefined ? -Infinity : msOf(last.startedAt));
      return { id, facts: [] };
    }
    const head = readings.find((reading) => reading.snapshot.state === "merged" && reading.head !== null)?.head;
    const about = `${id}, ${head ? shortCommit(head) : "commit not known"}`;
    return { id, facts: [last.mergedAt === null ? { atMs: msOf(last.readAt), what: "merge-seen" as const, about } : { atMs: msOf(last.mergedAt), what: "merged" as const, about }] };
  });
  return { pulls, readMs: Number.isFinite(readMs) ? readMs : null };
}
