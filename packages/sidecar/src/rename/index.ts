import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import {
  isValidAgentName,
  type AgentRenameMessage,
  type AgentRenameResultMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type {
  AuthorityCaller,
  AuthorityOutcome,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";
import {
  withCurrentFenceReadiness,
  type FenceReadinessTimer,
} from "../connector-uplink/fence-readiness.ts";
import type { KillTargetRecord } from "../feed/index.ts";
import { afterTakeover, occurrenceLeaseKey, type LeaseKey, type LeaseRegistry, type LeaseTakeover } from "../lease/index.ts";

export type RenameFeedView = Readonly<{
  lookupKillTarget(nodeId: string, agentId: string): KillTargetRecord | undefined;
}>;

export type RenameHandlerOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  feed: RenameFeedView;
  leases: Pick<LeaseRegistry, "authorizeSessionMutation">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
  isConnectedFor: (nodeId: string) => boolean;
  callDeadlineMs: number;
  /** How long the browser waits for the feed to show the new name; the kill departure window. */
  feedDueMs: number;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

type RenameOutcome = AgentRenameResultMessage["outcome"];

type ReadyRenameOutcome =
  | Readonly<{ kind: "completed"; reply: ServerMessage }>
  | Readonly<{ kind: "dispatched"; outcome: AuthorityOutcome<"agent.rename"> }>;

/** Herdr's refusals that the operator can act on; anything else is an error. */
const REFUSAL_OUTCOMES: ReadonlyMap<string, RenameOutcome> = new Map([
  ["name-taken", "name-taken"],
  ["invalid-name", "invalid-name"],
  ["busy", "agent-starting"],
]);

function errorMessage(requestId: string, code: ErrorMessage["code"], message: string): ErrorMessage {
  return { type: "error", requestId, code, message };
}

export function refusalCode(reason: unknown): string {
  if (typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string") {
    return reason.code;
  }
  return String(reason);
}

/** Sets an agent's herdr name under the input lease; the fleet learns the new name from the feed. */
export class AgentRenameHandler {
  readonly #authority: MachineAuthorityRegistry;
  readonly #feed: RenameFeedView;
  readonly #leases: RenameHandlerOptions["leases"];
  readonly #capabilitiesFor: RenameHandlerOptions["capabilitiesFor"];
  readonly #isConnectedFor: RenameHandlerOptions["isConnectedFor"];
  readonly #callDeadlineMs: number;
  readonly #feedDueMs: number;
  readonly #clock: MonotonicClock;
  readonly #timer: FenceReadinessTimer;

  public constructor(options: RenameHandlerOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    if (!Number.isInteger(options.feedDueMs) || options.feedDueMs <= 0) {
      throw new RangeError("feedDueMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#feed = options.feed;
    this.#leases = options.leases;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#isConnectedFor = options.isConnectedFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#feedDueMs = options.feedDueMs;
    this.#clock = options.clock ?? monotonicNowMs;
    this.#timer = options.timer ?? ((callback, delayMs) => {
      const timeoutHandle = setTimeout(callback, delayMs);
      return () => clearTimeout(timeoutHandle);
    });
  }

  public async handle(request: AgentRenameMessage, ownerId: string, current?: () => boolean,
    takeover?: LeaseTakeover): Promise<ServerMessage> {
    let message = request;
    if (!isValidAgentName(message.name)) {
      return this.#result(message, "invalid-name");
    }
    const record = this.#feed.lookupKillTarget(message.nodeId, message.agentId);
    if (record === undefined || record.occurrenceId !== message.occurrenceId) {
      return errorMessage(
        message.requestId,
        "target-not-found",
        `Occurrence ${message.occurrenceId} of agent ${message.agentId} is not on node ${message.nodeId}`,
      );
    }
    // The record's session picks the lease, never the request, so a lease on one agent cannot rename another.
    const leaseKey: LeaseKey = record.sessionId === undefined
      ? occurrenceLeaseKey(message.nodeId, record.occurrenceId)
      : { nodeId: message.nodeId, sessionId: record.sessionId };
    const taken = afterTakeover(message, leaseKey, takeover);
    if ("code" in taken) return taken;
    message = taken;
    const authorization = this.#leases.authorizeSessionMutation(leaseKey, ownerId, message.epoch);
    if (!authorization.ok) {
      return errorMessage(
        message.requestId,
        authorization.reason,
        `Owner ${ownerId} does not hold the input lease for agent ${message.agentId} at epoch ${String(message.epoch)}`,
      );
    }
    if (!this.#isConnectedFor(message.nodeId)) {
      return errorMessage(message.requestId, "machine-not-connected", `Node ${message.nodeId} is not connected`);
    }
    const caller: AuthorityCaller = { sessionKey: leaseKey, ownerId, epoch: message.epoch };
    const deadline = Deadline.after(this.#callDeadlineMs, this.#clock);
    const readyOutcome = await withCurrentFenceReadiness<ReadyRenameOutcome>({
      authority: this.#authority,
      nodeId: message.nodeId,
      deadline,
      timer: this.#timer,
      runReady: () => {
        if (current?.() === false) return { kind: "completed", reply: errorMessage(message.requestId, "unauthorized", "Operator sign-in required") };
        // An older connector drops an action it cannot parse without replying, so ask first.
        if (!(this.#capabilitiesFor(message.nodeId) ?? []).includes("agent.rename")) {
          return { kind: "completed", reply: this.#result(message, "unsupported") };
        }
        return {
          kind: "dispatched",
          outcome: this.#authority.dispatch(
            message.nodeId,
            caller,
            "agent.rename",
            {
              paneId: record.paneId,
              name: message.name,
              occupant: { terminalId: record.terminalId, sessionId: record.sessionId ?? null },
            },
            { deadline, mutation: true },
          ),
        };
      },
      onTimedOut: () => ({
        kind: "completed",
        reply: errorMessage(message.requestId, "machine-not-connected", `Node ${message.nodeId} was not ready in time`),
      }),
      onWaitRejected: () => ({
        kind: "completed",
        reply: errorMessage(message.requestId, "internal", "Rename could not wait for machine fence readiness"),
      }),
    });
    if (readyOutcome.kind === "completed") {
      return readyOutcome.reply;
    }
    const outcome = readyOutcome.outcome;
    if (outcome.kind === "refused") {
      if (outcome.reason === "not-connected") {
        return errorMessage(message.requestId, "machine-not-connected", `Node ${message.nodeId} is not connected`);
      }
      if (outcome.reason === "not-authorized") {
        return errorMessage(message.requestId, "no-lease", `Rename of agent ${message.agentId} is not authorized`);
      }
      return errorMessage(message.requestId, "internal", `Rename of agent ${message.agentId} was refused: ${outcome.reason}`);
    }
    const { settlement } = await outcome.settled;
    switch (settlement.outcome) {
      case "ok":
        return this.#result(message, "renamed", settlement.result.name);
      case "unsupported":
        return this.#result(message, "unsupported");
      case "refused": {
        const code = refusalCode(settlement.reason);
        const refusal = REFUSAL_OUTCOMES.get(code);
        if (refusal !== undefined) {
          return this.#result(message, refusal);
        }
        if (code === "not-found") {
          return errorMessage(message.requestId, "target-not-found", `Agent ${message.agentId} has left pane ${record.paneId}`);
        }
        return errorMessage(message.requestId, "internal", `Rename of agent ${message.agentId} was refused by its machine: ${code}`);
      }
      default:
        return errorMessage(message.requestId, "internal", `Rename of agent ${message.agentId} did not settle: ${settlement.outcome}`);
    }
  }

  #result(message: AgentRenameMessage, outcome: RenameOutcome, name: string = message.name): AgentRenameResultMessage {
    return {
      type: "agent.rename.result",
      requestId: message.requestId,
      nodeId: message.nodeId,
      agentId: message.agentId,
      occurrenceId: message.occurrenceId,
      outcome,
      name,
      feedDueMs: this.#feedDueMs,
    };
  }
}
