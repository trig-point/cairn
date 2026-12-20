import { constants as fileConstants, type BigIntStats, type Dirent } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { join, posix, relative, win32 } from "node:path";
import {
  errorSchema,
  parseDirectoryRelativePath,
  type DirectoryListMessage,
  type DirectoryResolveMessage,
  type DirectoryListingMessage,
  type DirectoryResolvedMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";

export interface DirectoryListingPort {
  list(message: DirectoryListMessage): Promise<ServerMessage>;
}

export interface DirectoryResolverPort {
  resolve(message: DirectoryResolveMessage): Promise<ServerMessage>;
}

export interface DirectoryHandle {
  fstat(): Promise<BigIntStats>;
  readdir(): Promise<Dirent[]>;
  close(): Promise<void>;
}

export interface DirectoryFileSystem {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<BigIntStats>;
  stat(path: string): Promise<BigIntStats>;
  openDirectory(path: string): Promise<DirectoryHandle>;
}

const DIRECTORY_LIMIT = 500;
const DIRECTORY_INSPECTION_LIMIT = 1_000;

const directoryOpenFlags = fileConstants.O_RDONLY |
  (fileConstants.O_DIRECTORY ?? 0) |
  (fileConstants.O_NOFOLLOW ?? 0);

async function openNodeDirectory(directoryPath: string): Promise<DirectoryHandle> {
  const directoryHandle = await opendir(directoryPath);
  let identityHandle: Awaited<ReturnType<typeof open>>;
  try {
    identityHandle = await open(directoryPath, directoryOpenFlags);
  } catch (error: unknown) {
    await directoryHandle.close();
    throw error;
  }
  return {
    fstat: () => identityHandle.stat({ bigint: true }),
    readdir: async () => {
      const entries: Dirent[] = [];
      let directoryEntry = await directoryHandle.read();
      while (directoryEntry !== null) {
        entries.push(directoryEntry);
        directoryEntry = await directoryHandle.read();
      }
      return entries;
    },
    close: async () => {
      try {
        await directoryHandle.close();
      } finally {
        await identityHandle.close();
      }
    },
  };
}

const nodeDirectoryFileSystem: DirectoryFileSystem = {
  realpath,
  lstat: (path) => lstat(path, { bigint: true }),
  stat: (path) => stat(path, { bigint: true }),
  openDirectory: openNodeDirectory,
};

function foldAsciiLetter(characterCode: number): number {
  return characterCode >= 65 && characterCode <= 90 ? characterCode + 32 : characterCode;
}

export function asciiCaseInsensitiveEqual(leftValue: string, rightValue: string): boolean {
  if (leftValue.length !== rightValue.length) return false;
  // Limit case folding to ASCII to avoid exotic NTFS case pairs.
  for (let characterIndex = 0; characterIndex < leftValue.length; characterIndex += 1) {
    if (foldAsciiLetter(leftValue.charCodeAt(characterIndex)) !== foldAsciiLetter(rightValue.charCodeAt(characterIndex))) {
      return false;
    }
  }
  return true;
}

export function isInsideRoot(rootPath: string, candidatePath: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathImplementation = platform === "win32" ? win32 : posix;
  const resolvedRoot = pathImplementation.resolve(rootPath);
  const resolvedCandidate = pathImplementation.resolve(candidatePath);
  if (platform === "win32") {
    const rootVolume = pathImplementation.parse(resolvedRoot).root;
    const candidateVolume = pathImplementation.parse(resolvedCandidate).root;
    if (!asciiCaseInsensitiveEqual(rootVolume, candidateVolume)) {
      return false;
    }
    const normalizedRoot = resolvedRoot.endsWith(pathImplementation.sep) ? resolvedRoot.slice(0, -1) : resolvedRoot;
    const normalizedCandidate = resolvedCandidate.endsWith(pathImplementation.sep) ? resolvedCandidate.slice(0, -1) : resolvedCandidate;
    const candidatePrefix = normalizedCandidate.slice(0, normalizedRoot.length);
    return asciiCaseInsensitiveEqual(candidatePrefix, normalizedRoot)
      && (normalizedCandidate.length === normalizedRoot.length
        || normalizedCandidate[normalizedRoot.length] === pathImplementation.sep);
  }
  const relativePath = pathImplementation.relative(resolvedRoot, resolvedCandidate);
  return relativePath.length === 0 || (!relativePath.startsWith(`..${pathImplementation.sep}`) && relativePath !== "..");
}

type DirectoryListingFailure =
  | Readonly<{ kind: "machine-not-local"; nodeId: string }>
  | Readonly<{ kind: "no-root" }>
  | Readonly<{ kind: "path-outside-root" }>
  | Readonly<{ kind: "not-found" }>
  | Readonly<{ kind: "unreadable" }>;

export function directoryListingErrorResponse(requestId: string, failure: DirectoryListingFailure): ErrorMessage {
  switch (failure.kind) {
    case "machine-not-local":
      return errorSchema.parse({
        type: "error",
        requestId,
        code: "machine-not-local",
        message: `Directory listing is only available on the local machine ${failure.nodeId}`,
      });
    case "no-root":
      return errorSchema.parse({
        type: "error",
        requestId,
        code: "not-found",
        message: "Directory listing is unavailable because no spawn root is configured",
      });
    case "path-outside-root":
      return errorSchema.parse({
        type: "error",
        requestId,
        code: "path-outside-root",
        message: "The requested directory path is outside the configured spawn root",
      });
    case "not-found":
      return errorSchema.parse({
        type: "error",
        requestId,
        code: "not-found",
        message: "The requested directory was not found",
      });
    case "unreadable":
      return errorSchema.parse({
        type: "error",
        requestId,
        code: "not-found",
        message: "The requested directory was not found or could not be read",
      });
  }
}

async function collectDirectories(
  root: string,
  target: string,
  entries: Dirent[],
  fileSystem: DirectoryFileSystem,
): Promise<{ directories: Array<{ name: string; relativePath: string }>; truncated: boolean }> {
  const directories: Array<{ name: string; relativePath: string }> = [];
  const entriesToInspect = entries.slice(0, DIRECTORY_INSPECTION_LIMIT);
  for (const entry of entriesToInspect) {
    if (directories.length === DIRECTORY_LIMIT) return { directories, truncated: true };
    if (entry.isDirectory()) {
      directories.push({ name: entry.name, relativePath: relativeDirectoryToken(root, join(target, entry.name)) });
      continue;
    }
    if (!entry.isSymbolicLink()) continue;
    try {
      const entryStats = await fileSystem.stat(join(target, entry.name));
      if (entryStats.isDirectory()) directories.push({ name: entry.name, relativePath: relativeDirectoryToken(root, join(target, entry.name)) });
    } catch {
      continue;
    }
  }
  return { directories, truncated: entriesToInspect.length < entries.length };
}

function relativeDirectoryToken(root: string, target: string): string {
  return relative(root, target).split("\\").join("/");
}

function directoryResolvedResponse(
  request: DirectoryResolveMessage,
  result: { readonly relativePath: string; readonly absolutePath: string } | { readonly reason: "outside_root" | "not_found" | "not_directory" | "invalid" },
): DirectoryResolvedMessage {
  return {
    type: "directory.resolved",
    requestId: request.requestId,
    nodeId: request.nodeId,
    ...result,
  };
}

function hasSameIdentity(beforeListing: BigIntStats, afterListing: BigIntStats): boolean {
  return beforeListing.dev === afterListing.dev && beforeListing.ino === afterListing.ino;
}

class DirectoryPathOutsideRootError extends Error {}

async function walkDirectoryPath(
  rootPath: string,
  segments: readonly string[],
  fileSystem: DirectoryFileSystem,
): Promise<string> {
  let currentPath = rootPath;
  for (const segment of segments) {
    currentPath = join(currentPath, segment);
    const segmentStats = await fileSystem.lstat(currentPath);
    if (segmentStats.isSymbolicLink()) {
      try {
        await fileSystem.realpath(currentPath);
      } catch (error: unknown) {
        if (error instanceof Error && "code" in error && error.code === "ELOOP") throw error;
      }
      throw new DirectoryPathOutsideRootError();
    }
  }
  return currentPath;
}

/**
 * Lists directories under a configured root.
 *
 * Containment defends against browser-supplied paths and stable misconfiguration,
 * including traversal, absolute paths, and symlinks at rest. It does not defend
 * against a concurrent local writer on the target machine, which already has the
 * names that race could expose. Node has no `openat`; the `lstat` walk,
 * handle-bound enumeration, and identity check are best-effort.
 */
export class DirectoryListing implements DirectoryListingPort, DirectoryResolverPort {
  readonly #nodeId: string;
  readonly #rootPath: string | undefined;
  readonly #fileSystem: DirectoryFileSystem;

  public constructor(
    nodeId: string,
    rootPath: string | undefined,
    fileSystem: DirectoryFileSystem = nodeDirectoryFileSystem,
  ) {
    this.#nodeId = nodeId;
    this.#rootPath = rootPath;
    this.#fileSystem = fileSystem;
  }

  public async list(message: DirectoryListMessage): Promise<ServerMessage> {
    if (message.nodeId !== this.#nodeId) {
      return directoryListingErrorResponse(message.requestId, {
        kind: "machine-not-local",
        nodeId: this.#nodeId,
      });
    }
    if (this.#rootPath === undefined) {
      return directoryListingErrorResponse(message.requestId, { kind: "no-root" });
    }
    const segments = parseDirectoryRelativePath(message.relativePath);
    if (segments === null) {
      return directoryListingErrorResponse(message.requestId, { kind: "path-outside-root" });
    }
    let targetHandle: DirectoryHandle | undefined;
    try {
      const root = await this.#fileSystem.realpath(this.#rootPath);
      const walkedTarget = await walkDirectoryPath(root, segments, this.#fileSystem);
      const target = await this.#fileSystem.realpath(walkedTarget);
      if (!isInsideRoot(root, target)) {
        return directoryListingErrorResponse(message.requestId, { kind: "path-outside-root" });
      }
      targetHandle = await this.#fileSystem.openDirectory(target);
      const walkedTargetStatsBeforeListing = await this.#fileSystem.lstat(walkedTarget);
      const targetHandleStatsBeforeListing = await targetHandle.fstat();
      if (!hasSameIdentity(walkedTargetStatsBeforeListing, targetHandleStatsBeforeListing)) {
        return directoryListingErrorResponse(message.requestId, { kind: "path-outside-root" });
      }
      const targetStatsBeforeListing = await this.#fileSystem.stat(target);
      if (!targetStatsBeforeListing.isDirectory()) {
        return directoryListingErrorResponse(message.requestId, { kind: "not-found" });
      }
      const entries = [...await targetHandle.readdir()]
        .sort((left, right) => left.name.localeCompare(right.name));
      const { directories, truncated } = await collectDirectories(root, target, entries, this.#fileSystem);
      const walkedTargetStatsAfterListing = await this.#fileSystem.lstat(walkedTarget);
      const targetHandleStatsAfterListing = await targetHandle.fstat();
      if (!hasSameIdentity(walkedTargetStatsAfterListing, targetHandleStatsAfterListing)) {
        return directoryListingErrorResponse(message.requestId, { kind: "path-outside-root" });
      }
      const targetStatsAfterListing = await this.#fileSystem.stat(target);
      if (!hasSameIdentity(targetStatsBeforeListing, targetStatsAfterListing)) {
        return directoryListingErrorResponse(message.requestId, { kind: "path-outside-root" });
      }
      const response: DirectoryListingMessage = {
        type: "directory.listing",
        requestId: message.requestId,
        nodeId: message.nodeId,
        relativePath: message.relativePath,
        absolutePath: target,
        directories,
        truncated,
      };
      return response;
    } catch (error: unknown) {
      if (error instanceof DirectoryPathOutsideRootError) {
        return directoryListingErrorResponse(message.requestId, { kind: "path-outside-root" });
      }
      if (error instanceof Error && "code" in error && error.code === "ELOOP") {
        return directoryListingErrorResponse(message.requestId, { kind: "unreadable" });
      }
      return directoryListingErrorResponse(message.requestId, { kind: "unreadable" });
    } finally {
      await targetHandle?.close();
    }
  }

  public async resolve(message: DirectoryResolveMessage): Promise<ServerMessage> {
    if (message.nodeId !== this.#nodeId) {
      return directoryResolvedResponse(message, { reason: "invalid" });
    }
    if (this.#rootPath === undefined || message.path.trim().length === 0) {
      return directoryResolvedResponse(message, { reason: "invalid" });
    }
    try {
      const root = await this.#fileSystem.realpath(this.#rootPath);
      const nativePathImplementation = process.platform === "win32" ? win32 : posix;
      const foreignPathImplementation = process.platform === "win32" ? posix : win32;
      const isForeignAbsolutePath = foreignPathImplementation.isAbsolute(message.path) &&
        !nativePathImplementation.isAbsolute(message.path);
      if (isForeignAbsolutePath) {
        return directoryResolvedResponse(message, { reason: "outside_root" });
      }
      const lexicalTarget = posix.isAbsolute(message.path) || win32.isAbsolute(message.path)
        ? message.path
        : join(root, message.path);
      let target: string;
      try {
        // A linked install path must resolve before containment is checked.
        target = await this.#fileSystem.realpath(lexicalTarget);
      } catch (error: unknown) {
        if (!isInsideRoot(root, lexicalTarget) && !isInsideRoot(this.#rootPath, lexicalTarget)) {
          return directoryResolvedResponse(message, { reason: "outside_root" });
        }
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
          return directoryResolvedResponse(message, { reason: "not_found" });
        }
        return directoryResolvedResponse(message, { reason: "invalid" });
      }
      if (!isInsideRoot(root, target)) {
        return directoryResolvedResponse(message, { reason: "outside_root" });
      }
      const targetStats = await this.#fileSystem.stat(target);
      if (!targetStats.isDirectory()) {
        return directoryResolvedResponse(message, { reason: "not_directory" });
      }
      return directoryResolvedResponse(message, {
        relativePath: relativeDirectoryToken(root, target),
        absolutePath: target,
      });
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return directoryResolvedResponse(message, { reason: "not_found" });
      }
      return directoryResolvedResponse(message, { reason: "invalid" });
    }
  }
}
