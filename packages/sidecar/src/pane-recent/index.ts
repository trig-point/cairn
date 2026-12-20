import {
  errorSchema,
  type ErrorMessage,
  type PaneRecentMessage,
  type PaneRecentReadMessage,
} from "@cairn/contract";
import { MAX_PANE_RECENT_READ_LINES, type UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type {
  AuthorityCaller,
  DispatchedSettlement,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";

export type PaneRecentReaderOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnectedFor: (nodeId: string) => boolean;
  /** Whether the feed lists an agent in this pane on this machine, so no other pane is read. */
  listsPane: (nodeId: string, paneId: string) => boolean;
  /** The recent read's own deadline, longer than the input path's (CAI-2134). */
  callDeadlineMs: number;
  clock?: MonotonicClock;
}>;

type PaneRecentErrorCode = Extract<
  ErrorMessage["code"],
  "feed-unavailable" | "internal" | "machine-not-connected" | "not-found" | "not-implemented"
>;

// A read holds no lease, so the caller carries no owner and never raises the fence.
function readCaller(nodeId: string): AuthorityCaller {
  return { sessionKey: { nodeId, sessionId: "pane.recent" }, ownerId: "pane.recent", epoch: 0 };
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

function errorResponse(
  request: PaneRecentReadMessage,
  code: PaneRecentErrorCode,
  message: string,
): ErrorMessage {
  return errorSchema.parse({ type: "error", requestId: request.requestId, code, message });
}

function responseForRefusal(request: PaneRecentReadMessage, reason: unknown, deadlineMs: number): ErrorMessage {
  const code = refusalCode(reason) ?? "unnamed";
  const subject = `Recent rows of pane ${request.paneId} on node ${request.nodeId}`;
  switch (code) {
    case "budget-expired":
      return errorResponse(
        request,
        "internal",
        `${subject} were not read in time (budget-expired): herdr took longer than ${formatSeconds(deadlineMs)} to read ` +
          "this pane's history. Refresh to try again.",
      );
    case "unsupported":
    case "unsupported-action":
      return errorResponse(request, "not-implemented", `${subject} cannot be read: the machine does not support pane.read`);
    case "not-found":
      return errorResponse(request, "not-found", `${subject} cannot be read: the pane was not found`);
    case "not-listed":
      return errorResponse(
        request,
        "not-found",
        `${subject} cannot be read: no agent in that pane is listed on that machine`,
      );
    case "reply-over-cap":
      return errorResponse(
        request,
        "internal",
        `${subject} were refused: the machine returned more rows than the ${MAX_PANE_RECENT_READ_LINES.toLocaleString("en-US")}-row bound`,
      );
    case "not-connected":
    case "not-authorized":
    case "stale-fence":
    case "stale-daemon-generation":
    case "stale-leg":
      return errorResponse(request, "machine-not-connected", `${subject} cannot be read: ${code}`);
    default:
      return errorResponse(request, "internal", `${subject} were refused by the machine: ${code}`);
  }
}

function formatSeconds(milliseconds: number): string {
  const seconds = milliseconds / 1_000;
  return `${Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)} s`;
}

function responseForSettlement(
  request: PaneRecentReadMessage,
  settlement: DispatchedSettlement<"pane.read">,
  deadlineMs: number,
): PaneRecentMessage | ErrorMessage {
  if (settlement.outcome === "ok") {
    const { coverage } = settlement.result;
    return {
      type: "pane.recent",
      requestId: request.requestId,
      nodeId: request.nodeId,
      paneId: request.paneId,
      text: settlement.result.text,
      truncated: settlement.result.truncated,
      ...(coverage === undefined ? {} : { coverage }),
    };
  }
  if (settlement.outcome === "unknown") {
    return errorResponse(
      request,
      "feed-unavailable",
      `Recent rows of pane ${request.paneId} on node ${request.nodeId} were not confirmed: ${settlement.cause}`,
    );
  }
  return responseForRefusal(
    request,
    settlement.outcome === "unsupported" ? "unsupported" : settlement.reason,
    deadlineMs,
  );
}

/** Reads a pane's recent rows on the pane's own machine over its connector. */
export class PaneRecentReader {
  readonly #options: PaneRecentReaderOptions;
  readonly #clock: MonotonicClock;

  public constructor(options: PaneRecentReaderOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#options = options;
    this.#clock = options.clock ?? monotonicNowMs;
  }

  public async read(request: PaneRecentReadMessage): Promise<PaneRecentMessage | ErrorMessage> {
    if (!this.#options.isConnectedFor(request.nodeId)) {
      return responseForRefusal(request, "not-connected", this.#options.callDeadlineMs);
    }
    if (!this.#options.capabilitiesFor(request.nodeId).includes("pane.read")) {
      return responseForRefusal(request, "unsupported", this.#options.callDeadlineMs);
    }
    if (!this.#options.listsPane(request.nodeId, request.paneId)) {
      return responseForRefusal(request, "not-listed", this.#options.callDeadlineMs);
    }
    const outcome = this.#options.authority.dispatch(
      request.nodeId,
      readCaller(request.nodeId),
      "pane.read",
      { paneId: request.paneId, source: "recent", lines: MAX_PANE_RECENT_READ_LINES },
      { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      return responseForRefusal(request, outcome.reason, this.#options.callDeadlineMs);
    }
    return responseForSettlement(request, (await outcome.settled).settlement, this.#options.callDeadlineMs);
  }
}
