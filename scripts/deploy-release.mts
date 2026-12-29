import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_HOST } from "../packages/contract/src/config.ts";
import { CAIRN_SOURCE_REPOSITORIES, CAIRN_SOURCE_REPOSITORY } from "../packages/contract/src/config-values.ts";
import { BUILDS_TAG, archiveName, bootstrapName, checksumLine } from "./archive-names.mts";
import { userNotes } from "./release-notes.mts";

const repository = CAIRN_SOURCE_REPOSITORY;
const pullLine = new RegExp(String.raw`^\*\s+(.+?)(?: by @\S+)? in https://github\.com/(?:${CAIRN_SOURCE_REPOSITORIES.map(name => name.replaceAll(".", String.raw`\.`)).join("|")})/pull/(\d+)\s*$`, "iu");
const apiRoot = "repos/" + repository;
const webRoot = `https://${GITHUB_HOST}/${repository}`;
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
export type Command = (args: string[], input?: string) => string;
type ReadCommand = (args: string[]) => string;
export type PublicRelease = { tag_name: string; target_commitish: string; body: string };

/** Positive when the right version is higher. */
function compareVersions(left: string, right: string): number {
  const leftParts = stableTag.exec(left)!;
  const rightParts = stableTag.exec(right)!;
  for (const index of [1, 2, 3]) {
    const delta = BigInt(rightParts[index]!) - BigInt(leftParts[index]!);
    if (delta !== 0n) return delta > 0n ? 1 : -1;
  }
  return 0;
}

type Listed = { tag_name: string; draft: boolean; prerelease: boolean };

export function publicReleases(command: ReadCommand, repo = repository): PublicRelease[] {
  return stableReleases((JSON.parse(command(["api", "--paginate", "--slurp", "repos/" + repo + "/releases?per_page=100"])) as (Listed & Omit<PublicRelease, "body"> & { body: string | null })[][]).flat())
    .map(release => ({ ...release, body: release.body ?? "" }));
}

/** The public vX.Y.Z releases in GitHub's release list, highest version first. */
export function stableReleases<Release extends Listed>(releases: readonly Release[]): Release[] {
  return releases
    .filter(release => release.draft === false && release.prerelease === false && stableTag.test(release.tag_name))
    .sort((left, right) => compareVersions(left.tag_name, right.tag_name));
}

function latestReleaseTag(command: ReadCommand, repo: string): string {
  return command(["api", "--jq", ".tag_name", `repos/${repo}/releases/latest`]).trim();
}

export function confirmedPageReleases(command: ReadCommand, repo: string, releaseTag?: string): PublicRelease[] {
  if (releaseTag !== undefined && !stableTag.test(releaseTag)) throw new Error("Invalid release tag");
  const releases = publicReleases(command, repo);
  if (releases.length === 0) {
    if (releaseTag !== undefined) throw new Error(`GitHub release ${releaseTag} is missing`);
    return [];
  }
  const latest = latestReleaseTag(command, repo);
  const latestIndex = releases.findIndex(release => release.tag_name === latest);
  if (latestIndex === -1) throw new Error(`GitHub Latest ${latest || "(empty)"} is missing from the stable release list`);
  if (releaseTag !== undefined) {
    const requested = releases.findIndex(release => release.tag_name === releaseTag);
    if (requested === -1) throw new Error(`GitHub release ${releaseTag} is missing`);
    if (requested < latestIndex) throw new Error(`GitHub release ${releaseTag} is newer than GitHub Latest ${latest}`);
  }
  return releases.slice(latestIndex);
}

function groupedNotes(notes: string): string {
  const groups = new Map<string, string[]>();
  for (const line of notes.split("\n")) {
    const pull = pullLine.exec(line);
    if (!pull) continue;
    const area = /\b(install|deploy|bootstrap|rollback)\b/iu.test(pull[1]!) ? "Install and deploy"
      : /\b(web|browser|terminal|chat|UI)\b/iu.test(pull[1]!) ? "Web and terminal"
      : /\b(agent|lane|fleet|herdr|gateway)\b/iu.test(pull[1]!) ? "Agents and fleet"
      : "Other changes";
    const entries = groups.get(area) ?? [];
    entries.push(line);
    groups.set(area, entries);
  }
  if (groups.size === 0) return notes;
  return ["Install and deploy", "Web and terminal", "Agents and fleet", "Other changes"].flatMap(area =>
    groups.has(area) ? ["### " + area + "\n" + groups.get(area)!.join("\n")] : []).join("\n\n");
}

type TagRef = { ref: string; object: { type: string; sha: string } };

const rootVersion = (): string => (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

function nextReleaseTag(latest: string | undefined, target: string, command: Command, packageVersion: string): { tag: string; pinned: boolean } {
  const packageTag = "v" + packageVersion;
  if (!stableTag.test(packageTag)) throw new Error("The root package.json version is not X.Y.Z: " + packageVersion);
  // A root package version above the latest release is itself the next number; raise it there to start a new line, such as 1.0.0.
  const countUp = latest !== undefined && compareVersions(latest, packageTag) <= 0;
  const [, major, minor, patch] = stableTag.exec(countUp ? latest : packageTag)!;
  const prefix = `v${major}.${minor}.`;
  const pages = JSON.parse(command(["api", "--paginate", "--slurp", apiRoot + "/git/matching-refs/tags/" + prefix])) as TagRef[][];
  const refs = new Map(pages.flat().map(entry => [entry.ref, entry.object]));
  // Preserve tags pinned to earlier deploys, including tags with no release.
  for (let nextPatch = BigInt(patch!) + (countUp ? 1n : 0n); ; nextPatch += 1n) {
    const tag = prefix + nextPatch;
    const object = refs.get("refs/tags/" + tag);
    if (object === undefined) return { tag, pinned: false };
    if (object.type === "commit" && object.sha === target) return { tag, pinned: true };
  }
}

type BuildFiles = ReadonlyMap<string, string>;

/** Downloads the build's files from the shared pre-release. */
function downloadBuild(target: string, names: readonly string[], folder: string, command: Command): void {
  try {
    command(["release", "download", BUILDS_TAG, "--repo", repository, "--dir", folder, ...names.flatMap(name => ["--pattern", name])]);
    // gh ends with 0 when only some of the names match.
    if (names.every(name => existsSync(join(folder, name)))) return;
  } catch (error) {
    // gh's answers for a build that is not there. Any other failure says nothing about the build.
    if (!/release not found|no assets (?:match|to download)/u.test((error as Error).message)) throw error;
  }
  throw new Error(`Build ${target} is not complete in the release ${BUILDS_TAG}`);
}

/** Runs `use` on the build's four installer files (name to path), each checked against its checksum file. */
function withBuildFiles<T>(target: string, command: Command, use: (files: BuildFiles) => T): T {
  const folder = mkdtempSync(join(tmpdir(), "cairn-release-files-"));
  try {
    const archives = [archiveName(target), bootstrapName(target)];
    const names = archives.flatMap(name => [name, name + ".sha256"]);
    downloadBuild(target, names, folder, command);
    for (const name of archives) {
      if (readFileSync(join(folder, name + ".sha256"), "utf8") !== checksumLine(readFileSync(join(folder, name)), name)) {
        throw new Error(`${name} from ${BUILDS_TAG} does not match its checksum file`);
      }
    }
    return use(new Map(names.map(name => [name, join(folder, name)])));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

type Asset = { name: string; state: string; digest?: string | null };

function releaseAssets(tag: string, command: Command): Asset[] {
  return (JSON.parse(command(["api", apiRoot + "/releases/tags/" + tag])) as { assets: Asset[] }).assets;
}

function sameFile(asset: Asset, path: string): boolean {
  return asset.state === "uploaded" && asset.digest === "sha256:" + createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Never overwritten or deleted here: a person removes it, then publication is retried. */
function differentFile(tag: string, asset: Asset): string {
  return `Release ${tag} has a different or unfinished ${asset.name} (state ${asset.state}). `
    + "Delete this file from the release, then run the deploy again with --publish-only";
}

/** Adds the files an existing release lacks. */
function addMissingFiles(tag: string, files: BuildFiles, command: Command): void {
  const attached = releaseAssets(tag, command);
  const missing: string[] = [];
  for (const [name, path] of files) {
    const asset = attached.find(candidate => candidate.name === name);
    if (asset === undefined) missing.push(path);
    else if (!sameFile(asset, path)) throw new Error(differentFile(tag, asset));
  }
  if (missing.length > 0) command(["release", "upload", tag, ...missing, "--repo", repository]);
}

function confirmFiles(tag: string, files: BuildFiles, command: Command): void {
  const attached = releaseAssets(tag, command);
  const problems = [...files].flatMap(([name, path]) => {
    const asset = attached.find(candidate => candidate.name === name);
    if (asset === undefined) return [`Release ${tag} is missing ${name}`];
    return sameFile(asset, path) ? [] : [differentFile(tag, asset)];
  });
  if (problems.length > 0) throw new Error(problems.join("; "));
}

export function publishDeployRelease(target: string, rollback: string, command: Command, packageVersion = rootVersion(),
  report: (line: string) => void = console.error): string {
  const releases = publicReleases(command);
  const latest = releases[0]?.tag_name;
  const taggedCommit = (tag: string) => command(["api", "--jq", ".sha", apiRoot + "/commits/" + tag]).trim();
  const confirmLatest = (tag: string): string => {
    if (taggedCommit(tag) !== target || latestReleaseTag(command, repository) !== tag) {
      throw new Error("GitHub did not confirm the deployed release " + tag + " as Latest");
    }
    return tag;
  };
  const completeExisting = (tag: string): string => {
    confirmLatest(tag);
    withBuildFiles(target, command, files => {
      addMissingFiles(tag, files, command);
      confirmFiles(tag, files, command);
    });
    return tag;
  };
  const existing = releases.find(release => release.target_commitish === target && taggedCommit(release.tag_name) === target);
  if (existing) return completeExisting(existing.tag_name);
  const base = latest === undefined ? undefined : taggedCommit(latest);
  if (latest !== undefined && base === target) return completeExisting(latest);
  if (base !== undefined && (!/^[a-f0-9]{40}$/u.test(base) || command(["api", "--jq", ".status", apiRoot + "/compare/" + base + "..." + target]).trim() !== "ahead")) {
    throw new Error("Deploy target does not advance " + latest);
  }
  const { tag, pinned } = nextReleaseTag(latest, target, command, packageVersion);
  const ref = "refs/tags/" + tag;
  const commits = ["- Live commit: " + target, "- Kept rollback commit: " + rollback];
  let body = [...commits, "- No earlier stable release, so there is nothing to compare with."].join("\n");
  // Without a previous tag GitHub picks one itself, possibly a Build pre-release, so the first release asks for no notes.
  if (latest !== undefined) {
    const generated = command(["api", "--method", "POST", "--jq", ".body", "-f", "tag_name=" + tag, "-f", "target_commitish=" + target,
      "-f", "previous_tag_name=" + latest, apiRoot + "/releases/generate-notes"]).trim();
    if (!generated) throw new Error("GitHub returned empty release notes");
    const compare = { label: latest + "..." + tag, url: webRoot + "/compare/" + latest + "..." + tag };
    // GitHub's "New Contributors" lines name a pull request again, after its own line.
    const titles = new Map<number, string>();
    for (const line of generated.split("\n")) {
      const pull = pullLine.exec(line);
      if (pull && !titles.has(Number(pull[2]))) titles.set(Number(pull[2]), pull[1]!);
    }
    const pulls = [...titles].map(([number, title]) => ({ number, title }));
    const notes = pulls.length === 0 ? undefined : userNotes(pulls, { repository, webRoot, compare, command, report });
    body = notes === undefined
      ? [...commits, "- Previous release commit: " + base, "- Compare: " + compare.url, "", "## Changes", "", groupedNotes(generated)].join("\n")
      : [notes, [...commits, "- Previous release commit: " + base].join("\n")].join("\n\n");
  }
  // Downloaded before the tag is written, so a build with a bad or missing file leaves nothing behind.
  return withBuildFiles(target, command, files => {
    if (!pinned) command(["api", "--method", "POST", "-f", "ref=" + ref, "-f", "sha=" + target, apiRoot + "/git/refs"]);
    // With files, gh uploads them to a draft and publishes it last.
    command(["release", "create", tag, ...files.values(), "--repo", repository, "--target", target, "--verify-tag", "--latest", "--title", tag, "--notes-file", "-"], body);
    confirmFiles(tag, files, command);
    return confirmLatest(tag);
  });
}

export async function releasePublication(mode: string, exitCode: number, outcome: string | undefined, publish: () => string | Promise<string>): Promise<{ tag: string } | { error: string } | undefined> {
  if (mode !== "run" || exitCode !== 0 || outcome !== "DONE") return undefined;
  try { return { tag: await publish() }; }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

/** The deploy dispatches this run with a release tag, so an uncancelled skip of its page job means public downloads are off. */
export function releasePagesOutcome(workflowRun: string, view: string): "published" | "off" {
  const failure = "Pages publication did not pass in workflow " + workflowRun;
  let run: { conclusion?: unknown; jobs?: { name?: unknown; conclusion?: unknown }[] };
  try { run = JSON.parse(view) as typeof run; }
  catch (error) { throw new Error(failure, { cause: error }); }
  const page = run.jobs?.find(job => job.name === "page")?.conclusion;
  if (page === "success" && run.conclusion === "success") return "published";
  if (page === "skipped" && (run.conclusion === "skipped" || run.conclusion === "success")) return "off";
  throw new Error(failure);
}

export function dispatchReleasePages(tag: string, command: Command): string {
  const output = command(["api", "--method", "POST", "--input", "-", apiRoot + "/actions/workflows/build-archive.yml/dispatches"], JSON.stringify({
    ref: "main", inputs: { "release-tag": tag }, return_run_details: true,
  }));
  const response = JSON.parse(output.trim() || "null") as { workflow_run_id?: unknown } | null;
  const id = response?.workflow_run_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("GitHub did not return the Pages workflow run for " + tag);
  }
  return String(id);
}
