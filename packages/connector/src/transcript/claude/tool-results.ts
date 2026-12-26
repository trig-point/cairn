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

const TOOL_RESULTS_DIRECTORY_NAME = "tool-results";
// Longer than any path a filesystem accepts, so a longer one is refused before it reaches the filesystem.
const MAX_STORED_PATH_BYTES = 4096;

export type ClaudeToolResultsFileSystem = Readonly<{
  realpath: typeof realpath;
  open: typeof openFile;
}>;

type StoredOutputRead =
  | Readonly<{ kind: "read"; text: string }>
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
   * The whole stored output, because a part of it could start or end inside a key.
   * `outside` means the real path is not directly inside one of this session's tool-results directories.
   */
  public async read(storedPath: string): Promise<StoredOutputRead> {
    const confined = await this.confinedRealPath(storedPath);
    return typeof confined === "string" ? await this.readConfined(confined) : confined;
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

  private async readConfined(realFilePath: string): Promise<StoredOutputRead> {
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
      return { kind: "read", text: await fileHandle.readFile("utf8") };
    } catch {
      return { kind: "unreadable" };
    } finally {
      await fileHandle.close();
    }
  }
}
