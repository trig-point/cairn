import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type {
  AuthorityOutcome,
  DispatchedSettlement,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import type { KillObservationPort } from "./report-flow.ts";
import { reReadEvidenceFrom, type CaptureEvidence, type ReReadEvidence } from "./report-verdict.ts";

export type RemoteKillObservationPortOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
  /** Each read's own deadline, separate from the close's, so the close's budget is untouched. */
  budgetMs: number;
  clock?: MonotonicClock;
}>;

/**
 * The kill report's two reads. Every outcome, including a refusal before sending and an unknown
 * after it, ends as evidence with a reason; nothing here throws, and no late reply is kept.
 */
export class RemoteKillObservationPort implements KillObservationPort {
  readonly #authority: Pick<MachineAuthorityRegistry, "dispatch">;
  readonly #capabilitiesFor: RemoteKillObservationPortOptions["capabilitiesFor"];
  readonly #budgetMs: number;
  readonly #clock: MonotonicClock;

  public constructor(options: RemoteKillObservationPortOptions) {
    if (!Number.isInteger(options.budgetMs) || options.budgetMs <= 0) {
      throw new RangeError("budgetMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#budgetMs = options.budgetMs;
    this.#clock = options.clock ?? monotonicNowMs;
  }

  public async captureProcesses(
    request: Parameters<KillObservationPort["captureProcesses"]>[0] & Readonly<{ conversationId?: string }>,
  ): Promise<CaptureEvidence> {
    if (!this.#advertises(request.nodeId, "pane.processes")) {
      return { kind: "unobserved", reason: "unsupported" };
    }
    const settled = await settle(
      () => this.#authority.dispatch(request.nodeId, request.caller, "pane.processes", {
        paneId: request.paneId,
        agentKind: request.agentKind,
        maxProcesses: request.maxProcesses,
        ...(request.conversationId === undefined ? {} : { conversationId: request.conversationId }),
      }, { deadline: this.#deadline(), mutation: false }),
      (settlement) => settlement.result,
    );
    if (settled.kind === "failed") {
      return { kind: "unobserved", reason: settled.reason };
    }
    const result = settled.result;
    if (result.status !== "observed") {
      return { kind: "unobserved", reason: result.reason };
    }
    return { kind: "ok", capture: result };
  }

  public async rereadProcesses(request: Parameters<KillObservationPort["rereadProcesses"]>[0]): Promise<ReReadEvidence> {
    if (!this.#advertises(request.nodeId, "process.status")) {
      return { kind: "failed", reason: "unsupported" };
    }
    const settled = await settle(
      () => this.#authority.dispatch(request.nodeId, request.caller, "process.status", {
        pids: request.pids,
        identityOnly: true,
      }, { deadline: this.#deadline(), mutation: false }),
      (settlement) => settlement.result,
    );
    if (settled.kind === "failed") {
      return { kind: "failed", reason: settled.reason };
    }
    return reReadEvidenceFrom(request.pids, settled.result);
  }

  #advertises(nodeId: string, action: UplinkActionName): boolean {
    return this.#capabilitiesFor(nodeId)?.includes(action) === true;
  }

  #deadline(): Deadline {
    return Deadline.after(this.#budgetMs, this.#clock);
  }
}

type Settled<TResult> =
  | Readonly<{ kind: "ok"; result: TResult }>
  | Readonly<{ kind: "failed"; reason: string }>;

async function settle<TAction extends UplinkActionName, TResult>(
  dispatch: () => AuthorityOutcome<TAction>,
  resultOf: (settlement: Extract<DispatchedSettlement<TAction>, Readonly<{ outcome: "ok" }>>) => TResult,
): Promise<Settled<TResult>> {
  let dispatched: AuthorityOutcome<TAction>;
  try {
    dispatched = dispatch();
  } catch (error: unknown) {
    return { kind: "failed", reason: `failed: ${describeFailure(error)}` };
  }
  if (dispatched.kind === "refused") {
    return { kind: "failed", reason: dispatched.reason };
  }
  let settlement: DispatchedSettlement<TAction>;
  try {
    settlement = (await dispatched.settled).settlement;
  } catch (error: unknown) {
    return { kind: "failed", reason: `failed: ${describeFailure(error)}` };
  }
  if (settlement.outcome === "ok") {
    return { kind: "ok", result: resultOf(settlement) };
  }
  if (settlement.outcome === "unknown") {
    return { kind: "failed", reason: `unknown-${settlement.cause}` };
  }
  return { kind: "failed", reason: refusalCodeOf(settlement.reason, settlement.cause) };
}

function refusalCodeOf(reason: unknown, fallback: string): string {
  if (typeof reason === "string") {
    return reason;
  }
  if (typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string") {
    return reason.code;
  }
  return fallback;
}

function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
