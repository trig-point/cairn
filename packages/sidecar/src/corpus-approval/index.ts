import { isLiveOperator, type VerifiedOperatorAccess } from "../access/index.ts";
import { LOCAL_OPERATOR_NAME, PERSON_CHECK_REFUSED, SWITCH_CORPUS_APPROVAL, type CorpusApprovalMessage, type CorpusApprovalResultMessage } from "@cairn/contract";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import { waitUntilBeforeDeadline, withCurrentFenceReadiness, type FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import { shownReason } from "@cairn/corpus-core/errors";
import { PUBLISH_POLICY_FILENAME } from "@cairn/corpus-core";
import { withWindowsPublicationCheck } from "@cairn/host-service";
import { basename } from "node:path";
import type { CorpusApprovalPort } from "@cairn/connector/corpus-approval";
import type { AuthorityCaller, MachineAuthorityRegistry } from "../connector-uplink/machine-authority.ts";
import { parsePersonProof, personCheckContentDigest, personCheckCompleted, type PersonWriteCheck } from "../person-check-http.ts";

type ApprovalCaller = Readonly<{
  ownerId: string;
  operatorAccess?: VerifiedOperatorAccess;
  personWriteCheck?: PersonWriteCheck | undefined;
  signal: AbortSignal;
}>;

type Options = Readonly<{
  authority: MachineAuthorityRegistry;
  canonicalNodeId: string;
  epochFor: (nodeId: string) => string | undefined;
  callDeadlineMs: number;
  onRefusal: (event: string) => void;
  local?: LocalCorpusApproval | undefined;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

export type LocalCorpusApproval = Readonly<{
  writer: CorpusApprovalPort;
  onDiagnostic: (error: unknown) => void;
  requirePerson?: boolean;
}>;

type Reply = CorpusApprovalResultMessage["result"];
type Refuse = (reason: string, outcome?: "refused" | "unsupported" | "operator-session-required" | "audit-failed", showReason?: boolean) => Reply;

export class CorpusApprovalHandler {
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;

  readonly #options: Options;

  constructor(options: Options) {
    this.#options = options;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeout = setTimeout(callback, delayMs);
      return () => clearTimeout(timeout);
    });
  }

  async #handleLocal(local: LocalCorpusApproval, message: CorpusApprovalMessage, caller: ApprovalCaller,
    deadline: Deadline, current: () => boolean, refuse: Refuse): Promise<Reply> {
    const { request, nodeId, controlEpoch } = message;
    const sessionEnded = new Error("operator-session-required");
    let personLive = () => true;
    let personRefused = false;
    const check = () => {
      if (!isLiveOperator(caller)) throw sessionEnded;
      if (!current() || deadline.expired()) throw new Error("Approval request is no longer current");
      if (!personLive()) {
        personRefused = true;
        throw new Error(PERSON_CHECK_REFUSED);
      }
    };
    const refusePerson = () => refuse(PERSON_CHECK_REFUSED, "refused", true);
    const requireSession = () => refuse(sessionEnded.message, "operator-session-required");
    const deadlineReply = (): Reply => request.op === "save" ? { outcome: "unknown" } : refuse("approval-deadline");
    let accepted = false;
    const handleError = (error: unknown): Reply => {
      if (accepted) { local.onDiagnostic(error); return { outcome: "unknown" }; }
      if (personRefused) return refusePerson();
      if (error === sessionEnded) return requireSession();
      local.onDiagnostic(error);
      return refuse(shownReason(error instanceof Error ? error.message : String(error)), "refused", true);
    };
    const run = async (): Promise<Reply> => {
      try {
        check();
        if (request.op === "read") {
          const result = await local.writer.read({ accessIdentity: LOCAL_OPERATOR_NAME }, check);
          return isLiveOperator(caller) ? result : requireSession();
        }
        const { saveId, rootId, approvalRequired, personProof } = request;
        const save = () => withWindowsPublicationCheck(target => {
          if (basename(target) === PUBLISH_POLICY_FILENAME) check();
        }, () => local.writer.save({ accessIdentity: LOCAL_OPERATOR_NAME, saveId, rootId, approvalRequired },
          check, () => { accepted = true; }));
        let result: Awaited<ReturnType<typeof save>> | undefined;
        if (local.requirePerson) {
          const proof = parsePersonProof(personProof);
          if (personProof !== undefined && proof === undefined) return refusePerson();
          const checked = await caller.personWriteCheck?.(SWITCH_CORPUS_APPROVAL,
            personCheckContentDigest({ nodeId, controlEpoch, saveId, rootId, approvalRequired }), proof,
            async live => { personLive = live; result = await save(); });
          if (checked === undefined || !personCheckCompleted(checked)) return refusePerson();
        } else result = await save();
        if (result?.outcome === "unknown") return result;
        if (result === undefined || personRefused) return refusePerson();
        if (result.outcome === "refused" || result.outcome === "audit-failed") {
          if (!isLiveOperator(caller)) return requireSession();
          if (result.outcome === "refused") return refuse(result.reason ?? "policy-refused", "refused", result.reason !== undefined);
          return refuse("audit-failed", "audit-failed");
        }
        return result;
      } catch (error) {
        return handleError(error);
      }
    };
    // Reply by the deadline without releasing the writer's queue early.
    const settled = await waitUntilBeforeDeadline(run(), deadline, this.#timer);
    if (settled.kind === "timed-out") return deadlineReply();
    return settled.kind === "resolved" ? settled.value : handleError(settled.error);
  }

  async handle(message: CorpusApprovalMessage, caller: ApprovalCaller): Promise<CorpusApprovalResultMessage> {
    const { requestId, nodeId, controlEpoch, request } = message;
    const { authority, canonicalNodeId, epochFor, callDeadlineMs, onRefusal, local } = this.#options;
    const deadline = Deadline.after(callDeadlineMs, this.#clock);
    const current = () => !caller.signal.aborted && epochFor(nodeId) === controlEpoch;
    const refuse: Refuse = (reason, outcome = "refused", showReason = false) => {
      if (request.op === "save") onRefusal(JSON.stringify({
        action: "corpus-approval-save-refused", reason, nodeId, saveId: request.saveId,
        accessIdentity: local !== undefined && caller.operatorAccess !== undefined ? LOCAL_OPERATOR_NAME : caller.operatorAccess?.email ?? null,
      }));
      return outcome === "refused" && showReason ? { outcome, reason } : { outcome };
    };
    if (local !== undefined) {
      const result = nodeId !== canonicalNodeId ? refuse("not-canonical-machine")
        : !isLiveOperator(caller) ? refuse("operator-session-required", "operator-session-required")
        : !current() ? refuse("route-unavailable") : await this.#handleLocal(local, message, caller, deadline, current, refuse);
      return { type: "corpus.approval.result", requestId, nodeId, controlEpoch, result };
    }
    const accessAssertion = caller.operatorAccess?.assertion;
    const permitted = () => accessAssertion !== undefined && isLiveOperator(caller);
    const route = async (live = permitted): Promise<Reply> => {
      if (accessAssertion === undefined || !permitted()) return refuse("operator-session-required", "operator-session-required");
      if (nodeId !== canonicalNodeId) return refuse("not-canonical-machine");
      if (!current() || deadline.expired()) return refuse("route-unavailable");
      const authorityCaller: AuthorityCaller = { ownerId: caller.ownerId, epoch: 0, sessionKey: { nodeId, sessionId: `corpus.approval:${caller.ownerId}:${requestId}` } };
      let issuedRequest: string | undefined;
      const cancel = () => {
        if (issuedRequest === undefined || epochFor(nodeId) !== controlEpoch) return;
        const outcome = authority.dispatch(nodeId, authorityCaller, "cancel", { targetRequestId: issuedRequest },
          { deadline: Deadline.after(callDeadlineMs, this.#clock), mutation: false });
        if (outcome.kind === "dispatched") void outcome.settled.catch(() => undefined);
      };
      caller.signal.addEventListener("abort", cancel, { once: true });
      try {
        const outcome = request.op === "read"
          ? authority.dispatch(nodeId, authorityCaller, "corpus.approval.read", { accessAssertion }, { deadline, mutation: false })
          : authority.dispatch(nodeId, authorityCaller, "corpus.approval.save", {
              accessAssertion, saveId: request.saveId, rootId: request.rootId, approvalRequired: request.approvalRequired,
            }, { deadline, mutation: true, restartOperatorCurrent: live, onSent: (sentId) => { issuedRequest = sentId; } });
        if (outcome.kind === "refused") return refuse(outcome.reason);
        const { settlement } = await outcome.settled;
        if (request.op === "read" && !permitted()) return refuse("operator-session-required", "operator-session-required");
        if (settlement.outcome === "ok") return settlement.result;
        if (settlement.outcome === "unknown") return { outcome: request.op === "save" ? "unknown" : "refused" };
        const reason = settlement.reason;
        const code = typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string"
          ? reason.code : settlement.cause;
        if (code === "not-authorized") return refuse(code, "operator-session-required");
        return refuse(code, settlement.outcome);
      } finally {
        caller.signal.removeEventListener("abort", cancel);
      }
    };
    const dispatch = (live = permitted) => !permitted() || !current() || nodeId !== canonicalNodeId
      ? route()
      : withCurrentFenceReadiness<Promise<Reply>>({
          authority, nodeId, deadline, timer: this.#timer, runReady: () => live() ? route(live) : Promise.resolve(refuse(PERSON_CHECK_REFUSED, "refused", true)),
          onTimedOut: () => Promise.resolve(refuse("fence-unavailable")),
          onWaitRejected: () => Promise.resolve(refuse("fence-unavailable")),
        });
    let result: Reply | undefined;
    if (request.op === "save" && permitted() && caller.personWriteCheck !== undefined) {
      const { saveId, rootId, approvalRequired, personProof } = request;
      const proof = parsePersonProof(personProof);
      const checked = personProof !== undefined && proof === undefined ? { outcome: "refused" }
        : await caller.personWriteCheck(SWITCH_CORPUS_APPROVAL,
          personCheckContentDigest({ nodeId, controlEpoch, saveId, rootId, approvalRequired }), proof,
          async live => { result = await dispatch(live); });
      if (!personCheckCompleted(checked)) result = refuse(PERSON_CHECK_REFUSED, "refused", true);
    } else result = await dispatch();
    return { type: "corpus.approval.result", requestId, nodeId, controlEpoch, result: result ?? refuse(PERSON_CHECK_REFUSED, "refused", true) };
  }
}
