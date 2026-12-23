import { z } from "zod";
import { architectureModelSchema } from "./architecture/model-check.ts";
import { agentSpawnManagedSchema } from "./generated/validators.ts";
import { normalizeRepositoryKey } from "./repository-key.ts";

export const REPOSITORY_LIST_PATH = "/api/architecture/repositories";
/** Takes exactly one `repo=owner/name`. */
export const REPOSITORY_MAP_PATH = "/api/architecture/map";

/** Takes a repository and its layout as a JSON body. */
export const REPOSITORY_LAYOUT_PATH = "/api/architecture/layout";

/** Starts one lane that drafts a repository's map. Answers before the lane runs. */
export const REPOSITORY_ONBOARDING_PATH = "/api/architecture/onboarding";
/** Frees a repository whose onboarding lane will not come back. */
export const REPOSITORY_ONBOARDING_RELEASE_PATH = "/api/architecture/onboarding/release";

const repositoryLayoutSchema = z.enum(["layered", "force"]);

const repositoryKeySchema = z.string().refine((value) => normalizeRepositoryKey(value) === value);

const outdatedLinkSchema = z.strictObject({ path: z.string(), symbol: z.string() });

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
  z.strictObject({ state: z.literal("could-not-check"), reason: z.string().min(1) }),
  z.strictObject({ state: z.literal("accepted") }),
]);

const repositoryRowSchema = z.strictObject({
  repository: repositoryKeySchema,
  onboarding: onboardingStatusSchema,
  map: mapStatusSchema,
  lastReadAt: z.iso.datetime().nullable(),
  lastSeenAt: z.iso.datetime(),
  outdatedLinks: z.number().int().positive().exactOptional(),
  closedPullRequest: z.url({ protocol: /^https$/ }).exactOptional(),
  /** Why the last onboarding start gave no working lane, until the next start or a host restart. */
  startFailure: z.strictObject({ code: z.string().min(1), message: z.string().min(1) }).exactOptional(),
});

/** `refreshing` says the host is still looking for pull requests, or reading a map after a merge. */
export const repositoryListResponseSchema = z.strictObject({ repositories: z.array(repositoryRowSchema), refreshing: z.boolean() });

const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);

export const repositoryLayoutSaveSchema = z.strictObject({ repository: repositoryKeySchema, layout: repositoryLayoutSchema });

/** `repository` is set when the asked name is an old one of that repository. */
const mapReply = { refreshing: z.boolean(), layout: repositoryLayoutSchema, repository: repositoryKeySchema.exactOptional() };

const { model, effort, permissionMode } = agentSpawnManagedSchema.shape;
export const repositoryOnboardingStartSchema = z.strictObject({
  repository: repositoryKeySchema, machine: z.string().min(1), folder: z.string().min(1), kind: z.enum(["claude", "codex"]), model, effort, permissionMode,
});
export const repositoryOnboardingReleaseSchema = z.strictObject({ repository: repositoryKeySchema });

/** The model and its commit are both null when the host holds no copy to draw. */
export const repositoryMapResponseSchema = z.union([
  z.strictObject({ model: architectureModelSchema, commit: commitSchema, ...mapReply, outdated: z.array(outdatedLinkSchema).exactOptional() }),
  z.strictObject({ model: z.null(), commit: z.null(), ...mapReply }),
]);

export type RepositoryLayout = z.infer<typeof repositoryLayoutSchema>;
export type RepositoryOnboardingStart = z.infer<typeof repositoryOnboardingStartSchema>;
export type RepositoryRow = z.infer<typeof repositoryRowSchema>;
export type RepositoryList = z.infer<typeof repositoryListResponseSchema>;
export type RepositoryMapResponse = z.infer<typeof repositoryMapResponseSchema>;

async function readFromHost(path: string, what: string, accessToken: string | undefined, signal: AbortSignal | undefined): Promise<unknown> {
  const headers = new Headers(accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` });
  const response = await fetch(path, { headers, cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null });
  if (!response.ok) throw Object.assign(new Error(`${what} request failed (${response.status})`), { status: response.status });
  return response.json();
}

export async function requestRepositoryList({ accessToken, signal }: Readonly<{
  accessToken: string | undefined; signal?: AbortSignal;
}>): Promise<RepositoryList> {
  return repositoryListResponseSchema.parse(await readFromHost(REPOSITORY_LIST_PATH, "Repository list", accessToken, signal));
}

function postToHost(path: string, body: object, accessToken: string | undefined, signal?: AbortSignal): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (accessToken !== undefined) headers.set("authorization", `Bearer ${accessToken}`);
  return fetch(path, { method: "POST", headers, body: JSON.stringify(body), cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null });
}

export async function saveRepositoryLayout({ repository, layout, accessToken }: Readonly<{
  repository: string; layout: RepositoryLayout; accessToken: string | undefined;
}>): Promise<void> {
  const response = await postToHost(REPOSITORY_LAYOUT_PATH, { repository, layout }, accessToken);
  if (!response.ok) throw new Error(`Repository layout save failed (${response.status})`);
}

/** `refused` carries the host's own message. `lost` means that no answer from the host arrived, so it may have acted. */
export type OnboardingAnswer<Reply> = Readonly<{ kind: "answered"; reply: Reply } | { kind: "refused"; line: string } | { kind: "lost"; error: unknown }>;

/** The host may read GitHub many times before it answers, so the page stops waiting after this. */
export const ONBOARDING_ANSWER_WAIT_MS = 60_000;

const onboardingStartedSchema = z.object({ started: z.literal(true) });
const onboardingReleasedSchema = z.object({ released: z.boolean() });
const onboardingRefusalSchema = z.object({ error: z.string().min(1) });

async function askOnboarding<Reply>(path: string, body: object, accessToken: string | undefined, replySchema: z.ZodType<Reply>): Promise<OnboardingAnswer<Reply>> {
  const unanswered = new AbortController();
  const timer = setTimeout(() => { unanswered.abort(); }, ONBOARDING_ANSWER_WAIT_MS);
  try {
    const response = await postToHost(path, body, accessToken, unanswered.signal);
    const answer: unknown = await response.json();
    if (response.ok) return { kind: "answered", reply: replySchema.parse(answer) };
    return { kind: "refused", line: onboardingRefusalSchema.parse(answer).error };
  } catch (error: unknown) {
    // A proxy's error page does not count as an answer from the host either.
    return { kind: "lost", error };
  } finally {
    clearTimeout(timer);
  }
}

export function startRepositoryOnboarding({ start, accessToken }: Readonly<{
  start: RepositoryOnboardingStart; accessToken: string | undefined;
}>): Promise<OnboardingAnswer<{ started: true }>> {
  return askOnboarding(REPOSITORY_ONBOARDING_PATH, start, accessToken, onboardingStartedSchema);
}

export function releaseRepositoryOnboarding({ repository, accessToken }: Readonly<{
  repository: string; accessToken: string | undefined;
}>): Promise<OnboardingAnswer<{ released: boolean }>> {
  return askOnboarding(REPOSITORY_ONBOARDING_RELEASE_PATH, { repository }, accessToken, onboardingReleasedSchema);
}

export async function requestRepositoryMap({ repository, accessToken, signal }: Readonly<{
  repository: string; accessToken: string | undefined; signal?: AbortSignal;
}>): Promise<RepositoryMapResponse> {
  const path = `${REPOSITORY_MAP_PATH}?${new URLSearchParams({ repo: repository }).toString()}`;
  return repositoryMapResponseSchema.parse(await readFromHost(path, "Repository map", accessToken, signal));
}
