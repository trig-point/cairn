import { otherProvidersKey, PROVIDER_KEYS_REASON_TEXT, providerKey } from "@cairn/contract";
import { GEMINI_GATEWAY_MODELS, isGatewayKeyFingerprint } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { CLIPROXY_GEMINI_POOL_PATH, CLIPROXY_HELPER_FAILURE, cliproxyHttpReadFailure, CliproxyReadError, type CliproxyManagement } from "./cliproxy-management.ts";
import { geminiKeyNotFound } from "./gemini-key-errors.ts";
import { readGoogleAccounts } from "./cliproxy-google.ts";

const GEMINI_MODELS = GEMINI_GATEWAY_MODELS.map(name => ({ name }));

export const GEMINI_KEY_PRESENT = "Gemini API key is already in the pool.";
export const GEMINI_POOL_CHANGED = "Gemini key pool changed. Retry the operation.";
export const GEMINI_ACCOUNT_PRESENT = PROVIDER_KEYS_REASON_TEXT["google-account"];

/** A change's write got no reply, so it may or may not be stored. */
export class GeminiWriteUnanswered extends Error {}

export type GeminiPoolChange =
  | Readonly<{ action: "add"; key: string }>
  | Readonly<{ action: "remove"; fingerprint: string; keepLast?: boolean }>
  | Readonly<{ action: "rotate"; fingerprint: string; key: string }>;

export function createCliproxyGeminiPool(manage: CliproxyManagement) {
  const list = async (signal?: AbortSignal): Promise<readonly string[]> => {
    const { keys } = await readPool(manage, signal);
    return [...keys.keys()];
  };
  const write = async (keys: ReadonlyMap<string, string>, etag: string, signal: AbortSignal | undefined): Promise<void> => {
    const body = [...keys].map(([id, value]) => poolEntry(id, value));
    const result = await manage({ method: "PUT", path: CLIPROXY_GEMINI_POOL_PATH, ifMatch: etag, body }, signal);
    requireUpdateSuccess(result.status);
    const receipt = parseJson(result.body);
    if (!isObject(receipt) || receipt.status !== "ok" || result.etag === undefined || result.etag === etag) {
      throw new Error("CLIProxyAPI did not confirm the Gemini key pool update.");
    }
  };
  return {
    list,
    refreshModels: async (signal?: AbortSignal): Promise<void> => {
      const { keys, etag, outdated } = await readPool(manage, signal);
      if (outdated) await write(keys, etag, signal);
    },
    change: async (change: GeminiPoolChange, signal?: AbortSignal): Promise<string> => {
      const target = change.action === "add" ? undefined : change.fingerprint;
      if (target !== undefined && !isGatewayKeyFingerprint(target)) throw new Error("Invalid Gemini key fingerprint.");
      if (change.action !== "remove" && !validUpstreamKey(change.key)) throw new Error("Invalid Gemini API key.");
      const wrong = change.action === "remove" ? undefined : otherProvidersKey("gemini", change.key);
      if (wrong !== undefined) throw new Error(PROVIDER_KEYS_REASON_TEXT[wrong]);
      // A key beside a Google account would take its requests. A list that cannot be read stops the write too.
      if (change.action !== "remove" && (await readGoogleAccounts(manage, signal)).length > 0) throw new Error(GEMINI_ACCOUNT_PRESENT);
      const { keys, etag } = await readPool(manage, signal);
      if (target !== undefined && !keys.has(target)) throw geminiKeyNotFound();
      const fingerprint = change.action === "remove" ? change.fingerprint : machineSecretHash(change.key);
      if (change.action !== "remove" && keys.has(fingerprint)) throw new Error(GEMINI_KEY_PRESENT);
      // The caller saw other keys and was not asked about emptying the pool.
      if (change.action === "remove" && change.keepLast === true && keys.size === 1) throw new Error(GEMINI_POOL_CHANGED);
      if (target !== undefined) keys.delete(target);
      if (change.action !== "remove") keys.set(fingerprint, change.key);
      await write(keys, etag, signal).catch((error: unknown) => {
        if (!(error instanceof Error) || error.message !== CLIPROXY_HELPER_FAILURE) throw error;
        throw new GeminiWriteUnanswered(error.message, { cause: error });
      });
      return fingerprint;
    },
  };
}

async function readPool(manage: CliproxyManagement, signal: AbortSignal | undefined) {
  const result = await manage({ method: "GET", path: CLIPROXY_GEMINI_POOL_PATH }, signal);
  if (result.status !== 200) {
    throw new CliproxyReadError(`CLIProxyAPI refused the Gemini key pool read (HTTP ${result.status}).`, cliproxyHttpReadFailure(result.status));
  }
  if (result.etag === undefined) throw new CliproxyReadError("Gemini key pool response has no ETag.", "missing-etag");
  const groups = parseJson(result.body);
  const keys = readEntries(groups);
  // Validated entries hold only known models without repeats, so a shorter list is an older one.
  const outdated = (groups as readonly Readonly<{ models: readonly unknown[] }>[]).some(group => group.models.length < GEMINI_MODELS.length);
  return { keys, etag: result.etag, outdated };
}

export function validateCliproxyGeminiEntries(groups: unknown): void {
  readEntries(groups);
}

function readEntries(groups: unknown): Map<string, string> {
  if (!Array.isArray(groups)) throw new CliproxyReadError("Invalid Gemini key pool response.", "malformed-response");
  const keys = new Map<string, string>();
  for (const group of groups) {
    const key = readPoolEntry(group);
    const fingerprint = machineSecretHash(key);
    if (keys.has(fingerprint)) throw new CliproxyReadError("Duplicate key in Gemini key pool.", "malformed-response");
    keys.set(fingerprint, key);
  }
  return keys;
}

function poolOptions(fingerprint: string) {
  return {
    name: `cairn-${fingerprint}`,
    priority: 0,
    "proxy-url": "direct",
    "request-retry": 0,
  };
}

function poolEntry(fingerprint: string, key: string) {
  return { ...poolOptions(fingerprint), models: GEMINI_MODELS, keys: [{ "api-key": key }] };
}

function readPoolEntry(group: unknown): string {
  const invalid = "Gemini key pool entry differs from the managed configuration.";
  if (!isObject(group) || !Array.isArray(group.keys) || group.keys.length !== 1) throw new CliproxyReadError(invalid, "malformed-response");
  const [credential] = group.keys as unknown[];
  if (!isObject(credential) || !validUpstreamKey(credential["api-key"])) throw new CliproxyReadError(invalid, "malformed-response");
  const key = credential["api-key"];
  const { models } = group;
  if (!fieldsMatch(group, poolOptions(machineSecretHash(key)), ["keys", "models"])
    || !fieldsMatch(credential, { "api-key": key }, ["auth-index", "auth_index"])
    || !listedModels(models)) {
    throw new CliproxyReadError(invalid, "malformed-response");
  }
  return key;
}

// A pool written before a model was added holds a shorter list, which setup rewrites.
function listedModels(models: unknown): boolean {
  if (!Array.isArray(models) || models.length === 0) return false;
  const unused = new Set<unknown>(GEMINI_GATEWAY_MODELS);
  return models.every((model: unknown) => isObject(model) && Object.keys(model).length === 1 && unused.delete(model.name));
}

function fieldsMatch(actual: Record<string, unknown>, expected: Record<string, unknown>, ignored: readonly string[] = []): boolean {
  return Object.entries(expected).every(([name, value]) => actual[name] === value)
    && Object.keys(actual).every(name => Object.hasOwn(expected, name) || ignored.includes(name));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validUpstreamKey(value: unknown): value is string {
  return providerKey.safeParse(value).success;
}

function parseJson(body: string): unknown {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
}

function requireUpdateSuccess(status: number): void {
  if (status === 200) return;
  if (status === 409 || status === 412) throw new Error(GEMINI_POOL_CHANGED);
  throw new Error(`CLIProxyAPI refused the Gemini key pool update (HTTP ${status}).`);
}
