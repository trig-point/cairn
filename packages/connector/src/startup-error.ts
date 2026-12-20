import { ConfigResolutionError } from "@cairn/contract/config";

const REQUIRED_CORPUS_PATHS: ReadonlySet<string> = new Set(["corpus.authoringRoot", "corpus.databasePath"]);

// The release swap can leave a config from before these paths were required; only the install fills them in.
const REINSTALL_HINT = "Rerun your install command from the built checkout (day-two section 8.3).";

/** Adds the recovery step when startup failed because a required corpus path is absent from the config. */
export function describeStartupError(error: unknown): string {
  if (!(error instanceof Error)) return JSON.stringify(error);
  const missingCorpusPath = error instanceof ConfigResolutionError
    && error.issues.some((issue) => issue.missing && REQUIRED_CORPUS_PATHS.has(issue.path));
  return `${error.name}: ${error.message}${missingCorpusPath ? ` ${REINSTALL_HINT}` : ""}`;
}
