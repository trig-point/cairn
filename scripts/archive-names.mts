// The build archive's names, checksum line and public keys, shared by the publisher and the bootstrap.
// The bootstrap runs from a source ZIP with no node_modules, so this file imports only Node built-ins and config-values.ts.
import { createHash } from "node:crypto";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";

export const TAG_PREFIX = "build-";
/** The repository every build comes from. */
export const REPOSITORY = "trig-point/cairn";
/** The private repository Install runs are dispatched in and read from. */
export const INSTALL_REPOSITORY = "trig-point/cairn-install-ops";
/** Where public GitHub Releases serve each build's files, under the same `build-<sha>/<file>` keys as the downloads host. */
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

export function publicKeys(commit: string): { archive: string; checksum: string } {
  const name = archiveName(commit);
  return { archive: `${TAG_PREFIX}${commit}/${name}`, checksum: `${TAG_PREFIX}${commit}/${name}.sha256` };
}

export function bootstrapKeys(commit: string): { archive: string; checksum: string } {
  const name = bootstrapName(commit);
  return { archive: `${TAG_PREFIX}${commit}/${name}`, checksum: `${TAG_PREFIX}${commit}/${name}.sha256` };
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
