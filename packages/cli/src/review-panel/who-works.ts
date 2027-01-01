/** Asks the host who works on the pull request under review, before a seat is paid for. */
import { nameAgentCommand, type PullRequestAgentResultMessage } from "@cairn/contract";
import type { PullRequestAgentRecord } from "@cairn/contract/review-history-tools";
import { findPullRequestAgentByHead } from "@cairn/host-service/pull-request-agent-client";
import { repositoryOf } from "./repository-of.ts";

/** One limit for the connection, the host and GitHub's pages together. */
export const WHO_WORKS_LIMIT_MILLISECONDS = 10_000;

export type WhoWorksAsk = (asked: Readonly<{ repository: string; headOid: string; baseBranch: string }>, signal: AbortSignal) =>
  Promise<PullRequestAgentResultMessage["result"]>;

type WhoWorks = Readonly<{ kind: "start"; record: PullRequestAgentRecord }> | Readonly<{ kind: "nobody"; message: string }>;

type Target = Readonly<{ git: (...args: string[]) => Promise<string>; baseRemote: string; targetBranch: string; head: string }>;

export async function whoWorks({ git, baseRemote, targetBranch, head }: Target, signal: AbortSignal,
  ask: WhoWorksAsk = (asked, limit) => findPullRequestAgentByHead(process.env, asked, limit)): Promise<WhoWorks> {
  const asked = { commit: head, askedAt: new Date().toISOString() };
  try {
    const repository = await repositoryOf(git, baseRemote);
    const answer = await ask({ repository, headOid: head, baseBranch: targetBranch }, signal);
    if (answer.kind !== "answer") {
      const reason = answer.kind === "error" ? answer.detail : "unexpected reply from the host";
      return { kind: "start", record: { ...asked, repository, state: "not-known", reason, authorship: { kind: "not-known", reason } } };
    }
    if (answer.state === "nobody" && answer.number !== undefined) return { kind: "nobody", message: nobodyWorks(answer.repository, answer.number) };
    return { kind: "start", record: { ...asked, ...recordOf(answer) } };
  } catch (error) {
    const reason = whyNotAsked(error, signal);
    return { kind: "start", record: { ...asked, state: "not-known", reason, authorship: { kind: "not-known", reason } } };
  }
}

function recordOf({ repository, state, number, agents: [agent], reason, authorship }: Extract<PullRequestAgentResultMessage["result"], { kind: "answer" }>): Omit<PullRequestAgentRecord, "commit" | "askedAt"> {
  // Nobody without a number names no pull request to refuse for.
  return { repository, state: state === "nobody" ? "not-known" as const : state,
    authorship: authorship ?? { kind: "not-known", reason: reason || "The host did not report author companies" },
    ...number !== undefined && { number }, ...reason !== undefined && { reason },
    ...agent && { agent: agent.name, machine: agent.node, ...agent.ticket !== undefined && { ticket: agent.ticket } } };
}

function whyNotAsked(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "the host did not answer in time";
  return error instanceof Error && error.message.trim() ? error.message : "the host was not asked";
}

const nobodyWorks = (repository: string, number: number): string => [
  `Nobody works on ${repository}#${number}.`,
  `Name an agent: ${nameAgentCommand(repository, number)}`,
  `Or start a lane, then name it: cairn lane start <name> --machine <node> --kind claude --model <model> --effort <effort> --cwd <checkout> --brief <file>`,
].join("\n");

/** What the start prints when the round goes ahead without a known worker. */
export function unknownWorkerLine({ state, reason, agent }: PullRequestAgentRecord): string | undefined {
  return state === "worker" || state === "orchestrator" ? undefined
    : `Review panel: who works on the pull request is ${state === "not-open" ? "not asked for" : "not known"}: ${reason ?? "no reason given"}${agent === undefined ? "" : ` (lane ${agent})`}`;
}
