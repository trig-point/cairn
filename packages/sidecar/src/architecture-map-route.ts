import type { IncomingMessage, ServerResponse } from "node:http";
import {
  normalizeRepositoryKey, REPOSITORY_LAYOUT_PATH, REPOSITORY_MAP_PATH, REPOSITORY_ONBOARDING_PATH, REPOSITORY_ONBOARDING_RELEASE_PATH,
  repositoryLayoutSaveSchema, repositoryOnboardingReleaseSchema, repositoryOnboardingStartSchema, type RepositoryMapResponse,
} from "@cairn/contract";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { OpenedMap, RepositoryMaps } from "./architecture-maps.ts";
import type { OnboardingStartAnswer, OnboardingStarts } from "./architecture-onboarding.ts";
import { readSettingsJson, verifySettingsOperator } from "./settings-http.ts";

export type RepositoryMapRead = (repository: string) => Promise<OpenedMap | Readonly<{ kind: "unavailable" }>>;

export type RepositoryLayoutSave = (...setting: Parameters<RepositoryMaps["setLayout"]>) => Promise<Awaited<ReturnType<RepositoryMaps["setLayout"]>> | "unavailable">;

const SIGNED_OUT = "Operator sign-in required";

/** The key of the one `repo=owner/name` value, or undefined for anything else in the query. */
function requestedRepository(url: string): string | undefined {
  const [entry, ...rest] = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  if (entry?.[0] !== "repo" || rest.length > 0) return undefined;
  const value = entry[1];
  const key = normalizeRepositoryKey(value);
  // A web address also normalizes to a key; only the slug itself is accepted.
  return key === value.toLowerCase() ? key : undefined;
}

function reply(response: ServerResponse, status: number, body: RepositoryMapResponse | { saved: true } | { started: true } | { released: boolean } | { error: string; code?: string }): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

export function createRepositoryMapHandler(
  config: CairnConfig["sidecar"],
  readMap: RepositoryMapRead,
  verifier: AccessAssertionVerifier | undefined,
  diagnostics: (message: string) => void,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url?.split("?")[0] !== REPOSITORY_MAP_PATH) return false;
    void serve(request, response, config, readMap, verifier).catch((error: unknown) => {
      diagnostics(`Repository map request failed: ${String(error)}`);
      if (!response.headersSent) reply(response, 503, { error: "Repository record unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  readMap: RepositoryMapRead, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return reply(response, 403, { error: SIGNED_OUT });
  if (request.method !== "GET") return reply(response, 405, { error: "Method not allowed" });
  const repository = requestedRepository(request.url ?? "");
  if (repository === undefined) return reply(response, 400, { error: "One repo=owner/name is required" });
  const opened = await readMap(repository);
  if (!live()) return reply(response, 403, { error: SIGNED_OUT });
  if (opened.kind === "map") return reply(response, 200, opened.response);
  if (opened.kind === "unknown") return reply(response, 404, { error: "Unknown repository" });
  reply(response, 503, { error: `Repository record ${opened.kind}` });
}

export function createRepositoryLayoutHandler(
  config: CairnConfig["sidecar"],
  saveLayout: RepositoryLayoutSave,
  verifier: AccessAssertionVerifier | undefined,
  diagnostics: (message: string) => void,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url !== REPOSITORY_LAYOUT_PATH) return false;
    void serveSave(request, response, config, saveLayout, verifier).catch((error: unknown) => {
      diagnostics(`Repository layout request failed: ${String(error)}`);
      if (!response.headersSent) reply(response, 503, { error: "Repository record unavailable" });
    });
    return true;
  };
}

/** The body of an operator's POST from an allowed page; anything else is answered here. */
async function operatorPost<Body>(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"], verifier: AccessAssertionVerifier | undefined,
  schema: { safeParse(value: unknown): { success: true; data: Body } | { success: false } }, refusals: Readonly<{ origin: string; body: string }>,
): Promise<Readonly<{ body: Body; live: () => boolean }> | undefined> {
  const refuse = (status: number, error: string): undefined => { reply(response, status, { error }); };
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return refuse(403, SIGNED_OUT);
  if (request.method !== "POST") return refuse(405, "Method not allowed");
  const origin = request.headers.origin;
  if (origin === undefined || !config.allowedOrigins.some(allowed => canonicalBrowserOrigin(allowed) === origin)) return refuse(403, refusals.origin);
  const parsed = schema.safeParse(await readSettingsJson(request));
  if (!parsed.success) return refuse(400, refusals.body);
  return live() ? { body: parsed.data, live } : refuse(403, SIGNED_OUT);
}

async function serveSave(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  saveLayout: RepositoryLayoutSave, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const post = await operatorPost(request, response, config, verifier, repositoryLayoutSaveSchema, { origin: "Repository layout save refused", body: "Invalid layout setting" });
  if (post === undefined) return;
  const outcome = await saveLayout(post.body.repository, post.body.layout);
  if (outcome === "saved") return reply(response, 200, { saved: true });
  if (outcome === "unknown") return reply(response, 404, { error: "Unknown repository" });
  reply(response, 503, { error: `Repository record ${outcome}` });
}

const START_ANSWERS: Readonly<Record<Exclude<OnboardingStartAnswer, "started">, readonly [status: number, error: string]>> = {
  "signed-out": [403, SIGNED_OUT],
  "repository-unlisted": [404, "Unknown repository"],
  "ships-with-cairn": [409, "This map ships with Cairn"],
  "map-accepted": [409, "This repository already has a map"],
  "pull-request-open": [409, "A map pull request is already open"],
  "onboarding-started": [409, "Onboarding already started"],
  "github-not-ready": [503, "GitHub access is not ready"],
  "pull-requests-unread": [503, "Could not check pull requests. Try again."],
  "map-unread": [503, "Could not read the map. Try again."],
  "onboarding-unavailable": [503, "Onboarding is not available"],
};

/** Both onboarding routes. Without `starts`, this host cannot start lanes, and says so. */
export function createRepositoryOnboardingHandler(
  config: CairnConfig["sidecar"],
  starts: Pick<OnboardingStarts, "start" | "release"> | undefined,
  verifier: AccessAssertionVerifier | undefined,
  diagnostics: (message: string) => void,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    const serve = request.url === REPOSITORY_ONBOARDING_PATH ? serveStart : request.url === REPOSITORY_ONBOARDING_RELEASE_PATH ? serveRelease : undefined;
    if (serve === undefined) return false;
    void serve(request, response, config, starts, verifier).catch((error: unknown) => {
      diagnostics(`Repository onboarding request failed: ${String(error)}`);
      if (!response.headersSent) refuseStart(response, "onboarding-unavailable");
    });
    return true;
  };
}

const ONBOARDING_REFUSALS = { origin: "Onboarding refused", body: "Invalid onboarding request" } as const;

function refuseStart(response: ServerResponse, code: Exclude<OnboardingStartAnswer, "started">): void {
  const [status, error] = START_ANSWERS[code];
  reply(response, status, { code, error });
}

async function serveStart(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  starts: Pick<OnboardingStarts, "start"> | undefined, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const post = await operatorPost(request, response, config, verifier, repositoryOnboardingStartSchema, ONBOARDING_REFUSALS);
  if (post === undefined) return;
  const answer = await starts?.start(post.body, post.live) ?? "onboarding-unavailable";
  if (answer === "started") return reply(response, 202, { started: true });
  refuseStart(response, answer);
}

async function serveRelease(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  starts: Pick<OnboardingStarts, "release"> | undefined, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const post = await operatorPost(request, response, config, verifier, repositoryOnboardingReleaseSchema, ONBOARDING_REFUSALS);
  if (post === undefined) return;
  if (starts === undefined) return refuseStart(response, "onboarding-unavailable");
  reply(response, 200, { released: await starts.release(post.body.repository) });
}
