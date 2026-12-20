import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, lstat } from "node:fs/promises";
import { inspectNativeFile, isPrivateNativeReading } from "@cairn/host-service";

export { privateTempDirectory } from "../../../test-support/private-directory.mts";

/** Owner-only as the platform defines it: mode 0600 or 0700 on POSIX, the owner-and-administrators access list on Windows. A link never counts. */
export async function assertOwnerOnly(path: string, kind: "file" | "directory" = "file"): Promise<void> {
  if (process.platform !== "win32") {
    const entry = await lstat(path);
    assert.ok(kind === "file" ? entry.isFile() : entry.isDirectory(), `${path} is not a plain ${kind}`);
    assert.equal(entry.mode & 0o777, kind === "file" ? 0o600 : 0o700);
    return;
  }
  const reading = await inspectNativeFile(path, kind);
  assert.ok(isPrivateNativeReading(reading, path), `${path} is not owner-only: ${JSON.stringify(reading)}`);
}

/** Opens a directory to other accounts: mode 0777 on POSIX, a read grant to Everyone on Windows. */
export async function makeNonPrivate(path: string): Promise<void> {
  if (process.platform !== "win32") return chmod(path, 0o777);
  const result = spawnSync("icacls", [path, "/grant", "*S-1-1-0:(OI)(CI)R"], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, `icacls could not open ${path}: ${result.stdout}${result.stderr}`);
}
