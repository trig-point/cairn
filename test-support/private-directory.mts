import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, stat } from "node:fs/promises";
import { inspectNativeFile, isPrivateNativeReading, secureWindowsDirectories } from "@cairn/host-service";

export async function privateTempDirectory(prefix: string): Promise<string> {
  if (process.platform !== "win32") return mkdtemp(prefix);
  const path = `${prefix}${randomUUID()}`;
  await secureWindowsDirectories([path]);
  return path;
}

export async function assertPrivateFixture(path: string, kind: "file" | "directory"): Promise<void> {
  if (process.platform === "win32") {
    assert.equal(isPrivateNativeReading(await inspectNativeFile(path, kind), path), true);
    return;
  }
  assert.equal((await stat(path)).mode & 0o777, kind === "file" ? 0o600 : 0o700);
}
