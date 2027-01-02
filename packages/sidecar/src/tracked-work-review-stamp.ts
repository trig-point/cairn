import type { ExternalRef, Observation, TrackedItem } from "@cairn/contract/tracked-work";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { refKey } from "./tracked-work-keys.ts";
import { PR_STATUS_MAX_AGE_MS, REVIEW_STAMP_INTERVAL_MS } from "./tracked-work-limits.ts";
import { newestReads } from "./tracked-work-plan-reading.ts";
import { confirmedPrStatus, presentMembers, ticketPrReads, withReadPullRequests } from "./tracked-work-pr-status.ts";
import { isCurrentRead, isOpen, type ItemEvidence } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** The number of a pull request that is open, draft or not, and read recently enough to trust. */
function inReviewNumber(prRef: ExternalRef, row: Observation<"pr-status">, now: number): number | undefined {
  const status = confirmedPrStatus(row);
  if (status === null || status.snapshot.state !== "open") return undefined;
  if (now - Date.parse(status.readAt) > PR_STATUS_MAX_AGE_MS) return undefined;
  const number = Number(/#([1-9][0-9]*)$/u.exec(prRef.externalId)?.[1]);
  return Number.isSafeInteger(number) ? number : undefined;
}

type KeptMember = Readonly<{ issueRef: ExternalRef; category: string; key: string }>;
type ParsedProject = Readonly<{ sequence: number | undefined; rows: ItemEvidence["membership"]; members: readonly KeptMember[] }>;
/** The board's limit for a connection's reads; null or undefined while none is known. */
type StaleAfter = (connectionId: string, itemId?: string) => number | null | undefined;
/** By ticket key: its open pull request, and whether it is done or canceled. A ticket that is not known has no entry. */
export type TicketStamps = Readonly<{ reviewPullRequests: ReadonlyMap<string, number>; queueWaiting: ReadonlySet<string>; finished: ReadonlyMap<string, boolean>;
  restWork?: ReadonlyMap<string, Readonly<{ started: boolean; pulls: readonly ExternalRef[] }>> }>;
const NO_STAMPS: TicketStamps = { reviewPullRequests: new Map(), queueWaiting: new Set(), finished: new Map() };

function parsedProject(store: TrackedWorkStore, project: ExternalRef, sequence: number | undefined): ParsedProject {
  // A project never read has no row, as the board's readers see it.
  const membership = store.readObservation(project, { role: "membership" });
  const rows = "latest" in membership ? [membership] : [];
  return {
    sequence,
    rows,
    members: rows.flatMap(presentMembers).map(({ issueRef, category, identifier }) => ({ issueRef, category, key: identifier.toUpperCase() })),
  };
}

/**
 * Answers, from stored reads only, which open pull request each started or ready ticket has and which tickets are finished. A project's membership is
 * slow to parse, so it is kept until the store holds another attempt to read it.
 */
function ticketStampReader(staleAfterMs: StaleAfter):
  (store: TrackedWorkStore, ready: ReadonlySet<string>, now: number) => TicketStamps {
  let parsedFrom: TrackedWorkStore | undefined;
  let projects = new Map<string, ParsedProject>();
  return (store, ready, now) => {
    if (store !== parsedFrom) {
      parsedFrom = store;
      projects = new Map();
    }
    const kept = new Map<string, ParsedProject>();
    const byTicket = new Map<string, number>();
    const queueWaiting = new Set<string>();
    const pulls = new Map<string, ExternalRef[]>();
    const entries: Readonly<{ item: TrackedItem; evidence: Pick<ItemEvidence, "membership"> }>[] = [];
    for (const item of store.listItems()) {
      const { projectRef } = item;
      const sequence = store.membershipSequence(projectRef);
      const earlier = projects.get(refKey(projectRef));
      const project = earlier !== undefined && earlier.sequence === sequence ? earlier : parsedProject(store, projectRef, sequence);
      kept.set(refKey(projectRef), project);
      entries.push({ item, evidence: { membership: project.rows } });
      for (const member of withReadPullRequests(project.members, ready)) addOpenPullRequests(byTicket, queueWaiting, pulls, store, member, now);
    }
    // The board's own two rules: which read of a ticket counts, and when that read is too old.
    const current = new Set(entries.filter(({ item, evidence }) => {
      const limit = staleAfterMs(item.projectRef.connectionId, item.itemId);
      return limit !== null && limit !== undefined && isCurrentRead(evidence.membership[0], now, limit);
    }).map(({ item }) => item.itemId));
    const finished = new Map<string, boolean>();
    const restWork = new Map<string, { started: boolean; pulls: readonly ExternalRef[] }>();
    const issues = new Map<string, string>();
    const shared = new Set<string>();
    for (const [ref, { member, itemId }] of newestReads(entries)) {
      const key = member.identifier.toUpperCase();
      // A lane carries only the key, so a key that two issues hold says nothing about it.
      if ((issues.get(key) ?? ref) !== ref) shared.add(key);
      issues.set(key, ref);
      if (current.has(itemId)) {
        finished.set(key, !isOpen(member.category));
        restWork.set(key, { started: member.category === "started", pulls: pulls.get(key) ?? [] });
      }
    }
    for (const key of shared) { finished.delete(key); restWork.delete(key); }
    projects = kept;
    return { reviewPullRequests: byTicket, queueWaiting, finished, restWork };
  };
}

function addOpenPullRequests(byTicket: Map<string, number>, queueWaiting: Set<string>, pulls: Map<string, ExternalRef[]>, store: TrackedWorkStore, { issueRef, key }: KeptMember, now: number): void {
  for (const { prRef, row } of ticketPrReads(store, issueRef).confirmed?.pullRequests ?? []) {
    const number = inReviewNumber(prRef, row, now);
    if (number !== undefined) {
      const refs = pulls.get(key) ?? [];
      refs.push(prRef);
      pulls.set(key, refs);
    }
    if (number !== undefined && number > (byTicket.get(key) ?? 0)) {
      byTicket.set(key, number);
      queueWaiting.delete(key);
      if ("latest" in row && row.latest.outcome === "read" && confirmedPrStatus(row)?.snapshot.queueStep === "waiting") queueWaiting.add(key);
    }
  }
}

/** Re-reads the store on a timer and hands the answer to the feed; returns the stop function. No GitHub read is made. */
export function startReviewStamps({ store, ready, staleAfterMs, feed, timer, now = Date.now, onError }: Readonly<{
  store: () => TrackedWorkStore | undefined;
  /** The refresher's ready tickets, whose pull requests it reads along with the started ones. */
  ready: () => ReadonlySet<string>;
  staleAfterMs: StaleAfter;
  feed: Readonly<{ setTicketStamps(stamps: TicketStamps): void }>;
  timer?: FenceReadinessTimer | undefined;
  now?: () => number;
  onError: (error: unknown) => void;
}>): () => void {
  const schedule: FenceReadinessTimer = timer ?? ((callback, delay) => {
    const handle = setTimeout(callback, delay).unref();
    return () => clearTimeout(handle);
  });
  const read = ticketStampReader(staleAfterMs);
  let cancel: () => void;
  const stamp = (): void => {
    try {
      const open = store();
      feed.setTicketStamps(open === undefined ? NO_STAMPS : read(open, ready(), now()));
    } catch (error) {
      // A store that can't be read clears every label rather than leave an old one.
      feed.setTicketStamps(NO_STAMPS);
      onError(error);
    }
    cancel = schedule(stamp, REVIEW_STAMP_INTERVAL_MS);
  };
  stamp();
  return () => cancel();
}
