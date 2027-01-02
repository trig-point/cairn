import { applyGoogleModelNames, readGoogleAccounts } from "@cairn/host-service/cliproxy-google";
import { PROVIDER_KEYS_REASON_TEXT } from "@cairn/contract";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { writeInitialCliproxyConfig } from "./cliproxy-config.ts";
import { PAGE_PROBLEMS } from "./cliproxy-page.ts";
import { createCliproxyGeminiPool, GEMINI_ACCOUNT_PRESENT, GEMINI_POOL_CHANGED, GeminiWriteUnanswered, validateCliproxyGeminiEntries, type GeminiPoolChange } from "@cairn/host-service/cliproxy-gemini-pool";
import { readCliproxyGeminiUsage } from "@cairn/host-service/cliproxy-gemini-usage";
import { BAD_LOG_SETTINGS, BAD_SERVER_SETTINGS, CONFIG_DRIFT, CONFIG_PROBLEM, LOG_LIMIT_UNCONFIRMED, PANEL_UNCONFIRMED, SECRET_PROBLEM, SHUTDOWN_TIMEOUT_UNCONFIRMED, STOPPED, VOLUME_FAILURE, applyCliproxyLogLimit, applyCliproxyShutdownTimeout, openInstalledCliproxyManagement, readVolume, verifyConfig, volumeCommand } from "@cairn/host-service/cliproxy-install";
import { CliproxyReadError, validCliproxyManagementSecret, CLIPROXY_CURL_IMAGE, CLIPROXY_HELPER_FAILURE, CLIPROXY_DEBUG_REFUSAL, cliproxyDeadline, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { GeminiNoRetry } from "@cairn/host-service/gemini-key-errors";
import { CLIPROXY_MUSE_IMAGE } from "@cairn/host-service/cliproxy-muse-usage";
import type { ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { bindInstallProgress, installProgressClock, installWait } from "./install-progress.ts";

type VolumeTarget = Readonly<{ name: string; volume: string; image: string }>;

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

const MUSE_IMAGE_WARNING = "Muse usage helper image is unavailable. Retry: cairn model-gateway login";
const museImageStages = new Set<{ stop: AbortController; warn: () => void; finish: () => Promise<unknown>; done: Promise<unknown>; endLine: () => void }>();

export function stageMuseHelperImage(adapter: ModelGatewayDockerAdapter, warn: (line: string) => void, signal?: AbortSignal,
  after?: () => Promise<void>): void {
  const stop = new AbortController();
  const budget = AbortSignal.any([stop.signal, AbortSignal.timeout(45_000), ...(signal === undefined ? [] : [signal])]);
  let warned = false;
  let finished: Promise<unknown> | undefined;
  const stage = {
    stop, endLine: (): void => undefined, warn: () => {
      if (warned || signal?.aborted === true) return;
      warned = true;
      stage.endLine();
      try { warn(MUSE_IMAGE_WARNING); } catch (error) { return { error }; }
      return undefined;
    }, finish: () => {
      if (finished !== undefined) return finished;
      // Run receipt cleanup once and turn any write failure into { error } instead of rejecting.
      finished = Promise.resolve().then(() => after?.()).catch((error: unknown) => {
        stage.warn();
        return { error };
      });
      return finished;
    }, done: Promise.resolve() as Promise<unknown>,
  };
  stage.done = pullMuseHelperImage(adapter, budget)
    .then((result): unknown => {
      if (result !== true) stage.warn();
      return result;
    })
    .catch((error: unknown) => {
      stage.warn();
      return { error };
    })
    .then(async (result) => {
      await stage.finish();
      return result;
    })
    .finally(() => { museImageStages.delete(stage); });
  museImageStages.add(stage);
}

export async function finishMuseImageStages(graceMs = 8_000, settleMs = 1_000): Promise<void> {
  if (museImageStages.size === 0) return;
  await installWait({ progress: bindInstallProgress(), heartbeat: true }, "staging the optional Muse usage helper", installProgressClock, async endLine => {
    const stages = [...museImageStages];
    for (const stage of stages) stage.endLine = endLine;
    const aborted: typeof stages = [];
    const timer = new AbortController();
    try {
      await Promise.race([Promise.allSettled(stages.map(stage => stage.done)), wait(graceMs, undefined, { signal: timer.signal })]);
    } finally {
      timer.abort();
      for (const stage of stages) {
        if (!museImageStages.delete(stage)) continue;
        stage.stop.abort();
        stage.warn();
        aborted.push(stage);
      }
    }
    if (aborted.length === 0) return;
    // Wait briefly for aborted pulls to finish before writing any remaining receipt end mark once.
    const settleTimer = new AbortController();
    try {
      await Promise.race([Promise.allSettled(aborted.map(stage => stage.done)), wait(settleMs, undefined, { signal: settleTimer.signal })]);
    } finally {
      settleTimer.abort();
    }
    await Promise.allSettled(aborted.map(stage => stage.finish()));
  });
}

async function pullMuseHelperImage(adapter: ModelGatewayDockerAdapter, budget: AbortSignal): Promise<boolean | { error: unknown }> {
  try {
    const image = await adapter.run(["image", "inspect", "--format", "{{.Id}}", CLIPROXY_MUSE_IMAGE], "capture", budget);
    return image.exitCode === 0 || !budget.aborted && (await adapter.run(["pull", CLIPROXY_MUSE_IMAGE], "capture", budget)).exitCode === 0;
  } catch (error) {
    return { error };
  }
}

export async function openInstalledGeminiPool(adapter: ModelGatewayDockerAdapter, record: ModelGatewayInstallRecord | undefined,
  signal?: AbortSignal, name?: string) {
  return createCliGeminiPool(await openInstalledCliproxyManagement(adapter, record, signal, name, validateCliproxyGeminiEntries));
}

/** The pool with the usage read, which only the CLI shows. */
export function createCliGeminiPool(manage: CliproxyManagement) {
  const pool = createCliproxyGeminiPool(manage);
  return {
    ...pool,
    usage: (signal?: AbortSignal) => readCliproxyGeminiUsage(manage, pool.list, signal),
    applyModelNames: (signal?: AbortSignal) => applyGoogleModelNames(manage, signal),
    applyLogLimit: (signal?: AbortSignal) => applyCliproxyLogLimit(manage, signal),
    applyShutdownTimeout: (signal?: AbortSignal) => applyCliproxyShutdownTimeout(manage, signal),
    holdsAccount: async (signal?: AbortSignal) => (await readGoogleAccounts(manage, signal)).length > 0,
  };
}

const SAFE_DIAGNOSTIC = /^(?:Invalid CLIProxyAPI management (?:credential|ETag|body|response)|Invalid Gemini (?:API key|key fingerprint|key pool response)|Gemini API key is already in the pool|Gemini key pool response has no ETag|Duplicate key in Gemini key pool|Gemini key pool entry differs from the managed configuration|CLIProxyAPI install record or container identity is unavailable|CLIProxyAPI container identity could not be verified|CLIProxyAPI management requires Docker stdin|CLIProxyAPI management response exceeded its size limit|CLIProxyAPI initial config could not be written|CLIProxyAPI management helper image is unavailable|CLIProxyAPI did not confirm the Gemini key pool update|CLIProxyAPI refused the Gemini key pool (?:read|update) \(HTTP [2-5][0-9]{2}\))\.$/u;
const GOOGLE_DIAGNOSTIC = /^(?:Invalid (?:Google account list|CLIProxyAPI OAuth config) response|CLIProxyAPI did not confirm the Google model names|CLIProxyAPI refused the (?:account list read|OAuth config read|Google model names) \(HTTP [2-5][0-9]{2}\))\.$/u;

export function cliproxyDiagnostic(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  return [CLIPROXY_DEBUG_REFUSAL, SECRET_PROBLEM, CONFIG_PROBLEM, CLIPROXY_HELPER_FAILURE, VOLUME_FAILURE, STOPPED, GEMINI_POOL_CHANGED,
    PANEL_UNCONFIRMED, BAD_LOG_SETTINGS, LOG_LIMIT_UNCONFIRMED, BAD_SERVER_SETTINGS, SHUTDOWN_TIMEOUT_UNCONFIRMED, ...PAGE_PROBLEMS].includes(message)
    || message === GEMINI_ACCOUNT_PRESENT || message === PROVIDER_KEYS_REASON_TEXT["not-google-key"]
    || CONFIG_DRIFT.test(message) || SAFE_DIAGNOSTIC.test(message) || GOOGLE_DIAGNOSTIC.test(message) ? message : fallback;
}

export function retryCliproxyReadiness(error: unknown): boolean {
  return error instanceof Error && ([CLIPROXY_HELPER_FAILURE, VOLUME_FAILURE, CONFIG_PROBLEM].includes(error.message) || CONFIG_DRIFT.test(error.message));
}

type GeminiPool = Awaited<ReturnType<typeof openInstalledGeminiPool>>;

export async function refreshGeminiModels(
  pool: GeminiPool, signal?: AbortSignal, onLogLimitFailure?: () => void, onShutdownTimeoutFailure?: () => void,
): Promise<void> {
  try { await pool.refreshModels(signal); }
  catch (error) {
    if (!(error instanceof Error) || ![GEMINI_POOL_CHANGED, CLIPROXY_HELPER_FAILURE].includes(error.message)) throw error;
    await pool.refreshModels(signal);
  }
  await pool.applyModelNames(signal);
  try {
    await pool.applyLogLimit(signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (onLogLimitFailure === undefined) throw error;
    onLogLimitFailure();
  }
  try {
    await pool.applyShutdownTimeout(signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (onShutdownTimeoutFailure === undefined) throw error;
    onShutdownTimeoutFailure();
  }
  signal?.throwIfAborted();
}

export async function addGeminiLoginKey(pool: GeminiPool, key: string): Promise<string> {
  return changeGeminiKey(pool, { action: "add", key });
}

export async function changeGeminiKey(pool: GeminiPool, change: GeminiPoolChange): Promise<string> {
  const fingerprint = change.action === "remove" ? change.fingerprint : machineSecretHash(change.key);
  for (let attempt = 1; ; attempt += 1) {
    try { return await pool.change(change); }
    catch (error) {
      if (!(error instanceof GeminiWriteUnanswered)) throw error;
      // A reply was lost, so only the pool says whether the write landed.
      const keys = await pool.list().catch((cause: unknown) => {
        throw new GeminiNoRetry("Result unknown. Check with: cairn model-gateway usage gemini", { cause });
      });
      const added = change.action === "remove" || keys.includes(fingerprint);
      if (added && (change.action === "add" || !keys.includes(change.fingerprint))) return fingerprint;
      if (attempt === 2) throw error;
    }
  }
}
