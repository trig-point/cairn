import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type { AgentForgetMessage, ServerMessage } from "@cairn/contract";
import type { AgentForgetOutcome, UplinkActionName } from "@cairn/contract/fleet";
import type {
  AuthorityOutcome,
  AuthorityCaller,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import {
  withCurrentFenceReadiness,
  type FenceReadinessTimer,
} from "../connector-uplink/fence-readiness.ts";
import type { KillTargetRecord } from "../feed/index.ts";
import type { LaneReservations } from "../spawn/reservations.ts";

export type ForgetFeedView = Readonly<{
  lookupKillTarget(nodeId: string, agentId: string): KillTargetRecord | undefined;
}>;

export type ForgetHandlerOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  feed: ForgetFeedView;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
  isConnectedFor: (nodeId: string) => boolean;
  callDeadlineMs: number;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
  reservations?: Pick<LaneReservations, "prepareForget"> | undefined;
  onDiagnostic?: (error: unknown) => void;
}>;

type ForgetResultKind = AgentForgetOutcome | "no_leg";
type ReadyForgetOutcome =
  | Readonly<{ kind: "completed"; reply: ServerMessage }>
  | Readonly<{
      kind: "dispatched";
      outcome: AuthorityOutcome<"agent.forget">;
      clearStart: (() => void) | undefined;
    }>;

function errorMessage(
  requestId: string,
  code: "not-implemented" | "internal" | "unauthorized",
  message: string,
): ServerMessage {
  return { type: "error", requestId, code, message };
}

function refusalReason(reason: unknown): string {
  if (typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string") {
    // A connector's own sentence says more than the code, and the page shows this line.
    return "cause" in reason && typeof reason.cause === "string" ? reason.cause : reason.code;
  }
  return String(reason);
}

/** No session means no lease, so the caller is keyed to this request alone, the way a spawn is. */
function forgetCaller(message: AgentForgetMessage, ownerId: string): AuthorityCaller {
  return {
    sessionKey: { nodeId: message.nodeId, sessionId: `forget:${ownerId}:${message.requestId}` },
    ownerId,
    epoch: 0,
  };
}

export class AgentForgetHandler {
  readonly #authority: MachineAuthorityRegistry;
  readonly #feed: ForgetFeedView;
  readonly #capabilitiesFor: ForgetHandlerOptions["capabilitiesFor"];
  readonly #isConnectedFor: ForgetHandlerOptions["isConnectedFor"];
  readonly #callDeadlineMs: number;
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;
  readonly #reservations: ForgetHandlerOptions["reservations"];
  readonly #onDiagnostic: NonNullable<ForgetHandlerOptions["onDiagnostic"]>;

  public constructor(options: ForgetHandlerOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#reservations = options.reservations;
    this.#onDiagnostic = options.onDiagnostic ?? console.error;
    this.#feed = options.feed;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#isConnectedFor = options.isConnectedFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeoutHandle = setTimeout(callback, delayMs);
      return () => clearTimeout(timeoutHandle);
    });
  }

  public async handle(message: AgentForgetMessage, ownerId: string, current?: () => boolean): Promise<ServerMessage> {
    if (!this.#isConnectedFor(message.nodeId)) {
      return this.#result(message, "no_leg");
    }
    const deadline = Deadline.after(this.#callDeadlineMs, this.#clock);
    const readyOutcome = await withCurrentFenceReadiness<ReadyForgetOutcome>({
      authority: this.#authority,
      nodeId: message.nodeId,
      deadline,
      timer: this.#timer,
      runReady: () => {
        if (current?.() === false) return { kind: "completed", reply: errorMessage(message.requestId, "unauthorized", "Operator sign-in required") };
        if (!(this.#capabilitiesFor(message.nodeId) ?? []).includes("agent.forget")) {
          return {
            kind: "completed",
            reply: errorMessage(
              message.requestId,
              "not-implemented",
              `Node ${message.nodeId} does not offer agent.forget`,
            ),
          };
        }
        const record = this.#feed.lookupKillTarget(message.nodeId, message.agentId);
        if (record === undefined
          || record.occurrenceId !== message.occurrenceId
          || record.paneId !== message.paneId) {
          return { kind: "completed", reply: this.#result(message, "unknown_agent") };
        }
        // The connector requires Herdr's sequence to recheck the occupant before closing.
        if (record.stateChangeSeq === undefined) {
          return { kind: "completed", reply: this.#result(message, "unknown_agent") };
        }
        // Forget skips the lease because a starting agent has none, so an agent with a session must never reach it: that one is Kill's, under its lease.
        if (record.sessionId !== undefined) {
          return { kind: "completed", reply: this.#result(message, "live_agent") };
        }
        return {
          kind: "dispatched",
          clearStart: this.#reservations?.prepareForget(message, ownerId),
          outcome: this.#authority.dispatch(
            message.nodeId,
            forgetCaller(message, ownerId),
            "agent.forget",
            {
              agentId: message.agentId,
              paneId: message.paneId,
              expectedStateChangeSeq: record.stateChangeSeq,
              ...(message.agentName === undefined ? {} : { agentName: message.agentName }),
            },
            { deadline, mutation: true },
          ),
        };
      },
      onTimedOut: () => ({ kind: "completed", reply: this.#result(message, "no_leg") }),
      onWaitRejected: () => ({
        kind: "completed",
        reply: errorMessage(message.requestId, "internal", "Forget could not wait for machine fence readiness"),
      }),
    });
    if (readyOutcome.kind === "completed") {
      return readyOutcome.reply;
    }
    const outcome = readyOutcome.outcome;
    if (outcome.kind === "refused") {
      if (outcome.reason === "not-connected") {
        return this.#result(message, "no_leg");
      }
      return errorMessage(
        message.requestId,
        "internal",
        `Forget of agent ${message.agentId} was refused: ${outcome.reason}`,
      );
    }
    const settled = await outcome.settled;
    if (settled.settlement.outcome === "refused") {
      return errorMessage(
        message.requestId,
        "internal",
        `Forget of agent ${message.agentId} was refused by its machine: ${refusalReason(settled.settlement.reason)}`,
      );
    }
    if (settled.settlement.outcome !== "ok") {
      return errorMessage(
        message.requestId,
        "internal",
        `Forget of agent ${message.agentId} did not settle: ${settled.settlement.outcome}`,
      );
    }
    const { kind } = settled.settlement.result;
    if (kind === "pane_closed" || kind === "record_dropped" || kind === "record_kept") {
      try {
        readyOutcome.clearStart?.();
      } catch (error) {
        this.#onDiagnostic(new Error("Could not clear the start reservation", { cause: error }));
      }
    }
    return this.#result(message, kind);
  }

  #result(message: AgentForgetMessage, kind: ForgetResultKind): ServerMessage {
    return {
      type: "agent.forget.result",
      requestId: message.requestId,
      nodeId: message.nodeId,
      agentId: message.agentId,
      occurrenceId: message.occurrenceId,
      kind,
    };
  }
}
