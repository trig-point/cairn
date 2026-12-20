import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Links a directory; Windows takes a junction because it needs no symlink right. */
export async function linkDirectory(target: string, path: string): Promise<void> {
  await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

function probeFileSymlinkSkip(): string | false {
  if (process.platform !== "win32") return false;
  const directory = mkdtempSync(join(tmpdir(), "cairn-symlink-probe-"));
  try {
    writeFileSync(join(directory, "target"), "");
    symlinkSync(join(directory, "target"), join(directory, "link"), "file");
    return false;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      return "This Windows account cannot create file symlinks (EPERM)";
    }
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A skip reason for a test that needs a real file symlink, or false where one can be made. */
export const fileSymlinkSkip: string | false = probeFileSymlinkSkip();
