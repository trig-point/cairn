import { spawn } from "node:child_process";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { hostname } from "node:os";

// The transport owns the deadline so Git and native DNS cannot keep the CLI alive.
const transportSource = String.raw`
import { execFile } from "node:child_process";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { basename } from "node:path";
process.once("message", ({ target, headers, resourceAttributes, scopeLogs }) => {
  execFile("git", ["remote", "get-url", "origin"], {
    timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 16_384, windowsHide: true,
  }, (error, stdout) => {
    const finish = () => process.exit(0);
    setTimeout(finish, 2_000);
    const repo = error ? "unset" : basename(stdout.trim()).replace(/\.git$/u, "") || "unset";
    resourceAttributes.push({ key: "repo", value: { stringValue: repo } });
    const payload = JSON.stringify({ resourceLogs: [{ resource: { attributes: resourceAttributes }, scopeLogs }] });
    try {
      const request = (target.startsWith("https:") ? httpsRequest : httpRequest)(target, {
        method: "POST", headers, agent: false,
      }, (response) => {
        response.once("error", finish);
        response.once("end", finish);
        response.resume();
      });
      request.once("error", finish);
      request.once("close", finish);
      request.end(payload);
    } catch { finish(); }
  });
});
`;

export async function emitCommandRun(componentName: string, started: bigint, exitCode: number,
  environment: Readonly<NodeJS.ProcessEnv>): Promise<void> {
  await emitComponentRun("command", componentName, started, exitCode, environment);
}

export async function emitHelperRun(componentName: string, started: bigint, exitCode: number,
  environment: Readonly<NodeJS.ProcessEnv>, warn?: (line: string) => void): Promise<void> {
  void warn;
  await emitComponentRun("helper", componentName, started, exitCode, environment);
}

export const stringAttribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
type Attribute = ReturnType<typeof stringAttribute> | { key: string; value: { intValue: string } };

async function emitComponentRun(componentKind: "command" | "helper", componentName: string, started: bigint, exitCode: number,
  environment: Readonly<NodeJS.ProcessEnv>): Promise<void> {
  const duration = (process.hrtime.bigint() - started) / 1_000_000n;
  const attributes: Attribute[] = [
    stringAttribute("component.kind", componentKind), stringAttribute("component.name", componentName),
    { key: "duration_ms", value: { intValue: String(duration) } },
    { key: "exit_code", value: { intValue: String(exitCode) } },
  ];
  if (environment.CAIRN_RUN_ID) attributes.push(stringAttribute("run_id", environment.CAIRN_RUN_ID));
  await emitLogRecord(componentName, "cairn.component_run", Date.now(), attributes, environment);
}

export async function emitLogRecord(scope: string, event: string, timeMs: number, fields: Attribute[],
  environment: Readonly<NodeJS.ProcessEnv>): Promise<void> {
  const endpoint = environment.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const configuredHeaders = environment.OTEL_EXPORTER_OTLP_HEADERS?.trim();
  if (!endpoint || !configuredHeaders) return;
  if (/(?:^|[,\s])(?:https?|net|tls|child_process)(?=$|[,\s])|\*/iu.test(
    [environment.NODE_DEBUG, process.env.NODE_DEBUG].join(","))) return;
  try {
    const url = new URL(endpoint);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    url.pathname = `${url.pathname.replace(/\/+$/u, "")}/v1/logs`;
    const headers = new Map<string, string>();
    for (const entry of configuredHeaders.split(",")) {
      const separator = entry.indexOf("=");
      if (separator < 1) return;
      const name = entry.slice(0, separator).trim().toLowerCase();
      const value = decodeURIComponent(entry.slice(separator + 1).trim());
      validateHeaderName(name);
      validateHeaderValue(name, value);
      headers.set(name, value);
    }
    const attributes = [stringAttribute("event.name", event), ...fields];
    const resourceAttributes = [
      stringAttribute("service.name", "cairn-telemetry"),
      stringAttribute("machine", hostname().split(".")[0]!),
      ...[["lane.id", "CAIRN_LANE_ID"], ["agent.kind", "CAIRN_AGENT_KIND"], ["pane", "CAIRN_PANE"]]
        .map(([key, variable]) => stringAttribute(key!, environment[variable!] || "unset")),
    ];
    const scopeLogs = [{ scope: { name: scope }, logRecords: [{
      timeUnixNano: String(BigInt(timeMs) * 1_000_000n), severityNumber: 9,
      body: { stringValue: event }, attributes,
    }] }];
    await new Promise<void>((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "--eval", transportSource], {
        detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
      });
      child.unref();
      child.once("error", () => resolve());
      child.send({
        target: url.href, headers: { ...Object.fromEntries(headers), "content-type": "application/json" },
        resourceAttributes, scopeLogs,
      }, () => {
        if (child.connected) child.disconnect();
        resolve();
      });
    });
  } catch { /* Optional telemetry cannot change command output or its result. */ }
}
