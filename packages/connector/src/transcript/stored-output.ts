/**
 * Reads a tool output that its agent stored apart from the conversation file. The record names the
 * file by path, and a tool's own output can imitate that wrapper, so the path is untrusted: a file is
 * read only when its real path lies where its kind stores outputs. As in the file readers, a process
 * running as the same user that swaps a directory for a symlink between the check and the open is out
 * of scope.
 */
import { constants as fileConstants } from "node:fs";
import { open as openFile, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

/** The wrapper Claude and Muse put where they keep only a preview; it names the whole output's file. */
export const PERSISTED_OUTPUT_PATTERN = /^<persisted-output>\nOutput too large \([^)\n]*\)\. Full output saved to: ([^\n]+)\n/u;
// Longer than any path a filesystem accepts, so a longer one is refused before it reaches the filesystem.
const MAX_STORED_PATH_BYTES = 4096;

export type StoredOutputFileSystem = Readonly<{
  realpath: typeof realpath;
  open: typeof openFile;
}>;

type StoredOutputRead =
  | Readonly<{ kind: "read"; text: string }>
  | Readonly<{ kind: "outside" }>
  | Readonly<{ kind: "unreadable" }>;

/** Resolves a kind's own folders, then says whether a real path lies where it stores outputs. */
type StoredOutputPlace = (resolve: StoredOutputFileSystem["realpath"]) => Promise<(realFilePath: string) => boolean>;

const DEFAULT_FILE_SYSTEM: StoredOutputFileSystem = { realpath, open: openFile };

/**
 * The whole stored output, because a part of it could start or end inside a key.
 * `outside` means the real path is not where the kind stores outputs.
 */
export async function readStoredOutput(
  storedPath: string,
  place: StoredOutputPlace,
  fileSystem: StoredOutputFileSystem = DEFAULT_FILE_SYSTEM,
): Promise<StoredOutputRead> {
  if (!isAbsolute(storedPath) || storedPath.includes("\0") || Buffer.byteLength(storedPath, "utf8") > MAX_STORED_PATH_BYTES) {
    return { kind: "outside" };
  }
  let allowed: (realFilePath: string) => boolean;
  let realFilePath: string;
  try {
    allowed = await place(fileSystem.realpath);
    realFilePath = await fileSystem.realpath(storedPath);
  } catch {
    return { kind: "unreadable" };
  }
  // A real path has no symlinked component left, so its shape alone places the file.
  return allowed(realFilePath) ? await readConfined(realFilePath, fileSystem) : { kind: "outside" };
}

async function readConfined(realFilePath: string, fileSystem: StoredOutputFileSystem): Promise<StoredOutputRead> {
  let fileHandle: Awaited<ReturnType<typeof openFile>>;
  try {
    // O_NOFOLLOW is undefined on Windows, where realpath has already resolved every link.
    fileHandle = await fileSystem.open(realFilePath, fileConstants.O_RDONLY | (fileConstants.O_NOFOLLOW ?? 0));
  } catch {
    return { kind: "unreadable" };
  }
  try {
    const fileStats = await fileHandle.stat();
    if (!fileStats.isFile()) {
      return { kind: "unreadable" };
    }
    return { kind: "read", text: await fileHandle.readFile("utf8") };
  } catch {
    return { kind: "unreadable" };
  } finally {
    await fileHandle.close();
  }
}
