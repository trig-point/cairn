import type { Deadline } from "@cairn/herdr-client";
import type { ConnectorActionRequestFrame, UplinkActionName } from "@cairn/contract/fleet";
import type {
  AuthorityCaller,
  AuthorityOutcome,
  DispatchedSettlement,
} from "../src/connector-uplink/machine-authority.ts";

/*
 * Stands in for MachineAuthorityRegistry, the sidecar's side of the uplink to a machine's
 * connector: it records each dispatched action and answers with a scripted outcome, so a test
 * decides what the connector would have replied without a socket or a connector process.
 */

export type AuthorityPayload<TAction extends UplinkActionName> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];

export type AuthorityDispatchOptions = Readonly<{
  deadline: Deadline;
  mutation: boolean;
  onSent?: () => void;
}>;

export type PaneCloseAuthorityOutcome = AuthorityOutcome<"pane.close">;
export type PaneCloseSettlement = DispatchedSettlement<"pane.close">;

export function acceptedSettlement(): PaneCloseSettlement {
  return {
    requestId: "request",
    action: "pane.close",
    outcome: "ok",
    cause: "reply",
    result: { accepted: true },
  };
}

export function dispatchedSettlement(settlement: PaneCloseSettlement): PaneCloseAuthorityOutcome {
  return {
    kind: "dispatched",
    settled: Promise.resolve({ settlement, provenance: "not-applicable" }),
  };
}

export class RemoteAuthorityDouble {
  readonly #outcome: PaneCloseAuthorityOutcome;
  readonly #throwDispatch: Error | undefined;
  public readonly dispatchOptions: AuthorityDispatchOptions[] = [];
  public readonly calls: Array<Readonly<{
    nodeId: string;
    caller: AuthorityCaller;
    action: UplinkActionName;
    payload: unknown;
  }>> = [];

  public constructor(options: Readonly<{
    outcome: PaneCloseAuthorityOutcome;
    throwDispatch?: unknown;
  }>) {
    this.#outcome = options.outcome;
    this.#throwDispatch = options.throwDispatch;
  }

  public dispatch<TAction extends UplinkActionName>(
    nodeId: string,
    caller: AuthorityCaller,
    action: TAction,
    payload: AuthorityPayload<TAction>,
    options: AuthorityDispatchOptions,
  ): AuthorityOutcome<TAction> {
    if (this.#throwDispatch !== undefined) {
      throw this.#throwDispatch;
    }
    this.calls.push({ nodeId, caller, action, payload });
    this.dispatchOptions.push(options);
    if (action !== "pane.close") {
      throw new Error(`unexpected authority action ${action}`);
    }
    if (this.#outcome.kind === "dispatched") options.onSent?.();
    return this.#outcome as unknown as AuthorityOutcome<TAction>;
  }
}

/** Holds the fence acknowledgement until `release`, so the test decides when a port may dispatch. */
export class HeldFenceAuthority extends RemoteAuthorityDouble {
  public readonly waitStarted: Promise<void>;
  protected legConnected = true;
  #markWaitStarted: () => void = () => undefined;
  #resolveAcknowledged: ((fence: number) => void) | undefined;
  #acknowledged = false;

  public constructor() {
    super({ outcome: dispatchedSettlement(acceptedSettlement()) });
    this.waitStarted = new Promise((resolve) => {
      this.#markWaitStarted = resolve;
    });
  }

  public controlReadiness(): Readonly<{
    leg: object | undefined;
    acknowledgedFence: number | undefined;
  }> {
    return {
      leg: this.legConnected ? this : undefined,
      acknowledgedFence: this.#acknowledged ? 1 : undefined,
    };
  }

  public waitForCurrentFenceAcknowledgement(): Readonly<{
    acknowledged: Promise<number>;
    currentFence(): number;
    cancel(): void;
  }> | undefined {
    if (!this.legConnected) {
      return undefined;
    }
    this.#markWaitStarted();
    const acknowledged = new Promise<number>((resolve) => {
      this.#resolveAcknowledged = resolve;
    });
    return {
      acknowledged,
      currentFence: () => 1,
      cancel: () => undefined,
    };
  }

  public release(): void {
    this.#acknowledged = true;
    this.#resolveAcknowledged?.(1);
  }

  protected resolveWait(): void {
    this.#resolveAcknowledged?.(1);
  }
}

export class ControlLegDropAuthority extends HeldFenceAuthority {
  public get connected(): boolean {
    return this.legConnected;
  }

  public dropControlLeg(): void {
    this.legConnected = false;
    this.resolveWait();
  }
}
