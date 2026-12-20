export interface CompletionReport {
  readonly sha: string;
  /** `undefined` when the line reads `none`. */
  readonly pullRequestUrl: string | undefined;
}

const senderPrefix = /^\S+ to \S+: /u;
const fromSuffix = / \[from [^\s\]]+\]$/u;
const sendSuffix = / \[send [a-f0-9]{8}\]$/u;
const doneLine = /^DONE ([0-9a-f]{40}) (none|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*)$/u;

/**
 * Reads a delivered report as a completion only when its first line is exactly
 * `DONE <40-hex sha> <PR url or none>`; any other report returns `undefined`.
 * The plane's suffixes end the whole text, so they are stripped from the end and never from the first line of a longer report.
 */
export function readCompletionReport(prompt: string): CompletionReport | undefined {
  const body = prompt.replace(senderPrefix, "").replace(fromSuffix, "").replace(sendSuffix, "");
  const firstLine = body.split("\n", 1)[0] ?? "";
  const match = doneLine.exec(firstLine);
  if (match === null) return undefined;
  const [, sha, pullRequest] = match;
  if (sha === undefined || pullRequest === undefined) return undefined;
  return { sha, pullRequestUrl: pullRequest === "none" ? undefined : pullRequest };
}
