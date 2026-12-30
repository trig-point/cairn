import {
  parseReviewRoundReceipt, validReviewRoundAnswer,
  type OperatorAsk, type ReviewRoundCheckpointRefusal, type ReviewRoundCheckpointRequest, type ReviewRoundCheckpointResult, type ReviewRoundWrite,
} from "@cairn/contract";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { readReviews, type HostReviewRead } from "./host-review-reads.ts";
import { refusalCode } from "./rename/index.ts";
import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";

type ReviewRound = NonNullable<OperatorAsk["reviewRound"]>;
type AskMember = { nodeId: string; owner: string };
type VerifiedReviewRound = { reviewRound: ReviewRound; destinationDigest: string; reviewMachine: string; reviewOwner: string; hostCounters: boolean };
type MemberCheckpoint = (nodeId: string, caller: AuthorityCaller, request: ReviewRoundCheckpointRequest, deadline: Deadline, generation: number) => Promise<ReviewRoundCheckpointResult>;
type ReviewWriteOutcome = "saved" | "unavailable" | "pending" | "queued";
const transientWriteRefusals = new Set<string>([
  "busy", "budget-expired", "budget-exhausted", "deadline", "not-connected", "no-control-connection", "pending-set-full",
  "observation-busy", "socket-not-open", "timer-unavailable", "transport-failed", "send-failed",
  "stale-fence", "stale-leg", "stale-daemon-generation", "leg-closed", "replaced", "shutdown", "cancelled",
]);
const skipFallbackRefusals = new Set<ReviewRoundCheckpointRefusal["refused"]>([
  "not-review-member", "not-supported", "gate-missing",
]);

type ReviewMemberAdmission = { owner: string; generation: number } | null | undefined;
type ReviewMember = AskMember & { destinationDigest: string; hostCounters?: boolean | undefined };
type ReviewCheckpointOptions = Readonly<{
  /** True: use host review store counters; false: use member-local counters; undefined: host store when configured, else local. */
  hostCounters?: boolean | undefined;
}>;
type PortCheckpointResult = ReviewRoundCheckpointRefusal | (Exclude<ReviewRoundCheckpointResult, ReviewRoundCheckpointRefusal> & Readonly<{
  hostCounters?: boolean;
}>);
export type ReviewRoundPort = {
  checkpoint(member: AskMember, request: ReviewRoundCheckpointRequest, options?: ReviewCheckpointOptions): Promise<PortCheckpointResult>;
  write(member: ReviewMember, payload: ReviewRoundWrite): Promise<ReviewWriteOutcome>;
  onError(error: unknown): void;
  /** Candidate review members for a posting machine; absent means the posting machine itself. */
  reviewMembers?(postingMember: AskMember): readonly AskMember[];
};

type MemberReviewRoundOptions = Readonly<{
  readHostReview?: HostReviewRead | undefined;
  reviewMembers?: ReviewRoundPort["reviewMembers"] | undefined;
}>;

type ReviewMemberSelection = Readonly<{
  hasConnection(nodeId: string): boolean;
  offeredCapabilitiesFor(nodeId: string): readonly string[];
  admittedMembers(): readonly AskMember[] | undefined;
  hostStoreConfigured: boolean;
  preferredNodeId?: string | undefined;
}>;

function supportsReviewRound(capabilities: readonly string[]): boolean {
  return capabilities.includes("review-round.checkpoint") && capabilities.includes("review-round.write");
}

function hasAnyReviewRoundCapability(capabilities: readonly string[]): boolean {
  return capabilities.includes("review-round.checkpoint") || capabilities.includes("review-round.write");
}

/**
 * Selects candidate review members for a posting machine.
 * A posting machine whose connector leg is absent (brief disconnect) or advertises either review-round capability
 * (even while fenced or while write is temporarily withheld on reconnect) stays pinned to itself so it never
 * silently redirects to another machine.
 * Only a connected posting machine whose leg genuinely lacks review-round support (e.g. win32)
 * falls back to admitted connected members offering both checkpoint and write.
 */
export function selectReviewMembers(
  postingMember: AskMember,
  fleet: ReviewMemberSelection,
): readonly AskMember[] {
  if (!fleet.hasConnection(postingMember.nodeId) || hasAnyReviewRoundCapability(fleet.offeredCapabilitiesFor(postingMember.nodeId))) {
    return [postingMember];
  }
  if (!fleet.hostStoreConfigured) return [];
  const admitted = fleet.admittedMembers();
  if (admitted === undefined) return [];
  const preferred = fleet.preferredNodeId;
  return admitted
    .filter(candidate => fleet.hasConnection(candidate.nodeId) && supportsReviewRound(fleet.offeredCapabilitiesFor(candidate.nodeId)))
    .sort((left, right) => (left.nodeId === preferred ? -1 : right.nodeId === preferred ? 1 : left.nodeId.localeCompare(right.nodeId)));
}

async function readHostReviewCheckpoint(
  readHostReview: HostReviewRead | undefined,
  scope: Pick<ReviewRoundCheckpointRequest, "repository" | "pr">,
  deadline: Deadline,
  onError: ReviewRoundPort["onError"],
): Promise<{ round: number; checkpoint: number } | ReviewRoundCheckpointRefusal> {
  if (readHostReview === undefined) {
    return { refused: "temporarily-unavailable", detail: "Review store unavailable" };
  }
  const remainingMs = Math.max(0, Math.floor(deadline.remainingMs()));
  if (remainingMs === 0) {
    return { refused: "temporarily-unavailable", detail: "Review store timed out" };
  }
  let answer: Awaited<ReturnType<typeof readReviews>>;
  try {
    answer = await readReviews(
      readHostReview,
      { pullRequests: [{ repository: scope.repository, number: scope.pr }], tickets: [] },
      () => new Date(),
      AbortSignal.timeout(remainingMs),
    );
  } catch (error) {
    onError(new Error("Review store query failed", { cause: error }));
    return { refused: "temporarily-unavailable", detail: "Review store unavailable" };
  }
  if (answer.outcome !== "read") {
    return { refused: "temporarily-unavailable", detail: "Review store unavailable" };
  }
  const [entry] = answer.snapshot.pullRequests;
  if (answer.snapshot.pullRequests.length !== 1 || entry === undefined
    || entry.repository.toLowerCase() !== scope.repository.toLowerCase() || entry.number !== scope.pr) {
    return { refused: "runs-unreadable", detail: "Review store did not identify this pull request" };
  }
  if (entry.round === null) {
    return { round: 1, checkpoint: 0 };
  }
  const round = entry.round.number + 1;
  const checkpoint = Date.parse(entry.round.at);
  if (!Number.isSafeInteger(round) || round < 1 || !Number.isSafeInteger(checkpoint) || checkpoint < 0) {
    return { refused: "runs-unreadable", detail: "Review store returned an invalid checkpoint" };
  }
  return { round, checkpoint };
}

export async function reviewRoundTarget(port: ReviewRoundPort | undefined, member: AskMember,
  expected: Omit<ReviewRound, "checkpoint"> & { checkpoint?: number | undefined }): Promise<VerifiedReviewRound | { error: string }> {
  if (port === undefined) return { error: "Review member unavailable" };
  const { repository, pr, round, checkpoint } = expected;
  const candidates = port.reviewMembers?.(member) ?? [member];
  if (candidates.length === 0) return { error: "Review member unavailable" };
  for (const target of candidates) {
    const result = await port.checkpoint(target, { repository, pr }).catch((error: unknown) => {
      port.onError(new Error("Review checkpoint query failed", { cause: error }));
      return { refused: "gate-failed", detail: "Review checkpoint unavailable" } as const;
    });
    if ("refused" in result) {
      if (candidates.length > 1 && skipFallbackRefusals.has(result.refused)) continue;
      if (result.refused === "not-review-member") return { error: "Review member unavailable" };
      return { error: result.detail.replace(/\s+/gu, " ").trim() || "Review checkpoint unavailable" };
    }
    if (result.nodeId !== target.nodeId || !matchesScope(result, expected) || !/^[0-9a-f]{64}$/u.test(result.destinationDigest)) {
      return { error: "Review member scope changed" };
    }
    if (result.round !== round || (checkpoint !== undefined && result.checkpoint !== checkpoint)
      || !Number.isSafeInteger(result.checkpoint) || result.checkpoint < 0 || result.checkpoint >= Date.now()) {
      return { error: "Review round or checkpoint changed" };
    }
    return {
      reviewRound: { repository, pr, round, checkpoint: result.checkpoint },
      destinationDigest: result.destinationDigest,
      reviewMachine: target.nodeId,
      reviewOwner: target.owner,
      hostCounters: result.hostCounters === true,
    };
  }
  return { error: "Review member unavailable" };
}

function matchesScope(result: Exclude<ReviewRoundCheckpointResult, { refused: string }>, expected: ReviewRoundCheckpointRequest): boolean {
  return result.scope?.repository === expected.repository && result.scope.pr === expected.pr;
}

export async function sendReviewReceipt(port: ReviewRoundPort, member: ReviewMember, ask: Pick<OperatorAsk, "id" | "reviewRound">,
  answeredAt: number, signal: AbortSignal, mayHaveWritten: boolean, markWrite: () => void): Promise<ReviewWriteOutcome> {
  const receipt = parseReviewRoundReceipt({ ...ask.reviewRound, version: 1, askId: ask.id, answeredAt });
  if (receipt === undefined) return mayHaveWritten ? "pending" : "unavailable";
  const { repository, pr, round, checkpoint } = receipt;
  const { destinationDigest } = member;
  if (!mayHaveWritten && !validReviewRoundAnswer(receipt, Date.now())) return "unavailable";
  const scope = { repository, pr };
  const request = mayHaveWritten ? { ...scope, receipt: { round, checkpoint, askId: receipt.askId, answeredAt, destinationDigest } } : scope;
  const current = await port.checkpoint(member, request, { hostCounters: member.hostCounters });
  if (signal.aborted) return "pending";
  if ("refused" in current) {
    return !mayHaveWritten && ["not-review-member", "not-supported", "invalid-request", "gate-missing"].includes(current.refused) ? "unavailable" : "pending";
  }
  const exact = current.round === round && current.checkpoint === checkpoint && current.nodeId === member.nodeId
    && current.destinationDigest === destinationDigest && matchesScope(current, scope);
  if (mayHaveWritten) {
    if (!exact) return "pending";
    if (current.receiptState === "saved") return "saved";
    return current.receiptState === "absent" ? "unavailable" : "pending";
  }
  if (!exact) return "unavailable";
  markWrite();
  return port.write(member, { destination: destinationDigest, receipt });
}

export class ReviewLookupUnavailable extends Error {}

function admissionMatches(current: ReviewMemberAdmission, owner: string, generation: number): boolean {
  return current?.owner === owner && current.generation === generation;
}

async function applyHostReviewCounters(
  result: PortCheckpointResult,
  readHostReview: HostReviewRead | undefined,
  request: ReviewRoundCheckpointRequest,
  queryDeadline: Deadline,
  stillAdmitted: () => boolean,
  onError: ReviewRoundPort["onError"],
): Promise<PortCheckpointResult> {
  if ("refused" in result) return result;
  const stored = await readHostReviewCheckpoint(readHostReview, request, queryDeadline, onError);
  if (!stillAdmitted()) {
    return { refused: "temporarily-unavailable", detail: "Original review credential could not be verified" };
  }
  return "refused" in stored ? stored : { ...result, round: stored.round, checkpoint: stored.checkpoint, hostCounters: true };
}

export function memberReviewRoundPort(authority: MachineAuthorityRegistry, currentAdmission: (nodeId: string) => ReviewMemberAdmission,
  readCheckpoint: MemberCheckpoint | undefined, deadlineMs: number, onError: ReviewRoundPort["onError"],
  options?: MemberReviewRoundOptions): ReviewRoundPort {
  const deadline = () => Deadline.after(deadlineMs, monotonicNowMs);
  const reportedLookups = new Map<string, string>();
  function reportLookup(nodeId: string, reason: string): void {
    if (reportedLookups.get(nodeId) === reason) return;
    reportedLookups.set(nodeId, reason);
    onError(new ReviewLookupUnavailable(reason));
  }
  return {
    ...(options?.reviewMembers === undefined ? {} : { reviewMembers: options.reviewMembers }),
    async checkpoint({ nodeId, owner }, request, checkpointOptions) {
      const member = currentAdmission(nodeId);
      const queryDeadline = deadline();
      let result: PortCheckpointResult;
      if (member === undefined || readCheckpoint === undefined) {
        result = { refused: "temporarily-unavailable", detail: "Review member unavailable" };
      } else if (member?.owner !== owner) {
        result = { refused: "not-review-member", detail: "Original review credential was removed" };
      } else {
        const stillAdmitted = () => admissionMatches(currentAdmission(nodeId), owner, member.generation);
        result = await readCheckpoint(nodeId, { ownerId: owner, epoch: 0, sessionKey: { nodeId, sessionId: "review-round.checkpoint" } }, request, queryDeadline, member.generation);
        const useHostCounters = request.receipt === undefined && (checkpointOptions?.hostCounters ?? (options?.readHostReview !== undefined));
        if (!stillAdmitted()) {
          result = { refused: "temporarily-unavailable", detail: "Original review credential could not be verified" };
        } else if (useHostCounters) {
          result = await applyHostReviewCounters(result, options?.readHostReview, request, queryDeadline, stillAdmitted, onError);
        }
      }
      if (request.receipt !== undefined) {
        if ("refused" in result) reportLookup(nodeId, "Review receipt lookup: " + result.refused);
        else reportedLookups.delete(nodeId);
      }
      return result;
    },
    onError,
    async write(member, payload) {
      const { nodeId, owner } = member;
      const admitted = currentAdmission(nodeId);
      if (admitted === undefined) return "queued";
      if (admitted?.owner !== owner) return "unavailable";
      const attempt = authority.dispatch(nodeId, { ownerId: owner, epoch: 0,
        sessionKey: { nodeId, sessionId: `review-round:${payload.receipt.askId}` } },
      "review-round.write", payload, { deadline: deadline(), mutation: true });
      if (attempt.kind === "refused") return transientWriteRefusals.has(attempt.reason) ? "queued" : "unavailable";
      const { settlement } = await attempt.settled;
      if (settlement.outcome === "unknown") return "pending";
      if (settlement.outcome === "unsupported") return "unavailable";
      if (settlement.outcome !== "ok") {
        const reason = refusalCode(settlement.reason);
        return transientWriteRefusals.has(reason) ? "queued" : "unavailable";
      }
      if (settlement.result.state === "unconfirmed") return "pending";
      return settlement.result.state === "saved" ? "saved" : "unavailable";
    },
  };
}
