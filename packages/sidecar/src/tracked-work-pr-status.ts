import type { ExternalRef, Observation, RefreshResult, StoredSnapshot } from "@cairn/contract/tracked-work";
import { refKey } from "./tracked-work-keys.ts";
import { dueOnTick, PR_STATUS_INTERVAL_MS, PR_STATUS_MAX_AGE_MS } from "./tracked-work-limits.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

export type StartedPrReads = ReadonlyMap<string, readonly Readonly<{ prRef: ExternalRef; row: Observation<"pr-status"> }>[]>;

export function startedMembers(membership: Observation<"membership">) {
  const members = "confirmed" in membership && membership.confirmed?.outcome === "read" ? membership.confirmed.snapshot.members : [];
  return members.flatMap((member) => member.presence === "present" && member.category === "started" ? [member.issueRef] : []);
}

export function openLinksFor(store: TrackedWorkStore, issueRef: ExternalRef): StoredSnapshot<"open-links">["links"] {
  const row = store.readObservation(issueRef, { role: "open-links" });
  return "confirmed" in row && row.confirmed?.outcome === "read" ? row.confirmed.snapshot.links : [];
}

export function confirmedPrStatus(row: Observation<"pr-status">) {
  return "confirmed" in row && row.confirmed?.outcome === "read" ? row.confirmed : null;
}

export function loadStartedPrReads(store: TrackedWorkStore, projects: readonly ExternalRef[]): StartedPrReads {
  const byMember = new Map<string, { prRef: ExternalRef; row: Observation<"pr-status"> }[]>();
  const byPr = new Map<string, Observation<"pr-status">>();
  for (const project of projects) {
    for (const issue of startedMembers(store.readObservation(project, { role: "membership" }))) {
      const key = refKey(issue);
      if (byMember.has(key)) continue;
      byMember.set(key, openLinksFor(store, issue).map(({ prRef }) => {
        const prKey = refKey(prRef);
        const row = byPr.get(prKey) ?? store.readObservation(prRef, { role: "pr-status" });
        byPr.set(prKey, row);
        return { prRef, row };
      }));
    }
  }
  return byMember;
}

export function confirmFailure(result: RefreshResult<"pr-status">, previous: Observation<"pr-status">, tickAt?: number): RefreshResult<"pr-status"> {
  if (result.outcome !== "read" || result.snapshot.checks !== "failed") return result;
  const { snapshot, readAt } = result;
  const earlier = confirmedPrStatus(previous);
  const sameHead = earlier?.snapshot.headOid === snapshot.headOid && !earlier.snapshot.draft;
  const recent = earlier !== null && Date.parse(readAt) - Date.parse(earlier.readAt) <= PR_STATUS_MAX_AGE_MS;
  // A ready PR can still report the failure from its draft run on the same commit.
  if (snapshot.draft || tickAt === undefined) return { ...result, snapshot: { ...snapshot, checks: "pending" } };
  // Round up so a reply just before the next tick still gets a full interval.
  const elapsedSlots = Math.ceil(Math.max(0, Date.parse(readAt) - tickAt) / PR_STATUS_INTERVAL_MS);
  const firstFailureAt = (sameHead && recent ? earlier.snapshot.firstFailureAt : undefined)
    ?? new Date(tickAt + elapsedSlots * PR_STATUS_INTERVAL_MS).toISOString();
  const checks = dueOnTick(tickAt, Date.parse(firstFailureAt), PR_STATUS_INTERVAL_MS) ? "failed" : "pending";
  return { ...result, snapshot: { ...snapshot, checks, firstFailureAt } };
}
