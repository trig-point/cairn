import { transportDebugEnabled } from "./transport-debug.ts";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { googleQuotaCall } from "./cliproxy-google-quota.ts";
export type CliproxyDocker = Readonly<{
  settleDocker?: (signal?: AbortSignal) => Promise<void>;
  run: (args: readonly string[], mode?: "capture", signal?: AbortSignal) => Promise<Readonly<{ exitCode: number; stdout: string; stderr?: string }>>;
  runWithInput?: (args: readonly string[], input: (signal: AbortSignal) => Promise<string>,
    signal?: AbortSignal, output?: (chunk: string, stream: "stdout" | "stderr") => void) => Promise<Readonly<{ exitCode: number }>>;
}>;

export const CLIPROXY_CURL_IMAGE = "curlimages/curl@sha256:935d9100e9ba842cdb060de42472c7ca90cfe9a7c96e4dacb55e79e560b3ff40";
const CONTAINER_ID = /^[0-9a-f]{64}$/u;
const CONTAINER_STARTED_AT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z$/u;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/u;
const CONFIG_ETAG = /^"[0-9a-f]{64}"$/u;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Time ceiling of one management helper call, passed to curl's --max-time. */
export const CLIPROXY_MANAGEMENT_TIMEOUT_MS = 15_000;
export const CLIPROXY_GEMINI_POOL_PATH = "/config/api-keys/gemini";
export const CLIPROXY_CLIENT_KEYS_PATH = "/config/access/api-keys";
export const CLIPROXY_PROVIDERS_PATH = "/config/api-keys";
export const CLIPROXY_ENDPOINTS_PATH = "/config/api-keys/openai-compatibility";
export const CLIPROXY_CODEX_KEYS_PATH = "/config/api-keys/codex";
export const CLIPROXY_FORCE_PREFIX_PATH = "/config/routing/force-model-prefix";
export const CLIPROXY_CREDENTIALS_PATH = "/credentials";
export const CLIPROXY_GOOGLE_ACCOUNTS_PATH = CLIPROXY_CREDENTIALS_PATH;
export const CLIPROXY_OAUTH_CONFIG_PATH = "/config/oauth";
export const CLIPROXY_PANEL_PATH = "/config/management";
export const CLIPROXY_LOGS_PATH = "/config/observability/logs";
export const CLIPROXY_LOG_LIMIT_KEY = "logs-max-total-size-mb";
export const CLIPROXY_LOG_LIMIT_PATH = `${CLIPROXY_LOGS_PATH}/${CLIPROXY_LOG_LIMIT_KEY}` as const;
export const CLIPROXY_SERVER_PATH = "/config/server";
export const CLIPROXY_SHUTDOWN_TIMEOUT_KEY = "shutdown-timeout";
export const CLIPROXY_SHUTDOWN_TIMEOUT_PATH = `${CLIPROXY_SERVER_PATH}/${CLIPROXY_SHUTDOWN_TIMEOUT_KEY}` as const;
export const CLIPROXY_KV_STORE_KEY = "kv-store";
export const CLIPROXY_REFRESH_THRESHOLD_KEY = "ttl-refresh-threshold";
export const CLIPROXY_REFRESH_THRESHOLD_PATH = `${CLIPROXY_SERVER_PATH}/${CLIPROXY_KV_STORE_KEY}/${CLIPROXY_REFRESH_THRESHOLD_KEY}` as const;
export const CLIPROXY_HELPER_FAILURE = "CLIProxyAPI management helper failed.";
export const CLIPROXY_DEBUG_REFUSAL = "Disable NODE_DEBUG for CLIProxyAPI management.";

export function assertCliproxyDebugSafe(environment: Readonly<NodeJS.ProcessEnv> = process.env): void {
  if (transportDebugEnabled(environment)) {
    throw new CliproxyReadError(CLIPROXY_DEBUG_REFUSAL, "management-unavailable");
  }
}

export function cliproxyDeadline(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(25_000);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

export type CliproxyReadFailure =
  | "authentication-failed" | "unreachable" | "malformed-response" | "missing-etag"
  | "install-record-unavailable" | "container-stopped" | "container-identity-mismatch" | "management-secret-unavailable"
  | "management-unavailable" | "http-client-error" | "http-server-error" | "unexpected-http-status";

export class CliproxyReadError extends Error {
  readonly reason: CliproxyReadFailure;

  constructor(message: string, reason: CliproxyReadFailure) {
    super(message);
    this.reason = reason;
  }
}

export function cliproxyHttpReadFailure(status: number): CliproxyReadFailure {
  if (status === 401 || status === 403) return "authentication-failed";
  if (status >= 500) return "http-server-error";
  if (status >= 400) return "http-client-error";
  return "unexpected-http-status";
}

export function cliproxyReadFailure(error: unknown): CliproxyReadFailure {
  return error instanceof CliproxyReadError ? error.reason : "unreachable";
}

type ManagementRequest =
  | Readonly<{ method: "GET"; path: typeof CLIPROXY_GEMINI_POOL_PATH | typeof CLIPROXY_CLIENT_KEYS_PATH | "/config.yaml" | "/observability/usage/api-keys" | typeof CLIPROXY_GOOGLE_ACCOUNTS_PATH
    | typeof CLIPROXY_OAUTH_CONFIG_PATH | `/oauth/auth-url?${string}` | `/oauth/status?${string}` | typeof CLIPROXY_PROVIDERS_PATH | typeof CLIPROXY_FORCE_PREFIX_PATH | typeof CLIPROXY_PANEL_PATH | typeof CLIPROXY_LOGS_PATH | typeof CLIPROXY_SERVER_PATH }>
  | Readonly<{ method: "PATCH"; path: typeof CLIPROXY_PANEL_PATH; ifMatch: string; body: unknown }>
  | Readonly<{ method: "GET"; path: `/credentials/download?${string}` | `/credentials/models?${string}` }>
  | Readonly<{ method: "PATCH"; path: "/credentials/fields"; body: Readonly<{ name: string; prefix: string; request_retry: number; disable_cooling: boolean }> }>
  | Readonly<{ method: "PUT"; path: typeof CLIPROXY_GEMINI_POOL_PATH | typeof CLIPROXY_CLIENT_KEYS_PATH
    | typeof CLIPROXY_ENDPOINTS_PATH | typeof CLIPROXY_CODEX_KEYS_PATH
    | typeof CLIPROXY_FORCE_PREFIX_PATH | typeof CLIPROXY_OAUTH_CONFIG_PATH; ifMatch: string; body: unknown }>
  | Readonly<{ method: "PUT"; path: typeof CLIPROXY_LOG_LIMIT_PATH | typeof CLIPROXY_SHUTDOWN_TIMEOUT_PATH | typeof CLIPROXY_REFRESH_THRESHOLD_PATH; ifMatch: string; body: number }>
  | Readonly<{ method: "POST"; path: "/oauth/callback"; body: unknown }>
  | Readonly<{ method: "POST"; path: "/requests/api-call"; target: "google-quota"; authIndex: string; project: string; startedAt: string }>
  | Readonly<{ method: "DELETE"; path: `/oauth/session?${string}` | `/credentials?${string}` }>;

type ManagementResponse = Readonly<{ status: number; etag?: string; body: string }>;

export function validCliproxyManagementSecret(value: string): boolean {
  return /^[A-Za-z0-9_-]{32,72}$/u.test(value);
}

/** Successful bodies can contain credentials. Keep them out of diagnostics. */
export function createCliproxyManagement(
  adapter: CliproxyDocker, containerId: string, managementSecret: string,
  expectedName: string = MODEL_GATEWAY_CONTAINER_NAMES.gemini, environment?: Readonly<NodeJS.ProcessEnv>,
  pinnedImage: string = MODEL_GATEWAY_IMAGES.gemini.repoDigest,
): CliproxyManagement {
  return async (request, signal) => {
    assertCliproxyDebugSafe(environment);
    if (!validCliproxyManagementSecret(managementSecret)) throw new CliproxyReadError("Invalid CLIProxyAPI management credential.", "management-secret-unavailable");
    const runWithInput = adapter.runWithInput;
    if (runWithInput === undefined) throw new CliproxyReadError("CLIProxyAPI management requires Docker stdin.", "management-unavailable");
    const expectedStartedAt = "target" in request ? request.startedAt : undefined;
    if (!await verifiedTarget(adapter, containerId, expectedName, pinnedImage, signal, expectedStartedAt)) {
      throw new CliproxyReadError("CLIProxyAPI container identity could not be verified.", "container-identity-mismatch");
    }
    const input = curlConfig(request, managementSecret);
    const args = ["run", "--rm", "-i", "--network", `container:${containerId}`,
      "--log-driver", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", CLIPROXY_CURL_IMAGE,
      "--disable", "--silent", "--show-error", "--include", "--http1.1", "--globoff", "--noproxy", "*", "--max-time", String(CLIPROXY_MANAGEMENT_TIMEOUT_MS / 1_000), "--config", "-"];
    let stdout = "";
    let bytes = 0;
    try {
      const result = await runWithInput(args, () => Promise.resolve(input), signal, (chunk, stream) => {
        if (stream !== "stdout" || bytes > MAX_RESPONSE_BYTES) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes <= MAX_RESPONSE_BYTES) stdout += chunk;
      });
      if (result.exitCode !== 0) throw new Error();
    } catch {
      throw new Error(CLIPROXY_HELPER_FAILURE);
    }
    if (bytes > MAX_RESPONSE_BYTES) throw new CliproxyReadError("CLIProxyAPI management response exceeded its size limit.", "malformed-response");
    return parseResponse(stdout, request.method);
  };
}

export class CliproxyInvalidWriteReceipt extends CliproxyReadError {
  public constructor() { super("Invalid CLIProxyAPI management ETag.", "malformed-response"); }
}

export type CliproxyManagement = (request: ManagementRequest, signal?: AbortSignal) => Promise<ManagementResponse>;

export async function verifiedTarget(
  adapter: CliproxyDocker, id: string, expectedName: string, pinnedImage: string,
  signal: AbortSignal | undefined, expectedStartedAt?: string,
): Promise<boolean> {
  if (!CONTAINER_ID.test(id)) return false;
  if (expectedStartedAt !== undefined && !CONTAINER_STARTED_AT.test(expectedStartedAt)) return false;
  try {
    const image = await adapter.run(["image", "inspect", "--format", "{{.Id}}", pinnedImage], "capture", signal);
    const imageId = image.stdout.trim();
    if (image.exitCode !== 0 || !IMAGE_ID.test(imageId)) return false;
    const format = expectedStartedAt === undefined
      ? "{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{.Name}}"
      : "{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{.Name}}|{{.State.StartedAt}}";
    const expected = expectedStartedAt === undefined
      ? `${id}|${imageId}|true|bridge|/${expectedName}`
      : `${id}|${imageId}|true|bridge|/${expectedName}|${expectedStartedAt}`;
    const live = await adapter.run(["container", "inspect", "--format", format, id], "capture", signal);
    return live.exitCode === 0 && live.stdout.trim() === expected;
  } catch {
    return false;
  }
}

function curlConfig(request: ManagementRequest, managementSecret: string): string {
  const lines = [
    `url = ${JSON.stringify(`http://127.0.0.1:${CLIPROXYAPI_HOST_PORT}/v8/management${request.path}`)}`,
    `request = ${JSON.stringify(request.method)}`,
    `header = "Authorization: Bearer ${managementSecret}"`,
  ];
  if (request.method === "PUT" || request.method === "PATCH" || request.method === "POST") {
    if ("ifMatch" in request && !CONFIG_ETAG.test(request.ifMatch)) throw new Error("Invalid CLIProxyAPI management ETag.");
    let body: string | undefined;
    const sent = "target" in request ? googleQuotaCall(request.authIndex, request.project) : request.body;
    try { body = JSON.stringify(sent); } catch { throw new Error("Invalid CLIProxyAPI management body."); }
    if (body === undefined) throw new Error("Invalid CLIProxyAPI management body.");
    if ("ifMatch" in request) lines.push(`header = ${JSON.stringify(`If-Match: ${request.ifMatch}`)}`);
    lines.push('header = "Content-Type: application/json"',
      'header = "Expect:"', `data-binary = ${JSON.stringify(body)}`);
  }
  return lines.join("\n");
}

function parseResponse(stdout: string, method: ManagementRequest["method"]): ManagementResponse {
  const headerEnd = stdout.indexOf("\r\n\r\n");
  if (headerEnd < 0) throw new CliproxyReadError("Invalid CLIProxyAPI management response.", "malformed-response");
  const [statusLine, ...headers] = stdout.slice(0, headerEnd).split("\r\n");
  const statusMatch = /^HTTP\/1\.[01] ([2-5][0-9]{2})(?: |$)/u.exec(statusLine ?? "");
  if (statusMatch === null) throw new CliproxyReadError("Invalid CLIProxyAPI management response.", "malformed-response");
  const status = Number(statusMatch[1]);
  const etags = headers.filter(header => /^etag:/iu.test(header)).map(header => header.slice(5).trim());
  const etag = etags[0];
  if (etags.length > 1 || (etag !== undefined && !CONFIG_ETAG.test(etag))) {
    if (method === "PUT" && status === 200) throw new CliproxyInvalidWriteReceipt();
    throw new CliproxyReadError("Invalid CLIProxyAPI management ETag.", "malformed-response");
  }
  return { status, ...(etag === undefined ? {} : { etag }), body: status < 300 ? stdout.slice(headerEnd + 4) : "" };
}
