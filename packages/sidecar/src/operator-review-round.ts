import { parseReviewRoundReceipt, validReviewRoundAnswer, type OperatorAsk, type ReviewRoundCheckpointRequest, type ReviewRoundCheckpointResult, type ReviewRoundWrite } from "@cairn/contract";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { refusalCode } from "./rename/index.ts";
import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";

type ReviewRound = NonNullable<OperatorAsk["reviewRound"]>;
type AskMember = { nodeId: string; owner: string };
type VerifiedReviewRound = { reviewRound: ReviewRound; destinationDigest: string };
type MemberCheckpoint = (nodeId: string, caller: AuthorityCaller, request: ReviewRoundCheckpointRequest, deadline: Deadline, generation: number) => Promise<ReviewRoundCheckpointResult>;
type ReviewWriteOutcome = "saved" | "unavailable" | "pending" | "queued";
const transientWriteRefusals = new Set<string>([
  "busy", "budget-expired", "budget-exhausted", "deadline", "not-connected", "no-control-connection", "pending-set-full",
  "observation-busy", "socket-not-open", "timer-unavailable", "transport-failed", "send-failed",
  "stale-fence", "stale-leg", "stale-daemon-generation", "leg-closed", "replaced", "shutdown", "cancelled",
]);

type ReviewMemberAdmission = { owner: string; generation: number } | null | undefined;
type ReviewMember = AskMember & { destinationDigest: string };
export type ReviewRoundPort = {
  checkpoint(member: AskMember, request: ReviewRoundCheckpointRequest): Promise<ReviewRoundCheckpointResult>;
  write(member: ReviewMember, payload: ReviewRoundWrite): Promise<ReviewWriteOutcome>;
  onError(error: unknown): void;
};

export async function reviewRoundTarget(port: ReviewRoundPort | undefined, member: AskMember,
  expected: Omit<ReviewRound, "checkpoint"> & { checkpoint?: number | undefined }): Promise<VerifiedReviewRound | { error: string }> {
  const { repository, pr, round, checkpoint } = expected;
  const result = await port?.checkpoint(member, { repository, pr }).catch(() => {
    port.onError(new Error("Review checkpoint query failed"));
    return { refused: "gate-failed", detail: "Review checkpoint unavailable" } as const;
  });
  if (result === undefined || ("refused" in result && result.refused === "not-review-member")) return { error: "Review member unavailable" };
  if ("refused" in result) return { error: result.detail.replace(/\s+/gu, " ").trim() || "Review checkpoint unavailable" };
  if (result.nodeId !== member.nodeId || !matchesScope(result, expected) || !/^[0-9a-f]{64}$/u.test(result.destinationDigest)) return { error: "Review member scope changed" };
  if (result.round !== round || (checkpoint !== undefined && result.checkpoint !== checkpoint)
    || !Number.isSafeInteger(result.checkpoint) || result.checkpoint < 0 || result.checkpoint >= Date.now()) {
    return { error: "Review round or checkpoint changed" };
  }
  return { reviewRound: { repository, pr, round, checkpoint: result.checkpoint }, destinationDigest: result.destinationDigest };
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
  const current = await port.checkpoint(member, request);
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

export function memberReviewRoundPort(authority: MachineAuthorityRegistry, currentAdmission: (nodeId: string) => ReviewMemberAdmission,
  readCheckpoint: MemberCheckpoint | undefined, deadlineMs: number, onError: ReviewRoundPort["onError"]): ReviewRoundPort {
  const deadline = () => Deadline.after(deadlineMs, monotonicNowMs);
  const reportedLookups = new Map<string, string>();
  function reportLookup(nodeId: string, reason: string): void {
    if (reportedLookups.get(nodeId) === reason) return;
    reportedLookups.set(nodeId, reason);
    onError(new ReviewLookupUnavailable(reason));
  }
  return {
    async checkpoint({ nodeId, owner }, request) {
      const member = currentAdmission(nodeId);
      let result: ReviewRoundCheckpointResult;
      if (member === undefined || readCheckpoint === undefined) {
        result = { refused: "temporarily-unavailable", detail: "Review member unavailable" };
      } else if (member?.owner !== owner) {
        result = { refused: "not-review-member", detail: "Original review credential was removed" };
      } else {
        result = await readCheckpoint(nodeId, { ownerId: owner, epoch: 0, sessionKey: { nodeId, sessionId: "review-round.checkpoint" } }, request, deadline(), member.generation);
        const current = currentAdmission(nodeId);
        if (current?.owner !== owner || current.generation !== member.generation) {
          result = { refused: "temporarily-unavailable", detail: "Original review credential could not be verified" };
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
