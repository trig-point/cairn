import { randomBytes } from "node:crypto";
import { compare } from "bcryptjs";
import { parse } from "yaml";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX } from "@cairn/contract/fleet";
import { CLIPROXY_AUTH_DIR, CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { CLIPROXY_KV_STORE_KEY, CLIPROXY_LOGS_PATH, CLIPROXY_LOG_LIMIT_KEY, CLIPROXY_LOG_LIMIT_PATH, CLIPROXY_PANEL_PATH, CLIPROXY_REFRESH_THRESHOLD_KEY, CLIPROXY_REFRESH_THRESHOLD_PATH, CLIPROXY_SERVER_PATH, CLIPROXY_SHUTDOWN_TIMEOUT_KEY, CLIPROXY_SHUTDOWN_TIMEOUT_PATH, CliproxyReadError, assertCliproxyDebugSafe, cliproxyHttpReadFailure, createCliproxyManagement, validCliproxyManagementSecret, cliproxyDeadline, type CliproxyDocker, type CliproxyManagement } from "./cliproxy-management.ts";
import { inspectInstalledGemini } from "./cliproxy-record.ts";
import { createCliproxyClientKeys } from "./cliproxy-client-keys.ts";

export { resolveInstalledGemini } from "./cliproxy-record.ts";

export const SECRET_PROBLEM = "CLIProxyAPI management secret is missing or mismatched. See docs/gemini-gateway-recovery.md.";
/** Names the setting, never its value. */
const driftOf = (setting: string): CliproxyReadError => new CliproxyReadError(
  `CLIProxyAPI config differs from the managed settings: ${setting}. No machine key can be added or revoked until it is put back. See docs/gemini-gateway-recovery.md.`, "malformed-response");
export const CONFIG_DRIFT = /^CLIProxyAPI config differs from the managed settings: [a-z. -]+\. No machine key can be added or revoked until it is put back\. See docs\/gemini-gateway-recovery\.md\.$/u;
export const CONFIG_PROBLEM = "CLIProxyAPI config differs from the managed settings. See docs/gemini-gateway-recovery.md.";
export const VOLUME_FAILURE = "CLIProxyAPI volume could not be verified.";
export const STOPPED = "CLIProxyAPI container is stopped.";

// main.log rotates at 10 MB. A 12 MB limit leaves room for error records.
export const CLIPROXY_LOG_LIMIT_MB = 12;
export const LOG_LIMIT_UNCONFIRMED = "CLIProxyAPI did not confirm the log limit.";
export const BAD_LOG_SETTINGS = "Invalid CLIProxyAPI log settings response.";
// CLIProxyAPI stops itself after 30 seconds regardless of the setting, reserving up to 5 seconds for usage records.
export const CLIPROXY_OWN_STOP_SECONDS = 30;
export const CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS = CLIPROXY_OWN_STOP_SECONDS - 5;
export const SHUTDOWN_TIMEOUT_UNCONFIRMED = "CLIProxyAPI did not confirm the shutdown timeout.";
export const BAD_SERVER_SETTINGS = "Invalid CLIProxyAPI server settings response.";
// Half of the seven-day signature expiry: only then is an entry extended, instead of on every request.
export const CLIPROXY_REFRESH_THRESHOLD = 0.5;
export const REFRESH_THRESHOLD_UNCONFIRMED = "CLIProxyAPI did not confirm the refresh threshold.";

export type CliproxyNumberSetting = Readonly<{
  label: string;
  sectionPath: typeof CLIPROXY_LOGS_PATH | typeof CLIPROXY_SERVER_PATH;
  settingPath: typeof CLIPROXY_LOG_LIMIT_PATH | typeof CLIPROXY_SHUTDOWN_TIMEOUT_PATH | typeof CLIPROXY_REFRESH_THRESHOLD_PATH;
  key: typeof CLIPROXY_LOG_LIMIT_KEY | typeof CLIPROXY_SHUTDOWN_TIMEOUT_KEY | typeof CLIPROXY_REFRESH_THRESHOLD_KEY;
  containerKey?: typeof CLIPROXY_KV_STORE_KEY;
  defaultValue: number;
  applyOnHealthy: boolean;
  keep: (value: number) => boolean;
  unconfirmed: string;
  badResponse: string;
}>;

const LOG_LIMIT_SETTING: CliproxyNumberSetting = {
  label: "log limit",
  sectionPath: CLIPROXY_LOGS_PATH,
  settingPath: CLIPROXY_LOG_LIMIT_PATH,
  key: CLIPROXY_LOG_LIMIT_KEY,
  defaultValue: CLIPROXY_LOG_LIMIT_MB,
  applyOnHealthy: false,
  keep: value => value !== 0,
  unconfirmed: LOG_LIMIT_UNCONFIRMED,
  badResponse: BAD_LOG_SETTINGS,
};

const SHUTDOWN_TIMEOUT_SETTING: CliproxyNumberSetting = {
  label: "shutdown timeout",
  sectionPath: CLIPROXY_SERVER_PATH,
  settingPath: CLIPROXY_SHUTDOWN_TIMEOUT_PATH,
  key: CLIPROXY_SHUTDOWN_TIMEOUT_KEY,
  defaultValue: CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS,
  applyOnHealthy: true,
  keep: value => value > 0,
  unconfirmed: SHUTDOWN_TIMEOUT_UNCONFIRMED,
  badResponse: BAD_SERVER_SETTINGS,
};

const REFRESH_THRESHOLD_SETTING: CliproxyNumberSetting = {
  label: "refresh threshold",
  sectionPath: CLIPROXY_SERVER_PATH,
  settingPath: CLIPROXY_REFRESH_THRESHOLD_PATH,
  key: CLIPROXY_REFRESH_THRESHOLD_KEY,
  containerKey: CLIPROXY_KV_STORE_KEY,
  defaultValue: CLIPROXY_REFRESH_THRESHOLD,
  applyOnHealthy: true,
  keep: value => value > 0,
  unconfirmed: REFRESH_THRESHOLD_UNCONFIRMED,
  badResponse: BAD_SERVER_SETTINGS,
};

// Every managed numeric CLIProxyAPI setting joins here so setup, provisioning, and diagnostics share one list.
export const CLIPROXY_NUMBER_SETTINGS: readonly CliproxyNumberSetting[] = [
  LOG_LIMIT_SETTING,
  SHUTDOWN_TIMEOUT_SETTING,
  REFRESH_THRESHOLD_SETTING,
];

function readNumberSetting(body: string, key: CliproxyNumberSetting["key"], badResponse: string,
  containerKey?: CliproxyNumberSetting["containerKey"]): number | undefined {
  let section: unknown;
  try { section = JSON.parse(body) as unknown; }
  catch (error) {
    if (error instanceof SyntaxError) throw new CliproxyReadError(badResponse, "malformed-response");
    throw error;
  }
  if (typeof section !== "object" || section === null || Array.isArray(section)) {
    throw new CliproxyReadError(badResponse, "malformed-response");
  }
  // An absent container means the setting was never set; a present one of the wrong shape is malformed.
  let holder = section as Record<string, unknown>;
  if (containerKey !== undefined) {
    const container = holder[containerKey];
    if (container === undefined) return undefined;
    if (typeof container !== "object" || container === null || Array.isArray(container)) {
      throw new CliproxyReadError(badResponse, "malformed-response");
    }
    holder = container as Record<string, unknown>;
  }
  const value = holder[key];
  if (value === undefined || (typeof value === "number" && Number.isFinite(value))) return value;
  throw new CliproxyReadError(badResponse, "malformed-response");
}

async function applyCliproxyNumberSetting(
  manage: CliproxyManagement, setting: CliproxyNumberSetting, signal?: AbortSignal,
): Promise<void> {
  let unanswered: unknown;
  for (let attempt = 1; ; attempt += 1) {
    const read = await manage({ method: "GET", path: setting.sectionPath }, signal);
    if (read.status !== 200) throw new CliproxyReadError(setting.unconfirmed, cliproxyHttpReadFailure(read.status));
    if (read.etag === undefined) throw new CliproxyReadError(setting.badResponse, "missing-etag");
    const current = readNumberSetting(read.body, setting.key, setting.badResponse, setting.containerKey);
    if (current !== undefined && setting.keep(current)) return;
    if (attempt > 2) throw new Error(setting.unconfirmed, { cause: unanswered });
    let status: number | undefined;
    try {
      ({ status } = await manage({ method: "PUT", path: setting.settingPath, ifMatch: read.etag, body: setting.defaultValue }, signal));
    } catch (error) {
      unanswered = error;
      signal?.throwIfAborted();
    }
    if (status !== undefined && status !== 200 && status !== 409 && status !== 412) {
      throw new CliproxyReadError(setting.unconfirmed, cliproxyHttpReadFailure(status));
    }
  }
}

export function applyCliproxyLogLimit(manage: CliproxyManagement, signal?: AbortSignal): Promise<void> {
  return applyCliproxyNumberSetting(manage, LOG_LIMIT_SETTING, signal);
}

export function applyCliproxyShutdownTimeout(manage: CliproxyManagement, signal?: AbortSignal): Promise<void> {
  return applyCliproxyNumberSetting(manage, SHUTDOWN_TIMEOUT_SETTING, signal);
}

export async function applyCliproxyNumberSettings(
  manage: CliproxyManagement, signal?: AbortSignal, onFailure?: (setting: CliproxyNumberSetting) => void,
  healthyOnly = false,
): Promise<void> {
  const settings = healthyOnly ? CLIPROXY_NUMBER_SETTINGS.filter(setting => setting.applyOnHealthy) : CLIPROXY_NUMBER_SETTINGS;
  for (const setting of settings) {
    try {
      await applyCliproxyNumberSetting(manage, setting, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (onFailure === undefined) throw error;
      onFailure(setting);
    }
  }
  signal?.throwIfAborted();
}

const PAGE_SETTINGS = "management page";
export const PANEL_UNCONFIRMED = "CLIProxyAPI did not confirm the management page setting.";
/** The page is served, any address may sign in with the key, and the balancer fetches no page of its own. */
export const PANEL_ON = { "allow-remote": true, "disable-control-panel": false, "disable-auto-update-panel": true };
export const PANEL_OFF = { "allow-remote": false, "disable-control-panel": true, "disable-auto-update-panel": false };

/** Which of the two states Cairn writes these settings are in; undefined for any other. Before the page, Cairn left the third one out. */
function panelState(management: Record<string, unknown>): "on" | "off" | undefined {
  const updatesOff = management["disable-auto-update-panel"] ?? false;
  const matches = (state: typeof PANEL_ON): boolean => management["allow-remote"] === state["allow-remote"]
    && management["disable-control-panel"] === state["disable-control-panel"] && updatesOff === state["disable-auto-update-panel"];
  return matches(PANEL_ON) ? "on" : matches(PANEL_OFF) ? "off" : undefined;
}

type VolumeTarget = Readonly<{ name: string; volume: string; image: string }>;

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
    "--entrypoint", "sh", target.image, "-c", script, "sh", ...args],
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

/** The parsed config, once the management key is known to fit it. Its other settings are not looked at. */
async function configOfKey(secret: string, text: string) {
  if (!validCliproxyManagementSecret(secret)) throw new CliproxyReadError(SECRET_PROBLEM, "management-secret-unavailable");
  let config: Record<string, unknown>;
  try { config = object(parse(text, { maxAliasCount: 0 }) as unknown); }
  catch { throw new CliproxyReadError(CONFIG_PROBLEM, "malformed-response"); }
  const management = object(config.management);
  const stored = management["secret-key"];
  const isHash = typeof stored === "string" && /^\$2[aby]\$(?:0[4-9]|1[0-4])\$[./A-Za-z0-9]{53}$/u.test(stored);
  if (stored !== secret && !(isHash && await compare(secret, stored).catch(() => false))) throw new CliproxyReadError(SECRET_PROBLEM, "management-secret-unavailable");
  return { config, management };
}

export async function verifyConfig(secret: string, text: string): Promise<unknown> {
  const { config, management } = await configOfKey(secret, text);
  const server = object(config.server);
  const logs = object(object(config.observability).logs);
  const usage = object(object(config.observability).usage);
  const keys: unknown = object(config.access)["api-keys"];
  const quota = object(config["quota-exceeded"]);
  const kept: readonly (readonly [string, boolean])[] = [
    [PAGE_SETTINGS, panelState(management) !== undefined],
    ["server host", server.host === ""],
    ["server port", server.port === CLIPROXYAPI_HOST_PORT],
    ["oauth.auth-dir", object(config.oauth)["auth-dir"] === CLIPROXY_AUTH_DIR],
    ["observability.logs.request-log", logs["request-log"] === false],
    ["observability.usage.usage-statistics-enabled", usage["usage-statistics-enabled"] === true],
    ["quota-exceeded.switch-project", quota["switch-project"] === false],
    ["quota-exceeded.switch-preview-model", quota["switch-preview-model"] === false],
    ["access.api-keys", Array.isArray(keys) && keys.every(key => typeof key === "string" && key.length > 0)
      && keys.some(key => typeof key === "string" && key.startsWith(GATEWAY_KEY_PLACEHOLDER_PREFIX)
        && /^[A-Za-z0-9_-]{43}$/u.test(key.slice(GATEWAY_KEY_PLACEHOLDER_PREFIX.length)))],
  ];
  const drifted = kept.find(([, asManaged]) => !asManaged)?.[0];
  if (drifted !== undefined) throw driftOf(drifted);
  return object(config["api-keys"]).gemini;
}

/** The page settings as they are now. After a change without an answer, a failed read leaves the change unconfirmed. */
async function readPanel(manage: CliproxyManagement, signal: AbortSignal, caller: AbortSignal | undefined, unanswered: unknown) {
  const read = await manage({ method: "GET", path: CLIPROXY_PANEL_PATH }, signal).catch((error: unknown) => {
    caller?.throwIfAborted();
    throw unanswered === undefined ? error : new Error(PANEL_UNCONFIRMED, { cause: error });
  });
  if (read.status !== 200) throw new CliproxyReadError(PANEL_UNCONFIRMED, cliproxyHttpReadFailure(read.status));
  return { state: panelState(object(parse(read.body) as unknown)), etag: read.etag };
}

/**
 * Sets the three page settings and nothing else, without a restart. "off" also ends a mix that Cairn never writes; "on" refuses it.
 * `beforeChange` runs only when there is something to change, and may still stop it.
 */
export async function setPanel(manage: CliproxyManagement, wanted: "on" | "off", caller?: AbortSignal, beforeChange?: () => Promise<void>,
  deadline: () => AbortSignal = () => cliproxyDeadline(caller)): Promise<void> {
  let unanswered: unknown;
  for (let attempt = 1; ; attempt += 1) {
    const { state, etag } = await readPanel(manage, deadline(), caller, unanswered);
    if (state === wanted) return;
    if (state === undefined && wanted === "on") throw driftOf(PAGE_SETTINGS);
    if (etag === undefined) throw new CliproxyReadError(CONFIG_PROBLEM, "malformed-response");
    if (attempt > 2) throw new Error(PANEL_UNCONFIRMED, { cause: unanswered });
    if (attempt === 1) await beforeChange?.();
    let status: number | undefined;
    try {
      ({ status } = await manage({ method: "PATCH", path: CLIPROXY_PANEL_PATH, ifMatch: etag, body: wanted === "on" ? PANEL_ON : PANEL_OFF }, deadline()));
    } catch (error) {
      // A lost reply may follow a completed write, so the settings are read again, with a time limit of their own.
      caller?.throwIfAborted();
      unanswered = error;
    }
    if (status !== undefined && status !== 200 && status !== 409 && status !== 412) throw new CliproxyReadError(PANEL_UNCONFIRMED, cliproxyHttpReadFailure(status));
  }
}

/** For the page, which must open to put another setting back: only the key has to fit. */
export async function verifyKeyOnly(secret: string, text: string): Promise<void> { await configOfKey(secret, text); }

/** The running balancer, its management key and its management. The key is only for this machine's own user. */
export async function openInstalledGemini(adapter: CliproxyDocker, record: Parameters<typeof inspectInstalledGemini>[0],
  signal?: AbortSignal, name?: string, validatePool?: (entries: unknown) => void, check = verifyConfig) {
  assertCliproxyDebugSafe();
  await adapter.settleDocker?.(signal);
  const inspection = await inspectInstalledGemini(record, adapter, cliproxyDeadline(signal), name);
  if (inspection.status !== "verified") throw new CliproxyReadError("CLIProxyAPI install record or container identity is unavailable.", inspection.status);
  const { target } = inspection;
  if (!target.running) throw new CliproxyReadError(STOPPED, "container-stopped");
  const { secret, config } = await readVolume(adapter, target, signal);
  const pool = await check(secret, config);
  validatePool?.(pool);
  return { target, secret, manage: createCliproxyManagement(adapter, target.id, secret, target.name, undefined, target.image) };
}

/** Which run of which container answered: a restart or a new container changes it. */
export type CliproxyInstance = Readonly<{ containerId: string; startedAt: string }>;

export async function openInstalledCliproxyManagement(...args: Parameters<typeof openInstalledGemini>):
  Promise<CliproxyManagement & Readonly<{ instance: CliproxyInstance }>> {
  const { manage, target } = await openInstalledGemini(...args);
  const signal = args[2];
  const limited: CliproxyManagement = (request, caller) => manage(request, cliproxyDeadline(
    caller === undefined ? signal : signal === undefined ? caller : AbortSignal.any([caller, signal])));
  return Object.assign(limited, { instance: { containerId: target.id, startedAt: target.startedAt } });
}

export async function openInstalledCliproxyClientKeys(...args: Parameters<typeof openInstalledCliproxyManagement>) {
  return createCliproxyClientKeys((await openInstalledGemini(...args)).manage);
}
