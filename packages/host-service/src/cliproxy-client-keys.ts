import { randomBytes } from "node:crypto";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX, gatewayKeyName, isGatewayKeyFingerprint, isGatewayKeyNodeId } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { CLIPROXY_CLIENT_KEYS_PATH, CLIPROXY_HELPER_FAILURE, CliproxyInvalidWriteReceipt, cliproxyDeadline, type CliproxyManagement } from "./cliproxy-management.ts";

type OwnedKey = Readonly<{ nodeId: string; fingerprint: string }>;
type NamedKey = OwnedKey & Readonly<{ name: string }>;
type ClientList = Readonly<{ keys: readonly NamedKey[]; foreign: readonly string[] }>;
type Snapshot = Readonly<{ keys: ReadonlyMap<string, string>; etag: string }>;
type Change = Readonly<{ add: ReadonlyMap<string, string>; remove: ReadonlySet<string> }>;

/** The caller serializes changes and supplies ownership from the gateway key records. */
export function createCliproxyClientKeys(manage: CliproxyManagement) {
  // Holds raw keys, so it never leaves this closure; it spares a Docker helper per repeated read.
  let latest: Snapshot | undefined;
  return {
    async list(owned: readonly OwnedKey[], signal: AbortSignal): Promise<ClientList> {
      const names = ownersByFingerprint(owned);
      latest = await read(manage, signal);
      return classify(latest, names);
    },

    /** Raw keys of a generated form, recorded or not, so a take-over can record them before it removes them. */
    async generated(prefix: string, signal: AbortSignal): Promise<readonly string[]> {
      latest = await read(manage, signal);
      return [...latest.keys.values()].filter(key => key.startsWith(prefix) && !isPlaceholder(key));
    },

    async mint(nodeId: string, remember: (entry: NamedKey, key: string) => Promise<void>,
      signal: AbortSignal): Promise<Readonly<{ key: string; fingerprint: string }>> {
      if (!isGatewayKeyNodeId(nodeId)) throw new Error("Invalid CLIProxyAPI client key owner.");
      const key = randomBytes(32).toString("base64url");
      const fingerprint = machineSecretHash(key);
      const before = await read(manage, signal);
      if (before.keys.has(fingerprint)) throw new Error("CLIProxyAPI client key already exists.");
      try { await remember({ nodeId, name: gatewayKeyName(nodeId, fingerprint), fingerprint }, key); }
      catch { throw new Error("CLIProxyAPI client key ownership could not be saved."); }
      latest = undefined;
      await update(manage, { add: new Map([[fingerprint, key]]), remove: new Set() }, before, signal);
      return { key, fingerprint };
    },

    /** Retry a recorded key or replace its owner's previous keys in the same write. */
    async ensure(entry: OwnedKey, key: string, signal: AbortSignal, previous: readonly OwnedKey[] = []): Promise<void> {
      if (!isGatewayKeyNodeId(entry.nodeId) || !/^[!-~]{16,1024}$/u.test(key) || key.startsWith(GATEWAY_KEY_PLACEHOLDER_PREFIX) ||
        machineSecretHash(key) !== entry.fingerprint) throw new Error("Invalid CLIProxyAPI client key ownership.");
      const owners = ownersByFingerprint(previous);
      if ([...owners.values()].some(nodeId => nodeId !== entry.nodeId)) throw new Error("Invalid CLIProxyAPI client key ownership.");
      const remove = new Set([...owners.keys()].filter(fingerprint => fingerprint !== entry.fingerprint));
      latest = undefined;
      await update(manage, { add: new Map([[entry.fingerprint, key]]), remove }, await read(manage, signal), signal);
    },

    /** The last enrolled key can be checked against the placeholder kept in the proxy. */
    async checkPlaceholder(accepts: (key: string) => Promise<boolean>, signal: AbortSignal): Promise<boolean> {
      const { keys } = latest ?? await read(manage, signal);
      const placeholder = [...keys.values()].find(isPlaceholder);
      return placeholder !== undefined && await accepts(placeholder);
    },

    /** Confirms the persisted list only. The caller must check for a live 401. */
    async remove(owned: readonly OwnedKey[], signal: AbortSignal, all: readonly OwnedKey[] = owned): Promise<ClientList> {
      const targets = new Set(ownersByFingerprint(owned).keys());
      if (targets.size === 0) throw new Error("CLIProxyAPI client key ownership is missing.");
      const names = ownersByFingerprint(all);
      // An old list without any target would read as "already removed" without anybody checking.
      const held = latest;
      latest = undefined;
      const before = held !== undefined && [...targets].some(fingerprint => held.keys.has(fingerprint)) ? held : await read(manage, signal);
      latest = await update(manage, { add: new Map(), remove: targets }, before, signal);
      return classify(latest, names);
    },
  };
}

function classify({ keys }: Snapshot, names: ReadonlyMap<string, string>): ClientList {
  const known: NamedKey[] = [];
  const foreign: string[] = [];
  for (const [fingerprint, key] of keys) {
    if (isPlaceholder(key)) continue;
    const nodeId = names.get(fingerprint);
    if (nodeId === undefined) foreign.push(fingerprint);
    else known.push({ nodeId, name: gatewayKeyName(nodeId, fingerprint), fingerprint });
  }
  return { keys: known, foreign };
}

function ownersByFingerprint(owned: readonly OwnedKey[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const { nodeId, fingerprint } of owned) {
    if (!isGatewayKeyNodeId(nodeId) || !isGatewayKeyFingerprint(fingerprint) ||
      (names.has(fingerprint) && names.get(fingerprint) !== nodeId)) throw new Error("Invalid CLIProxyAPI client key ownership.");
    names.set(fingerprint, nodeId);
  }
  return names;
}

function isPlaceholder(key: string): boolean {
  return key.startsWith(GATEWAY_KEY_PLACEHOLDER_PREFIX) && /^[A-Za-z0-9_-]{43}$/u.test(key.slice(GATEWAY_KEY_PLACEHOLDER_PREFIX.length));
}

async function read(manage: CliproxyManagement, signal: AbortSignal): Promise<Snapshot> {
  const result = await manage({ method: "GET", path: CLIPROXY_CLIENT_KEYS_PATH }, cliproxyDeadline(signal)).catch(() => undefined);
  if (result?.status !== 200) throw new Error("CLIProxyAPI client list could not be read.");
  if (result.etag === undefined) throw new Error("CLIProxyAPI client list has no ETag.");
  const values = parseJson(result.body);
  if (!Array.isArray(values)) throw new Error("Invalid CLIProxyAPI client list.");
  const keys = new Map<string, string>();
  let placeholder = false;
  for (const key of values as readonly unknown[]) {
    if (typeof key !== "string" || key.length === 0) throw new Error("Invalid CLIProxyAPI client list.");
    const fingerprint = machineSecretHash(key);
    if (keys.has(fingerprint)) throw new Error("Duplicate key in CLIProxyAPI client list.");
    keys.set(fingerprint, key);
    placeholder ||= isPlaceholder(key);
  }
  if (!placeholder) throw new Error("CLIProxyAPI client list has no placeholder.");
  return { keys, etag: result.etag };
}

function parseJson(body: string): unknown {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
}

function applied(change: Change, keys: Snapshot["keys"]): boolean {
  return [...change.add.keys()].every(fingerprint => keys.has(fingerprint)) &&
    [...change.remove].every(fingerprint => !keys.has(fingerprint));
}

function editList(keys: Snapshot["keys"], change: Change): Map<string, string> {
  const expected = new Map(keys);
  for (const fingerprint of change.remove) {
    if (expected.get(fingerprint)?.startsWith(GATEWAY_KEY_PLACEHOLDER_PREFIX)) throw new Error("CLIProxyAPI placeholder cannot be removed.");
    expected.delete(fingerprint);
  }
  for (const [fingerprint, key] of change.add) expected.set(fingerprint, key);
  return expected;
}

async function update(manage: CliproxyManagement, change: Change, before: Snapshot, signal: AbortSignal): Promise<Snapshot> {
  for (let attempt = 0; ; attempt++) {
    if (applied(change, before.keys)) return before;
    const expected = editList(before.keys, change);
    const write = await writeList(manage, before.etag, [...expected.values()], signal);
    const conflict = write === 409 || write === 412;
    const failure = write === "invalid" ? new Error("CLIProxyAPI client list write receipt is invalid.")
      : conflict ? new Error(`CLIProxyAPI client list changed (HTTP ${write}). Retry the operation.`) : undefined;
    const unreadable = write === "lost" ? new Error("CLIProxyAPI client list write outcome is unknown.") : failure;
    const after = await read(manage, signal).catch((error: unknown) => { throw unreadable ?? error; });
    const preserved = [...before.keys.keys()].every(fingerprint => change.remove.has(fingerprint) || after.keys.has(fingerprint));
    if (!preserved) throw new Error("CLIProxyAPI did not preserve the client list.");
    if (applied(change, after.keys)) return after;
    if (attempt === 0 && (conflict || write === "lost")) { before = after; continue; }
    throw failure ?? new Error("CLIProxyAPI did not confirm the client list update.");
  }
}

async function writeList(manage: CliproxyManagement, ifMatch: string, body: readonly string[], signal: AbortSignal) {
  let result: Awaited<ReturnType<CliproxyManagement>>;
  try {
    result = await manage({ method: "PUT", path: CLIPROXY_CLIENT_KEYS_PATH, ifMatch, body }, cliproxyDeadline(signal));
  } catch (error) {
    if (error instanceof CliproxyInvalidWriteReceipt) return "invalid";
    if (error instanceof Error && error.message === CLIPROXY_HELPER_FAILURE) return "lost";
    throw new Error("CLIProxyAPI client list write failed.", { cause: error });
  }
  if (result.status === 409 || result.status === 412) return result.status;
  if (result.status !== 200) throw new Error("CLIProxyAPI refused the client list write.");
  const receipt = parseJson(result.body);
  return result.etag !== undefined && result.etag !== ifMatch && typeof receipt === "object" && receipt !== null
    && "status" in receipt && receipt.status === "ok" ? "written" : "invalid";
}
