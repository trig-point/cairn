import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import {
  errorSchema,
  parseDirectoryRelativePath,
  type CorpusReadMessage,
  type CorpusStatusMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { isKnowledgePath } from "@cairn/corpus-core";
import { isAgentProfilePath } from "@cairn/corpus-core/aidb-root";
import { isInsideRoot } from "../directory/containment.ts";

const NOT_FOUND_MESSAGE = "The requested corpus document was not found";
export const OUTSIDE_FOLDER_MESSAGE = "The requested corpus path is outside the corpus folder";

/** The authoring folder this sidecar serves, or why it serves none. */
export type CorpusAuthoringFolder =
  | Readonly<{ kind: "configured"; path: string }>
  | Readonly<{ kind: "unavailable"; reason: string }>;

export interface CorpusFolderFileSystem {
  realpath(path: string): Promise<string>;
  isReadableDirectory(path: string): Promise<boolean>;
  /** Reads through one open handle and returns that handle's file identity with the text. */
  readFile(path: string, signal?: AbortSignal): Promise<Readonly<{ content: string; identity: string }>>;
  fileIdentity(path: string): Promise<string>;
}

export const nodeFolderFileSystem: CorpusFolderFileSystem = {
  realpath,
  isReadableDirectory: async (path) => {
    if (!(await stat(path)).isDirectory()) return false;
    await access(path, constants.R_OK | constants.X_OK);
    return true;
  },
  readFile: async (path, signal) => {
    const handle = await open(path, "r");
    try {
      const fileStat = await handle.stat({ bigint: true });
      const content = await handle.readFile({ encoding: "utf8", signal });
      return { content, identity: `${String(fileStat.dev)}:${String(fileStat.ino)}` };
    } finally {
      await handle.close();
    }
  },
  fileIdentity: async (path) => {
    const fileStat = await stat(path, { bigint: true });
    return `${String(fileStat.dev)}:${String(fileStat.ino)}`;
  },
};

const READ_ATTEMPTS = 2;

/** Only the canonical machine's own sidecar serves its folder; anything else is refused by name. */
export function authoringFolderFor(config: CairnConfig, platform: NodeJS.Platform = process.platform): CorpusAuthoringFolder {
  const canonicalNodeId = config.corpus.canonicalNodeId;
  if (canonicalNodeId !== config.daemon.nodeId) {
    return { kind: "unavailable", reason: `the corpus folder is on ${canonicalNodeId ?? "no machine"}` };
  }
  const authoringRoot = config.corpus.authoringRoot;
  if (authoringRoot === undefined) return { kind: "unavailable", reason: "corpus.authoringRoot is not configured" };
  const pathImplementation = platform === "win32" ? win32 : posix;
  if (!pathImplementation.isAbsolute(authoringRoot)) {
    return { kind: "unavailable", reason: "corpus.authoringRoot is not an absolute path" };
  }
  return { kind: "configured", path: authoringRoot };
}

/** Resolved on every request, so a moved folder or a retargeted link is seen at once. */
export async function resolveAuthoringFolder(
  folder: CorpusAuthoringFolder,
  fileSystem: Pick<CorpusFolderFileSystem, "realpath" | "isReadableDirectory">,
  diagnostics: (error: unknown) => void,
): Promise<CorpusAuthoringFolder> {
  if (folder.kind === "unavailable") return folder;
  try {
    const resolvedPath = await fileSystem.realpath(folder.path);
    if (!(await fileSystem.isReadableDirectory(resolvedPath))) {
      return { kind: "unavailable", reason: "corpus folder is not a directory" };
    }
    return { kind: "configured", path: resolvedPath };
  } catch (error: unknown) {
    diagnostics(error);
    return { kind: "unavailable", reason: isMissing(error) ? "corpus folder is missing" : "corpus folder is unreadable" };
  }
}

function errorResponse(
  requestId: string,
  code: "corpus-unavailable" | "machine-not-local" | "not-found" | "path-outside-root",
  message: string,
): ErrorMessage {
  return errorSchema.parse({ type: "error", requestId, code, message });
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * Serves documents and status from the host's authoring folder as it is now. Corpus writes replace
 * a file by rename, so one open of the resolved path reads the whole old or the whole new document.
 */
export class HostFolderCorpusReader {
  readonly #nodeId: string;
  readonly #folder: CorpusAuthoringFolder;
  readonly #fileSystem: CorpusFolderFileSystem;
  readonly #now: () => number;
  readonly #diagnostics: (error: unknown) => void;
  readonly #platform: NodeJS.Platform;
  readonly #pathImplementation: typeof posix;

  public constructor(options: Readonly<{
    nodeId: string;
    folder: CorpusAuthoringFolder;
    fileSystem?: CorpusFolderFileSystem;
    now?: () => number;
    diagnostics?: (error: unknown) => void;
    platform?: NodeJS.Platform;
  }>) {
    this.#nodeId = options.nodeId;
    this.#folder = options.folder;
    this.#fileSystem = options.fileSystem ?? nodeFolderFileSystem;
    this.#now = options.now ?? Date.now;
    this.#diagnostics = options.diagnostics ?? console.error;
    this.#platform = options.platform ?? process.platform;
    this.#pathImplementation = this.#platform === "win32" ? win32 : posix;
  }

  public async read(message: CorpusReadMessage, signal?: AbortSignal): Promise<ServerMessage> {
    if (message.nodeId !== this.#nodeId) return this.#notLocal(message.requestId);
    const pathSegments = parseDirectoryRelativePath(message.relativePath);
    if (pathSegments === null) return errorResponse(message.requestId, "path-outside-root", OUTSIDE_FOLDER_MESSAGE);
    const relativePath = pathSegments.join("/");
    if (pathSegments[0] === "_inbox" || isAgentProfilePath(relativePath) || isKnowledgePath(relativePath)) {
      return errorResponse(message.requestId, "not-found", NOT_FOUND_MESSAGE);
    }
    const folder = await this.#resolveFolder();
    if (folder.kind === "unavailable") return errorResponse(message.requestId, "corpus-unavailable", folder.reason);
    for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
      const outcome = await this.#readInside(message, folder.path, pathSegments, signal);
      if (outcome !== "changed") return outcome;
    }
    return errorResponse(message.requestId, "not-found", NOT_FOUND_MESSAGE);
  }

  // "changed" means the path no longer names the file that was read: a rename replaced it, or a link swap moved it.
  async #readInside(
    message: CorpusReadMessage,
    folderPath: string,
    pathSegments: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<ServerMessage | "changed"> {
    let documentPath: string;
    try {
      documentPath = await this.#fileSystem.realpath(this.#pathImplementation.join(folderPath, ...pathSegments));
    } catch {
      return errorResponse(message.requestId, "not-found", NOT_FOUND_MESSAGE);
    }
    if (!isInsideRoot(folderPath, documentPath, this.#platform)) {
      return errorResponse(message.requestId, "path-outside-root", OUTSIDE_FOLDER_MESSAGE);
    }
    const resolvedRelativePath = this.#pathImplementation.relative(folderPath, documentPath);
    if (isAgentProfilePath(resolvedRelativePath) || isKnowledgePath(resolvedRelativePath)) {
      return errorResponse(message.requestId, "not-found", NOT_FOUND_MESSAGE);
    }
    let insideInbox: boolean;
    try {
      insideInbox = await this.#isInsideInbox(folderPath, documentPath);
    } catch (error: unknown) {
      this.#diagnostics(error);
      return errorResponse(message.requestId, "corpus-unavailable", "corpus inbox is unreadable");
    }
    if (insideInbox) return errorResponse(message.requestId, "not-found", NOT_FOUND_MESSAGE);
    let read: Readonly<{ content: string; identity: string }>;
    try {
      read = await this.#fileSystem.readFile(documentPath, signal);
      const stillThere = await this.#fileSystem.realpath(documentPath) === documentPath
        && await this.#fileSystem.fileIdentity(documentPath) === read.identity;
      if (!stillThere) return "changed";
    } catch {
      return errorResponse(message.requestId, "not-found", NOT_FOUND_MESSAGE);
    }
    return {
      type: "corpus.document",
      requestId: message.requestId,
      relativePath: message.relativePath,
      content: read.content,
      source: "host-folder",
      readAt: new Date(this.#now()).toISOString(),
    };
  }

  public async status(message: CorpusStatusMessage): Promise<ServerMessage> {
    if (message.nodeId !== this.#nodeId) return this.#notLocal(message.requestId);
    const folder = await this.#resolveFolder();
    if (folder.kind === "unavailable") return errorResponse(message.requestId, "corpus-unavailable", folder.reason);
    return {
      type: "corpus.state",
      requestId: message.requestId,
      source: "host-folder",
      readAt: new Date(this.#now()).toISOString(),
    };
  }

  #notLocal(requestId: string): ErrorMessage {
    return errorResponse(requestId, "machine-not-local", `Corpus access is only available on the local machine ${this.#nodeId}`);
  }

  async #resolveFolder(): Promise<CorpusAuthoringFolder> {
    return await resolveAuthoringFolder(this.#folder, this.#fileSystem, this.#diagnostics);
  }

  // A link under the folder that resolves into the inbox stays hidden, whether or not _inbox is itself a link.
  async #isInsideInbox(folderPath: string, documentPath: string): Promise<boolean> {
    const inboxPath = this.#pathImplementation.join(folderPath, "_inbox");
    if (isInsideRoot(inboxPath, documentPath, this.#platform)) return true;
    try {
      return isInsideRoot(await this.#fileSystem.realpath(inboxPath), documentPath, this.#platform);
    } catch (error: unknown) {
      if (isMissing(error)) return false;
      throw error;
    }
  }
}
