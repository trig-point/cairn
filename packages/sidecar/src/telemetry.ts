import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { unescape } from "node:querystring";
import { parseEnv } from "node:util";
import type { TransportDropMessage } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { transportDebugEnabled } from "@cairn/host-service";
import type { EventLoopLagRecord } from "./event-loop-watch.ts";

// Native DNS lookups cannot be cancelled, so delivery runs in a child we can terminate.
const transportSource = String.raw`
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
process.once("disconnect", () => process.exit(0));
process.once("message", ({ target, headers, payload }) => {
  process.channel?.ref();
  let settled = false;
  const finish = (status) => {
    if (settled) return;
    settled = true;
    if (process.connected) process.send(status, () => process.disconnect());
  };
  try {
    const request = (target.startsWith("https:") ? httpsRequest : httpRequest)(target, {
      method: "POST", headers, agent: false,
    }, (response) => {
      response.once("error", () => finish(0));
      response.once("end", () => finish(response.statusCode));
      response.resume();
    });
    request.once("socket", (socket) => socket.unref());
    request.once("error", () => finish(0));
    request.once("close", () => finish(0));
    request.end(payload);
  } catch { finish(0); }
});
`;

/** A host with no Grafana settings is a normal install, not a failed export. */
async function exporterSettings(environment: NodeJS.ProcessEnv): Promise<NodeJS.Dict<string>> {
  if (environment.OTEL_EXPORTER_OTLP_ENDPOINT && environment.OTEL_EXPORTER_OTLP_HEADERS) return environment;
  try {
    return parseEnv(await readFile(join(dirname(resolveConfigFilePath(environment)), "grafana-cloud.env"), "utf8"));
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

// The collector answers these for a record it will never accept, so sending it again cannot help.
const REJECTED_FOR_GOOD: ReadonlySet<number> = new Set([400, 413, 422]);

// No error here may quote a setting: Node's own messages do, credentials included.
function parseSettings(endpoint: string, configuredHeaders: string): { url: URL; headers: Record<string, string> } {
  const invalid = "Telemetry export settings are invalid";
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  if (url === undefined || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error(invalid);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/v1/logs`;
  const headers = new Map<string, string>();
  for (const entry of configuredHeaders.split(",")) {
    const separator = entry.indexOf("=");
    const name = entry.slice(0, separator).trim().toLowerCase();
    const encoded = entry.slice(separator + 1).trim();
    if (separator < 1 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/u.test(name)) throw new Error(invalid);
    // Never throws: a bad byte such as %ff becomes U+FFFD, which the check below refuses.
    const value = unescape(encoded);
    if (!/^[\t\x20-\x7e\x80-\xff]*$/u.test(value)) throw new Error(invalid);
    headers.set(name, value);
  }
  return { url, headers: { ...Object.fromEntries(headers), "content-type": "application/json" } };
}

type TelemetryFieldValue = string | number | undefined;

async function emitTelemetryRecord(
  scope: string,
  eventName: string,
  startedAtMs: number,
  fields: Readonly<Record<string, TelemetryFieldValue>>,
  cancelled: AbortSignal,
): Promise<number | undefined> {
  const environment = process.env;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let stopChild: (() => void) | undefined;
  const listening = new AbortController();
  try {
    const expired = new Promise<never>((_resolve, reject) => {
      cancelled.addEventListener("abort", () => reject(new Error("Telemetry export cancelled")), { once: true, signal: listening.signal });
      deadline = setTimeout(() => reject(new Error("Telemetry export timed out")), 2_000);
      deadline.unref();
    });
    cancelled.throwIfAborted();
    return await Promise.race([expired, (async () => {
      const { OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS } = await exporterSettings(environment);
      if (stopped || !OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || !OTEL_EXPORTER_OTLP_HEADERS?.trim()) return;
      if (transportDebugEnabled(environment)) throw new Error("Telemetry export is off while transport debugging would print its headers");
      const { url, headers } = parseSettings(OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS);
      const stringAttribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
      const attributes = Object.entries({ "event.name": eventName, ...fields }).flatMap(([key, value]) => value === undefined ? []
        : [typeof value === "string" ? stringAttribute(key, value) : { key, value: { intValue: String(value) } }]);
      const payload = JSON.stringify({ resourceLogs: [{ resource: { attributes: [
        stringAttribute("service.name", "cairn-telemetry"),
        stringAttribute("machine", hostname().split(".")[0]!),
      ] }, scopeLogs: [{ scope: { name: scope }, logRecords: [{
        timeUnixNano: String(BigInt(startedAtMs) * 1_000_000n), severityNumber: 9,
        body: { stringValue: eventName }, attributes,
      }] }] }] });
      const status = await new Promise<number>((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "--eval", transportSource], {
          stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
        });
        child.unref();
        child.channel?.ref();
        stopChild = () => {
          if (child.connected) child.disconnect();
          child.channel?.unref();
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        };
        child.on("message", (message) => resolve(Number(message)));
        child.once("exit", () => resolve(0));
        child.once("close", () => resolve(0));
        child.once("disconnect", () => resolve(0));
        child.once("error", () => resolve(0));
        child.send({ target: url.href, headers, payload }, (error) => { if (error) resolve(0); });
      });
      if (REJECTED_FOR_GOOD.has(status)) return status;
      if (status < 200 || status >= 300) throw new Error("Telemetry collector did not accept the event");
      return undefined;
    })()]);
  } finally {
    stopped = true;
    listening.abort();
    clearTimeout(deadline);
    stopChild?.();
  }
}

/**
 * Resolves once the collector took the event or none is configured, or with the status of a rejection for good.
 * Rejects when a retry could still deliver it.
 */
export function emitBrowserTransportDrop(id: string, report: Omit<TransportDropMessage, "type" | "requestId">,
  cancelled: AbortSignal): Promise<number | undefined> {
  return emitTelemetryRecord("transport", "cairn.transport_drop", report.startedAtMs, {
    "event.id": id,
    source: report.source, cause: report.cause, hop: report.hop, started_at_ms: report.startedAtMs,
    duration_ms: report.durationMs, close_code: report.closeCode, close_reason: report.closeReason,
    http_status: report.httpStatus,
  }, cancelled);
}

/** Exports one host event-loop standstill record through the existing OTLP log pipeline. */
export function emitEventLoopLag(report: EventLoopLagRecord, cancelled: AbortSignal): Promise<number | undefined> {
  return emitTelemetryRecord("sidecar", "cairn.event_loop_lag", report.startedAtMs, {
    started_at_ms: report.startedAtMs,
    duration_ms: report.durationMs,
    cpu_ms: report.cpuMs,
    cause: report.cause,
    section: report.section,
    suppressed_count: report.suppressedCount,
  }, cancelled);
}
