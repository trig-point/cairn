import { constants } from "node:fs";
import { access, lstat, readFile, readlink, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { DEFAULT_GEMINI_HOME_RELATIVE_PATH } from "@cairn/contract/config";
import { resolveServiceAgentCli } from "./agent-cli-lookup.ts";
import { inspectPosixFile, type NativeFileReading } from "./native-file.ts";
import type { ServiceApplyOptions, ServiceDefinition, ServiceSpec, VerifiedAntigravityPaths } from "./service.ts";

export const AGY_PATH_KEY = "CAIRN_AGY_PATH";
/** The settings folder agy uses for Cairn's gateway `acp` calls, beside the person's own; uninstall removes it. */
export const AGY_ACP_FOLDER_NAME = "cairn-acp";
export function agyAcpFolder(home: string): string {
  return join(home, DEFAULT_GEMINI_HOME_RELATIVE_PATH, AGY_ACP_FOLDER_NAME);
}
export const AGY_LAUNCHER_PATH_KEY = "CAIRN_AGY_LAUNCHER_PATH";

type FileReading = Extract<NativeFileReading, { kind: "read" }>;
export type PreparedAntigravityPaths = Readonly<{
  paths: VerifiedAntigravityPaths;
  path: string;
  binary: FileReading;
  launcher?: FileReading;
}>;

export function antigravityPathProblem(spec: ServiceSpec): string | undefined {
  const paths = spec.antigravityPaths;
  if (paths === undefined) return undefined;
  if (!validAntigravityPaths(paths)) return "Antigravity requires absolute agy paths without control characters or colons";
  if (spec.run.kind !== "always") return "Antigravity paths require a continuous service";
  return undefined;
}

export function validAntigravityPaths(value: unknown): value is VerifiedAntigravityPaths {
  if (typeof value !== "object" || value === null || !("binary" in value)) return false;
  if (!validExecutablePath(value.binary) || posix.basename(value.binary) !== "agy") return false;
  return !("launcher" in value) || value.launcher === undefined || validExecutablePath(value.launcher);
}

function validExecutablePath(path: unknown): path is string {
  return typeof path === "string" && posix.isAbsolute(path) && !path.includes(":")
    && [...path].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);
}

export function withAntigravityEnvironment(environment: Record<string, string> & { PATH: string }, paths?: VerifiedAntigravityPaths) {
  if (paths === undefined) return environment;
  const directories = [posix.dirname(paths.binary), ...(paths.launcher === undefined ? [] : [posix.dirname(paths.launcher)])];
  return {
    ...environment,
    PATH: [...new Set([...environment.PATH.split(":"), ...directories])].join(":"),
    [AGY_PATH_KEY]: paths.binary,
    ...(paths.launcher === undefined ? {} : { [AGY_LAUNCHER_PATH_KEY]: paths.launcher }),
  };
}

export function definitionHasAntigravity(text: string): boolean {
  return [AGY_PATH_KEY, AGY_LAUNCHER_PATH_KEY].some(key => text.includes(`<key>${key}</key>`)
    || text.split("\n").some(line => line.startsWith(`Environment="${key}=`)));
}

export async function readAntigravityPaths(paths: VerifiedAntigravityPaths, path: string): Promise<PreparedAntigravityPaths> {
  // The role names come from the service contract because a registered path can have any basename.
  const binary = await readPath("agy", paths.binary, path);
  if (paths.launcher === undefined) return { paths: { binary: paths.binary }, path, binary };
  const launcher = await readPath("agy-launcher", paths.launcher, path);
  if (sameIdentity(binary, launcher)) throw new Error("Antigravity agy and agy-launcher resolve to the same executable");
  return { paths: { binary: paths.binary, launcher: paths.launcher }, path, binary, launcher };
}

/** The real path behind `path`; throws unless only `user` or root can change every folder, link and file on the way. */
export async function trustedPath(path: string, user: number, what = "Antigravity path"): Promise<string> {
  let current = "/";
  let remaining = path.split("/").filter(Boolean);
  let links = 0;
  while (remaining.length > 0) {
    const [component, ...rest] = remaining;
    const entry = posix.join(current, component!);
    const info = await lstat(entry);
    if ((info.uid !== user && info.uid !== 0)
      || (!info.isSymbolicLink() && (info.mode & 0o022) !== 0
        && !(info.isDirectory() && info.uid === 0 && (info.mode & 0o1000) !== 0))) {
      throw new Error(`${what} has an untrusted entry at ${entry}`);
    }
    if (info.isSymbolicLink()) {
      if (++links > 40) throw new Error(`${what} has too many symbolic links`);
      const target = await readlink(entry);
      if (posix.isAbsolute(target)) current = "/";
      remaining = [...target.split("/").filter(Boolean), ...rest];
    } else {
      current = entry;
      remaining = rest;
    }
  }
  return current;
}

async function readPath(command: string, path: string, searchPath: string): Promise<FileReading> {
  const resolved = resolveServiceAgentCli(command, { PATH: searchPath });
  const user = process.getuid?.();
  if (user === undefined) throw new Error("Antigravity paths require a POSIX user");
  const canonical = await trustedPath(path, user);
  if (!resolved.found || await trustedPath(resolved.executable, user) !== canonical) {
    throw new Error(`Service PATH does not resolve to the registered ${command}`);
  }
  const reading = await inspectPosixFile(canonical, "file");
  await access(path, constants.X_OK);
  if (reading.kind !== "read" || reading.realPath !== canonical || await realpath(path) !== canonical
      || await realpath(resolved.executable) !== canonical
      || reading.othersReadOnly !== true || (reading.owner !== reading.user && reading.owner !== "0")) {
    throw new Error(`Could not verify the registered ${command}`);
  }
  return reading;
}

function sameFile(reading: FileReading, current: NativeFileReading): boolean {
  return current.kind === "read" && reading.realPath === current.realPath && reading.owner === current.owner
    && sameIdentity(reading, current);
}

function sameIdentity(first: FileReading, second: FileReading): boolean {
  return first.identity.volume === second.identity.volume && first.identity.fileId === second.identity.fileId;
}

export async function verifyAntigravityPaths(pair: PreparedAntigravityPaths): Promise<void> {
  const current = await readAntigravityPaths(pair.paths, pair.path);
  if (!sameFile(pair.binary, current.binary)
    || (pair.launcher !== undefined && (current.launcher === undefined || !sameFile(pair.launcher, current.launcher)))) {
    throw new Error("Antigravity paths changed after approval");
  }
}

export function antigravityRenderEvidence(pair: PreparedAntigravityPaths | undefined): Pick<ServiceApplyOptions, "revalidate"> {
  if (pair === undefined) return {};
  return { revalidate: async () => { await verifyAntigravityPaths(pair); return undefined; } };
}

export async function revalidateServiceApply(apply: ServiceApplyOptions | undefined, pair: PreparedAntigravityPaths | undefined,
    checkOwnership: () => Promise<void>): Promise<string | undefined> {
  try {
    const blocked = await apply?.revalidate?.();
    if (blocked !== undefined) return blocked;
    await checkOwnership();
    if (pair !== undefined) await verifyAntigravityPaths(pair);
    return undefined;
  } catch (error) {
    return `Could not revalidate service apply: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function matchAcceptedDefinitions(actual: readonly ServiceDefinition[], expected: readonly ServiceDefinition[], recovery = false): void {
  if ((!recovery && actual.length !== expected.length) || !actual.every(definition =>
    expected.some(accepted => accepted.path === definition.path && accepted.text === definition.text))) {
    throw new Error("Service definition does not match the accepted prior definition");
  }
}

export async function verifyOwnedDefinitions(actual: readonly ServiceDefinition[], expected: readonly ServiceDefinition[], recovery = false, owner?: number): Promise<void> {
  matchAcceptedDefinitions(actual, expected, recovery);
  for (const { path, text } of actual) {
    const reading = await inspectPosixFile(path, "file");
    if (reading.kind !== "read" || reading.realPath !== path || reading.owner !== (owner === undefined ? reading.user : String(owner)) || reading.othersReadOnly !== true
      || await readFile(path, "utf8") !== text || !sameFile(reading, await inspectPosixFile(path, "file"))) {
      throw new Error(`Service definition ownership changed at ${path}`);
    }
  }
}

export async function serviceFileExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
