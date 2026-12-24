import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { darwinProcessProbeArguments, parseDarwinProcessProbe, readWindowsBootIdentity } from "@cairn/host-service";
import { currentCredentialBoot, privateCredentialDirectory, verifyCredentialAncestors, verifyPrivateAccess } from "../seat-credential.ts";
import { sameWindowsPath, windowsDirectory } from "../windows-directory.ts";

type ReviewAdmissionPlatform = Readonly<{
  windows: boolean;
  activationSupported: boolean;
  boot(): string;
  inspect(pid: number, remainingMs?: number): ProcessEvidence;
  file(path: string, inspectAcl?: boolean): string;
  privateDirectory(path: string): string;
  prepareParent(path: string): void;
  sameFile(recorded: string, current: string): boolean;
  samePath(recorded: string, current: string): boolean;
  lock<TResult>(file: string, identity: string, action: () => TResult, remainingMs?: number): TResult;
}>;

/** Another process holds the lock, unlike a lock that cannot be taken at all. */
export class ReviewLaunchLockHeld extends Error { constructor() { super("Review launch lock unavailable"); } }

export type ProcessEvidence = `darwin:${string}` | `linux:${string}` | `win32pid:${number}` | "dead" | "unknown";

export function processSignal(pid: number): "present" | "dead" | "unknown" {
  try { process.kill(pid, 0); return "present"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown"; }
}

function posixProcessIdentity(pid: number, remainingMs = 1_000): ProcessEvidence {
  const timeout = Math.min(1_000, Math.floor(remainingMs));
  if (!Number.isSafeInteger(pid) || pid <= 0 || !(timeout >= 1)) return "unknown";
  const signal = processSignal(pid);
  if (signal !== "present") return signal;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(join("/proc", String(pid), "stat"), "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/u);
      if (stat.startsWith(`${pid} (`) && /^\d+$/u.test(fields[19] ?? "")) {
        return fields[0] === "Z" || fields[0] === "X" ? "dead" : `linux:${fields[19]}`;
      }
    } else if (process.platform === "darwin") {
      const observed = parseDarwinProcessProbe(execFileSync("/usr/bin/ruby", darwinProcessProbeArguments(pid), {
        encoding: "utf8", env: {}, stdio: ["ignore", "pipe", "ignore"], timeout, killSignal: "SIGKILL", windowsHide: true,
      }));
      if (observed?.pid === pid) return observed.dead ? "dead" : observed.birth;
    }
  } catch {
    if (processSignal(pid) === "dead") return "dead";
  }
  return "unknown";
}

function posixFile(path: string, inspectAcl = true): string {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid?.() ?? -1)
    || (info.mode & 0o777n) !== 0o600n) throw new Error("Review ownership unknown");
  if (inspectAcl) verifyPrivateAccess(path);
  return `${info.dev}:${info.ino}`;
}

// The device number changes across reboots; the inode still tells a replaced file from the original.
function samePosixFile(recorded: string, current: string): boolean {
  const inode = (identity: string) => identity.slice(identity.indexOf(":") + 1);
  return recorded.includes(":") && current.includes(":") && inode(recorded) !== "" && inode(recorded) === inode(current);
}

function withPosixLock<TResult>(file: string, identity: string, action: () => TResult, remainingMs?: number): TResult {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(descriptor, { bigint: true });
    if (!samePosixFile(identity, `${info.dev}:${info.ino}`)) throw new Error("Review ownership unknown");
    const command = process.platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock";
    const bounded = remainingMs !== undefined;
    const args = process.platform === "darwin" ? ["-s", "-t", bounded ? "0" : "1", "3"]
      : bounded ? ["-x", "-n", "3"] : ["-x", "-w", "1", "3"];
    // The kernel lock follows the inherited file description until the parent closes it.
    const attempts = bounded ? 1 : 3;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = spawnSync(command, args, {
        env: {}, stdio: ["ignore", "ignore", "ignore", descriptor], timeout: Math.min(2_000, Math.max(1, Math.floor(remainingMs ?? 2_000))), windowsHide: true,
      });
      if (result.status === 0) return action();
      if (result.status !== (process.platform === "darwin" ? 75 : 1)) throw new Error("Review launch lock unavailable");
    }
    throw new ReviewLaunchLockHeld();
  } finally { closeSync(descriptor); }
}

function posixDirectory(path: string): string {
  verifyCredentialAncestors(path);
  privateCredentialDirectory(path);
  return path;
}

function preparePosixParent(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`${path} must be a folder you own`);
  chmodSync(path, 0o700);
}

function windowsFile(path: string): string {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw new Error("Review ownership unknown");
  return `${info.dev}:${info.ino}`;
}

function prepareWindowsParent(path: string): void {
  let ancestor = resolve(path);
  while (!lstatSync(ancestor, { bigint: true, throwIfNoEntry: false })) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("Review ownership unknown");
    ancestor = parent;
  }
  windowsDirectory(ancestor);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  windowsDirectory(path);
}

function windowsProcessIdentity(pid: number): ProcessEvidence {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  const signal = processSignal(pid);
  return signal === "present" ? `win32pid:${pid}` : signal;
}

function withWindowsLock<TResult>(file: string, identity: string, action: () => TResult, remainingMs?: number): TResult {
  if (windowsFile(file) !== identity) throw new Error("Review ownership unknown");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const database = new DatabaseSync(file);
  const bounded = remainingMs !== undefined;
  let begun = false;
  try {
    database.exec(`PRAGMA busy_timeout=${bounded ? 0 : 1_000}`);
    const attempts = bounded ? 1 : 3;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try { database.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if ((((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff) !== 5) throw error;
        continue;
      }
      begun = true;
      try {
        if (windowsFile(file) !== identity) throw new Error("Review ownership unknown");
      } catch (cause) { throw new Error("Review launch lock unavailable", { cause }); }
      return action();
    }
    throw new ReviewLaunchLockHeld();
  } finally {
    try { if (begun) database.exec("ROLLBACK"); }
    finally { database.close(); }
  }
}

const posixPlatform: ReviewAdmissionPlatform = {
  windows: false,
  activationSupported: process.platform === "darwin" || process.platform === "linux",
  boot: currentCredentialBoot,
  inspect: posixProcessIdentity,
  file: posixFile,
  privateDirectory: posixDirectory,
  prepareParent: preparePosixParent,
  sameFile: samePosixFile,
  samePath: (left, right) => left === right,
  lock: withPosixLock,
};

const windowsPlatform: ReviewAdmissionPlatform = {
  windows: true,
  activationSupported: true,
  boot: readWindowsBootIdentity,
  inspect: windowsProcessIdentity,
  file: windowsFile,
  privateDirectory: windowsDirectory,
  prepareParent: prepareWindowsParent,
  sameFile: (left, right) => left === right,
  samePath: sameWindowsPath,
  lock: withWindowsLock,
};

export const reviewAdmissionPlatform = process.platform === "win32" ? windowsPlatform : posixPlatform;
