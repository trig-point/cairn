import { createHash } from "node:crypto";
import { lstat, opendir, readFile, readdir, realpath, rename, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";

export function windowsAttemptDirectory(accountHome: string, run: string, pathJoin = join): string {
  if (!/^[1-9][0-9]*-[1-9][0-9]*(?:-previous-release)?$/u.test(run)) throw new Error("Invalid Windows install attempt");
  return pathJoin(accountHome, `.cairn-nightly-windows-${run}${process.env.CAIRN_PRODUCT_PAIR === "windows-host" ? "-pair" : ""}`);
}

export function windowsHarnessDirectory(accountHome: string, run: string, pathJoin = join): string {
  return pathJoin(windowsAttemptDirectory(accountHome, run, pathJoin), "harness");
}

export const windowsEvidenceStaging = (temp: string, run: string): string => join(temp, `cairn-evidence-staging-${run}`);

export function windowsProductState(accountHome: string): string {
  return join(accountHome, ".local", "state", "cairn");
}

const corpusRecord = "corpus-bootstrap.json";
const corpusProofFiles = new Set([corpusRecord, "corpus-bootstrap-known-hosts", "corpus-write-lock.db",
  "corpus-write-lock.db-wal", "corpus-write-lock.db-shm", "corpus-write-lock.db-journal"]);

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
};
const stat = (path: string) => lstat(path, { bigint: true }).catch(missing);
const samePath = (left: string, right: string) => process.platform === "win32"
  ? win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase()
  : left === right;

function isRetainedCorpusRecord(value: unknown, previousRemote: string | undefined): value is { root: string; temporary: string; nodeId: string; device: string; inode: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const phase = record.phase;
  const legacy = previousRemote !== undefined && record.version === 2 && record.remote === previousRemote;
  const localPhase = phase === "preparation" || phase === "moved" || phase === "config" || phase === "complete";
  return (legacy || previousRemote === undefined && record.version === 3) && (localPhase || legacy && phase === "confirmed")
    && record.completed === (phase === "complete") && typeof record.writeLockInitialized === "boolean"
    && (phase !== "complete" || record.writeLockInitialized)
    && (phase === "config" || phase === "complete" || !record.writeLockInitialized)
    && (!legacy || (phase === "preparation" && record.commit === null && record.tree === null)
      || [record.commit, record.tree].every(id => typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(id)))
    && typeof record.root === "string" && isAbsolute(record.root)
    && typeof record.temporary === "string" && isAbsolute(record.temporary) && record.temporary !== record.root
    && typeof record.nodeId === "string" && typeof record.device === "string" && typeof record.inode === "string"
    && hasCorpusTemplate(record.template);
}

function hasCorpusTemplate(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const template = value as Record<string, unknown>;
  return template.version === 1 && typeof template.digest === "string" && /^[a-f0-9]{64}$/u.test(template.digest)
    && Array.isArray(template.files) && template.files.length > 0 && template.files.every((file: unknown) =>
      file !== null && typeof file === "object" && "path" in file && typeof file.path === "string"
      && "text" in file && typeof file.text === "string" && "mode" in file && file.mode === "100644")
    && template.digest === createHash("sha256").update(JSON.stringify(template.files)).digest("hex");
}

type ArchiveOptions = Readonly<{
  previousRemote?: string | undefined;
  protect?: typeof import("./install-access.mts").protectWindowsProof;
  releasedAttempt?: { corpusVerified(): void };
}>;

async function ordinaryRetainedFile(path: string, device: bigint): Promise<boolean> {
  const entry = await stat(path);
  return entry?.dev === device && entry.isFile() && entry.nlink === 1n && samePath(await realpath(path), path);
}

async function ordinaryRetainedTree(root: string, device: bigint): Promise<boolean> {
  const pending = [root];
  for (const path of pending) {
    const entry = await stat(path);
    if (entry?.dev !== device || entry.isSymbolicLink() || !samePath(await realpath(path), path)) return false;
    if (entry.isFile() && entry.nlink === 1n) continue;
    if (!entry.isDirectory()) return false;
    for await (const child of await opendir(path)) {
      if (pending.length >= 1024) return false;
      pending.push(join(path, child.name));
    }
  }
  return true;
}

async function retainedCorpusKeys(path: string, key: string, device: bigint): Promise<string[] | undefined> {
  if (!samePath(await realpath(path), path)) return undefined;
  const files = await readdir(path, { withFileTypes: true });
  for (const file of files) {
    if (!file.isFile() || (file.name !== key && file.name !== `${key}.pub`) || !await ordinaryRetainedFile(join(path, file.name), device)) return undefined;
  }
  return files.map(file => file.name);
}

async function retainedStateEntries(source: string, key: string, device: bigint) {
  const proof = [{ path: source, directory: true }];
  let unrecordedEntries = 0;
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(source, entry.name);
    if (entry.isFile() && corpusProofFiles.has(entry.name) && await ordinaryRetainedFile(path, device)) {
      proof.push({ path, directory: false });
      continue;
    }
    if (entry.name === "keys" && entry.isDirectory()) {
      const keys = await retainedCorpusKeys(path, key, device);
      if (keys !== undefined) {
        proof.push({ path, directory: true }, ...keys.map(file => ({ path: join(path, file), directory: false })));
        continue;
      }
    }
    if (entry.name === "keys" || corpusProofFiles.has(entry.name) || !await ordinaryRetainedTree(path, device)) {
      throw new Error("Unsafe Windows product state after uninstall");
    }
    unrecordedEntries += 1;
  }
  return { entries, proof, unrecordedEntries };
}

export async function archiveWindowsCorpusState(accountHome: string, run: string, node: string, initiallyAbsent: boolean, options: ArchiveOptions = {}): Promise<false | { unrecordedEntries: number }> {
  const source = windowsProductState(accountHome);
  const sourceInfo = await stat(source);
  if (sourceInfo === undefined) return false;
  if (!initiallyAbsent || !sourceInfo.isDirectory() || sourceInfo.isSymbolicLink() || !samePath(await realpath(source), source)) {
    throw new Error("Retained Windows corpus state ownership is unconfirmed");
  }

  const { entries, proof, unrecordedEntries } = await retainedStateEntries(source, `cairn-${node}-corpus`, sourceInfo.dev);
  if (entries.length === 0 && options.releasedAttempt === undefined) { await rmdir(source); return false; }
  if (!entries.some(entry => entry.name === corpusRecord)) throw new Error("Retained Windows corpus state has no ownership record");
  const authoring = join(windowsAttemptDirectory(accountHome, run), "authoring");
  let record: unknown;
  try { record = JSON.parse(await readFile(join(source, corpusRecord), "utf8")); }
  catch { throw new Error("Retained Windows corpus record is unreadable"); }
  const identity = await stat(authoring);
  if (!isRetainedCorpusRecord(record, options.previousRemote) || !samePath(record.root, authoring) || record.nodeId !== node
    || !samePath(dirname(record.temporary), dirname(authoring)) || !basename(record.temporary).startsWith(".cairn-corpus-")
    || !identity?.isDirectory() || identity.isSymbolicLink() || !samePath(await realpath(authoring), authoring)
    || record.device !== String(identity.dev) || record.inode !== String(identity.ino)) {
    throw new Error("Retained Windows corpus record does not identify this attempt");
  }
  options.releasedAttempt?.corpusVerified();

  const harness = windowsHarnessDirectory(accountHome, run);
  const destination = join(harness, "retained-product-state");
  const parent = await stat(harness);
  if (!parent?.isDirectory() || parent.isSymbolicLink() || parent.dev !== sourceInfo.dev
    || !samePath(await realpath(harness), harness) || await stat(destination) !== undefined) {
    throw new Error("Windows corpus archive destination is unavailable");
  }
  if (options.releasedAttempt === undefined) {
    const protect = options.protect ?? (await import("./install-access.mts")).protectWindowsProof;
    for (const entry of proof) await protect(entry.path, entry.directory);
  }
  await rename(source, destination);
  const moved = await stat(destination);
  if (await stat(source) !== undefined || moved?.ino !== sourceInfo.ino || moved.dev !== sourceInfo.dev) {
    throw new Error("Windows corpus archive was not verified");
  }
  return { unrecordedEntries };
}
