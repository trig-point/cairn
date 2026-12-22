import type { PaneAttachMessage, PaneDetachMessage, ServerMessage } from "@cairn/contract";
import { MAX_PANE_RECENT_READ_LINES } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import {
  attachPane,
  PaneAttachCancelledError,
  type PaneSourceFailure,
  type PaneStreamMessage,
} from "./attach/index.ts";
import type { PaneSourceOpenResult, PaneSourceProvider } from "./attach/pane-sources.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { live, notSentText, SIGN_IN, UNREADABLE, type Failure } from "./terminal-operator.ts";
import type { TerminalRecord, TerminalRow } from "./terminal-record.ts";

export type TerminalViewOptions = Readonly<{
  record: Pick<TerminalRecord, "rows">;
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  paneSources: PaneSourceProvider;
  stream: Readonly<{ maxQueueBytes: number; stalledSendTimeoutMs: number; maxFrameRingBytes: number; rebaselineTimeoutMs: number }>;
  readDeadlineMs: number;
  diagnostics: (error: unknown) => void;
  monotonicNow?: MonotonicClock | undefined;
}>;

type TerminalAttach = Extract<PaneAttachMessage, { operatorTerminalId: string }>;
type TerminalDetach = Extract<PaneDetachMessage, { operatorTerminalId: string }>;
type OpenRow = Extract<TerminalRow, { state: "open" }>;
type Stream = {
  readonly context: RouterHandlerContext;
  readonly requestId: string;
  readonly terminalId: string;
  readonly abort: AbortController;
  unwatch: () => void;
  /** Why the source ended, for the ends that a resync frame cannot say. */
  failure?: PaneSourceFailure;
  acknowledged: boolean;
  released: boolean;
};

const RETRY_ATTACH = "The pane stream reset before the attach completed. Attach again.";

/** The operator's view of a plain terminal: its stream and scrollback, never leased or listed. */
export function createTerminalView(options: TerminalViewOptions) {
  const { record, authority, paneSources, diagnostics, readDeadlineMs, monotonicNow = monotonicNowMs } = options;
  const streams = new Map<RouterHandlerContext, Map<string, Stream>>();

  const refuse = (context: RouterHandlerContext, requestId: string, failure: Failure): void => {
    context.send({ type: "error", requestId, ...failure });
  };

  const openRow = (id: string): OpenRow | Failure => {
    const rows = record.rows();
    if (rows === undefined) return UNREADABLE;
    const row = rows.find((candidate) => candidate.id === id);
    if (row === undefined) return { code: "not-found", message: "Terminal is gone" };
    return row.state === "open" ? row : { code: "not-sent", message: "Terminal is still opening" };
  };

  const release = (stream: Stream | undefined): void => {
    if (stream === undefined || stream.released) return;
    stream.released = true;
    const own = streams.get(stream.context);
    if (own?.get(stream.terminalId) === stream) own.delete(stream.terminalId);
    // The pane listener leaves first, so the last watcher is what closes the observation.
    stream.abort.abort();
    stream.unwatch();
  };

  /** Says why the stream ended. Whether the terminal is gone is the terminal list's to say. */
  const endWithSourceFailure = (stream: Stream, { reason }: PaneSourceFailure): void => {
    release(stream);
    if (live(stream.context)) refuse(stream.context, stream.requestId, { code: "feed-unavailable", message: reason });
  };

  const push = async (stream: Stream, message: PaneStreamMessage): Promise<void> => {
    // The source tells all of its listeners in one turn, so the reason is in by the next one.
    if (message.type === "pane.resync-required" && message.reason === "stream-closed") await Promise.resolve();
    if (stream.released) return;
    if (!live(stream.context)) {
      release(stream);
      return;
    }
    if (message.type === "pane.resync-required" && message.reason === "stream-closed" && stream.failure !== undefined) {
      endWithSourceFailure(stream, stream.failure);
      return;
    }
    const { context, requestId, terminalId: operatorTerminalId } = stream;
    if (message.type === "pane.snapshot" && !stream.acknowledged) {
      stream.acknowledged = true;
      await context.sendWithCompletion({ type: "pane.attached", requestId, operatorTerminalId, sequence: message.sequence });
      return push(stream, message);
    }
    const { paneId, ...frame } = message;
    void paneId;
    // Output means the stream came back, so an earlier lost leg is no reason for a later end.
    if (message.type === "pane.output") delete stream.failure;
    await context.sendWithCompletion({ ...frame, operatorTerminalId });
    // Nothing follows a resync, and the pane is observed for as long as the stream is held.
    if (message.type === "pane.resync-required") release(stream);
  };

  const run = async (stream: Stream, opened: Extract<PaneSourceOpenResult, { kind: "opened" }>, paneId: string): Promise<void> => {
    const fail = (error: unknown): void => {
      if (stream.released) return;
      diagnostics(error);
      if (stream.failure !== undefined) return endWithSourceFailure(stream, stream.failure);
      release(stream);
      if (live(stream.context)) refuse(stream.context, stream.requestId, { code: "resync-required", message: RETRY_ATTACH });
    };
    try {
      await attachPane(opened.source, opened.ring, {
        send: (message) => push(stream, message),
        close: (reason) => {
          release(stream);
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
      // The reason reaches the other listeners in the same turn as this rejection.
      await Promise.resolve();
      fail(error);
    }
  };

  const attach = ({ requestId, operatorTerminalId, geometry }: TerminalAttach, context: RouterHandlerContext): void => {
    if (!live(context)) return refuse(context, requestId, SIGN_IN);
    if (geometry !== undefined) return refuse(context, requestId, { code: "validation-failed", message: "A terminal attach takes no size" });
    const row = openRow(operatorTerminalId);
    if ("code" in row) return refuse(context, requestId, row);
    const { nodeId, paneId, terminalId: expectedTerminalId } = row;
    const opened = paneSources.open(
      { nodeId, sessionId: `terminal:${row.id}`, paneId, expectedTerminalId }, options.stream.maxFrameRingBytes);
    if (opened.kind === "not-implemented") return refuse(context, requestId, { code: "not-implemented", message: "Terminal streams unavailable" });
    if (opened.kind === "unavailable") return refuse(context, requestId, { code: "machine-not-connected", message: opened.reason });
    let own = streams.get(context);
    if (own === undefined) streams.set(context, own = new Map<string, Stream>());
    const predecessor = own.get(row.id);
    const stream: Stream = { context, requestId, terminalId: row.id, abort: new AbortController(),
      unwatch: () => undefined, acknowledged: false, released: false };
    stream.unwatch = opened.source.subscribe(() => undefined, (failure) => { stream.failure = failure; });
    own.set(row.id, stream);
    // attachPane joins the shared feed before its first await, so the observation stays open.
    void run(stream, opened, paneId);
    release(predecessor);
  };

  const detach = ({ requestId, operatorTerminalId }: TerminalDetach, context: RouterHandlerContext): void => {
    if (!live(context)) return refuse(context, requestId, SIGN_IN);
    const stream = streams.get(context)?.get(operatorTerminalId);
    if (stream === undefined) return refuse(context, requestId, { code: "not-found", message: "Terminal is not attached" });
    release(stream);
    context.send({ type: "pane.detached", requestId, operatorTerminalId });
  };

  const readRecent = async (requestId: string, id: string, context: RouterHandlerContext): Promise<ServerMessage | Failure> => {
    const row = openRow(id);
    if ("code" in row) return row;
    const { nodeId, paneId, terminalId: expectedTerminalId } = row;
    const outcome = authority.dispatch(nodeId,
      { sessionKey: { nodeId, sessionId: "terminal" }, ownerId: context.ownerId, epoch: 0 },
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
    dispositions,
    disconnect: (context: RouterHandlerContext): void => {
      for (const stream of [...streams.get(context)?.values() ?? []]) release(stream);
      streams.delete(context);
    },
  };
}
