import { win32 } from "node:path";
import type { ServiceResult } from "./service.ts";

declare const windowsTaskNameBrand: unique symbol;
export type WindowsTaskName = string & { readonly [windowsTaskNameBrand]: true };

// Validate before folding: Unicode case folding can turn a foreign name into an owned ASCII task.
export function parseWindowsTaskName(raw: string): WindowsTaskName | Extract<ServiceResult, { outcome: "refused" }> {
  if (!/^[A-Za-z0-9_.-]+$/u.test(raw)) return {
    outcome: "refused", name: raw, reason: "invalid-spec", message: `task name "${raw}" is not a plain task name`,
  };
  return raw.toLowerCase() as WindowsTaskName;
}

export function windowsTaskLauncherPath(name: WindowsTaskName, directory: string, joinPath: (...parts: string[]) => string = (...parts) => win32.join(...parts)): string {
  return joinPath(directory, `${name}.ps1`);
}

/** `<launcher directory>\cairn-task-host-<sha256>.exe`; the digest in the name binds the action to the file. */
export function windowsTaskHostPath(digest: string, directory: string, joinPath: (...parts: string[]) => string = (...parts) => win32.join(...parts)): string {
  if (!/^[0-9a-f]{64}$/u.test(digest)) throw new Error("task host digest must be 64 lowercase hex characters");
  return joinPath(directory, `cairn-task-host-${digest}.exe`);
}
