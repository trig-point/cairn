import type { ErrorMessage } from "@cairn/contract";
import { MAX_PANE_READ_LINES } from "@cairn/contract/fleet";
import type { PaneObserver } from "./index.ts";

const MAX_REMOTE_PANE_READ_LINES = MAX_PANE_READ_LINES;

type RemotePaneReadPayload = Readonly<{
  paneId: string;
  lines: number;
  source: "visible" | "recent";
}>;

type RemotePaneReadSettlement =
  | Readonly<{ outcome: "ok"; text: string }>
  | Readonly<{ outcome: "refused" | "unsupported"; reason: unknown }>
  | Readonly<{ outcome: "unknown"; cause: string }>;

export type RemotePaneReadDispatcher = Readonly<{
  dispatchRead(
    nodeId: string,
    payload: RemotePaneReadPayload,
  ): Promise<RemotePaneReadSettlement>;
}>;

export type RemotePaneReadCapability = (nodeId: string) => boolean;

export type RemotePaneObserverOptions = Readonly<{
  dispatcher: RemotePaneReadDispatcher;
  hasCapability: RemotePaneReadCapability;
  isConnected?: RemotePaneReadCapability;
}>;

class RemotePaneObserverError extends Error {
  public readonly routerCode: ErrorMessage["code"];
  public readonly uplinkReason: string;

  public constructor(
    message: string,
    routerCode: ErrorMessage["code"],
    uplinkReason: string,
  ) {
    super(message);
    this.name = "RemotePaneObserverError";
    this.routerCode = routerCode;
    this.uplinkReason = uplinkReason;
  }
}

export class RemotePaneObserver implements PaneObserver {
  readonly #dispatcher: RemotePaneReadDispatcher;
  readonly #hasCapability: RemotePaneReadCapability;
  readonly #isConnected: RemotePaneReadCapability | undefined;

  public constructor(options: RemotePaneObserverOptions) {
    this.#dispatcher = options.dispatcher;
    this.#hasCapability = options.hasCapability;
    this.#isConnected = options.isConnected;
  }

  public async readRecent(nodeId: string, paneId: string, lines: number): Promise<string> {
    if (this.#isConnected?.(nodeId) === false) {
      throw new RemotePaneObserverError(
        `Remote pane observation machine ${nodeId} has no control leg`,
        "machine-not-connected",
        "not-connected",
      );
    }
    if (!this.#hasCapability(nodeId)) {
      throw capabilityAbsentError(nodeId);
    }
    if (
      !Number.isSafeInteger(lines)
      || lines < 1
      || lines > MAX_REMOTE_PANE_READ_LINES
    ) {
      throw new RemotePaneObserverError(
        `Remote pane observation rejected ${String(lines)} lines for machine ${nodeId}`,
        "validation-failed",
        "invalid-payload",
      );
    }
    const settlement = await this.#dispatcher.dispatchRead(nodeId, {
      paneId,
      lines,
      source: "recent",
    });
    if (settlement.outcome === "ok") {
      return settlement.text;
    }
    if (settlement.outcome === "unsupported") {
      throw capabilityAbsentError(nodeId);
    }
    if (settlement.outcome === "unknown") {
      const staleLeg = isStaleLegCause(settlement.cause);
      throw new RemotePaneObserverError(
        `Remote pane observation settled as unknown on machine ${nodeId}: ${staleLeg ? "stale-leg" : settlement.cause}`,
        staleLeg ? "machine-not-connected" : "delivery-unconfirmed",
        staleLeg ? "stale-leg" : settlement.cause,
      );
    }
    const reason = reasonText(settlement.reason);
    if (reason === "budget-expired") {
      // A read that ran out of time confirms nothing, as an unknown settlement did before CAI-2134.
      throw new RemotePaneObserverError(
        `Remote pane observation ran out of time on machine ${nodeId}: ${reason}`,
        "delivery-unconfirmed",
        reason,
      );
    }
    throw new RemotePaneObserverError(
      `Remote pane observation was refused on machine ${nodeId}: ${reason}`,
      routerCodeForRefusal(reason),
      reason,
    );
  }
}

function capabilityAbsentError(nodeId: string): RemotePaneObserverError {
  return new RemotePaneObserverError(
    `Remote pane observation capability-absent for machine ${nodeId}`,
    "validation-failed",
    "unsupported-action",
  );
}

function isStaleLegCause(cause: string): boolean {
  return cause === "stale-leg"
    || cause === "replaced"
    || cause === "leg-closed"
    || cause === "revoked";
}

function reasonText(reason: unknown): string {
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
