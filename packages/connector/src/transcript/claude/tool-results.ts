/**
 * A tool_result names its stored output by a path the session file carries, and a tool's own output
 * can imitate that wrapper, so the path is untrusted. A stored output is read only when its real path
 * is `<claude home>/projects/<project>/<sessionId>/tool-results/<file>`. The session directory is not
 * enough, since it also holds `subagents/`. Any project directory qualifies, because a session that
 * moves to another working directory keeps its file where it started but stores later outputs under
 * the new project. As in the file reader, a process running as the same user that swaps a directory
 * for a symlink between the check and the open is out of scope.
 */
import { constants as fileConstants } from "node:fs";
import { open as openFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { utf8PrefixOf } from "../indexed-paging.ts";

const TOOL_RESULTS_DIRECTORY_NAME = "tool-results";
// Longer than any path a filesystem accepts, so a longer one is refused before it reaches the filesystem.
const MAX_STORED_PATH_BYTES = 4096;
// A UTF-8 character is at most 4 bytes, so 3 extra bytes finish the character the clip lands in.
const UTF8_CHARACTER_TAIL_BYTES = 3;

export type ClaudeToolResultsFileSystem = Readonly<{
  realpath: typeof realpath;
  open: typeof openFile;
}>;

type StoredOutputRead =
  | Readonly<{ kind: "read"; text: string; totalBytes: number }>
  | Readonly<{ kind: "outside" }>
  | Readonly<{ kind: "unreadable" }>;

type StoredBytesRead =
  | Readonly<{ kind: "read"; bytes: Buffer; totalBytes: number }>
  | Readonly<{ kind: "outside" }>
  | Readonly<{ kind: "unreadable" }>;

type ClaudeToolResultsOptions = Readonly<{
  claudeHome: string;
  sessionId: string;
  fileSystem?: ClaudeToolResultsFileSystem;
}>;

const DEFAULT_FILE_SYSTEM: ClaudeToolResultsFileSystem = { realpath, open: openFile };

/** One session's stored tool outputs. */
export class ClaudeToolResults {
  private readonly claudeHome: string;
  private readonly sessionId: string;
  private readonly fileSystem: ClaudeToolResultsFileSystem;

  public constructor(options: ClaudeToolResultsOptions) {
    this.claudeHome = options.claudeHome;
    this.sessionId = options.sessionId;
    this.fileSystem = options.fileSystem ?? DEFAULT_FILE_SYSTEM;
  }

  /**
   * Up to maxBytes of the stored output, cut on a character boundary, with the file's whole size.
   * `outside` means the real path is not directly inside one of this session's tool-results directories.
   */
  public async read(storedPath: string, maxBytes: number): Promise<StoredOutputRead> {
    const stored = await this.readBytes(storedPath, 0, maxBytes + UTF8_CHARACTER_TAIL_BYTES);
    return stored.kind === "read"
      ? { kind: "read", text: utf8PrefixOf(stored.bytes, maxBytes), totalBytes: stored.totalBytes }
      : stored;
  }

  /** Up to maxBytes of the stored output from a byte offset, through the same confinement as read. */
  public async readBytes(storedPath: string, offset: number, maxBytes: number): Promise<StoredBytesRead> {
    const confined = await this.confinedRealPath(storedPath);
    return typeof confined === "string" ? await this.readConfined(confined, offset, maxBytes) : confined;
  }

  private async confinedRealPath(storedPath: string): Promise<string | Readonly<{ kind: "outside" | "unreadable" }>> {
    if (!isAbsolute(storedPath) || storedPath.includes("\0") || Buffer.byteLength(storedPath, "utf8") > MAX_STORED_PATH_BYTES) {
      return { kind: "outside" };
    }
    let realProjectsDirectory: string;
    let realFilePath: string;
    try {
      realProjectsDirectory = await this.fileSystem.realpath(join(this.claudeHome, "projects"));
      realFilePath = await this.fileSystem.realpath(storedPath);
    } catch {
      return { kind: "unreadable" };
    }
    // A real path has no symlinked component left, so its shape alone places the file.
    const toolResultsDirectory = dirname(realFilePath);
    const sessionDirectory = dirname(toolResultsDirectory);
    if (
      basename(toolResultsDirectory) !== TOOL_RESULTS_DIRECTORY_NAME
      || basename(sessionDirectory) !== this.sessionId
      || dirname(dirname(sessionDirectory)) !== realProjectsDirectory
    ) {
      return { kind: "outside" };
    }
    return realFilePath;
  }

  private async readConfined(realFilePath: string, offset: number, maxBytes: number): Promise<StoredBytesRead> {
    let fileHandle: Awaited<ReturnType<typeof openFile>>;
    try {
      // O_NOFOLLOW is undefined on Windows, where realpath has already resolved every link.
      fileHandle = await this.fileSystem.open(realFilePath, fileConstants.O_RDONLY | (fileConstants.O_NOFOLLOW ?? 0));
    } catch {
      return { kind: "unreadable" };
    }
    try {
      const fileStats = await fileHandle.stat();
      if (!fileStats.isFile()) {
        return { kind: "unreadable" };
      }
      const totalBytes = fileStats.size;
      const wanted = Math.max(0, Math.min(totalBytes - offset, maxBytes));
      const buffer = Buffer.alloc(wanted);
      let bytesRead = 0;
      while (bytesRead < wanted) {
        const result = await fileHandle.read(buffer, bytesRead, wanted - bytesRead, offset + bytesRead);
        if (result.bytesRead === 0) {
          break;
        }
        bytesRead += result.bytesRead;
      }
      // The file's own size, so an offset past it is refused rather than answered as the end.
      return { kind: "read", bytes: buffer.subarray(0, bytesRead), totalBytes };
    } catch {
      return { kind: "unreadable" };
    } finally {
      await fileHandle.close();
    }
  }
}
