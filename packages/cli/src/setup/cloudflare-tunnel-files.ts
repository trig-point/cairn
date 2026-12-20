import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createWindowsConfigWriteOperations, inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity } from "@cairn/host-service";
import { ConfigPublicationError, nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { record } from "./cloudflare-client.ts";

/** `reused` marks a tunnel taken over from an earlier setup, whose liveness setup rechecks until credentials exist. */
export type TunnelIntent = { version: 1; accountId: string; name: string; secret: string; attempted: boolean; tunnelId?: string; reused?: true };
export const tunnelId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const accountId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
export const tunnelSecret = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, "base64").length === 32;
export function validIntent(value: unknown): value is TunnelIntent {
  return record(value) && value.version === 1 && accountId(value.accountId) && typeof value.name === "string" && /^cairn-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.name)
    && tunnelSecret(value.secret) && typeof value.attempted === "boolean" && (value.tunnelId === undefined || value.attempted && tunnelId(value.tunnelId))
    && (value.reused === undefined || value.reused === true && value.tunnelId !== undefined)
    && Object.keys(value).every((key) => ["version", "accountId", "name", "secret", "attempted", "tunnelId", "reused"].includes(key));
}
// A terminated publisher can leave its private temp name linked to the final file.
async function reconcilePublicationAlias(path: string, handle: FileHandle, stats: BigIntStats): Promise<void> {
  if (stats.nlink !== 2n) return;
  const directory = dirname(path);
  const prefix = `${basename(path)}.`;
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix) || !/^[1-9][0-9]*\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(name.slice(prefix.length))) continue;
    const alias = join(directory, name);
    const reading = await lstat(alias, { bigint: true });
    if (!reading.isFile() || reading.dev !== stats.dev || reading.ino !== stats.ino) continue;
    const aliasHandle = await open(alias, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const expected = Buffer.alloc(Number(stats.size));
    const actual = Buffer.alloc(Number(stats.size));
    try {
      const opened = await aliasHandle.stat({ bigint: true });
      if (opened.dev !== stats.dev || opened.ino !== stats.ino || opened.nlink !== 2n) continue;
      const originalRead = await handle.read(expected, 0, expected.length, 0);
      const aliasRead = await aliasHandle.read(actual, 0, actual.length, 0);
      if (originalRead.bytesRead !== expected.length || aliasRead.bytesRead !== actual.length || !actual.equals(expected)) continue;
      const current = await lstat(alias, { bigint: true });
      if (current.dev !== stats.dev || current.ino !== stats.ino) continue;
      await unlink(alias);
      await syncDirectory(directory);
      return;
    } finally { expected.fill(0); actual.fill(0); await aliasHandle.close(); }
  }
}
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
export function tunnelFiles(directory: string, platform: NodeJS.Platform, beforeWrite?: () => Promise<unknown>, writeOperations?: ConfigWriteOperations) {
  const windows = platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  const operations = writeOperations ?? windows ?? nodeConfigWriteOperations;
  async function inspectDirectory(): Promise<boolean> {
    try {
      const stats = await lstat(directory);
      if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("Unsafe tunnel directory.");
      if (platform === "win32") {
        if (!isPrivateNativeReading(await inspectNativeFile(directory, "directory"), directory)) throw new Error("Unsafe tunnel directory.");
      } else if ((stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.() || await realpath(directory) !== resolve(directory)) throw new Error("Unsafe tunnel directory.");
      return true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  async function prepare(): Promise<void> {
    if (await inspectDirectory()) return;
    await beforeWrite?.();
    if (windows) await windows.createPrivateDirectory(directory);
    else await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!await inspectDirectory()) throw new Error("Cannot create tunnel directory.");
  }
  async function read(path: string): Promise<unknown> {
    if (!await inspectDirectory()) return undefined;
    try { if (!(await lstat(path)).isFile()) throw new Error("Unsafe tunnel file."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    let handle;
    try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    const bytes = Buffer.alloc(16_385);
    try {
      let stats = await handle.stat({ bigint: true });
      if (!stats.isFile() || stats.size > 16_384n) throw new Error("Unsafe tunnel file.");
      if (platform === "win32") {
        if (!isPrivateNativeReading(await inspectNativeFile(path, "file"), path, nativeHandleIdentity(stats))) throw new Error("Unsafe tunnel file.");
      } else if ((stats.mode & 0o077n) !== 0n || stats.uid !== BigInt(process.getuid!())) throw new Error("Unsafe tunnel file.");
      if (platform !== "win32" && dirname(path) === resolve(directory)) {
        await reconcilePublicationAlias(path, handle, stats);
        stats = await handle.stat({ bigint: true });
      }
      if (stats.nlink !== 1n) throw new Error("Unsafe tunnel file.");
      let length = 0;
      while (length < bytes.length) {
        const reading = await handle.read(bytes, length, bytes.length - length, length);
        if (reading.bytesRead === 0) break;
        length += reading.bytesRead;
      }
      if (length > 16_384) throw new Error("Unsafe tunnel file.");
      return JSON.parse(bytes.subarray(0, length).toString("utf8")) as unknown;
    } finally { bytes.fill(0); await handle.close(); }
  }
  async function write(path: string, value: unknown, replaceExisting: boolean): Promise<void> {
    await prepare();
    await beforeWrite?.();
    await writeConfigFileAtomically(path, JSON.stringify(value), { replaceExisting }, operations);
    try {
      if (platform !== "win32") await syncDirectory(directory);
      if (!isDeepStrictEqual(await read(path), value)) throw new Error("Tunnel file publication failed.");
    } catch (error) {
      throw new ConfigPublicationError("unconfirmed", "unconfirmed: tunnel file readback at " + path, { cause: error });
    }
  }
  return { read, write, prepare };
}
