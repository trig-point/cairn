import { z } from "zod";
import { GITHUB_WEB_ORIGIN } from "./config-values.ts";
import { githubOwnerSchema } from "./github-access.ts";

export const GITHUB_APPS_PATH = "/settings/github-apps";
export const GITHUB_APP_STATUS_PATH = "/settings/github-apps/status";
/** The vault's folder under the host's state folder. */
export const GITHUB_APPS_VAULT_DIRECTORY = "github-apps";

const githubAppManifestCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/u);

/** Which of Cairn's apps this is. */
const githubAppKindSchema = z.literal("checks");

export const githubAppChangeSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("begin"), kind: githubAppKindSchema, owner: githubOwnerSchema }).strict(),
  z.object({ operation: z.literal("finish"), state: z.string().min(1).max(100), code: githubAppManifestCodeSchema }).strict(),
  z.object({ operation: z.literal("remove"), appId: z.number().int().positive() }).strict(),
]);
export type GitHubAppChange = z.infer<typeof githubAppChangeSchema>;

/** What a saved app shows. It holds no key and no client id. */
const githubAppSchema = z.object({
  kind: githubAppKindSchema,
  appId: z.number().int().positive(),
  name: z.string().min(1).max(100),
  owner: githubOwnerSchema,
}).strict();
export type GitHubApp = z.infer<typeof githubAppSchema>;

const githubAppVaultRowSchema = githubAppSchema.extend({
  accountId: z.number().int().positive(),
  clientId: z.string().min(1).max(100),
  privateKey: z.string().min(1).max(8000),
}).strict();
export type GitHubAppVaultRow = z.infer<typeof githubAppVaultRowSchema>;
export const GITHUB_APPS_MAX = 50;
export const githubAppVaultSchema = z.array(githubAppVaultRowSchema).max(GITHUB_APPS_MAX);

export const githubAppListSchema = z.object({ apps: z.array(githubAppSchema) }).strict();
export const githubAppBeginSchema = z.object({
  action: z.string().url().startsWith(`${GITHUB_WEB_ORIGIN}/`),
  manifest: z.record(z.string(), z.unknown()),
}).strict();
export const githubAppSavedSchema = z.object({ app: githubAppSchema }).strict();
/** An app's public page on GitHub; no other address is linked. */
export const githubAppPageSchema = z.string().url().startsWith(`${GITHUB_WEB_ORIGIN}/apps/`);
const githubAppStatusSchema = z.object({
  appId: z.number().int().positive(),
  status: z.enum(["not-installed", "all", "selected", "suspended", "unverified"]),
  url: githubAppPageSchema.optional(),
}).strict();
export type GitHubAppStatus = z.infer<typeof githubAppStatusSchema>;
export const githubAppStatusListSchema = z.object({ statuses: z.array(githubAppStatusSchema) }).strict();

// GitHub's answers, cut to the fields that are stored or compared: no client or webhook secret is read.
const githubNumberSchema = z.object({ id: z.number().int().positive() });
export const githubAppDetailSchema = z.object({ html_url: githubAppPageSchema });
export const githubAccountSchema = githubNumberSchema.extend({ type: z.enum(["User", "Organization"]) });
export const githubAppConversionSchema = githubNumberSchema.extend({
  name: z.string().min(1).max(100),
  client_id: z.string().min(1).max(100),
  pem: z.string().min(1).max(8000),
  owner: githubNumberSchema,
});
export const githubInstallationsSchema = z.array(z.object({
  account: z.object({ id: z.number() }).nullable(),
  repository_selection: z.enum(["all", "selected"]),
  suspended_at: z.string().nullable(),
}));
export const githubRepositoryInstallationSchema = githubNumberSchema;
export const githubRepositoryTokenSchema = z.object({ token: z.string().min(1), expires_at: z.string().min(1), repositories: z.array(z.object({ name: z.string() })), permissions: z.record(z.string(), z.string()) });
