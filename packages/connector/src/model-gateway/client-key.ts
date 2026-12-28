import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { win32 } from "node:path";
import { verifyPrivateAccess } from "@cairn/critic-harness";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity, withWindowsScriptSignal } from "@cairn/host-service";

const MAX_CLIENT_KEY_FILE_BYTES = 4096;
const KEY_PATTERN = /^[\x21-\x7e]{1,1024}$/u;
export const GENERATED_GATEWAY_KEY = { prefix: "cairn-gw-", randomBytes: 24 } as const;
export const GENERATED_GATEWAY_KEY_PATTERN = new RegExp(`${GENERATED_GATEWAY_KEY.prefix}[0-9a-f]{${String(GENERATED_GATEWAY_KEY.randomBytes * 2)}}`);
const KEY_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export type ClientKeyRead =
  | Readonly<{ kind: "read"; key: string; identity: string }>
  | Readonly<{ kind: "unusable"; reason: "gateway-key-missing" | "gateway-key-unsafe" }>;

type OpenKey = Readonly<{ descriptor: number; stats: BigIntStats; identity: string }>;
const unsafe = { kind: "unusable", reason: "gateway-key-unsafe" } as const;

export function generatedGatewayKey(): string {
  return `${GENERATED_GATEWAY_KEY.prefix}${randomBytes(GENERATED_GATEWAY_KEY.randomBytes).toString("hex")}`;
}

export function fileIdentity(stats: BigIntStats): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs, stats.uid, stats.mode].join(":");
}

function openClientKey(path: string): OpenKey | Extract<ClientKeyRead, { kind: "unusable" }> {
  let descriptor: number | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile()) return unsafe;
    descriptor = openSync(path, KEY_OPEN_FLAGS);
    const stats = fstatSync(descriptor, { bigint: true });
    const identity = fileIdentity(stats);
    if (!stats.isFile() || identity !== fileIdentity(before)) return unsafe;
    const opened = { descriptor, stats, identity };
    descriptor = undefined;
    return opened;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "unusable", reason: "gateway-key-missing" } : unsafe;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function stillSameKeyFile(path: string, opened: OpenKey): boolean {
  return opened.identity === fileIdentity(fstatSync(opened.descriptor, { bigint: true }))
    && opened.identity === fileIdentity(lstatSync(path, { bigint: true }));
}

function readOpenedKey(path: string, opened: OpenKey, platform: NodeJS.Platform): ClientKeyRead {
  const { descriptor, stats, identity } = opened;
  if (stats.size > MAX_CLIENT_KEY_FILE_BYTES) return unsafe;
  if (platform !== "win32" && ((stats.mode & 0o077n) !== 0n || Number(stats.uid) !== process.getuid?.())) return unsafe;
  const buffer = Buffer.alloc(MAX_CLIENT_KEY_FILE_BYTES + 1);
  let filled = 0;
  for (let bytes = -1; bytes !== 0 && filled < buffer.byteLength;) {
    bytes = readSync(descriptor, buffer, filled, buffer.byteLength - filled, null);
    filled += bytes;
  }
  const key = buffer.subarray(0, filled).toString("utf8").trim();
  return filled <= MAX_CLIENT_KEY_FILE_BYTES && KEY_PATTERN.test(key) && stillSameKeyFile(path, opened)
    ? { kind: "read", key, identity } : unsafe;
}

export function readClientKey(path: string, platform: NodeJS.Platform = process.platform): ClientKeyRead {
  const opened = openClientKey(path);
  if ("kind" in opened) return opened;
  try {
    return readOpenedKey(path, opened, platform);
  } catch {
    return unsafe;
  } finally {
    closeSync(opened.descriptor);
  }
}

/** Names a key file without reading its text; undefined when there is no file to judge. */
export function clientKeyIdentity(path: string): string | undefined {
  const opened = openClientKey(path);
  if ("kind" in opened) return undefined;
  closeSync(opened.descriptor);
  return opened.identity;
}

export async function readPrivateClientKey(
  path: string,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
  inspect: typeof inspectNativeFile = inspectNativeFile,
): Promise<ClientKeyRead> {
  if (signal.aborted) return unsafe;
  if (platform !== "win32" && platform !== "darwin") return readClientKey(path, platform);
  const opened = openClientKey(path);
  if ("kind" in opened) return opened;
  try {
    if (platform === "win32") {
      const reading = await withWindowsScriptSignal(signal, () => inspect(path, "file"));
      if (!isPrivateNativeReading(reading, win32.normalize(path), nativeHandleIdentity(opened.stats))) return unsafe;
    } else {
      verifyPrivateAccess(path);
    }
    if (signal.aborted) return unsafe;
    return readOpenedKey(path, opened, platform);
  } catch {
    return unsafe;
  } finally {
    closeSync(opened.descriptor);
  }
}
