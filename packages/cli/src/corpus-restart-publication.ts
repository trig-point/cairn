import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

export type PublicationFileId = string | number;

export type CorpusPublication = Readonly<{
  releaseSlot: string; sourceSha: string; bundleName: string; entryDevice: PublicationFileId; entryInode: PublicationFileId; bundleDigest: string;
}>;

const STAMPED_BUNDLE = /^server-(.+)-\d{8}T\d{9}Z\.mjs$/u;

/** Read after the second rename of a swap: the slot spelling is stable; a swap changes the inode and the stamped bundle. */
export async function captureCorpusPublication(releaseSlot: string): Promise<CorpusPublication> {
  if (!isAbsolute(releaseSlot)) throw new Error("Release slot must be absolute");
  const slot = await lstat(releaseSlot, { bigint: true });
  if (!slot.isDirectory()) throw new Error("Release slot is not a directory");
  let target = await realpath(join(releaseSlot, "packages/mcp/dist/server.mjs"));
  if (basename(target) === "server.mjs") {
    const entry = await stat(target, { bigint: true });
    const matches: string[] = [];
    for (const name of await readdir(dirname(target))) {
      if (!STAMPED_BUNDLE.test(name)) continue;
      const candidate = join(dirname(target), name), identity = await lstat(candidate, { bigint: true });
      if (identity.isFile() && identity.dev === entry.dev && identity.ino === entry.ino) matches.push(candidate);
    }
    if (matches.length !== 1) throw new Error("Server entry does not resolve to a stamped bundle in the release slot");
    target = matches[0]!;
  }
  const stamped = STAMPED_BUNDLE.exec(basename(target));
  if (dirname(target) !== join(await realpath(releaseSlot), "packages/mcp/dist") || stamped === null) {
    throw new Error("Server entry does not resolve to a stamped bundle in the release slot");
  }
  return { releaseSlot, sourceSha: stamped[1]!, bundleName: basename(target), entryDevice: slot.dev.toString(), entryInode: slot.ino.toString(),
    bundleDigest: createHash("sha256").update(await readFile(target)).digest("hex") };
}

function sameFileId(left: PublicationFileId, right: PublicationFileId): boolean {
  if (typeof left === "string" && typeof right === "string") return left === right;
  // Legacy receipts saved rounded numbers; compare them against Number(exact) so an unchanged folder stays accepted.
  return Number(left) === Number(right);
}

const TEXT_FIELDS = ["releaseSlot", "sourceSha", "bundleName", "bundleDigest"] as const;

export function samePublication(left: CorpusPublication, right: CorpusPublication): boolean {
  return TEXT_FIELDS.every(key => left[key] === right[key])
    && sameFileId(left.entryDevice, right.entryDevice)
    && sameFileId(left.entryInode, right.entryInode);
}
