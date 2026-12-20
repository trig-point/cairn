import type { ErrorMessage } from "@cairn/contract";
import {
  MAX_PANE_READ_LINES,
  type ConnectorActionRequestFrame,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import {
  Deadline,
  monotonicNowMs,
  type MonotonicClock,
} from "@cairn/herdr-client";
import {
  withCurrentFenceReadiness,
  type FenceReadinessTimer,
} from "../connector-uplink/fence-readiness.ts";
import type {
  AuthorityCaller,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import type {
  AnswerAdmissionRefusal,
  AnswerWriteOutcome,
  AnswerWriteRequest,
  DaemonAnswerPort,
} from "./index.ts";

type AnswerActionName = Extract<UplinkActionName, "pane.input" | "pane.keys" | "agent.prompt">;
type AnswerActionPayload<TAction extends AnswerActionName> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];
type AnswerAuthority = Pick<MachineAuthorityRegistry, "dispatch"> & Partial<Pick<MachineAuthorityRegistry, "promptNotDispatched">> & Partial<
  Pick<MachineAuthorityRegistry, "controlReadiness" | "waitForCurrentFenceAcknowledgement">
>;

export type AnswerCapabilitiesFor = (
  nodeId: string,
) => readonly UplinkActionName[] | undefined;

export type RemoteAnswerPortOptions = Readonly<{
  authority: AnswerAuthority;
  capabilitiesFor: AnswerCapabilitiesFor;
  isConnectedFor?: (nodeId: string) => boolean;
  callDeadlineMs: number;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

export class RemoteAnswerPortError extends Error {
  public readonly routerCode: ErrorMessage["code"];
  public readonly uplinkReason: string | undefined;
  public readonly admissionVerdict: AnswerAdmissionRefusal | undefined;

  public constructor(
    message: string,
    routerCode: ErrorMessage["code"],
    uplinkReason?: string,
    admissionVerdict?: AnswerAdmissionRefusal,
  ) {
    super(message);
    this.name = "RemoteAnswerPortError";
    this.routerCode = routerCode;
    this.uplinkReason = uplinkReason;
    this.admissionVerdict = admissionVerdict;
  }
}

export class RemoteAnswerPort implements DaemonAnswerPort {
  readonly #authority: AnswerAuthority;
  readonly #capabilitiesFor: AnswerCapabilitiesFor;
  readonly #isConnectedFor: ((nodeId: string) => boolean) | undefined;
  readonly #callDeadlineMs: number;
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;

  public constructor(options: RemoteAnswerPortOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#isConnectedFor = options.isConnectedFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeoutHandle = setTimeout(callback, delayMs);
      return () => clearTimeout(timeoutHandle);
    });
  }

  public async readPane(nodeId: string, paneId: string, lines: number): Promise<string> {
    this.#requireCapability(nodeId, "pane.read");
    if (!Number.isSafeInteger(lines) || lines < 1 || lines > MAX_PANE_READ_LINES) {
      throw new RemoteAnswerPortError(
        `Remote pane.read rejected lines ${String(lines)} as invalid-payload`,
        "validation-failed",
        "invalid-payload",
      );
    }
    const outcome = this.#authority.dispatch(
      nodeId,
      readCaller(nodeId),
      "pane.read",
      { paneId, source: "visible", lines },
      {
        deadline: Deadline.after(this.#callDeadlineMs, this.#clock),
        mutation: false,
      },
    );
    if (outcome.kind === "refused") {
      throw this.#refusalError(nodeId, "pane.read", outcome.reason, outcome.diagnostic);
    }
    const settled = await outcome.settled;
    if (settled.settlement.outcome === "ok") {
      return settled.settlement.result.text;
    }
    if (settled.settlement.outcome === "unsupported") {
      throw new RemoteAnswerPortError(
        `Remote pane.read is unsupported on machine ${nodeId}`,
        "validation-failed",
        "unsupported-action",
      );
    }
    if (settled.settlement.outcome === "unknown") {
      const staleLeg = isStaleLegCause(settled.settlement.cause);
      throw new RemoteAnswerPortError(
        `Remote pane.read settled as unknown on machine ${nodeId}: ${staleLeg ? "stale-leg" : settled.settlement.cause}`,
        staleLeg ? "machine-not-connected" : "delivery-unconfirmed",
        staleLeg ? "stale-leg" : settled.settlement.cause,
      );
    }
    throw this.#refusalError(
      nodeId,
      "pane.read",
      refusalCodeOf(settled.settlement.reason),
    );
  }

  public async sendKeys(
    request: AnswerWriteRequest,
    keys: readonly string[],
  ): Promise<AnswerWriteOutcome> {
    return await this.#write(request, "pane.keys", {
      paneId: request.paneId,
      keys: [...keys],
    });
  }

  public async sendText(
    request: AnswerWriteRequest,
    text: string,
  ): Promise<AnswerWriteOutcome> {
    return await this.#write(request, "pane.input", {
      paneId: request.paneId,
      text,
    });
  }

  public async submitPrompt(
    request: AnswerWriteRequest,
    text: string,
  ): Promise<AnswerWriteOutcome> {
    return await this.#write(request, "agent.prompt", { paneId: request.paneId, text });
  }

  async #write<TAction extends AnswerActionName>(
    request: AnswerWriteRequest,
    action: TAction,
    payload: AnswerActionPayload<TAction>,
  ): Promise<AnswerWriteOutcome> {
    const startedAt = this.#clock();
    const notDispatched = (code: string): void => {
      if (action === "agent.prompt") this.#authority.promptNotDispatched?.(code, this.#clock() - startedAt, undefined);
    };
    const waitForDispatch = async () => {
      this.#requireConnection(request.nodeId, action);
      const deadline = Deadline.after(this.#callDeadlineMs, this.#clock);
      return await withCurrentFenceReadiness({
        authority: this.#authority,
        nodeId: request.nodeId,
        deadline,
        timer: this.#timer,
        runReady: () => {
          this.#requireCapability(request.nodeId, action);
          const admissionVerdict = request.admission.admit();
          if (admissionVerdict.kind !== "ok") {
            return { kind: "refused-before-dispatch" as const, admissionVerdict };
          }
          return {
            kind: "dispatched" as const,
            outcome: this.#authority.dispatch(
              request.nodeId,
              request.caller,
              action,
              payload as never,
              { deadline, mutation: true },
            ),
          };
        },
        onTimedOut: (readiness, currentFenceNumber) => {
          const unacknowledgedFence = readiness?.leg !== undefined
            && readiness.acknowledgedFence === undefined
            ? currentFenceNumber
            : undefined;
          const message = unacknowledgedFence === undefined
            ? `Remote ${action} call deadline expired while waiting for machine ${request.nodeId} fence readiness`
            : `Remote ${action} could not use machine ${request.nodeId} because fence ${unacknowledgedFence} was not acknowledged before the call deadline`;
          throw new RemoteAnswerPortError(message, "machine-not-connected", "not-connected");
        },
        onWaitRejected: (error) => {
          throw new RemoteAnswerPortError(
            `Remote ${action} could not wait for machine ${request.nodeId} fence readiness: ${String(error)}`,
            "internal",
          );
        },
      });
    };
    const outcome = await waitForDispatch().catch((failure: unknown) => {
      notDispatched(failure instanceof RemoteAnswerPortError ? failure.routerCode : "internal");
      throw failure;
    });
    if (outcome.kind === "refused-before-dispatch") {
      notDispatched(outcome.admissionVerdict.kind);
      return { kind: "admission-refused", verdict: outcome.admissionVerdict };
    }
    const dispatched = outcome.outcome;
    if (dispatched.kind === "refused") {
      return this.#writeRefusal(request, action, dispatched.reason, dispatched.diagnostic);
    }
    const settled = await dispatched.settled;
    if (settled.settlement.outcome === "ok") {
      return settled.settlement.result.accepted
        ? { kind: "written" }
        : { kind: "delivery-unconfirmed", message: `${action} was not accepted` };
    }
    if (settled.settlement.outcome === "unknown") {
      return {
        kind: "delivery-unconfirmed",
        message: `${action} settled as unknown: ${settled.settlement.cause}`,
      };
    }
    if (settled.settlement.outcome === "unsupported") {
      throw new RemoteAnswerPortError(
        `Remote ${action} is unsupported on machine ${request.nodeId}`,
        "validation-failed",
        "unsupported-action",
      );
    }
    return this.#writeRefusal(request, action, refusalCodeOf(settled.settlement.reason));
  }

  #requireCapability(nodeId: string, action: UplinkActionName): void {
    this.#requireConnection(nodeId, action);
    if (!this.#capabilitiesFor(nodeId)?.includes(action)) {
      throw new RemoteAnswerPortError(
        `Remote ${action} is unsupported on machine ${nodeId}`,
        "validation-failed",
        "unsupported-action",
      );
    }
  }

  #requireConnection(nodeId: string, action: UplinkActionName): void {
    if (this.#isConnectedFor?.(nodeId) === false) {
      throw new RemoteAnswerPortError(
        `Remote ${action} has no connector leg for machine ${nodeId}`,
        "machine-not-connected",
        "not-connected",
      );
    }
  }

  #refusalError(
    nodeId: string,
    action: UplinkActionName,
    reason: string,
    diagnostic?: string,
  ): RemoteAnswerPortError {
    return new RemoteAnswerPortError(
      `Remote ${action} was refused for machine ${nodeId}: ${reason}${diagnostic === undefined ? "" : `: ${diagnostic}`}`,
      routerCodeForRefusal(reason),
      reason,
    );
  }

  #writeRefusal<TAction extends AnswerActionName>(
    request: AnswerWriteRequest,
    action: TAction,
    reason: string,
    diagnostic?: string,
  ): AnswerWriteOutcome {
    if (reason === "not-authorized") {
      const admissionVerdict = request.admission.admit();
      if (admissionVerdict.kind !== "ok") {
        return {
          kind: "admission-refused",
          verdict: admissionVerdict,
        };
      }
    }
    if (reason === "not-found") {
      throw new RemoteAnswerPortError(
        `Remote ${action} could not find pane ${request.paneId} on machine ${request.nodeId}`,
        "not-found",
        reason,
      );
    }
    throw new RemoteAnswerPortError(
      `Remote ${action} was refused for machine ${request.nodeId}: ${reason}${diagnostic === undefined ? "" : `: ${diagnostic}`}`,
      routerCodeForRefusal(reason),
      reason,
    );
  }
}

export function createRemoteAnswerPort(options: RemoteAnswerPortOptions): RemoteAnswerPort {
  return new RemoteAnswerPort(options);
}

function refusalCodeOf(reason: unknown): string {
  if (typeof reason === "string") {
    return reason;
  }
  if (typeof reason === "object" && reason !== null && "code" in reason) {
    const code = reason.code;
    if (typeof code === "string") {
      return code;
    }
  }
  return String(reason);
}

function routerCodeForRefusal(reason: string): ErrorMessage["code"] {
  if (reason === "unsupported-action" || reason === "invalid-payload") {
    return "validation-failed";
  }
  if (reason === "not-found") {
    return "not-found";
  }
  if (
    reason === "not-connected"
    || reason === "stale-fence"
    || reason === "stale-daemon-generation"
    || reason === "stale-leg"
    || reason === "no-control-connection"
    || reason === "socket-not-open"
    || reason === "send-failed"
    || reason === "transport-failed"
  ) {
    return "machine-not-connected";
  }
  return "internal";
}

function isStaleLegCause(cause: string): boolean {
  return cause === "replaced" || cause === "leg-closed" || cause === "revoked";
}

function readCaller(nodeId: string): AuthorityCaller {
  return {
    sessionKey: { nodeId, sessionId: "pane.read" },
    ownerId: "pane.read",
    epoch: 0,
  };
}
