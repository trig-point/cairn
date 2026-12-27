import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPOSITORY, archiveName, buildPlace, publicKeys } from "../../../scripts/archive-names.mts";
import { stableReleases } from "../../../scripts/deploy-release.mts";
import { fetchPublishedFile, publishedDigest, type PublishedBuild } from "./install-download.mts";

type Runner = (program: string, args: string[]) => Promise<string>;
type Asset = { name: string; digest?: string | null; state?: string };
type ListedRelease = { tag_name: string; target_commitish: string; assets?: Asset[] };
/** `passedOver` names each newer release that was not taken, with the reason. */
export type PreviousRelease = { tag: string; commit: string; digest: string; passedOver: string[] };
export type PreviousInstall = { release: PreviousRelease; head: string; remainingRunning?: string[] };
export const previousReceipt = "previous-release.json";

export function previousReleaseMode(env = process.env): boolean {
  const mode = env.CAIRN_INSTALL_MODE;
  if (mode && mode !== "current" && mode !== "previous-release") throw new Error(`Unknown install mode: ${mode}`);
  return mode === "previous-release";
}

/** The newest public release below the candidate: lower than the candidate's own version if it has one, and part of its history. */
async function newestReleaseBefore(candidate: string, request: Runner): Promise<ListedRelease & { passedOver: string[] }> {
  const releases = stableReleases<ListedRelease>(await request("gh", ["api", "--paginate", "--slurp", `repos/${REPOSITORY}/releases?per_page=100`]));
  const own = releases.findLastIndex(release => release.target_commitish === candidate);
  const passedOver = releases.slice(0, own + 1).map((release, index) => `${release.tag_name} ${index === own ? "is the candidate" : "is above the candidate's version"}`);
  for (const release of releases.slice(own + 1)) {
    if (!/^[0-9a-f]{40}$/u.test(release.target_commitish)) throw new Error(`previous-release: ${release.tag_name} names no commit`);
    const status = await request("gh", ["api", "--jq", ".status", `repos/${REPOSITORY}/compare/${release.target_commitish}...${candidate}`]);
    if (status.trim() === "ahead") return { ...release, passedOver };
    passedOver.push(`${release.tag_name} is not in the candidate's history`);
  }
  throw new Error([`previous-release: no public release is older than ${candidate}`, ...passedOver].join("; "));
}

/** Refused unless the release's archive, its checksum file and the checksum the installer will read name one digest. */
export async function selectPreviousRelease(candidate: PublishedBuild, request: Runner, fetchFile: typeof fetch = fetch): Promise<PreviousRelease> {
  const { tag_name: tag, target_commitish: commit, assets = [], passedOver } = await newestReleaseBefore(candidate.build, request);
  const archive = archiveName(commit), checksum = `${archive}.sha256`;
  try {
    const digest = publishedDigest(`${(await request("gh", ["release", "download", tag, "--repo", REPOSITORY, "--pattern", checksum, "--output", "-"])).trim()}\n`, archive, `${tag}/${checksum}`);
    const listed = assets.find(asset => asset.name === archive);
    if (listed?.state !== "uploaded" || listed.digest !== `sha256:${digest}`) throw new Error(`GitHub lists another digest for ${archive}`);
    const url = `${candidate.downloads}/${publicKeys(commit, buildPlace(candidate.downloads, commit)).checksum}`;
    const installed = await fetchPublishedFile(url, fetchFile);
    if (!installed.ok) throw new Error(`${url} answered HTTP ${installed.status}`);
    if (publishedDigest(await installed.text(), archive, url) !== digest) throw new Error(`${url} names another digest`);
    return { tag, commit, digest, passedOver };
  } catch (error) { throw new Error(`previous-release: cannot verify ${tag}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
}

export async function choosePreviousInstall(candidate: PublishedBuild, request: Runner): Promise<PreviousInstall> {
  const release = await selectPreviousRelease(candidate, request);
  console.log(`Previous release: ${[`${release.tag} (${release.commit}), the newest one older than ${candidate.build}`, ...release.passedOver].join("; ")}`);
  return { release, head: candidate.build };
}

export async function savePreviousReceipt(directory: string, installed: PreviousInstall, outcomes?: Record<string, string>): Promise<void> {
  await writeFile(join(directory, previousReceipt), `${JSON.stringify({ installHead: installed.release.commit, uninstallHead: installed.head, ...installed, outcomes }, null, 2)}\n`, { mode: 0o600 });
}
