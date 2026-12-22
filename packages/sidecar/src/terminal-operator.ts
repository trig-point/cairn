import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { ErrorMessage, ServerMessage, TerminalOpenedMessage } from "@cairn/contract";
import { isLiveOperator } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { TerminalProtection, TerminalRecord, TerminalRow } from "./terminal-record.ts";

export type TerminalOperatorOptions = Readonly<{
  record: TerminalRecord;
  protection: Pick<TerminalProtection, "reconcile">;
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  resolveFolder: (nodeId: string, path: string, requestId: string) =>
    Promise<Readonly<{ absolutePath: string }> | Readonly<{ reason: string }>>;
  openDeadlineMs: number;
  nowMs?: (() => number) | undefined;
}>;

type Failure = Readonly<{ code: ErrorMessage["code"]; message: string }>;
type Terminal = TerminalOpenedMessage["terminal"];
type OpenRequest = Readonly<{ id: string; nodeId: string; workingDirectory: string; requestId: string }>;

const SIGN_IN: Failure = { code: "unauthorized", message: "Operator sign-in required" };
const UNREADABLE: Failure = { code: "internal", message: "Terminal record unreadable" };

const callerOf = (nodeId: string, context: RouterHandlerContext) =>
  ({ sessionKey: { nodeId, sessionId: "terminal" }, ownerId: context.ownerId, epoch: 0 });

/** The dispatcher adds the sentence that names an older connector. */
const notSentText = (settlement: object): string =>
  "message" in settlement && typeof settlement.message === "string" ? settlement.message : "Machine unavailable";

const wireRow = ({ id, nodeId, folder, label, openedAt, state, paneId, terminalId }: TerminalRow): Terminal => ({
  id, nodeId, folder, label, openedAt, state, ...(paneId === null ? {} : { paneId, terminalId }),
});

/** The browser's plain-terminal requests. Every one, and every pushed list, needs a live operator. */
export function createTerminalOperator(options: TerminalOperatorOptions) {
  const { record, protection, authority, openDeadlineMs, nowMs = Date.now } = options;
  const opening = new Map<string, Promise<Terminal | Failure>>();
  const lists = new Map<RouterHandlerContext, () => void>();
  const find = (id: string) => record.rows()?.find((row) => row.id === id);
  const deadline = () => Deadline.after(openDeadlineMs, monotonicNowMs);

  const open = async (request: OpenRequest, context: RouterHandlerContext): Promise<Terminal | Failure> => {
    const { id, nodeId } = request;
    if (record.rows() === undefined) return UNREADABLE;
    const existing = find(id);
    if (existing !== undefined) {
      // A row left pending by a lost reply is asked about, never opened a second time.
      if (existing.state === "pending") await protection.reconcile(existing.nodeId);
      const row = find(id);
      if (row !== undefined) return wireRow(row);
    }
    const folder = await options.resolveFolder(nodeId, request.workingDirectory, request.requestId);
    if ("reason" in folder) return { code: "validation-failed", message: "Folder is invalid" };
    if (!isLiveOperator(context)) return SIGN_IN;
    const label = folder.absolutePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? folder.absolutePath;
    record.insertPending({ id, nodeId, folder: folder.absolutePath, label, openDeadline: nowMs() + openDeadlineMs });
    const outcome = authority.dispatch(nodeId, callerOf(nodeId, context), "terminal.open",
      { id, workingDirectory: folder.absolutePath },
      { deadline: deadline(), mutation: true, operatorGrant: () => isLiveOperator(context) });
    if (outcome.kind === "refused") {
      record.discardPending(id);
      return { code: "internal", message: "Machine unavailable" };
    }
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") {
      record.markOpen(id, settlement.result);
    } else if (settlement.outcome === "unsupported" || (settlement.outcome === "refused" && settlement.cause !== "reply")) {
      record.discardPending(id);
      return { code: "internal", message: notSentText(settlement) };
    } else {
      await protection.reconcile(nodeId);
    }
    const row = find(id);
    return row?.state === "open" ? wireRow(row) : { code: "delivery-unconfirmed", message: "Terminal open not confirmed" };
  };

  /** A second request for an ID joins the open that is running. */
  const openOnce = (request: OpenRequest, context: RouterHandlerContext) => {
    const running = opening.get(request.id);
    if (running !== undefined) return running;
    const started = open(request, context).finally(() => opening.delete(request.id));
    opening.set(request.id, started);
    return started;
  };

  const close = async (id: string, context: RouterHandlerContext): Promise<Readonly<{ alreadyGone: boolean }> | Failure> => {
    if (record.rows() === undefined) return UNREADABLE;
    let row = find(id);
    if (row?.state === "pending") {
      await protection.reconcile(row.nodeId);
      row = find(id);
    }
    // A row goes only once its terminal is proven gone.
    if (row === undefined) return { alreadyGone: true };
    if (row.state === "pending") return { code: "delivery-unconfirmed", message: "Terminal is still opening" };
    const { nodeId, paneId, terminalId } = row;
    const outcome = authority.dispatch(nodeId, callerOf(nodeId, context), "terminal.close",
      { id, paneId, expectedTerminalId: terminalId }, {
        deadline: deadline(), mutation: true,
        operatorGrant: () => {
          const current = find(id);
          return isLiveOperator(context) && current?.paneId === paneId && current.terminalId === terminalId;
        },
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

  const subscribe = (requestId: string, context: RouterHandlerContext): void => {
    lists.get(context)?.();
    let stop: () => void = () => undefined;
    const push = (): void => {
      if (!isLiveOperator(context)) {
        stop();
        return;
      }
      const rows = record.rows();
      context.send(rows === undefined ? { type: "error", requestId, ...UNREADABLE }
        : { type: "terminal.list", requestId, terminals: rows.map(wireRow) });
    };
    stop = record.onChange(push);
    lists.set(context, stop);
    push();
    for (const nodeId of new Set(record.rows()?.map((row) => row.nodeId))) void protection.reconcile(nodeId);
  };

  const reply = (context: RouterHandlerContext, requestId: string, result: object, message: () => ServerMessage) => {
    context.send("code" in result ? { type: "error", requestId, ...result as Failure } : message());
  };
  const permitted = (requestId: string, context: RouterHandlerContext): boolean => {
    if (isLiveOperator(context)) return true;
    context.send({ type: "error", requestId, ...SIGN_IN });
    return false;
  };

  const dispositions: Pick<RouterDispositionTable, "terminal.open" | "terminal.close" | "terminal.list.subscribe"> = {
    "terminal.open": { kind: "handler", async handle(message, context) {
      const { requestId } = message;
      if (!permitted(requestId, context)) return;
      const result = await openOnce(message, context);
      // Access can end while the machine is answering.
      if (!permitted(requestId, context)) return;
      reply(context, requestId, result, () => ({ type: "terminal.opened", requestId, terminal: result as Terminal }));
    } },
    "terminal.close": { kind: "handler", async handle({ requestId, id }, context) {
      if (!permitted(requestId, context)) return;
      const result = await close(id, context);
      if (!permitted(requestId, context)) return;
      reply(context, requestId, result, () => ({ type: "terminal.closed", requestId, id, ...result as { alreadyGone: boolean } }));
    } },
    "terminal.list.subscribe": { kind: "handler", handle({ requestId }, context) {
      if (permitted(requestId, context)) subscribe(requestId, context);
    } },
  };

  return {
    dispositions,
    disconnect: (context: RouterHandlerContext): void => {
      lists.get(context)?.();
      lists.delete(context);
    },
  };
}
