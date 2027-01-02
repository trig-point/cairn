import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseRevocationDocument, type RegistrySnapshot } from "./fleet-revocation-document.ts";

export type RegistrySnapshotRead =
  | Readonly<{ kind: "present"; snapshot: RegistrySnapshot }>
  | Readonly<{ kind: "missing" | "unreadable" | "malformed" }>;

export type OwnerOnlyTextRead =
  | Readonly<{ kind: "present"; text: string }>
  | Readonly<{ kind: "missing" | "unreadable" }>;

/**
 * POSIX hosts require an owner-only file in an owner-only directory. Windows has neither owner ids
 * nor mode bits, so there the read trusts the ACL the account profile directory passes down, and
 * still refuses a link or reparse point anywhere on the path and a file swapped mid-read.
 */
export async function readOwnerOnlyText(
  path: string,
  platform: NodeJS.Platform = process.platform,
  onError?: (error: unknown) => void,
): Promise<OwnerOnlyTextRead> {
  if (!isAbsolute(path) || resolve(path) !== path) {
    return { kind: "unreadable" };
  }
  const ownership: Ownership = platform === "win32" ? () => true : isOwnedMode;
  try {
    const directoryPath = dirname(path);
    await requireQualifiedDirectory(directoryPath, ownership);
    const metadata = await lstat(path, { bigint: true });
    if (!metadata.isFile() || !ownership(metadata, 0o600)) {
      return { kind: "unreadable" };
    }
    const handle = await open(path, platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!sameFile(metadata, await handle.stat({ bigint: true }), ownership)) {
        return { kind: "unreadable" };
      }
      const text = await handle.readFile("utf8");
      await requireQualifiedDirectory(directoryPath, ownership);
      if (!sameFile(metadata, await lstat(path, { bigint: true }), ownership)) {
        return { kind: "unreadable" };
      }
      return { kind: "present", text };
    } finally {
      await handle.close();
    }
  } catch (error: unknown) {
    onError?.(error);
    return { kind: errorCode(error) === "ENOENT" ? "missing" : "unreadable" };
  }
}

export async function readRegistrySnapshot(
  statePath: string,
  platform: NodeJS.Platform = process.platform,
  onError?: (error: unknown) => void,
  onVersion?: (version: number) => void,
): Promise<RegistrySnapshotRead> {
  const read = await readOwnerOnlyText(statePath, platform, onError);
  if (read.kind !== "present") return read;
  try {
    if (onVersion === undefined) return { kind: "present", snapshot: parseRevocationDocument(read.text) };
    let version = 0;
    const snapshot = parseRevocationDocument(read.text, (declared) => { version = declared; return true; });
    onVersion(version);
    return { kind: "present", snapshot };
  } catch {
    return { kind: "malformed" };
  }
}

type Ownership = (metadata: BigIntStats, mode: number) => boolean;
const stat = (path: string): Promise<BigIntStats> => lstat(path, { bigint: true });

async function requireQualifiedDirectory(path: string, ownership: Ownership): Promise<void> {
  const qualification = await qualifyDirectoryPath(path, stat, ownership);
  if (qualification.kind !== "qualified") throw qualification.error;
}

type DirectoryQualification =
  | Readonly<{ kind: "qualified"; directory: BigIntStats }>
  | Readonly<{ kind: "unsafe"; error: Error }>
  | Readonly<{ kind: "unavailable"; error: unknown }>;

export async function qualifyDirectoryPath(
  directoryPath: string,
  readStat = stat,
  ownership: Ownership = () => true,
): Promise<DirectoryQualification> {
  try {
    const directory = await readStat(directoryPath);
    if (!ownership(directory, 0o700)) {
      return { kind: "unsafe", error: new Error("the snapshot directory is not owner-only") };
    }
    let metadata = directory;
    let currentPath = directoryPath;
    while (true) {
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        return { kind: "unsafe", error: new Error("the snapshot directory path is unsafe") };
      }
      const parentPath = dirname(currentPath);
      if (parentPath === currentPath) return { kind: "qualified", directory };
      currentPath = parentPath;
      metadata = await readStat(currentPath);
    }
  } catch (error: unknown) {
    return { kind: "unavailable", error };
  }
}

function isOwnedMode(metadata: BigIntStats, mode: number): boolean {
  return typeof process.getuid === "function"
    && Number(metadata.uid) === process.getuid()
    && (Number(metadata.mode) & 0o777) === mode;
}

function sameFile(before: BigIntStats, after: BigIntStats, ownership: Ownership): boolean {
  return after.isFile()
    && ownership(after, 0o600)
    && before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeNs === after.mtimeNs
    && before.ctimeNs === after.ctimeNs;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}
