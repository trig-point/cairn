import filesystem from "node:fs/promises";
import synchronousFilesystem from "node:fs";
import type { BigIntStats, Mode, Stats } from "node:fs";
import { dirname, posix, win32 } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { privateTempDirectory } from "./private-directory.mts";

const simulatedModes = new Map<string, number>();
const windowsBackingDirectories = new Set<string>();
const strictBackingDirectories = new Set<string>();
const backingSpellings = new Map<string, { spellings: string[]; strict: boolean }[]>();
const backingReferences = new Map<string, number>();
const strictReferences = new Map<string, number>();
type FixtureOptions = Readonly<{ requireDeclaredMode?: boolean }>;
const original = { mkdir: filesystem.mkdir, lstat: filesystem.lstat, writeFile: filesystem.writeFile, chmod: filesystem.chmod, open: filesystem.open };
const originalSync = { mkdir: synchronousFilesystem.mkdirSync, lstat: synchronousFilesystem.lstatSync };
const originalPosix = { dirname: posix.dirname.bind(posix), join: posix.join.bind(posix), isAbsolute: posix.isAbsolute.bind(posix) };
const identity = (metadata: Stats | BigIntStats) => `${String(metadata.dev)}:${String(metadata.ino)}`;
const numericMode = (mode: Mode) => typeof mode === "string" ? Number.parseInt(mode, 8) : mode;

function simulatedMetadata<Metadata extends Stats | BigIntStats>(path: Parameters<typeof original.lstat>[0], metadata: Metadata, nativeIdentity: Stats | BigIntStats): Metadata {
  if (typeof path !== "string" || !isBackingPath(path)) return metadata;
  const mode = simulatedModes.get(identity(nativeIdentity));
  if (mode === undefined) {
    if (isBackingPath(path, strictBackingDirectories) && !metadata.isSymbolicLink()) throw new Error(`Darwin fixture mode was not declared: ${path}`);
    return metadata;
  }
  return Object.assign(Object.create(metadata) as Metadata, {
    mode: typeof metadata.mode === "bigint" ? (metadata.mode & ~0o777n) | BigInt(mode) : (metadata.mode & ~0o777) | mode,
    uid: typeof metadata.uid === "bigint" ? 501n : 501,
  });
}

async function missingPath(path: string): Promise<boolean> {
  try { await original.lstat(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}

async function rememberMode(path: string, mode: number): Promise<void> {
  simulatedModes.set(identity(await original.lstat(path, { bigint: true })), mode);
}

function isBackingPath(path: string, directories = windowsBackingDirectories): boolean {
  for (let current = win32.resolve(path).toLowerCase(); ; current = win32.dirname(current)) {
    if (directories.has(current)) return true;
    if (current === win32.dirname(current)) return false;
  }
}

if (process.platform === "win32") {
  const userIdDescriptor = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "getuid", { configurable: true, value: () => 501 });
  const overrides = [
    mock.method(posix, "dirname", (path: string) => isBackingPath(path) ? win32.dirname(path).replaceAll("\\", "/") : originalPosix.dirname(path)),
    mock.method(posix, "join", (...paths: string[]) => paths[0] !== undefined && isBackingPath(paths[0]) ? originalPosix.join(...paths.map((path) => path.replaceAll("\\", "/"))) : originalPosix.join(...paths)),
    mock.method(posix, "isAbsolute", (path: string) => originalPosix.isAbsolute(path) || (win32.isAbsolute(path) && isBackingPath(path))),
    mock.method(synchronousFilesystem, "mkdirSync", (...argumentsList: Parameters<typeof originalSync.mkdir>) => {
      const [path, options] = argumentsList;
      const missing: string[] = [];
      if (typeof path === "string") for (let directory = path; directory !== dirname(directory); directory = dirname(directory)) {
        try { originalSync.lstat(directory); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        missing.push(directory);
      }
      const result = originalSync.mkdir(...argumentsList);
      const requested = typeof options === "object" && options !== null ? options.mode : options;
      const mode = numericMode(requested ?? 0o777) & ~process.umask();
      for (const directory of missing) simulatedModes.set(identity(originalSync.lstat(directory, { bigint: true })), mode);
      return result;
    }),
    mock.method(filesystem, "lstat", async (...argumentsList: Parameters<typeof original.lstat>) => {
      const [path] = argumentsList;
      const metadata = await original.lstat(...argumentsList);
      if (typeof path !== "string" || !isBackingPath(path)) return metadata;
      const exactIdentity = typeof metadata.ino === "bigint" || (Number.isSafeInteger(metadata.ino) && Number.isSafeInteger(metadata.dev));
      const nativeIdentity = exactIdentity ? metadata : await original.lstat(path, { bigint: true });
      return simulatedMetadata(path, metadata, nativeIdentity);
    }),
    mock.method(filesystem, "open", async (...argumentsList: Parameters<typeof original.open>) => {
      const [path, , mode] = argumentsList;
      const created = typeof path === "string" && await missingPath(path);
      const handle = await original.open(...argumentsList);
      if (created) simulatedModes.set(identity(await handle.stat({ bigint: true })), numericMode(mode ?? 0o666) & ~process.umask());
      return new Proxy(handle, { get(target, property) {
        if (property === "stat") return async (...options: Parameters<typeof handle.stat>) => simulatedMetadata(path, await target.stat(...options), await target.stat({ bigint: true }));
        if (property === "chmod") return async (requested: Mode) => {
          await target.chmod(requested);
          simulatedModes.set(identity(await target.stat({ bigint: true })), numericMode(requested));
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...values: unknown[]) => unknown).bind(target) : value;
      } });
    }),
    mock.method(filesystem, "mkdir", async (...argumentsList: Parameters<typeof original.mkdir>) => {
      const [path, options] = argumentsList;
      const missing: string[] = [];
      if (typeof path === "string") for (let directory = path; directory !== dirname(directory); directory = dirname(directory)) {
        if (!(await missingPath(directory))) break;
        missing.push(directory);
      }
      const result = await original.mkdir(...argumentsList);
      const requested = typeof options === "object" && options !== null ? options.mode : options;
      const mode = numericMode(requested ?? 0o777) & ~process.umask();
      for (const directory of missing) await rememberMode(directory, mode);
      return result;
    }),
    mock.method(filesystem, "writeFile", async (...argumentsList: Parameters<typeof original.writeFile>) => {
      const [path, , options] = argumentsList;
      const created = typeof path === "string" && await missingPath(path);
      await original.writeFile(...argumentsList);
      if (created) {
        const requested = typeof options === "object" && options !== null ? options.mode : undefined;
        await rememberMode(path, numericMode(requested ?? 0o666) & ~process.umask());
      }
    }),
    mock.method(filesystem, "chmod", async (...argumentsList: Parameters<typeof original.chmod>) => {
      await original.chmod(...argumentsList);
      if (typeof argumentsList[0] === "string") await rememberMode(argumentsList[0], numericMode(argumentsList[1]));
    }),
  ];
  syncBuiltinESMExports();
  process.once("exit", () => {
    for (const override of overrides) override.mock.restore();
    if (userIdDescriptor === undefined) Reflect.deleteProperty(process, "getuid");
    else Object.defineProperty(process, "getuid", userIdDescriptor);
    syncBuiltinESMExports();
  });
}

export async function darwinPrivateTempDirectory(prefix: string, options: FixtureOptions = {}): Promise<string> {
  const path = await privateTempDirectory(prefix);
  await registerDarwinFixtureDirectory(path, options);
  return path;
}

export async function registerDarwinFixtureDirectory(path: string, options: FixtureOptions = {}): Promise<void> {
  if (process.platform === "win32") {
    // A short (8.3) or \\?\ temp spelling differs from the real path that tests later use.
    const spellings = [...new Set([path, await filesystem.realpath(path)].map(spelling => win32.resolve(spelling).toLowerCase()))];
    const key = win32.resolve(path).toLowerCase();
    const registrations = backingSpellings.get(key) ?? [];
    registrations.push({ spellings, strict: options.requireDeclaredMode === true });
    backingSpellings.set(key, registrations);
    for (const normalized of spellings) {
      windowsBackingDirectories.add(normalized);
      backingReferences.set(normalized, (backingReferences.get(normalized) ?? 0) + 1);
      if (options.requireDeclaredMode === true) {
        strictBackingDirectories.add(normalized);
        strictReferences.set(normalized, (strictReferences.get(normalized) ?? 0) + 1);
      }
    }
    await rememberMode(path, 0o700);
  }
}

export function unregisterDarwinFixtureDirectory(path: string): void {
  if (process.platform !== "win32") return;
  const key = win32.resolve(path).toLowerCase();
  const registrations = backingSpellings.get(key);
  const registration = registrations?.pop();
  if (registration === undefined) throw new Error(`Darwin fixture directory was not registered: ${path}`);
  for (const spelling of registration.spellings) {
    releaseReference(backingReferences, windowsBackingDirectories, spelling);
    if (registration.strict) releaseReference(strictReferences, strictBackingDirectories, spelling);
  }
  if (registrations?.length === 0) backingSpellings.delete(key);
}

function releaseReference(references: Map<string, number>, directories: Set<string>, spelling: string): void {
  const count = references.get(spelling);
  if (count === undefined) throw new Error(`Darwin fixture reference is missing: ${spelling}`);
  const remaining = count - 1;
  if (remaining > 0) references.set(spelling, remaining);
  else { references.delete(spelling); directories.delete(spelling); }
}

export const darwinSigningFiles = {
  stat: (async path => filesystem.lstat(await filesystem.realpath(path))) as typeof filesystem.stat,
};
