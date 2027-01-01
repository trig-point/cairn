import { MAXIMUM_TIMER_DELAY_MILLISECONDS } from "@cairn/contract/config";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type { UplinkActionName } from "@cairn/contract/fleet";
import {
  KillCapabilityAbsent,
  type KillCloseOutcome,
  type KillCloseRequest,
  type KillDaemonPort,
} from "./index.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityOutcome,
  type DispatchedSettlement,
} from "../connector-uplink/machine-authority.ts";
import {
  withCurrentFenceReadiness,
  type FenceReadinessTimer,
} from "../connector-uplink/fence-readiness.ts";

export type KillCapabilitiesFor = (nodeId: string) => readonly UplinkActionName[] | undefined;
export type KillFeedGenerationFor = (nodeId: string) => number | undefined;

export type RemoteKillPortOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  capabilitiesFor: KillCapabilitiesFor;
  isConnectedFor?: (nodeId: string) => boolean;
  /** compose.ts must supply the machine feed source's current generation, the same counter the consumer stamps onto retained records, so feed resets cannot make this pre-check vacuous. */
  feedGenerationFor: KillFeedGenerationFor;
  callDeadlineMs: number;
  closeCaptureMaxBudgetFor?: (nodeId: string) => number | undefined;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

export class RemoteKillPort implements KillDaemonPort {
  readonly #authority: MachineAuthorityRegistry;
  readonly #capabilitiesFor: KillCapabilitiesFor;
  readonly #isConnectedFor: ((nodeId: string) => boolean) | undefined;
  readonly #feedGenerationFor: KillFeedGenerationFor;
  readonly #callDeadlineMs: number;
  readonly #closeCaptureMaxBudgetFor: RemoteKillPortOptions["closeCaptureMaxBudgetFor"];
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;

  public constructor(options: RemoteKillPortOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#isConnectedFor = options.isConnectedFor;
    this.#feedGenerationFor = options.feedGenerationFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#closeCaptureMaxBudgetFor = options.closeCaptureMaxBudgetFor;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeoutHandle = setTimeout(callback, delayMs);
      return () => clearTimeout(timeoutHandle);
    });
  }

  public async closePane(request: KillCloseRequest): Promise<KillCloseOutcome> {
    if (this.#isConnectedFor?.(request.nodeId) === false) {
      return {
        kind: "not-connected",
        message: `Node ${request.nodeId} is not a connected machine`,
      };
    }
    const startedAtMs = this.#clock();
    const extraCaptureBudgetMs = request.extraCaptureBudgetMs ?? 0;
    const budgetFor = (maximum: number | undefined): number => Math.max(this.#callDeadlineMs,
      Math.min(MAXIMUM_TIMER_DELAY_MILLISECONDS, this.#callDeadlineMs + extraCaptureBudgetMs, maximum ?? 0));
    const deadline = Deadline.at(startedAtMs + budgetFor(this.#closeCaptureMaxBudgetFor?.(request.nodeId)), this.#clock);
    type ReadyKillOutcome =
      | Readonly<{ kind: "completed"; outcome: KillCloseOutcome }>
      | Readonly<{
          kind: "dispatched";
          outcome: Extract<AuthorityOutcome<"pane.close">, { kind: "dispatched" }>;
        }>;
    const readyOutcome = await withCurrentFenceReadiness<ReadyKillOutcome>({
      authority: this.#authority,
      nodeId: request.nodeId,
      deadline,
      timer: this.#timer,
      runReady: () => {
        if (this.#isConnectedFor?.(request.nodeId) === false) {
          return {
            kind: "completed" as const,
            outcome: {
              kind: "not-connected" as const,
              message: `Node ${request.nodeId} is not a connected machine`,
            },
          };
        }
        if (!this.#capabilitiesFor(request.nodeId)?.includes("pane.close")) {
          throw new KillCapabilityAbsent(
            `Machine ${request.nodeId} does not advertise the pane.close capability`,
          );
        }

        const currentGeneration = this.#feedGenerationFor(request.nodeId);
        if (
          request.expectedGeneration === undefined
          || currentGeneration === undefined
          || currentGeneration !== request.expectedGeneration
        ) {
          return {
            kind: "completed" as const,
            outcome: {
              kind: "stale-target" as const,
              ...(request.expectedGeneration !== undefined && currentGeneration !== request.expectedGeneration ? { feedChanged: true as const } : {}),
              message: `Remote close of pane ${request.paneId} was proven under feed generation ${formatGeneration(request.expectedGeneration)}, but the current generation is ${formatGeneration(currentGeneration)}`,
            },
          };
        }

        // Nothing may be awaited between this check and the dispatch: the target, the caller and
        // the lease are only known to still hold at this instant.
        const closeDeadline = Deadline.at(Math.min(deadline.atMs,
          startedAtMs + budgetFor(this.#closeCaptureMaxBudgetFor?.(request.nodeId))), this.#clock);
        let dispatched: AuthorityOutcome<"pane.close">;
        try {
          const verdict = request.admission.admit();
          if (verdict.kind !== "ok") {
            return {
              kind: "completed" as const,
              outcome: {
                kind: "admission-refused" as const,
                verdict,
                message: `Remote close of pane ${request.paneId} on node ${request.nodeId} was refused at the write boundary: ${verdict.kind}`,
              },
            };
          }
          dispatched = this.#authority.dispatch(
            request.nodeId,
            request.caller,
            "pane.close",
            { paneId: request.paneId, ...(request.processCapture === undefined ? {} : { processCapture: request.processCapture }) },
            { deadline: closeDeadline, mutation: true,
              onSent: () => request.onWriteAttempted(extraCaptureBudgetMs > 0 ? Math.ceil(closeDeadline.remainingMs()) : undefined) },
          );
        } catch (error: unknown) {
          return {
            kind: "completed" as const,
            outcome: { kind: "failed" as const, message: describeFailure(error) },
          };
        }
        if (dispatched.kind === "refused") {
          return {
            kind: "completed" as const,
            outcome: authorityRefusal(request, dispatched.reason, dispatched.diagnostic),
          };
        }
        return { kind: "dispatched" as const, outcome: dispatched };
      },
      onTimedOut: () => ({
        kind: "completed" as const,
        outcome: {
          kind: "not-connected" as const,
          message: `Remote close of pane ${request.paneId} on node ${request.nodeId} timed out waiting for fence readiness`,
        },
      }),
      onWaitRejected: (error) => ({
        kind: "completed" as const,
        outcome: { kind: "failed" as const, message: describeFailure(error) },
      }),
    });
    if (readyOutcome.kind === "completed") {
      return readyOutcome.outcome;
    }
    const dispatched = readyOutcome.outcome;

    try {
      const settled = await dispatched.settled;
      return settlementOutcome(request, settled.settlement);
    } catch (error: unknown) {
      if (error instanceof KillCapabilityAbsent) {
        throw error;
      }
      return { kind: "failed", message: describeFailure(error) };
    }
  }
}

function authorityRefusal(
  request: KillCloseRequest,
  reason: string,
  diagnostic?: string,
): KillCloseOutcome {
  const message = `Remote authority refused to close pane ${request.paneId} on node ${request.nodeId}: ${reason}${diagnostic === undefined ? "" : `: ${diagnostic}`}`;
  if (reason === "stale-daemon-generation") {
    return { kind: "stale-target", message };
  }
  if (reason === "not-authorized") {
    try {
      const verdict = request.admission.admit();
      if (verdict.kind !== "ok") {
        return { kind: "admission-refused", verdict, message };
      }
    } catch (error: unknown) {
      return { kind: "failed", message: `${message}: ${describeFailure(error)}` };
    }
  }
  return { kind: "failed", message };
}

function settlementOutcome(
  request: KillCloseRequest,
  settlement: DispatchedSettlement<"pane.close">,
): KillCloseOutcome {
  if (settlement.outcome === "ok") {
    return { kind: "accepted", ...(settlement.result.processCapture === undefined ? {} : { processCapture: settlement.result.processCapture }) };
  }
  if (settlement.outcome === "unknown") {
    return {
      kind: "unknown",
      message: `Remote close of pane ${request.paneId} on node ${request.nodeId} settled as unknown (${settlement.cause})`,
    };
  }
  if (settlement.outcome === "unsupported") {
    throw new KillCapabilityAbsent(
      `Machine ${request.nodeId} does not support the pane.close capability`,
    );
  }
  const refusalCode = refusalCodeOf(settlement.reason, settlement.cause);
  const message = `Remote authority refused to close pane ${request.paneId} on node ${request.nodeId}: ${refusalCode}`;
  if (refusalCode === "stale-daemon-generation") {
    return { kind: "stale-target", message };
  }
  const daemonCode = daemonCodeFor(refusalCode);
  if (settlement.cause === "reply" && daemonCode !== undefined) {
    return { kind: "refused", daemonCode, message };
  }
  return { kind: "failed", message };
}

function daemonCodeFor(refusalCode: string): string | undefined {
  if (refusalCode === "pane_not_found" || refusalCode === "confirmation_required") {
    return refusalCode;
  }
  if (refusalCode === "not-found") {
    return "pane_not_found";
  }
  if (refusalCode === "daemon-refused") {
    return "confirmation_required";
  }
  return undefined;
}

function refusalCodeOf(reason: unknown, fallback: string): string {
  if (typeof reason === "string") {
    return reason;
  }
  if (typeof reason === "object" && reason !== null && "code" in reason) {
    const code = reason.code;
    if (typeof code === "string") {
      return code;
    }
  }
  return fallback;
}

function formatGeneration(generation: number | undefined): string {
  return generation === undefined ? "none" : String(generation);
}

function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
