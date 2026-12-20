import { isGatewayKeyFingerprint } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { CLIPROXY_GEMINI_POOL_PATH, cliproxyHttpReadFailure, CliproxyReadError, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { readCliproxyGeminiUsage } from "./cliproxy-usage.ts";

const GEMINI_MODELS: readonly Readonly<{ name: string }>[] = [
  { name: "gemini-4-neon" },
  { name: "gemini-4-neon-low" },
  { name: "gemini-4-neon-medium" },
  { name: "gemini-4-neon-high" },
  { name: "gemini-4-neon-xhigh" },
  { name: "gemini-3.1-flash-lite-preview" },
  { name: "gemini-4-hydrogen" },
  { name: "gemini-3.8-flash" },
];

type PoolChange =
  | Readonly<{ action: "add"; key: string }>
  | Readonly<{ action: "remove"; fingerprint: string }>
  | Readonly<{ action: "rotate"; fingerprint: string; key: string }>;

export function createCliproxyGeminiPool(manage: CliproxyManagement) {
  const list = async (signal?: AbortSignal): Promise<readonly string[]> => {
    const { keys } = await readPool(manage, signal);
    return [...keys.keys()];
  };
  return {
    list,
    usage: (signal?: AbortSignal) => readCliproxyGeminiUsage(manage, list, signal),
    change: async (change: PoolChange, signal?: AbortSignal): Promise<string> => {
      const target = change.action === "add" ? undefined : change.fingerprint;
      if (target !== undefined && !isGatewayKeyFingerprint(target)) throw new Error("Invalid Gemini key fingerprint.");
      if (change.action !== "remove" && !validUpstreamKey(change.key)) throw new Error("Invalid Gemini API key.");
      const { keys, etag } = await readPool(manage, signal);
      if (target !== undefined && !keys.has(target)) throw new Error("Gemini key fingerprint was not found.");
      const fingerprint = change.action === "remove" ? change.fingerprint : machineSecretHash(change.key);
      if (change.action !== "remove" && keys.has(fingerprint)) throw new Error("Gemini API key is already in the pool.");
      if (target !== undefined) keys.delete(target);
      if (change.action !== "remove") keys.set(fingerprint, change.key);
      const body = [...keys].map(([id, value]) => poolEntry(id, value));
      const result = await manage({ method: "PUT", path: CLIPROXY_GEMINI_POOL_PATH, ifMatch: etag, body }, signal);
      requireUpdateSuccess(result.status);
      const receipt = parseJson(result.body);
      if (!isObject(receipt) || receipt.status !== "ok" || result.etag === undefined || result.etag === etag) {
        throw new Error("CLIProxyAPI did not confirm the Gemini key pool update.");
      }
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
  return { keys: readEntries(parseJson(result.body)), etag: result.etag };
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
    || !Array.isArray(models) || models.length !== GEMINI_MODELS.length
    || !GEMINI_MODELS.every(model => models.some((value: unknown) => isObject(value) && fieldsMatch(value, model)))) {
    throw new CliproxyReadError(invalid, "malformed-response");
  }
  return key;
}

function fieldsMatch(actual: Record<string, unknown>, expected: Record<string, unknown>, ignored: readonly string[] = []): boolean {
  return Object.entries(expected).every(([name, value]) => actual[name] === value)
    && Object.keys(actual).every(name => Object.hasOwn(expected, name) || ignored.includes(name));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validUpstreamKey(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{16,1024}$/u.test(value);
}

function parseJson(body: string): unknown {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
}

function requireUpdateSuccess(status: number): void {
  if (status === 200) return;
  if (status === 409 || status === 412) throw new Error("Gemini key pool changed. Retry the operation.");
  throw new Error(`CLIProxyAPI refused the Gemini key pool update (HTTP ${status}).`);
}
