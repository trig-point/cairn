// The build archive's names, checksum line and public keys, shared by the publisher and the bootstrap.
// The bootstrap runs from a source ZIP with no node_modules, so this file imports only Node built-ins.
import { createHash } from "node:crypto";

export const TAG_PREFIX = "build-";
export const REPOSITORY = "trig-point/cairn";
/**
 * Where public GitHub Releases serve each build's files, under the same `build-<sha>/<file>` keys as the downloads host.
 * The origin restates GITHUB_WEB_ORIGIN (packages/contract/src/config-values.ts) because this file imports only built-ins.
 */
export const RELEASE_DOWNLOADS = `https://github.com/${REPOSITORY}/releases/download`;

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
