/**
 * Where Claude stores a tool output: `<claude home>/projects/<project>/<sessionId>/tool-results/<file>`.
 * The session directory is not enough, since it also holds `subagents/`. Any project directory
 * qualifies, because a session that moves to another working directory keeps its file where it started
 * but stores later outputs under the new project.
 */
import { basename, dirname, join } from "node:path";
import { readStoredOutput, type StoredOutputFileSystem } from "../stored-output.ts";

const TOOL_RESULTS_DIRECTORY_NAME = "tool-results";

type ClaudeToolResultsOptions = Readonly<{
  claudeHome: string;
  sessionId: string;
  fileSystem?: StoredOutputFileSystem;
}>;

/** One session's stored tool outputs. */
export class ClaudeToolResults {
  private readonly options: ClaudeToolResultsOptions;

  public constructor(options: ClaudeToolResultsOptions) {
    this.options = options;
  }

  /** `outside` means the real path is not directly inside one of this session's tool-results directories. */
  public async read(storedPath: string): ReturnType<typeof readStoredOutput> {
    const { claudeHome, sessionId, fileSystem } = this.options;
    return await readStoredOutput(storedPath, async (resolve) => {
      const projectsDirectory = await resolve(join(claudeHome, "projects"));
      return (realFilePath) => {
        const toolResultsDirectory = dirname(realFilePath);
        const sessionDirectory = dirname(toolResultsDirectory);
        return basename(toolResultsDirectory) === TOOL_RESULTS_DIRECTORY_NAME
          && basename(sessionDirectory) === sessionId
          && dirname(dirname(sessionDirectory)) === projectsDirectory;
      };
    }, fileSystem);
  }
}
