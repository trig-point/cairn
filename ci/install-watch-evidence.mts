import { mkdtemp, lstat, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALL_NOT_STARTED, isSafeAccessCode } from "../packages/journeys/support/install-helper-diagnostic.mts";
import { PUBLISH_JOB, RELEASE_JOB } from "../packages/journeys/support/install-build.mts";
import { installStages, isInstallMachine, isReadyCheck, parseReceiptJson, parseStageReceipt, readInstallBundle, readReceiptFile, type InstallPlatform, type InstallStage, type ReadyCheck } from "../packages/journeys/support/install-stage-receipts.mts";
import { REPOSITORY } from "../scripts/archive-names.mts";
import { CI_WORKFLOW, isMainCiRun } from "../scripts/main-ci-runs.mts";
import { installRepository } from "./install-repository.mts";
import { completeList, confirmedAbsent, idNumber, outside, record, unknownRead, type Command, type Read } from "./outside-read.mts";

/** Where the build is published: always this public repository. */
export const buildRepository = REPOSITORY;
/** Where Install runs are dispatched, found and downloaded. */
export const runRepository = installRepository();
export const workflow = "install-runs.yml";
export type PrivateWorkflow = Readonly<{ file: string; platforms: readonly InstallPlatform[] }>;
/** Starts and updates an installed build, after the night's install run too. Its result file looks like the install run's. */
export const startAndUpdate: PrivateWorkflow = { file: "nightly-proof.yml", platforms: ["windows"] };
const installTitle = (date: string) => `Install runs ${date}`;
export const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
export const stageName = (value: unknown): value is InstallStage => installStages.some(stage => stage === value);
const timestamp = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) ? Date.parse(value) : NaN;
const runStatuses: ReadonlySet<unknown> = new Set(["queued", "requested", "waiting", "pending", "in_progress", "completed"]);

/** GitHub's search takes a time without milliseconds. */
export const seconds = (at: number) => `${new Date(at).toISOString().slice(0, 19)}Z`;

export type Run = { id: string; harness: string };
export type Artifact = { name: string; created: number };
export type Result = { outcome: "passed" | "failed" | "not tested"; stage?: InstallStage; errorCode?: string; check?: ReadyCheck | "producer-completion" };
type Download = (name: string, file: string) => Promise<unknown>;
export type Evidence = Read<Result> & { lastStage?: InstallStage };

export type Commit = { build: string; committed: number };

/** The newest `count` commits main had at `start`, newest first. */
export async function findSlotCommits(command: Command, start: number, count: number): Promise<Commit[]> {
  const query = new URLSearchParams({ sha: "main", until: new Date(start).toISOString(), per_page: String(count) });
  const rows = (await command(["api", `repos/${buildRepository}/commits?${query}`, "--jq", ".[] | [.sha,.commit.committer.date] | @tsv"])).trimEnd().split("\n");
  return rows.map(row => {
    const [build, date] = row.split("\t");
    const committed = timestamp(date);
    if (!sha(build) || !Number.isFinite(committed) || committed > start) throw new Error("MAIN_REF_INVALID");
    return { build, committed };
  });
}

export async function findSlotBuild(command: Command, start: number): Promise<string> {
  return (await findSlotCommits(command, start, 1))[0]!.build;
}

/** `ended` can no longer pass; `none` means that the complete list has no run. */
export type Ci = { state: "passed" | "going" | "none" } | { state: "ended"; run: string; conclusion: string };

/** How the first job that did not pass ended. GitHub can show a run as queued long after its jobs were canceled. */
async function brokenJob(command: Command, run: string): Promise<string | undefined> {
  for (const job of await completeList(command, `repos/${buildRepository}/actions/runs/${run}/jobs?per_page=100`, "jobs")) {
    if (!runStatuses.has(job.status)) throw new Error("GITHUB_JOB_INVALID");
    if (job.status !== "completed" || job.conclusion === "success" || job.conclusion === "skipped" || job.conclusion === "neutral") continue;
    if (typeof job.conclusion !== "string") throw new Error("GITHUB_JOB_INVALID");
    return job.conclusion;
  }
  return undefined;
}

/** Reads the CI runs that `filter` selects in one list. Only a run that has not ended needs a second read, of its jobs. */
export async function readCi(command: Command, filter: { created: string } | { head_sha: string }): Promise<(build: string) => Promise<Ci>> {
  const query = new URLSearchParams({ branch: "main", per_page: "100", ...filter });
  const rows = (await completeList(command, `repos/${buildRepository}/actions/workflows/${CI_WORKFLOW}/runs?${query}`, "workflow_runs")).map(row => {
    const { id, status, event, head_branch, head_sha, conclusion } = row;
    if (!runStatuses.has(status) || typeof event !== "string" || typeof head_branch !== "string" || !sha(head_sha)
      || (status === "completed" && typeof conclusion !== "string")) throw new Error("GITHUB_RUN_INVALID");
    return { run: String(id), build: head_sha, event, head_branch, conclusion: status === "completed" ? String(conclusion) : undefined };
  });
  return async build => {
    const runs = rows.filter(row => row.build === build && isMainCiRun(row));
    if (runs.some(({ conclusion }) => conclusion === "success")) return { state: "passed" };
    let ended: Ci | undefined;
    for (const { run, conclusion = await brokenJob(command, run) } of runs) {
      if (conclusion === undefined) return { state: "going" };
      ended ??= { state: "ended", run, conclusion };
    }
    return ended ?? { state: "none" };
  };
}

/** `last` is the newest run started by the watcher or by hand, once it has ended. GitHub's list does not name a run's build. */
export type ProofRuns = { open: boolean; started: number; last?: { run: string; conclusion: string } };

/** The proof runs since `since`. The hourly ones count only as open: they can write the file too. */
export async function readProofRuns(command: Command, file: string, since: number): Promise<ProofRuns> {
  const query = new URLSearchParams({ branch: "main", created: `>=${seconds(since)}`, per_page: "100" });
  const rows = await completeList(command, `repos/${buildRepository}/actions/workflows/${file}/runs?${query}`, "workflow_runs");
  if (rows.some(({ status, event, conclusion }) => !runStatuses.has(status) || typeof event !== "string" || (status === "completed" && typeof conclusion !== "string")))
    throw new Error("GITHUB_RUN_INVALID");
  const started = rows.filter(({ event }) => event === "workflow_dispatch").toSorted((left, right) => Number(right.id) - Number(left.id));
  const [newest] = started;
  return { open: rows.some(({ status }) => status !== "completed"), started: started.length,
    ...(newest?.status === "completed" && { last: { run: String(newest.id), conclusion: String(newest.conclusion) } }) };
}

export async function readPublisherListing(command: Command, endpoint: URL | string, deadline: number): Promise<unknown> {
  const url = new URL(endpoint);
  url.searchParams.set("per_page", "100");
  const jobs = url.pathname.endsWith("/jobs");
  const field = jobs ? "jobs" : "workflow_runs";
  const rows = await completeList(command, url.pathname.slice(1) + url.search, field);
  const textFields = jobs ? ["name"] : ["head_sha", "head_branch", "event"];
  return { [field]: rows.map(row => {
    if (!runStatuses.has(row.status) || textFields.some(key => typeof row[key] !== "string") || (!jobs && !idNumber(row.run_attempt)))
      throw new Error("PUBLISHER_INVALID");
    if (!jobs || row.status !== "completed") return row;
    if (typeof row.conclusion !== "string") throw new Error("PUBLISHER_INVALID");
    if ((row.name !== RELEASE_JOB && row.name !== PUBLISH_JOB) || row.conclusion !== "success") return row;
    const completed = timestamp(row.completed_at);
    if (!Number.isFinite(completed)) throw new Error("PUBLISHER_INVALID");
    return completed <= deadline ? row : { ...row, conclusion: "late" };
  }) };
}

export async function findInstallRun(command: Command, date: string, deadline: number,
  { createdSince }: { createdSince?: string } = {}): Promise<Run | typeof confirmedAbsent> {
  const query = new URLSearchParams({ branch: "main", event: "workflow_dispatch", per_page: "100" });
  if (createdSince) query.set("created", `>=${createdSince}`);
  const path = `repos/${runRepository}/actions/workflows/${workflow}/runs?${query}`;
  let earliest: { run: Run; number: number } | undefined;
  for (const row of await completeList(command, path, "workflow_runs")) {
    if (typeof row.display_title !== "string" || row.head_branch !== "main" || row.event !== "workflow_dispatch") throw new Error("GITHUB_RUN_INVALID");
    if (row.display_title !== installTitle(date)) continue;
    const at = timestamp(row.created_at);
    if (!idNumber(row.run_number) || !sha(row.head_sha) || !Number.isFinite(at))
      throw new Error("GITHUB_RUN_INVALID");
    if (at <= deadline && (!earliest || row.run_number < earliest.number))
      earliest = { run: { id: String(row.id), harness: row.head_sha }, number: row.run_number };
  }
  return earliest?.run ?? confirmedAbsent;
}

/** The night's green start and update runs; a green run can have skipped its test. The title is the install run's behind "Nightly proof for". */
export async function findGreenUpdateRuns(command: Command, date: string): Promise<Run[]> {
  const query = new URLSearchParams({ branch: "main", event: "workflow_run", created: `>=${date}`, per_page: "100" });
  const rows = await completeList(command, `repos/${runRepository}/actions/workflows/${startAndUpdate.file}/runs?${query}`, "workflow_runs");
  const green = rows.filter(row => row.display_title === `Nightly proof for ${installTitle(date)}`
    && row.run_attempt === 1 && row.status === "completed" && row.conclusion === "success");
  return green.map(({ id, head_sha: harness }) => {
    if (!sha(harness)) throw new Error("GITHUB_RUN_INVALID");
    return { id: String(id), harness };
  });
}

export async function listInstallArtifacts(command: Command, run: Run): Promise<Artifact[]> {
  return (await completeList(command, `repos/${runRepository}/actions/runs/${run.id}/artifacts?per_page=100`, "artifacts")).map(row => {
    const created = timestamp(row.created_at);
    if (typeof row.name !== "string" || !Number.isFinite(created)) throw new Error("GITHUB_ARTIFACT_INVALID");
    return { name: row.name, created };
  });
}

export async function downloadInstallJson(command: Command, run: Run, name: string, filename: string, repo = runRepository): Promise<unknown> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-install-artifact-"));
  try {
    await command(["run", "download", run.id, "--repo", repo, "--name", name, "--dir", directory]);
    if (filename === "machine.json") {
      const machine = await readReceiptFile(join(directory, filename));
      return isInstallMachine(machine) ? (await readInstallBundle(directory, machine))?.receipts : undefined;
    }
    const files = await readdir(directory, { withFileTypes: true });
    if (files.length !== 1 || files[0]?.name !== filename || !files[0].isFile()) return undefined;
    const file = join(directory, filename);
    return (await lstat(file)).size <= 4096 ? parseReceiptJson(await readFile(file, "utf8")) : undefined;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** The artifact that holds one platform's result. Only a run's first attempt is ever read. */
export const installResultName = (run: string, platform: InstallPlatform) => `install-check-result-${run}-1-${platform}`;

export async function readInstallEvidence(download: Download, run: Run, artifacts: Artifact[],
  platform: InstallPlatform, build: string, deadline: number, expired: boolean): Promise<Evidence> {
  const suffix = `${run.id}-1-${platform}`;
  const resultName = installResultName(run.id, platform), stagePrefix = `install-stage-receipts-${suffix}-`;
  const matching = artifacts.filter(({ name }) => name === resultName || name.startsWith(stagePrefix));
  const belongs = (value: Record<string, unknown>) => value.run === run.id && value.attempt === "1" && value.platform === platform && value.build === build;
  const available = matching.filter(artifact => artifact.created <= deadline);
  const result = await outside(async () => {
    if (!matching.length) return confirmedAbsent;
    if (available.filter(artifact => artifact.name === resultName).length !== 1) return undefined;
    const value = await download(resultName, "install-result.json");
    if (record(value) && belongs(value) && value.harness === run.harness) return installResult(value);
    return undefined;
  });
  if (result.kind !== "unknown") return result;
  if (!expired) return unknownRead;
  const listed = new Set(available.map(artifact => artifact.name)), bundleName = stagePrefix + "bundle";
  const bundle = listed.has(bundleName) ? await outside(() => download(bundleName, "machine.json")) : undefined;
  const bundledReceipts = bundle?.kind === "found" && Array.isArray(bundle.value) ? bundle.value.map(parseStageReceipt) : [];
  for (const stage of installStages.toReversed()) {
    if (bundledReceipts.some(item => item?.stage === stage && belongs(item))) return { ...unknownRead, lastStage: stage };
    const name = stagePrefix + stage;
    if (!listed.has(name)) continue;
    const read = await outside(async () => parseStageReceipt(await download(name, `${stage}.json`)));
    if (read.kind === "found" && read.value.stage === stage && belongs(read.value)) return { ...unknownRead, lastStage: stage };
  }
  return unknownRead;
}

export function installResult({ outcome, stage, check, errorCode }: Record<string, unknown>): Result | undefined {
  if (stage !== undefined && !stageName(stage)) return undefined;
  if (outcome === "passed" && stage === undefined && check === undefined && errorCode === undefined) return { outcome };
  if (outcome === "failed" && stageName(stage) && check === undefined)
    return { outcome, stage, ...((isSafeAccessCode(errorCode) || errorCode === INSTALL_NOT_STARTED) && { errorCode }) };
  if (outcome === "not tested" && errorCode === undefined
    && (check === undefined || (isReadyCheck(check) && stage === "machine-ready") || (check === "producer-completion" && stage === undefined)))
    return { outcome, ...(stage && { stage }), ...(check && { check }) };
  return undefined;
}
