import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { storedRepositoryNames } from "./repository-names.ts";
import type { MoveTicketRead, TrackerDriver } from "./tracked-work-drivers.ts";
import type { GitHubMergeReader } from "./tracked-work-github.ts";
import { openLinksFor, presentMembers } from "./tracked-work-pr-status.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { decideMergeMove, refKey, resolvePostMerge } from "./tracked-work-state.ts";
import type { TicketMove, TicketMoveState, TrackedWorkStore } from "./tracked-work-store.ts";

type Move = Omit<TicketMove, "state"> & Readonly<{ addresses: readonly string[] }>;
type MoveContext = Readonly<{ store: TrackedWorkStore; item: TrackedItem; driver: TrackerDriver; github: Pick<GitHubMergeReader, "readMerges">;
  signal: AbortSignal; workflowAfter: number; now: () => Date; named?: ReadonlySet<string> }>;
type Candidate = Readonly<{ issueRef: ExternalRef; identifier: string; prRef: ExternalRef; addresses?: readonly string[] | undefined; merge?: StoredSnapshot<"merge">; at?: string }>;
type Member = ReturnType<typeof presentMembers>[number];
type ActiveMove = Exclude<TicketMoveState, { kind: "settled" }>;
type SentMove = Extract<ActiveMove, { targetId: string }>;
type Decision = Readonly<{ kind: "wait" }> | Readonly<{ kind: "save"; state: TicketMoveState }> | Readonly<{ kind: "send"; state: SentMove }>;
type Transport = Readonly<{
  read: NonNullable<TrackerDriver["readMoveTicket"]>; write: NonNullable<TrackerDriver["writeMoveTicket"]>;
}>;

const HISTORY_WAIT_INTERVALS = 2;
const UNCONFIRMED = "status update could not be confirmed";

function completedCandidates(store: TrackedWorkStore, member: Member): Candidate[] {
  const { issueRef, completion } = member;
  if (completion === null) return [];
  const links = store.readObservation(issueRef, { role: "links", completion });
  if (!("latest" in links) || links.latest.outcome !== "read") return [];
  return (links.confirmed?.snapshot?.links ?? []).flatMap((link) => {
    const row = store.readObservation(link.prRef, { role: "merge", memberRef: issueRef, completion, linkGeneration: link.linkGeneration });
    return "latest" in row && row.latest.outcome === "read" && row.confirmed?.snapshot && row.confirmed.sourceChangedAt !== null
      ? [{ ...member, ...link, merge: row.confirmed.snapshot, at: row.confirmed.sourceChangedAt }] : [];
  });
}

function openCandidates(store: TrackedWorkStore, member: Member, since: number, signalled: boolean): Candidate[] {
  const { issueRef } = member;
  return openLinksFor(store, issueRef).flatMap((link) => {
    if (store.ticketMoveState({ issue: issueRef, trigger: "merge", pullRequest: link.prRef })?.kind === "settled") return [];
    const status = store.readObservation(link.prRef, { role: "pr-status" });
    const known = "confirmed" in status ? status.confirmed?.snapshot : null;
    return signalled || (known?.state === "merged" && known.mergedAt !== undefined && Date.parse(known.mergedAt) > since) ? [{ ...member, ...link }] : [];
  });
}

async function collectMoves(context: MoveContext, members: readonly Member[], repository: string, since: number): Promise<Move[]> {
  const { store, item, named, github, signal } = context;
  const eligible = members.filter(({ issueRef }) => named === undefined || named.has(issueRef.externalId))
    .flatMap((member) => member.completion === null ? openCandidates(store, member, since, named !== undefined) : completedCandidates(store, member))
    .filter(({ prRef }) => prRef.externalId.split("#")[0]?.toLowerCase() === repository);
  const unresolved = eligible.filter(({ merge }) => merge === undefined);
  const reads = unresolved.length > 0
    ? (await github.readMerges([...new Map(unresolved.map(({ prRef }) => [refKey(prRef), prRef])).values()], signal, true)).reads
    : undefined;
  return eligible.flatMap((entry): Move[] => {
    const result = reads?.get(refKey(entry.prRef))?.result;
    const merge = entry.merge ?? (result?.outcome === "read" ? result.snapshot : undefined);
    const at = entry.at ?? (result?.outcome === "read" ? result.sourceChangedAt : null);
    if (merge?.state !== "merged" || at === null || Date.parse(at) <= since) return [];
    return [{ issue: entry.issueRef, trigger: "merge", pullRequest: entry.prRef, projectId: item.projectRef.externalId,
      ticketKey: entry.identifier, mergedAt: at, revision: merge.deliveredRevision, addresses: entry.addresses ?? [entry.prRef.externalId] }];
  }).sort((left, right) => Date.parse(right.mergedAt) - Date.parse(left.mergedAt));
}

const settledLeft = { kind: "settled", outcome: "left" } as const;
const settledTarget = (targetId: string) => ({ kind: "settled", outcome: "target", targetId }) as const;

function decideAttempt(answer: Extract<MoveTicketRead, { kind: "read" }>, previous: ActiveMove, target: string, mergedAt: number, cutoff: number): Decision {
  const matching = answer.statuses.filter(({ name }) => name === target);
  const [status] = matching;
  const configuredId = matching.length === 1 && status?.type === "completed" ? status.id : undefined;
  const targetId = "targetId" in previous ? previous.targetId : configuredId;
  if (targetId === undefined) return { kind: "save", state: { ...previous, failure: "target is missing, ambiguous, or not completed" } };
  const decision = decideMergeMove(answer.state, answer.history, mergedAt, targetId);
  switch (decision) {
    case "target": return { kind: "save", state: settledTarget(targetId) };
    case "left": return { kind: "save", state: settledLeft };
    case "pending": {
      const since = previous.kind === "pending" ? previous.since : previous.sourceAt;
      return since <= cutoff ? { kind: "save", state: { kind: "settled", outcome: "cannot-tell" } } : { kind: "wait" };
    }
    case "write": {
      const sourceAt = Math.max(...answer.history.filter(({ toStateId }) => toStateId !== null).map(({ at }) => at));
      if ("sourceAt" in previous && previous.sourceAt !== sourceAt) return { kind: "save", state: settledLeft };
      if (previous.kind === "accepted") return { kind: "save", state: { ...previous, failure: UNCONFIRMED } };
      if (configuredId !== targetId) return { kind: "save", state: { ...previous, failure: "target changed before the write" } };
      return { kind: "send", state: { kind: "sent", targetId, sourceAt, failure: previous.failure } };
    }
  }
}

async function sendMove(context: MoveContext, transport: Transport, move: Move, sent: SentMove, read: () => Promise<MoveTicketRead>,
  save: (state: TicketMoveState) => boolean): Promise<void> {
  const written = await transport.write(move.issue.externalId, sent.targetId, context.signal);
  const checked = written.kind === "accepted" ? { ...sent, kind: "accepted" as const } : sent;
  if (written.kind === "accepted") save(checked);
  else if (written.kind !== "deferred") save({ ...sent, failure: written.reason });
  if (context.signal.aborted || (written.kind !== "accepted" && written.kind !== "unresolved")) return;
  const verified = await read();
  if (verified.kind === "left") { save(settledLeft); return; }
  if (verified.kind !== "read") { save({ ...checked, failure: verified.reason }); return; }
  const result = decideMergeMove(verified.state, verified.history, Date.parse(move.mergedAt), sent.targetId);
  if (result === "target") save(settledTarget(sent.targetId));
  else if (result === "left") save(settledLeft);
  else if (written.kind === "accepted") save({ ...checked, failure: UNCONFIRMED });
}

async function applyMoves(context: MoveContext, transport: Transport, moves: readonly Move[], target: string, newestWorkflow: number | undefined): Promise<boolean> {
  const { store, item, signal, now, driver } = context;
  const current = () => !signal.aborted && store.item(item.itemId)?.version === item.version
    && store.listObservations("workflow", item.projectRef)[0]?.latest.sequence === newestWorkflow;
  const attempted = new Set<string>();
  let observedTarget = false;
  for (const move of moves) {
    if (!current()) break;
    const state = store.ticketMoveState(move);
    if (state?.kind === "settled") continue;
    const previous = state ?? { kind: "pending", since: now().getTime(), failure: null };
    const save = (next: TicketMoveState) => {
      const written = store.saveTicketMove({ ...move, state: next });
      if (written && next.kind === "settled" && next.outcome === "target") observedTarget = true;
      return written;
    };
    if (state === undefined && !save(previous)) continue;
    const read = () => transport.read(move.issue.externalId, move.projectId, move.addresses, signal);
    const answer = await read();
    if (!current() || answer.kind === "deferred") break;
    if (answer.kind === "left") { save(settledLeft); continue; }
    if (answer.kind !== "read") { save({ ...previous, failure: answer.reason }); continue; }
    const decision = decideAttempt(answer, previous, target, Date.parse(move.mergedAt), now().getTime() - driver.refreshIntervalMs * HISTORY_WAIT_INTERVALS);
    if (decision.kind === "save") save(decision.state);
    if (decision.kind !== "send" || attempted.has(move.issue.externalId) || !save(decision.state)) continue;
    attempted.add(move.issue.externalId);
    await sendMove(context, transport, move, decision.state, read, save);
  }
  return observedTarget;
}

export async function moveMergedTickets(context: MoveContext): Promise<boolean> {
  const { store, driver, signal, workflowAfter } = context;
  const item = store.item(context.item.itemId);
  if (item === undefined || item.abandonment !== null || driver.readMoveTicket === undefined || driver.writeMoveTicket === undefined || signal.aborted) return false;
  const evidence = loadItemEvidence(store, item);
  const { latest, postMerge } = resolvePostMerge(item, evidence);
  if (latest === undefined || latest.latest.sequence <= workflowAfter || latest.latest.outcome === "failed" || latest.scope.repository === null) return false;
  const target = latest.latest.outcome === "read" ? postMerge?.onMerge : undefined;
  store.recordMoveWorkflow(item.projectRef, target === undefined ? null : latest.latest.readAt);
  const firstSeen = store.moveWorkflowSince(item.projectRef);
  const membership = evidence.membership[0];
  if (target === undefined || firstSeen === null || membership?.latest.outcome !== "read") return false;
  const members = presentMembers(membership);
  store.settleDepartedTicketMoves(item.projectRef, members.map(({ issueRef }) => issueRef.externalId));
  const repository = storedRepositoryNames(store).first(latest.scope.repository).toLowerCase();
  const current = { ...context, item };
  const moves = await collectMoves(current, members, repository, Date.parse(firstSeen));
  return applyMoves(current, { read: driver.readMoveTicket.bind(driver), write: driver.writeMoveTicket.bind(driver) },
    moves, target, evidence.workflow?.[0]?.latest.sequence);
}
