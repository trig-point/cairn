import { setTimeout as wait } from "node:timers/promises";

const minute = 60_000;
const PAIR_READINESS_MS = 45 * minute;
export const PAIR_HOST_INSTALL_MS = 115 * minute;
export const PAIRED_MEMBER_APPROVAL_MS = 60 * minute;
export const PAIR_REINSTALL_MS = 85 * minute;
export const PAIR_CLEANUP_MS = 25 * minute;
export const PAIR_JOBS = { host: "windows / windows-install", member: "windows / Mac member guest join", approval: "windows / windows-approve-macos-member" };
export const PAIR_STEPS = {
  memberReady: "Publish Mac member readiness",
  decision: "Release paired installers",
  memberHeld: "Acknowledge the Windows release",
  join: "Share the Windows host join address",
  memberInstalled: "Confirm the Mac member is installed",
  memberApproved: "Approve the macOS member on the Windows host",
  joint: "Record the joint install and journey outcome",
  hostReinstalled: "Check the paired Windows host after reinstall",
};
/** The second pairing: the Mac host guest in install-runs.yml and the cloud Windows member it admits. */
export const MAC_HOST_PAIR = {
  jobs: { host: "Mac host guest install", member: "windows-member / windows-member" },
  steps: { memberReady: "Publish Windows member readiness", decision: "Release paired installers", memberHeld: "Acknowledge the Mac host release" },
  names: { host: "Mac host", member: "Windows member" },
} as const;
const MEMBER_HOLD_STEPS: readonly string[] = [PAIR_STEPS.memberReady, PAIR_STEPS.memberHeld, MAC_HOST_PAIR.steps.memberReady, MAC_HOST_PAIR.steps.memberHeld];

type Step = { name: string; status: string; conclusion: string | null };
type Job = Step & { run_attempt: number; steps?: Step[] };
type PairStatus = "ready" | "refused" | "pending";

export function pairStepStatus(jobs: readonly Job[], jobName: string, stepName: string, attempt: number): PairStatus {
  const matching = jobs.filter(job => job.name === jobName && job.run_attempt === attempt);
  if (matching.length > 1) throw new Error("Duplicate paired install job");
  const job = matching[0];
  if (job?.conclusion && ["cancelled", "timed_out", "skipped"].includes(job.conclusion)) return "refused";
  if (MEMBER_HOLD_STEPS.includes(stepName) && job?.status === "completed") return "refused";
  const steps = job?.steps?.filter(step => step.name === stepName) ?? [];
  if (steps.length > 1) throw new Error("Duplicate paired install step");
  const step = steps[0];
  if (step?.status === "completed") return step.conclusion === "success" ? "ready" : "refused";
  return job?.status === "completed" ? "refused" : "pending";
}

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};

export function pairReadinessDeadline(): number {
  const started = Number(required("CAIRN_PAIR_STARTED"));
  if (!Number.isSafeInteger(started) || started <= 0) throw new Error("Invalid paired install start time");
  return started + PAIR_READINESS_MS;
}

export function requirePairDeadline(deadline: number, now = Date.now()): void {
  if (now >= deadline) throw new Error("Paired install release deadline passed");
}

export function pairReadiness(hostReady: boolean, member: PairStatus, control: string | undefined,
  names: { host: string; member: string } = { host: "Windows host", member: "Mac member" }): string | undefined {
  if (!hostReady) return `${names.host} readiness refused`;
  if (control === "host") return `${names.host} readiness refused (forced)`;
  if (member !== "ready") return member === "pending" ? `${names.member} readiness deadline passed` : `${names.member} readiness refused`;
  return undefined;
}

function isStep(value: unknown): value is Step {
  if (value === null || typeof value !== "object") return false;
  const step = value as Partial<Step>;
  return typeof step.name === "string" && typeof step.status === "string" && (step.conclusion === null || typeof step.conclusion === "string");
}

async function readPairJobs(deadline: number): Promise<Job[]> {
  const api = required("GITHUB_API_URL"), repository = required("GITHUB_REPOSITORY"),
    run = required("GITHUB_RUN_ID"), attempt = required("GITHUB_RUN_ATTEMPT");
  const jobs: Job[] = [];
  for (let page = 1; ; page++) {
    const response = await fetch(`${api}/repos/${repository}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${required("GITHUB_TOKEN")}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, deadline - Date.now()))),
    });
    if (!response.ok) throw new Error(`Paired install job status unavailable (HTTP ${response.status})`);
    const body = await response.json() as { jobs?: unknown };
    if (!Array.isArray(body?.jobs) || !body.jobs.every(job => {
      if (!isStep(job) || !Number.isSafeInteger((job as Partial<Job>).run_attempt)) return false;
      const steps = (job as Partial<Job>).steps;
      return steps === undefined || Array.isArray(steps) && steps.every(isStep);
    })) {
      throw new Error("Unreadable paired install job listing");
    }
    jobs.push(...body.jobs as Job[]);
    if (body.jobs.length < 100) return jobs;
  }
}

export async function readPairStep(job: string, step: string, deadline: number): Promise<PairStatus> {
  const attempt = Number(required("GITHUB_RUN_ATTEMPT"));
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("Invalid paired install attempt");
  return pairStepStatus(await readPairJobs(deadline), job, step, attempt);
}

export async function waitForPairStep(job: string, step: string, deadline: number, { read = readPairStep, now = Date.now } = {}): Promise<PairStatus> {
  // Job outputs arrive when a job ends, after the peer has already needed the verdict.
  const started = now();
  while (now() < deadline) {
    const status = await read(job, step, deadline);
    if (now() >= deadline) throw new Error("Paired install evidence arrived after the deadline");
    if (status !== "pending") return status;
    console.log(`Waiting for ${step} (${Math.floor((now() - started) / 1000)}s)`);
    await wait(Math.min(10_000, Math.max(0, deadline - now())));
  }
  return "pending";
}
