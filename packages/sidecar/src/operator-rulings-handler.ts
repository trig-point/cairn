import type { OperatorRulingResultMessage } from "@cairn/contract";
import { CONTROL_CHARACTER_PATTERN } from "@cairn/contract/operator-ruling";
import { openOperatorRulings } from "./operator-rulings.ts";
import { checkReceipt, type ReceiptCheckOptions } from "./receipt-check.ts";
import type { RouterDisposition } from "./router/router.ts";

type Disposition = Extract<RouterDisposition<"operator.ruling.request">, { kind: "handler" }> & { close(): void };

const controlCharacters = new RegExp(CONTROL_CHARACTER_PATTERN.source, "gu");
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primaryCode = error.errcode & 0xff;
  return primaryCode === SQLITE_BUSY || primaryCode === SQLITE_LOCKED;
}

export function operatorRulingDisposition(
  statePath: string, isHost: boolean, receipts: ReceiptCheckOptions, openStore = openOperatorRulings,
): Disposition {
  let store: ReturnType<typeof openOperatorRulings> | undefined;
  let closed = false;
  return {
    kind: "handler",
    close() {
      closed = true;
      store?.close();
      store = undefined;
    },
    handle({ requestId, operation }, context) {
      const send = (result: OperatorRulingResultMessage["result"]) =>
        context.send({ type: "operator.ruling.result", requestId, result });
      if (!isHost) {
        send({ kind: "error", code: "not-host" });
        return;
      }
      const { laneNodeId: machine, laneAskOwner: owner } = context;
      if (machine === undefined || owner === undefined || context.revoked?.aborted !== false || context.laneCredentialCurrent?.() !== true) {
        send({ kind: "error", code: "unauthenticated" });
        return;
      }
      if (closed) {
        context.send({ type: "error", requestId, code: "internal", message: "Operator rulings unavailable" });
        return;
      }

      let result: OperatorRulingResultMessage["result"];
      try {
        const receivedAt = new Date().toISOString();
        store ??= openStore(statePath, (source, words) => checkReceipt(receipts, source, words));
        result = operation.action === "list"
          ? store.list(operation.includeEnded, receivedAt, operation.cursor, operation.withTexts)
          : store.mutate(operation, { machine, owner, receivedAt });
      } catch (error) {
        if (!isSqliteContention(error)) throw error;
        result = { kind: "error", code: "busy", detail: "Rulings store busy. Retry." };
      }
      if (result.kind === "error" && result.detail !== undefined) {
        const detail = result.detail.replace(controlCharacters, "");
        send({ kind: "error", code: result.code, ...(detail === "" ? {} : { detail }) });
        return;
      }
      send(result);
    },
  };
}
