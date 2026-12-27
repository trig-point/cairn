import { setTimeout as delay } from "node:timers/promises";
import { RELEASE_DOWNLOADS, bootstrapKeys, publicKeys } from "../../../scripts/archive-names.mts";

const SELECTION_BUDGET_MS = 120_000;
const PUBLICATION_POLL_MS = 5_000;

export const SCHEDULED_REVISION_REQUIRED = "Scheduled install requires the workflow revision";
export const CAPTURE_BUILD_REQUIRED = "Mac capture requires an explicit published build";

/** The build-archive.yml jobs that put a build on GitHub Releases and on the downloads host. */
export const RELEASE_JOB = "release";
export const PUBLISH_JOB = "publish";

type Publisher = { repository: string; apiUrl: string; token: string; downloads: string };
type ListingPublisher = Omit<Publisher, "token"> & { token?: string };
type ScheduledBuild = Omit<Publisher, "downloads"> & { revision: string; wait?: (signal: AbortSignal) => Promise<void> };

export function publisherState(build: string, schedule: Publisher, signal: AbortSignal, request: typeof fetch): Promise<"verified" | "pending" | "unavailable">;
export function publisherState(build: string, schedule: ListingPublisher, signal: AbortSignal, request: typeof fetch,
  readListing: (endpoint: URL | string) => Promise<unknown>): Promise<"verified" | "pending" | "unavailable">;
export async function publisherState(build: string, schedule: ListingPublisher, signal: AbortSignal, request: typeof fetch,
  readListing?: (endpoint: URL | string) => Promise<unknown>): Promise<"verified" | "pending" | "unavailable"> {
  const actions = `${schedule.apiUrl}/repos/${schedule.repository}/actions`;
  const url = new URL(`${actions}/workflows/build-archive.yml/runs`);
  url.search = new URLSearchParams({ event: "push", branch: "main", head_sha: build }).toString();
  const read = readListing ?? (async (endpoint: URL | string): Promise<unknown> => {
    const response = await request(endpoint, { headers: { Authorization: `Bearer ${schedule.token ?? ""}` }, redirect: "error", signal });
    if (response.ok) return response.json();
    await response.body?.cancel();
    throw new Error(`Cannot check archive publisher for ${build} (HTTP ${response.status})`);
  });
  const { workflow_runs: runs } = await read(url) as {
    workflow_runs: { head_sha: string; head_branch: string; event: string; status: string; id: number; run_attempt: number }[];
  };
  // The publish job is skipped while public downloads are off, so a Releases build is judged by the release job.
  const publisher = schedule.downloads.replace(/\/$/u, "") === RELEASE_DOWNLOADS ? RELEASE_JOB : PUBLISH_JOB;
  let pending = false;
  for (const run of runs) {
    if (run.head_sha !== build || run.head_branch !== "main" || run.event !== "push") continue;
    const { jobs } = await read(`${actions}/runs/${run.id}/attempts/${run.run_attempt}/jobs`) as {
      jobs: { name: string; status: string; conclusion: string | null }[];
    };
    // Either job can fail after some of its files are visible.
    const job = jobs.find(({ name }) => name === publisher);
    if (job?.status === "completed") {
      if (job.conclusion === "success") return "verified";
    } else if (["queued", "requested", "waiting", "pending", "in_progress"].includes(run.status)) pending = true;
  }
  return pending ? "pending" : "unavailable";
}

async function readPublishedBuild(page: string, request: typeof fetch): Promise<string | undefined> {
  const { pageBuildMarker } = await import("../../../scripts/build-archive.mts");
  const response = await request(page, { method: "GET", redirect: "error", signal: AbortSignal.timeout(SELECTION_BUDGET_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Install build is not published: ${page} (HTTP ${response.status})`);
  }
  return pageBuildMarker(await response.text());
}

async function missingBuildFile(downloads: string, keys: string[], request: typeof fetch, poll?: { signal: AbortSignal; nonce: string }): Promise<string> {
  for (const key of keys) {
    const url = `${downloads.replace(/\/$/u, "")}/${key}`;
    const probe = poll ? `${url}?verify=${poll.nonce}` : url;
    const response = await request(probe, { method: "HEAD", redirect: "error", signal: poll?.signal ?? AbortSignal.timeout(SELECTION_BUDGET_MS) });
    if (poll ? response.status === 200 : response.ok) continue;
    await response.body?.cancel();
    const missing = `Install build is not published: ${url} (HTTP ${response.status})`;
    if (poll && response.status === 404) return missing;
    throw new Error(missing);
  }
  return "";
}

async function waitForPublication(build: string, downloads: string, request: typeof fetch, schedule: ScheduledBuild): Promise<void> {
  const keys = [...Object.values(publicKeys(build)), ...Object.values(bootstrapKeys(build))];
  const started = performance.now();
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), SELECTION_BUDGET_MS);
  const { signal } = controller;
  let missing = "";
  let publisher: "verified" | "pending" | "unavailable" = "pending";
  try {
    for (let attempt = 1; ; attempt += 1) {
      signal.throwIfAborted();
      missing = await missingBuildFile(downloads, keys, request, { signal, nonce: `${Date.now()}-${attempt}` });
      signal.throwIfAborted();
      if (publisher === "pending") publisher = await publisherState(build, { ...schedule, downloads }, signal, request);
      signal.throwIfAborted();
      if (publisher === "unavailable") throw new Error(`${missing ? `${missing}; ` : ""}no active or verified public publisher for ${build}`);
      if (!missing && publisher === "verified") return;
      console.log(`Waiting for install build ${build} (${((performance.now() - started) / 1000).toFixed(1)} s)`);
      if (schedule.wait) await schedule.wait(signal);
      else await delay(PUBLICATION_POLL_MS, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw new Error(`Install build ${build} unavailable within the selection budget${missing ? `: ${missing}` : ""}`, { cause: error });
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}

export async function selectInstallBuild(page: string, downloads: string, requested = "", request: typeof fetch = fetch, schedule?: ScheduledBuild, capture = false): Promise<string> {
  for (const value of [page, downloads]) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Install downloads require an anonymous HTTPS URL");
  }
  if (schedule && (!requested || requested !== schedule.revision)) throw new Error(SCHEDULED_REVISION_REQUIRED);
  if (capture && !requested) throw new Error(CAPTURE_BUILD_REQUIRED);
  const build = requested || await readPublishedBuild(page, request);
  if (!build || !/^[a-f0-9]{40}$/u.test(build)) throw new Error("Published install build is missing or invalid");
  if (schedule) await waitForPublication(build, downloads, request, schedule);
  else await missingBuildFile(downloads, [...Object.values(publicKeys(build)), ...capture ? Object.values(bootstrapKeys(build)) : []], request);
  return build;
}
