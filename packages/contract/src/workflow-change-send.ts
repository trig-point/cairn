import { z } from "zod";

// GitHub's answers while one workflow change is sent, cut to what is compared. A renewal key is never read.
const numbered = z.object({ id: z.number().int().positive() });
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);

export const githubUserRightSchema = z.object({
  access_token: z.string().min(1),
  // Caught so a right with an odd lifetime is still read and can be handed back.
  expires_in: z.number().positive().optional().catch(undefined),
});
export const githubRefusedRightSchema = z.object({ error: z.string().min(1) });
export const githubUserSchema = numbered;
export const githubOperatorSchema = numbered.extend({ login: z.string().min(1) });
export const githubUserInstallationsSchema = z.object({ installations: z.array(numbered) });
export const githubInstallationRepositoriesSchema = z.object({ repositories: z.array(numbered.extend({ full_name: z.string() })) });
export const githubSendRepositorySchema = numbered.extend({ default_branch: z.string().min(1) });
export const githubBranchRulesSchema = z.array(z.unknown());
export const githubBranchSchema = z.object({ protected: z.boolean(), commit: z.object({ sha: oid }) });
export const githubCommitOnBranchSchema = z.object({ data: z.object({ createCommitOnBranch: z.object({ commit: z.object({ oid }) }) }) });
// A refusal names its type; an error without one may be GitHub's own time limit.
export const githubRefusedCommitSchema = z.object({ errors: z.array(z.object({ type: z.string().min(1) })).min(1) });
export const githubMadeCommitSchema = z.object({
  parents: z.array(z.object({ sha: oid })),
  files: z.array(z.object({ filename: z.string(), status: z.string(), sha: z.string().nullable(), previous_filename: z.string().optional() })),
});
