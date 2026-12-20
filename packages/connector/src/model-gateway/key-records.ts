import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import { isGatewayKeyFingerprint, isGatewayKeyNodeId } from "@cairn/contract/fleet";
import { durableReplaceFile, inspectNativeFile, isPrivateNativeReading, isSafeAncestorNativeReading, nativeHandleIdentity, NativeMoveError, withNativeFileHelper, withWindowsScriptSignal } from "@cairn/host-service";
import type { WindowsPrivacy } from "./windows-privacy.ts";

type RetainedGatewayKey = Readonly<{ nodeId: string; fingerprint: string; key: string; issuedAt?: string }>;
type GatewayKeyTombstone = Readonly<{
  nodeId: string; fingerprint: string; confirmed: readonly ModelBalancerId[]; generation: number; confirmedAt: string;
}>;
export type GatewayKeyRecord = RetainedGatewayKey | GatewayKeyTombstone;
export type GatewayKeyRecordOptions = Readonly<{
  path: string;
  platform?: NodeJS.Platform;
  windowsPrivacy?: WindowsPrivacy;
  replace?: typeof durableReplaceFile;
}>;
const MAX_RECORD_BYTES = 1_048_576;

/** The admin queue owns these read-modify-write operations; errors never include record contents. */
export class GatewayKeyRecords {
  readonly #options: GatewayKeyRecordOptions;
  public constructor(options: GatewayKeyRecordOptions) { this.#options = options; }

  /** Repeated Windows ACL checks share a helper to avoid a PowerShell start for each check. */
  public async read(): Promise<readonly GatewayKeyRecord[]> {
    return await withNativeFileHelper(async () => await this.#read());
  }

  async #read(): Promise<readonly GatewayKeyRecord[]> {
    try {
      await this.#directory();
      const path = this.#options.path;
      let entry;
      try { entry = await lstat(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error();
      const handle = await open(path, constants.O_RDONLY | (this.#windows() ? 0 : constants.O_NOFOLLOW));
      try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_RECORD_BYTES) || !await this.#privateFile(path, before)) throw new Error();
        const text = await handle.readFile("utf8");
        if (!sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, await lstat(path, { bigint: true }))
          || !await this.#privateFile(path, before)) throw new Error();
        const records = parseRecords(JSON.parse(text));
        await this.#removeInterruptedWrites();
        return records;
      } finally { await handle.close(); }
    } catch { throw new Error("gateway key record unreadable"); }
  }

  public async replace(keys: readonly GatewayKeyRecord[], signal?: AbortSignal): Promise<void> {
    const write = () => withNativeFileHelper(() => this.#replace(keys, signal));
    await (signal === undefined ? write() : withWindowsScriptSignal(signal, write));
  }

  async #replace(keys: readonly GatewayKeyRecord[], signal?: AbortSignal): Promise<void> {
    const target = this.#options.path;
    const temporary = join(dirname(target), `.gateway-keys-${randomUUID()}.tmp`);
    let staged = false;
    let stage: "staging" | "move" | "readback" = "staging";
    try {
      parseRecords({ version: 1, keys });
      const text = JSON.stringify({ version: 1, keys });
      if (Buffer.byteLength(text) > MAX_RECORD_BYTES) throw new Error();
      await this.#directory();
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      staged = true;
      try {
        if (!await this.#privateFile(temporary, await handle.stat({ bigint: true }))) throw new Error();
        await handle.writeFile(text);
        await handle.sync();
      } finally { await handle.close(); }
      await this.#directory();
      signal?.throwIfAborted();
      stage = "move";
      await (this.#options.replace ?? durableReplaceFile)(temporary, target);
      stage = "readback";
      if (JSON.stringify(await this.read()) !== JSON.stringify(keys)) throw new Error();
    } catch (error) {
      const outcome = stage === "staging" ? "confirmed-refused"
        : stage === "move" && (error instanceof NativeMoveError || error instanceof ConfigPublicationError)
          ? error.outcome : "unconfirmed";
      const failure = new ConfigPublicationError(outcome, `${outcome}: gateway key record ${stage} at ${target}`, { cause: error });
      if (outcome === "confirmed-refused" && staged) await rm(temporary, { force: true }).catch(() => {
        failure.message += ". Staging cleanup failed at " + temporary;
      });
      throw failure;
    }
  }

  #windows(): boolean { return (this.#options.platform ?? process.platform) === "win32"; }

  async #removeInterruptedWrites(): Promise<void> {
    for (const name of await readdir(dirname(this.#options.path))) {
      if (!/^\.gateway-keys-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u.test(name)) continue;
      const path = join(dirname(this.#options.path), name);
      const entry = await lstat(path, { bigint: true });
      if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n || !await this.#privateFile(path, entry)) throw new Error();
      await rm(path);
    }
  }

  async #privateFile(path: string, entry: BigIntStats): Promise<boolean> {
    if (!this.#windows()) return entry.uid === BigInt(process.getuid?.() ?? -1) && (entry.mode & 0o777n) === 0o600n;
    return this.#options.windowsPrivacy !== undefined && await this.#options.windowsPrivacy.fileIsPrivate(path)
      && isPrivateNativeReading(await inspectNativeFile(path, "file"), path, nativeHandleIdentity(entry));
  }

  async #directory(): Promise<void> {
    const path = this.#options.path;
    if (!isAbsolute(path) || resolve(path) !== path) throw new Error();
    const directory = dirname(path);
    const ancestors: string[] = [];
    for (let current = directory; ; current = dirname(current)) {
      ancestors.unshift(current);
      if (current === dirname(current)) break;
    }
    if (this.#windows() && (this.#options.windowsPrivacy === undefined || !await this.#options.windowsPrivacy.makePrivateDirectory(directory))) throw new Error();
    for (const current of ancestors) {
      let entry;
      try { entry = await lstat(current); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(current, { mode: 0o700 });
        entry = await lstat(current);
      }
      await this.#qualifyDirectory(current, entry, current === directory);
    }
  }

  async #qualifyDirectory(path: string, entry: Stats, privateMode: boolean): Promise<void> {
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error();
    if (this.#windows()) {
      const reading = await inspectNativeFile(path, "directory");
      if (!(privateMode ? isPrivateNativeReading(reading, path) : isSafeAncestorNativeReading(reading, path))) throw new Error();
    } else {
      const owned = entry.uid === process.getuid?.();
      const system = entry.uid === 0;
      if ((!owned && !system) || ((entry.mode & 0o022) !== 0 && !(system && (entry.mode & 0o1000) !== 0))
        || privateMode && (!owned || (entry.mode & 0o777) !== 0o700)) throw new Error();
    }
  }
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function parseRecords(value: unknown): readonly GatewayKeyRecord[] {
  if (typeof value !== "object" || value === null) throw new Error();
  const document = value as Record<string, unknown>;
  if (document["version"] !== 1 || !Array.isArray(document["keys"]) || Object.keys(document).length !== 2) throw new Error();
  const identities = new Set<string>();
  return (document["keys"] as unknown[]).map((value) => {
    if (typeof value !== "object" || value === null) throw new Error();
    const record = value as Record<string, unknown>;
    const { nodeId, fingerprint, key, issuedAt, confirmed, generation, confirmedAt } = record;
    if (typeof nodeId !== "string" || !isGatewayKeyNodeId(nodeId) || !isGatewayKeyFingerprint(fingerprint)) throw new Error();
    const identity = `${nodeId}:${fingerprint}`;
    if (identities.has(identity)) throw new Error();
    identities.add(identity);
    if (key !== undefined) {
      if (Object.keys(record).length !== (issuedAt === undefined ? 3 : 4) || typeof key !== "string" || !/^[\x21-\x7e]{16,1024}$/u.test(key)
        || createHash("sha256").update(key).digest("hex") !== fingerprint) throw new Error();
      if (issuedAt !== undefined && (typeof issuedAt !== "string" || !Number.isFinite(Date.parse(issuedAt)) || new Date(issuedAt).toISOString() !== issuedAt)) throw new Error();
      return { nodeId, fingerprint, key, ...(issuedAt === undefined ? {} : { issuedAt }) };
    }
    if (Object.keys(record).length !== 5 || !Array.isArray(confirmed) || !confirmed.every((balancer: unknown): balancer is ModelBalancerId => MODEL_BALANCER_IDS.some((known) => known === balancer))
      || new Set(confirmed).size !== confirmed.length || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0
      || typeof confirmedAt !== "string" || !Number.isFinite(Date.parse(confirmedAt)) || new Date(confirmedAt).toISOString() !== confirmedAt) throw new Error();
    return { nodeId, fingerprint, confirmed, generation, confirmedAt };
  });
}
