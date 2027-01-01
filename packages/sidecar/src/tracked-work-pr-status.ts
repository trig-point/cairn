import type { ExternalRef, Observation, RefreshResult, StoredSnapshot } from "@cairn/contract/tracked-work";
import { parsePullRequestRef } from "@cairn/contract";
import { refKey } from "./tracked-work-keys.ts";
import { BUDGET_REFUSALS } from "./tracked-work-linear-quota.ts";
import { dueOnTick, PR_STATUS_INTERVAL_MS, PR_STATUS_MAX_AGE_MS } from "./tracked-work-limits.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";
import { isClosedByArchive } from "./tracked-work-state.ts";
import { storedRepositoryNames, type RepositoryNames } from "./repository-names.ts";

export function repositoriesOfPulls(pulls: readonly ExternalRef[], names: RepositoryNames): string[] {
  return [...new Set(pulls.flatMap(({ externalId }) => {
    const repository = parsePullRequestRef(externalId)?.repository;
    return repository === undefined ? [] : [names.first(repository).toLowerCase()];
  }))];
}

export function workflowRepositories(store: TrackedWorkStore, projectRef: ExternalRef): string[] {
  const names = storedRepositoryNames(store);
  const members = presentMembers(store.readObservation(projectRef, { role: "membership" }));
  const pulls = members.flatMap((member) => {
    const open = member.category === "started" ? openLinksFor(store, member.issueRef).map(({ prRef }) => prRef) : [];
    if (member.completion === null) return open;
    const links = store.readObservation(member.issueRef, { role: "links", completion: member.completion });
    return "confirmed" in links && links.confirmed?.outcome === "read" ? [...open, ...links.confirmed.snapshot.links.map(({ prRef }) => prRef)] : open;
  });
  return repositoriesOfPulls(pulls, names);
}

/** The limits that stop a link read before it is sent. */
export const OPEN_LINKS_REFUSALS = BUDGET_REFUSALS;

type TicketPrs = readonly Readonly<{ prRef: ExternalRef; row: Observation<"pr-status"> }>[];
export type StartedPrReads = ReadonlyMap<string, TicketPrs>;
/**
 * `latest` is how the newest link read ended. `confirmed` is null until one is answered, and only an empty list there
 * means "no pull request"; its `readAt` gives the age.
 */
export type TicketPrReads = Readonly<{ latest: "unread" | "refused" | "failed" | "absent" | "read"; confirmed: Readonly<{ readAt: string; pullRequests: TicketPrs }> | null }>;

export function presentMembers(membership: Observation<"membership">) {
  const members = "confirmed" in membership && membership.confirmed?.outcome === "read" ? membership.confirmed.snapshot.members : [];
  return members.filter((member) => member.presence === "present");
}

export function startedMembers(membership: Observation<"membership">): ExternalRef[] {
  return presentMembers(membership).filter(({ category }) => category === "started").map(({ issueRef }) => issueRef);
}

/** The one rule for whose pull requests are read, over a project's present members: started first, then ready. */
export function withReadPullRequests<Member extends Readonly<{ issueRef: ExternalRef; category: string }>>(present: readonly Member[], ready: ReadonlySet<string>): Member[] {
  return [...present.filter(({ category }) => category === "started"),
    ...present.filter(({ category, issueRef }) => category !== "started" && ready.has(refKey(issueRef)))];
}

export function membersToRead(membership: Observation<"membership">, ready: ReadonlySet<string>): ExternalRef[] {
  return withReadPullRequests(presentMembers(membership), ready).map(({ issueRef }) => issueRef);
}

export function ticketPrReads(store: TrackedWorkStore, issueRef: ExternalRef,
  statusOf = (prRef: ExternalRef): Observation<"pr-status"> => store.readObservation(prRef, { role: "pr-status" })): TicketPrReads {
  const row = store.readObservation(issueRef, { role: "open-links" });
  if (!("latest" in row)) return { latest: "unread", confirmed: null };
  const { outcome, failure } = row.latest;
  return {
    latest: outcome === "failed" && OPEN_LINKS_REFUSALS.has(failure ?? "") ? "refused" : outcome,
    confirmed: row.confirmed?.outcome !== "read" ? null
      : { readAt: row.confirmed.readAt, pullRequests: row.confirmed.snapshot.links.map(({ prRef }) => ({ prRef, row: statusOf(prRef) })) },
  };
}

export function openLinksFor(store: TrackedWorkStore, issueRef: ExternalRef): StoredSnapshot<"open-links">["links"] {
  const row = store.readObservation(issueRef, { role: "open-links" });
  return "confirmed" in row && row.confirmed?.outcome === "read" ? row.confirmed.snapshot.links : [];
}

export function confirmedPrStatus(row: Observation<"pr-status">) {
  const confirmed = "confirmed" in row && row.confirmed?.outcome === "read" ? row.confirmed : null;
  // An open pull request of an archived repository is not open work. The stored row stays open, so it is read again.
  return confirmed !== null && isClosedByArchive(confirmed.snapshot) ? { ...confirmed, snapshot: { ...confirmed.snapshot, state: "closed" as const } } : confirmed;
}

export function loadStartedPrReads(store: TrackedWorkStore, projects: readonly ExternalRef[]): StartedPrReads {
  const byMember = new Map<string, TicketPrs>();
  const byPr = new Map<string, Observation<"pr-status">>();
  for (const project of projects) {
    for (const issue of startedMembers(store.readObservation(project, { role: "membership" }))) {
      const key = refKey(issue);
      if (byMember.has(key)) continue;
      byMember.set(key, ticketPrReads(store, issue, (prRef) => {
        const prKey = refKey(prRef);
        const row = byPr.get(prKey) ?? store.readObservation(prRef, { role: "pr-status" });
        byPr.set(prKey, row);
        return row;
      }).confirmed?.pullRequests ?? []);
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
  const firstFailureAt = (sameHead && recent ? earlier.snapshot.firstFailureAt : undefined) ?? new Date(tickAt).toISOString();
  const checks = dueOnTick(tickAt, Date.parse(firstFailureAt), PR_STATUS_INTERVAL_MS) ? "failed" : "pending";
  return { ...result, snapshot: { ...snapshot, checks, firstFailureAt } };
}
