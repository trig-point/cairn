import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TransportDropMessage } from "@cairn/contract";
import { TRANSPORT_DROP_CAPABILITY } from "@cairn/contract/protocol";
import { canReportTransportDrop } from "./access/index.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/index.ts";
import { emitBrowserTransportDrop } from "./telemetry.ts";

const PENDING_REPORT_LIMIT = 128;
// Every attempt starts a process, so an unreachable exporter is not retried in a tight loop.
const EXPORT_RETRY_MS = 30_000;

type ReportFields = Omit<TransportDropMessage, "type" | "requestId">;

export function createTransportReports(database: () => DatabaseSync | undefined, diagnostics: (error: unknown) => void) {
  let worker: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let failing = false;
  let queued = 0;
  const closing = new AbortController();
  const canAccept = (context: RouterHandlerContext) => canReportTransportDrop(context)
    && context.peerCapabilities.includes(TRANSPORT_DROP_CAPABILITY);

  async function drain(): Promise<void> {
    while (!closed) {
      const reports = database();
      const pending = reports?.prepare("SELECT id, payload FROM transport_reports WHERE payload IS NOT NULL ORDER BY rowid LIMIT 1").get();
      if (reports === undefined || pending === undefined) return;
      const id = String(pending.id);
      // With no exporter configured the report is released too, or the queue would fill and refuse every later one.
      const rejected = await emitBrowserTransportDrop(id, JSON.parse(String(pending.payload)) as ReportFields, closing.signal);
      if (rejected !== undefined) diagnostics(new Error(`Transport outage export rejected with status ${rejected}; report released.`));
      failing = false;
      // The ID stays after the payload goes, so a late retry of the same outage is still recognised.
      database()?.prepare("UPDATE transport_reports SET payload = NULL WHERE id = ?").run(id);
    }
  }

  function scheduleDrain(): void {
    if (closed || worker !== undefined || retry !== undefined) return;
    worker = new Promise<void>((resolve) => setImmediate(resolve))
      .then(drain)
      .catch((error: unknown) => {
        // A cancelled export is not a failure: the row is still there for the next start.
        if (closed) return;
        if (!failing) diagnostics(new Error("Transport outage export failed; retrying.", { cause: error }));
        failing = true;
        retry = setTimeout(() => {
          retry = undefined;
          scheduleDrain();
        }, EXPORT_RETRY_MS);
        retry.unref();
      })
      .finally(() => { worker = undefined; });
  }

  function refuse(context: RouterHandlerContext, requestId: string, code: "unauthorized" | "operation-capacity-exhausted"): void {
    context.send({ type: "error", requestId, code,
      message: code === "unauthorized" ? "Transport reporting unavailable" : "Retry the transport report" });
  }

  function record(message: TransportDropMessage, context: RouterHandlerContext): void {
    const { requestId, source, hop, cause, startedAtMs, durationMs, closeCode, closeReason, httpStatus } = message;
    if (!canAccept(context)) return refuse(context, requestId, "unauthorized");
    const reports = closed ? undefined : database();
    if (reports === undefined) return refuse(context, requestId, "operation-capacity-exhausted");
    const id = createHash("sha256").update(requestId).digest("hex");
    const payload = JSON.stringify({ source, hop, cause, startedAtMs, durationMs, closeCode, closeReason, httpStatus });
    const accepted = reports.prepare(`
      INSERT OR IGNORE INTO transport_reports (id, payload)
        SELECT ?, ? WHERE (SELECT count(*) FROM transport_reports WHERE payload IS NOT NULL) < ?
    `).run(id, payload, PENDING_REPORT_LIMIT);
    if (accepted.changes === 0 && reports.prepare("SELECT 1 FROM transport_reports WHERE id = ?").get(id) === undefined) {
      return refuse(context, requestId, "operation-capacity-exhausted");
    }
    scheduleDrain();
    context.send({ type: "transport.drop.ack", requestId });
  }

  const disposition: RouterDispositionTable["transport.drop"] = {
    kind: "handler",
    handle(message, context) {
      if (!canAccept(context)) return refuse(context, message.requestId, "unauthorized");
      if (closed || queued >= PENDING_REPORT_LIMIT) return refuse(context, message.requestId, "operation-capacity-exhausted");
      queued += 1;
      // The store write waits a turn, so a burst of reports does not hold up the frames behind it.
      setImmediate(() => {
        queued -= 1;
        if (context.socketOpen?.() === false) return;
        try {
          record(message, context);
        } catch (error: unknown) {
          diagnostics(new Error("Transport outage could not be recorded.", { cause: error }));
          refuse(context, message.requestId, "operation-capacity-exhausted");
        }
      });
    },
  };
  // Reports acknowledged before a restart are still owed to the exporter.
  scheduleDrain();
  return {
    disposition,
    async close(): Promise<void> {
      closed = true;
      closing.abort();
      clearTimeout(retry);
      await worker;
    },
  };
}
