import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPOSITORY, archiveName, buildPlace, publicKeys } from "../../../scripts/archive-names.mts";
import { COMPARISONS } from "../../../scripts/build-release-rules.mts";
import { stableReleases } from "../../../scripts/deploy-release.mts";
import { fetchPublishedFile, publishedBuild, publishedDigest, type PublishedBuild } from "./install-download.mts";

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

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const cannotVerify = (tag: string, passedOver: readonly string[], cause: unknown) =>
  new Error([`previous-release: cannot verify ${tag}: ${reason(cause)}`, ...passedOver].join("; "), { cause });

/** Any answer that GitHub's compare doesn't define stops the run; it must not read as "not in the history". */
async function contains(candidate: string, commit: string, request: Runner): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error("it names no commit");
  const status = (await request("gh", ["api", "--jq", ".status", `repos/${REPOSITORY}/compare/${commit}...${candidate}`])).trim();
  if (!(COMPARISONS as readonly string[]).includes(status)) throw new Error(`GitHub compare returned an unknown status: ${status}`);
  return status === "ahead";
}

/** The newest public release below the candidate: lower than the candidate's own version if it has one, and part of its history. */
async function newestReleaseBefore(candidate: string, request: Runner): Promise<ListedRelease & { passedOver: string[] }> {
  const list = await request("gh", ["api", "--paginate", "--slurp", `repos/${REPOSITORY}/releases?per_page=100`])
    .catch((error: unknown) => { throw new Error(`previous-release: cannot read the public releases: ${reason(error)}`, { cause: error }); });
  const releases = stableReleases<ListedRelease>(list);
  const own = releases.findLastIndex(release => release.target_commitish === candidate);
  const passedOver = releases.slice(0, own + 1).map((release, index) => `${release.tag_name} ${index === own ? "is the candidate" : "is above the candidate's version"}`);
  for (const release of releases.slice(own + 1)) {
    const older = await contains(candidate, release.target_commitish, request).catch((error: unknown) => { throw cannotVerify(release.tag_name, passedOver, error); });
    if (older) return { ...release, passedOver };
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
  } catch (error) { throw cannotVerify(tag, passedOver, error); }
}

export async function choosePreviousInstall(candidate: PublishedBuild, request: Runner, fetchFile: typeof fetch = fetch): Promise<PreviousInstall> {
  const release = await selectPreviousRelease(candidate, request, fetchFile);
  console.log(`Previous release: ${[`${release.tag} (${release.commit}), the newest one older than ${candidate.build}`, ...release.passedOver].join("; ")}`);
  return { release, head: candidate.build };
}

/** What uninstalls Cairn: the installed launcher, but the candidate's own CLI after a previous release or without a launcher. */
export function uninstallEntry(previous: PreviousInstall | undefined, launcher: string, environment = process.env): { launcher: string } | { candidate: PublishedBuild } {
  return !previous && existsSync(launcher) ? { launcher } : { candidate: publishedBuild(environment) };
}

export async function savePreviousReceipt(directory: string, installed: PreviousInstall, outcomes?: Record<string, string>): Promise<void> {
  await writeFile(join(directory, previousReceipt), `${JSON.stringify({ installHead: installed.release.commit, uninstallHead: installed.head, ...installed, outcomes }, null, 2)}\n`, { mode: 0o600 });
}
