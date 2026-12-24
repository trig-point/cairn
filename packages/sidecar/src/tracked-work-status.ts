import type { DerivePolicy, DerivedResult, ExternalRef, Observation, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import type { NotReportingReason, ProjectStatus } from "@cairn/contract/tracked-work-page";
import { confirmedMembers, type Attention } from "./tracked-work-attention.ts";
import { keelObservation } from "./tracked-work-keel-notes.ts";
import { requestKey } from "./tracked-work-keys.ts";
import { PR_STATUS_MAX_AGE_MS } from "./tracked-work-limits.ts";
import type { OutsideEntries } from "./tracked-work-outside-tickets.ts";
import type { FleetReading } from "./tracked-work-owners.ts";
import { confirmedPrStatus, type StartedPrReads } from "./tracked-work-pr-status.ts";
import { isOpen, isReviewState, newestConfirmed, refKey, type ItemEvidence } from "./tracked-work-state.ts";
import type { LostAttempt } from "./tracked-work-store.ts";

/** How long after a host start a machine that is not connected may still be on its way back. */
export const HOST_START_MS = 5 * 60_000;

/** A machine that is switched off holds nothing back: its lanes do not run. After a host start it reads never-connected. */
const NOT_CONNECTED: ReadonlySet<NotReportingReason> = new Set(["offline", "never-connected"]);

type Member = NonNullable<ReturnType<typeof confirmedMembers>>[number];
type Blocker = Member["blockedBy"][number];
/** Whether a read newer than `since` (epoch milliseconds) shows a ticket outside these members as closed. */
export type ClosedSince = (blocker: Blocker, since: number) => boolean;

export type StatusInput = Readonly<{
  item: TrackedItem;
  evidence: ItemEvidence;
  result: DerivedResult;
  /** The lanes' own row states, before an open ask overrides them. */
  assignments: Attention["assignments"];
  /** The blocked count of the In progress word. */
  blocked: number;
  /** The tickets an open ask names, by `refKey`; empty for a reader who may not see asks. */
  asked: ReadonlySet<string>;
  needYou: number;
  now: number;
  staleAfterMs: number | null;
  policy: DerivePolicy;
  fleet: FleetReading | undefined;
  hostStarting: boolean;
  lostAttempts: ReadonlyMap<string, LostAttempt> | undefined;
  pullRequestsOf: ((issueRef: ExternalRef) => ReturnType<StartedPrReads["get"]>) | undefined;
  closedSince: ClosedSince;
}>;

/** The project's status for the page, the summary and the command line. Review is a row state, so it reads In progress. */
export function projectStatus(input: StatusInput): ProjectStatus {
  const { result, needYou, blocked, assignments } = input;
  const needs = needYou === 0 ? {} : { needYou };
  switch (result.state) {
    case "abandoned":
    case "not-read-yet":
    case "done":
      return { word: result.state };
    case "missing":
      return { word: "missing", reason: missingReason(result.decidedAtStep, input.evidence) };
    case "not-started":
      return assignments.some(({ claim }) => claim.rowState === "working" || claim.rowState === "waiting-on-run")
        ? { word: "in-progress", blocked, needYou } : { word: "not-started", ...needs };
    case "in-progress":
    case "in-review": {
      const notConnected = canJudge(input) ? silentMachines(input) : null;
      const reason = notConnected === null ? null : blockedReason(input);
      return notConnected === null || reason === null ? { word: "in-progress", blocked, needYou }
        : { word: "blocked", reason, ...needs, ...(notConnected.length === 0 ? {} : { notConnected }) };
    }
  }
}

function missingReason(step: DerivedResult["decidedAtStep"], evidence: ItemEvidence): string {
  if (step === 5) return "Linked PR not found";
  if (step === 4) return "Ticket not found";
  const projectGone = newestConfirmed(evidence.project)?.outcome === "absent" || newestConfirmed(evidence.membership)?.outcome === "absent";
  return projectGone ? "Project not found" : "Ticket not found";
}

/** Only a fresh read of the tickets can say that nothing moves, and a finished ticket's open pull request still can. */
function canJudge(input: StatusInput): boolean {
  const { membership: [membership], merges } = input.evidence;
  return isFresh(input, membership) && finishedTried(input) && !merges.some(({ rows }) => rows.some(({ confirmed }) => confirmed?.snapshot?.state === "open"));
}

/**
 * Whether each finished ticket's links and their pull requests were asked for. A failed try counts, and a pull request nobody
 * asks for is waited for one refresh interval at most: from the finish, or from the read that first showed its link.
 */
function finishedTried({ evidence, now, policy }: StatusInput): boolean {
  const linkRows = new Map(evidence.links.flatMap(({ subject, rows }) => rows.map((row) => [requestKey({ role: "links", subject, scope: row.scope }), row] as const)));
  const tried = new Set(evidence.merges.flatMap(({ subject, rows }) => rows.map(({ scope }) => requestKey({ role: "merge", subject, scope }))));
  const recent = (at: string) => now - Date.parse(at) <= policy.refreshIntervalMs.membership;
  return (confirmedMembers(evidence) ?? []).every(({ issueRef, completion }) => {
    if (completion === null) return true;
    const row = linkRows.get(requestKey({ role: "links", subject: issueRef, scope: { role: "links", completion } }));
    if (row?.confirmed?.outcome !== "read") return row !== undefined;
    const { sequence, readAt, snapshot } = row.confirmed;
    return snapshot.links.every(({ prRef, linkGeneration }) => tried.has(requestKey({ role: "merge", subject: prRef, scope: { role: "merge", memberRef: issueRef, completion, linkGeneration } }))
      || !(recent(completion.startedAt) || (sequence === linkGeneration && recent(readAt))));
  });
}

/** Confirmed, within the connection's stale limit, with no later attempt that failed or was lost to a busy store. */
function isFresh({ item, now, staleAfterMs, lostAttempts }: StatusInput, read: Observation<"membership" | "keel"> | undefined): boolean {
  if (read === undefined || !("latest" in read) || read.latest.outcome === "failed" || read.confirmed?.outcome !== "read") return false;
  if (lostAttempts?.has(requestKey({ role: read.scope.role, subject: item.projectRef, scope: read.scope })) === true) return false;
  return staleAfterMs === null || now - Date.parse(read.confirmed.readAt) <= staleAfterMs;
}

/** The names of the machines that are not connected; null while a machine may run a lane this read cannot see. */
function silentMachines({ fleet, hostStarting }: StatusInput): string[] | null {
  if (fleet === undefined) return null;
  const silent = [...fleet.notReporting.values()];
  if (silent.some(({ reason }) => !NOT_CONNECTED.has(reason)) || (hostStarting && silent.length > 0)) return null;
  return silent.map(({ machine }) => machine).sort();
}

type Hold = Readonly<{ kind: "ask" }> | Readonly<{ kind: "blockers"; blockers: readonly Blocker[] }> | Readonly<{ kind: "event"; event: string }>;

/** What holds the project when no open ticket can move, or null when one can. */
function blockedReason(input: StatusInput): string | null {
  const open = new Map((confirmedMembers(input.evidence) ?? []).filter(({ category }) => isOpen(category)).sort(byKey).map((member) => [refKey(member.issueRef), member]));
  const holdOf = holdReader(input);
  const holds = new Map<string, Hold>();
  for (const [key, member] of open) {
    const hold = holdOf(member);
    if (hold === null) return null;
    holds.set(key, hold);
  }
  if (holds.size === 0) return null;
  const all = [...holds.values()];
  const blocker = decidingBlocker(holds)?.identifier;
  const event = all.find((hold) => hold.kind === "event")?.event;
  if (all.some(({ kind }) => kind === "ask")) {
    return blocker !== undefined ? `Waiting on you, and on ${blocker}` : event !== undefined ? "Waiting on you and an outside event" : "Waiting on you";
  }
  return blocker !== undefined ? `Waits for ${blocker}` : `Waits for: ${event}`;
}

/** What holds one open ticket, or null when it can move. A lane's question does neither: its orchestrator may answer it. */
function holdReader(input: StatusInput): (member: Member) => Hold | null {
  const { item, evidence, assignments, asked, now, policy, pullRequestsOf, closedSince } = input;
  const moving = new Set(assignments.filter(({ claim: { rowState } }) => rowState === "working" || rowState === "waiting-on-run" || rowState === "unknown").map(({ issueRef }) => refKey(issueRef)));
  const members = new Map((confirmedMembers(evidence) ?? []).map((member) => [refKey(member.issueRef), member]));
  const readAt = Date.parse(newestConfirmed(evidence.membership)!.readAt);
  const plan = keelObservation(item, evidence);
  const tasks: StoredSnapshot<"keel">["tasks"] = plan !== undefined && "latest" in plan && isFresh(input, plan) ? plan.confirmed?.snapshot?.tasks ?? [] : [];
  const events = new Map(tasks.flatMap(({ ticket, waitsFor }) => (ticket === null || waitsFor === undefined ? [] : [[ticket.toUpperCase(), waitsFor] as const])));
  // Only a started ticket's pull requests are always read, so there an old answer means a failing read, not a forgotten one.
  const counts = ({ category }: Member, status: ReturnType<typeof confirmedPrStatus>) =>
    status?.snapshot.state === "open" && (category === "started" || now - Date.parse(status.readAt) <= PR_STATUS_MAX_AGE_MS);
  return (member) => {
    const key = refKey(member.issueRef);
    if (moving.has(key)) return null;
    if (asked.has(key)) return { kind: "ask" };
    if (isReviewState(policy, member.teamId, member.workflowStateId, member.workflowStateName)) return null;
    if (pullRequestsOf?.(member.issueRef)?.some(({ row }) => counts(member, confirmedPrStatus(row))) === true) return null;
    const blockers = member.blockedBy.filter((blocker) => {
      const here = members.get(refKey(blocker.issueRef));
      return here !== undefined ? isOpen(here.category) : isOpen(blocker.category) && !closedSince(blocker, readAt);
    });
    if (blockers.length > 0) return { kind: "blockers", blockers };
    const event = member.category === "started" ? undefined : events.get(member.identifier.toUpperCase());
    return event === undefined ? null : { kind: "event", event };
  };
}

/**
 * The blocker at the end of the chains: one outside the project, else one in a circle. A chain that ends at an ask or
 * an event has none, since that ticket's own hold is the answer.
 */
function decidingBlocker(holds: ReadonlyMap<string, Hold>): Blocker | undefined {
  const chains = [...holds].flatMap(([key, hold]) => (hold.kind === "blockers" ? [{ key, blockers: hold.blockers }] : []));
  const outside = chains.flatMap(({ blockers }) => blockers.filter(({ issueRef }) => !holds.has(refKey(issueRef))));
  if (outside.length > 0) return outside.sort(byKey)[0];
  const explained = new Set([...holds].filter(([, { kind }]) => kind !== "blockers").map(([key]) => key));
  const reaches = ({ key, blockers }: (typeof chains)[number]) => !explained.has(key) && blockers.some(({ issueRef }) => explained.has(refKey(issueRef)));
  for (let next = chains.find(reaches); next !== undefined; next = chains.find(reaches)) explained.add(next.key);
  return chains.filter(({ key }) => !explained.has(key)).flatMap(({ blockers }) => blockers).sort(byKey)[0];
}

const keyOrder = new Intl.Collator("en", { numeric: true });
const byKey = (left: Pick<Member, "identifier">, right: Pick<Member, "identifier">): number => keyOrder.compare(left.identifier, right.identifier);

/** Looks a blocker up in every tracked project's members, the newest read deciding, then in the host's reads of outside tickets. */
export function closedSinceReader(items: readonly Readonly<{ evidence: ItemEvidence }>[], outsideTickets: ((connectionId: string) => OutsideEntries) | undefined): ClosedSince {
  let tracked: Map<string, Readonly<{ readAt: number; member: Member }>> | undefined;
  const outside = new Map<string, OutsideEntries>();
  const readTracked = () => {
    const newest: NonNullable<typeof tracked> = new Map();
    for (const { evidence } of items) {
      const members = confirmedMembers(evidence) ?? [];
      const readAt = Date.parse(newestConfirmed(evidence.membership)?.readAt ?? "");
      for (const member of members) if (readAt > (newest.get(refKey(member.issueRef))?.readAt ?? -Infinity)) newest.set(refKey(member.issueRef), { readAt, member });
    }
    return newest;
  };
  return ({ issueRef, identifier }, since) => {
    tracked ??= readTracked();
    const held = tracked.get(refKey(issueRef));
    if (held !== undefined && held.readAt > since) return !isOpen(held.member.category);
    const entries: OutsideEntries = outside.get(issueRef.connectionId) ?? outsideTickets?.(issueRef.connectionId) ?? new Map<string, never>();
    outside.set(issueRef.connectionId, entries);
    const answer = entries.get(identifier.toUpperCase())?.answer ?? null;
    return answer !== null && answer.ticket !== null && Date.parse(answer.readAt) > since && !isOpen(answer.ticket.category);
  };
}
