import { isLiveOperator, type VerifiedOperatorAccess } from "../access/index.ts";
import { type CorpusApprovalMessage, type CorpusApprovalResultMessage } from "@cairn/contract";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import { withCurrentFenceReadiness, type FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { AuthorityCaller, MachineAuthorityRegistry } from "../connector-uplink/machine-authority.ts";

type ApprovalCaller = Readonly<{
  version: number;
  ownerId: string;
  operatorAccess?: VerifiedOperatorAccess;
  signal: AbortSignal;
}>;

type Options = Readonly<{
  authority: MachineAuthorityRegistry;
  canonicalNodeId: string;
  epochFor: (nodeId: string) => string | undefined;
  callDeadlineMs: number;
  onRefusal: (event: string) => void;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

type Reply = CorpusApprovalResultMessage["result"];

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

  async handle(message: CorpusApprovalMessage, caller: ApprovalCaller): Promise<CorpusApprovalResultMessage> {
    const { requestId, nodeId, controlEpoch, request } = message;
    const { authority, canonicalNodeId, epochFor, callDeadlineMs, onRefusal } = this.#options;
    const deadline = Deadline.after(callDeadlineMs, this.#clock);
    const accessAssertion = caller.operatorAccess?.assertion;
    const permitted = () => accessAssertion !== undefined && isLiveOperator(caller);
    const current = () => !caller.signal.aborted && epochFor(nodeId) === controlEpoch;
    const refuse = (reason: string, outcome: "refused" | "unsupported" | "operator-session-required" = "refused"): Reply => {
      if (request.op === "save") onRefusal(JSON.stringify({
        action: "corpus-approval-save-refused", reason, nodeId, saveId: request.saveId,
        accessIdentity: caller.operatorAccess?.email ?? null,
      }));
      return { outcome };
    };
    const route = async (): Promise<Reply> => {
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
            }, { deadline, mutation: true, onSent: (sentId) => { issuedRequest = sentId; } });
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
    const result = !permitted() || !current() || nodeId !== canonicalNodeId
      ? await route()
      : await withCurrentFenceReadiness<Promise<Reply>>({
          authority, nodeId, deadline, timer: this.#timer, runReady: route,
          onTimedOut: () => Promise.resolve(refuse("fence-unavailable")),
          onWaitRejected: () => Promise.resolve(refuse("fence-unavailable")),
        });
    return { type: "corpus.approval.result", requestId, nodeId, controlEpoch, result };
  }
}
