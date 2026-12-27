// When a proof file counts. Shared by the publisher's scripts and the host, so relative imports only.
import { buildProofCommit, parseBuildProof, type BuildProof } from "./build-proof.ts";
import { archiveName, bootstrapName } from "./config-values.ts";

export type ReleaseFile = Readonly<{ id: number; name: string; state: string; digest: string | null; created_at: string; uploader: { login: string } | null }>;

/** A build's files in upload order: each checksum follows its archive, so a checksum never names a file that is not there. */
export function buildFileNames(commit: string): string[] {
  return [archiveName(commit), bootstrapName(commit)].flatMap(name => [name, `${name}.sha256`]);
}

export const uploadedBy = (files: readonly ReleaseFile[], author: string) =>
  files.filter(file => file.state === "uploaded" && file.uploader?.login === author);

/** A proof whose build has lost a file, left when a build is deleted while it is being proven. It proves nothing. */
export function isOrphanProof(file: ReleaseFile, files: readonly ReleaseFile[]): boolean {
  const commit = buildProofCommit(file.name), names = new Set(files.map(entry => entry.name));
  return commit !== undefined && buildFileNames(commit).some(name => !names.has(name));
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
