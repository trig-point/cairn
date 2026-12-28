import type { PaneAttachMessage, PaneDetachMessage, PaneResizeMessage, ServerMessage } from "@cairn/contract";
import { MAX_PANE_RECENT_READ_LINES } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import {
  attachPane,
  PaneAttachCancelledError,
  PaneSourceFailedError,
  type PaneStreamMessage,
} from "./attach/index.ts";
import type { PaneSourceOpenResult, PaneSourceProvider, PaneSourceTarget } from "./attach/pane-sources.ts";
import { withCurrentFenceReadiness, type FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import { ObservationUnavailableError } from "./connector-uplink/server.ts";
import { realInputTimer } from "./input/index.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { callerOf, live, notSentText, recordedGrant, SIGN_IN, UNREADABLE, type Failure } from "./terminal-operator.ts";
import type { TerminalRecord, TerminalRow } from "./terminal-record.ts";

export type TerminalViewOptions = Readonly<{
  record: Pick<TerminalRecord, "rows">;
  authority: Pick<MachineAuthorityRegistry, "dispatch" | "controlReadiness" | "waitForCurrentFenceAcknowledgement">;
  paneSources: PaneSourceProvider;
  stream: Readonly<{ maxQueueBytes: number; stalledSendTimeoutMs: number; maxFrameRingBytes: number; rebaselineTimeoutMs: number }>;
  readDeadlineMs: number;
  /** Agent input's deadline, the wait for the fence included. */
  resizeDeadlineMs: (nodeId: string) => number;
  fenceTimer?: FenceReadinessTimer | undefined;
  /** Drops what agent pages asked this pane to be, so none of it is applied over the terminal's size. */
  forgetSizes: (nodeId: string, paneId: string) => void;
  sizeFor?: (nodeId: string, paneId: string, asked: TerminalResize["geometry"]) => TerminalResize["geometry"];
  /** Asks the machine what became of its terminals, one whose pane has moved included. */
  reconcile: (nodeId: string) => void;
  resizeStream: (target: PaneSourceTarget, geometry: Readonly<{ width: number; height: number }>) => void;
  diagnostics: (error: unknown) => void;
  monotonicNow?: MonotonicClock | undefined;
}>;

type TerminalAttach = Extract<PaneAttachMessage, { operatorTerminalId: string }>;
type TerminalDetach = Extract<PaneDetachMessage, { operatorTerminalId: string }>;
type TerminalResize = Extract<PaneResizeMessage, { operatorTerminalId: string }>;
type OpenRow = Extract<TerminalRow, { state: "open" }>;
type Stream = {
  readonly context: RouterHandlerContext;
  readonly requestId: string;
  readonly terminalId: string;
  readonly abort: AbortController;
  readonly log: PaneStreamLog;
  acknowledged: boolean;
  released: boolean;
};

export type PaneStreamLog = Readonly<{ sent: () => void; end: (reason: string) => void }>;

/** One line when a page's stream starts and one when it ends; neither carries terminal text or who asked. */
export function createPaneStreamLog(diagnostics: (message: string) => void, now: MonotonicClock = monotonicNowMs) {
  const connections = new WeakMap<RouterHandlerContext, Map<string, { sentAt: number | undefined }>>();
  const write = (event: string, fields: object): void => {
    try {
      diagnostics(`${new Date().toISOString()} pane stream ${event} ${JSON.stringify(fields)}`);
    } catch (error: unknown) {
      // A log sink failure must leave the stream intact.
      console.error(error);
    }
  };
  return (context: RouterHandlerContext, machine: string, pane: string): PaneStreamLog => {
    let panes = connections.get(context);
    if (panes === undefined) connections.set(context, panes = new Map<string, { sentAt: number | undefined }>());
    const key = JSON.stringify([machine, pane]);
    const earlier = panes.get(key);
    const output = { sentAt: earlier?.sentAt };
    panes.set(key, output);
    if (earlier === undefined) {
      write("start", { machine, pane });
    } else {
      const secondsSinceOutput = output.sentAt === undefined ? null : Math.round((now() - output.sentAt) / 1_000);
      write("attached again on this connection", { machine, pane, secondsSinceOutput });
    }
    let ended = false;
    return {
      sent: () => { output.sentAt = now(); },
      end: (reason) => {
        if (ended) return;
        ended = true;
        write("end", { machine, pane, reason });
      },
    };
  };
}

const RETRY_ATTACH = "The pane stream reset before the attach completed. Attach again.";

/** What the source said when it ended a stream; the sidecar's own ends have none. */
const sourceReason = (cause: unknown): string | undefined => {
  if (cause instanceof PaneSourceFailedError) return cause.reason;
  return cause instanceof ObservationUnavailableError ? cause.message : undefined;
};

const targetOf = ({ id, nodeId, paneId, terminalId }: OpenRow): PaneSourceTarget =>
  ({ nodeId, sessionId: `terminal:${id}`, paneId, expectedTerminalId: terminalId });

const GONE: Failure = { code: "not-found", message: "Terminal is gone" };
const NOT_CONNECTED: Failure = { code: "machine-not-connected", message: "Machine unavailable" };

/** The operator's view of a plain terminal: its stream, size and scrollback, never leased or listed. */
export function createTerminalView(options: TerminalViewOptions) {
  const { record, authority, paneSources, diagnostics, readDeadlineMs, monotonicNow = monotonicNowMs } = options;
  const streams = new Map<RouterHandlerContext, Map<string, Stream>>();
  const openLog = createPaneStreamLog(diagnostics, monotonicNow);

  const refuse = (context: RouterHandlerContext, requestId: string, failure: Failure): void => {
    context.send({ type: "error", requestId, ...failure });
  };

  const openRow = (id: string): OpenRow | Failure => {
    const rows = record.rows();
    if (rows === undefined) return UNREADABLE;
    const row = rows.find((candidate) => candidate.id === id);
    if (row === undefined) return GONE;
    return row.state === "open" ? row : { code: "not-sent", message: "Terminal is still opening" };
  };

  const release = (stream: Stream | undefined, reason: string): void => {
    if (stream === undefined || stream.released) return;
    stream.released = true;
    stream.log.end(reason);
    const own = streams.get(stream.context);
    if (own?.get(stream.terminalId) === stream) own.delete(stream.terminalId);
    stream.abort.abort();
  };

  /** Says why the stream ended. Whether the terminal is gone is the terminal list's to say. */
  const endWithSourceReason = (stream: Stream, reason: string, logged = "source ended"): void => {
    release(stream, logged);
    if (live(stream.context)) refuse(stream.context, stream.requestId, { code: "feed-unavailable", message: reason });
  };

  const push = async (stream: Stream, message: PaneStreamMessage, cause?: unknown): Promise<void> => {
    if (stream.released) return;
    if (!live(stream.context)) {
      release(stream, "sign-in ended");
      return;
    }
    const reason = sourceReason(cause);
    // The source's own words stay out of the log; a resync names its cause from a fixed list.
    const cut = message.type === "pane.resync-required" ? `resync required: ${message.reason}` : undefined;
    if (reason !== undefined) return endWithSourceReason(stream, reason, cut);
    const { context, requestId, terminalId: operatorTerminalId } = stream;
    if (message.type === "pane.snapshot" && !stream.acknowledged) {
      stream.acknowledged = true;
      await context.sendWithCompletion({ type: "pane.attached", requestId, operatorTerminalId, sequence: message.sequence });
      return push(stream, message);
    }
    const { paneId, ...frame } = message;
    void paneId;
    await context.sendWithCompletion({ ...frame, operatorTerminalId });
    if (message.type === "pane.snapshot" || message.type === "pane.output") stream.log.sent();
    // Nothing follows a resync, and the pane is observed for as long as the stream is held.
    if (cut !== undefined) release(stream, cut);
  };

  const run = async (stream: Stream, opened: Extract<PaneSourceOpenResult, { kind: "opened" }>, paneId: string): Promise<void> => {
    const fail = (error: unknown): void => {
      if (stream.released) return;
      diagnostics(error);
      const reason = sourceReason(error);
      if (reason !== undefined) return endWithSourceReason(stream, reason);
      release(stream, "stream failed");
      if (live(stream.context)) refuse(stream.context, stream.requestId, { code: "resync-required", message: RETRY_ATTACH });
    };
    try {
      await attachPane(opened.source, opened.ring, {
        send: (message, cause) => push(stream, message, cause),
        close: (reason) => {
          release(stream, "connection terminated");
          stream.context.terminate(reason);
        },
      }, {
        paneId,
        requestId: stream.requestId,
        maxQueueBytes: options.stream.maxQueueBytes,
        stalledSendTimeoutMs: options.stream.stalledSendTimeoutMs,
        rebaselineTimeoutMs: options.stream.rebaselineTimeoutMs,
        signal: stream.abort.signal,
        onFailure: fail,
      });
    } catch (error: unknown) {
      if (error instanceof PaneAttachCancelledError) return;
      fail(error);
    }
  };

  const attach = ({ requestId, operatorTerminalId, geometry }: TerminalAttach, context: RouterHandlerContext): void => {
    if (!live(context)) return refuse(context, requestId, SIGN_IN);
    if (geometry !== undefined) return refuse(context, requestId, { code: "validation-failed", message: "A terminal attach takes no size" });
    const row = openRow(operatorTerminalId);
    if ("code" in row) return refuse(context, requestId, row);
    const { nodeId, paneId } = row;
    // A source kept for this target would only wait for the machine to come back.
    if (authority.controlReadiness(nodeId).leg === undefined) return refuse(context, requestId, NOT_CONNECTED);
    const opened = paneSources.open(targetOf(row), options.stream.maxFrameRingBytes);
    if (opened.kind === "not-implemented") return refuse(context, requestId, { code: "not-implemented", message: "Terminal streams unavailable" });
    if (opened.kind === "unavailable") return refuse(context, requestId, { code: "machine-not-connected", message: opened.reason });
    let own = streams.get(context);
    if (own === undefined) streams.set(context, own = new Map<string, Stream>());
    const predecessor = own.get(row.id);
    // Its end is logged before the new stream says it was attached again.
    predecessor?.log.end("replaced by a new attach");
    const stream: Stream = { context, requestId, terminalId: row.id, abort: new AbortController(),
      log: openLog(context, nodeId, paneId), acknowledged: false, released: false };
    own.set(row.id, stream);
    // attachPane joins the shared feed before its first await, so the observation stays open.
    void run(stream, opened, paneId);
    release(predecessor, "replaced by a new attach");
  };

  const detach = ({ requestId, operatorTerminalId }: TerminalDetach, context: RouterHandlerContext): void => {
    const stream = streams.get(context)?.get(operatorTerminalId);
    // A detach ends this connection's own stream, whatever became of its sign-in.
    release(stream, "detached");
    if (!live(context)) return refuse(context, requestId, SIGN_IN);
    if (stream === undefined) return refuse(context, requestId, { code: "not-found", message: "Terminal is not attached" });
    context.send({ type: "pane.detached", requestId, operatorTerminalId });
  };

  const applySize = async (row: OpenRow, asked: TerminalResize["geometry"], requestId: string,
    context: RouterHandlerContext, deadline: Deadline): Promise<ServerMessage | Failure> => {
    const { id, nodeId, paneId, terminalId } = row;
    const geometry = options.sizeFor?.(nodeId, paneId, asked) ?? asked;
    const grant = recordedGrant(record, { id, paneId, terminalId }, context);
    const outcome = authority.dispatch(nodeId, callerOf(nodeId, context),
      "pane.resize", { paneId, columns: geometry.width, rows: geometry.height, expectedTerminalId: terminalId },
      // A resize that never goes out leaves what an agent page stored.
      { deadline, mutation: true, operatorGrant: grant, onSent: () => options.forgetSizes(nodeId, paneId) });
    if (outcome.kind === "refused") {
      if (outcome.reason !== "not-authorized") return NOT_CONNECTED;
      return grant() ? { code: "not-sent", message: "Terminal resize not sent" } : GONE;
    }
    const { settlement } = await outcome.settled;
    if (settlement.outcome !== "ok") {
      if (settlement.outcome === "unknown") return { code: "delivery-unconfirmed", message: "Terminal resize not confirmed" };
      if (settlement.outcome === "unsupported" || settlement.cause !== "reply") {
        return { code: "internal", message: notSentText(settlement) };
      }
      const { reason } = settlement;
      if (typeof reason !== "object" || reason === null || !("code" in reason) || reason.code !== "not-found") {
        return { code: "internal", message: "Terminal resize failed" };
      }
      options.reconcile(nodeId);
      return GONE;
    }
    // What the pane holds now, which after a revert is not what was asked for.
    const { columns, rows, outcome: applied = "applied", requested, confirmed } = settlement.result;
    options.resizeStream(targetOf(row), { width: columns, height: rows });
    return { type: "pane.resized", requestId, operatorTerminalId: id, geometry: { width: columns, height: rows }, outcome: applied,
      ...(requested === undefined ? {} : { requested: { width: requested.columns, height: requested.rows } }),
      ...(confirmed === undefined ? {} : { confirmed }) };
  };

  const resize = async ({ requestId, operatorTerminalId, geometry }: TerminalResize, context: RouterHandlerContext): Promise<void> => {
    if (!live(context)) return refuse(context, requestId, SIGN_IN);
    const row = openRow(operatorTerminalId);
    if ("code" in row) return refuse(context, requestId, row);
    const deadline = Deadline.after(options.resizeDeadlineMs(row.nodeId), monotonicNow);
    const result = await withCurrentFenceReadiness<Promise<ServerMessage | Failure>>({
      authority, nodeId: row.nodeId, deadline, timer: options.fenceTimer ?? realInputTimer,
      runReady: () => applySize(row, geometry, requestId, context, deadline),
      onTimedOut: () => Promise.resolve(NOT_CONNECTED),
      onWaitRejected: (error) => Promise.reject(new Error("Fence wait failed", { cause: error })),
    });
    if (!live(context)) return refuse(context, requestId, SIGN_IN);
    if ("code" in result) return refuse(context, requestId, result);
    context.send(result);
  };

  const readRecent = async (requestId: string, id: string, context: RouterHandlerContext): Promise<ServerMessage | Failure> => {
    const row = openRow(id);
    if ("code" in row) return row;
    const { nodeId, paneId, terminalId: expectedTerminalId } = row;
    const outcome = authority.dispatch(nodeId, callerOf(nodeId, context),
      "pane.read", { paneId, source: "recent", lines: MAX_PANE_RECENT_READ_LINES, expectedTerminalId },
      { deadline: Deadline.after(readDeadlineMs, monotonicNow), mutation: false });
    if (outcome.kind === "refused") return { code: "machine-not-connected", message: "Machine unavailable" };
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") {
      const { text, truncated, coverage } = settlement.result;
      return { type: "terminal.recent", requestId, id, text, truncated, ...(coverage === undefined ? {} : { coverage }) };
    }
    if (settlement.outcome === "unknown") return { code: "feed-unavailable", message: "Scrollback not confirmed" };
    if (settlement.outcome === "unsupported" || settlement.cause !== "reply") {
      return { code: "internal", message: notSentText(settlement) };
    }
    const { reason } = settlement;
    return typeof reason === "object" && reason !== null && "code" in reason && reason.code === "not-found"
      ? { code: "not-found", message: "The terminal is not in its pane" }
      : { code: "internal", message: "Scrollback read failed" };
  };

  const dispositions: Pick<RouterDispositionTable, "terminal.recent.read"> = {
    "terminal.recent.read": { kind: "handler", async handle({ requestId, id }, context) {
      if (!live(context)) return refuse(context, requestId, SIGN_IN);
      const result = await readRecent(requestId, id, context);
      // Access can end while the machine is answering.
      if (!live(context)) return refuse(context, requestId, SIGN_IN);
      if ("code" in result) return refuse(context, requestId, result);
      context.send(result);
    } },
  };

  return {
    attach,
    detach,
    resize,
    dispositions,
    disconnect: (context: RouterHandlerContext): void => {
      for (const stream of [...streams.get(context)?.values() ?? []]) release(stream, "page disconnected");
      streams.delete(context);
    },
  };
}
