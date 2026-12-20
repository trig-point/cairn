import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export type TaskHostWrite = Readonly<{
  /** False when an intact file was already there and this run wrote nothing. */
  created: boolean;
  /** Where a file with the wrong bytes was moved; siblings may still be running it. */
  alteredAside?: string;
}>;

export type TaskHostFiles = Readonly<{
  /** Writes the digest-named host file, or reuses an intact one. Never overwrites a name. */
  write(hostPath: string): Promise<TaskHostWrite>;
  /** Deletes a file this run created; a file a running task holds is kept and reported. */
  remove(hostPath: string): Promise<"removed" | "kept">;
  /** Digest-named host files in the directory whose bytes match the digest in their name, except `keep`. */
  candidates(directory: string, keep: string | undefined): Promise<readonly string[]>;
}>;

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

async function readIfPresent(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path); } catch (error) { if (missing(error)) return undefined; throw error; }
}

/**
 * A running image cannot be overwritten or deleted but can be hashed and renamed, so a name is written
 * once through a temp file in the same directory and never overwritten. A wrong file at the name is
 * renamed aside, which a running image allows, and the right bytes are written beside it.
 */
export function taskHostFiles(digest: string, bytes: () => Promise<Buffer>): TaskHostFiles {
  return {
    async write(hostPath) {
      const existing = await readIfPresent(hostPath);
      if (existing !== undefined && sha256(existing) === digest) return { created: false };
      // Everything is loaded, verified and staged before a wrong file is moved, so a failure leaves the name as it was.
      const content = await bytes();
      if (sha256(content) !== digest) throw new Error("the packaged task host does not match its pinned digest");
      await mkdir(dirname(hostPath), { recursive: true });
      const temp = `${hostPath}.tmp-${randomBytes(6).toString("hex")}`;
      try {
        const handle = await open(temp, "wx");
        try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
        if (sha256(await readFile(temp)) !== digest) throw new Error("the task host read back different bytes");
        let alteredAside: string | undefined;
        if (existing !== undefined) {
          alteredAside = `${hostPath}.altered-${new Date().toISOString().replaceAll(/[:.]/gu, "-")}`;
          await rename(hostPath, alteredAside);
        }
        const aside = alteredAside === undefined ? {} : { alteredAside };
        try { await rename(temp, hostPath); }
        catch (error) {
          // A sibling wrote the same name meanwhile; its file is fine only if it carries the right bytes.
          const sibling = await readIfPresent(hostPath);
          if (sibling !== undefined && sha256(sibling) === digest) return { created: false, ...aside };
          if (alteredAside !== undefined) await rename(alteredAside, hostPath).catch(() => undefined);
          throw error;
        }
        return { created: true, ...aside };
      } finally { await rm(temp, { force: true }); }
    },
    async candidates(directory, keep) {
      const named = /^cairn-task-host-([0-9a-f]{64})\.exe$/u;
      let entries: string[];
      try { entries = await readdir(directory); } catch (error) { if (missing(error)) return []; throw error; }
      const found: string[] = [];
      for (const entry of entries.sort()) {
        const digestInName = named.exec(entry)?.[1];
        const path = join(directory, entry);
        if (digestInName === undefined || (keep !== undefined && basename(keep).toLowerCase() === entry.toLowerCase())) continue;
        // A file whose bytes do not match its name is not one this code wrote, so it is never deleted.
        const content = await readIfPresent(path).catch(() => undefined);
        if (content !== undefined && sha256(content) === digestInName) found.push(path);
      }
      return found;
    },
    async remove(hostPath) {
      try { await rm(hostPath, { force: true }); return "removed"; }
      catch { return "kept"; }
    },
  };
}
