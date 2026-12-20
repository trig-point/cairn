import { appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

type RunnerJob = { id: number; name: string; labels: string[]; status: string; runner_name: string | null };
type WatchOptions = {
  requiredJobs: readonly string[];
  waitMinutes: number;
  now: () => number;
  listJobs: () => Promise<unknown>;
  pause: () => Promise<void>;
  report: (message: string) => Promise<void>;
  cancel: () => Promise<void>;
};

const MINUTE = 60_000;

function isRunnerJob(value: unknown): value is RunnerJob {
  return typeof value === "object" && value !== null
    && "id" in value && typeof value.id === "number" && Number.isSafeInteger(value.id)
    && "name" in value && typeof value.name === "string"
    && "labels" in value && Array.isArray(value.labels) && value.labels.every(label => typeof label === "string")
    && "status" in value && typeof value.status === "string"
    && "runner_name" in value && (value.runner_name === null || typeof value.runner_name === "string");
}

class TransientJobsError extends Error {}

async function readJobs(listJobs: WatchOptions["listJobs"]): Promise<RunnerJob[]> {
  let payload: unknown;
  for (let attempt = 1; ; attempt++) {
    try {
      payload = await listJobs();
      break;
    } catch (error) {
      if (!(error instanceof TransientJobsError) || attempt === 3) throw error;
    }
  }
  if (typeof payload !== "object" || payload === null || !("jobs" in payload) || !Array.isArray(payload.jobs)
      || !("total_count" in payload) || payload.total_count !== payload.jobs.length || !payload.jobs.every(isRunnerJob)) {
    throw new Error("GitHub jobs API returned an incomplete or invalid job list");
  }
  return payload.jobs;
}

function waitingForRunner(job: RunnerJob): boolean {
  return job.status === "queued" && !job.runner_name && job.labels.includes("self-hosted")
    && (job.labels.includes("Windows") || job.labels.includes("macOS"));
}

export async function watchInstallRunners(options: WatchOptions): Promise<void> {
  const { requiredJobs, waitMinutes, now, listJobs, pause, report, cancel } = options;
  if (!requiredJobs.length || !Number.isInteger(waitMinutes) || waitMinutes < 1 || waitMinutes > 30) {
    throw new Error("Runner watchdog requires selected jobs and a wait of 1 to 30 minutes");
  }
  const jobsToSettle = requiredJobs.includes("windows / windows-install")
    ? [...requiredJobs, "windows / windows-uninstall"] : requiredJobs;
  const firstQueued = new Map<number, number>();
  for (;;) {
    let jobs = await readJobs(listJobs);
    const observed = now();
    const queued = jobs.filter(waitingForRunner);
    for (const jobId of firstQueued.keys()) {
      if (!queued.some(job => job.id === jobId)) firstQueued.delete(jobId);
    }
    const stalled = queued.filter(job => {
      const first = firstQueued.get(job.id) ?? observed;
      firstQueued.set(job.id, first);
      return observed - first >= waitMinutes * MINUTE;
    });
    if (stalled.length) {
      jobs = await readJobs(listJobs);
      const confirmed = jobs.filter(job => waitingForRunner(job) && stalled.some(candidate => candidate.id === job.id));
      if (confirmed.length) {
        await report(confirmed.map(job =>
          `${job.name}: untested after ${waitMinutes} minutes waiting for runner labels [${job.labels.join(", ")}]`).join("\n"));
        await cancel();
        return;
      }
    }
    const settled = (name: string) => jobs.some(job =>
      (job.name === name && (job.runner_name || job.status === "completed"))
      || (name.startsWith("windows / ") && job.name === "windows" && job.status === "completed"));
    if (jobsToSettle.every(settled) && !jobs.some(waitingForRunner)) return;
    await pause();
  }
}

function selectedInstallJobs(target: string | undefined, pair: boolean): string[] {
  if (target !== "all" && target !== "windows" && target !== "macos") throw new Error("Invalid runner watchdog target");
  const selected = target === "macos" ? [] : ["windows / windows-install"];
  if (target !== "windows") selected.push(pair ? "windows / Mac member guest join" : "Mac host guest install");
  return selected;
}

export async function runInstallRunnerWatchdog(environment: NodeJS.ProcessEnv, requestFetch = fetch): Promise<void> {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_STEP_SUMMARY, GH_TOKEN } = environment;
  if (!GITHUB_API_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID || !GITHUB_STEP_SUMMARY || !GH_TOKEN) {
    throw new Error("Runner watchdog is missing GitHub Actions configuration");
  }
  const run = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
  const request = async (suffix: string, method = "GET") => {
    const listing = method === "GET";
    const response = await requestFetch(run + suffix, {
      method,
      headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    }).catch((error: unknown) => {
      if (listing && (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"))) {
        throw new TransientJobsError("GitHub jobs API request failed", { cause: error });
      }
      throw error;
    });
    if (!response.ok) {
      const message = `GitHub Actions API ${method} ${suffix}: HTTP ${response.status}`;
      if (listing && response.status >= 500) throw new TransientJobsError(message);
      throw new Error(message);
    }
    return response;
  };
  await watchInstallRunners({
    requiredJobs: selectedInstallJobs(environment.REPLICA_TARGET, environment.PAIR_CONTROL !== "none"),
    waitMinutes: Number(environment.RUNNER_WAIT_MINUTES || 10),
    now: () => performance.now(),
    listJobs: async () => (await request("/jobs?per_page=100")).json() as Promise<unknown>,
    pause: () => delay(15_000),
    report: async message => {
      console.error(message);
      await appendFile(GITHUB_STEP_SUMMARY, message + "\n");
    },
    cancel: async () => { await request("/cancel", "POST"); },
  });
}
