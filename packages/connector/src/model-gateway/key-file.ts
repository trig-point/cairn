import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readClientKey } from "./client-key.ts";
import type { WindowsPrivacy } from "./windows-privacy.ts";

export type ClientKeyWriteOptions = Readonly<{
  platform?: NodeJS.Platform;
  windowsPrivacy?: WindowsPrivacy;
}>;

/**
 * Replaces this machine's key file in one rename: a fresh owner-only temp file in the same
 * directory, flushed, then renamed over the path. On Windows, where the file inherits its
 * directory's ACL, the directory is first given a protected DACL naming this user alone and read
 * back, and the temp file is created owned by this user with that DACL, read back before any key
 * byte is written. True only when the file then reads back, through
 * the checks a spawn uses, as exactly this key; on any failure both the temp and the key file are
 * removed, so a failed store leaves no key behind.
 */
export async function writeClientKey(path: string, key: string, options: ClientKeyWriteOptions = {}): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  const removeBoth = (): false => {
    rmSync(temporary, { force: true });
    rmSync(path, { force: true });
    return false;
  };
  const windowsPrivacy = options.windowsPrivacy;
  if (platform === "win32" && (windowsPrivacy === undefined || !await windowsPrivacy.makePrivateDirectory(directory))) {
    return false;
  }
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (platform === "win32") {
      // An elevated process would otherwise leave the key owned by Administrators.
      if (windowsPrivacy === undefined || !await windowsPrivacy.writePrivateFile(temporary, `${key}\n`)) return removeBoth();
    } else {
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeSync(descriptor, `${key}\n`);
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
    }
    renameSync(temporary, path);
  } catch {
    return removeBoth();
  }
  if (platform === "win32" && options.windowsPrivacy?.fileIsPrivate !== undefined && !await options.windowsPrivacy.fileIsPrivate(path)) {
    return removeBoth();
  }
  const reading = readClientKey(path, platform);
  return reading.kind === "read" && reading.key === key ? true : removeBoth();
}
