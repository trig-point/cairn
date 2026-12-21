import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { access, lstat, open, readFile, realpath } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { BootstrapTemplate } from "@cairn/corpus-core";

export class OlderCorpusRecordError extends Error {
  readonly root: string;
  constructor(root: string) { super("CORPUS_OLDER_INSTALL"); this.root = root; }
}

export function isOlderCorpusRecord(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.version === 1 || record.version === 2;
}

export type CorpusPhase = "preparation" | "prepared" | "push" | "confirmed" | "moved" | "config" | "complete";
export type CorpusPending = {
  version: 1 | 2; writeLockInitialized?: boolean; completed: boolean; phase: CorpusPhase; nodeId: string; remote: string;
  root: string; temporary: string; device: string; inode: string;
  template: BootstrapTemplate; commit: string | null; tree: string | null;
};
export type LocalCorpusPending = Omit<CorpusPending, "version" | "remote" | "commit" | "tree" | "writeLockInitialized"> & {
  version: 3; writeLockInitialized: boolean;
};
const KEYS = ["version", "completed", "phase", "nodeId", "remote", "root", "temporary", "device", "inode", "template", "commit", "tree"];
const LOCAL_KEYS = ["version", "completed", "phase", "nodeId", "root", "temporary", "device", "inode", "template", "writeLockInitialized"];
const PHASES: readonly CorpusPhase[] = ["preparation", "prepared", "push", "confirmed", "moved", "config", "complete"];

export function parsePendingRecordShape(value: unknown, local: boolean): CorpusPending | LocalCorpusPending {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("CORPUS_PENDING_INVALID");
  const record = value as Record<string, unknown>;
  if (local ? record.version !== 3 : record.version !== 1 && record.version !== 2) throw new Error("CORPUS_PENDING_INVALID: version");
  const keys = local ? LOCAL_KEYS
    : record.version === 2 ? [...KEYS, "writeLockInitialized"] : KEYS;
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) throw new Error("CORPUS_PENDING_INVALID: fields");
  if ((record.version !== 1 && typeof record.writeLockInitialized !== "boolean") || typeof record.completed !== "boolean" || !PHASES.includes(record.phase as CorpusPhase)) throw new Error("CORPUS_PENDING_INVALID: state");
  for (const key of local ? ["nodeId", "root", "temporary", "device", "inode"] : ["nodeId", "remote", "root", "temporary", "device", "inode"]) {
    if (typeof record[key] !== "string" || record[key].length === 0 || record[key].includes("\0")) throw new Error("CORPUS_PENDING_INVALID: identity");
  }
  if (!isAbsolute(record.root as string) || !isAbsolute(record.temporary as string) || record.root === record.temporary) throw new Error("CORPUS_PENDING_INVALID: paths");
  const stored = record.template as BootstrapTemplate | null;
  if (stored === null || typeof stored !== "object" || stored.version !== 1 || typeof stored.digest !== "string" || !/^[a-f0-9]{64}$/u.test(stored.digest) || !Array.isArray(stored.files)
    || stored.files.length === 0 || stored.files.some((file: unknown) => {
      if (typeof file !== "object" || file === null) return true;
      const entry = file as Record<string, unknown>;
      return typeof entry.path !== "string" || typeof entry.text !== "string" || entry.mode !== "100644";
    })) throw new Error("CORPUS_PENDING_INVALID: template");
  if (local) { validateLocalInitialization(record); return record as LocalCorpusPending; }
  return validateRemotePending(record);
}

function validateRemotePending(record: Record<string, unknown>): CorpusPending {
  for (const key of ["commit", "tree"]) {
    if (record[key] !== null && (typeof record[key] !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(record[key]))) throw new Error("CORPUS_PENDING_INVALID: object");
  }
  if ((record.commit === null) !== (record.tree === null) || (record.phase !== "preparation" && record.commit === null)
    || (record.completed !== (record.phase === "complete"))) throw new Error("CORPUS_PENDING_INVALID: completion");
  validateVersion2Initialization(record);
  return record as CorpusPending;
}

function validateLocalInitialization(record: Record<string, unknown>): void {
  if (!["preparation", "moved", "config", "complete"].includes(record.phase as string)
    || record.completed !== (record.phase === "complete") || (record.completed && !record.writeLockInitialized)
    || (record.writeLockInitialized && !["config", "complete"].includes(record.phase as string))) throw new Error("CORPUS_PENDING_INVALID: completion");
}

function validateVersion2Initialization(record: Record<string, unknown>): void {
  if (record.version === 2 && ((record.completed && !record.writeLockInitialized)
    || (record.writeLockInitialized && record.commit === null))) throw new Error("CORPUS_PENDING_INVALID: initialization");
}

export async function refuseOlderInstall(error: unknown, path: string): Promise<never> {
  if (!(error instanceof OlderCorpusRecordError)) throw error;
  const left = [path];
  try { await lstat(error.root); left.push(error.root); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
  throw new Error(`CORPUS_OLDER_INSTALL: an older install left ${left.join(" and ")}; move ${left.length > 1 ? "them" : "it"} away and rerun setup`);
}

export type InstalledLegacyCorpus = Readonly<{
  record: CorpusPending; receiptText: string; root: string; configText: string; publisherText: string;
}>;
export type LegacySetup = Readonly<{ expected: InstalledLegacyCorpus | undefined }>;
type Descriptor = { owner: string; user: string; elevated?: boolean; daclPresent: boolean; daclNull: boolean; readable: boolean; entries: readonly { type: number; flags: number; sid: string; mask: number }[] };
export type WindowsCorpusDescriptorReading = { kind: "read"; descriptor: Descriptor } | { kind: "unreadable" | "not-regular" };

/**
 * The access-list half of corpus file privacy: grants only to this user, SYSTEM and Administrators, and with
 * `requireAllowOnly` no deny entries. The owner half is the caller's; this module stays free of package imports.
 */
export function windowsCorpusAccessIsPrivate(descriptor: Descriptor, requireAllowOnly: boolean): boolean {
  const allowed = new Set([descriptor.user, "S-1-5-18", "S-1-5-32-544"]);
  return descriptor.daclPresent && !descriptor.daclNull && descriptor.readable
    && descriptor.entries.every(entry => (entry.type === 0 || (!requireAllowOnly && entry.type === 1)) && (entry.flags & ~0x17) === 0
      && (entry.type === 1 || allowed.has(entry.sid)));
}

/** A legacy corpus file: owned by this user under any token, never by Administrators, and granting allow entries only. */
export function legacyCorpusFileIsPrivate(reading: WindowsCorpusDescriptorReading): boolean {
  return reading.kind === "read" && reading.descriptor.owner === reading.descriptor.user && windowsCorpusAccessIsPrivate(reading.descriptor, true);
}

async function effectiveLegacyEnvironment(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<NodeJS.ProcessEnv> {
  if (platform !== "win32") return environment;
  const homes = [environment.HOME, environment.USERPROFILE].filter((home): home is string => home !== undefined);
  if (homes.length === 0) return environment;
  const paths = await Promise.all(homes.map(async home => {
    if (!isAbsolute(home)) throw new Error(LEGACY_CORPUS_CHANGED);
    const path = await realpath(home);
    if (!(await lstat(path)).isDirectory()) throw new Error(LEGACY_CORPUS_CHANGED);
    return path;
  }));
  const home = paths[0]!;
  if (paths.some(path => path.toLowerCase() !== home.toLowerCase())) throw new Error(LEGACY_CORPUS_CHANGED);
  return { ...environment, HOME: home, USERPROFILE: home };
}

export const LEGACY_CORPUS_CHANGED = "CORPUS_LEGACY_MISMATCH: Cannot verify the installed corpus.";

const execHostname = promisify(execFile);

export async function legacyCorpusHostname(platform: NodeJS.Platform): Promise<string | undefined> {
  const fallback = hostname().split(".")[0];
  return platform === "win32" ? fallback
    : await execHostname("hostname", ["-s"], { encoding: "utf8", timeout: 5000, windowsHide: true })
      .then(result => result.stdout.trim() || fallback, () => fallback);
}

async function requireLegacyCorpusProtection(proof: InstalledLegacyCorpus, platform: NodeJS.Platform, planUnchanged: (root: string) => Promise<boolean>): Promise<void> {
  const observed = await legacyCorpusHostname(platform);
  if (object(object(JSON.parse(proof.publisherText)).canonical).host !== observed || !await planUnchanged(proof.root)) throw new Error(LEGACY_CORPUS_CHANGED);
}

export function requireLegacySelection<Selection extends { role: string; nodeId: string }>(proof: InstalledLegacyCorpus | undefined, selection: Selection): Selection {
  if (proof !== undefined && (selection.role !== "host" || selection.nodeId !== proof.record.nodeId)) throw new Error(LEGACY_CORPUS_CHANGED);
  return selection;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(LEGACY_CORPUS_CHANGED);
  return value as Record<string, unknown>;
}

async function protectedText(path: string): Promise<string> {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile()) throw new Error(LEGACY_CORPUS_CHANGED);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const metadata = await file.stat({ bigint: true });
    if (!metadata.isFile() || metadata.dev !== before.dev || metadata.ino !== before.ino
      || (process.getuid !== undefined && (metadata.uid !== BigInt(process.getuid()) || (metadata.mode & 0o077n) !== 0n))) {
      throw new Error(LEGACY_CORPUS_CHANGED);
    }
    return await file.readFile("utf8");
  } finally { await file.close(); }
}

export async function verifyLegacyCorpusRoot(record: CorpusPending, configRoot: unknown, publisherRoot: unknown, checkOnly = false): Promise<string> {
  const metadata = await lstat(record.root, { bigint: true });
  if (!metadata.isDirectory() || (!checkOnly && (String(metadata.dev) !== record.device || String(metadata.ino) !== record.inode))
    || (process.getuid !== undefined && metadata.uid !== BigInt(process.getuid()))) throw new Error(LEGACY_CORPUS_CHANGED);
  const root = await realpath(record.root);
  for (const configured of [configRoot, publisherRoot]) {
    if (typeof configured !== "string" || !isAbsolute(configured) || await realpath(configured) !== root) throw new Error(LEGACY_CORPUS_CHANGED);
  }
  return root;
}

function positive(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value > 0; }

async function readInstalledLegacyCorpus(record: CorpusPending, receiptText: string, path: string, home: string | undefined, environment: NodeJS.ProcessEnv, checkPlatform?: NodeJS.Platform): Promise<InstalledLegacyCorpus> {
  if (!record.completed || record.phase !== "complete" || home === undefined || !isAbsolute(home)) throw new Error(LEGACY_CORPUS_CHANGED);
  const configHome = environment.XDG_CONFIG_HOME || join(home, ".config");
  if (!isAbsolute(configHome)) throw new Error(LEGACY_CORPUS_CHANGED);
  if (await protectedText(path) !== receiptText) throw new Error(LEGACY_CORPUS_CHANGED);
  const configText = await protectedText(join(configHome, "cairn", "config.json"));
  const publisherText = await protectedText(join(home, ".config", "aidb-corpus", "config.json"));
  const config = object(JSON.parse(configText));
  const corpus = object(config.corpus);
  const uplink = object(object(object(config.sidecar).fleet).uplink);
  const publisher = object(JSON.parse(publisherText));
  const canonical = object(publisher.canonical);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(record.nodeId) || object(config.daemon).nodeId !== record.nodeId
    || corpus.canonicalNodeId !== record.nodeId || typeof uplink.bindHost !== "string" || uplink.bindHost.length === 0
    || !positive(uplink.port) || !Number.isInteger(uplink.port) || uplink.port > 65535
    || typeof canonical.host !== "string" || canonical.host.length === 0
    || typeof publisher.corpusHome !== "string" || !isAbsolute(publisher.corpusHome)
    || !positive(publisher.fetchIntervalMinutes) || !positive(publisher.freshnessWindowMinutes)
    || (publisher.remoteUrl !== undefined && (typeof publisher.remoteUrl !== "string" || publisher.remoteUrl.length === 0))) throw new Error(LEGACY_CORPUS_CHANGED);
  try {
    const ownership = object(JSON.parse(await protectedText(join(dirname(path), "install-record.json"))));
    if (ownership.version !== 1 || ownership.member !== undefined || ownership.memberApplication !== undefined) throw new Error(LEGACY_CORPUS_CHANGED);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const root = await verifyLegacyCorpusRoot(record, corpus.authoringRoot, canonical.authoringRoot, checkPlatform !== undefined);
  if (checkPlatform !== undefined) {
    const observed = await legacyCorpusHostname(checkPlatform);
    const matches = checkPlatform === "win32" ? canonical.host.toLowerCase() === observed?.toLowerCase() : canonical.host === observed;
    if (!matches) throw new Error(LEGACY_CORPUS_CHANGED);
    await requireNonSnapshotRoot(root, publisher.corpusHome);
  }
  return { record, receiptText, root, configText, publisherText };
}

export async function checkOlderCorpusInstall(environment: NodeJS.ProcessEnv, expected?: InstalledLegacyCorpus, checkPlatform?: NodeJS.Platform): Promise<InstalledLegacyCorpus | undefined> {
  const home = environment.HOME || environment.USERPROFILE;
  const stateHome = environment.XDG_STATE_HOME || (home === undefined ? undefined : join(home, ".local", "state"));
  const path = stateHome === undefined || !isAbsolute(stateHome) ? undefined : join(stateHome, "cairn", "corpus-bootstrap.json");
  let legacy: { record: CorpusPending; text: string } | undefined;
  try {
    if (path !== undefined && (await lstat(path)).isFile()) {
      const text = await readFile(path, "utf8");
      const value: unknown = JSON.parse(text);
      if (isOlderCorpusRecord(value)) legacy = { record: parsePendingRecordShape(value, false) as CorpusPending, text };
    }
  } catch { legacy = undefined; }
  if (expected !== undefined && (legacy?.text !== expected.receiptText || path === undefined)) throw new Error(LEGACY_CORPUS_CHANGED);
  if (legacy === undefined || path === undefined) return undefined;
  try { return await readInstalledLegacyCorpus(legacy.record, legacy.text, path, home, environment, checkPlatform); }
  catch {
    if (expected !== undefined) throw new Error(LEGACY_CORPUS_CHANGED);
    if (checkPlatform !== undefined) throw new Error(`CORPUS_OLDER_INSTALL: verify ownership of ${legacy.record.root} (receipt: ${path})`);
    return refuseOlderInstall(new OlderCorpusRecordError(legacy.record.root), path);
  }
}

export async function recheckLegacyCorpus(environment: NodeJS.ProcessEnv, expected: InstalledLegacyCorpus | undefined): Promise<InstalledLegacyCorpus | undefined> {
  const current = await checkOlderCorpusInstall(environment, expected);
  if (expected === undefined && current !== undefined) throw new Error(LEGACY_CORPUS_CHANGED);
  return current;
}

async function requireNonSnapshotRoot(root: string, corpusHome: string): Promise<void> {
  const snapshots = join(corpusHome, "snapshots");
  const store = await realpath(snapshots).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return snapshots;
    throw error;
  });
  const offset = relative(store, root);
  if (offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset))) throw new Error(LEGACY_CORPUS_CHANGED);
  try { await lstat(join(root, ".snapshot.json")); throw new Error(LEGACY_CORPUS_CHANGED); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export async function validateLegacyCorpus(context: { environment: NodeJS.ProcessEnv; platform: NodeJS.Platform }, setup: LegacySetup,
  readDescriptor: ((path: string) => Promise<WindowsCorpusDescriptorReading>) | undefined, unchangedRoot: (root: string) => Promise<boolean>,
  readProtected?: (path: string) => Promise<string | undefined>) {
  const { platform } = context;
  const environment = setup.expected === undefined ? context.environment : await effectiveLegacyEnvironment(context.environment, platform);
  const proof = await recheckLegacyCorpus(environment, setup.expected);
  if (proof === undefined) return undefined;
  try {
    await checkLegacyEvidenceFiles(environment, platform, proof, readDescriptor, readProtected);
    await requireLegacyCorpusProtection(proof, platform, unchangedRoot);
    await requireNonSnapshotRoot(proof.root, (JSON.parse(proof.publisherText) as { corpusHome: string }).corpusHome);
    const current = await recheckLegacyCorpus(environment, proof);
    if (current?.configText !== proof.configText || current.publisherText !== proof.publisherText) throw new Error(LEGACY_CORPUS_CHANGED);
    return proof;
  } catch (error) { throw new Error(LEGACY_CORPUS_CHANGED, { cause: error }); }
}

async function checkLegacyEvidenceFiles(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform, proof: InstalledLegacyCorpus,
  readDescriptor: ((path: string) => Promise<WindowsCorpusDescriptorReading>) | undefined, readProtected: ((path: string) => Promise<string | undefined>) | undefined): Promise<void> {
  if (Object.keys(environment).some(key => key.startsWith("AIDB_") && environment[key] !== undefined)) throw new Error(LEGACY_CORPUS_CHANGED);
  const home = environment.HOME || environment.USERPROFILE!;
  if (readProtected !== undefined || (platform === "win32" && readDescriptor !== undefined)) {
    const state = environment.XDG_STATE_HOME || join(home, ".local", "state");
    const config = environment.XDG_CONFIG_HOME || join(home, ".config");
    for (const [path, expectedText] of [
      [join(state, "cairn", "corpus-bootstrap.json"), proof.receiptText],
      [join(config, "cairn", "config.json"), proof.configText],
      [join(home, ".config", "aidb-corpus", "config.json"), proof.publisherText],
    ] as const) {
      if (readProtected !== undefined) {
        if (await readProtected(path) !== expectedText) throw new Error(LEGACY_CORPUS_CHANGED);
      } else if (readDescriptor !== undefined) {
        if (!legacyCorpusFileIsPrivate(await readDescriptor(path))) throw new Error(LEGACY_CORPUS_CHANGED);
        await access(path, constants.R_OK);
      }
    }
  }
}
