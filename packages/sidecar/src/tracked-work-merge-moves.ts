import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { storedRepositoryNames } from "./repository-names.ts";
import type { TrackerDriver } from "./tracked-work-drivers.ts";
import { openLinksFor, presentMembers } from "./tracked-work-pr-status.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { decideMergeMove, refKey, resolvePostMerge } from "./tracked-work-state.ts";
import type { GitHubMergeReader } from "./tracked-work-github.ts";
import type { TicketMove, TicketMoveState, TrackedWorkStore } from "./tracked-work-store.ts";

type Move = Omit<TicketMove, "state"> & Readonly<{ addresses: readonly string[] }>;
type MoveContext = Readonly<{ store: TrackedWorkStore; item: TrackedItem; driver: TrackerDriver; github: Pick<GitHubMergeReader, "readMerges">;
  signal: AbortSignal; workflowAfter: number; now: () => Date; named?: ReadonlySet<string> }>;
type Candidate = Readonly<{ issueRef: ExternalRef; identifier: string; prRef: ExternalRef; addresses?: readonly string[] | undefined; merge?: StoredSnapshot<"merge">; at?: string }>;

const HISTORY_WAIT_INTERVALS = 2;

export async function moveMergedTickets(context: MoveContext): Promise<boolean> {
  const { store, driver, github, signal, workflowAfter, now, named } = context;
  const item = store.item(context.item.itemId);
  if (item === undefined || item.abandonment !== null || driver.readMoveTicket === undefined || driver.writeMoveTicket === undefined || signal.aborted) return false;
  const evidence = loadItemEvidence(store, item);
  const { latest, postMerge } = resolvePostMerge(item, evidence);
  if (latest === undefined || latest.latest.sequence <= workflowAfter || latest.latest.outcome === "failed" || latest.scope.repository === null) return false;
  const target = latest.latest.outcome === "read" ? postMerge?.onMerge : undefined;
  store.recordMoveWorkflow(item.projectRef, target === undefined ? null : latest.latest.readAt);
  if (target === undefined) return false;
  const firstSeen = store.moveWorkflowSince(item.projectRef);
  if (firstSeen === null) return false;
  const membership = evidence.membership[0];
  if (membership?.latest.outcome !== "read") return false;
  const members = presentMembers(membership);
  store.settleDepartedTicketMoves(item.projectRef, members.map(({ issueRef }) => issueRef.externalId));
  const names = storedRepositoryNames(store);
  const repository = names.first(latest.scope.repository).toLowerCase();
  const candidates: Candidate[] = [];
  for (const member of members) {
    const { issueRef } = member;
    if (named !== undefined && !named.has(issueRef.externalId)) continue;
    if (member.completion !== null) {
      const links = store.readObservation(issueRef, { role: "links", completion: member.completion });
      if (!("latest" in links) || links.latest.outcome !== "read") continue;
      for (const link of links.confirmed?.snapshot?.links ?? []) {
        const row = store.readObservation(link.prRef, { role: "merge", memberRef: issueRef, completion: member.completion, linkGeneration: link.linkGeneration });
        if ("latest" in row && row.latest.outcome === "read" && row.confirmed?.snapshot && row.confirmed.sourceChangedAt !== null) {
          candidates.push({ ...member, ...link, merge: row.confirmed.snapshot, at: row.confirmed.sourceChangedAt });
        }
      }
    } else {
      for (const link of openLinksFor(store, issueRef)) {
        const status = store.readObservation(link.prRef, { role: "pr-status" });
        const known = "confirmed" in status ? status.confirmed?.snapshot : null;
        if ((named !== undefined || (known?.state === "merged" && known.mergedAt !== undefined && Date.parse(known.mergedAt) > Date.parse(firstSeen)))
          && store.ticketMoveState({ issue: issueRef, trigger: "merge", pullRequest: link.prRef })?.kind !== "settled") candidates.push({ ...member, ...link });
      }
    }
  }
  const eligible = candidates.filter(({ prRef }) => prRef.externalId.split("#")[0]?.toLowerCase() === repository);
  const unresolved = eligible.filter(({ merge }) => merge === undefined);
  const reads = unresolved.length > 0
    ? (await github.readMerges([...new Map(unresolved.map(({ prRef }) => [refKey(prRef), prRef])).values()], signal, true)).reads
    : undefined;
  const moves = eligible.flatMap((entry): Move[] => {
    const result = reads?.get(refKey(entry.prRef))?.result;
    const merge = entry.merge ?? (result?.outcome === "read" ? result.snapshot : undefined);
    const at = entry.at ?? (result?.outcome === "read" ? result.sourceChangedAt : null);
    if (merge?.state !== "merged" || at === null || Date.parse(at) <= Date.parse(firstSeen)) return [];
    return [{ issue: entry.issueRef, trigger: "merge", pullRequest: entry.prRef, projectId: item.projectRef.externalId,
      ticketKey: entry.identifier, mergedAt: at, revision: merge.deliveredRevision, addresses: entry.addresses ?? [entry.prRef.externalId] }];
  }).sort((left, right) => Date.parse(right.mergedAt) - Date.parse(left.mergedAt));
  const newestWorkflow = evidence.workflow?.[0]?.latest.sequence;
  const current = () => !signal.aborted && store.item(item.itemId)?.version === item.version
    && store.listObservations("workflow", item.projectRef)[0]?.latest.sequence === newestWorkflow;
  const attempted = new Set<string>();
  let observedTarget = false;
  for (const move of moves) {
    if (!current()) break;
    const state = store.ticketMoveState(move);
    if (state?.kind === "settled") continue;
    const previous = state ?? { kind: "pending", since: now().getTime(), failure: null };
    if (state === undefined && !store.saveTicketMove({ ...move, state: previous })) continue;
    const read = () => driver.readMoveTicket!(move.issue.externalId, move.projectId, move.addresses, signal);
    const answer = await read();
    if (!current()) break;
    const save = (next: TicketMoveState) => store.saveTicketMove({ ...move, state: next });
    const settle = (outcome: "left" | "cannot-tell") => save({ kind: "settled", outcome });
    const confirmTarget = (targetId: string) => {
      if (save({ kind: "settled", outcome: "target", targetId })) observedTarget = true;
    };
    if (answer.kind === "left") { settle("left"); continue; }
    if (answer.kind !== "read") {
      if (answer.kind !== "deferred") save({ ...previous, failure: answer.reason });
      else break;
      continue;
    }
    const matching = answer.statuses.filter(({ name }) => name === target);
    const [status] = matching;
    const targetId = "targetId" in previous ? previous.targetId : status?.id;
    if (targetId === undefined || (previous.kind === "pending" && (matching.length !== 1 || status?.type !== "completed"))) {
      save({ ...previous, failure: "target is missing, ambiguous, or not completed" });
      continue;
    }
    const mergedAt = Date.parse(move.mergedAt);
    const decision = decideMergeMove(answer.state, answer.history, mergedAt, targetId);
    if (decision === "target") { confirmTarget(targetId); continue; }
    if (decision === "left") { settle(decision); continue; }
    if (decision === "pending") {
      const since = previous.kind === "pending" ? previous.since : previous.sourceAt;
      if (now().getTime() - since >= driver.refreshIntervalMs * HISTORY_WAIT_INTERVALS) settle("cannot-tell");
      continue;
    }
    const sourceAt = Math.max(...answer.history.filter(({ toStateId }) => toStateId !== null).map(({ at }) => at));
    if ("sourceAt" in previous && previous.sourceAt !== sourceAt) { settle("left"); continue; }
    if (previous.kind === "accepted") { save({ ...previous, failure: "status update could not be confirmed" }); continue; }
    if (matching.length !== 1 || status?.type !== "completed" || status.id !== targetId) {
      save({ ...previous, failure: "target changed before the write" });
      continue;
    }
    if (attempted.has(move.issue.externalId)) continue;
    const sent = { kind: "sent", targetId, sourceAt, failure: previous.failure } as const;
    if (!save(sent)) continue;
    attempted.add(move.issue.externalId);
    const written = await driver.writeMoveTicket(move.issue.externalId, targetId, signal);
    const checked = written.kind === "accepted" ? { ...sent, kind: "accepted" as const } : sent;
    if (written.kind === "accepted") save(checked);
    if (written.kind !== "accepted" && written.kind !== "deferred") save({ ...sent, failure: written.reason });
    if (written.kind !== "accepted" && written.kind !== "unresolved") continue;
    if (signal.aborted) break;
    const verified = await read();
    if (verified.kind === "read") {
      if (verified.state.id === targetId) confirmTarget(targetId);
      else if (decideMergeMove(verified.state, verified.history, mergedAt, targetId) === "left") settle("left");
      else if (written.kind === "accepted") save({ ...checked, failure: "status update could not be confirmed" });
    } else if (verified.kind === "left") settle("left");
    else save({ ...checked, failure: verified.reason });
  }
  return observedTarget;
}
