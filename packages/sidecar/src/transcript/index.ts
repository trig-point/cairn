import {
  errorSchema,
  type ErrorMessage,
  type SentId,
  type TranscriptItemChunkMessage,
  type TranscriptItemReadMessage,
  type TranscriptPageMessage,
  type TranscriptReadMessage,
} from "@cairn/contract";
import { MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import { isLiveOperator } from "../access/index.ts";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type {
  AuthorityCaller,
  DispatchedSettlement,
  MachineAuthorityRegistry,
} from "../connector-uplink/machine-authority.ts";

/** The server's own floor between two reads of one session from one browser connection. */
const TRANSCRIPT_READ_FLOOR_MILLISECONDS = 500;

/** A page item as its connector sent it: `sentIds` are claims nobody has checked, so no page may carry them. */
export type UncheckedTranscriptItem = TranscriptPageMessage["items"][number] & Readonly<{ sentIds?: readonly SentId[] }>;

export type SessionTranscriptReaderOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnectedFor: (nodeId: string) => boolean;
  /** Whether the machine's current feed lists an agent whose provider session is this one. */
  listsSession: (nodeId: string, sessionId: string) => boolean;
  /** How long a pane's last-known session stays readable after its agent departs. */
  departedSessionGraceMs: number;
  callDeadlineMs: number;
  clock?: MonotonicClock;
  /** A promise only when this page should wait before it is annotated. */
  awaitSenders?: (nodeId: string, sessionId: string, items: readonly UncheckedTranscriptItem[]) => Promise<void> | undefined;
  annotateItems?: (
    nodeId: string,
    sessionId: string,
    items: readonly UncheckedTranscriptItem[],
    direction: TranscriptReadMessage["direction"],
    /** Whether the reader is a live operator, the only one whose page names sent images and sends. */
    operator: boolean,
  ) => TranscriptPageMessage["items"];
}>;

type TranscriptErrorCode = Extract<
  ErrorMessage["code"],
  | "feed-unavailable"
  | "internal"
  | "machine-not-connected"
  | "not-found"
  | "not-implemented"
  | "reply-over-cap"
  | "too-soon"
  | "transcript-refused"
>;

type TranscriptRefusal = NonNullable<ErrorMessage["transcriptRefusal"]>;

const TRANSCRIPT_REFUSALS: ReadonlySet<string> = new Set<TranscriptRefusal>([
  "vendor-unsupported",
  "cursor-stale",
  "reader-unavailable",
  "reader-version-unsupported",
  "output-unavailable",
]);

/** What a refusal says for each read, so neither names the other's subject. */
type ReadWording = Readonly<{
  action: "transcript.read" | "transcript.item.read";
  unsupported: string;
  notFound: string;
  overCap: string;
  refused: string;
  unconfirmed: string;
}>;

const PAGE_WORDING: ReadWording = {
  action: "transcript.read",
  unsupported: "The machine does not serve transcript reads.",
  notFound: "The machine found no transcript for that session.",
  overCap: "The machine's transcript page was larger than the reply budget.",
  refused: "The machine's transcript reader refused the read",
  unconfirmed: "The transcript read was not confirmed",
};

const ITEM_WORDING: ReadWording = {
  action: "transcript.item.read",
  unsupported: "The machine does not serve the full output of a tool call.",
  notFound: "The machine found no such item in that session.",
  overCap: "The machine's output chunk was larger than the reply budget.",
  refused: "The machine's transcript reader refused the output read",
  unconfirmed: "The output read was not confirmed",
};

const REFUSAL_CODE_SHAPE = /^[a-z]+(?:-[a-z]+)*$/u;

type DepartedSession = Readonly<{ nodeId: string; sessionId: string; departedAt: number; operatorOnly: boolean }>;

// A read holds no lease, so the caller carries no owner and never raises the fence.
function readCaller(nodeId: string): AuthorityCaller {
  return { sessionKey: { nodeId, sessionId: "transcript.read" }, ownerId: "transcript.read", epoch: 0 };
}

function sessionKey(nodeId: string, sessionId: string): string {
  return JSON.stringify([nodeId, sessionId]);
}

// Messages never repeat the request's session, cursor or node, nor the machine's own words, so no
// refusal can carry a path from either side.
function errorResponse(
  request: Readonly<{ requestId: string }>,
  code: TranscriptErrorCode,
  message: string,
  transcriptRefusal?: TranscriptRefusal,
): ErrorMessage {
  return errorSchema.parse({
    type: "error",
    requestId: request.requestId,
    code,
    message,
    ...(transcriptRefusal === undefined ? {} : { transcriptRefusal }),
  });
}

function refusalCode(reason: unknown): string | undefined {
  const code = typeof reason === "string"
    ? reason
    : typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string"
      ? reason.code
      : undefined;
  return code !== undefined && REFUSAL_CODE_SHAPE.test(code) ? code : undefined;
}

function responseForRefusal(
  request: Readonly<{ requestId: string }>,
  reason: unknown,
  wording: ReadWording = PAGE_WORDING,
): ErrorMessage {
  const code = refusalCode(reason) ?? "unnamed";
  if (TRANSCRIPT_REFUSALS.has(code)) {
    return errorResponse(request, "transcript-refused", `${wording.refused}: ${code}.`, code as TranscriptRefusal);
  }
  switch (code) {
    case "unsupported":
    case "unsupported-action":
      return errorResponse(request, "not-implemented", wording.unsupported);
    case "not-found":
      return errorResponse(request, "not-found", wording.notFound);
    case "reply-over-cap":
      return errorResponse(request, "reply-over-cap", wording.overCap);
    case "not-connected":
    case "not-authorized":
    case "stale-fence":
    case "stale-daemon-generation":
    case "stale-leg":
      return errorResponse(request, "machine-not-connected", `The machine is not connected: ${code}.`);
    default:
      return errorResponse(request, "internal", `The machine refused the ${wording === PAGE_WORDING ? "transcript" : "output"} read: ${code}.`);
  }
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function withoutSentIds(item: UncheckedTranscriptItem): TranscriptPageMessage["items"][number] {
  const checked = { ...item };
  delete checked.sentIds;
  return checked;
}

/** A canceled message is only for the operator who sent it: an agent must not read it as said. */
function mayLeave(item: UncheckedTranscriptItem): boolean {
  return item.kind !== "you" || item.canceled !== true || item.sends !== undefined;
}

function responseForSettlement(
  request: TranscriptReadMessage,
  settlement: DispatchedSettlement<"transcript.read">,
  connection: object,
  annotateItems?: SessionTranscriptReaderOptions["annotateItems"],
): TranscriptPageMessage | ErrorMessage {
  if (settlement.outcome === "unknown") {
    return errorResponse(request, "feed-unavailable", `The transcript read was not confirmed: ${settlement.cause}.`);
  }
  if (settlement.outcome !== "ok") {
    return responseForRefusal(request, settlement.outcome === "unsupported" ? "unsupported" : settlement.reason);
  }
  // The connector fitted its page to the reply budget, so it is measured before annotation splits turns.
  if (jsonBytes(settlement.result) > MAX_TRANSCRIPT_REPLY_FRAME_BYTES) {
    return responseForRefusal(request, "reply-over-cap");
  }
  let items: readonly UncheckedTranscriptItem[];
  if (annotateItems === undefined) {
    items = settlement.result.items;
  } else {
    try {
      items = annotateItems(request.nodeId, request.sessionId, settlement.result.items, request.direction, isLiveOperator(connection));
    } catch {
      items = settlement.result.items;
    }
  }
  return {
    type: "transcript.page",
    requestId: request.requestId,
    nodeId: request.nodeId,
    sessionId: request.sessionId,
    items: items.filter(mayLeave).map(withoutSentIds),
    cursor: settlement.result.cursor,
    reachedEnd: settlement.result.reachedEnd,
    ...(settlement.result.waiting === undefined || !isLiveOperator(connection) ? {} : { waiting: [...settlement.result.waiting] }),
  };
}

function responseForItemSettlement(
  request: TranscriptItemReadMessage,
  settlement: DispatchedSettlement<"transcript.item.read">,
): TranscriptItemChunkMessage | ErrorMessage {
  if (settlement.outcome === "unknown") {
    return errorResponse(request, "feed-unavailable", `${ITEM_WORDING.unconfirmed}: ${settlement.cause}.`);
  }
  if (settlement.outcome !== "ok") {
    return responseForRefusal(request, settlement.outcome === "unsupported" ? "unsupported" : settlement.reason, ITEM_WORDING);
  }
  if (jsonBytes(settlement.result) > MAX_TRANSCRIPT_REPLY_FRAME_BYTES) {
    return responseForRefusal(request, "reply-over-cap", ITEM_WORDING);
  }
  return {
    type: "transcript.item.chunk",
    requestId: request.requestId,
    nodeId: request.nodeId,
    sessionId: request.sessionId,
    itemId: request.itemId,
    text: settlement.result.text,
    nextOffset: settlement.result.nextOffset,
    totalBytes: settlement.result.totalBytes,
    last: settlement.result.last,
  };
}

/**
 * Reads a page of a provider session on the machine whose feed lists it, over that machine's
 * connector. The session must be listed there, or be a pane's last-known session within the grace
 * period, and one browser connection reads one session at most once per floor interval.
 */
export class SessionTranscriptReader {
  readonly #options: SessionTranscriptReaderOptions;
  readonly #clock: MonotonicClock;
  /** Per pane, the session its agent held when it last departed. */
  readonly #departed = new Map<string, DepartedSession>();
  /** Per browser connection, when each session was last dispatched for it. */
  readonly #lastDispatch = new WeakMap<object, Map<string, number>>();
  /** Per browser connection, the sessions with an item read not yet answered. */
  readonly #itemReadsInFlight = new WeakMap<object, Set<string>>();

  public constructor(options: SessionTranscriptReaderOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    if (!Number.isInteger(options.departedSessionGraceMs) || options.departedSessionGraceMs < 0) {
      throw new RangeError("departedSessionGraceMs must be a non-negative integer");
    }
    this.#options = options;
    this.#clock = options.clock ?? monotonicNowMs;
  }

  /** Records that the agent in this pane departed while holding this session. */
  public noteDeparture(nodeId: string, paneId: string, sessionId: string, operatorOnly: boolean): void {
    this.#departed.set(sessionKey(nodeId, paneId), { nodeId, sessionId, departedAt: this.#clock(), operatorOnly });
  }

  public hidesDeparted(nodeId: string, sessionId: string): boolean {
    const now = this.#clock();
    for (const [paneKey, departure] of this.#departed) {
      if (now - departure.departedAt >= this.#options.departedSessionGraceMs) this.#departed.delete(paneKey);
      else if (departure.nodeId === nodeId && departure.sessionId === sessionId && departure.operatorOnly) return true;
    }
    return false;
  }

  // Only recorded-predecessor reads bypass listed-session and grace limits after checking the switch record.
  public async readRecorded(request: TranscriptReadMessage, connection: object): Promise<TranscriptPageMessage | ErrorMessage> {
    const { nodeId, sessionId } = request;
    if (!this.#options.isConnectedFor(nodeId)) return responseForRefusal(request, "not-connected", PAGE_WORDING);
    if (!this.#options.capabilitiesFor(nodeId).includes(PAGE_WORDING.action)) return responseForRefusal(request, "unsupported", PAGE_WORDING);
    const outcome = this.#options.authority.dispatch(nodeId, readCaller(nodeId), "transcript.read", {
      sessionId, vendor: request.vendor, ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      direction: request.direction, limit: request.limit, requireExisting: true,
    }, { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false });
    if (outcome.kind === "refused") return responseForRefusal(request, outcome.reason);
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") await this.#options.awaitSenders?.(nodeId, sessionId, settlement.result.items);
    return responseForSettlement(request, settlement, connection, this.#options.annotateItems);
  }

  /**
   * Everything up to the dispatch runs before the first await, so a caller that does not await
   * still has its floor recorded in call order.
   */
  public async read(
    request: TranscriptReadMessage,
    connection: object,
  ): Promise<TranscriptPageMessage | ErrorMessage> {
    const { nodeId, sessionId } = request;
    const now = this.#clock();
    const unauthorized = this.#refusalBeforeDispatch(request, connection, PAGE_WORDING, now);
    if (unauthorized !== undefined) {
      return unauthorized;
    }
    const dispatches = this.#dispatchesFor(connection);
    const key = sessionKey(nodeId, sessionId);
    const previous = dispatches.get(key);
    if (previous !== undefined && now - previous < TRANSCRIPT_READ_FLOOR_MILLISECONDS) {
      return errorResponse(
        request,
        "too-soon",
        `This connection read that session less than ${String(TRANSCRIPT_READ_FLOOR_MILLISECONDS)} ms ago.`,
      );
    }
    const outcome = this.#options.authority.dispatch(
      nodeId,
      readCaller(nodeId),
      "transcript.read",
      {
        sessionId,
        vendor: request.vendor,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        direction: request.direction,
        limit: request.limit,
      },
      { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      return responseForRefusal(request, outcome.reason);
    }
    dispatches.set(key, now);
    this.#forgetExpiredDispatches(dispatches, now);
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") await this.#options.awaitSenders?.(request.nodeId, request.sessionId, settlement.result.items);
    return responseForSettlement(request, settlement, connection, this.#options.annotateItems);
  }

  /**
   * One chunk of a clipped tool call's full output, under the same rules as a page except the floor:
   * the chat reads chunks one after another, so instead one item read per session is in flight at once.
   */
  public async readItem(
    request: TranscriptItemReadMessage,
    connection: object,
  ): Promise<TranscriptItemChunkMessage | ErrorMessage> {
    const { nodeId, sessionId } = request;
    const unauthorized = this.#refusalBeforeDispatch(request, connection, ITEM_WORDING, this.#clock());
    if (unauthorized !== undefined) {
      return unauthorized;
    }
    let inFlight = this.#itemReadsInFlight.get(connection);
    if (inFlight === undefined) {
      inFlight = new Set();
      this.#itemReadsInFlight.set(connection, inFlight);
    }
    const key = sessionKey(nodeId, sessionId);
    if (inFlight.has(key)) {
      return errorResponse(request, "too-soon", "This connection is still reading an output from that session.");
    }
    const outcome = this.#options.authority.dispatch(
      nodeId,
      readCaller(nodeId),
      "transcript.item.read",
      { sessionId, vendor: request.vendor, itemId: request.itemId, offset: request.offset },
      { deadline: Deadline.after(this.#options.callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      return responseForRefusal(request, outcome.reason, ITEM_WORDING);
    }
    inFlight.add(key);
    try {
      return responseForItemSettlement(request, (await outcome.settled).settlement);
    } finally {
      inFlight.delete(key);
    }
  }

  #refusalBeforeDispatch(
    request: TranscriptReadMessage | TranscriptItemReadMessage,
    connection: object,
    wording: ReadWording,
    now: number,
  ): ErrorMessage | undefined {
    const { nodeId, sessionId } = request;
    if (!this.#options.isConnectedFor(nodeId)) {
      return responseForRefusal(request, "not-connected", wording);
    }
    if (!this.#options.capabilitiesFor(nodeId).includes(wording.action)) {
      return responseForRefusal(request, "unsupported", wording);
    }
    if (!this.#options.listsSession(nodeId, sessionId) && !this.#departedWithinGrace(nodeId, sessionId, now, isLiveOperator(connection))) {
      return errorResponse(request, "not-found", "No agent on that machine lists that session.");
    }
    return undefined;
  }

  #departedWithinGrace(nodeId: string, sessionId: string, now: number, operator: boolean): boolean {
    let within = false;
    let closed = false;
    for (const [paneKey, departure] of this.#departed) {
      if (now - departure.departedAt >= this.#options.departedSessionGraceMs) {
        this.#departed.delete(paneKey);
      } else if (departure.nodeId === nodeId && departure.sessionId === sessionId) {
        within = true;
        closed ||= departure.operatorOnly && !operator;
      }
    }
    return within && !closed;
  }

  #dispatchesFor(connection: object): Map<string, number> {
    let dispatches = this.#lastDispatch.get(connection);
    if (dispatches === undefined) {
      dispatches = new Map();
      this.#lastDispatch.set(connection, dispatches);
    }
    return dispatches;
  }

  #forgetExpiredDispatches(dispatches: Map<string, number>, now: number): void {
    for (const [key, dispatchedAt] of dispatches) {
      if (now - dispatchedAt >= TRANSCRIPT_READ_FLOOR_MILLISECONDS) {
        dispatches.delete(key);
      }
    }
  }
}
