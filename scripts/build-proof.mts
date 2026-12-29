#!/usr/bin/env node
// Writes the proof of the newest published build whose CI, install, and start and update runs all passed.
// It reads every run itself: the private runs name the build they tested only in their result files.
// Node built-ins and gh only, so the workflow runs it from a checkout with no node_modules.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { downloadInstallJson, installResultName, listInstallArtifacts, readInstallEvidence, runRepository, seconds, sha, startAndUpdate, workflow as INSTALL_WORKFLOW, type PrivateWorkflow, type Run } from "../ci/install-watch-evidence.mts";
import { completeList, idNumber, outside, record, type Command } from "../ci/outside-read.mts";
import { BUILD_PROOF_VERSION, parseBuildNeeds, parseUpdatedFrom, type BuildNeeds, type BuildProof, type UpdatedFrom } from "../packages/contract/src/build-proof.ts";
import { BUILD_CAPABILITIES_FILE, isSameRepository } from "../packages/contract/src/config-values.ts";
import { archiveName, bootstrapName } from "./archive-names.mts";
import { CI_WORKFLOW } from "./main-ci-runs.mts";
import { isMainModule } from "./main-module.mts";
import { KEEP_PROVEN, PROVABLE_BUILDS, buildDate, buildsToDelete, downloadBuildArchive, missingBuildFiles, publishProof, readBuildFiles, readProofs, readMainRuns, type GitHub, type ProvenBuild, type ReleaseFile } from "./release-builds.mts";

const INSTALL: PrivateWorkflow = { file: INSTALL_WORKFLOW, platforms: ["windows", "macos"] };
/** Private result files are deleted after 7 days. */
const RUN_DAYS = 7;
const DAY_MS = 86_400_000;

/** What a build says about itself; a part it does not state is undefined. */
type BuildFacts = Readonly<{ needs: BuildNeeds | undefined; commitCount: number | undefined }>;
type PrivateRun = Run & Readonly<{ created: number }>;
export type ProofSources = Readonly<{
  github: GitHub;
  /** Runs gh with the token that reads the private repository. */
  command: Command;
  readFacts: (archive: Uint8Array, commit: string) => Promise<BuildFacts>;
  now: () => number;
  report: (line: string) => void;
}>;

/** The private runs on main that passed in their first attempt, newest first, whatever started them. A list that cannot be read throws. */
async function passedRuns({ command, now, report }: ProofSources, { file }: PrivateWorkflow): Promise<PrivateRun[]> {
  const created = `>=${seconds(now() - RUN_DAYS * DAY_MS)}`;
  const query = new URLSearchParams({ branch: "main", created, per_page: "100" });
  const passed: PrivateRun[] = [];
  for (const row of await completeList(command, `repos/${runRepository}/actions/workflows/${file}/runs?${query}`, "workflow_runs")) {
    const at = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
    if (!idNumber(row.id) || !idNumber(row.run_attempt) || !sha(row.head_sha) || Number.isNaN(at) || !record(row.repository)) throw new Error(`Cannot read the runs of ${file}`);
    if (!isSameRepository(runRepository, String(row.repository.full_name)) || row.path !== `.github/workflows/${file}` || row.head_branch !== "main"
      || row.status !== "completed" || row.conclusion !== "success") continue;
    if (row.run_attempt === 1) passed.push({ id: String(row.id), harness: row.head_sha, created: at });
    else report(`Run ${row.id} of ${file} ignored: only a first attempt counts, not a rerun.`);
  }
  return passed.toSorted((left, right) => right.created - left.created);
}

/** The build a run tested, when its result says passed on every platform; a green run can have skipped one. */
async function testedBuild({ command, report }: ProofSources, { platforms }: PrivateWorkflow, run: PrivateRun): Promise<{ build: string; from: UpdatedFrom } | undefined> {
  const artifacts = await listInstallArtifacts(command, run), builds = new Set<string>();
  let from: UpdatedFrom = {};
  for (const platform of platforms) {
    const name = installResultName(run.id, platform);
    if (!artifacts.some(artifact => artifact.name === name)) return undefined;
    // One result that cannot be read must not keep the job red until it expires.
    const read = await outside(() => downloadInstallJson(command, run, name, "install-result.json"));
    if (read.kind !== "found") { report(`Run ${run.id} skipped: its result cannot be read.`); return undefined; }
    const result = read.value;
    if (!record(result) || !sha(result.build)) return undefined;
    const evidence = await readInstallEvidence(() => Promise.resolve(result), run, artifacts, platform, result.build, Infinity, false);
    if (evidence.kind !== "found" || evidence.value.outcome !== "passed") return undefined;
    builds.add(result.build);
    from = parseUpdatedFrom(result);
  }
  return builds.size === 1 ? { build: [...builds][0]!, from } : undefined;
}

type Published = Readonly<{ files: readonly ReleaseFile[]; proven: readonly ProvenBuild[] }>;

/** The newest passed start and update run of each published build that has no proof. */
async function newStarts(sources: ProofSources, { files, proven }: Published, requested?: string): Promise<Map<string, PrivateRun & { from: UpdatedFrom }>> {
  const used = new Set(proven.map(({ proof }) => String(proof.runs.startAndUpdate.id)));
  const startOf = new Map<string, PrivateRun & { from: UpdatedFrom }>();
  for (const run of (await passedRuns(sources, startAndUpdate)).filter(run => !used.has(run.id))) {
    const tested = await testedBuild(sources, startAndUpdate, run);
    if (tested === undefined) continue;
    const { build, from } = tested;
    if (startOf.has(build) || requested !== undefined && build !== requested) continue;
    if (proven.some(({ commit }) => commit === build) || missingBuildFiles(files, build, sources.github.author).length > 0) continue;
    // A run older than the build's newest file cannot have tested these bytes.
    if (run.created < buildDate(files, build)) continue;
    startOf.set(build, { ...run, from });
  }
  return startOf;
}

/** Finds the install run that passed for a build. Each run's results are downloaded once at most. */
function installFinder(sources: ProofSources, files: readonly ReleaseFile[]): (commit: string) => Promise<PrivateRun | undefined> {
  let installs: PrivateRun[] | undefined;
  const installed = new Map<PrivateRun, string | undefined>();
  return async commit => {
    installs ??= await passedRuns(sources, INSTALL);
    for (const run of installs.filter(({ created }) => created >= buildDate(files, commit))) {
      if (!installed.has(run)) installed.set(run, (await testedBuild(sources, INSTALL, run))?.build);
      if (installed.get(run) === commit) return run;
    }
    return undefined;
  };
}

/** The CI run that passed for a build, or why the build cannot be proven. */
async function passedCi(github: GitHub, files: readonly ReleaseFile[], commit: string) {
  if (buildsToDelete(files, new Set(), PROVABLE_BUILDS, github.author).some(build => build.commit === commit)) return `${PROVABLE_BUILDS} or more newer builds are published, too old to prove`;
  return (await readMainRuns(github, CI_WORKFLOW, commit)).find(run => run.status === "completed" && run.conclusion === "success") ?? "CI has not passed";
}

/** Writes one proof and returns its build. Undefined when there is nothing to prove; a requested build that cannot be proven throws. */
export async function proveBuild(sources: ProofSources, requested?: string): Promise<string | undefined> {
  const { github, report } = sources;
  if (requested !== undefined && !sha(requested)) throw new Error("The build to prove must be a full commit SHA");
  const files = await readBuildFiles(github), proven = await readProofs(github, files);
  const nothing = (reason: string) => {
    if (requested !== undefined) throw new Error(`Not proven: ${requested}: ${reason}`);
    report(`Nothing to prove: ${reason}.`);
    return undefined;
  };
  if (proven.some(({ commit }) => commit === requested)) { report(`Already proven: ${requested}`); return undefined; }
  if (requested !== undefined && missingBuildFiles(files, requested, github.author).length > 0) return nothing("the build is not published");

  const startOf = await newStarts(sources, { files, proven }, requested);
  if (startOf.size === 0) return nothing(`no new start and update run passed in ${RUN_DAYS} days`);

  const installOf = installFinder(sources, files);
  const reasons: [commit: string, reason: string][] = [];
  for (const [commit, start] of [...startOf].toSorted(([left], [right]) => buildDate(files, right) - buildDate(files, left))) {
    const ci = await passedCi(github, files, commit);
    if (typeof ci === "string") { reasons.push([commit, ci]); continue; }
    const install = await installOf(commit);
    if (install === undefined) { reasons.push([commit, "no install run of this build passed on both Windows and macOS"]); continue; }
    const { needs, commitCount } = await sources.readFacts(await downloadBuildArchive(github, files, commit), commit);
    if (needs === undefined) { reasons.push([commit, "the build does not say what it needs"]); continue; }
    if (commitCount === undefined) { reasons.push([commit, "the build does not say how new it is"]); continue; }
    // A proof past the kept ones would be deleted by the next clean-up and written again an hour later.
    if (commitCount <= (proven[KEEP_PROVEN - 1]?.proof.commitCount ?? 0)) { reasons.push([commit, `${KEEP_PROVEN} newer builds are already proven`]); continue; }
    const digest = (name: string) => files.find(file => file.name === name)!.digest!.replace("sha256:", "");
    const proof: BuildProof = {
      schemaVersion: BUILD_PROOF_VERSION, commit, commitCount, archiveSha256: digest(archiveName(commit)), bootstrapSha256: digest(bootstrapName(commit)),
      runs: { ci: { id: ci.id, attempt: ci.run_attempt }, install: { id: Number(install.id), attempt: 1 }, startAndUpdate: { id: Number(start.id), attempt: 1 } },
      ...start.from, provenAt: new Date(sources.now()).toISOString(), needs,
    };
    await publishProof(github, proof);
    report(`Proven: ${commit}`);
    return commit;
  }
  if (requested !== undefined) return nothing(reasons[0]![1]);
  for (const [commit, reason] of reasons) report(`Nothing to prove. ${commit.slice(0, 9)}: ${reason}.`);
  return undefined;
}

/** What the build's own capabilities file says; a build packed before the file said so lacks that part. */
export function factsFromCapabilities(text: string, commit: string): BuildFacts {
  const stamp = JSON.parse(text) as unknown;
  if (!record(stamp) || stamp.build !== commit) throw new Error(`${BUILD_CAPABILITIES_FILE} does not name build ${commit}`);
  const connector = record(stamp.connectorProtocol) ? stamp.connectorProtocol : {};
  return { needs: parseBuildNeeds({ node: stamp.node, herdr: stamp.herdr, connectorProtocolMin: connector.min, reviewHistorySchema: stamp.reviewHistorySchema }),
    commitCount: idNumber(stamp.commitCount) ? stamp.commitCount : undefined };
}

const run = promisify(execFile);

export async function readArchiveFacts(archive: Uint8Array, commit: string): Promise<BuildFacts> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-build-proof-"));
  try {
    const path = join(directory, archiveName(commit));
    await writeFile(path, archive);
    const { stdout } = await run("tar", ["-xzOf", path, `cairn-${commit}/${BUILD_CAPABILITIES_FILE}`], { windowsHide: true });
    return factsFromCapabilities(stdout, commit);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

const gh = (args: string[], token: string): Promise<{ stdout: string }> =>
  run("gh", args, { env: { ...process.env, GH_TOKEN: token }, maxBuffer: 64 * 1024 * 1024, timeout: 120_000, windowsHide: true });

/** This job's log is public, so a failed read shows only GitHub's status. */
export const privateRuns = (token: string, execute = gh): Command => async args => {
  try {
    return (await execute(args, token)).stdout;
  } catch (error) {
    const status = /HTTP \d{3}/u.exec(String((error as { stderr?: unknown }).stderr))?.[0] ?? "no answer";
    throw new Error(`Cannot read the private runs: ${status}`, { cause: error });
  }
};

async function main(): Promise<void> {
  const { values: { commit } } = parseArgs({ options: { commit: { type: "string" } } });
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, GITHUB_API_URL: api, TIDEWAITER_INSTALL_RUNS_TOKEN: privateToken } = process.env;
  if (!repository || !token || !privateToken) throw new Error("GITHUB_REPOSITORY, GH_TOKEN and TIDEWAITER_INSTALL_RUNS_TOKEN must be set");
  await proveBuild({ github: { repository, token, api }, command: privateRuns(privateToken), readFacts: readArchiveFacts, now: Date.now, report: console.log }, commit || undefined);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try { await main(); }
  catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
