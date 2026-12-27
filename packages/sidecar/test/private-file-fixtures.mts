import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { unlistedHostState } from "@cairn/contract/host-state-list";
import { inspectNativeFile, isPrivateNativeReading } from "@cairn/host-service";

import { privateTempDirectory } from "../../../test-support/private-directory.mts";

export { privateTempDirectory };

/**
 * Points the default Cairn state home at a private temp folder for one test, so composition never reads the runner's HOME.
 * Hooks run in the order they are registered, so register the close of anything writing there before calling this.
 */
export async function useTemporaryStateHome(context: TestContext): Promise<string> {
  const stateHome = await privateTempDirectory(join(tmpdir(), "cairn-state-home-"));
  // Set the one key in place: a plain copy of process.env loses Windows' case-insensitive lookup (SYSTEMROOT vs SystemRoot).
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateHome;
  context.after(async () => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    try { await assertHostStateListed(join(stateHome, "cairn", "fleet-revocation.json")); }
    finally { await rm(stateHome, { recursive: true, force: true }); }
  });
  return stateHome;
}

/** Everything a sidecar leaves in its state folder is on the list that a failed host update puts back, or named there as left alone. */
export async function assertHostStateListed(statePath: string): Promise<void> {
  const names = await readdir(dirname(statePath)).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
  const [fleet, state] = [names.filter((name) => name.startsWith(basename(statePath))), names.filter((name) => !name.startsWith(basename(statePath)))];
  assert.deepEqual([...unlistedHostState(fleet.map((name) => name.slice(basename(statePath).length)), "fleet"), ...unlistedHostState(state, "state")], [],
    "add these to packages/contract/src/host-state-list.ts");
}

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
