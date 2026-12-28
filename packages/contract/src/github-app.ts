import { z } from "zod";
import { GITHUB_WEB_ORIGIN } from "./config-values.ts";
import { githubOwnerSchema } from "./github-access.ts";

export const GITHUB_APPS_PATH = "/settings/github-apps";
export const GITHUB_APP_STATUS_PATH = "/settings/github-apps/status";
/** The vault's folder under the host's state folder. */
export const GITHUB_APPS_VAULT_DIRECTORY = "github-apps";
/** Apart from the first vault, so an older Cairn after an undone update still reads that one. */
export const GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY = "github-workflow-push";
/** Where GitHub sends the operator back after they authorize the workflow-push app. */
export const GITHUB_WORKFLOW_PUSH_CALLBACK_PATH = "/settings/github-apps/workflow-push/callback";

const githubAppManifestCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/u);

/** Which of Cairn's apps this is. */
const githubAppKindSchema = z.enum(["checks", "workflow-push"]);

export const githubAppChangeSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("begin"), kind: githubAppKindSchema, owner: githubOwnerSchema }).strict(),
  z.object({ operation: z.literal("finish"), state: z.string().min(1).max(100), code: githubAppManifestCodeSchema }).strict(),
  z.object({ operation: z.literal("remove"), appId: z.number().int().positive() }).strict(),
]);
export type GitHubAppChange = z.infer<typeof githubAppChangeSchema>;

/** An app's public page on GitHub; no other address is linked. */
export const githubAppPageSchema = z.string().url().startsWith(`${GITHUB_WEB_ORIGIN}/apps/`);

/** What a saved app shows. It holds no key, client id or client secret. */
const githubAppSchema = z.object({
  kind: githubAppKindSchema,
  appId: z.number().int().positive(),
  name: z.string().min(1).max(100),
  owner: githubOwnerSchema,
}).strict();
export type GitHubApp = z.infer<typeof githubAppSchema>;

const githubAppSavedRowSchema = githubAppSchema.extend({
  accountId: z.number().int().positive(),
  clientId: z.string().min(1).max(100),
});
const githubAppVaultRowSchema = githubAppSavedRowSchema.extend({ kind: z.literal("checks"), privateKey: z.string().min(1).max(8000) }).strict();
export type GitHubAppVaultRow = z.infer<typeof githubAppVaultRowSchema>;
const githubWorkflowAppVaultRowSchema = githubAppSavedRowSchema.extend({ kind: z.literal("workflow-push"), clientSecret: z.string().min(1).max(200), pageUrl: githubAppPageSchema }).strict();
export type GitHubWorkflowAppVaultRow = z.infer<typeof githubWorkflowAppVaultRowSchema>;
export const GITHUB_APPS_MAX = 50;
export const githubAppVaultSchema = z.array(githubAppVaultRowSchema).max(GITHUB_APPS_MAX);
export const githubWorkflowAppVaultSchema = z.array(githubWorkflowAppVaultRowSchema).max(GITHUB_APPS_MAX);

/** `unreadable` names the kinds whose vault could not be read, so their absence from `apps` says nothing. */
export const githubAppListSchema = z.object({ apps: z.array(githubAppSchema), unreadable: z.array(githubAppKindSchema).optional() }).strict();
export const githubAppBeginSchema = z.object({
  action: z.string().url().startsWith(`${GITHUB_WEB_ORIGIN}/`),
  manifest: z.record(z.string(), z.unknown()),
}).strict();
export const githubAppSavedSchema = z.object({ app: githubAppSchema }).strict();
const githubAppStatusSchema = z.object({
  appId: z.number().int().positive(),
  status: z.enum(["not-installed", "all", "selected", "suspended", "unverified"]),
  url: githubAppPageSchema.optional(),
}).strict();
export type GitHubAppStatus = z.infer<typeof githubAppStatusSchema>;
export const githubAppStatusListSchema = z.object({ statuses: z.array(githubAppStatusSchema) }).strict();

// GitHub's answers, cut to the fields that are stored or compared: no webhook secret is read, and each kind reads only its own secret.
const githubNumberSchema = z.object({ id: z.number().int().positive() });
export const githubAppDetailSchema = z.object({ html_url: githubAppPageSchema });
export const githubAccountSchema = githubNumberSchema.extend({ type: z.enum(["User", "Organization"]) });
const githubConvertedAppSchema = githubNumberSchema.extend({
  name: z.string().min(1).max(100),
  client_id: z.string().min(1).max(100),
  owner: githubNumberSchema,
});
export const githubAppConversionSchema = githubConvertedAppSchema.extend({ pem: z.string().min(1).max(8000) });
export const githubWorkflowAppConversionSchema = githubConvertedAppSchema.extend({ client_secret: z.string().min(1).max(200), html_url: githubAppPageSchema });
export const githubInstallationsSchema = z.array(z.object({
  account: z.object({ id: z.number() }).nullable(),
  repository_selection: z.enum(["all", "selected"]),
  suspended_at: z.string().nullable(),
}));
export const githubRepositoryInstallationSchema = githubNumberSchema;
export const githubRepositoryTokenSchema = z.object({ token: z.string().min(1), expires_at: z.string().min(1), repositories: z.array(z.object({ name: z.string() })), permissions: z.record(z.string(), z.string()) });
