import { z } from "zod";
import { architectureModelSchema } from "./architecture/model-check.ts";
import { normalizeRepositoryKey } from "./repository-key.ts";

export const REPOSITORY_LIST_PATH = "/api/architecture/repositories";
/** Takes exactly one `repo=owner/name`. */
export const REPOSITORY_MAP_PATH = "/api/architecture/map";

const repositoryKeySchema = z.string().refine((value) => normalizeRepositoryKey(value) === value);

const onboardingStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("onboarded") }),
  z.strictObject({ state: z.literal("not-onboarded") }),
  z.strictObject({ state: z.literal("unread") }),
  z.strictObject({ state: z.literal("onboarding"), step: z.string().min(1), pullRequest: z.url({ protocol: /^https$/ }).exactOptional() }),
]);

const mapStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unread") }),
  z.strictObject({ state: z.literal("no-map") }),
  z.strictObject({ state: z.literal("invalid"), reason: z.string().min(1) }),
  z.strictObject({ state: z.literal("could-not-check") }),
  z.strictObject({ state: z.literal("accepted") }),
]);

const repositoryRowSchema = z.strictObject({
  repository: repositoryKeySchema,
  onboarding: onboardingStatusSchema,
  map: mapStatusSchema,
  lastReadAt: z.iso.datetime().nullable(),
  lastSeenAt: z.iso.datetime(),
});

export const repositoryListResponseSchema = z.strictObject({ repositories: z.array(repositoryRowSchema) });

const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);

/** The model and its commit are both null when the host holds no copy to draw. */
export const repositoryMapResponseSchema = z.union([
  z.strictObject({ model: architectureModelSchema, commit: commitSchema, refreshing: z.boolean() }),
  z.strictObject({ model: z.null(), commit: z.null(), refreshing: z.boolean() }),
]);

export type RepositoryRow = z.infer<typeof repositoryRowSchema>;
export type RepositoryMapResponse = z.infer<typeof repositoryMapResponseSchema>;

export async function requestRepositoryList({ accessToken, signal }: Readonly<{
  accessToken: string | undefined; signal?: AbortSignal;
}>): Promise<RepositoryRow[]> {
  const headers = new Headers(accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` });
  const response = await fetch(REPOSITORY_LIST_PATH, { headers, cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null });
  if (!response.ok) throw new Error(`Repository list request failed (${response.status})`);
  return repositoryListResponseSchema.parse(await response.json()).repositories;
}
