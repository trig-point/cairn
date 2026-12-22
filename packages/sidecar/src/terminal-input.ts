import { Deadline } from "@cairn/herdr-client";
import type { ErrorMessage } from "@cairn/contract";
import { withCurrentFenceReadiness, type FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import { MAX_SESSION_KEYS_BYTES, realInputTimer, terminalPasteText } from "./input/index.ts";
import type { RouterHandlerContext } from "./router/router.ts";
import type { TerminalProtection, TerminalRecord, TerminalRow } from "./terminal-record.ts";

type Failure = Readonly<{ code: ErrorMessage["code"]; message: string }>;

type TerminalInputOptions = Readonly<{
  record: TerminalRecord;
  protection: Pick<TerminalProtection, "reconcile">;
  authority: Pick<MachineAuthorityRegistry, "dispatch" | "controlReadiness" | "waitForCurrentFenceAcknowledgement">;
  find: (id: string) => TerminalRow | undefined;
  live: (context: RouterHandlerContext) => boolean;
  operatorGrant: (row: Readonly<{ id: string; paneId: string; terminalId: string }>, context: RouterHandlerContext) => () => boolean;
  deadline: (nodeId: string) => Deadline;
  callerOf: (nodeId: string, context: RouterHandlerContext) => Parameters<MachineAuthorityRegistry["dispatch"]>[1];
  notSentText: (settlement: object) => string;
  unreadable: Failure;
  signIn: Failure;
  fenceTimer?: FenceReadinessTimer | undefined;
}>;

const GONE: Failure = { code: "not-found", message: "Terminal is gone" };
const NOT_SENT: Failure = { code: "not-sent", message: "Terminal input not sent" };
const NOT_CONNECTED: Failure = { code: "machine-not-connected", message: "Machine unavailable" };

/** Types into a plain terminal: one text write for each browser message, with no lease. */
export function createTerminalInput(options: TerminalInputOptions) {
  const { record, protection, authority, find, live } = options;

  const write = async (id: string, data: string, context: RouterHandlerContext): Promise<Failure | undefined> => {
    if (Buffer.byteLength(data, "utf8") > MAX_SESSION_KEYS_BYTES) {
      return { code: "validation-failed", message: `Terminal input exceeds the ${String(MAX_SESSION_KEYS_BYTES / 1024)} KiB per-frame cap` };
    }
    if (record.rows() === undefined) return options.unreadable;
    const row = find(id);
    if (row === undefined) return GONE;
    if (row.state === "pending") return { code: "not-sent", message: "Terminal is still opening" };
    const { nodeId, paneId, terminalId } = row;
    // A paste loses its markers, so its lines reach the shell as typed lines.
    const text = terminalPasteText(data) ?? data;
    if (text === "") return undefined;
    const deadline = options.deadline(nodeId);
    const dispatch = async (): Promise<Failure | undefined> => {
      const outcome = authority.dispatch(nodeId, options.callerOf(nodeId, context), "pane.input",
        { paneId, text, expectedTerminalId: terminalId },
        { deadline, mutation: true, operatorGrant: options.operatorGrant({ id, paneId, terminalId }, context) });
      if (outcome.kind === "refused") {
        if (!live(context)) return options.signIn;
        if (outcome.reason !== "not-authorized") return NOT_CONNECTED;
        return options.operatorGrant({ id, paneId, terminalId }, context)() ? NOT_SENT : GONE;
      }
      const { settlement } = await outcome.settled;
      if (settlement.outcome === "ok") return undefined;
      if (settlement.outcome === "unknown") return { code: "delivery-unconfirmed", message: "Terminal input not confirmed" };
      if (settlement.outcome === "unsupported" || settlement.cause !== "reply") {
        return live(context) ? { code: "internal", message: options.notSentText(settlement) } : options.signIn;
      }
      const { reason } = settlement;
      if (typeof reason !== "object" || reason === null || !("code" in reason) || reason.code !== "not-found") {
        return { code: "internal", message: "Terminal input failed" };
      }
      void protection.reconcile(nodeId);
      return GONE;
    };
    return await withCurrentFenceReadiness<Promise<Failure | undefined>>({
      authority, nodeId, deadline, timer: options.fenceTimer ?? realInputTimer,
      runReady: dispatch,
      onTimedOut: () => Promise.resolve(NOT_CONNECTED),
      onWaitRejected: (error) => Promise.reject(new Error("Fence wait failed", { cause: error })),
    });
  };

  return { write };
}
