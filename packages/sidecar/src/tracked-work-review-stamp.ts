import type { ExternalRef, Observation } from "@cairn/contract/tracked-work";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { PR_STATUS_MAX_AGE_MS, REVIEW_STAMP_INTERVAL_MS } from "./tracked-work-limits.ts";
import { confirmedPrStatus, ticketPrReads } from "./tracked-work-pr-status.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** The number of a pull request that is open, not a draft, and read recently enough to trust. */
function inReviewNumber(prRef: ExternalRef, row: Observation<"pr-status">, now: number): number | undefined {
  const status = confirmedPrStatus(row);
  if (status === null || status.snapshot.state !== "open" || status.snapshot.draft) return undefined;
  if (now - Date.parse(status.readAt) > PR_STATUS_MAX_AGE_MS) return undefined;
  const number = Number(/#([1-9][0-9]*)$/u.exec(prRef.externalId)?.[1]);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** Each started ticket's open, non-draft pull request, from stored reads only. A read too old to trust names none. */
export function reviewPullRequestsByTicket(store: TrackedWorkStore, now: number): ReadonlyMap<string, number> {
  const byTicket = new Map<string, number>();
  for (const { projectRef } of store.listItems()) {
    const membership = store.readObservation(projectRef, { role: "membership" });
    if (!("confirmed" in membership) || membership.confirmed?.outcome !== "read") continue;
    for (const member of membership.confirmed.snapshot.members) {
      if (member.presence !== "present" || member.category !== "started") continue;
      for (const { prRef, row } of ticketPrReads(store, member.issueRef).confirmed?.pullRequests ?? []) {
        const number = inReviewNumber(prRef, row, now);
        const key = member.identifier.toUpperCase();
        if (number !== undefined) byTicket.set(key, Math.max(number, byTicket.get(key) ?? 0));
      }
    }
  }
  return byTicket;
}

/** Re-reads the store on a timer and hands the answer to the feed; returns the stop function. No GitHub read is made. */
export function startReviewStamps({ store, feed, timer, now = Date.now, onError }: Readonly<{
  store: () => TrackedWorkStore | undefined;
  feed: Readonly<{ setReviewPullRequests(byTicket: ReadonlyMap<string, number>): void }>;
  timer?: FenceReadinessTimer | undefined;
  now?: () => number;
  onError: (error: unknown) => void;
}>): () => void {
  const schedule: FenceReadinessTimer = timer ?? ((callback, delay) => {
    const handle = setTimeout(callback, delay).unref();
    return () => clearTimeout(handle);
  });
  let cancel: () => void;
  const stamp = (): void => {
    try {
      const open = store();
      feed.setReviewPullRequests(open === undefined ? new Map() : reviewPullRequestsByTicket(open, now()));
    } catch (error) {
      // A store that can't be read clears every label rather than leave an old one.
      feed.setReviewPullRequests(new Map());
      onError(error);
    }
    cancel = schedule(stamp, REVIEW_STAMP_INTERVAL_MS);
  };
  stamp();
  return () => cancel();
}
