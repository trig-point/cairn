import { randomBytes } from "node:crypto";
import { compare } from "bcryptjs";
import { parse } from "yaml";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { CliproxyReadError, assertCliproxyDebugSafe, createCliproxyManagement, validCliproxyManagementSecret, cliproxyDeadline, type CliproxyDocker, type CliproxyManagement } from "./cliproxy-management.ts";
import { inspectInstalledGemini } from "./cliproxy-record.ts";
import { createCliproxyClientKeys } from "./cliproxy-client-keys.ts";

export { resolveInstalledGemini } from "./cliproxy-record.ts";

const CLIPROXY_IMAGE = MODEL_GATEWAY_IMAGES.gemini.repoDigest;
export const SECRET_PROBLEM = "CLIProxyAPI management secret is missing or mismatched. See docs/gemini-gateway-recovery.md.";
export const CONFIG_PROBLEM = "CLIProxyAPI config differs from the managed settings. See docs/gemini-gateway-recovery.md.";
export const VOLUME_FAILURE = "CLIProxyAPI volume could not be verified.";
export const STOPPED = "CLIProxyAPI container is stopped.";

type VolumeTarget = Readonly<{ name: string; volume: string }>;

const READ_VOLUME = `
set -eu
secret=/data/management-secret
config=/data/config.yaml
if [ -L "$secret" ] || [ -L "$config" ]; then exit 1; fi
if [ -e "$secret" ]; then
  [ -f "$secret" ] && [ "$(stat -c %a:%u "$secret")" = 600:0 ] || exit 1
  [ "$(wc -c < "$secret")" -le 74 ]
  cat "$secret"
fi
printf '\\000'
if [ -e "$config" ]; then
  [ -f "$config" ] && [ -s "$config" ] && [ "$(wc -c < "$config")" -le 4194304 ] || exit 1
  cat "$config"
elif [ -e /data/auth ] || [ -L /data/auth ]; then
  exit 1
fi
`;

export async function volumeCommand(adapter: CliproxyDocker, target: VolumeTarget, read: boolean,
  script: string, args: readonly string[], input: string, signal?: AbortSignal): Promise<string> {
  assertCliproxyDebugSafe();
  const name = `${target.name.slice(0, 96)}-bootstrap-${randomBytes(4).toString("hex")}`;
  let output = "";
  const result = await adapter.runWithInput?.(["run", "--rm", "-i", "--pull", "never", "--name", name, "--network", "none",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--log-driver", "none",
    "--mount", `type=volume,src=${target.volume},dst=/data,volume-nocopy${read ? ",readonly" : ""}`,
    "--entrypoint", "sh", CLIPROXY_IMAGE, "-c", script, "sh", ...args],
  () => Promise.resolve(input), cliproxyDeadline(signal), (chunk, stream) => {
    if (stream === "stdout") output += chunk;
  }).catch(() => undefined);
  if (result?.exitCode !== 0) throw new CliproxyReadError(VOLUME_FAILURE, "management-unavailable");
  return output;
}

export async function readVolume(adapter: CliproxyDocker, target: VolumeTarget, signal?: AbortSignal) {
  const output = await volumeCommand(adapter, target, true, READ_VOLUME, [], "", signal);
  const boundary = output.indexOf("\0");
  if (boundary < 0) throw new CliproxyReadError(SECRET_PROBLEM, "management-secret-unavailable");
  const secret = output.slice(0, boundary).replace(/\r?\n$/u, "");
  if (secret !== "" && !validCliproxyManagementSecret(secret)) throw new CliproxyReadError(SECRET_PROBLEM, "management-secret-unavailable");
  return { secret, config: output.slice(boundary + 1) };
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CliproxyReadError(CONFIG_PROBLEM, "malformed-response");
  return value as Record<string, unknown>;
}

export async function verifyConfig(secret: string, text: string): Promise<unknown> {
  if (!validCliproxyManagementSecret(secret)) throw new CliproxyReadError(SECRET_PROBLEM, "management-secret-unavailable");
  let config: Record<string, unknown>;
  try { config = object(parse(text, { maxAliasCount: 0 }) as unknown); }
  catch { throw new CliproxyReadError(CONFIG_PROBLEM, "malformed-response"); }
  const management = object(config.management);
  const stored = management["secret-key"];
  const isHash = typeof stored === "string" && /^\$2[aby]\$(?:0[4-9]|1[0-4])\$[./A-Za-z0-9]{53}$/u.test(stored);
  if (stored !== secret && !(isHash && await compare(secret, stored).catch(() => false))) throw new CliproxyReadError(SECRET_PROBLEM, "management-secret-unavailable");
  const server = object(config.server);
  const logs = object(object(config.observability).logs);
  const usage = object(object(config.observability).usage);
  const keys: unknown = object(config.access)["api-keys"];
  const quota = object(config["quota-exceeded"]);
  if (management["allow-remote"] !== false || management["disable-control-panel"] !== true
    || server.host !== "" || server.port !== CLIPROXYAPI_HOST_PORT
    || object(config.oauth)["auth-dir"] !== "/data/auth" || logs["request-log"] !== false
    || usage["usage-statistics-enabled"] !== true || quota["switch-project"] !== false || quota["switch-preview-model"] !== false
    || !Array.isArray(keys) || !keys.every(key => typeof key === "string" && key.length > 0)
    || !keys.some(key => typeof key === "string" && key.startsWith(GATEWAY_KEY_PLACEHOLDER_PREFIX)
      && /^[A-Za-z0-9_-]{43}$/u.test(key.slice(GATEWAY_KEY_PLACEHOLDER_PREFIX.length)))) throw new CliproxyReadError(CONFIG_PROBLEM, "malformed-response");
  return object(config["api-keys"]).gemini;
}

async function openManagement(adapter: CliproxyDocker, record: Parameters<typeof inspectInstalledGemini>[0],
  signal?: AbortSignal, name?: string, validatePool?: (entries: unknown) => void): Promise<CliproxyManagement> {
  assertCliproxyDebugSafe();
  const inspection = await inspectInstalledGemini(record, adapter, cliproxyDeadline(signal), name);
  if (inspection.status !== "verified") throw new CliproxyReadError("CLIProxyAPI install record or container identity is unavailable.", inspection.status);
  const { target } = inspection;
  if (!target.running) throw new CliproxyReadError(STOPPED, "container-stopped");
  const { secret, config } = await readVolume(adapter, target, signal);
  const pool = await verifyConfig(secret, config);
  validatePool?.(pool);
  return createCliproxyManagement(adapter, target.id, secret, target.name);
}

export async function openInstalledCliproxyManagement(...args: Parameters<typeof openManagement>): Promise<CliproxyManagement> {
  const manage = await openManagement(...args);
  const signal = args[2];
  return (request, caller) => manage(request, cliproxyDeadline(
    caller === undefined ? signal : signal === undefined ? caller : AbortSignal.any([caller, signal])));
}

export async function openInstalledCliproxyClientKeys(...args: Parameters<typeof openInstalledCliproxyManagement>) {
  return createCliproxyClientKeys(await openManagement(...args));
}
