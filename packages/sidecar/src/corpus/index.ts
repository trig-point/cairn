import { open, opendir, readdir, realpath, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { performance } from "node:perf_hooks";
import {
  errorSchema,
  parseDirectoryRelativePath,
  type CorpusListMessage,
  type CorpusListingMessage,
  type CorpusPrefixesMessage,
  type CorpusReadMessage,
  type CorpusStatusMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";
import { isKnowledgePath } from "@cairn/corpus-core";
import { isAgentProfilePath } from "@cairn/corpus-core/aidb-root";
import { corpusDocumentKind } from "@cairn/corpus-core/read-path";
import { isInsideRoot } from "../directory/containment.ts";
import {
  CORPUS_TRAVERSAL_PAGE_LIMIT,
  CorpusTraversalError,
  CorpusTraversalRegistry,
  createCorpusTraversalOwner,
  type CorpusTraversalDirectoryHandle,
  type CorpusTraversalFileSystem,
  type CorpusTraversalOwner,
  type CorpusTraversalPathPolicy,
  type CorpusTraversalRoot,
} from "./traversal.ts";

import {
  HostFolderCorpusReader,
  nodeFolderFileSystem,
  OUTSIDE_FOLDER_MESSAGE,
  resolveAuthoringFolder,
  type CorpusAuthoringFolder,
} from "./folder.ts";

export {
  authoringFolderFor,
  HostFolderCorpusReader,
  nodeFolderFileSystem,
  type CorpusFolderFileSystem,
} from "./folder.ts";

const READ_FAILURE_REASON = "corpus folder read failed";
const FOLDER_CHANGED_REASON = "corpus folder changed during the listing";
const TITLE_PREFIX_BYTES = 8 * 1024;

export interface CorpusReaderPort {
  read(message: CorpusReadMessage, signal?: AbortSignal): Promise<ServerMessage>;
  list(message: CorpusListMessage, owner?: CorpusTraversalOwner): Promise<ServerMessage>;
  prefixes(message: CorpusPrefixesMessage, owner?: CorpusTraversalOwner): Promise<ServerMessage>;
  status(message: CorpusStatusMessage): Promise<ServerMessage>;
  createTraversalOwner?(): CorpusTraversalOwner;
  releaseTraversalOwner?(owner: CorpusTraversalOwner): Promise<void>;
  releaseTraversalCursor?(owner: CorpusTraversalOwner, cursor: string): Promise<void>;
  close?(): Promise<void>;
}

type CorpusFileStat = Readonly<{
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
}>;

export interface CorpusFileSystem {
  realpath(path: string): Promise<string>;
  isReadableDirectory(path: string): Promise<boolean>;
  fileIdentity(path: string): Promise<string>;
  readFile(path: string, encoding: "utf8", maxBytes: number): Promise<string>;
  openDirectory?(path: string): Promise<CorpusTraversalDirectoryHandle>;
  readdir?(path: string): Promise<readonly string[]>;
  stat?(path: string): Promise<CorpusFileStat>;
}

type PreparedTraversalRoot = Readonly<{
  kind: "ready";
  rootPath: string;
  pathPolicy: CorpusTraversalPathPolicy;
}>;

type PageTarget = Readonly<{ root: CorpusTraversalRoot; prefixSegments: readonly string[] }>;

type CorpusErrorCode = Extract<
  ErrorMessage["code"],
  "corpus-unavailable" | "machine-not-local" | "not-found" | "path-outside-root" | "validation-failed"
>;

function traversalFileSystem(fileSystem: CorpusFileSystem): CorpusTraversalFileSystem {
  return {
    openDirectory: async (path) => {
      if (fileSystem.openDirectory !== undefined) return await fileSystem.openDirectory(path);
      if (fileSystem.readdir === undefined) throw new Error("corpus listing filesystem seams are unavailable");
      const entryNames = [...await fileSystem.readdir(path)].sort();
      let entryIndex = 0;
      return {
        read: () => Promise.resolve(entryNames[entryIndex++] ?? null),
        close: () => Promise.resolve(),
      };
    },
    realpath: async (path) => await fileSystem.realpath(path),
    stat: async (path) => {
      if (fileSystem.stat === undefined) throw new Error("corpus listing filesystem seams are unavailable");
      return await fileSystem.stat(path);
    },
  };
}

const nodeCorpusFileSystem: CorpusFileSystem = {
  realpath,
  isReadableDirectory: async (path) => await nodeFolderFileSystem.isReadableDirectory(path),
  fileIdentity: async (path) => await nodeFolderFileSystem.fileIdentity(path),
  readFile: async (path, encoding, maxBytes) => {
    const fileHandle = await open(path, "r");
    try {
      const contentBuffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await fileHandle.read(contentBuffer, 0, maxBytes, 0);
      return contentBuffer.subarray(0, bytesRead).toString(encoding);
    } finally {
      await fileHandle.close();
    }
  },
  openDirectory: async (path) => {
    const directory = await opendir(path);
    return {
      read: async () => (await directory.read())?.name ?? null,
      close: async () => await directory.close(),
    };
  },
  readdir: async (path) => readdir(path),
  stat: async (path) => stat(path),
};

function errorResponse(requestId: string, code: CorpusErrorCode, message: string): ErrorMessage {
  return errorSchema.parse({ type: "error", requestId, code, message });
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function frontmatterScalar(value: string): string | undefined {
  const trimmedValue = value.trim();
  if (trimmedValue.length === 0 || trimmedValue === "null" || trimmedValue === "~") {
    return undefined;
  }
  if (trimmedValue.startsWith("[") || trimmedValue.startsWith("{")) {
    return undefined;
  }
  if (trimmedValue.startsWith("\"") && trimmedValue.endsWith("\"")) {
    try {
      const parsedValue = JSON.parse(trimmedValue) as unknown;
      return typeof parsedValue === "string" && parsedValue.trim().length > 0
        ? parsedValue.trim()
        : undefined;
    } catch {
      return undefined;
    }
  }
  if (trimmedValue.startsWith("'") && trimmedValue.endsWith("'")) {
    const parsedValue = trimmedValue.slice(1, -1).replaceAll("''", "'").trim();
    return parsedValue.length > 0 ? parsedValue : undefined;
  }
  return trimmedValue;
}

function leadingFrontmatterLines(content: string): readonly string[] | undefined {
  const lines = content.split(/\r?\n/u);
  if ((lines[0] ?? "").trim() !== "---") {
    return undefined;
  }
  const closingIndex = lines.findIndex(
    (line, lineIndex) => lineIndex > 0 && /^---[ \t]*$/u.test(line),
  );
  return closingIndex === -1 ? undefined : lines.slice(1, closingIndex);
}

function titleFromFrontmatter(content: string): string | undefined {
  const lines = leadingFrontmatterLines(content);
  if (lines === undefined) {
    return undefined;
  }
  let title: string | undefined;
  for (const line of lines) {
    const titleMatch = /^title\s*:\s*(.*)$/u.exec(line);
    if (titleMatch !== null) {
      title = frontmatterScalar(titleMatch[1] ?? "");
    }
  }
  return title;
}

function contentWithoutFrontmatter(content: string): string {
  const lines = content.split(/\r?\n/u);
  if ((lines[0] ?? "").trim() !== "---") {
    return content;
  }
  const closingIndex = lines.findIndex(
    (line, lineIndex) => lineIndex > 0 && /^---[ \t]*$/u.test(line),
  );
  return closingIndex === -1 ? content : lines.slice(closingIndex + 1).join("\n");
}

function titleFromFirstHeading(content: string): string | undefined {
  let fenceCharacter = "";
  let fenceLength = 0;
  for (const line of contentWithoutFrontmatter(content).split(/\r?\n/u)) {
    const trimmedLine = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmedLine);
    if (fenceCharacter.length > 0) {
      if (
        fenceMatch !== null
        && fenceMatch[1]?.charAt(0) === fenceCharacter
        && fenceMatch[1].length >= fenceLength
        && /^(`{3,}|~{3,})\s*$/u.test(trimmedLine)
      ) {
        fenceCharacter = "";
        fenceLength = 0;
      }
      continue;
    }
    if (fenceMatch !== null) {
      fenceCharacter = fenceMatch[1]?.charAt(0) ?? "";
      fenceLength = fenceMatch[1]?.length ?? 0;
      continue;
    }
    const headingMatch = /^\s{0,3}#\s+(.+?)\s*$/u.exec(line);
    if (headingMatch !== null) {
      const heading = (headingMatch[1] ?? "").replace(/[ \t]+#+[ \t]*$/u, "").trim();
      return heading.length > 0 ? heading : undefined;
    }
  }
  return undefined;
}

export type LocalCorpusReaderOptions = Readonly<{
  nodeId: string;
  folder: CorpusAuthoringFolder;
  fileSystem?: CorpusFileSystem;
  now?: () => number;
  diagnostics?: (error: unknown) => void;
  platform?: NodeJS.Platform;
  traversalNow?: () => number;
}>;

/**
 * Pages listings of the host's authoring folder as it is now. A listing may span writes, so each
 * page carries its own read time; a cursor is honoured only while the folder is the one it began in.
 */
export class LocalCorpusReader implements Omit<CorpusReaderPort, "read" | "status"> {
  readonly #nodeId: string;
  readonly #folder: CorpusAuthoringFolder;
  readonly #fileSystem: CorpusFileSystem;
  readonly #now: () => number;
  readonly #diagnostics: (error: unknown) => void;
  readonly #platform: NodeJS.Platform;
  readonly #pathImplementation: typeof posix;
  readonly #traversals: CorpusTraversalRegistry;
  readonly #defaultTraversalOwner = createCorpusTraversalOwner();

  public constructor(options: LocalCorpusReaderOptions) {
    this.#nodeId = options.nodeId;
    this.#folder = options.folder;
    this.#fileSystem = options.fileSystem ?? nodeCorpusFileSystem;
    this.#now = options.now ?? Date.now;
    this.#diagnostics = options.diagnostics ?? console.error;
    this.#platform = options.platform ?? process.platform;
    this.#pathImplementation = this.#platform === "win32" ? win32 : posix;
    this.#traversals = new CorpusTraversalRegistry({
      fileSystem: traversalFileSystem(this.#fileSystem),
      now: options.traversalNow ?? (() => performance.now()),
    });
  }

  public createTraversalOwner(): CorpusTraversalOwner {
    return createCorpusTraversalOwner();
  }

  public async releaseTraversalOwner(owner: CorpusTraversalOwner): Promise<void> {
    await this.#traversals.releaseOwner(owner);
  }

  public async releaseTraversalCursor(owner: CorpusTraversalOwner, cursor: string): Promise<void> {
    await this.#traversals.releaseCursor(owner, cursor);
  }

  public async close(): Promise<void> {
    await this.#traversals.close();
  }

  public async list(
    message: CorpusListMessage,
    owner: CorpusTraversalOwner = this.#defaultTraversalOwner,
  ): Promise<ServerMessage> {
    const target = await this.pageTarget(message, owner, "documents");
    if ("type" in target) return target;
    const page = await this.guarded(
      message.requestId,
      async () => await this.listTraversalPage(message, owner, target),
    );
    return await this.confirmedPage(message.requestId, owner, target.root, page);
  }

  public async prefixes(
    message: CorpusPrefixesMessage,
    owner: CorpusTraversalOwner = this.#defaultTraversalOwner,
  ): Promise<ServerMessage> {
    const target = await this.pageTarget(message, owner, "prefixes");
    if ("type" in target) return target;
    const page = await this.guarded(
      message.requestId,
      async () => await this.prefixTraversalPage(message, owner, target),
    );
    return await this.confirmedPage(message.requestId, owner, target.root, page);
  }

  // The walk reads a live folder; one replaced or removed during it would answer with its stand-in or with nothing.
  private async confirmedPage(
    requestId: string,
    owner: CorpusTraversalOwner,
    root: CorpusTraversalRoot,
    page: ServerMessage,
  ): Promise<ServerMessage> {
    if (page.type !== "corpus.listing" && page.type !== "corpus.prefixListing") return page;
    const after = await this.resolveRoot();
    if (after.kind === "ready" && after.root.folderPath === root.folderPath && after.root.identity === root.identity) return page;
    if (page.nextCursor !== null) await this.#traversals.releaseCursor(owner, page.nextCursor);
    return errorResponse(requestId, "corpus-unavailable", after.kind === "unavailable" ? after.reason : FOLDER_CHANGED_REASON);
  }

  // Cheap refusals come first: the node, the path and the cursor are checked before the folder is touched.
  private async pageTarget(
    message: CorpusListMessage | CorpusPrefixesMessage,
    owner: CorpusTraversalOwner,
    kind: "documents" | "prefixes",
  ): Promise<PageTarget | ErrorMessage> {
    if (message.nodeId !== this.#nodeId) {
      return errorResponse(
        message.requestId,
        "machine-not-local",
        `Corpus access is only available on the local machine ${this.#nodeId}`,
      );
    }
    const prefixSegments = parseDirectoryRelativePath(message.prefix ?? "");
    if (prefixSegments === null) {
      return errorResponse(message.requestId, "path-outside-root", OUTSIDE_FOLDER_MESSAGE);
    }
    let cursorRoot: CorpusTraversalRoot | undefined;
    if (message.cursor !== undefined) {
      try {
        const cursorInfo = this.#traversals.cursorInfo(owner, message.cursor, kind);
        if (cursorInfo.prefixSegments.join("/") !== prefixSegments.join("/")) {
          return errorResponse(message.requestId, "validation-failed", "cursor prefix does not match the request");
        }
        cursorRoot = cursorInfo.root;
      } catch (error: unknown) {
        return this.traversalErrorResponse(message.requestId, error);
      }
    }
    const root = await this.resolveRoot();
    const changed = cursorRoot !== undefined && (root.kind === "unavailable"
      || root.root.folderPath !== cursorRoot.folderPath
      || root.root.identity !== cursorRoot.identity);
    if (changed && message.cursor !== undefined) await this.#traversals.releaseCursor(owner, message.cursor);
    if (root.kind === "unavailable") return errorResponse(message.requestId, "corpus-unavailable", root.reason);
    if (changed) return errorResponse(message.requestId, "corpus-unavailable", FOLDER_CHANGED_REASON);
    return { root: root.root, prefixSegments };
  }

  private async resolveRoot(): Promise<
    | Readonly<{ kind: "ready"; root: CorpusTraversalRoot }>
    | Readonly<{ kind: "unavailable"; reason: string }>
  > {
    const folder = await resolveAuthoringFolder(this.#folder, this.#fileSystem, this.#diagnostics);
    if (folder.kind === "unavailable") return folder;
    try {
      return { kind: "ready", root: { folderPath: folder.path, identity: await this.#fileSystem.fileIdentity(folder.path) } };
    } catch (error: unknown) {
      this.#diagnostics(error);
      return { kind: "unavailable", reason: "corpus folder is unreadable" };
    }
  }

  private async guarded(requestId: string, operation: () => Promise<ServerMessage>): Promise<ServerMessage> {
    try {
      return await operation();
    } catch (error: unknown) {
      this.#diagnostics(error);
      return errorResponse(requestId, "corpus-unavailable", READ_FAILURE_REASON);
    }
  }

  private readAt(): string {
    return new Date(this.#now()).toISOString();
  }

  private async listTraversalPage(
    message: CorpusListMessage,
    owner: CorpusTraversalOwner,
    target: PageTarget,
  ): Promise<ServerMessage> {
    const prefix = target.prefixSegments.join("/");
    let preparedRoot: PreparedTraversalRoot | undefined;
    if (message.cursor === undefined) {
      const rootResult = await this.prepareTraversalRoot(target.root.folderPath, target.prefixSegments);
      if (rootResult.kind === "path-outside-root") {
        return errorResponse(message.requestId, "path-outside-root", OUTSIDE_FOLDER_MESSAGE);
      }
      if (rootResult.kind === "empty") {
        return {
          type: "corpus.listing",
          requestId: message.requestId,
          prefix,
          nextCursor: null,
          documents: [],
          truncated: false,
          source: "host-folder",
          readAt: this.readAt(),
        };
      }
      preparedRoot = rootResult;
    }
    let page: Awaited<ReturnType<CorpusTraversalRegistry["documents"]>>;
    try {
      page = await this.#traversals.documents(owner, message.cursor === undefined
        ? {
            root: target.root,
            pathPolicy: preparedRoot!.pathPolicy,
            prefixSegments: target.prefixSegments,
            rootPath: preparedRoot!.rootPath,
            limit: message.limit ?? CORPUS_TRAVERSAL_PAGE_LIMIT,
          }
        : {
            cursor: message.cursor,
            limit: message.limit ?? CORPUS_TRAVERSAL_PAGE_LIMIT,
          });
    } catch (error: unknown) {
      return this.traversalErrorResponse(message.requestId, error);
    }
    try {
      const documents: CorpusListingMessage["documents"] = [];
      for (const candidate of page.candidates) {
        const modifiedDate = new Date(candidate.modifiedAtMilliseconds);
        if (!Number.isFinite(candidate.modifiedAtMilliseconds) || Number.isNaN(modifiedDate.getTime())) {
          throw new Error(`corpus document has an invalid modified time: ${candidate.relativePath}`);
        }
        const content = await this.#fileSystem.readFile(candidate.resolvedPath, "utf8", TITLE_PREFIX_BYTES);
        documents.push({
          relativePath: candidate.relativePath,
          title: titleFromFrontmatter(content)
            ?? titleFromFirstHeading(content)
            ?? candidate.entryName,
          kind: corpusDocumentKind(candidate.relativePath),
          modifiedAt: modifiedDate.toISOString(),
        });
      }
      return {
        type: "corpus.listing",
        requestId: message.requestId,
        prefix,
        ...(message.cursor === undefined ? {} : { cursor: message.cursor }),
        nextCursor: page.nextCursor,
        documents,
        truncated: !page.complete,
        source: "host-folder",
        readAt: this.readAt(),
      };
    } catch (error: unknown) {
      if (page.nextCursor !== null) await this.#traversals.releaseCursor(owner, page.nextCursor);
      throw error;
    }
  }

  private async prefixTraversalPage(
    message: CorpusPrefixesMessage,
    owner: CorpusTraversalOwner,
    target: PageTarget,
  ): Promise<ServerMessage> {
    const prefix = target.prefixSegments.join("/");
    let preparedRoot: PreparedTraversalRoot | undefined;
    if (message.cursor === undefined) {
      const rootResult = await this.prepareTraversalRoot(target.root.folderPath, target.prefixSegments);
      if (rootResult.kind === "path-outside-root") {
        return errorResponse(message.requestId, "path-outside-root", OUTSIDE_FOLDER_MESSAGE);
      }
      if (rootResult.kind === "empty") {
        return {
          type: "corpus.prefixListing",
          requestId: message.requestId,
          prefix,
          nextCursor: null,
          directDocumentCount: 0,
          prefixes: [],
          truncated: false,
          countsComplete: true,
          source: "host-folder",
          readAt: this.readAt(),
        };
      }
      preparedRoot = rootResult;
    }
    let page: Awaited<ReturnType<CorpusTraversalRegistry["prefixes"]>>;
    try {
      page = await this.#traversals.prefixes(owner, message.cursor === undefined
        ? {
            root: target.root,
            pathPolicy: preparedRoot!.pathPolicy,
            prefixSegments: target.prefixSegments,
            rootPath: preparedRoot!.rootPath,
            limit: message.limit ?? CORPUS_TRAVERSAL_PAGE_LIMIT,
          }
        : {
            cursor: message.cursor,
            limit: message.limit ?? CORPUS_TRAVERSAL_PAGE_LIMIT,
          });
    } catch (error: unknown) {
      return this.traversalErrorResponse(message.requestId, error);
    }
    return {
      type: "corpus.prefixListing",
      requestId: message.requestId,
      prefix,
      ...(message.cursor === undefined ? {} : { cursor: message.cursor }),
      nextCursor: page.nextCursor,
      directDocumentCount: page.directDocumentCount,
      prefixes: [...page.prefixes],
      truncated: !page.countsComplete,
      countsComplete: page.countsComplete,
      source: "host-folder",
      readAt: this.readAt(),
    };
  }

  private async prepareTraversalRoot(
    folderPath: string,
    prefixSegments: readonly string[],
  ): Promise<
    | PreparedTraversalRoot
    | Readonly<{ kind: "empty" }>
    | Readonly<{ kind: "path-outside-root" }>
  > {
    const relativePrefix = prefixSegments.join("/");
    if (isAgentProfilePath(relativePrefix) || isKnowledgePath(relativePrefix)) return { kind: "empty" };
    const inboxPath = this.#pathImplementation.join(folderPath, "_inbox");
    let resolvedInboxPath: string | undefined;
    try {
      resolvedInboxPath = await this.#fileSystem.realpath(inboxPath);
    } catch (error: unknown) {
      if (!isMissingPathError(error)) throw error;
    }
    const isRedacted = (candidatePath: string): boolean => {
      const relativePath = this.#pathImplementation.relative(folderPath, candidatePath);
      return isAgentProfilePath(relativePath) || isKnowledgePath(relativePath)
        || isInsideRoot(inboxPath, candidatePath, this.#platform)
        || (resolvedInboxPath !== undefined && isInsideRoot(resolvedInboxPath, candidatePath, this.#platform));
    };
    const requestedRootPath = this.#pathImplementation.join(folderPath, ...prefixSegments);
    let rootPath = requestedRootPath;
    try {
      rootPath = await this.#fileSystem.realpath(requestedRootPath);
    } catch (error: unknown) {
      if (!isMissingPathError(error)) throw error;
    }
    if (!isInsideRoot(folderPath, rootPath, this.#platform)) return { kind: "path-outside-root" };
    if (isRedacted(rootPath)) return { kind: "empty" };
    return {
      kind: "ready",
      rootPath,
      pathPolicy: {
        join: (...parts) => this.#pathImplementation.join(...parts),
        isValidRelativePath: (relativePath) =>
          !isAgentProfilePath(relativePath) && !isKnowledgePath(relativePath)
          && parseDirectoryRelativePath(relativePath) !== null,
        isInsideFolder: (candidatePath) => isInsideRoot(folderPath, candidatePath, this.#platform),
        isRedacted,
      },
    };
  }

  private traversalErrorResponse(requestId: string, error: unknown): ErrorMessage {
    if (!(error instanceof CorpusTraversalError)) {
      this.#diagnostics(error);
      return errorResponse(requestId, "corpus-unavailable", READ_FAILURE_REASON);
    }
    const validationFailure = error.failure === "malformed-cursor"
      || error.failure === "replayed-cursor"
      || error.failure === "wrong-owner";
    return errorResponse(
      requestId,
      validationFailure ? "validation-failed" : "corpus-unavailable",
      `corpus traversal ${error.failure}`,
    );
  }
}

export type ConfiguredCorpusReaderOptions = Readonly<{
  nodeId: string;
  authoringFolder: CorpusAuthoringFolder;
  diagnostics?: (error: unknown) => void;
}>;

// Documents, status and listings all read the host's authoring folder as it is now (CAI-3913, CAI-3937).
export function createConfiguredCorpusReader(
  options: ConfiguredCorpusReaderOptions,
): CorpusReaderPort {
  const diagnostics = options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics };
  const folderReader = new HostFolderCorpusReader({
    nodeId: options.nodeId,
    folder: options.authoringFolder,
    ...diagnostics,
  });
  const listings = new LocalCorpusReader({
    nodeId: options.nodeId,
    folder: options.authoringFolder,
    ...diagnostics,
  });
  return {
    read: async (message, signal) => await folderReader.read(message, signal),
    status: async (message) => await folderReader.status(message),
    list: async (message, owner) => await listings.list(message, owner),
    prefixes: async (message, owner) => await listings.prefixes(message, owner),
    createTraversalOwner: () => listings.createTraversalOwner(),
    releaseTraversalOwner: async (owner) => await listings.releaseTraversalOwner(owner),
    releaseTraversalCursor: async (owner, cursor) => await listings.releaseTraversalCursor(owner, cursor),
    close: async () => await listings.close(),
  };
}
