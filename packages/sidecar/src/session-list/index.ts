import { PRODUCT_NAME } from "@cairn/contract/config-values";
import {
  errorSchema,
  type AgentSessionsListedMessage,
  type AgentSessionsListMessage,
  type ErrorMessage,
} from "@cairn/contract";
import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type {
  AuthorityCaller,
  DispatchedSettlement,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";

export type SessionListReaderOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnectedFor: (nodeId: string) => boolean;
  callDeadlineMs: number;
  /** A Gemini or Muse list starts its CLI afresh, which takes several seconds on Windows. */
  freshCliDeadlineMs: number;
  clock?: MonotonicClock;
}>;

type SessionListErrorCode = Extract<
  ErrorMessage["code"],
  "feed-unavailable" | "internal" | "machine-not-connected" | "not-found" | "not-implemented" | "path-outside-root"
>;

// A list holds no lease, so the caller carries no owner and never raises the fence.
function listCaller(nodeId: string): AuthorityCaller {
  return { sessionKey: { nodeId, sessionId: "agent.sessions.list" }, ownerId: "agent.sessions.list", epoch: 0 };
}

function refusalCode(reason: unknown): string | undefined {
  if (typeof reason === "string") {
    return reason;
  }
  if (typeof reason !== "object" || reason === null || !("code" in reason)) {
    return undefined;
  }
  return typeof reason.code === "string" ? reason.code : undefined;
}

function errorResponse(request: AgentSessionsListMessage, code: SessionListErrorCode, message: string): ErrorMessage {
  return errorSchema.parse({ type: "error", requestId: request.requestId, code, message });
}

function storeName(request: AgentSessionsListMessage): string {
  return request.kind === "claude" ? "Claude Code" : request.kind === "gemini" ? "Gemini" : request.kind === "muse" ? "Muse" : "Codex";
}

function responseForRefusal(request: AgentSessionsListMessage, reason: unknown): ErrorMessage {
  const code = refusalCode(reason) ?? "unnamed";
  switch (code) {
    case "unsupported":
    case "unsupported-action":
      return errorResponse(request, "not-implemented", `Update ${PRODUCT_NAME} on this machine to see past conversations`);
    case "reader-unavailable":
      return errorResponse(request, "internal", `${storeName(request)} conversations could not be read on this machine`);
    case "path-outside-root":
      return errorResponse(request, "path-outside-root", "This folder is outside the machine's spawn root");
    case "not-found":
    case "not-directory":
      return errorResponse(request, "not-found", "This folder was not found on the machine");
    case "budget-expired":
      return errorResponse(request, "internal", "Past conversations were not listed in time");
    case "not-connected":
    case "not-authorized":
    case "stale-fence":
    case "stale-daemon-generation":
    case "stale-leg":
      return errorResponse(request, "machine-not-connected", `Past conversations cannot be listed: ${code}`);
    default:
      return errorResponse(request, "internal", `Past conversations were refused by the machine: ${code}`);
  }
}

function responseForSettlement(
  request: AgentSessionsListMessage,
  settlement: DispatchedSettlement<"agent.sessions.list">,
): AgentSessionsListedMessage | ErrorMessage {
  if (settlement.outcome === "ok") {
    const { entries, olderCount, complete, unreadable } = settlement.result;
    return {
      type: "agent.sessions.listed",
      requestId: request.requestId,
      nodeId: request.nodeId,
      kind: request.kind,
      workingDirectory: request.workingDirectory,
      entries: entries.map((entry) => ({ ...entry })),
      olderCount,
      complete,
      unreadable,
    };
  }
  if (settlement.outcome === "unknown") {
    return errorResponse(request, "feed-unavailable", `Past conversations were not confirmed: ${settlement.cause}`);
  }
  return responseForRefusal(request, settlement.outcome === "unsupported" ? "unsupported" : settlement.reason);
}

/** Lists one directory's past conversations on the chosen machine over its connector. */
export class SessionListReader {
  readonly #options: SessionListReaderOptions;
  readonly #clock: MonotonicClock;
  readonly #reading = new Map<string, Promise<AgentSessionsListedMessage | ErrorMessage>>();

  public constructor(options: SessionListReaderOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#options = options;
    this.#clock = options.clock ?? monotonicNowMs;
  }

  public async list(request: AgentSessionsListMessage): Promise<AgentSessionsListedMessage | ErrorMessage> {
    // One reading of a folder at a time: a list that hangs must not be started again beside itself.
    const key = JSON.stringify([request.nodeId, request.kind, request.workingDirectory]);
    let reading = this.#reading.get(key);
    if (reading === undefined) {
      reading = this.#read(request).finally(() => this.#reading.delete(key));
      this.#reading.set(key, reading);
    }
    return { ...await reading, requestId: request.requestId };
  }

  async #read(request: AgentSessionsListMessage): Promise<AgentSessionsListedMessage | ErrorMessage> {
    if (!this.#options.isConnectedFor(request.nodeId)) {
      return responseForRefusal(request, "not-connected");
    }
    if (!this.#options.capabilitiesFor(request.nodeId).includes("agent.sessions.list")) {
      return responseForRefusal(request, "unsupported");
    }
    const outcome = this.#options.authority.dispatch(
      request.nodeId,
      listCaller(request.nodeId),
      "agent.sessions.list",
      { kind: request.kind, workingDirectory: request.workingDirectory },
      { deadline: Deadline.after(request.kind === "gemini" || request.kind === "muse"
        // The connector refuses a larger budget.
        ? Math.min(this.#options.freshCliDeadlineMs, DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS)
        : this.#options.callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      return responseForRefusal(request, outcome.reason);
    }
    return responseForSettlement(request, (await outcome.settled).settlement);
  }
}
