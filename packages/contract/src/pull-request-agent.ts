import { z } from "zod";
import type { PullRequestAgentResultMessage } from "./generated/types.ts";
import { REVIEW_COMPANIES } from "./review-panel.ts";

export type PullRequestAgentAnswer = Extract<PullRequestAgentResultMessage["result"], { kind: "answer" }>;

const authorCompanies = z.array(z.enum(REVIEW_COMPANIES)).min(1);
const authorshipReason = z.string().min(1);
export const pullRequestAuthorshipSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("complete"), companies: authorCompanies }),
  z.strictObject({ kind: z.literal("incomplete"), companies: authorCompanies, reason: authorshipReason }),
  z.strictObject({ kind: z.literal("not-known"), reason: authorshipReason }),
]);
export type PullRequestAuthorship = z.infer<typeof pullRequestAuthorshipSchema>;

export const pullRequestAgentToolInputSchema = z.object({
  number: z.int().positive(),
  repository: z.string().optional().describe("owner/name; default: the GitHub repository of the checkout"),
  checkout: z.string().optional().describe("Absolute path of the checkout that names the repository"),
  agent: z.string().optional().describe("Name this agent for the pull request. Without agent or self, only read."),
  self: z.boolean().optional().describe("Name yourself for the pull request"),
  machine: z.string().optional().describe("The agent's machine, when its name is on several"),
});
export type PullRequestAgentToolInput = z.infer<typeof pullRequestAgentToolInputSchema>;

export const nameAgentCommand = (repository: string, number: number): string =>
  `cairn lane pull-request ${number} <agent> --repository ${repository}`;

/** The command that reports the caller as the one that opened the pull request. */
export const namePullRequestCommand = (repository: string, number: number): string =>
  `cairn lane pull-request ${number} --opened --repository ${repository}`;

export function pullRequestAgentLines(number: number, result: PullRequestAgentResultMessage["result"]): string[] {
  if (result.kind === "error") return [result.detail];
  const { repository } = result;
  const pull = `${repository}#${number}`;
  if (result.kind === "named") return [`${pull}: ${result.name} on ${result.node} is named for it`];
  if (result.state === "not-open") return [`${pull}: not open`];
  if (result.state === "not-known") return [`${pull}: not known: ${result.reason ?? "no reason given"}`];
  if (result.state === "nobody") {
    return [`${pull}: nobody works on it`, `Name an agent: ${nameAgentCommand(repository, number)}`];
  }
  const role = result.state === "worker" ? "worker lane" : "orchestrator";
  return result.agents.map(({ name, node, ticket }) =>
    `${pull}: ${role} ${name} on ${node} (${ticket === undefined ? "named" : `through ${ticket}`})`);
}
