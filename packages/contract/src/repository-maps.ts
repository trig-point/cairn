import { z } from "zod";
import { CONNECTION_KINDS, PARENT_KIND_BY_BOX_KIND } from "./architecture/model-check.ts";
import type { BoxKind, GroupedArchitectureModel } from "./architecture/model.ts";
import { normalizeRepositoryKey } from "./repository-key.ts";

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

const pointersSchema = z.array(z.strictObject({ path: z.string(), symbol: z.string() }));

const architectureModelSchema: z.ZodType<GroupedArchitectureModel> = z.strictObject({
  boxes: z.array(z.strictObject({
    id: z.string(), kind: z.enum(Object.keys(PARENT_KIND_BY_BOX_KIND) as BoxKind[]), name: z.string(),
    technology: z.string(), description: z.string(), details: z.string(), parent: z.string().nullable(),
    libraries: z.array(z.string()).exactOptional(), pointers: pointersSchema,
  })),
  connections: z.array(z.strictObject({
    id: z.string(), from: z.string(), to: z.string(), kind: z.enum(CONNECTION_KINDS), label: z.string(), pointers: pointersSchema,
  })),
  levels: z.array(z.strictObject({
    level: z.string().nullable(),
    groups: z.array(z.strictObject({ name: z.string(), boxes: z.array(z.string()) })),
  })),
});

const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);

/** The model and its commit are both null until a copy of the map has been accepted. */
export const repositoryMapResponseSchema = z.union([
  z.strictObject({ model: architectureModelSchema, commit: commitSchema, refreshing: z.boolean() }),
  z.strictObject({ model: z.null(), commit: z.null(), refreshing: z.boolean() }),
]);

export type RepositoryRow = z.infer<typeof repositoryRowSchema>;
export type RepositoryMapResponse = z.infer<typeof repositoryMapResponseSchema>;
