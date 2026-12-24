import { parse } from "yaml";
import { GEMINI_GATEWAY_MODELS } from "@cairn/contract/fleet";
import { readVolume } from "./cliproxy-install.ts";
import { CLIPROXY_ENDPOINTS_PATH, CLIPROXY_FORCE_PREFIX_PATH, CLIPROXY_HELPER_FAILURE, CLIPROXY_PROVIDERS_PATH, CliproxyInvalidWriteReceipt,
  type CliproxyDocker, type CliproxyManagement } from "./cliproxy-management.ts";

export type CliproxyEndpoint = Readonly<{ name: string; baseUrl: string; models: readonly string[]; enabled: boolean }>;

export type CliproxyEndpointChange =
  | Readonly<{ action: "add"; name: string; baseUrl: string; models: readonly string[]; key: string }>
  | Readonly<{ action: "change"; name: string; baseUrl?: string; models?: readonly string[]; key?: string }>
  | Readonly<{ action: "on" | "off" | "remove"; name: string }>;

/** Every message is fixed text, so a caller can print it: none repeats an input. */
export class CliproxyEndpointRefusal extends Error {}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const MODEL = /^[!-~]{1,200}$/u;
const KEY = /^[!-~]{1,4096}$/u;
const RESERVED = new Set<string>(["gemini", "claude", "codex", "models", ...GEMINI_GATEWAY_MODELS]);

export const ENDPOINT_INVALID = {
  name: "Name: lowercase letters, digits and hyphens.",
  reserved: "That name is reserved.",
  url: "Base URL: http or https, without user, query or fragment.",
  models: "Give each model once, and none named like the endpoint.",
  key: "Invalid endpoint API key.",
  exists: "That endpoint already exists.",
  missing: "No endpoint has that name.",
  keyRequired: "A new base URL needs the key again.",
  changed: "Endpoints changed. Run again.",
  unknown: "Result unknown. Check with: cairn model-gateway endpoint list",
  keyUnknown: "Result unknown. Run endpoint key again.",
  notSaved: "Not saved. Run it again.",
  invalidList: "Invalid CLIProxyAPI endpoint list.",
  readRefused: "CLIProxyAPI refused the endpoint read.",
  writeRefused: "CLIProxyAPI refused the endpoint update.",
  prefixes: "Forced model prefixes not confirmed.",
} as const;

const refuse = (problem: keyof typeof ENDPOINT_INVALID, cause?: unknown): CliproxyEndpointRefusal =>
  new CliproxyEndpointRefusal(ENDPOINT_INVALID[problem], { cause });

/** Checks what can be checked before anyone is asked for a key. */
export function validateCliproxyEndpoint(input: Readonly<{ name: string; baseUrl?: string; models?: readonly string[] }>): void {
  const { name, baseUrl, models } = input;
  if (!NAME.test(name)) throw refuse("name");
  if (RESERVED.has(name)) throw refuse("reserved");
  if (baseUrl !== undefined && !validBaseUrl(baseUrl)) throw refuse("url");
  // The balancer serves a model named like its prefix without the prefix.
  if (models !== undefined && (models.length === 0 || new Set(models).size !== models.length
    || !models.every(model => MODEL.test(model) && model !== name))) throw refuse("models");
}

function validBaseUrl(value: string): boolean {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === ""
    && !/[?#]/u.test(value);
}

type Entry = Record<string, unknown>;
type Snapshot = Readonly<{ entries: readonly Entry[]; etag: string }>;

export function createCliproxyEndpoints(manage: CliproxyManagement) {
  return {
    list: async (signal?: AbortSignal): Promise<readonly CliproxyEndpoint[]> => (await read(manage, signal)).entries.map(summary),
    change: async (change: CliproxyEndpointChange, signal?: AbortSignal): Promise<void> => {
      const before = await read(manage, signal);
      const index = before.entries.findIndex(entry => entry.name === change.name);
      const next = edit(before.entries[index], change);
      const entries = [...before.entries];
      if (change.action === "add") entries.push(next!);
      else if (next === undefined) entries.splice(index, 1);
      else entries[index] = next;
      // A write of the same list keeps the ETag, which reads as an unconfirmed write.
      if (next !== undefined && change.action !== "add" && same(before.entries[index]!, next)) return;
      const etag = next === undefined ? before.etag : await forcePrefixes(manage, before, signal);
      // The list reads the same with either key, so only another run can tell.
      const keyOnly = change.action === "change" && change.key !== undefined && change.baseUrl === undefined && change.models === undefined;
      await write(manage, { entries, etag }, { name: change.name, intended: next, unknown: keyOnly ? "keyUnknown" : "unknown" }, signal);
    },
  };
}

function edit(current: Entry | undefined, change: CliproxyEndpointChange): Entry | undefined {
  if (change.action === "add") {
    validateCliproxyEndpoint(change);
    if (current !== undefined) throw refuse("exists");
    if (!KEY.test(change.key)) throw refuse("key");
    return managed({}, change.name, change.baseUrl, change.models, change.key, false);
  }
  if (current === undefined) throw refuse("missing");
  if (change.action === "remove") return undefined;
  const { baseUrl, models, enabled } = summary(current);
  if (change.action !== "change") {
    if (enabled === (change.action === "on")) return current;
    return { ...current, disabled: change.action === "off" };
  }
  validateCliproxyEndpoint({ name: change.name, ...(change.baseUrl === undefined ? {} : { baseUrl: change.baseUrl }),
    ...(change.models === undefined ? {} : { models: change.models }) });
  const moved = change.baseUrl !== undefined && change.baseUrl !== current["base-url"];
  if (moved && change.key === undefined) throw refuse("keyRequired");
  const key = change.key ?? storedKey(current);
  if (!KEY.test(key)) throw refuse("key");
  return managed(current, change.name, change.baseUrl ?? (current["base-url"] as string | undefined) ?? baseUrl, change.models ?? models, key, !enabled);
}

function managed(current: Entry, name: string, baseUrl: string, models: readonly string[], key: string, disabled: boolean): Entry {
  return {
    ...current, name, prefix: name, "base-url": baseUrl, disabled,
    // One key per endpoint, so a cooldown would only hide the endpoint's own error.
    "disable-cooling": true, "request-retry": 0,
    keys: [{ "api-key": key, "proxy-url": "direct" }],
    models: models.map(model => ({ name: model })),
  };
}

function storedKey(entry: Entry): string {
  const [first] = Array.isArray(entry.keys) ? entry.keys as unknown[] : [];
  return isObject(first) && typeof first["api-key"] === "string" ? first["api-key"] : "";
}

/** Only these four fields leave the machine; headers and keys can hold secrets. */
function summary(entry: Entry): CliproxyEndpoint {
  const url = typeof entry["base-url"] === "string" ? URL.parse(entry["base-url"]) : null;
  const models = Array.isArray(entry.models) ? entry.models as unknown[] : [];
  return {
    name: entry.name as string,
    baseUrl: url === null ? "" : url.username || url.password || url.search || url.hash ? url.origin : entry["base-url"] as string,
    models: models.flatMap(model => isObject(model) && typeof model.name === "string" ? [model.name] : []),
    enabled: entry.disabled !== true,
  };
}

function same(left: Entry, right: Entry): boolean {
  const facts = (entry: Entry) => JSON.stringify([entry.name, entry.prefix, entry["base-url"], entry.disabled === true,
    entry["disable-cooling"], entry["request-retry"], storedKey(entry), summary(entry).models]);
  return facts(left) === facts(right);
}

async function read(manage: CliproxyManagement, signal: AbortSignal | undefined): Promise<Snapshot> {
  const result = await manage({ method: "GET", path: CLIPROXY_PROVIDERS_PATH }, signal);
  const invalid = () => refuse("invalidList");
  if (result.status !== 200) throw refuse("readRefused");
  if (result.etag === undefined) throw invalid();
  const { value: providers, error } = parseJson(result.body);
  if (error !== undefined || !isObject(providers)) throw invalid();
  const list = providers["openai-compatibility"] ?? [];
  if (!Array.isArray(list)) throw invalid();
  const entries = (list as unknown[]).map(value => {
    if (!isObject(value) || typeof value.name !== "string") throw invalid();
    // The balancer adds these on a read.
    const entry = withoutIndexes(value);
    if (Array.isArray(entry.keys)) entry.keys = (entry.keys as unknown[]).map(key => isObject(key) ? withoutIndexes(key) : key);
    return entry;
  });
  return { entries, etag: result.etag };
}

function withoutIndexes(value: Entry): Entry {
  return Object.fromEntries(Object.entries(value).filter(([field]) => field !== "auth-index" && field !== "auth_index"));
}

/** Forced prefixes keep a bare model name away from every endpoint, so they go on first. */
async function forcePrefixes(manage: CliproxyManagement, before: Snapshot, signal: AbortSignal | undefined): Promise<string> {
  if (await prefixesForced(manage, signal)) return before.etag;
  let failure: unknown;
  try {
    const result = await manage({ method: "PUT", path: CLIPROXY_FORCE_PREFIX_PATH, ifMatch: before.etag, body: true }, signal);
    if (result.status === 409 || result.status === 412) throw refuse("changed");
    if (result.status !== 200) throw refuse("prefixes");
    if (confirmed(result, before.etag)) return result.etag!;
  } catch (error) {
    if (!lostReply(error)) throw error;
    failure = error;
  }
  const unconfirmed = (cause: unknown): never => { throw refuse("prefixes", cause); };
  if (!await prefixesForced(manage, signal).catch(unconfirmed)) throw refuse("prefixes", failure);
  const after = await read(manage, signal).catch(unconfirmed);
  // The fresh ETag would otherwise write over another change.
  if (JSON.stringify(after.entries) !== JSON.stringify(before.entries)) throw refuse("changed");
  return after.etag;
}

async function prefixesForced(manage: CliproxyManagement, signal: AbortSignal | undefined): Promise<boolean> {
  const flag = await manage({ method: "GET", path: CLIPROXY_FORCE_PREFIX_PATH }, signal);
  return flag.status === 200 && parseJson(flag.body).value === true;
}

function lostReply(error: unknown): boolean {
  return error instanceof CliproxyInvalidWriteReceipt || (error instanceof Error && error.message === CLIPROXY_HELPER_FAILURE);
}

type Intent = Readonly<{ name: string; intended: Entry | undefined; unknown: "unknown" | "keyUnknown" }>;

async function write(manage: CliproxyManagement, { entries, etag }: Snapshot, { name, intended, unknown }: Intent,
  signal: AbortSignal | undefined): Promise<void> {
  let failure: unknown;
  try {
    const result = await manage({ method: "PUT", path: CLIPROXY_ENDPOINTS_PATH, ifMatch: etag, body: entries }, signal);
    if (result.status === 409 || result.status === 412) throw refuse("changed");
    if (result.status !== 200) throw refuse("writeRefused");
    if (confirmed(result, etag)) return;
  } catch (error) {
    if (!lostReply(error)) throw error;
    failure = error;
  }
  // The write may have landed, so only the list can say.
  const after = await read(manage, signal).catch((cause: unknown) => { throw refuse(unknown, cause); });
  const found = after.entries.find(entry => entry.name === name);
  if (intended === undefined ? found !== undefined : found === undefined || !same(found, intended)) throw refuse("notSaved", failure);
}

function confirmed(result: Readonly<{ status: number; etag?: string; body: string }>, previous: string): boolean {
  const receipt = parseJson(result.body).value;
  return result.status === 200 && result.etag !== undefined && result.etag !== previous && isObject(receipt) && receipt.status === "ok";
}

/** Reads the volume, so it works with a stopped container. An Error means the names could not be read. */
export async function readCliproxyEndpointNames(adapter: CliproxyDocker,
  target: Readonly<{ name: string; volume: string; image: string }>, signal?: AbortSignal): Promise<readonly string[] | Error> {
  const unreadable = () => new Error("CLIProxyAPI endpoint names could not be read.");
  try {
    const { config } = await readVolume(adapter, target, signal);
    if (config === "") return [];
    const root = parse(config, { maxAliasCount: 0 }) as unknown;
    if (!isObject(root) || !isObject(root["api-keys"])) return unreadable();
    const list = root["api-keys"]["openai-compatibility"] ?? [];
    if (!Array.isArray(list)) return unreadable();
    const names = (list as unknown[]).map(entry => isObject(entry) ? entry.name : undefined);
    return names.every((name): name is string => typeof name === "string" && NAME.test(name)) ? names : unreadable();
  } catch (error) {
    // The removal goes on either way and says that any endpoints are deleted.
    return new Error(unreadable().message, { cause: error });
  }
}

function isObject(value: unknown): value is Entry {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJson(body: string): Readonly<{ value?: unknown; error?: unknown }> {
  try { return { value: JSON.parse(body) as unknown }; } catch (error) { return { error }; }
}
