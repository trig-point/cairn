import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CORPUS_SYNC_RECORD_LIMIT_BYTES,
  corpusSyncJobSchema,
  equalCorpusSyncFileIdentity,
  parseCorpusSyncRecord,
  type CorpusSyncJob,
} from "@cairn/contract";
import { ConfigResolutionError, parseExistingConfig, resolveConfigFilePath, resolveCorpusSyncPaths } from "@cairn/contract/config";
import { assertWriteAuthorized, corpusConfigPath, parseCorpusConfig, shortHostnameAsync } from "@cairn/corpus-core/corpus-write-guard";
import { resolveAidbRoot } from "@cairn/corpus-core/aidb-root";
import {
  inheritsForeignWriteAccess,
  inspectNativeFile,
  ownerIsThisAccount,
  type NativeFileIdentity,
  type NativeFileReading,
} from "@cairn/host-service";

const PRIVATE_FILE_READ_ATTEMPTS = 3;

type PublicationJobPaths = Pick<
  ReturnType<typeof resolveCorpusSyncPaths>,
  "stateDirectory" | "jobPath" | "statusPath" | "receiptPath"
>;

type ReadChunk = (
  path: string,
  handle: Awaited<ReturnType<typeof open>>,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
) => Promise<{bytesRead: number}>;

export type PublicationJobReaderOptions = Readonly<{
  paths: PublicationJobPaths;
  environment: NodeJS.ProcessEnv;
  nodeId: string;
  inspectFile?: typeof inspectNativeFile;
}>;

type StableFile = Readonly<{ bytes: Buffer; identity: NativeFileIdentity }>;

/** Reads the job file an earlier release's sync setup wrote; the publication check takes its SSH identity. */
export class PublicationJobReader {
  readonly #options: PublicationJobReaderOptions;
  readonly #inspectFile: typeof inspectNativeFile;
  #observedHost: Promise<string> | undefined;

  public constructor(options: PublicationJobReaderOptions) {
    this.#options = options;
    this.#inspectFile = options.inspectFile ?? inspectNativeFile;
  }

  public async readPublicationJob(): Promise<CorpusSyncJob> {
    await this.#requirePrivateDirectory(this.#options.paths.stateDirectory);
    const job = await this.#readRecord(this.#options.paths.jobPath, corpusSyncJobSchema);
    if (job.configPath !== resolveConfigFilePath(this.#options.environment)
      || job.publisherConfigPath !== corpusConfigPath(this.#options.environment)) {
      throw new ReporterReadError("foreign", "config-path");
    }
    const configured = await this.#readMainConfig(job.configPath);
    if (configured.corpus.canonicalNodeId !== this.#options.nodeId || job.identity.nodeId !== this.#options.nodeId) {
      throw new ReporterReadError("foreign", "node-id");
    }
    if (job.home !== resolve(this.#options.environment.HOME ?? "")
      || job.stateDirectory !== resolve(this.#options.paths.stateDirectory)) {
      throw new ReporterReadError("foreign", "home-or-state-path");
    }
    if (!isWithin(job.stateDirectory, this.#options.paths.jobPath)
      || !isWithin(job.stateDirectory, this.#options.paths.statusPath)
      || !isWithin(job.stateDirectory, this.#options.paths.receiptPath)) {
      throw new ReporterReadError("foreign", "paths-outside-state");
    }
    const publisher = await this.#readPublisherConfig(job.publisherConfigPath);
    const observedHost = await (this.#observedHost ??= shortHostnameAsync());
    if (job.identity.host !== observedHost || publisher.canonical.host !== observedHost
      || publisher.remoteUrl !== job.identity.remote) {
      throw new ReporterReadError("foreign", "host-or-remote");
    }
    let authorizedRoot: string;
    try {
      authorizedRoot = await assertWriteAuthorized(job.identity.root, {
        ...this.#options.environment,
        AIDB_CORPUS_CONFIG: job.publisherConfigPath,
      }, observedHost);
    } catch {
      throw new ReporterReadError("foreign", "publisher-root");
    }
    // Stored paths can retain a link after the authoring directory moves.
    const jobRoot = await realpath(job.identity.root);
    if (authorizedRoot !== jobRoot || await realpath(publisher.canonical.authoringRoot) !== jobRoot) {
      throw new ReporterReadError("foreign", "status-identity");
    }
    if (await realpath(job.identity.metadata) !== join(jobRoot, ".git")
      || await realpath(resolveAidbRoot(this.#options.environment)) !== jobRoot
      || await corpusHomeIdentity(configured.paths.corpusRoot) !== await corpusHomeIdentity(publisher.corpusHome)) {
      throw new ReporterReadError("foreign", "independent-root-resolution");
    }
    await this.#requireNativeIdentity(job.identity.root, "directory", job.rootIdentity, false);
    await this.#requireNativeIdentity(job.identity.metadata, "directory", job.metadataIdentity, true);
    return job;
  }

  async #readMainConfig(path: string) {
    if (!isAbsolute(path)) throw new ReporterReadError("foreign");
    const stable = await this.#readPrivateFile(path, CORPUS_SYNC_RECORD_LIMIT_BYTES);
    try { return parseExistingConfig(stable.bytes.toString("utf8"), path); }
    catch (error) {
      if (!(error instanceof ConfigResolutionError)) throw error;
      if (error.failure === "malformed") throw new ReporterReadError("unreadable", "config-malformed");
      const fields = error.issues.map((issue) => issue.path === "<root>" ? "" : issue.path).join(",");
      throw new ReporterReadError("unreadable", `config-invalid:${fields}`);
    }
  }

  async #readPublisherConfig(path: string) {
    const stable = await this.#readPrivateFile(path, CORPUS_SYNC_RECORD_LIMIT_BYTES);
    const parsed = parseCorpusConfig(stable.bytes.toString("utf8"));
    if (parsed === null) throw new ReporterReadError("unreadable", "publisher-config-invalid");
    return parsed;
  }

  async #readRecord<RecordType>(
    path: string,
    schema: Parameters<typeof parseCorpusSyncRecord<RecordType>>[1],
  ): Promise<RecordType> {
    const stable = await this.#readPrivateFile(path, CORPUS_SYNC_RECORD_LIMIT_BYTES);
    try {
      return parseCorpusSyncRecord(stable.bytes.toString("utf8"), schema);
    } catch {
      throw new ReporterReadError("unreadable", "record-invalid");
    }
  }

  async #readPrivateFile(path: string, maximumBytes: number): Promise<StableFile> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#readPrivateFileOnce(path, maximumBytes);
      } catch (error: unknown) {
        const changed = error instanceof ReporterReadError && error.kind === "unreadable"
          && ["opened-file-changed", "read-file-changed", "readback-changed"].includes(error.message);
        // Reopen after replacement so every attempt repeats the ownership and identity checks.
        if (!changed || attempt === PRIVATE_FILE_READ_ATTEMPTS) throw error;
      }
    }
  }

  async #readPrivateFileOnce(path: string, maximumBytes: number): Promise<StableFile> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await this.#requirePrivateDirectory(resolve(path, ".."));
      const beforeStat = await lstat(path, { bigint: true });
      if (!beforeStat.isFile() || beforeStat.isSymbolicLink() || beforeStat.size > BigInt(maximumBytes)) {
        throw new ReporterReadError("unreadable", "file-kind-or-size");
      }
      const beforePath = await this.#inspectFile(path, "file");
      if (beforePath.kind !== "read" || beforePath.reparse) throw new ReporterReadError("unreadable", "native-file-unreadable");
      if (!ownerIsThisAccount(beforePath)) throw new ReporterReadError("foreign", "private-file-owner");
      if (!beforePath.private) throw new ReporterReadError(foreignKind(beforePath), "private-file-owner");
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.size > BigInt(maximumBytes)) throw new ReporterReadError("unreadable", "file-kind-or-size");
      if (!sameStat(beforeStat, opened)) {
        await this.#verifyFilePath(path, beforePath);
        throw new ReporterReadError("unreadable", "opened-file-changed");
      }
      const bytes = await readBoundedFile(path, handle, maximumBytes, readChunk);
      if (bytes.byteLength > maximumBytes) throw new ReporterReadError("unreadable", "record-overflow");
      const after = await handle.stat({ bigint: true });
      if (BigInt(bytes.byteLength) !== after.size || !sameStat(opened, after)) {
        await this.#verifyFilePath(path, beforePath);
        throw new ReporterReadError("unreadable", "read-file-changed");
      }
      const readback = Buffer.alloc(bytes.byteLength);
      const readResult = await handle.read(readback, 0, readback.byteLength, 0);
      if (readResult.bytesRead !== bytes.byteLength || !readback.equals(bytes)) throw new ReporterReadError("unreadable", "readback-changed");
      await this.#verifyFilePath(path, beforePath);
      return { bytes, identity: beforePath.identity };
    } catch (error: unknown) {
      if (error instanceof ReporterReadError) throw error;
      if (isErrorCode(error, "ENOENT")) throw new ReporterReadError("missing");
      throw new ReporterReadError("unreadable", "native-read-error");
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #verifyFilePath(path: string, beforePath: Extract<NativeFileReading, { kind: "read" }>): Promise<void> {
    const afterPath = await this.#inspectFile(path, "file");
    if (afterPath.kind !== "read" || afterPath.reparse || !equalCorpusSyncFileIdentity(beforePath.identity, afterPath.identity)) {
      throw new ReporterReadError("foreign", "private-file-identity");
    }
    if (afterPath.owner !== beforePath.owner || afterPath.user !== beforePath.user || !afterPath.private) {
      throw new ReporterReadError("foreign", "private-file-mode");
    }
  }

  async #requireNativeIdentity(path: string, kind: "directory", expected: NativeFileIdentity, privateRequired: boolean): Promise<void> {
    const reading = await this.#inspectFile(path, kind);
    if (reading.kind !== "read") throw new ReporterReadError("unreadable");
    if (reading.reparse || !ownerIsThisAccount(reading) || !equalCorpusSyncFileIdentity(reading.identity, expected)
      || reading.realPath !== await realpath(path)) {
      throw new ReporterReadError("foreign", "directory-owner");
    }
    if (privateRequired && !reading.private) throw new ReporterReadError(foreignKind(reading), "directory-owner");
  }

  async #requirePrivateDirectory(path: string): Promise<void> {
    // Native inspection collapses missing paths into unreadable on both platforms.
    try {
      await lstat(path);
    } catch (error: unknown) {
      if (isErrorCode(error, "ENOENT")) throw new ReporterReadError("missing");
      throw error;
    }
    const reading = await this.#inspectFile(path, "directory");
    if (reading.kind !== "read") throw new ReporterReadError("unreadable");
    if (reading.reparse || !ownerIsThisAccount(reading) || reading.realPath !== await realpath(path)) {
      throw new ReporterReadError("foreign");
    }
    if (!reading.private) throw new ReporterReadError(foreignKind(reading));
  }
}

async function readBoundedFile(
  path: string,
  handle: Awaited<ReturnType<typeof open>>,
  maximumBytes: number,
  readChunk: ReadChunk,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(maximumBytes + 1);
  let offset = 0;
  while (offset < buffer.byteLength) {
    const result = await readChunk(path, handle, buffer, offset, buffer.byteLength - offset, offset);
    if (result.bytesRead === 0) break;
    offset += result.bytesRead;
  }
  return buffer.subarray(0, offset);
}

const readChunk: ReadChunk = async (_path, handle, buffer, offset, length, position) =>
  await handle.read(buffer, offset, length, position);

// Same rule as the CLI's absentPathIdentity: a canonical host may never have created its corpus home,
// so the nearest existing ancestor stands in, and symlinks or non-directories there are rejected.
async function corpusHomeIdentity(path: string): Promise<string> {
  if (!isAbsolute(path) || path.includes("\0") || path.split(/[\\/]/u).includes("..")) {
    throw new ReporterReadError("foreign", "independent-root-resolution");
  }
  const missing: string[] = [];
  let ancestor = resolve(path);
  for (;;) {
    let metadata;
    try { metadata = await lstat(ancestor); }
    catch (error) {
      const parent = dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) throw new ReporterReadError("unreadable", "independent-root-resolution");
      missing.unshift(basename(ancestor));
      ancestor = parent;
      continue;
    }
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new ReporterReadError("foreign", "independent-root-resolution");
    return join(await realpath(ancestor), ...missing);
  }
}

export function corpusSyncReadRefusalReason(error: unknown): string | undefined {
  return error instanceof ReporterReadError ? error.message.split(":")[0] : undefined;
}

type ReporterReadKind = "missing" | "unreadable" | "foreign" | "parent-folder-access";

// A Codex sandbox opened on a folder above the corpus is the usual source; naming it saves reading the connector log.
function foreignKind(reading: NativeFileReading): "foreign" | "parent-folder-access" {
  return inheritsForeignWriteAccess(reading) ? "parent-folder-access" : "foreign";
}

class ReporterReadError extends Error {
  readonly kind: ReporterReadKind;
  public constructor(kind: ReporterReadKind, detail: string = kind) {
    super(detail);
    this.name = "ReporterReadError";
    this.kind = kind;
  }
}

function sameStat(
  left: Readonly<{ dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint; uid: bigint }>,
  right: Readonly<{ dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint; uid: bigint }>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs && left.mode === right.mode && left.uid === right.uid;
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isWithin(parent: string, candidate: string): boolean {
  const relativePath = relative(resolve(parent), resolve(candidate));
  return relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}
