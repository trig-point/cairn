#!/usr/bin/env node
// Every main build's four files live in one GitHub pre-release, `builds`, with a proof file beside each build that passed its tests.
// This publishes a build or a proof there, finds them and deletes old ones.
// Node built-ins only, so the workflow runs it from a checkout with no node_modules.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { buildProofCommit, buildProofName, parseBuildProof, type BuildProof } from "../packages/contract/src/build-proof.ts";
import { GITHUB_API_ORIGIN, GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";
import { BUILDS_TAG, NIGHTLY_TAG_PREFIX, archiveName, bootstrapName, checksumLine } from "./archive-names.mts";
import { WORKFLOW_AUTHOR } from "./build-release-rules.mts";
import { isMainModule } from "./main-module.mts";

/** The newest builds that stay. Counted by main merges, it covers the longest install run several times over. */
export const KEEP_BUILDS = 180;
/** Builds of the newest `v*` tags stay too: hosts, members and bundles of a real release download them here. */
const KEEP_RELEASES = 30;
/** The newest proven builds stay with their proof, whatever their age. With the two above this fills at most 890 files; each nightly tag holds four more. */
export const KEEP_PROVEN = 10;
/** GitHub refuses a release's 1,001st file. The clean-up fails before that, while publishing still works. */
const FILE_ALARM = 900;
const ATTEMPTS = 10;
const WAIT_MS = 3_000;
const TRANSFER_TIMEOUT_MS = 300_000;

export type ReleaseFile = Readonly<{ id: number; name: string; state: string; digest: string | null; created_at: string; uploader: { login: string } | null }>;
export type Request = (url: string, init: RequestInit) => Promise<Response>;
export type GitHub = Readonly<{ repository: string; token?: string | undefined; api?: string | undefined; request?: Request; author?: string; wait?: () => Promise<unknown> }>;

/** `uploads` is the address GitHub names for this release's new files; it is on another host than the API. */
type Release = Readonly<{ id: number; uploads: string }>;

const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const pause = (github: GitHub) => (github.wait ?? (() => delay(WAIT_MS)))();

/** A build's files in upload order: each checksum follows its archive, so a checksum never names a file that is not there. */
export function buildFileNames(commit: string): string[] {
  return [archiveName(commit), bootstrapName(commit)].flatMap(name => [name, `${name}.sha256`]);
}

/** When a build was last published: the date of the newest of its four files. */
export const buildDate = (files: readonly ReleaseFile[], commit: string) =>
  Math.max(...files.filter(file => buildFileNames(commit).includes(file.name)).map(file => Date.parse(file.created_at)));

/** The build's files that the workflow has not finished uploading. */
export function missingBuildFiles(files: readonly ReleaseFile[], commit: string, author = WORKFLOW_AUTHOR): string[] {
  const ready = new Set(files.filter(file => file.state === "uploaded" && file.uploader?.login === author).map(file => file.name));
  return buildFileNames(commit).filter(name => !ready.has(name));
}

async function send(github: GitHub, path: string, init: RequestInit = {}, url = `${github.api ?? GITHUB_API_ORIGIN}/repos/${github.repository}/${path}`): Promise<Response> {
  const headers = { accept: "application/vnd.github+json", ...github.token ? { authorization: `Bearer ${github.token}` } : {}, ...init.headers };
  return (github.request ?? fetch)(url, { signal: AbortSignal.timeout(30_000), ...init, headers });
}

async function refusal(action: string, response: Response): Promise<Error> {
  return new Error(`${action}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
}

async function read(github: GitHub, path: string): Promise<unknown> {
  const response = await send(github, path);
  if (response.status === 404) { await response.body?.cancel(); return undefined; }
  if (!response.ok) throw await refusal(`Cannot read ${path}`, response);
  return response.json();
}

/** Every entry of a paged list. A page that cannot be read or is not a list throws, so a partial list never looks complete. */
async function readList<Entry>(github: GitHub, path: string, valid: (entry: Entry) => boolean): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (let page = 1; ; page += 1) {
    const batch = await read(github, `${path}?per_page=100&page=${page}`) as Entry[] | undefined;
    if (!Array.isArray(batch) || !batch.every(valid)) throw new Error(`Cannot read ${path} completely: page ${page} is not a valid list`);
    entries.push(...batch);
    if (batch.length < 100) return entries;
  }
}

function readRelease(value: unknown): Release {
  const { id, upload_url: uploads } = value as { id?: unknown; upload_url?: unknown };
  if (typeof id !== "number" || typeof uploads !== "string" || !uploads.startsWith("https://")) throw new Error(`GitHub's answer for release ${BUILDS_TAG} has no ID or upload address`);
  return { id, uploads: uploads.replace(/\{.*$/u, "") };
}

async function findBuildsRelease(github: GitHub): Promise<Release | undefined> {
  const release = await read(github, `releases/tags/${BUILDS_TAG}`) as { draft?: unknown; prerelease?: unknown } | undefined;
  if (release === undefined) return undefined;
  if (release.draft !== false || release.prerelease !== true) throw new Error(`Release ${BUILDS_TAG} is not a published pre-release`);
  return readRelease(release);
}

const readFiles = (github: GitHub, release: Release) => readList<ReleaseFile>(github, `releases/${release.id}/assets`,
  file => typeof file?.id === "number" && typeof file.name === "string" && typeof file.state === "string" && !Number.isNaN(Date.parse(file.created_at)));

/** The files of the shared pre-release; empty if it does not exist. */
export async function readBuildFiles(github: GitHub): Promise<ReleaseFile[]> {
  const release = await findBuildsRelease(github);
  return release === undefined ? [] : readFiles(github, release);
}

/** Finds or creates the shared pre-release. GitHub lets exactly one of several creators win while the tag is missing. */
async function openBuildsRelease(github: GitHub): Promise<Release> {
  for (let attempt = 1; ; attempt += 1) {
    const release = await findBuildsRelease(github);
    if (release !== undefined) return release;
    // Creating a release on a tag that exists can create two releases, so that case only waits for the other creator.
    if (await read(github, `git/ref/tags/${BUILDS_TAG}`) === undefined) {
      const created = await send(github, "releases", { method: "POST", body: JSON.stringify({
        tag_name: BUILDS_TAG, name: "Builds", prerelease: true, make_latest: "false",
        body: "The build of every merge to main. Old builds are deleted. For a release, see Latest.",
      }) });
      if (created.status === 201) return readRelease(await created.json());
      if (created.status !== 422) throw await refusal(`Cannot create release ${BUILDS_TAG}`, created);
      await created.body?.cancel();
    }
    if (attempt === ATTEMPTS) throw new Error(`Tag ${BUILDS_TAG} exists but its release cannot be read. Delete the tag or restore the release, then rerun this job.`);
    await pause(github);
  }
}

/** The run's saved files, or undefined when it has none. Each archive must match its checksum file. */
function readSavedBuild(commit: string, directory: string | undefined): Map<string, Buffer> | undefined {
  if (directory === undefined || !existsSync(join(directory, archiveName(commit)))) return undefined;
  const files = new Map(buildFileNames(commit).map(name => [name, readFileSync(join(directory, name))]));
  for (const name of [archiveName(commit), bootstrapName(commit)]) requirePair(name, files.get(name)!, files.get(`${name}.sha256`)!, "Saved build");
  return files;
}

function requirePair(name: string, archive: Buffer, checksum: Buffer, source: string): void {
  if (archive.length === 0 || checksum.toString("utf8") !== checksumLine(archive, name)) throw new Error(`${source}: ${name} does not match ${name}.sha256`);
}

async function deleteFile(github: GitHub, file: ReleaseFile): Promise<void> {
  const response = await send(github, `releases/assets/${file.id}`, { method: "DELETE" });
  // 404: another run deleted it first.
  if (response.status !== 204 && response.status !== 404) throw await refusal(`Cannot delete ${file.name}`, response);
  await response.body?.cancel();
}

function refuseOtherBytes(uploaded: ReadonlyMap<string, ReleaseFile>, saved: ReadonlyMap<string, Buffer>): void {
  for (const [name, bytes] of saved) {
    if (uploaded.has(name) && uploaded.get(name)!.digest !== sha256(bytes)) throw new Error(`${name} is already published with other bytes. The published file stays.`);
  }
}

/** Sends the files one by one and stops at the first that fails. Empty when GitHub took them all, otherwise what went wrong. */
async function uploadInOrder(github: GitHub, release: Release, names: readonly string[], saved: ReadonlyMap<string, Buffer>, files: readonly ReleaseFile[]): Promise<string> {
  for (const name of names) {
    // One run at a time publishes a commit, so an unfinished file is left over from a stopped upload.
    const unfinished = files.find(file => file.name === name);
    if (unfinished) await deleteFile(github, unfinished);
    const problem = await upload(github, release, name, saved.get(name)!);
    if (problem !== "") return problem;
  }
  return "";
}

/** Uploads what is missing, in order, until GitHub lists all four files. An uploaded file is never replaced. */
async function uploadMissing(github: GitHub, release: Release, commit: string, saved: Map<string, Buffer> | undefined): Promise<ReleaseFile[]> {
  let problem = "";
  for (let attempt = 1; ; attempt += 1) {
    const files = (await readFiles(github, release)).filter(file => buildFileNames(commit).includes(file.name));
    const uploaded = new Map(files.filter(file => file.state === "uploaded").map(file => [file.name, file]));
    if (saved !== undefined) refuseOtherBytes(uploaded, saved);
    const missing = buildFileNames(commit).filter(name => !uploaded.has(name));
    if (missing.length === 0) return files;
    if (saved === undefined) throw new Error(`Not published: ${missing.join(", ")}. This run has no saved build to upload.`);
    if (attempt > 3) throw new Error(`Upload failed: ${problem || `GitHub does not list ${missing.join(", ")}`}`);
    if (attempt > 1) await pause(github);
    problem = await uploadInOrder(github, release, missing, saved, files);
  }
}

/** Empty when GitHub took the file, otherwise what went wrong. */
async function upload(github: GitHub, release: Release, name: string, bytes: Buffer): Promise<string> {
  const type = name.endsWith(".sha256") ? "text/plain; charset=utf-8" : name.endsWith(".json") ? "application/json" : "application/gzip";
  try {
    const response = await send(github, name, { method: "POST", body: new Uint8Array(bytes),
      headers: { "content-type": type }, signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) }, `${release.uploads}?name=${name}`);
    if (response.status !== 201) return (await refusal(name, response)).message;
    await response.body?.cancel();
    return "";
  } catch (error) { return `${name}: ${(error as Error).message}`; }
}

/** Downloads a file as a visitor without a sign-in. A new file can answer 404 for a few seconds. */
async function downloadPublic(github: GitHub, name: string): Promise<Buffer> {
  const url = `${GITHUB_WEB_ORIGIN}/${github.repository}/releases/download/${BUILDS_TAG}/${name}`;
  for (let attempt = 1; ; attempt += 1) {
    let problem: string;
    try {
      const response = await (github.request ?? fetch)(url, { signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      await response.body?.cancel();
      problem = `HTTP ${response.status}`;
    } catch (error) { problem = (error as Error).message; }
    if (attempt === ATTEMPTS) throw new Error(`Public download failed after ${ATTEMPTS} tries: ${url}: ${problem}`);
    await pause(github);
  }
}

/** Publishes a build, or confirms one that is already there. Returns only after all four public files were read and match. */
export async function publishBuild(github: GitHub, commit: string, directory?: string): Promise<void> {
  const saved = readSavedBuild(commit, directory);
  const files = await uploadMissing(github, await openBuildsRelease(github), commit, saved);
  const downloads = new Map(await Promise.all(buildFileNames(commit).map(async name => [name, await downloadPublic(github, name)] as const)));
  for (const { name, digest } of files) if (digest !== sha256(downloads.get(name)!)) throw new Error(`Public download of ${name} does not match GitHub's digest`);
  for (const name of [archiveName(commit), bootstrapName(commit)]) requirePair(name, downloads.get(name)!, downloads.get(`${name}.sha256`)!, "Public download");
}

/** A build's archive as the public downloads it, checked against GitHub's digest. */
export async function downloadBuildArchive(github: GitHub, files: readonly ReleaseFile[], commit: string): Promise<Buffer> {
  const name = archiveName(commit), listed = files.find(file => file.name === name);
  if (listed === undefined) throw new Error(`Cannot read ${name}: not in the list of release ${BUILDS_TAG}`);
  const bytes = await downloadPublic(github, name);
  if (listed.digest !== sha256(bytes)) throw new Error(`Cannot read ${name}: the public bytes differ from GitHub's digest`);
  return bytes;
}

type WorkflowRun = Readonly<{ id: number; run_attempt: number; path: string; event: string; head_branch: string; head_sha: string; status: string; conclusion: string | null }>;

/** This repository's runs of one workflow for a push of this commit to main. */
export async function readPushRuns(github: GitHub, workflow: string, commit: string): Promise<WorkflowRun[]> {
  const path = `actions/workflows/${workflow}/runs?${new URLSearchParams({ head_sha: commit, event: "push", branch: "main", per_page: "100" })}`;
  const runs = (await read(github, path) as { workflow_runs?: WorkflowRun[] } | undefined)?.workflow_runs;
  if (!Array.isArray(runs)) throw new Error(`Cannot read the runs of ${workflow}`);
  return runs.filter(run => run.path === `.github/workflows/${workflow}` && run.event === "push" && run.head_branch === "main" && run.head_sha === commit);
}

export type ProvenBuild = Readonly<{ commit: string; proof: BuildProof; file: ReleaseFile }>;

/** The build's files that the list does not hold at all. */
const absentBuildFiles = (files: readonly ReleaseFile[], commit: string) => buildFileNames(commit).filter(name => !files.some(file => file.name === name));

/** A proof with none of its build's files left. With only some missing the list may be incomplete, so it is not treated as one. */
function isOrphanProof(file: ReleaseFile, files: readonly ReleaseFile[]): boolean {
  const commit = buildProofCommit(file.name);
  return commit !== undefined && absentBuildFiles(files, commit).length === buildFileNames(commit).length;
}

/** Every proof the workflow uploaded for a build that is still there, newest build on main first, whenever it was uploaded. One that cannot be read or does not fit its build throws. */
export async function readProofs(github: GitHub, files: readonly ReleaseFile[]): Promise<ProvenBuild[]> {
  const uploaded = files.filter(file => file.state === "uploaded" && file.uploader?.login === (github.author ?? WORKFLOW_AUTHOR));
  const digestOf = (name: string) => uploaded.find(file => file.name === name)?.digest;
  const proven: ProvenBuild[] = [];
  for (const file of uploaded) {
    const commit = buildProofCommit(file.name);
    if (commit === undefined || isOrphanProof(file, files)) continue;
    const absent = absentBuildFiles(files, commit);
    if (absent.length > 0) throw new Error(`Cannot check ${file.name}: not in the list: ${absent.join(", ")}`);
    const bytes = await downloadPublic(github, file.name);
    let proof: BuildProof | undefined;
    try { proof = parseBuildProof(JSON.parse(bytes.toString("utf8"))); }
    catch (error) { throw new Error(`Cannot read ${file.name}: ${(error as Error).message}`, { cause: error }); }
    if (proof === undefined || file.digest !== sha256(bytes)) throw new Error(`Cannot read ${file.name}: it is not a valid proof`);
    if (proof.commit !== commit || digestOf(archiveName(commit)) !== `sha256:${proof.archiveSha256}` || digestOf(bootstrapName(commit)) !== `sha256:${proof.bootstrapSha256}`) {
      throw new Error(`${file.name} does not match the build's files`);
    }
    proven.push({ commit, proof, file });
  }
  return proven.toSorted((left, right) => right.proof.commitCount - left.proof.commitCount);
}

/** The pre-release for a clean-up. A missing one is an error: read as empty, it would mean that no build is proven. */
async function requireBuildsRelease(github: GitHub): Promise<Release> {
  const release = await findBuildsRelease(github);
  if (release === undefined) throw new Error(`Release ${BUILDS_TAG} was not found. Nothing was deleted.`);
  return release;
}

/** The proven builds every clean-up keeps. */
export async function provenCommits(github: GitHub): Promise<string[]> {
  return (await readProofs(github, await readFiles(github, await requireBuildsRelease(github)))).slice(0, KEEP_PROVEN).map(({ commit }) => commit);
}

/** Publishes a build's proof and takes it back unless the public proof and all four build files are there afterwards. A published proof is never replaced. */
export async function publishProof(github: GitHub, proof: BuildProof): Promise<void> {
  const release = await findBuildsRelease(github), name = buildProofName(proof.commit);
  if (release === undefined) throw new Error(`Release ${BUILDS_TAG} was not found`);
  const before = await readFiles(github, release), existing = before.find(file => file.name === name);
  const requireBuild = (files: readonly ReleaseFile[]) => {
    const missing = missingBuildFiles(files, proof.commit, github.author);
    if (missing.length > 0) throw new Error(`Proven build is incomplete: ${missing.join(", ")}`);
  };
  requireBuild(before);
  if (existing?.state === "uploaded") throw new Error(`${name} is already published. The published file stays.`);
  if (existing) await deleteFile(github, existing);
  const problem = await upload(github, release, name, Buffer.from(`${JSON.stringify(proof, null, 2)}\n`));
  if (problem !== "") throw new Error(`Upload failed: ${problem}`);
  try {
    const files = await readFiles(github, release);
    requireBuild(files);
    if ((await readProofs(github, files.filter(file => file.name === name || buildFileNames(proof.commit).includes(file.name)))).length !== 1) throw new Error(`${name} was not published by the workflow`);
  } catch (error) {
    const sent = (await readFiles(github, release)).find(file => file.name === name);
    if (sent) await deleteFile(github, sent);
    throw new Error(`Proof taken back: ${(error as Error).message}`, { cause: error });
  }
}

type Tag = Readonly<{ name: string; commit: { sha: string } }>;

/** Commits whose builds stay whatever their age: the newest real releases, the builds a deploy is testing and the newest proven builds. */
export function heldCommits(tags: readonly Tag[], proven: readonly ProvenBuild[]): Set<string> {
  const releases = tags.filter(tag => /^v\d+\.\d+\.\d+$/u.test(tag.name)).toSorted((left, right) => right.name.localeCompare(left.name, "en", { numeric: true }));
  return new Set([...proven.slice(0, KEEP_PROVEN).map(({ commit }) => commit), ...releases.slice(0, KEEP_RELEASES).map(tag => tag.commit.sha), ...tags.filter(tag => tag.name.startsWith(NIGHTLY_TAG_PREFIX)).map(tag => tag.commit.sha)]);
}

/** The workflow's builds to delete, each with its files in reverse upload order, the proof first, so a half-deleted build reads as missing. */
export function buildsToDelete(files: readonly ReleaseFile[], held: ReadonlySet<string>, keep = KEEP_BUILDS, author = WORKFLOW_AUTHOR): { commit: string; files: ReleaseFile[] }[] {
  const builds = new Map<string, ReleaseFile[]>();
  for (const file of files) {
    const commit = /^cairn-(?:bootstrap-)?([0-9a-f]{40})\.tar\.gz(?:\.sha256)?$/u.exec(file.name)?.[1] ?? buildProofCommit(file.name);
    if (commit !== undefined && file.uploader?.login === author) builds.set(commit, [...builds.get(commit) ?? [], file]);
  }
  return [...builds].toSorted(([left, leftFiles], [right, rightFiles]) => buildDate(rightFiles, right) - buildDate(leftFiles, left)).slice(keep).filter(([commit]) => !held.has(commit))
    .map(([commit, build]) => ({ commit, files: [buildProofName(commit), ...buildFileNames(commit).toReversed()].flatMap(name => build.filter(file => file.name === name)) }));
}

/** Deletes old builds, the proofs past the kept ones and the proofs without a build. Reads every tag, file and proof first; deletes nothing if any cannot be read. */
export async function cleanBuilds(github: GitHub, keep = KEEP_BUILDS): Promise<void> {
  const release = await requireBuildsRelease(github);
  const tags = await readList<Tag>(github, "tags", tag => typeof tag?.name === "string" && /^[0-9a-f]{40}$/u.test(tag.commit?.sha));
  const files = await readFiles(github, release), problems: string[] = [];
  const proven = await readProofs(github, files);
  const builds = buildsToDelete(files, heldCommits(tags, proven), keep, github.author), doomed = new Set(builds.map(({ commit }) => commit));
  const orphans = files.filter(file => file.uploader?.login === (github.author ?? WORKFLOW_AUTHOR) && isOrphanProof(file, files)).map(file => ({ commit: buildProofCommit(file.name)!, file }));
  const proofs = [...proven.slice(KEEP_PROVEN), ...orphans].filter(({ commit }) => !doomed.has(commit)).map(({ commit, file }) => ({ commit, files: [file] }));
  let deleted = 0;
  for (const build of [...proofs, ...builds]) {
    try {
      for (const file of build.files) { await deleteFile(github, file); deleted += 1; }
      console.log(`deleted ${doomed.has(build.commit) ? "build" : "proof of"} ${build.commit}`);
    } catch (error) { problems.push((error as Error).message); }
  }
  const left = files.length - deleted;
  console.log(`${left} files left, ${deleted} deleted`);
  if (left > FILE_ALARM) problems.push(`Release ${BUILDS_TAG} holds ${left} files. GitHub allows 1,000.`);
  if (problems.length > 0) throw new Error(`Clean-up is incomplete:\n${problems.join("\n")}`);
}

async function main(): Promise<void> {
  const { positionals: [command], values: { commit = "", dir } } = parseArgs({ allowPositionals: true, options: { commit: { type: "string" }, dir: { type: "string" } } });
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, GITHUB_API_URL: api, GITHUB_OUTPUT } = process.env;
  if (!repository || !token) throw new Error("GITHUB_REPOSITORY and GH_TOKEN must be set");
  const github = { repository, token, api };
  if (command === "find") {
    const found = `found=${missingBuildFiles(await readBuildFiles(github), commit).length === 0}`;
    console.log(found);
    if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `${found}\n`);
  } else if (command === "publish") {
    await publishBuild(github, commit, dir);
    console.log(`published ${buildFileNames(commit).join(", ")}`);
  } else if (command === "clean") await cleanBuilds(github);
  else throw new Error("Usage: release-builds.mts find --commit <sha> | publish --commit <sha> [--dir <dir>] | clean");
}

if (isMainModule(process.argv[1], import.meta.url)) await main();
