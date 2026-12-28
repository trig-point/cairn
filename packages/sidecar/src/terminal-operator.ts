import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type { ErrorMessage, ServerMessage, TerminalOpenedMessage } from "@cairn/contract";
import { isLiveOperator } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { TerminalProtection, TerminalRecord, TerminalRow } from "./terminal-record.ts";
import { createTerminalInput } from "./terminal-input.ts";
import { realInputTimer } from "./input/index.ts";
import { FOLDER_UNASKED } from "./directory/remote-port.ts";
import { createOperatorList } from "./operator-list.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";

export type TerminalOperatorOptions = Readonly<{
  record: TerminalRecord;
  protection: Pick<TerminalProtection, "reconcile">;
  authority: Pick<MachineAuthorityRegistry, "dispatch" | "controlReadiness" | "waitForCurrentFenceAcknowledgement">;
  fenceTimer?: FenceReadinessTimer | undefined;
  resolveFolder: (nodeId: string, path: string, requestId: string) =>
    Promise<Readonly<{ absolutePath: string }> | Readonly<{ reason: string }>>;
  openDeadlineMs: number;
  inputDeadlineMs: (nodeId: string) => number;
  /** Why the operator cannot close this terminal now. */
  closeRefusal?: ((id: string) => Failure | undefined) | undefined;
  /** Ends the update in this terminal at the operator's request, so that its close is no longer refused. */
  stopUpdate?: ((id: string) => void) | undefined;
  nowMs?: (() => number) | undefined;
  monotonicNow?: MonotonicClock | undefined;
}>;

export type Failure = Readonly<{ code: ErrorMessage["code"]; message: string }>
type Terminal = TerminalOpenedMessage["terminal"];
type OpenRequest = Readonly<{ id: string; nodeId: string; workingDirectory: string; requestId: string; label?: string | undefined;
  /** For one typed command, so it opens in a shell that has a line for it, or not at all. */
  forCommand?: true | undefined }>;

export const SIGN_IN: Failure = { code: "unauthorized", message: "Operator sign-in required" };
export const UNREADABLE: Failure = { code: "internal", message: "Terminal record unreadable" };

/** A connection that has closed is no operator's, however long its sign-in still runs. */
export const live = (context: RouterHandlerContext): boolean => isLiveOperator(context) && context.socketOpen?.() !== false;

export const callerOf = (nodeId: string, context: Pick<RouterHandlerContext, "ownerId">) =>
  ({ sessionKey: { nodeId, sessionId: "terminal" }, ownerId: context.ownerId, epoch: 0 });

/** The dispatcher adds the sentence that names an older connector. */
export const notSentText = (settlement: object): string =>
  "message" in settlement && typeof settlement.message === "string" ? settlement.message : "Machine unavailable";

const wireRow = ({ id, nodeId, folder, label, openedAt, state, paneId, terminalId }: TerminalRow): Terminal => ({
  id, nodeId, folder, label, openedAt, state, ...(paneId === null ? {} : { paneId, terminalId }),
});

/** The list also finds a terminal that still has the person's own shell, and no command may go there. */
function commandShellFailure({ forCommand }: OpenRequest, outcome: string): Failure | undefined {
  if (forCommand !== true || outcome === "ok") return undefined;
  return { code: "internal", message: outcome === "refused" ? "The shell did not start" : "Terminal open not confirmed" };
}

/** A write goes out only while the operator is live and the record still names this terminal. */
export const recordedGrant = (record: Pick<TerminalRecord, "rows">,
  { id, paneId, terminalId }: Readonly<{ id: string; paneId: string; terminalId: string }>, context: RouterHandlerContext) => () => {
  const current = record.rows()?.find((row) => row.id === id);
  return live(context) && current?.paneId === paneId && current.terminalId === terminalId;
};

// Under the 10 s an ask post command waits for its reply.
const POST_FOLDER_CHECK_MILLISECONDS = 3_000;
export type FolderCheck = "resolved" | "invalid" | "unchecked";

/** The browser's plain-terminal requests. Every one, and every pushed list, needs a live operator. */
export function createTerminalOperator(options: TerminalOperatorOptions) {
  const { record, protection, authority, openDeadlineMs, nowMs = Date.now, monotonicNow = monotonicNowMs } = options;
  const opening = new Map<string, Promise<Terminal | Failure>>();
  const find = (id: string) => record.rows()?.find((row) => row.id === id);
  const deadline = () => Deadline.after(openDeadlineMs, monotonicNow);
  const operatorGrant = (row: Readonly<{ id: string; paneId: string; terminalId: string }>, context: RouterHandlerContext) =>
    recordedGrant(record, row, context);
  const input = createTerminalInput({ record, protection, authority, find, live, operatorGrant,
    deadline: (nodeId) => Deadline.after(options.inputDeadlineMs(nodeId), monotonicNow),
    callerOf, notSentText, unreadable: UNREADABLE, signIn: SIGN_IN, fenceTimer: options.fenceTimer });

  /** Whether a failed lookup says nothing about the folder, for Run and for a post alike. */
  const unasked = (nodeId: string, reason: string) =>
    reason === FOLDER_UNASKED || authority.controlReadiness(nodeId).acknowledgedFence === undefined;
  const checkFolder = (nodeId: string, path: string, requestId: string): Promise<FolderCheck> => new Promise((settle) => {
    const cancel = (options.fenceTimer ?? realInputTimer)(() => settle("unchecked"), POST_FOLDER_CHECK_MILLISECONDS);
    void options.resolveFolder(nodeId, path, requestId).then(
      (folder) => settle(!("reason" in folder) ? "resolved" : unasked(nodeId, folder.reason) ? "unchecked" : "invalid"),
      () => settle("unchecked")).finally(cancel);
  });

  const open = async (request: OpenRequest, context: RouterHandlerContext): Promise<Terminal | Failure> => {
    const { id, nodeId } = request;
    if (record.rows() === undefined) return UNREADABLE;
    const existing = find(id);
    if (existing !== undefined) {
      // A recorded ID is not opened again until a list has removed its row.
      if (existing.state === "pending") await protection.reconcile(existing.nodeId);
      const row = find(id);
      if (row !== undefined) return wireRow(row);
    }
    const folder = await options.resolveFolder(nodeId, request.workingDirectory, request.requestId);
    if ("reason" in folder) {
      return unasked(nodeId, folder.reason)
        ? { code: "machine-not-connected", message: "Machine unavailable" }
        : { code: "validation-failed", message: "Folder is invalid" };
    }
    if (!live(context)) return SIGN_IN;
    const label = request.label?.trim() ?? folder.absolutePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? folder.absolutePath;
    // Herdr may still be creating the pane when the reply is given up on, so the row outlives that deadline.
    record.insertPending({ id, nodeId, folder: folder.absolutePath, label, openDeadline: nowMs() + 2 * openDeadlineMs });
    const outcome = authority.dispatch(nodeId, callerOf(nodeId, context), "terminal.open",
      { id, workingDirectory: folder.absolutePath, ...(request.forCommand === true ? { forCommand: true } : {}) },
      { deadline: deadline(), mutation: true, operatorGrant: () => live(context) });
    const unsent = (message: string): Failure => {
      record.discardPending(id);
      return live(context) ? { code: "internal", message } : SIGN_IN;
    };
    if (outcome.kind === "refused") return unsent("Machine unavailable");
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") {
      record.markOpen(id, settlement.result);
    } else if (settlement.outcome === "unsupported" || (settlement.outcome === "refused" && settlement.cause !== "reply")) {
      return unsent(notSentText(settlement));
    } else {
      if (settlement.outcome === "refused") record.endOpen(id);
      await protection.reconcile(nodeId);
    }
    const failure = commandShellFailure(request, settlement.outcome);
    if (failure !== undefined) return failure;
    const row = find(id);
    return row?.state === "open" ? wireRow(row) : { code: "delivery-unconfirmed", message: "Terminal open not confirmed" };
  };

  /** A second request for an ID joins the open that is running. */
  const openOnce = (request: OpenRequest, context: RouterHandlerContext): Promise<Terminal | Failure> => {
    const running = opening.get(request.id);
    if (running !== undefined) {
      // Another page's sign-in is no answer for this one, which then opens for itself.
      return running.then((result): Terminal | Failure | Promise<Terminal | Failure> =>
        result === SIGN_IN && live(context) ? openOnce(request, context) : result);
    }
    const started = open(request, context).finally(() => opening.delete(request.id));
    opening.set(request.id, started);
    return started;
  };

  const close = async (id: string, ownerId: string,
    grant: (row: Readonly<{ id: string; paneId: string; terminalId: string }>) => () => boolean,
  ): Promise<Readonly<{ alreadyGone: boolean }> | Failure> => {
    if (record.rows() === undefined) return UNREADABLE;
    let row = find(id);
    if (row?.state === "pending") {
      await protection.reconcile(row.nodeId);
      row = find(id);
    }
    // A row goes only once its terminal is proven gone.
    if (row === undefined) return { alreadyGone: true };
    if (row.state === "pending") return { code: "not-sent", message: "Terminal is still opening" };
    const { nodeId, paneId, terminalId } = row;
    const outcome = authority.dispatch(nodeId, callerOf(nodeId, { ownerId }), "terminal.close",
      { id, paneId, expectedTerminalId: terminalId }, {
        deadline: deadline(), mutation: true, operatorGrant: grant({ id, paneId, terminalId }),
      });
    if (outcome.kind === "refused") return { code: "internal", message: "Machine unavailable" };
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "unsupported" || (settlement.outcome === "refused" && settlement.cause !== "reply")) {
      return { code: "internal", message: notSentText(settlement) };
    }
    await protection.reconcile(nodeId);
    if (settlement.outcome === "ok") return { alreadyGone: settlement.result.alreadyGone };
    if (settlement.outcome === "unknown") return { code: "delivery-unconfirmed", message: "Terminal close not confirmed" };
    // The connector sends a code only, so its reasons for keeping a terminal read alike here.
    const { reason } = settlement;
    return typeof reason === "object" && reason !== null && "code" in reason && reason.code === "not-found"
      ? { code: "not-found", message: "Close this terminal in Herdr" }
      : { code: "internal", message: "Terminal close failed" };
  };

  const list = createOperatorList({
    live, onChange: push => record.onChange(push), timer: options.fenceTimer,
    message: (requestId) => {
      const rows = record.rows();
      return rows === undefined ? { type: "error", requestId, ...UNREADABLE } : { type: "terminal.list", requestId, terminals: rows.map(wireRow) };
    },
    signedOut: requestId => ({ type: "error", requestId, ...SIGN_IN }),
  });
  const subscribe = (requestId: string, context: RouterHandlerContext): void => {
    list.subscribe(requestId, context);
    for (const nodeId of new Set(record.rows()?.map((row) => row.nodeId))) void protection.reconcile(nodeId);
  };

  const reply = (context: RouterHandlerContext, requestId: string, result: object, message: () => ServerMessage) => {
    context.send("code" in result ? { type: "error", requestId, ...result as Failure } : message());
  };

  const permitted = (requestId: string, context: RouterHandlerContext): boolean => {
    if (live(context)) return true;
    context.send({ type: "error", requestId, ...SIGN_IN });
    return false;
  };

  const dispositions: Pick<RouterDispositionTable, "terminal.open" | "terminal.keys" | "terminal.close" | "terminal.list.subscribe"> = {
    "terminal.open": { kind: "handler", async handle(message, context) {
      const { requestId } = message;
      if (!permitted(requestId, context)) return;
      const result = await openOnce(message, context);
      // Access can end while the machine is answering.
      if (!permitted(requestId, context)) return;
      reply(context, requestId, result, () => ({ type: "terminal.opened", requestId, terminal: result as Terminal }));
    } },
    "terminal.keys": { kind: "handler", async handle({ requestId, id, data }, context) {
      if (!permitted(requestId, context)) return;
      const failure = await input.write(id, data, context);
      if (!permitted(requestId, context)) return;
      reply(context, requestId, failure ?? {}, () => ({ type: "terminal.keys.accepted", requestId, id }));
    } },
    "terminal.close": { kind: "handler", async handle({ requestId, id, stopUpdate }, context) {
      if (!permitted(requestId, context)) return;
      if (stopUpdate === true) options.stopUpdate?.(id);
      const refusal = options.closeRefusal?.(id);
      if (refusal !== undefined) return context.send({ type: "error", requestId, ...refusal });
      const result = await close(id, context.ownerId, row => operatorGrant(row, context));
      if (!permitted(requestId, context)) return;
      reply(context, requestId, result, () => ({ type: "terminal.closed", requestId, id, ...result as { alreadyGone: boolean } }));
    } },
    "terminal.list.subscribe": { kind: "handler", handle({ requestId }, context) {
      if (permitted(requestId, context)) subscribe(requestId, context);
    } },
  };

  return {
    dispositions,
    /** For an ask's run, which opens under its clicker and closes under its own row. */
    open: openOnce,
    close,
    /** For an ask post, which reads a command folder before it stores the ask. */
    checkFolder,
    disconnect: list.disconnect,
  };
}
