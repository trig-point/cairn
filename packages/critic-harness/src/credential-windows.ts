import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { accountStateFolder } from "@cairn/contract/config";
import { REVIEW_CREDENTIALS_DIRECTORY } from "@cairn/contract/host-state-list";
import { windowsDirectory } from "./windows-directory.ts";

export function windowsCredentialRoot(create = false, verifyPath: (path: string) => void = () => {}): string {
  const root = join(accountStateFolder(userInfo().homedir), REVIEW_CREDENTIALS_DIRECTORY);
  verifyPath(root);
  if (create) {
    let ancestor = root;
    while (!lstatSync(ancestor, { bigint: true, throwIfNoEntry: false })) {
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error("Review ownership unknown");
      ancestor = parent;
    }
    windowsDirectory(ancestor);
    mkdirSync(root, { recursive: true });
  }
  const canonical = windowsDirectory(root);
  verifyPath(canonical);
  return canonical;
}

export function windowsCredentialDirectory(path: string): { path: string; info: BigIntStats } {
  const canonical = windowsDirectory(path);
  const info = lstatSync(canonical, { bigint: true });
  if (!info.isDirectory() || info.nlink < 1n) throw new Error("Windows seat credential directory is inaccessible");
  return { path: canonical, info };
}

export function strictWindowsDescendant(root: string, path: string): boolean {
  const descendant = relative(root.toLowerCase(), path.toLowerCase());
  return descendant !== "" && descendant !== ".." && !descendant.startsWith(".." + sep) && !isAbsolute(descendant);
}

function regularCredential(info: BigIntStats): boolean {
  return info.isFile() && !info.isSymbolicLink() && info.nlink === 1n;
}

export function windowsCredentialFile(path: string, descriptor: number, limit: number, allowEmpty = false,
  before = lstatSync(path, { bigint: true })): BigIntStats {
  const opened = fstatSync(descriptor, { bigint: true });
  if (!regularCredential(before) || !regularCredential(opened) || before.dev !== opened.dev || before.ino !== opened.ino ||
      (!allowEmpty && opened.size === 0n) || opened.size > BigInt(limit)) {
    throw new Error("Windows seat credential file is missing or inaccessible");
  }
  return opened;
}

export function openWindowsCredentialFile(path: string, limit: number): { descriptor: number; info: BigIntStats } {
  const before = lstatSync(path, { bigint: true });
  if (!regularCredential(before)) throw new Error("Windows seat credential file is missing or inaccessible");
  const descriptor = openSync(path, "r");
  try { return { descriptor, info: windowsCredentialFile(path, descriptor, limit, false, before) }; }
  catch (error) { closeSync(descriptor); throw error; }
}
