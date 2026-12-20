import { randomBytes } from "node:crypto";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { writeInitialCliproxyConfig } from "./cliproxy-config.ts";
import { createCliproxyGeminiPool, validateCliproxyGeminiEntries } from "./cliproxy-gemini-pool.ts";
import { CONFIG_PROBLEM, SECRET_PROBLEM, STOPPED, VOLUME_FAILURE, openInstalledCliproxyManagement, readVolume, verifyConfig, volumeCommand } from "@cairn/host-service/cliproxy-install";
import { CliproxyReadError, validCliproxyManagementSecret, CLIPROXY_CURL_IMAGE, CLIPROXY_HELPER_FAILURE, CLIPROXY_DEBUG_REFUSAL, cliproxyDeadline } from "@cairn/host-service/cliproxy-management";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

type VolumeTarget = Readonly<{ name: string; volume: string }>;

const PUBLISH_FILE = `
set -eu
umask 077
temporary=$(mktemp /data/.cairn-XXXXXX)
trap 'rm -f "$temporary"' EXIT
cat > "$temporary"
sync "$temporary"
ln -T "$temporary" "$1"
sync -f /data
`;

export async function prepareCliproxyVolume(adapter: ModelGatewayDockerAdapter, target: VolumeTarget, alreadyInstalled: boolean,
  signal?: AbortSignal): Promise<void> {
  const { secret, config } = await readVolume(adapter, target, signal);
  if (config !== "") {
    validateCliproxyGeminiEntries(await verifyConfig(secret, config));
    return;
  }
  if (alreadyInstalled) throw new CliproxyReadError(CONFIG_PROBLEM, "malformed-response");
  const chosen = secret || randomBytes(32).toString("base64url");
  if (!validCliproxyManagementSecret(chosen)) throw new CliproxyReadError(SECRET_PROBLEM, "management-secret-unavailable");
  if (secret === "") await volumeCommand(adapter, target, false, PUBLISH_FILE, ["/data/management-secret"], chosen, signal);
  await writeInitialCliproxyConfig(chosen, async contents => {
    await volumeCommand(adapter, target, false, PUBLISH_FILE, ["/data/config.yaml"], contents, signal);
  });
  const published = await readVolume(adapter, target, signal);
  validateCliproxyGeminiEntries(await verifyConfig(published.secret, published.config));
}

export async function ensureCliproxyHelperImage(adapter: ModelGatewayDockerAdapter, signal?: AbortSignal): Promise<void> {
  const result = await adapter.run(["image", "inspect", "--format", "{{.Id}}", CLIPROXY_CURL_IMAGE], "capture", cliproxyDeadline(signal));
  if (result.exitCode === 0) return;
  if (!/\bNo such image\b/iu.test(result.stderr ?? "") ||
    (await adapter.run(["pull", CLIPROXY_CURL_IMAGE], "capture", cliproxyDeadline(signal))).exitCode !== 0) {
    throw new Error("CLIProxyAPI management helper image is unavailable.");
  }
}

export async function openInstalledGeminiPool(adapter: ModelGatewayDockerAdapter, record: ModelGatewayInstallRecord | undefined,
  signal?: AbortSignal, name?: string) {
  return createCliproxyGeminiPool(await openInstalledCliproxyManagement(adapter, record, signal, name, validateCliproxyGeminiEntries));
}

const SAFE_DIAGNOSTIC = /^(?:Invalid CLIProxyAPI management (?:credential|ETag|body|response)|Invalid Gemini (?:API key|key fingerprint|key pool response)|Gemini key fingerprint was not found|Gemini API key is already in the pool|Gemini key pool response has no ETag|Duplicate key in Gemini key pool|Gemini key pool entry differs from the managed configuration|CLIProxyAPI install record or container identity is unavailable|CLIProxyAPI container identity could not be verified|CLIProxyAPI management requires Docker stdin|CLIProxyAPI management response exceeded its size limit|CLIProxyAPI initial config could not be written|CLIProxyAPI management helper image is unavailable|CLIProxyAPI did not confirm the Gemini key pool update|CLIProxyAPI refused the Gemini key pool (?:read|update) \(HTTP [2-5][0-9]{2}\))\.$/u;

export function cliproxyDiagnostic(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return [CLIPROXY_DEBUG_REFUSAL, SECRET_PROBLEM, CONFIG_PROBLEM, CLIPROXY_HELPER_FAILURE, VOLUME_FAILURE, STOPPED, "Gemini key pool changed. Retry the operation."].includes(message)
    || SAFE_DIAGNOSTIC.test(message) ? message : fallback;
}

export function retryCliproxyReadiness(error: unknown): boolean {
  return error instanceof Error && [CLIPROXY_HELPER_FAILURE, VOLUME_FAILURE, CONFIG_PROBLEM].includes(error.message);
}

export async function addGeminiLoginKey(pool: Awaited<ReturnType<typeof openInstalledGeminiPool>>, key: string): Promise<string> {
  try { return await pool.change({ action: "add", key }); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== CLIPROXY_HELPER_FAILURE) throw error;
    const fingerprint = machineSecretHash(key);
    return (await pool.list()).includes(fingerprint) ? fingerprint : pool.change({ action: "add", key });
  }
}
