import type { ServerMessage, TrackedWorkPullRequestResultMessage } from "./generated/types.ts";
import { githubPullRequestRequestSchema } from "./github-pull-request.ts";
import { MAY_START_DEADLINE_MS } from "./tracked-work-may-start.ts";

/** One pull request's fresh reading from the host. */
export type PullRequestReadAnswer = TrackedWorkPullRequestResultMessage["answer"];

export const PULL_REQUEST_READ_NOTICE = "A reading, not permission to merge.";
export const PULL_REQUEST_READ_CHANGED = "Changed, ask again";
export const PULL_REQUEST_REVIEW_NO_TARGET_BRANCH = "No target branch (no stored review run)";
export const PULL_REQUEST_READ_DEADLINE_MS = MAY_START_DEADLINE_MS;
const PULL_REQUEST_READ_RETRY_MS = 4_000;
const PULL_REQUEST_NUMBER = /^[1-9][0-9]{0,9}$/u;

export const pullRequestNotRead = (reason: string): Extract<PullRequestReadAnswer, { kind: "not-read" }> => ({ kind: "not-read", reason });

export const PULL_REQUEST_READ_UNREACHABLE = pullRequestNotRead("Cannot reach the host");

/** Parses `<owner/repo#number>` and returns lowercase `owner/repo` with a valid GitHub PR number. */
export function parsePullRequestRef(value: string): Readonly<{ repository: string; number: number }> | undefined {
  const hash = value.indexOf("#");
  if (hash <= 0 || value.indexOf("#", hash + 1) !== -1) return undefined;
  const repositoryText = value.slice(0, hash);
  const numberText = value.slice(hash + 1);
  if (!PULL_REQUEST_NUMBER.test(numberText)) return undefined;
  const parsed = githubPullRequestRequestSchema.safeParse({ repository: repositoryText, number: Number(numberText) });
  return parsed.success ? { repository: parsed.data.repository.toLowerCase(), number: parsed.data.number } : undefined;
}

/** The JSON shape shared by `cairn tracked-work pr-read --json` and `tracked_work_pull_request_read`. */
export function pullRequestReadPayload(repository: string, number: number, answer: PullRequestReadAnswer) {
  return {
    repository,
    number,
    notice: PULL_REQUEST_READ_NOTICE,
    ...(answer.kind === "changed" ? { message: PULL_REQUEST_READ_CHANGED } : {}),
    ...answer,
  };
}

/** Asks once more after a too-soon reply. A failed `ask` is `not-read`; `signal` is the caller's deadline. */
export async function askPullRequestRead(
  ask: () => Promise<ServerMessage>,
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
  report: (error: unknown) => void,
): Promise<PullRequestReadAnswer> {
  try {
    const reply = await ask();
    if (reply.type !== "error" || reply.code !== "too-soon") return pullRequestAnswerOf(reply);
    await wait(PULL_REQUEST_READ_RETRY_MS, signal);
    return pullRequestAnswerOf(await ask());
  } catch (error) {
    report(error);
    return signal.aborted ? pullRequestNotRead("No answer in time") : PULL_REQUEST_READ_UNREACHABLE;
  }
}

/** The host's answer. Every other reply, an older host's included, is `not-read`. */
function pullRequestAnswerOf(reply: ServerMessage): PullRequestReadAnswer {
  if (reply.type === "tracked-work.pull-request.result") return reply.answer;
  if (reply.type !== "error") return pullRequestNotRead("Unexpected reply from the host");
  if (reply.code === "unknown-message-type" || reply.fieldPath === "type") return pullRequestNotRead("Update Cairn on the host");
  return pullRequestNotRead(reply.code === "too-soon" ? "Host is busy" : `Host answered ${reply.code}`);
}
