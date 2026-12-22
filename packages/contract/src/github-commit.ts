import { z } from "zod";
import { githubLookupRefusalSchema, githubRepositoryNameSchema } from "./github-pull-request.ts";

export const GITHUB_COMMIT_PATH = "/api/github/commit";

export const githubCommitRequestSchema = z.strictObject({
  repository: githubRepositoryNameSchema,
  /** A full or short hash, never a branch or tag name. */
  commit: z.string().regex(/^[0-9a-f]{7,40}$/i),
});

export const githubCommitSchema = z.strictObject({
  /** Empty for a commit with an empty message. */
  firstLine: z.string(),
  author: z.string().min(1).nullable(),
  authoredAt: z.iso.datetime({ offset: true }),
});

export const githubCommitResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("read"),
    commit: githubCommitSchema,
    /** When GitHub answered; an answer may be kept for a while. */
    readAt: z.iso.datetime(),
  }),
  z.strictObject({ outcome: z.literal("refused"), reason: githubLookupRefusalSchema }),
]);

export type GitHubCommitRequest = z.infer<typeof githubCommitRequestSchema>;
export type GitHubCommit = z.infer<typeof githubCommitSchema>;
export type GitHubCommitResponse = z.infer<typeof githubCommitResponseSchema>;

/** A POST, so following a link or loading an image never spends GitHub quota. */
export async function requestGitHubCommit({ repository, commit, accessToken, signal }: GitHubCommitRequest & Readonly<{
  accessToken: string | undefined; signal?: AbortSignal;
}>): Promise<GitHubCommitResponse> {
  const headers = new Headers({ "content-type": "application/json" });
  if (accessToken !== undefined) headers.set("authorization", `Bearer ${accessToken}`);
  const response = await fetch(GITHUB_COMMIT_PATH, {
    method: "POST", headers, body: JSON.stringify({ repository, commit }), cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null,
  });
  if (!response.ok) throw new Error(`GitHub commit lookup failed (${response.status})`);
  return githubCommitResponseSchema.parse(await response.json());
}
