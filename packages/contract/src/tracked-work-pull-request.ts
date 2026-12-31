import { z } from "zod";
import type { ServerMessage, TrackedWorkPullRequestResultMessage } from "./generated/types.ts";
import { githubPullRequestRequestSchema } from "./github-pull-request.ts";
import { MAY_START_DEADLINE_MS } from "./tracked-work-may-start.ts";

/** One pull request's fresh reading from the host. */
export type OpenPullRequests = NonNullable<TrackedWorkPullRequestResultMessage["openPullRequests"]>;
export type PullRequestReadAnswer = TrackedWorkPullRequestResultMessage["answer"] & { openPullRequests?: OpenPullRequests };
export type MayMergeAnswer = Extract<PullRequestReadAnswer, { kind: "reading" }>["mayMerge"];
export type PullRequestConnectFailure = "not-configured" | "refused" | "host-unreachable";

export const PULL_REQUEST_READ_NOTICE = "A reading, not permission to merge.";
export const PULL_REQUEST_READ_CHANGED = "Changed, ask again";
export const PULL_REQUEST_REVIEW_NO_TARGET_BRANCH = "Review target branch not known.";
export const PULL_REQUEST_REPOSITORY_NOT_CONNECTED = "Repository is not connected";
export const PULL_REQUEST_POINTS_BUDGET_TEXT = "GitHub's hourly share for single reads is used up. Try again later.";
export const PULL_REQUEST_GITHUB_LIMIT_TEXT = "GitHub's limit is reached. Try again later.";
export const PULL_REQUEST_READ_DEADLINE_MS = MAY_START_DEADLINE_MS;
const PULL_REQUEST_READ_RETRY_MS = 4_000;
const PULL_REQUEST_NUMBER = /^[1-9][0-9]{0,9}$/u;

export const pullRequestNotRead = (reason: string): Extract<PullRequestReadAnswer, { kind: "not-read" }> => ({ kind: "not-read", reason });

export const PULL_REQUEST_READ_UNREACHABLE = pullRequestNotRead("Cannot reach the host");

/** Shared reason text for CLI and MCP when no connection to the host comes about. */
export function pullRequestConnectReason(failure: PullRequestConnectFailure): string {
  switch (failure) {
    case "not-configured": return "This machine has no working Cairn connection.";
    case "refused": return "The host refused the request.";
    case "host-unreachable": return "Cannot reach the host";
  }
}

/** Translates internal failure codes that callers read directly into plain text. */
export function pullRequestReasonText(reason: string): string {
  if (reason === "points-budget") return PULL_REQUEST_POINTS_BUDGET_TEXT;
  if (reason === "rate-limited" || reason === "rate-limited-sent" || reason === "request-budget") {
    return PULL_REQUEST_GITHUB_LIMIT_TEXT;
  }
  return reason;
}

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

function normalizeFact<Value>(fact: { kind: "not-read"; reason: string } | { kind: "read"; value: Value; readAt: string }) {
  return fact.kind === "not-read" ? pullRequestNotRead(pullRequestReasonText(fact.reason)) : fact;
}

/** Applies plain wording for quota limits and missing review target branch across wire, CLI and MCP answers. */
export function normalizePullRequestAnswer(answer: PullRequestReadAnswer): PullRequestReadAnswer {
  if (answer.kind === "not-read") return { ...answer, reason: pullRequestReasonText(answer.reason) };
  if (answer.kind !== "reading") return answer;
  const review: typeof answer.review = answer.review.kind === "not-read"
    ? pullRequestNotRead(pullRequestReasonText(answer.review.reason))
    : answer.review.value.kind === "none-for-this-commit"
      ? answer.review
      : {
        kind: "read",
        readAt: answer.review.readAt,
        value: {
          kind: "round",
          round: {
            ...answer.review.value.round,
            ...(answer.review.value.round.targetBranch === null && answer.review.value.round.note === undefined
              ? { note: PULL_REQUEST_REVIEW_NO_TARGET_BRANCH } : {}),
          },
        },
      };
  const ticket: typeof answer.ticket = answer.ticket.kind === "not-read"
    ? pullRequestNotRead(pullRequestReasonText(answer.ticket.reason))
    : answer.ticket.value.kind === "no-stored-link"
      ? answer.ticket
      : {
        kind: "read",
        readAt: answer.ticket.readAt,
        value: {
          ...answer.ticket.value,
          state: normalizeFact(answer.ticket.value.state),
        },
      };
  return {
    ...answer,
    required: normalizeFact(answer.required),
    checks: normalizeFact(answer.checks),
    review,
    ticket,
  };
}

/** The JSON shape shared by `cairn tracked-work pr-read --json` and `tracked_work_pull_request_read`. */
export function pullRequestReadPayload(repository: string, number: number | undefined, answer: PullRequestReadAnswer) {
  const normalized = normalizePullRequestAnswer(answer);
  return {
    repository,
    number,
    notice: PULL_REQUEST_READ_NOTICE,
    ...(normalized.kind === "changed" ? { message: PULL_REQUEST_READ_CHANGED } : {}),
    ...normalized,
  };
}

/** Asks once more after a too-soon reply. A failed `ask` is `not-read`; `signal` is the caller's deadline. */
export async function askPullRequestRead(
  ask: () => Promise<ServerMessage>,
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
  report: (error: unknown) => void,
): Promise<PullRequestReadAnswer> {
  if (signal.aborted) return pullRequestNotRead("No answer in time");
  try {
    const reply = await ask();
    if (reply.type !== "error" || reply.code !== "too-soon") return pullRequestAnswerOf(reply);
    await wait(PULL_REQUEST_READ_RETRY_MS, signal);
    if (signal.aborted) return pullRequestNotRead("No answer in time");
    return pullRequestAnswerOf(await ask());
  } catch (error) {
    report(error);
    return signal.aborted ? pullRequestNotRead("No answer in time") : PULL_REQUEST_READ_UNREACHABLE;
  }
}

/** The host's answer. Every other reply, an older host's included, is `not-read`. */
function pullRequestAnswerOf(reply: ServerMessage): PullRequestReadAnswer {
  if (reply.type === "tracked-work.pull-request.result") {
    const { answer, openPullRequests } = reply;
    return normalizePullRequestAnswer(openPullRequests === undefined ? answer : { ...answer, openPullRequests });
  }
  if (reply.type !== "error") return pullRequestNotRead("Unexpected reply from the host");
  if (reply.code === "unknown-message-type" || reply.fieldPath === "type") return pullRequestNotRead("Update Cairn on the host");
  return pullRequestNotRead(reply.code === "too-soon" ? "Host is busy" : `Host answered ${reply.code}`);
}

const mergeCheckReasonSchema = z.looseObject({ kind: z.string().min(1), missing: z.string().min(1),
  owner: z.enum(["pull-request-agent", "orchestrator", "github-ci"]) });
const mergeCheckJudgmentSchema = z.looseObject({
  answer: z.enum(["may-merge", "waits"]), ruleVersion: z.int().positive(), factsAt: z.iso.datetime(),
  reasons: z.array(mergeCheckReasonSchema),
});
export const mergeCheckAnswerSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("repository-not-connected") }),
  z.strictObject({ kind: z.literal("not-read"), reason: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("reading"), repository: githubPullRequestRequestSchema.shape.repository,
    repositoryId: z.int().positive(), pr: githubPullRequestRequestSchema.shape.number,
    state: z.literal("OPEN"), headSha: z.string().regex(/^[a-f0-9]{40}$/u), targetBranch: z.string().min(1),
    stops: z.enum(["on", "off", "not-read"]), enforcementSource: z.enum(["github-rule", "cairn-switch", "off", "not-read"]),
    diagnostic: z.string().min(1).optional(), designDecision: z.enum(["none", "blocking", "not-read"]),
    mayMerge: mergeCheckJudgmentSchema, rawReasons: z.array(mergeCheckReasonSchema),
    keptAnswer: mergeCheckJudgmentSchema.optional(),
  }),
]);
export type MergeCheckAnswer = z.infer<typeof mergeCheckAnswerSchema>;
