// The build archive's names, checksum line and public keys, shared by the publisher and the bootstrap.
// The bootstrap runs from a source ZIP with no node_modules, so this file imports only Node built-ins and config-values.ts.
import { createHash } from "node:crypto";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";

export const TAG_PREFIX = "build-";
/** The one GitHub pre-release that holds every build's files. */
export const BUILDS_TAG = "builds";
/** A tag on a commit whose build a deploy is testing. The clean-up keeps that build. */
export const NIGHTLY_TAG_PREFIX = "nightly-";
/** The repository every build comes from. */
export const REPOSITORY = "trig-point/cairn";
/** The private repository Install runs are dispatched in and read from. */
export const INSTALL_REPOSITORY = "trig-point/cairn-install-ops";
/** The base under which public GitHub Releases serve each release's files, as `<tag>/<file>`. */
export const RELEASE_DOWNLOADS = `${GITHUB_WEB_ORIGIN}/${REPOSITORY}/releases/download`;

/** True for a GitHub `owner/name` repository. */
export function isRepositoryName(repository: string): boolean {
  return /^[a-z\d]+(?:-[a-z\d]+)*\/(?!\.{1,2}$)[a-z\d_.-]+$/iu.test(repository) && repository === repository.trim();
}

export function archiveName(commit: string): string {
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error(`Not a full commit SHA: ${commit}`);
  return `cairn-${commit}.tar.gz`;
}

export function bootstrapName(commit: string): string {
  return archiveName(commit).replace("cairn-", "cairn-bootstrap-");
}

/** The `sha256sum` line for an archive's bytes. */
export function checksumLine(bytes: Uint8Array, name: string): string {
  return `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`;
}

/**
 * The folders under a download base that may hold a build, in the order to try them. A build is whole in one of them.
 * On GitHub, builds from before the shared pre-release keep a release of their own; the downloads host has one folder per build.
 */
export function buildPlaces(downloads: string, commit: string): [string, ...string[]] {
  const own = `${TAG_PREFIX}${commit}`;
  return downloads.startsWith(`${GITHUB_WEB_ORIGIN}/`) ? [BUILDS_TAG, own] : [own];
}

export function publicKeys(commit: string, place = `${TAG_PREFIX}${commit}`): { archive: string; checksum: string } {
  const name = archiveName(commit);
  return { archive: `${place}/${name}`, checksum: `${place}/${name}.sha256` };
}

export function bootstrapKeys(commit: string, place = `${TAG_PREFIX}${commit}`): { archive: string; checksum: string } {
  const name = bootstrapName(commit);
  return { archive: `${place}/${name}`, checksum: `${place}/${name}.sha256` };
}

/** The address of a build's bootstrap under a download base, in the first place that holds new builds. */
export function bootstrapUrl(downloads: string, commit: string): string {
  return `${downloads}/${bootstrapKeys(commit, buildPlaces(downloads, commit)[0]).archive}`;
}

/** Where a build's bootstrap and archive are downloaded from: the downloads host when set, else GitHub Releases. */
export function bootstrapDownloads(environment: NodeJS.ProcessEnv): { url: string; source: string } {
  const repository = environment.GITHUB_REPOSITORY ?? REPOSITORY;
  if (!isRepositoryName(repository)) {
    throw new Error("GITHUB_REPOSITORY must be owner/name");
  }
  const host = environment.CAIRN_DOWNLOADS_HOST;
  if (host) return { url: `https://${host}`, source: host };
  return { url: `${GITHUB_WEB_ORIGIN}/${repository}/releases/download`, source: `GitHub Releases for ${repository}` };
}
