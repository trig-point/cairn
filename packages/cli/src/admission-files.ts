import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { FleetJoinResultMessage } from "@cairn/contract";
import { parseRevocationDocument, readRegistrySnapshot, type RegistrySnapshotRead } from "@cairn/contract/fleet-revocation";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity, securePrivateDirectory, type NativeFileIdentity, type PrivateDirectoryOptions } from "@cairn/host-service";

/** The host platform, Windows owner/access reader, and private-directory writer, all replaceable in tests. */
export type ProtectedFilePlatform = Readonly<{ platform?: NodeJS.Platform; inspect?: typeof inspectNativeFile; secure?: PrivateDirectoryOptions["secure"] }>;

export type AdmissionRefusalReason = NonNullable<FleetJoinResultMessage["refusal"]>;
type ProtectedFileRefusal = Extract<AdmissionRefusalReason, `Unsafe protected ${string}` | `Protected ${string}`>;
export type AdmissionSnapshotRead = RegistrySnapshotRead & { protectedError?: ProtectedFileError };

export class AdmissionRefusal extends Error {
  readonly refusal: AdmissionRefusalReason | undefined;

  constructor(reason: string, refusal?: AdmissionRefusalReason) {
    super(reason);
    this.refusal = refusal;
  }
}

export class ProtectedFileError extends Error {
  readonly refusal: ProtectedFileRefusal;

  constructor(refusal: ProtectedFileRefusal) {
    super(refusal.toLowerCase());
    this.refusal = refusal;
  }
}

function ancestorsOf(path: string): string[] {
  const ancestors: string[] = [];
  for (let current = path; current !== dirname(current); current = dirname(current)) ancestors.unshift(current);
  return ancestors;
}

export async function qualifyProtectedDirectory(path: string, create = false, host: ProtectedFilePlatform = {}): Promise<void> {
  if (!isAbsolute(path) || resolve(path) !== path) throw new ProtectedFileError("Unsafe protected path");
  const onWindows = windows(host);
  const secureOptions = host.secure === undefined ? { platform: "win32" as const } : { platform: "win32" as const, secure: host.secure };
  for (const current of ancestorsOf(path)) {
    let entry;
    let created = false;
    try { entry = await lstat(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ProtectedFileError("Protected directory unreadable");
      if (!create) continue;
      // On Windows, mkdir in an elevated window defaults the owner to Administrators; securePrivateDirectory sets this user as owner.
      await (onWindows ? securePrivateDirectory(current, secureOptions) : mkdir(current, { mode: 0o700 }));
      entry = await lstat(current);
      created = true;
    }
    const target = created || current === path;
    if (onWindows) await assertWindowsDirectory(current, entry, target, host);
    else assertQualifiedDirectory(entry, target);
  }
}

function assertQualifiedDirectory(entry: Stats, privateMode: boolean): void {
  const owned = entry.uid === process.getuid?.();
  const system = entry.uid === 0;
  const unsafeWrite = (entry.mode & 0o022) !== 0 && !(system && (entry.mode & 0o1000) !== 0);
  if (!entry.isDirectory() || entry.isSymbolicLink() || !owned && !system || unsafeWrite || privateMode && (!owned || (entry.mode & 0o777) !== 0o700)) throw new ProtectedFileError("Unsafe protected directory");
}

// Windows has no owner uid or mode bits; a private directory's final path proves no ancestor redirects it.
async function assertWindowsDirectory(path: string, entry: Stats, privateDirectory: boolean, host: ProtectedFilePlatform): Promise<void> {
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new ProtectedFileError("Unsafe protected directory");
  if (privateDirectory && !(await windowsPrivate(path, "directory", host))) throw new ProtectedFileError("Unsafe protected directory");
}

export async function readProtectedText(path: string, host: ProtectedFilePlatform = {}): Promise<string | undefined> {
  if (!isAbsolute(path) || resolve(path) !== path) throw new ProtectedFileError("Unsafe protected path");
  let current = dirname(path);
  while (current !== dirname(current)) {
    let entry;
    try { entry = await lstat(current); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { current = dirname(current); continue; } throw new ProtectedFileError("Protected ancestor unreadable"); }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new ProtectedFileError("Unsafe protected ancestor");
    current = dirname(current);
  }
  let parent;
  try { parent = await lstat(dirname(path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw new ProtectedFileError("Protected directory unreadable"); }
  if (!(await privateParent(dirname(path), parent, host))) throw new ProtectedFileError("Unsafe protected directory");
  return readPrivateFile(path, host);
}

async function readPrivateFile(path: string, host: ProtectedFilePlatform): Promise<string | undefined> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | (windows(host) ? 0 : constants.O_NOFOLLOW)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw new ProtectedFileError("Protected file unreadable"); }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !(await privateFile(path, before, host))) throw new ProtectedFileError("Unsafe protected file");
    const text = await handle.readFile("utf8");
    if (!sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, await lstat(path, { bigint: true }))) throw new ProtectedFileError("Protected file changed");
    // The pathname is inspected again so the owner and access list still describe the bytes just read.
    if (windows(host) && !(await privateFile(path, before, host))) throw new ProtectedFileError("Protected file changed");
    return text;
  } finally { await handle.close(); }
}

async function privateParent(path: string, entry: Stats, host: ProtectedFilePlatform): Promise<boolean> {
  return windows(host) ? windowsPrivate(path, "directory", host) : (entry.mode & 0o777) === 0o700 && entry.uid === process.getuid?.();
}

async function privateFile(path: string, entry: BigIntStats, host: ProtectedFilePlatform): Promise<boolean> {
  return windows(host) ? windowsPrivate(path, "file", host, nativeHandleIdentity(entry)) : entry.uid === BigInt(process.getuid?.() ?? -1) && (entry.mode & 0o777n) === 0o600n;
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return after.ino === before.ino && after.dev === before.dev && after.size === before.size && after.mtimeNs === before.mtimeNs;
}

function windows(host: ProtectedFilePlatform): boolean { return (host.platform ?? process.platform) === "win32"; }

async function windowsPrivate(path: string, kind: "file" | "directory", host: ProtectedFilePlatform, identity?: NativeFileIdentity): Promise<boolean> {
  return isPrivateNativeReading(await (host.inspect ?? inspectNativeFile)(path, kind, { platform: "win32" }), path, identity);
}

/** On Windows the fleet registry gets the same protected read as config and credentials; elsewhere the contract's owner and mode rules apply. */
export async function readAdmissionSnapshot(statePath: string, host: ProtectedFilePlatform = {}): Promise<AdmissionSnapshotRead> {
  if (!windows(host)) return readRegistrySnapshot(statePath, host.platform);
  let text: string | undefined;
  try { text = await readProtectedText(statePath, host); }
  catch (error) {
    return error instanceof ProtectedFileError
      ? { kind: "unreadable", protectedError: error }
      : { kind: "unreadable" };
  }
  if (text === undefined) return { kind: "missing" };
  try { return { kind: "present", snapshot: parseRevocationDocument(text) }; }
  catch { return { kind: "malformed" }; }
}
