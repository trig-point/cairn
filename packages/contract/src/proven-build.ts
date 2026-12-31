// When a proof file counts. Shared by the publisher's scripts and the host, so relative imports only.
import { buildProofCommit, parseBuildProof, type BuildProof } from "./build-proof.ts";
import { archiveName, bootstrapName } from "./config-values.ts";

export type ReleaseFile = Readonly<{ id: number; name: string; state: string; digest: string | null; created_at: string; uploader: { login: string } | null; size?: number }>;

export function releaseFiles(release: unknown): ReleaseFile[] {
  const files = (release as { assets?: unknown } | null)?.assets;
  if (!Array.isArray(files) || !files.every(file => typeof (file as ReleaseFile | null)?.id === "number" && typeof (file as ReleaseFile).name === "string")) {
    throw new Error("GitHub's answer has no file list");
  }
  return files as ReleaseFile[];
}

export const releaseAssetSize = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** The count orders main's builds and belongs only to the stamped commit. */
export function commitCountOf(capabilities: string, build: string): number | null {
  const stamp = JSON.parse(capabilities) as { build?: unknown; commitCount?: unknown } | null;
  const count = stamp?.commitCount;
  return stamp?.build === build && typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : null;
}

/** A build's files in upload order: each checksum follows its archive, so a checksum never names a file that is not there. */
export function buildFileNames(commit: string): string[] {
  return [archiveName(commit), bootstrapName(commit)].flatMap(name => [name, `${name}.sha256`]);
}

export const uploadedBy = (files: readonly ReleaseFile[], author: string) =>
  files.filter(file => file.state === "uploaded" && file.uploader?.login === author);

/** The build's files that the list does not hold at all. */
export const absentBuildFiles = (files: readonly ReleaseFile[], commit: string) => buildFileNames(commit).filter(name => !files.some(file => file.name === name));

/** A proof with none of its build's files left. With only some missing the list may be incomplete, so it is not treated as one. */
export function isOrphanProof(file: ReleaseFile, files: readonly ReleaseFile[]): boolean {
  const commit = buildProofCommit(file.name);
  return commit !== undefined && absentBuildFiles(files, commit).length === buildFileNames(commit).length;
}

/** The downloaded proof of `file`, or a throw. `uploaded` holds only the job's own files and `digest` is that of the downloaded bytes. */
export function checkedProof(file: ReleaseFile, uploaded: readonly ReleaseFile[], text: string, digest: string): BuildProof {
  const commit = buildProofCommit(file.name);
  let proof: BuildProof | undefined;
  try { proof = parseBuildProof(JSON.parse(text)); }
  catch (error) { throw new Error(`Cannot read ${file.name}: ${(error as Error).message}`, { cause: error }); }
  if (commit === undefined || proof === undefined || file.digest !== digest) throw new Error(`Cannot read ${file.name}: it is not a valid proof`);
  const digestOf = (name: string) => uploaded.find(entry => entry.name === name)?.digest;
  if (proof.commit !== commit || digestOf(archiveName(commit)) !== `sha256:${proof.archiveSha256}` || digestOf(bootstrapName(commit)) !== `sha256:${proof.bootstrapSha256}`) {
    throw new Error(`${file.name} does not match the build's files`);
  }
  return proof;
}
