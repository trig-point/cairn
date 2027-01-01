import { earlierTasks } from "@cairn/contract/keel";
import { isTriggerWaitsFor, KEEL_NOT_FOUND, scopeKey, type KeelNote, type Observation, type StoredSnapshot, type TrackedItem } from "@cairn/contract/tracked-work";
import { isOpen, keelLinkUnreadable, keelSourceOf, newestConfirmed, issueKeyOf, refKey, waitsAfterMerge, type IssueKey, type ItemEvidence, type ResolvedTask, type ResolvePlan } from "./tracked-work-state.ts";
import type { BlockerState } from "./tracked-work-readiness.ts";

type KeelEvidence = Pick<ItemEvidence, "project" | "keel">;

/** The stored read of the item's current keel source: unread when none landed yet, undefined when the item has no source. */
export function keelObservation(item: TrackedItem, evidence: KeelEvidence): Observation<"keel"> | undefined {
  const source = keelSourceOf(item, newestConfirmed(evidence.project));
  if (!source) return undefined;
  const wanted = scopeKey({ role: "keel", ...source });
  return evidence.keel?.find((row) => scopeKey(row.scope) === wanted) ?? { outcome: "unread" };
}

/** A reply without an error said there is no such file at the ref. That is an answer, also after the file was read before. */
export const isPlanMissing = (keel: Observation<"keel"> | undefined): boolean =>
  keel !== undefined && "latest" in keel && keel.latest.outcome === "failed" && keel.latest.failure === KEEL_NOT_FOUND;

/** The last accepted keel of the item's current source; a failed attempt leaves it in place, a missing file does not. */
export function keelSnapshot(item: TrackedItem, evidence: KeelEvidence): StoredSnapshot<"keel"> | null {
  const observation = keelObservation(item, evidence);
  return !isPlanMissing(observation) && observation !== undefined && "latest" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot : null;
}

/**
 * How far a keel read may trail the membership read it is checked against. A poll reads the keel just after
 * membership, so a healthy pair is never apart by this much; only a membership follow-up or a skipped keel read is.
 */
export const KEEL_BEHIND_MEMBERSHIP_MS = 15 * 60_000;

export type KeelCheckInput = Readonly<{
  keel: Observation<"keel">;
  waiting?: readonly string[];
  membership: Observation<"membership">;
  /** Epoch milliseconds the page is evaluated at. */
  now: number;
  /** The connection's stale limit for both reads; null never makes them stale. */
  staleAfterMs: number | null;
  /** Whether the newest read that knows a link's blocker (by issue ID) shows it open, and its current key. */
  blockerState: BlockerState;
  /** The plan's tickets that another tracked project holds, by issue, each with that project's membership read. */
  resolved?: ReadonlyMap<IssueKey, Readonly<{ member: Present; membership: Observation<"membership">; staleAfterMs?: number | null }>>;
  /** The issues of members that another project's keel names. */
  namedElsewhere?: ReadonlySet<IssueKey>;
  resolve: ResolvePlan;
}>;

type Present = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Unavailable = Extract<KeelNote, { code: "keel-check-unavailable" }>;

export function membersOutsidePlan(tasks: readonly ResolvedTask[], present: readonly Present[], namedElsewhere?: () => ReadonlySet<IssueKey> | undefined, onBlocker?: (member: Present) => void): Present[] {
  const covered = new Set(tasks.flatMap(({ issue }) => issue === null ? [] : [refKey(issue)]));
  const byRef = new Map(present.map((member) => [refKey(member.issueRef), member]));
  const pending = [...covered].filter((key) => { const member = byRef.get(key); return member !== undefined && isOpen(member.category); });
  for (let index = 0; index < pending.length; index += 1) {
    const member = byRef.get(pending[index]!);
    for (const blocker of member?.blockedBy ?? []) {
      const key = refKey(blocker.issueRef);
      const own = byRef.get(key);
      if (own === undefined || !isOpen(own.category) || covered.has(key)) continue;
      covered.add(key);
      pending.push(key);
      if (own.category !== "backlog") onBlocker?.(own);
    }
  }
  const candidates = present.filter(({ category, issueRef }) => isOpen(category) && category !== "backlog" && !covered.has(refKey(issueRef)));
  const elsewhere = candidates.length === 0 ? undefined : namedElsewhere?.();
  return elsewhere === undefined ? candidates : candidates.filter(({ issueRef }) => !elsewhere.has(issueKeyOf(issueRef)));
}

/**
 * Compares a project's keel with its Linear membership. It runs only when both reads are current; otherwise it returns
 * one `keel-check-unavailable` per failing read, never an empty list. Notes describe the keel and never feed the status.
 */
export function checkKeel(input: KeelCheckInput): KeelNote[] {
  const reads = currentKeelReads(input);
  return reads.kind === "current" ? compare(input.resolve(reads.keel, reads.present).tasks, reads.present, input) : [...reads.notes];
}

export type CurrentKeelReads =
  | Readonly<{ kind: "current"; keel: StoredSnapshot<"keel">; present: readonly Present[] }>
  | Readonly<{ kind: "unavailable"; notes: readonly Unavailable[] }>;

export function currentKeelSnapshot(keel: Observation<"keel">, clock: Pick<KeelCheckInput, "now" | "staleAfterMs">): StoredSnapshot<"keel"> | null {
  return unavailableRead("keel", keel, clock) === null ? confirmedRead(keel)?.snapshot ?? null : null;
}

/**
 * The keel and membership when both reads are confirmed, have not failed, are within the stale limit, and the keel is
 * not behind membership; otherwise one `keel-check-unavailable` per failing read. Anything that acts on the keel checks this first.
 */
export function currentKeelReads(input: Pick<KeelCheckInput, "keel" | "membership" | "now" | "staleAfterMs">): CurrentKeelReads {
  const unavailable = [unavailableRead("keel", input.keel, input), unavailableRead("membership", input.membership, input)]
    .filter((note): note is Unavailable => note !== null);
  if (unavailable.length > 0) return { kind: "unavailable", notes: unavailable };
  const keel = confirmedRead(input.keel)!;
  const membership = confirmedRead(input.membership)!;
  if (Date.parse(membership.readAt) - Date.parse(keel.readAt) > KEEL_BEHIND_MEMBERSHIP_MS) {
    return { kind: "unavailable", notes: [{ code: "keel-check-unavailable", read: "keel", reason: "behind-membership", failure: null }] };
  }
  const present = membership.snapshot.members.filter((member): member is Present => member.presence === "present");
  return { kind: "current", keel: keel.snapshot, present };
}

/** `currentKeelReads` for judging tickets: a missing plan file is a current plan with no task. The keel notices keep their own reading. */
export function planReads(input: Parameters<typeof currentKeelReads>[0]): ReturnType<typeof currentKeelReads> {
  const { keel, membership, now, staleAfterMs } = input;
  if (!isPlanMissing(keel) || !("latest" in keel)) return currentKeelReads(input);
  const members = confirmedRead(membership);
  const readAt = Math.min(Date.parse(keel.latest.readAt), members === null ? -Infinity : Date.parse(members.readAt));
  if (members === null || "latest" in membership && membership.latest.outcome === "failed" || staleAfterMs !== null && now - readAt > staleAfterMs) return currentKeelReads(input);
  return { kind: "current", keel: { sections: [], tasks: [] }, present: members.snapshot.members.filter((member): member is Present => member.presence === "present") };
}

function confirmedRead<Role extends "keel" | "membership">(observation: Observation<Role>) {
  return "latest" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed : null;
}

function unavailableRead(read: Unavailable["read"], observation: Observation<"keel" | "membership">, { now, staleAfterMs }: Pick<KeelCheckInput, "now" | "staleAfterMs">): Unavailable | null {
  const note = (reason: Unavailable["reason"], failure: string | null = null): Unavailable => ({ code: "keel-check-unavailable", read, reason, failure });
  if (!("latest" in observation)) return note("unread");
  // A source that failed from its first read has nothing confirmed, and its failure is the only reason there is.
  if (observation.latest.outcome === "failed") return note("failed", observation.latest.failure);
  if (observation.confirmed === null) return note("unread");
  if (observation.confirmed.outcome === "absent") return note("absent");
  if (staleAfterMs !== null && now - Date.parse(observation.confirmed.readAt) > staleAfterMs) return note("stale");
  return null;
}

function compare(tasks: readonly ResolvedTask[], present: readonly Present[], input: KeelCheckInput): KeelNote[] {
  const { resolved, namedElsewhere } = input;
  const byRef = new Map(present.map((member) => [refKey(member.issueRef), member]));
  const taskOfIssue = new Map(tasks.flatMap(({ task, issue, doubled }) => issue === null || doubled ? [] : [[refKey(issue), task] as const]));
  // A plan name nobody has asked Linear for yet may still be the one a blocker carries.
  const unresolved = new Map(tasks.flatMap(({ task, name, issue }) => name === null || issue !== null ? [] : [[name.toUpperCase(), task] as const]));
  const dependsOn = (later: string, earlier: string) => earlierTasks(tasks, later).some(({ task }) => task === earlier);
  const readAt = (membership: Observation<"membership">) => Date.parse(confirmedRead(membership)!.readAt);
  const ownReadAt = readAt(input.membership);
  // The plan owns its dependencies, so one that only the plan has is no disagreement.
  const dependencyNotes = (task: string, member: Present, membership: Observation<"membership">, staleAfterMs = input.staleAfterMs): KeelNote[] => {
    if (!isOpen(member.category) || unavailableRead("membership", membership, { now: input.now, staleAfterMs }) !== null) return [];
    const linkReadAt = readAt(membership);
    return member.blockedBy.flatMap((link): KeelNote[] => {
      // The newest read that knows the blocker decides whether it is open and what key it has now.
      const own = ownReadAt >= linkReadAt ? byRef.get(refKey(link.issueRef)) : undefined;
      const state = input.blockerState(own ?? link, own === undefined ? linkReadAt : ownReadAt);
      const blocker = taskOfIssue.get(refKey(link.issueRef)) ?? unresolved.get(state.identifier.toUpperCase()) ?? unresolved.get(link.identifier.toUpperCase());
      if (blocker === undefined || !state.open || dependsOn(task, blocker)) return [];
      return [{ code: "dependency-disagrees", task, ticket: member.identifier, blocker: state.identifier, planHasReverse: dependsOn(blocker, task) }];
    });
  };
  const waitNotes = (task: ResolvedTask, member: Present, membership: Observation<"membership">, staleAfterMs = input.staleAfterMs): KeelNote[] =>
    !task.checked && isOpen(member.category) && task.waitsFor === undefined && member.descriptionWait != null
    && unavailableRead("membership", membership, { now: input.now, staleAfterMs }) === null
      ? [{ code: "wait-missing-from-keel", task: task.task, issueRef: member.issueRef, ticket: member.identifier,
        ...(member.descriptionWaitKind === "trigger" || (member.descriptionWaitKind === undefined && isTriggerWaitsFor(member.descriptionWait)) ? { trigger: true } : {}) }] : [];
  const notes = tasks.flatMap((task): KeelNote[] => {
    if (task.name === null) return task.checked || task.noPr !== null || task.waitsFor !== undefined ? [] : [{ code: "task-without-ticket", task: task.task }];
    if (task.doubled) return [];
    const member = task.issue === null ? undefined : byRef.get(refKey(task.issue));
    const held = task.issue === null ? undefined : resolved?.get(issueKeyOf(task.issue));
    if (member === undefined) return held === undefined ? [{ code: "keel-ticket-not-member", task: task.task, ticket: task.name }]
      : [...waitNotes(task, held.member, held.membership, held.staleAfterMs), ...dependencyNotes(task.task, held.member, held.membership, held.staleAfterMs)];
    const stateNote: KeelNote[] = stateDisagrees(task, member, input.waiting ?? []) ? [{ code: "task-state-disagrees", task: task.task, issueRef: member.issueRef, checked: task.checked }] : [];
    return [...stateNote, ...waitNotes(task, member, input.membership), ...dependencyNotes(task.task, member, input.membership)];
  });
  const unkeeled = membersOutsidePlan(tasks, present, () => namedElsewhere).filter(({ category }) => category !== "triage");
  return [...notes, ...unkeeled.map((member): KeelNote => ({ code: "ticket-not-in-keel", issueRef: member.issueRef }))];
}

/** A ticked task agrees only with a Done ticket and an open task only with an open one; a canceled ticket never agrees. */
function stateDisagrees(task: ResolvedTask, member: Present, waiting: readonly string[]): boolean {
  if (waitsAfterMerge(member, waiting)) return false;
  return member.category === "canceled" || task.checked !== (member.category === "completed");
}

/** A project has a plan once it points at one, whether or not the plan has been read. */
export const hasPlan = (item: TrackedItem, evidence: Pick<ItemEvidence, "project" | "keel">): boolean => {
  const project = newestConfirmed(evidence.project);
  return Boolean(keelSourceOf(item, project)) || keelLinkUnreadable(item, project) || keelSnapshot(item, evidence) !== null;
};
