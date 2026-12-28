import { isClosedUnmerged, REVIEW_TOKENS_SUBJECT, REVIEWS_SUBJECT, type ExternalRef } from "@cairn/contract/tracked-work";
import { BOARD_AFTER_LIMITS_TEXT, BOARD_AFTER_MAX_BYTES, BOARD_AFTER_MAX_STEPS, BOARD_WINDOW_DAYS, boardAfterSchema, type BOARD_SEEN_WORDS, type BOARD_SOURCE_WORDS, type BoardAfter } from "@cairn/contract/tracked-work-page";
import type { SessionTicketStore } from "./session-ticket-store.ts";
import { laterCommitsOf, type BoardEntry, type BoardStep } from "./tracked-work-board-record.ts";
import { refKey } from "./tracked-work-keys.ts";
import { isClosedByArchive, newestConfirmed } from "./tracked-work-state.ts";
import type { FleetReading } from "./tracked-work-owners.ts";
import { filedAddress, presentAddress, storedRepositoryNames, type RepositoryNames } from "./repository-names.ts";
import { pullKey } from "./tracked-work-review-tokens.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

export type AfterSources = Readonly<{ sessions: Pick<SessionTicketStore, "forTickets">; fleet: () => FleetReading }>;
type Step = BoardAfter["steps"][number];
type Fact = Readonly<{ atMs: number; what: keyof typeof BOARD_SEEN_WORDS; about: string }>;
/** What a source last said about this ticket or pull request: when its last good reading began, and whether no later one failed. */
type Reading = Readonly<{ goodMs: number | null; isNewest: boolean }>;
type Source = Reading & Readonly<{ source: keyof typeof BOARD_SOURCE_WORDS; on: string | null }>;
type Seen = Readonly<{ facts: readonly Fact[]; sources: readonly Source[] }>;
type Read = Readonly<{ sequence: number; startedAt: string }>;
type Row = Readonly<{ latest: Readonly<{ sequence: number; outcome: string }> }>;

const msOf = (time: string): number => Date.parse(time);
const timeOf = (atMs: number): string => new Date(atMs).toISOString();
const short = (commit: string): string => /^[0-9a-f]{40}/u.test(commit) ? commit.slice(0, 9) : commit;
const laneText = (node: string, name: unknown): string => `${node}/${typeof name === "string" ? name : "no name"}`;

/** The one rule for every source. It is not read when no good reading of it began after the step's end, or, while the step is in force, when a later one failed. */
const isUnread = ({ goodMs, isNewest }: Reading, untilMs: number | null): boolean => goodMs === null || (untilMs === null ? !isNewest : goodMs < untilMs);
const NEVER: Reading = { goodMs: null, isNewest: false };
const readingOf = (good: Read | undefined, rows: readonly Row[]): Reading =>
  good === undefined ? NEVER : { goodMs: msOf(good.startedAt), isNewest: rows.every(({ latest }) => latest.outcome !== "failed" || latest.sequence < good.sequence) };

/** Each step of the days of the answer beside what the host saw on its ticket while the step was in force. It credits and judges nothing. */
export function readBoardAfter(store: TrackedWorkStore, sources: AfterSources, projects: readonly ExternalRef[], nowMs: number): Readonly<{ available: number; slice: (take: number) => BoardAfter }> {
  const { steps, damaged, shown } = stepsOf(store, projects, nowMs);
  // A damaged entry shows no step, but it ends the one before it.
  const starts = Map.groupBy([...steps.map(({ subject: { ref }, firstSeenMs }) => ({ ref, firstSeenMs })), ...damaged], ({ ref }) => refKey(ref));
  const names = storedRepositoryNames(store);
  const reader = shown.length === 0 ? undefined : ticketReader(store, sources, shown, names);
  const rows = shown.map((step) => {
    const nextMs = Math.min(...starts.get(refKey(step.subject.ref))!.flatMap(({ firstSeenMs }) => firstSeenMs > step.firstSeenMs ? [firstSeenMs] : []));
    return rowOf(step, Math.min(nextMs, step.endedMs ?? Infinity), reader!.seenOf(step.subject.ref), nowMs, names);
  }).sort((left, right) => Number(right.until === null) - Number(left.until === null) || right.firstSeen.localeCompare(left.firstSeen));
  const slice = (take: number) => ({ steps: rows.slice(0, take), leftOut: Math.max(0, rows.length - take), damaged: damaged.length, damagedCommits: reader?.damagedCommits ?? 0, note: BOARD_AFTER_LIMITS_TEXT });
  let [available, bytes] = [0, 0];
  for (const row of rows.slice(0, BOARD_AFTER_MAX_STEPS)) {
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > BOARD_AFTER_MAX_BYTES) break;
    available += 1;
  }
  // A text that the contract refuses costs this part, not the whole list.
  boardAfterSchema.parse(slice(available));
  return { available, slice };
}

function stepsOf(store: TrackedWorkStore, projects: readonly ExternalRef[], nowMs: number) {
  const wanted = new Set(projects.map(refKey));
  const { steps, damaged } = store.boardSteps(nowMs - BOARD_WINDOW_DAYS * 24 * 60 * 60_000);
  return { steps, damaged, shown: steps.filter((step) => step.projects.some((project) => wanted.has(refKey(project)))) };
}

/** What the review store must be asked so that the answer above can tell: the tickets with a step, under every key, and their pull requests that were closed without a merge. */
export function boardReviewsToRead(store: TrackedWorkStore, nowMs: number, onError: (error: unknown) => void): Readonly<{ tickets: readonly string[]; pullRequests: readonly string[] }> {
  const projects = store.boardSetting(onError).projects.flatMap((itemId) => store.item(itemId)?.projectRef ?? []);
  if (projects.length === 0) return { tickets: [], pullRequests: [] };
  const { shown } = stepsOf(store, projects, nowMs);
  const tickets = new Map(shown.map(({ subject: { ref } }) => [refKey(ref), ref]));
  const names = storedRepositoryNames(store);
  return { tickets: [...new Set([...keysByTicket(store, shown).values()].flatMap((own) => [...own]))], pullRequests: [...new Set([...tickets.values()].flatMap((ticket) => pullsOf(store, ticket, names).closed))] };
}

function rowOf({ ticketKey, answer, firstSeenMs, endedMs, endedAfterGap }: BoardStep, endMs: number, { facts, sources }: Seen, nowMs: number, names: RepositoryNames): Step {
  const untilMs = endMs > nowMs ? null : endMs;
  const { step, target } = answer as Extract<BoardEntry["answer"], { kind: "step" }>;
  const { pullRequest, commit, run, lane } = target as Partial<Record<string, string>> & { lane?: { node: string; name: unknown } };
  return {
    ticket: ticketKey!, step, ...laterCommitsOf(answer), firstSeen: timeOf(firstSeenMs), until: untilMs === null ? null : timeOf(untilMs), untilAtLatest: endedAfterGap && untilMs === endedMs,
    about: [pullRequest && presentAddress(pullRequest, names), commit && `commit ${short(commit)}`, run && `check ${run}`, lane && `lane ${laneText(lane.node, lane.name)}`].filter(Boolean).join(", "),
    seen: facts.filter(({ atMs }) => atMs >= firstSeenMs && atMs < endMs && atMs <= nowMs).sort((left, right) => left.atMs - right.atMs).map(({ atMs, what, about }) => ({ at: timeOf(atMs), what, about })),
    notRead: sources.filter((source) => isUnread(source, untilMs)).map(({ source, on, goodMs }) => ({ source, on, lastRead: goodMs === null ? null : timeOf(goodMs) })),
  };
}

/** Reads once what all tickets share, and once what is stored about each of them. */
function ticketReader(store: TrackedWorkStore, { sessions, fleet }: AfterSources, steps: readonly BoardEntry[], names: RepositoryNames): Readonly<{ damagedCommits: number; seenOf: (ticket: ExternalRef) => Seen }> {
  const keys = keysByTicket(store, steps);
  const read = sessions.forTickets([...keys.values()].flatMap((own) => [...own]));
  const lanes = read.kind === "read" ? Map.groupBy(read.rows, ({ reading }) => reading.kind === "ticket" ? reading.key : "") : undefined;
  const { commits, damaged } = store.boardCommits();
  const shared: Source[] = (lanes === undefined ? [null] : [...fleet().notReporting.values()].map(({ machine }) => machine)).map((on) => ({ source: "lanes", on, ...NEVER }));
  const [reviewsRow, tokensRow] = [store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }), store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" })];
  const [reviews, tokens] = [confirmedOf(reviewsRow)?.snapshot, confirmedOf(tokensRow)?.snapshot];

  const byTicket = new Map<string, Seen>();
  return { damagedCommits: damaged, seenOf: (ticket) => {
    const key = refKey(ticket);
    const seen = byTicket.get(key) ?? readTicket(ticket);
    byTicket.set(key, seen);
    return seen;
  } };

  function readTicket(ticket: ExternalRef): Seen {
    const own = [...keys.get(refKey(ticket))!];
    const pulls = pullsOf(store, ticket, names);
    const parts = [pulls, lanesOf(own), checkOf(own), ...pulls.ids.map(roundsOf)];
    return {
      facts: [...parts.flatMap(({ facts }) => facts), ...commits.filter(({ pullRequest }) => pulls.ids.includes(pullRequest)).map(({ pullRequest, head, readMs }): Fact => ({ atMs: readMs, what: "commit-seen", about: `${presentAddress(pullRequest, names)}, commit ${short(head)}` }))],
      sources: [...shared, ...parts.flatMap(({ sources }) => sources)],
    };
  }

  /** A lane keeps its name over several sessions and rows, so it is seen first and last once. */
  function lanesOf(own: readonly string[]): Seen {
    const byLane = Map.groupBy(own.flatMap((key) => lanes?.get(key) ?? []), ({ nodeId, name, sessionId }) => JSON.stringify([nodeId, name ?? [sessionId]]));
    return { sources: [], facts: [...byLane.values()].flatMap((rows): Fact[] => {
      const about = laneText(rows[0]!.nodeId, rows[0]!.name);
      return [{ atMs: Math.min(...rows.map(({ firstSeenMs }) => firstSeenMs)), what: "lane-first-seen", about }, { atMs: Math.max(...rows.map(({ lastSeenMs }) => lastSeenMs)), what: "lane-last-seen", about }];
    }) };
  }

  /** All rounds of a merged pull request. Of an open one the host has only the last, whose time is its start when known. */
  function roundsOf(id: string): Seen {
    const [filed, shown] = [filedAddress(id, names).toLowerCase(), presentAddress(id, names)];
    const all = tokens?.pullRequests.find((entry) => pullKey(entry) === filed);
    const last = reviews?.pullRequests.find((entry) => pullKey(entry) === filed);
    // Null rounds: a repository the review store does not know. After a failed part, nothing tells which of these answers are older.
    const isCounted = all?.recorded !== undefined && tokens?.failure === undefined;
    const readings = all?.rounds === null ? [] : [...last === undefined ? [] : [wholeReadingOf(reviewsRow)], ...isCounted ? [wholeReadingOf(tokensRow)] : []];
    const reading: Reading = readings.length === 0 ? NEVER : { goodMs: Math.max(...readings.map(({ goodMs }) => goodMs!)), isNewest: readings.some(({ isNewest }) => isNewest) };
    const [recorded, round] = [all?.recorded ?? [], last?.round];
    const resultOf = (index: number, commit: string) => round?.number === index + 1 && round.commit === commit ? `, ${round.result}` : "";
    const isListed = round && recorded[round.number - 1]?.commit === round.commit;
    return { sources: [{ source: "rounds", on: shown, ...reading }], facts: [
      ...recorded.map(({ commit, startedAt, recordedAt }, index): Fact => ({ atMs: msOf(startedAt ?? recordedAt), what: startedAt === undefined ? "round-recorded" : "round-started", about: `${shown} round ${index + 1}${resultOf(index, commit)}, commit ${short(commit)}` })),
      ...round && !isListed ? [{ atMs: msOf(round.at), what: "last-round" as const, about: `${shown} round ${round.number}, ${round.result}, commit ${short(round.commit)}` }] : []] };
  }

  function checkOf(own: readonly string[]): Seen {
    const asked = new Map((reviews?.tickets ?? []).map(({ ticket, check }) => [ticket.toUpperCase(), check]));
    // One run can stand under two keys of a ticket.
    const checks = new Map(own.flatMap((key) => { const check = asked.get(key); return check ? [[check.runId, check] as const] : []; }));
    return { sources: [{ source: "checks", on: null, ...own.every((key) => asked.has(key)) ? wholeReadingOf(reviewsRow) : NEVER }],
      facts: [...checks.values()].map(({ runId, result, approved, asked: seats, at }) => ({ atMs: msOf(at), what: "check-ended", about: `${runId}, ${result}, ${approved} of ${seats}` })) };
  }
}

const confirmedOf = <Confirmed>(read: Readonly<{ confirmed: Confirmed | null } | { outcome: "unread" }>): Confirmed | null => "confirmed" in read ? read.confirmed : null;

const wholeReadingOf = (row: Row & Readonly<{ confirmed: Read | null }> | { outcome: "unread" }): Reading => "latest" in row ? readingOf(row.confirmed ?? undefined, [row]) : NEVER;

/** Every key a ticket goes by: that of its steps and, after a move to another team, both the older one that the plan still names and the one it has now. */
function keysByTicket(store: TrackedWorkStore, steps: readonly BoardEntry[]): ReadonlyMap<string, ReadonlySet<string>> {
  const keys = new Map(steps.map(({ subject }) => [refKey(subject.ref), new Set<string>()]));
  for (const { subject, ticketKey } of steps) keys.get(refKey(subject.ref))!.add(ticketKey!.toUpperCase());
  for (const { projectRef } of store.listItems()) {
    for (const member of newestConfirmed(store.listObservations("membership", projectRef))?.snapshot?.members ?? []) {
      if (member.presence !== "present" || (member.previousIdentifiers ?? []).length === 0) continue;
      for (const name of [member.identifier, ...member.previousIdentifiers!]) keys.get(refKey(member.issueRef))?.add(name.toUpperCase());
    }
  }
  for (const { itemId } of store.listItems()) for (const { issueRef, planKey } of store.readyWaits(itemId)) keys.get(refKey(issueRef))?.add(planKey.toUpperCase());
  for (const connectionId of new Set(steps.map(({ subject }) => subject.ref.connectionId))) for (const [key, { answer }] of store.outsideTickets(connectionId)) {
    const own = answer?.ticket ? keys.get(refKey({ connectionId, externalId: answer.ticket.issueId })) : undefined;
    own?.add(key.toUpperCase()).add(answer!.ticket!.key.toUpperCase());
  }
  return keys;
}

/** The pull requests of the newest link read. State, time and commit of each come from one reading, the newest good one. A merge is final, so a merged one is read. */
function pullsOf(store: TrackedWorkStore, ticket: ExternalRef, names: RepositoryNames): Seen & Readonly<{ ids: readonly string[]; closed: readonly string[] }> {
  const linkRows = [...store.listObservations("open-links", ticket), ...store.listObservations("links", ticket)];
  const [links] = linkRows.flatMap(({ confirmed }) => confirmed ?? []).sort((left, right) => msOf(right.readAt) - msOf(left.readAt));
  const refs = links?.snapshot?.links.map(({ prRef }) => prRef) ?? [];
  const closed: string[] = [];
  const parts = refs.map((prRef): Seen => {
    const id = prRef.externalId;
    const [merges, statuses] = [store.listObservations("merge", prRef), store.listObservations("pr-status", prRef)];
    const [last] = [
      ...merges.flatMap(({ confirmed }) => confirmed ? [{ ...confirmed, mergedAt: confirmed.sourceChangedAt }] : []),
      ...statuses.flatMap(({ confirmed }) => confirmed ? [{ ...confirmed, mergedAt: confirmed.snapshot?.mergedAt ?? null }] : []),
    ].sort((left, right) => msOf(right.readAt) - msOf(left.readAt));
    if (isClosedByArchive(last?.snapshot ?? null) || isClosedUnmerged(last?.snapshot?.state ?? null)) closed.push(id);
    if (last?.snapshot?.state !== "merged") return { facts: [], sources: [{ source: "pull-requests", on: presentAddress(id, names), ...readingOf(last, [...merges, ...statuses]) }] };
    const { readAt, mergedAt, snapshot } = last;
    const about = [presentAddress(id, names), "deliveredRevision" in snapshot && `commit ${short(snapshot.deliveredRevision)}`, snapshot.headOid && `head ${short(snapshot.headOid)}`].filter(Boolean).join(", ");
    return { facts: [mergedAt === null ? { atMs: msOf(readAt), what: "merge-seen", about } : { atMs: msOf(mergedAt), what: "merged", about }], sources: [] };
  });
  return { ids: refs.map(({ externalId }) => externalId), closed, facts: parts.flatMap(({ facts }) => facts), sources: [{ source: "pull-requests", on: null, ...readingOf(links, linkRows) }, ...parts.flatMap(({ sources }) => sources)] };
}
