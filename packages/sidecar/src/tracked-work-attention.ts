import type { ExternalRef, StoredSnapshot } from "@cairn/contract/tracked-work";
import type { RailEntry, RowState } from "@cairn/contract/tracked-work-page";
import type { BlockerState } from "./tracked-work-readiness.ts";
import { isOpen, isReviewState, newestConfirmed, resolvePostMerge, waitsAfterMerge, refKey, type DeriveInput } from "./tracked-work-state.ts";

type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Transition = Member["transitions"][number];

type Staleness = RailEntry["staleness"];
type AgentRef = NonNullable<RailEntry["orchestrator"]>;

/**
 * A current lane assignment from the host fleet feed. `ticketKey` must be the member's full key on the member's own
 * connection; a bare number, a lane that is not live or a key on another connection names no owner.
 */
export type AssignmentClaim = Readonly<{
  lane: AgentRef;
  orchestrator: AgentRef | null;
  connectionId: string;
  ticketKey: string;
  live: boolean;
  startedAt: string | null;
  rowState: RowState;
}>;

/** With several current claims the latest start wins and the rest are listed, so a disagreement stays visible. */
type Owner =
  | Readonly<{ kind: "unowned" }>
  | Readonly<{ kind: "lane"; lane: AgentRef; orchestrator: AgentRef | null; otherClaims: readonly AgentRef[] }>;

type Assignment = Readonly<{ issueRef: ExternalRef; claim: AssignmentClaim }>;

type BlockedMember = Readonly<{ issueRef: ExternalRef; identifier: string; blockedBy: Member["blockedBy"] }>;
type NextStep = Readonly<{ issueRef: ExternalRef; identifier: string; owner: Owner }>;

/** The reducer's input plus the tier windows and lane claims; the reducer never reads these, so they cannot change the state. */
export type AttentionInput = DeriveInput & Readonly<{
  neglectWindowMs: ReadonlyMap<string, number>;
  claims: readonly AssignmentClaim[];
  blockerState?: BlockerState;
}>;

export type Attention = Readonly<{
  staleness: Staleness;
  /** Null until a membership read is confirmed, and once a read confirms the project or membership gone. */
  work: Readonly<{ blocked: readonly BlockedMember[]; nextStep: NextStep | null }> | null;
  /** Every open member's current claims in `ownerOf` order. */
  assignments: readonly Assignment[];
  /** Distinct open-ticket lanes, and the orchestrator holding the most lanes. */
  lanes: Readonly<{ inUse: number; orchestrator: AgentRef | null }>;
}>;

/** Staleness, blocked members and the next step with its owner, from the same stored rows the reducer reads. */
export function deriveAttention(input: AttentionInput): Attention {
  const assignments = assignmentsOf(input);
  return { staleness: staleness(input), work: work(input), assignments, lanes: lanesOf(assignments, input) };
}

function staleness({ item, evidence, evaluatedAt, policy, neglectWindowMs }: AttentionInput): Staleness {
  const events = [...memberEvents(evidence.membership, policy), ...mergeEvents(evidence.merges)];
  const latest = events.length === 0 ? null : Math.max(...events);
  const anchorMs = latest ?? Date.parse(item.registeredAt);
  const windowMs = neglectWindowMs.get(item.tier);
  const status = windowMs === undefined ? "tier-not-configured" : evaluatedAt - anchorMs > windowMs ? "stale" : "fresh";
  return { status, anchor: latest === null ? "registration" : "progress", anchorAt: new Date(anchorMs).toISOString() };
}

/** The last good snapshot survives failed reads and confirmed absence, and retained history survives accepted reads that drop history. */
function memberEvents(rows: DeriveInput["evidence"]["membership"], policy: DeriveInput["policy"]): number[] {
  let newest: (typeof rows)[number]["lastGood"] = null;
  for (const { lastGood } of rows) if (lastGood !== null && (newest === null || lastGood.sequence > newest.sequence)) newest = lastGood;
  const members = (newest?.snapshot.members ?? []).filter((member): member is Member => member.presence === "present");
  return members.flatMap((member) => [
    ...[...member.transitions, ...member.retainedHistory?.transitions ?? []]
      .filter((transition) => isProgress(transition, (stateId, stateName) => isReviewState(policy, member.teamId, stateId, stateName ?? null))).map((transition) => transition.changedAt),
    ...[member.completedAt, member.retainedHistory?.completedAt ?? null].filter((at) => at !== null),
  ]).map((at) => Date.parse(at));
}

function isProgress(transition: Transition, isReview: (stateId: string, stateName: string | null | undefined) => boolean): boolean {
  const { fromCategory, toCategory } = transition;
  if (toCategory === "canceled") return false;
  if (toCategory === "completed") return fromCategory !== "completed";
  if (fromCategory === "completed" || fromCategory === "canceled") return true;
  if (toCategory === "started" && fromCategory !== "started") return true;
  return isReview(transition.toStateId, transition.toStateName)
    && (transition.fromStateId === null || !isReview(transition.fromStateId, transition.fromStateName));
}

/** A merged result's source change time is its merge time, taken once per PR across its member rows. */
function mergeEvents(merges: DeriveInput["evidence"]["merges"]): number[] {
  return merges.flatMap(({ rows }) => {
    const times = rows.flatMap((row) => [row.confirmed, row.lastGood])
      .flatMap((result) => result?.snapshot?.state === "merged" && result.sourceChangedAt !== null ? [Date.parse(result.sourceChangedAt)] : []);
    return times.length === 0 ? [] : [Math.min(...times)];
  });
}

/** The present members of the newest confirmed membership read, or null while the project or its membership is not confirmed. */
export function confirmedMembers(evidence: Pick<DeriveInput["evidence"], "project" | "membership">): Member[] | null {
  if (newestConfirmed(evidence.project)?.outcome === "absent") return null;
  const membership = newestConfirmed(evidence.membership);
  if (membership === null || membership.outcome !== "read") return null;
  return membership.snapshot.members.filter((member): member is Member => member.presence === "present");
}

/** `nextStep` is the priority rule, which only a project without a plan shows. */
function work({ item, evidence, claims, blockerState }: AttentionInput): Attention["work"] {
  const members = confirmedMembers(evidence);
  if (members === null) return null;
  const readAt = Date.parse(newestConfirmed(evidence.membership)?.readAt ?? "");
  const byRef = new Map(members.map((member) => [refKey(member.issueRef), member]));
  const open = members.filter((member) => isOpen(member.category));
  const { waiting } = resolvePostMerge(item, evidence);
  const blocked = members.filter((member) => isOpen(member.category) || waitsAfterMerge(member, waiting)).sort(byIdentifier).flatMap((member): BlockedMember[] => {
    const blockers = member.blockedBy.flatMap((blocker) => {
      if (blockerState === undefined) return isOpen(blocker.category) ? [blocker] : [];
      const state = blockerState(byRef.get(refKey(blocker.issueRef)) ?? blocker, readAt);
      return state.open ? [{ ...blocker, identifier: state.identifier, category: state.category }] : [];
    });
    return blockers.length === 0 ? [] : [{ issueRef: member.issueRef, identifier: member.identifier, blockedBy: blockers }];
  });
  const [next] = [...open].sort((left, right) => (left.priorityRank ?? Infinity) - (right.priorityRank ?? Infinity) || byIdentifier(left, right));
  return { blocked, nextStep: next === undefined ? null : { issueRef: next.issueRef, identifier: next.identifier, owner: ownerOf(next, claims) } };
}

function assignmentsOf({ item, evidence, claims }: AttentionInput, openOnly = true): Assignment[] {
  const { waiting } = resolvePostMerge(item, evidence);
  return (confirmedMembers(evidence) ?? []).filter((member) => !openOnly || isOpen(member.category) || waitsAfterMerge(member, waiting))
    .flatMap((member) => claimsOn(member, claims).map((claim) => ({ issueRef: member.issueRef, claim })));
}

/** Count open lanes; use finished lanes for the orchestrator when no open lane has one. */
function lanesOf(assignments: readonly Assignment[], input: AttentionInput): Attention["lanes"] {
  const lanes = new Map<string, AssignmentClaim>();
  const inUse = new Set(assignments.map(({ claim }) => laneKey(claim.lane))).size;
  const candidates = assignments.some(({ claim }) => claim.orchestrator !== null) ? assignments
    : assignmentsOf(input, false).filter(({ claim }) => claim.orchestrator !== null);
  for (const { claim } of candidates) if (!lanes.has(laneKey(claim.lane))) lanes.set(laneKey(claim.lane), claim);
  const held = new Map<string, number>();
  for (const { orchestrator } of lanes.values()) if (orchestrator !== null) held.set(laneKey(orchestrator), (held.get(laneKey(orchestrator)) ?? 0) + 1);
  const [leading] = [...lanes.values()].filter((claim) => claim.orchestrator !== null)
    .sort((left, right) => held.get(laneKey(right.orchestrator!))! - held.get(laneKey(left.orchestrator!))! || compareClaims(left, right));
  return { inUse, orchestrator: leading?.orchestrator ?? null };
}

/** A claim must name the member's full identifier on its connection, so a bare number never matches. */
function claimsOn(member: Member, claims: readonly AssignmentClaim[]): AssignmentClaim[] {
  const key = member.identifier.toUpperCase();
  return claims.filter((claim) => claim.live && claim.connectionId === member.issueRef.connectionId && claim.ticketKey.toUpperCase() === key).sort(compareClaims);
}

function ownerOf(member: Member, claims: readonly AssignmentClaim[]): Owner {
  const [chosen, ...others] = claimsOn(member, claims);
  if (chosen === undefined) return { kind: "unowned" };
  return { kind: "lane", lane: chosen.lane, orchestrator: chosen.orchestrator, otherClaims: others.map((claim) => claim.lane) };
}

/** Latest start first, then stable identity text, so equal starts never reorder between reads. */
function compareClaims(left: AssignmentClaim, right: AssignmentClaim): number {
  const started = (claim: AssignmentClaim) => (claim.startedAt === null ? -Infinity : Date.parse(claim.startedAt));
  return started(right) - started(left) || compareText(claimKey(left), claimKey(right));
}

const laneKey = (lane: AgentRef): string => JSON.stringify([lane.node, lane.agentId]);
const claimKey = (claim: AssignmentClaim): string => JSON.stringify([laneKey(claim.lane), claim.orchestrator === null ? "" : laneKey(claim.orchestrator)]);
const byIdentifier = (left: Member, right: Member): number => compareText(left.identifier, right.identifier) || compareText(refKey(left.issueRef), refKey(right.issueRef));
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
