import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PROVIDER_SETTINGS_PATH, providerModeChangeSchema, providerModesConfigSchema, type ProviderModeChange, type ProviderModes } from "@cairn/contract";
import type { FleetGeminiMode } from "@cairn/contract/fleet";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import { ConfigPublicationError, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, protectInstallLock, takePrivateRunLock, withSharedPowerShell } from "@cairn/host-service";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readSettingsJson, verifySettingsOperator } from "./settings-http.ts";

export type ProviderSettingsPaths = Readonly<{
  settingsPath: string; lockPath: string; writeOperations?: ConfigWriteOperations;
  /** Runs after every attempt to publish, so an unconfirmed save is restated too. */
  onSaved?: () => void;
}>;

/** The saved Gemini mode, read again on every use so no copy of it can be stale. */
export function readGeminiMode(settingsPath: string, onUnreadable: (error: unknown) => void): FleetGeminiMode {
  try { return providerModesConfigSchema.parse(JSON.parse(readFileSync(settingsPath, "utf8"))).antigravity; }
  catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return providerModesConfigSchema.parse(undefined).antigravity;
    onUnreadable(error);
    return "unreadable";
  }
}

async function readModes(path: string): Promise<ProviderModes> {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return providerModesConfigSchema.parse(text === undefined ? undefined : JSON.parse(text));
}

function reply(response: ServerResponse, status: number, body: ProviderModes | { error: string }): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createProviderSettingsHandler(
  config: CairnConfig["sidecar"], paths: ProviderSettingsPaths, verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url !== PROVIDER_SETTINGS_PATH) return false;
    void serve(request, response, config, paths, verifier).catch(() => {
      if (!response.headersSent) reply(response, 503, { error: "Provider settings unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  paths: ProviderSettingsPaths, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (request.method === "GET") {
    const providerModes = await readModes(paths.settingsPath);
    return live() ? reply(response, 200, providerModes) : reply(response, 403, { error: "Operator sign-in required" });
  }
  const origin = request.headers.origin;
  if (request.method !== "POST" || origin === undefined || !config.allowedOrigins.some(allowed => canonicalBrowserOrigin(allowed) === origin)) {
    return reply(response, 403, { error: "Provider settings request refused" });
  }
  const change = providerModeChangeSchema.safeParse(await readSettingsJson(request));
  if (!change.success) return reply(response, 400, { error: "Invalid provider mode" });
  await withSharedPowerShell(() => saveMode(paths, change.data, live, response));
}

async function saveMode(paths: ProviderSettingsPaths, change: ProviderModeChange, live: () => boolean, response: ServerResponse): Promise<void> {
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  const attempt = await takePrivateRunLock(paths.lockPath);
  if (attempt.kind === "busy") return reply(response, 409, { error: "Another config change is in progress" });
  if (attempt.kind !== "held") return reply(response, 503, { error: "Provider settings unavailable" });
  try {
    await protectInstallLock(paths.lockPath);
    const nextModes = { ...await readModes(paths.settingsPath), [change.provider]: change.mode };
    if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
    if (response.destroyed) return;
    const operations = paths.writeOperations ?? (process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined);
    try { await writeConfigFileAtomically(paths.settingsPath, JSON.stringify(nextModes), { replaceExisting: true }, operations); }
    catch (error) {
      if (!(error instanceof ConfigPublicationError)) throw error;
      return reply(response, 503, { error: error.outcome === "confirmed-refused" ? "Provider settings not saved" : "Provider settings save unconfirmed" });
    }
    finally { paths.onSaved?.(); }
    reply(response, 200, nextModes);
  } finally {
    attempt.lock.release();
  }
}
