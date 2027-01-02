import { randomBytes } from "node:crypto";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX } from "@cairn/contract/fleet";
import { CLIPROXY_AUTH_DIR, CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { CLIPROXY_LOG_LIMIT_MB, CLIPROXY_REFRESH_THRESHOLD, CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS, PANEL_OFF } from "@cairn/host-service/cliproxy-install";
import { CLIPROXY_KV_STORE_KEY, CLIPROXY_LOG_LIMIT_KEY, CLIPROXY_REFRESH_THRESHOLD_KEY, CLIPROXY_SHUTDOWN_TIMEOUT_KEY, validCliproxyManagementSecret } from "@cairn/host-service/cliproxy-management";

/** Publish the credential-bearing config atomically before starting the listener. The page stays off until its file is in the volume. */
export async function writeInitialCliproxyConfig(
  managementSecret: string, publish: (contents: string) => Promise<void>,
): Promise<void> {
  if (!validCliproxyManagementSecret(managementSecret)) throw new Error("Invalid CLIProxyAPI management credential.");
  const placeholder = GATEWAY_KEY_PLACEHOLDER_PREFIX + randomBytes(32).toString("base64url");
  const config = {
    "config-version": 8,
    server: { host: "", port: CLIPROXYAPI_HOST_PORT, [CLIPROXY_SHUTDOWN_TIMEOUT_KEY]: CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS,
      [CLIPROXY_KV_STORE_KEY]: { [CLIPROXY_REFRESH_THRESHOLD_KEY]: CLIPROXY_REFRESH_THRESHOLD } },
    management: { "secret-key": managementSecret, ...PANEL_OFF },
    access: { "api-keys": [placeholder] },
    "api-keys": { gemini: [] },
    oauth: { "auth-dir": CLIPROXY_AUTH_DIR },
    observability: {
      logs: { "request-log": false, "error-logs-max-files": 1, [CLIPROXY_LOG_LIMIT_KEY]: CLIPROXY_LOG_LIMIT_MB },
      usage: { "usage-statistics-enabled": true },
    },
    "quota-exceeded": { "switch-project": false, "switch-preview-model": false },
  };
  try {
    await publish(JSON.stringify(config, null, 2) + "\n");
  } catch {
    throw new Error("CLIProxyAPI initial config could not be written.");
  }
}
