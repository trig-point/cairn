import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";

/** Where each Windows call that narrows existing folders writes its own record (host-service secureWindowsDirectories). */
export function narrowedFoldersRecords(environment: ConfigEnvironment): string {
  return join(resolveHostInstallPaths(environment, "").cairnState, "narrowed-folders");
}

export async function recordNames(records: string): Promise<ReadonlySet<string>> {
  try { return new Set(await readdir(records)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set(); throw error; }
}

/** Prints each folder the records written since `before` name, so the person sees whose access changed (CAI-3254). */
export async function printNarrowedSince(records: string, before: ReadonlySet<string>, print: (line: string) => void): Promise<void> {
  const folders = new Set<string>();
  for (const name of await recordNames(records)) if (!before.has(name)) {
    const { folders: listed } = JSON.parse(await readFile(join(records, name), "utf8")) as { folders?: unknown };
    if (Array.isArray(listed)) for (const folder of listed) if (typeof folder === "string") folders.add(folder);
  }
  for (const folder of folders) print(`Access to ${folder} is now limited to this user.`);
}
