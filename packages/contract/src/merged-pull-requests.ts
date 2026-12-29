import { z } from "zod";

const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const branch = z.string().min(1).max(255);

export const mergedPullRequestSchema = z.object({
  number: z.number().int().positive(),
  head: commit,
  base: branch,
  branch,
  createdAt: z.string().datetime(),
});
export type MergedPullRequest = z.infer<typeof mergedPullRequestSchema>;

/** `unread` says nothing about any pull request: no key, a limit or no answer. */
const mergedPullRequestsResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("read"), pulls: z.array(mergedPullRequestSchema).max(500), truncatedBranches: z.array(branch).max(50) }),
  z.object({ kind: z.literal("unread") }),
]);
export type MergedPullRequestsResult = z.infer<typeof mergedPullRequestsResultSchema>;

export const mergedPullRequestsRequestFrameSchema = z.object({
  type: z.literal("connector.merged-pulls.request"),
  requestId: z.string().uuid(),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
  branches: z.array(branch).min(1).max(50),
});
export const mergedPullRequestsReplyFrameSchema = z.object({
  type: z.literal("connector.merged-pulls.reply"),
  requestId: z.string().uuid(),
  result: mergedPullRequestsResultSchema,
});
export type MergedPullRequestsRequestFrame = z.infer<typeof mergedPullRequestsRequestFrameSchema>;
export type MergedPullRequestsReplyFrame = z.infer<typeof mergedPullRequestsReplyFrameSchema>;
