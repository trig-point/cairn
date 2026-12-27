import { z } from "zod";

export const GITHUB_ACCESS_PATH = "/settings/github-access";
export const GITHUB_ACCESS_REVISION_HEADER = "x-cairn-settings-revision";

/** The ID of the GitHub section of Settings, which refusals link to. */
export const GITHUB_ACCESS_SECTION_ID = "github-access";

export type GitHubAccessChange = Readonly<
  | { operation: "add" | "replace"; owner: string; token: string }
  | { operation: "remove"; owner: string }
>;

export const githubOwnerSchema = z.string().trim().toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/u);

export const GITHUB_FINE_GRAINED_TOKEN_PREFIX = ["github", "pat", ""].join("_");
export const githubTokenSchema = z.string().trim().refine(value => value.startsWith(GITHUB_FINE_GRAINED_TOKEN_PREFIX)
  && /^[a-zA-Z0-9_]{20,200}$/u.test(value.slice(GITHUB_FINE_GRAINED_TOKEN_PREFIX.length)));

export const githubTokenResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("available"), token: githubTokenSchema }),
  // Only a bare HTTPS origin gets into a printed address; anything else is dropped, so no key or account can ride along.
  z.object({ kind: z.literal("missing"),
    browserOrigin: z.string().refine(value => value.startsWith("https://") && URL.parse(value)?.origin === value).optional().catch(undefined) }),
  z.object({ kind: z.literal("unavailable") }),
]);
export type GitHubTokenResult = z.infer<typeof githubTokenResultSchema>;

export const localGitHubTokenRequestSchema = z.object({ githubOwner: githubOwnerSchema }).strict();
export const githubTokenRequestFrameSchema = z.object({
  type: z.literal("connector.github-token.request"),
  requestId: z.string().uuid(),
  owner: githubOwnerSchema,
});
export const githubTokenReplyFrameSchema = z.object({
  type: z.literal("connector.github-token.reply"),
  requestId: z.string().uuid(),
  result: githubTokenResultSchema,
});
export type GitHubTokenRequestFrame = z.infer<typeof githubTokenRequestFrameSchema>;
export type GitHubTokenReplyFrame = z.infer<typeof githubTokenReplyFrameSchema>;

export const githubAccessRowSchema = z.object({
  owner: githubOwnerSchema,
  expiresAt: z.string().datetime().nullable(),
  status: z.enum(["readable", "denied", "unknown"]),
}).strict();

export type GitHubAccessRow = z.infer<typeof githubAccessRowSchema>;
export const githubAccessResponseSchema = z.object({ rows: z.array(githubAccessRowSchema) }).strict();
