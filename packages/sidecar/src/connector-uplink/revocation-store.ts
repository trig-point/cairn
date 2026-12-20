import { parseRevocationDocument, REVOCATION_STATE_VERSION, supportsRevocationStateVersion } from "@cairn/contract/fleet-revocation";
export { parseRevocationDocument, RevocationStateError, REVOCATION_STATE_VERSION } from "@cairn/contract/fleet-revocation";
import { randomUUID } from "node:crypto";
import { constants as fileConstants } from "node:fs";
import { chmod, link, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { uptime as systemUptime } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  emptyRegistrySnapshot,
  type AdmittedCredential,
  type RegistrySnapshot,
  type RevocationStore,
} from "./registry.ts";

/**
 * TRUST BOUNDARY. This file is the whole of revocation memory, so an actor who can delete the state
 * directory can un-revoke every secret this sidecar ever revoked, and an actor who can write it can
 * admit one. The 0700 directory and the 0600 file keep other users off it; they are no defence
 * against this machine's owner or root, and nothing here claims otherwise. Inside that boundary the
 * design guarantees two things: revocation survives a restart, and a document this sidecar cannot
 * read is never mistaken for a document with nothing revoked.
 * A power-loss fault model is out of scope. The adapter preserves file-sync and directory-sync ordering
 * where supported. On win32, it does not explicitly flush directories, so rename durability is not guaranteed.
 */

/**
 * Carried in the message because the reload flattens every commit failure to a reason string, and
 * composition has to tell an ordinary refusal from one that may already be live on disk.
 */
export const INDETERMINATE_COMMIT_MARKER = "the commit could not be confirmed";

const STATE_DIRECTORY_MODE = 0o700;
const STATE_FILE_MODE = 0o600;
const CURRENT_BOOT_ID = deriveBootId();
/**
 * Windows refuses a rename over a file another process holds open without delete sharing, which a
 * scanner or indexer can do for a moment (CAI-2781). Six retries, doubling from 50 ms: about 3 s.
 */
const WINDOWS_RENAME_RETRY_LIMIT = 6;
const WINDOWS_RENAME_FIRST_DELAY_MILLISECONDS = 50;
const WINDOWS_TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

type ProcessProbe = (pid: number) => void;

type ParsedLockHolder = Readonly<{
  pid: number;
  bootId: string | undefined;
}>;

type StaleLock = Readonly<{
  pid: number;
  bootId: string | undefined;
  reason: "dead-process";
}>;

type ReclaimResult = "retry" | "acquired";

/**
 * A commit that got past the rename and could not confirm itself. The document on disk may be the
 * new one, so the caller must stop admitting rather than carry on with a registry that could now be
 * less revoked than the file the next process will read.
 */
export class RevocationStateIndeterminateError extends Error {
  public constructor(message: string) {
    super(`${INDETERMINATE_COMMIT_MARKER}: ${message}`);
    this.name = "RevocationStateIndeterminateError";
  }
}

export class RevocationStateLockedError extends Error {
  public readonly holder: string;

  public constructor(lockPath: string, holder: string, displayedHolder = holder) {
    super(
      `the fleet state lock at ${lockPath} is held by ${displayedHolder}; another sidecar owns this state directory. If no sidecar is running, remove that file and start again.`,
    );
    this.name = "RevocationStateLockedError";
    this.holder = holder;
  }
}

/**
 * Every filesystem effect the commit performs, one method per step, so a test can fail exactly one
 * of them and leave the rest real. The three crash points the contract names are the gaps between
 * these calls.
 */
export interface RevocationStateFilesystem {
  /** Creates the directory 0700, and narrows an existing one that is wider. */
  ensureDirectory(directoryPath: string): Promise<void>;
  /** The document's text, or undefined when the file does not exist yet. */
  readDocument(filePath: string): Promise<string | undefined>;
  /** Writes the temporary file at 0600, leaving the flush to `syncTemporaryDocument`. */
  writeTemporaryDocument(temporaryPath: string, contents: string): Promise<void>;
  /** Flushes the temporary file, so the rename cannot publish bytes that never reached the disk. */
  syncTemporaryDocument(temporaryPath: string): Promise<void>;
  /** Publishes the document under its live name. Everything after this point is already visible. */
  renameTemporaryDocument(temporaryPath: string, filePath: string): Promise<void>;
  /** Flushes the directory where supported. On win32, it does not explicitly flush, so rename durability
   * across power loss is not guaranteed. */
  syncDirectory(directoryPath: string): Promise<void>;
  discardTemporaryDocument(temporaryPath: string): Promise<void>;
  /** Resolves undefined when the lock was taken, or the holder's text when someone else holds it. */
  acquireLock(lockPath: string, holder: string): Promise<string | undefined>;
  /** Moves a stale lock aside without overwriting the destination. */
  renameLock(lockPath: string, tombstonePath: string): Promise<void>;
  /** Unlinks a lock only if its current text still names the expected holder. */
  releaseLock(lockPath: string, holder: string): Promise<void>;
}

type RevocationStateFileHandle = Pick<FileHandle, "chmod" | "writeFile" | "sync" | "close">;

export type RevocationStateFileHandleFactory = (
  filePath: string,
  flags: string | number,
  mode?: number,
) => Promise<RevocationStateFileHandle>;

export type NodeRevocationStateFilesystemOptions = Readonly<{
  openFileHandle?: RevocationStateFileHandleFactory;
  platform?: NodeJS.Platform;
  renameFile?: (fromPath: string, toPath: string) => Promise<void>;
  /** Removes a lock claim file after the claim is linked or refused; a failure is only logged. */
  removeClaimFile?: (claimPath: string) => Promise<void>;
  onDiagnostic?: (message: string) => void;
  /** Waits between win32 rename retries; a test steps it instead of sleeping. */
  wait?: (milliseconds: number) => Promise<void>;
}>;

export function createNodeRevocationStateFilesystem(
  options: NodeRevocationStateFilesystemOptions = {},
): RevocationStateFilesystem {
  const openFileHandle = options.openFileHandle ?? open;
  const platform = options.platform ?? process.platform;
  const renameFile = options.renameFile ?? rename;
  const removeClaimFile = options.removeClaimFile ?? ((claimPath: string) => rm(claimPath, { force: true }));
  const onDiagnostic = options.onDiagnostic ?? ((message: string) => console.error(message));
  const wait = options.wait ?? ((milliseconds: number) => delay(milliseconds));
  const renameWithRetry = async (fromPath: string, toPath: string): Promise<void> => {
    for (let retry = 0; ; retry += 1) {
      try {
        await renameFile(fromPath, toPath);
        return;
      } catch (error: unknown) {
        const code = errorCode(error);
        const transient = platform === "win32" && code !== undefined && WINDOWS_TRANSIENT_RENAME_CODES.has(code);
        if (!transient || retry >= WINDOWS_RENAME_RETRY_LIMIT) {
          throw error;
        }
        await wait(WINDOWS_RENAME_FIRST_DELAY_MILLISECONDS * 2 ** retry);
      }
    }
  };
  return {
    async ensureDirectory(directoryPath: string): Promise<void> {
      await mkdir(directoryPath, { recursive: true, mode: STATE_DIRECTORY_MODE });
      // mkdir's mode applies only on creation, and umask can narrow even that. A directory
      // left 0755 by an earlier run or an operator would otherwise stay world-readable.
      const { mode } = await stat(directoryPath);
      if ((mode & 0o777) !== STATE_DIRECTORY_MODE) {
        await chmod(directoryPath, STATE_DIRECTORY_MODE);
      }
    },

    async readDocument(filePath: string): Promise<string | undefined> {
      try {
        return await readFile(filePath, "utf8");
      } catch (error: unknown) {
        if (isMissingFile(error)) {
          return undefined;
        }
        throw error;
      }
    },

    async writeTemporaryDocument(temporaryPath: string, contents: string): Promise<void> {
      const handle = await openFileHandle(temporaryPath, "w", STATE_FILE_MODE);
      try {
        // Set directly on the handle: a leftover temporary file from an earlier run
        // keeps its existing mode, and the open call above will not narrow it.
        await handle.chmod(STATE_FILE_MODE);
        await handle.writeFile(contents, "utf8");
      } finally {
        await handle.close();
      }
    },

    async syncTemporaryDocument(temporaryPath: string): Promise<void> {
      const handle = await openFileHandle(temporaryPath, "r+");
      try {
        // Without this, the rename can become durable before its bytes do,
        // publishing an empty or half-written document as live.
        await handle.sync();
      } finally {
        await handle.close();
      }
    },

    async renameTemporaryDocument(temporaryPath: string, filePath: string): Promise<void> {
      await renameWithRetry(temporaryPath, filePath);
    },

    async syncDirectory(directoryPath: string): Promise<void> {
      if (platform === "win32") {
        return;
      }
      const directory = await openFileHandle(directoryPath, fileConstants.O_RDONLY);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    },

    async discardTemporaryDocument(temporaryPath: string): Promise<void> {
      await rm(temporaryPath, { force: true });
    },

    async acquireLock(lockPath: string, holder: string): Promise<string | undefined> {
      // CAI-3143: the holder is written before the lock appears, so a crash mid-write cannot leave
      // an empty lock that no later open can classify as stale.
      const claimPath = `${lockPath}.claim-${randomUUID()}`;
      try {
        const handle = await openFileHandle(claimPath, "wx", STATE_FILE_MODE);
        try {
          await handle.writeFile(`${holder}\n`, "utf8");
        } finally {
          await handle.close();
        }
        await link(claimPath, lockPath);
        return undefined;
      } catch (error: unknown) {
        if (!isExistingFile(error)) {
          throw error;
        }
      } finally {
        // A leftover claim file is harmless; turning a lock already taken into an error is not.
        await removeClaimFile(claimPath).catch((error: unknown) => {
          onDiagnostic(`could not remove lock claim file ${claimPath}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      return await readLockHolder(lockPath);
    },

    async renameLock(lockPath: string, tombstonePath: string): Promise<void> {
      await renameWithRetry(lockPath, tombstonePath);
    },

    async releaseLock(lockPath: string, holder: string): Promise<void> {
      await releaseOwnedLock(lockPath, holder);
    },
  };
}

export const nodeRevocationStateFilesystem: RevocationStateFilesystem = createNodeRevocationStateFilesystem();

async function releaseOwnedLock(lockPath: string, holder: string): Promise<void> {
  let currentHolder: string;
  try {
    currentHolder = (await readFile(lockPath, "utf8")).trim();
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      return;
    }
    throw error;
  }
  if (currentHolder !== holder.trim()) {
    return;
  }
  await rm(lockPath, { force: true });
}

async function releaseLockQuietly(
  filesystem: RevocationStateFilesystem,
  lockPath: string,
  holder: string,
  onDiagnostic: (message: string) => void,
): Promise<void> {
  try {
    await filesystem.releaseLock(lockPath, holder);
  } catch (error: unknown) {
    onDiagnostic(
      `could not remove lock cleanup file ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function readLockHolder(lockPath: string): Promise<string> {
  try {
    const holderText = await readFile(lockPath, "utf8");
    return holderText.trim().length === 0 ? "an unnamed holder" : holderText.trim();
  } catch {
    // The lock existed a moment ago and cannot be read now. Refusing on "a holder we cannot name"
    // is the fail-closed answer; treating the unreadable lock as absent would admit a second owner.
    return "a holder whose lock file could not be read";
  }
}

function deriveBootId(): string {
  return String(Math.round((Date.now() - systemUptime() * 1000) / 1000));
}

function parseLockHolder(holder: string): ParsedLockHolder | undefined {
  const holderMatch = /^pid ([1-9][0-9]*)(?: boot (\S+))?$/u.exec(holder.trim());
  if (holderMatch === null || holderMatch[1] === undefined) {
    return undefined;
  }
  const pid = Number(holderMatch[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  return { pid, bootId: holderMatch[2] };
}

function classifyStaleLock(holder: string, processProbe: ProcessProbe): StaleLock | undefined {
  const parsedHolder = parseLockHolder(holder);
  if (parsedHolder === undefined) {
    return undefined;
  }
  if (parsedHolder.pid === process.pid) {
    return undefined;
  }
  try {
    processProbe(parsedHolder.pid);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH") {
      return { ...parsedHolder, reason: "dead-process" };
    }
  }
  return undefined;
}

function describeStaleLock(lockPath: string, staleLock: StaleLock): string {
  return `the fleet state lock at ${lockPath} is stale because pid ${staleLock.pid} is dead; replacing it`;
}

function describeLockedHolder(holder: string, currentBootId: string): string {
  const parsedHolder = parseLockHolder(holder);
  if (parsedHolder === undefined) {
    return holder;
  }
  const recordedBootId = parsedHolder.bootId ?? "unknown";
  return `${holder} (pid ${parsedHolder.pid}; recorded boot ${recordedBootId}; current boot ${currentBootId})`;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isMissingFile(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function isExistingFile(error: unknown): boolean {
  return errorCode(error) === "EEXIST";
}

type ReclaimStaleLockOptions = Readonly<{
  filesystem: RevocationStateFilesystem;
  lockPath: string;
  holder: string;
  existingHolder: string;
  staleLock: StaleLock;
  bootId: string;
  processProbe: ProcessProbe;
  onDiagnostic: (message: string) => void;
}>;

async function reclaimStaleLock(options: ReclaimStaleLockOptions): Promise<ReclaimResult> {
  const reclaimPath = `${options.lockPath}.reclaim`;
  const existingReclaimer = await options.filesystem.acquireLock(reclaimPath, options.holder);
  if (existingReclaimer !== undefined) {
    if (classifyStaleLock(existingReclaimer, options.processProbe) === undefined) {
      throw new RevocationStateLockedError(
        reclaimPath,
        existingReclaimer,
        describeLockedHolder(existingReclaimer, options.bootId),
      );
    }
    await options.filesystem.releaseLock(reclaimPath, existingReclaimer);
    return "retry";
  }

  let tombstonePath: string | undefined;
  try {
    const currentHolder = await options.filesystem.acquireLock(options.lockPath, options.holder);
    if (currentHolder === undefined || currentHolder !== options.existingHolder) {
      return currentHolder === undefined ? "acquired" : "retry";
    }
    tombstonePath = `${options.lockPath}.stale-${process.pid}-${Date.now()}-${randomUUID()}`;
    await options.filesystem.renameLock(options.lockPath, tombstonePath);
    options.onDiagnostic(describeStaleLock(options.lockPath, options.staleLock));
    const replacementHolder = await options.filesystem.acquireLock(options.lockPath, options.holder);
    if (replacementHolder !== undefined) {
      throw new RevocationStateLockedError(
        options.lockPath,
        replacementHolder,
        describeLockedHolder(replacementHolder, options.bootId),
      );
    }
    return "acquired";
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return "retry";
    }
    throw error;
  } finally {
    if (tombstonePath !== undefined) {
      await releaseLockQuietly(
        options.filesystem,
        tombstonePath,
        options.existingHolder,
        options.onDiagnostic,
      );
    }
    await releaseLockQuietly(
      options.filesystem,
      reclaimPath,
      options.holder,
      options.onDiagnostic,
    );
  }
}

export type DurableRevocationStoreOptions = Readonly<{
  statePath: string;
  lockPath: string;
  filesystem?: RevocationStateFilesystem;
  bootId?: string;
  onDiagnostic?: (message: string) => void;
  processProbe?: ProcessProbe;
  /**
   * Whether every other reader of the document reads v2. Asked before a commit that would write v1,
   * and never again once v2 is on disk; omitting it, a failure, or `false` keeps the commit at v1.
   */
  registryV2Ready?: () => Promise<boolean>;
}>;

/** @public The versions this sidecar reads; the release stamps its sidecar capability from this. */
export function sidecarReadsRevocationStateVersion(version: number): boolean {
  return supportsRevocationStateVersion(version);
}

/**
 * Revocation memory that outlives the process: one document, replaced whole, never appended to.
 * `read` refuses rather than inventing an empty document, because the reload treats a refusal as a
 * reason to change nothing and an empty snapshot as a reason to revoke everything.
 */
export class DurableRevocationStore implements RevocationStore {
  private readonly statePath: string;
  private readonly lockPath: string;
  private readonly temporaryPath: string;
  private readonly directoryPath: string;
  private readonly filesystem: RevocationStateFilesystem;
  private readonly holder: string;
  private readonly bootId: string;
  private readonly onDiagnostic: (message: string) => void;
  private readonly processProbe: ProcessProbe;
  private readonly registryV2Ready: (() => Promise<boolean>) | undefined;
  /** Never steps back: once v2 is read or renamed into place, a v1 write would drop roles and crews. */
  private writtenVersion: 1 | 2 = 1;
  private lockHeld = false;

  public constructor(options: DurableRevocationStoreOptions) {
    this.statePath = options.statePath;
    this.lockPath = options.lockPath;
    this.temporaryPath = `${options.statePath}.next`;
    this.directoryPath = dirname(options.statePath);
    this.filesystem = options.filesystem ?? nodeRevocationStateFilesystem;
    this.bootId = options.bootId ?? CURRENT_BOOT_ID;
    this.holder = `pid ${process.pid} boot ${this.bootId}`;
    this.onDiagnostic = options.onDiagnostic ?? ((message) => console.error(message));
    this.processProbe = options.processProbe ?? ((pid) => {
      process.kill(pid, 0);
    });
    this.registryV2Ready = options.registryV2Ready;
  }

  /**
   * Takes sole ownership of the state directory: replaces a dead lock, refuses a live lock or live
   * reclaim fence, releases a dead fence before retrying, and never reads tombstones.
   * Between rename and exclusive creation, a newcomer may take the vacant lock and the original winner then refuses, so only one owner exists.
   */
  public async open(): Promise<void> {
    await this.filesystem.ensureDirectory(this.directoryPath);
    while (true) {
      const existingHolder = await this.filesystem.acquireLock(this.lockPath, this.holder);
      if (existingHolder === undefined) {
        this.lockHeld = true;
        return;
      }
      const staleLock = classifyStaleLock(existingHolder, this.processProbe);
      if (staleLock === undefined) {
        throw new RevocationStateLockedError(
          this.lockPath,
          existingHolder,
          describeLockedHolder(existingHolder, this.bootId),
        );
      }
      const reclaimResult = await reclaimStaleLock({
        filesystem: this.filesystem,
        lockPath: this.lockPath,
        holder: this.holder,
        existingHolder,
        staleLock,
        bootId: this.bootId,
        processProbe: this.processProbe,
        onDiagnostic: this.onDiagnostic,
      });
      if (reclaimResult === "acquired") {
        this.lockHeld = true;
        return;
      }
    }
  }

  public async close(): Promise<void> {
    if (!this.lockHeld) {
      return;
    }
    this.lockHeld = false;
    await this.filesystem.releaseLock(this.lockPath, this.holder);
  }

  public async read(): Promise<RegistrySnapshot> {
    const documentText = await this.filesystem.readDocument(this.statePath);
    if (documentText === undefined) {
      // A directory with no document is a sidecar that has never committed, which is the one case
      // where nothing revoked is the truth rather than a guess.
      return emptyRegistrySnapshot();
    }
    let declared = 0;
    const snapshot = parseRevocationDocument(documentText, (version) => {
      declared = version;
      return sidecarReadsRevocationStateVersion(version);
    });
    if (declared === REVOCATION_STATE_VERSION) this.writtenVersion = REVOCATION_STATE_VERSION;
    return snapshot;
  }

  public async commit(snapshot: RegistrySnapshot): Promise<void> {
    await this.filesystem.ensureDirectory(this.directoryPath);
    const version = await this.versionToWrite();
    const documentText = `${JSON.stringify(serializeRevocationDocument(snapshot, version), null, 2)}\n`;
    // Before the rename, nothing is published, so any failure here is an ordinary refusal: the live
    // document is untouched and the caller keeps the registry it has.
    try {
      await this.filesystem.writeTemporaryDocument(this.temporaryPath, documentText);
      await this.filesystem.syncTemporaryDocument(this.temporaryPath);
      await this.filesystem.renameTemporaryDocument(this.temporaryPath, this.statePath);
      this.writtenVersion = version;
    } catch (error: unknown) {
      await this.discardQuietly();
      throw error;
    }
    // Past the rename, the new document is already what the next process will read, so a failure is
    // not a refusal. Re-read: if disk already holds this snapshot the commit landed and the caller
    // must publish it, because refusing would leave live admission less revoked than the file.
    try {
      await this.filesystem.syncDirectory(this.directoryPath);
    } catch (error: unknown) {
      if (await this.documentOnDiskMatches(snapshot, version)) {
        return;
      }
      throw new RevocationStateIndeterminateError(
        `the fleet state document was renamed into place but could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Whether the live document is exactly the snapshot just written, read back through the seam. */
  private async documentOnDiskMatches(snapshot: RegistrySnapshot, version: 1 | 2): Promise<boolean> {
    let live: RegistrySnapshot;
    try {
      const documentText = await this.filesystem.readDocument(this.statePath);
      live = parseRevocationDocument(documentText as string, (declared) => declared === version);
    } catch {
      return false;
    }
    return (
      JSON.stringify(serializeRevocationDocument(live, version))
      === JSON.stringify(serializeRevocationDocument(snapshot, version))
    );
  }

  /** v1 until the relay reads v2: an older relay refuses v2 and would stop admitting from this file. */
  private async versionToWrite(): Promise<1 | 2> {
    if (this.writtenVersion === REVOCATION_STATE_VERSION) return REVOCATION_STATE_VERSION;
    try {
      return await this.registryV2Ready?.() === true ? REVOCATION_STATE_VERSION : 1;
    } catch {
      return 1;
    }
  }

  /** The temporary file is scratch, so failing to remove it must not mask the failure that matters. */
  private async discardQuietly(): Promise<void> {
    try {
      await this.filesystem.discardTemporaryDocument(this.temporaryPath);
    } catch {
      return;
    }
  }
}

type RevocationDocument = Readonly<{
  version: number;
  generation: number;
  admitted: readonly AdmittedCredential[];
  revokedHashes: readonly string[];
}>;

function serializeRevocationDocument(snapshot: RegistrySnapshot, version: 1 | 2): RevocationDocument {
  return {
    version,
    generation: snapshot.generation,
    admitted: snapshot.admitted.map((credential) => ({
      nodeId: credential.nodeId,
      secretHash: credential.secretHash,
      credentialGeneration: credential.credentialGeneration,
      ...(version === 1 ? {} : { role: credential.role ?? "member", ...(credential.crew === undefined ? {} : { crew: credential.crew }) }),
      ...(credential.machineName === undefined ? {} : { machineName: credential.machineName }),
      ...(credential.machineNameIsDefault === true ? { machineNameIsDefault: true } : {}),
      ...(credential.operatorMachineName === undefined ? {} : { operatorMachineName: credential.operatorMachineName }),
    })),
    revokedHashes: [...snapshot.revokedHashes],
  };
}
