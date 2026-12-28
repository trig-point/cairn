import type { ExternalRef, Observation } from "@cairn/contract/tracked-work";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { refKey } from "./tracked-work-keys.ts";
import { PR_STATUS_MAX_AGE_MS, REVIEW_STAMP_INTERVAL_MS, TICKET_FINISHED_MAX_AGE_MS } from "./tracked-work-limits.ts";
import { confirmedPrStatus, presentMembers, ticketPrReads, withReadPullRequests } from "./tracked-work-pr-status.ts";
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
type ParsedProject = Readonly<{ sequence: number | undefined; readAtMs: number; members: readonly KeptMember[] }>;
/** By ticket key: its open pull request, and whether it is done or canceled. A ticket that is not known has no entry. */
export type TicketStamps = Readonly<{ reviewPullRequests: ReadonlyMap<string, number>; finished: ReadonlyMap<string, boolean> }>;
const NO_STAMPS: TicketStamps = { reviewPullRequests: new Map(), finished: new Map() };

function parsedProject(store: TrackedWorkStore, project: ExternalRef, sequence: number | undefined): ParsedProject {
  const membership = store.readObservation(project, { role: "membership" });
  return {
    sequence,
    readAtMs: "confirmed" in membership && membership.confirmed !== null ? Date.parse(membership.confirmed.readAt) : Number.NEGATIVE_INFINITY,
    members: presentMembers(membership).map(({ issueRef, category, identifier }) => ({ issueRef, category, key: identifier.toUpperCase() })),
  };
}

/**
 * Answers, from stored reads only, which open pull request each started or ready ticket has and which tickets are finished. A project's membership is
 * slow to parse, so its members are kept until the store holds another read of it.
 */
function ticketStampReader(): (store: TrackedWorkStore, ready: ReadonlySet<string>, now: number) => TicketStamps {
  let parsedFrom: TrackedWorkStore | undefined;
  let projects = new Map<string, ParsedProject>();
  return (store, ready, now) => {
    if (store !== parsedFrom) {
      parsedFrom = store;
      projects = new Map();
    }
    const kept = new Map<string, ParsedProject>();
    const byTicket = new Map<string, number>();
    const finished = new Map<string, boolean>();
    const readAt = new Map<string, number>();
    for (const { projectRef } of store.listItems()) {
      const sequence = store.confirmedMembershipSequence(projectRef);
      const earlier = projects.get(refKey(projectRef));
      const project = earlier !== undefined && earlier.sequence === sequence ? earlier : parsedProject(store, projectRef, sequence);
      kept.set(refKey(projectRef), project);
      for (const member of withReadPullRequests(project.members, ready)) addOpenPullRequests(byTicket, store, member, now);
      if (now - project.readAtMs > TICKET_FINISHED_MAX_AGE_MS) continue;
      for (const { key, category } of project.members) {
        // A moved ticket can still stand in its old project's read: the newest read wins.
        if (project.readAtMs < (readAt.get(key) ?? project.readAtMs)) continue;
        readAt.set(key, project.readAtMs);
        finished.set(key, category === "completed" || category === "canceled");
      }
    }
    projects = kept;
    return { reviewPullRequests: byTicket, finished };
  };
}

function addOpenPullRequests(byTicket: Map<string, number>, store: TrackedWorkStore, { issueRef, key }: KeptMember, now: number): void {
  for (const { prRef, row } of ticketPrReads(store, issueRef).confirmed?.pullRequests ?? []) {
    const number = inReviewNumber(prRef, row, now);
    if (number !== undefined) byTicket.set(key, Math.max(number, byTicket.get(key) ?? 0));
  }
}

/** Re-reads the store on a timer and hands the answer to the feed; returns the stop function. No GitHub read is made. */
export function startReviewStamps({ store, ready, feed, timer, now = Date.now, onError }: Readonly<{
  store: () => TrackedWorkStore | undefined;
  /** The refresher's ready tickets, whose pull requests it reads along with the started ones. */
  ready: () => ReadonlySet<string>;
  feed: Readonly<{ setTicketStamps(stamps: TicketStamps): void }>;
  timer?: FenceReadinessTimer | undefined;
  now?: () => number;
  onError: (error: unknown) => void;
}>): () => void {
  const schedule: FenceReadinessTimer = timer ?? ((callback, delay) => {
    const handle = setTimeout(callback, delay).unref();
    return () => clearTimeout(handle);
  });
  const read = ticketStampReader();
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
