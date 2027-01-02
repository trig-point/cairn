import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { storedRepositoryNames } from "./repository-names.ts";
import type { MoveTicketRead, ReadCost, TrackerDriver } from "./tracked-work-drivers.ts";
import type { GitHubMergeReader } from "./tracked-work-github.ts";
import { openLinksFor, presentMembers } from "./tracked-work-pr-status.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { decideMergeMove, refKey, resolvePostMerge } from "./tracked-work-state.ts";
import { HISTORY_WAIT_INTERVALS, type TicketMove, type TicketMoveState, type TrackedWorkStore } from "./tracked-work-store.ts";

type Move = Omit<TicketMove, "state">;
type MoveContext = Readonly<{ store: TrackedWorkStore; item: TrackedItem; driver: TrackerDriver; github: Pick<GitHubMergeReader, "readMerges">;
  signal: AbortSignal; workflowAfter: number; now: () => Date; spend: (cost: ReadCost) => void; named?: ReadonlySet<string> }>;
type Candidate = Readonly<{ issueRef: ExternalRef; identifier: string; prRef: ExternalRef; addresses?: readonly string[] | undefined; merge?: StoredSnapshot<"merge">; at?: string }>;
type Member = ReturnType<typeof presentMembers>[number];
type ActiveMove = Exclude<TicketMoveState, { kind: "settled" }>;
type SentMove = Extract<ActiveMove, { targetId: string }>;
type Decision = Readonly<{ kind: "wait" }> | Readonly<{ kind: "save"; state: TicketMoveState }> | Readonly<{ kind: "send"; state: SentMove }>;
type Transport = Readonly<{
  read: NonNullable<TrackerDriver["readMoveTicket"]>; write: NonNullable<TrackerDriver["writeMoveTicket"]>;
}>;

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
  const moves = new Map(pendingMoves(context).map((move) => [moveKey(move), move]));
  for (const entry of eligible) {
    const result = reads?.get(refKey(entry.prRef))?.result;
    const merge = entry.merge ?? (result?.outcome === "read" ? result.snapshot : undefined);
    const at = entry.at ?? (result?.outcome === "read" ? result.sourceChangedAt : null);
    if (merge?.state !== "merged" || at === null || Date.parse(at) <= since) continue;
    const move: Move = { issue: entry.issueRef, trigger: "merge", pullRequest: entry.prRef, projectId: item.projectRef.externalId,
      ticketKey: entry.identifier, mergedAt: at, revision: merge.deliveredRevision, addresses: entry.addresses ?? [entry.prRef.externalId] };
    moves.set(moveKey(move), move);
  }
  return [...moves.values()].sort((left, right) => Date.parse(right.mergedAt) - Date.parse(left.mergedAt));
}

const moveKey = (move: Move) => JSON.stringify([refKey(move.issue), refKey(move.pullRequest)]);
const pendingMoves = ({ store, item, named }: MoveContext): readonly Move[] =>
  store.projectTicketMoves(item.projectRef, "merge", true).filter(({ issue }) => named === undefined || named.has(issue.externalId));
const settledLeft = { kind: "settled", outcome: "left" } as const;
const settledTarget = (targetId: string, sourceAt?: number) =>
  ({ kind: "settled", outcome: "target", targetId, ...(sourceAt === undefined ? {} : { sourceAt }) }) as const;

function decideAttempt(answer: Extract<MoveTicketRead, { kind: "read" }>, previous: ActiveMove, target: string, mergedAt: number, cutoff: number): Decision {
  const matching = answer.statuses.filter(({ name }) => name === target);
  const [status] = matching;
  const configuredId = matching.length === 1 && status?.type === "completed" ? status.id : undefined;
  const targetId = previous.kind === "accepted" ? previous.targetId : configuredId;
  const sentAt = "targetId" in previous && previous.targetId === targetId ? previous.sourceAt : undefined;
  const decision = decideMergeMove(answer.state, answer.history, mergedAt, targetId, previous.since <= cutoff, sentAt);
  if (typeof decision === "object") {
    if (decision.kind === "target") return { kind: "save", state: settledTarget(answer.state.id, decision.at) };
    if ("sourceAt" in previous && previous.sourceAt !== decision.at) return { kind: "save", state: settledLeft };
    if (previous.kind === "accepted") return { kind: "save", state: { ...previous, failure: UNCONFIRMED } };
    if (targetId === undefined) return { kind: "save", state: { ...previous, failure: "target is missing, ambiguous, or not completed" } };
    return { kind: "send", state: { kind: "sent", targetId, since: previous.since, sourceAt: decision.at, failure: previous.failure } };
  }
  switch (decision) {
    case "target": return { kind: "save", state: settledTarget(answer.state.id) };
    case "left": return { kind: "save", state: settledLeft };
    case "pending": return { kind: "wait" };
    case "cannot-tell": return { kind: "save", state: { kind: "settled", outcome: decision } };
  }
}

async function sendMove(context: MoveContext, transport: Transport, move: Move, sent: SentMove, read: () => Promise<MoveTicketRead>,
  save: (state: TicketMoveState) => boolean): Promise<void> {
  const written = await transport.write(move.issue.externalId, sent.targetId, context.signal, context.spend);
  const checked = written.kind === "accepted" ? { ...sent, kind: "accepted" as const } : sent;
  if (written.kind === "accepted") save(checked);
  else if (written.kind !== "deferred") save({ ...sent, failure: written.reason });
  if (context.signal.aborted || (written.kind !== "accepted" && written.kind !== "unresolved")) return;
  const verified = await read();
  if (verified.kind === "left") { save(settledLeft); return; }
  if (verified.kind !== "read") { save({ ...checked, failure: verified.reason }); return; }
  const result = decideMergeMove(verified.state, verified.history, Date.parse(move.mergedAt), sent.targetId, false, sent.sourceAt);
  if (typeof result === "object" && result.kind === "target") save(settledTarget(sent.targetId, result.at));
  else if (result === "target") save(settledTarget(sent.targetId));
  else if (result === "left") save(settledLeft);
  else if (written.kind === "accepted") save({ ...checked, failure: UNCONFIRMED });
}

type ActiveWorkflow = Readonly<{ target: string; repository: string; since: number }>;

function decideRead(answer: MoveTicketRead, move: Move, previous: ActiveMove, workflow: ActiveWorkflow | null, cutoff: number): Decision {
  if (answer.kind === "left") return { kind: "save", state: settledLeft };
  if (answer.kind !== "read") return { kind: "save", state: { ...previous, failure: answer.reason } };
  if (workflow === null) return { kind: "wait" };
  const mergedAt = Date.parse(move.mergedAt);
  if (mergedAt <= workflow.since || move.pullRequest.externalId.split("#")[0]?.toLowerCase() !== workflow.repository) return { kind: "save", state: settledLeft };
  return decideAttempt(answer, previous, workflow.target, mergedAt, cutoff);
}

async function applyMoves(context: MoveContext, transport: Transport, moves: readonly Move[], workflow: ActiveWorkflow | null, newestWorkflow: number | undefined): Promise<boolean> {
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
    const read = () => transport.read(move.issue.externalId, move.projectId, move.addresses ?? [move.pullRequest.externalId], signal, context.spend);
    const answer = await read();
    if (!current() || answer.kind === "deferred") break;
    const decision = decideRead(answer, move, previous, workflow, now().getTime() - driver.refreshIntervalMs * HISTORY_WAIT_INTERVALS);
    if (decision.kind === "save") save(decision.state);
    if (decision.kind !== "send" || attempted.has(move.issue.externalId) || !save(decision.state)) continue;
    attempted.add(move.issue.externalId);
    await sendMove(context, transport, move, decision.state, read, save);
  }
  return observedTarget;
}

function activeWorkflow({ store, item, workflowAfter }: MoveContext, evidence: ReturnType<typeof loadItemEvidence>): ActiveWorkflow | null {
  const { latest, postMerge } = resolvePostMerge(item, evidence);
  if (latest === undefined || latest.latest.sequence <= workflowAfter || latest.latest.outcome === "failed" || latest.scope.repository === null) return null;
  const target = latest.latest.outcome === "read" ? postMerge?.onMerge : undefined;
  if (!store.recordMoveWorkflow(item.projectRef, target === undefined ? null : latest.latest.readAt) || target === undefined) return null;
  const firstSeen = store.moveWorkflowSince(item.projectRef);
  return firstSeen === null ? null : { target, repository: storedRepositoryNames(store).first(latest.scope.repository).toLowerCase(), since: Date.parse(firstSeen) };
}

export async function moveMergedTickets(context: MoveContext): Promise<boolean> {
  const { store, driver, signal } = context;
  const item = store.item(context.item.itemId);
  if (item === undefined || item.abandonment !== null || driver.readMoveTicket === undefined || driver.writeMoveTicket === undefined || signal.aborted) return false;
  const current = { ...context, item };
  const evidence = loadItemEvidence(store, item);
  const workflow = activeWorkflow(current, evidence);
  const membership = evidence.membership[0];
  const moves = workflow === null || membership?.latest.outcome !== "read" ? pendingMoves(current)
    : await collectMoves(current, presentMembers(membership), workflow.repository, workflow.since);
  return applyMoves(current, { read: driver.readMoveTicket.bind(driver), write: driver.writeMoveTicket.bind(driver) },
    moves, membership?.latest.outcome === "read" ? workflow : null, evidence.workflow?.[0]?.latest.sequence);
}
