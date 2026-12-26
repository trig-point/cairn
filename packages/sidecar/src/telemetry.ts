import { spawn } from "node:child_process";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import type { TransportDropMessage } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";

// Native DNS lookups cannot be cancelled, so delivery runs in a child we can terminate.
const transportSource = String.raw`
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
process.once("disconnect", () => process.exit(0));
process.once("message", ({ target, headers, payload }) => {
  process.channel?.ref();
  let settled = false;
  const finish = (delivered) => {
    if (settled) return;
    settled = true;
    if (process.connected) process.send(delivered, () => process.disconnect());
  };
  try {
    const request = (target.startsWith("https:") ? httpsRequest : httpRequest)(target, {
      method: "POST", headers, agent: false,
    }, (response) => {
      response.once("error", () => finish(false));
      response.once("end", () => finish(response.statusCode >= 200 && response.statusCode < 300));
      response.resume();
    });
    request.once("socket", (socket) => socket.unref());
    request.once("error", () => finish(false));
    request.once("close", () => finish(false));
    request.end(payload);
  } catch { finish(false); }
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

/** Resolves once the collector took the event or none is configured; rejects when a retry could still deliver it. */
export async function emitBrowserTransportDrop(id: string, report: Omit<TransportDropMessage, "type" | "requestId">): Promise<void> {
  const environment = process.env;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let stopChild: (() => void) | undefined;
  try {
    const expired = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("Telemetry export timed out")), 2_000);
      deadline.unref();
    });
    await Promise.race([expired, (async () => {
      const { OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS } = await exporterSettings(environment);
      if (stopped || !OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || !OTEL_EXPORTER_OTLP_HEADERS?.trim()) return;
      if (/(?:^|[,\s])(?:https?|net|tls|child_process)(?=$|[,\s])|\*/iu.test(environment.NODE_DEBUG ?? "")) {
        throw new Error("Telemetry export is off while NODE_DEBUG would print its headers");
      }
      const url = new URL(OTEL_EXPORTER_OTLP_ENDPOINT);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Telemetry endpoint must be an HTTP URL without credentials");
      }
      url.pathname = `${url.pathname.replace(/\/+$/u, "")}/v1/logs`;
      const headers = new Map<string, string>();
      for (const entry of OTEL_EXPORTER_OTLP_HEADERS.split(",")) {
        const separator = entry.indexOf("=");
        if (separator < 1) throw new Error("Telemetry headers are malformed");
        const name = entry.slice(0, separator).trim().toLowerCase();
        const value = decodeURIComponent(entry.slice(separator + 1).trim());
        validateHeaderName(name);
        validateHeaderValue(name, value);
        headers.set(name, value);
      }
      const fields = {
        "event.name": "cairn.transport_drop", "event.id": id,
        source: report.source, cause: report.cause, hop: report.hop, started_at_ms: report.startedAtMs,
        duration_ms: report.durationMs, close_code: report.closeCode, close_reason: report.closeReason,
        http_status: report.httpStatus,
      };
      const stringAttribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
      const attributes = Object.entries(fields).flatMap(([key, value]) => value === undefined ? []
        : [typeof value === "string" ? stringAttribute(key, value) : { key, value: { intValue: String(value) } }]);
      const payload = JSON.stringify({ resourceLogs: [{ resource: { attributes: [
        stringAttribute("service.name", "cairn-telemetry"),
        stringAttribute("machine", hostname().split(".")[0]!),
      ] }, scopeLogs: [{ scope: { name: "transport" }, logRecords: [{
        timeUnixNano: String(BigInt(report.startedAtMs) * 1_000_000n), severityNumber: 9,
        body: { stringValue: "cairn.transport_drop" }, attributes,
      }] }] }] });
      const delivered = await new Promise<boolean>((resolve) => {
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
        child.on("message", (message) => resolve(message === true));
        child.once("exit", () => resolve(false));
        child.once("close", () => resolve(false));
        child.once("disconnect", () => resolve(false));
        child.once("error", () => resolve(false));
        child.send({ target: url.href, headers: { ...Object.fromEntries(headers), "content-type": "application/json" }, payload },
          (error) => { if (error) resolve(false); });
      });
      if (!delivered) throw new Error("Telemetry collector did not accept the event");
    })()]);
  } finally {
    stopped = true;
    clearTimeout(deadline);
    stopChild?.();
  }
}
