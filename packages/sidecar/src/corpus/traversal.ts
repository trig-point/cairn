import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";

const CORPUS_TRAVERSAL_IDLE_TTL_MILLISECONDS = 120_000;
const CORPUS_TRAVERSAL_MAX_STATES = 64;
const CORPUS_TRAVERSAL_MAX_FRAMES = 64;
const CORPUS_TRAVERSAL_MAX_HANDLES = 1_024;
const CORPUS_TRAVERSAL_MAX_TOMBSTONES = 256;
const CORPUS_TRAVERSAL_WORK_LIMIT = 5_000;
export const CORPUS_TRAVERSAL_PAGE_LIMIT = 500;

const CURSOR_PATTERN = /^c1_[A-Za-z0-9_-]{32}$/u;

export type CorpusTraversalOwner = Readonly<{ capability: symbol }>;

/** The resolved folder a traversal started in; a later page checks the folder is still this one. */
export type CorpusTraversalRoot = Readonly<{
  folderPath: string;
  identity: string;
}>;

export type CorpusTraversalStat = Readonly<{
  mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
}>;

export interface CorpusTraversalDirectoryHandle {
  read(): Promise<string | null>;
  close(): Promise<void>;
}

export interface CorpusTraversalFileSystem {
  openDirectory(path: string): Promise<CorpusTraversalDirectoryHandle>;
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<CorpusTraversalStat>;
}

export type CorpusTraversalPathPolicy = Readonly<{
  join(...parts: readonly string[]): string;
  isValidRelativePath(relativePath: string): boolean;
  isInsideFolder(candidatePath: string): boolean;
  isRedacted(candidatePath: string): boolean;
}>;

export type CorpusDocumentCandidate = Readonly<{
  relativePath: string;
  entryName: string;
  resolvedPath: string;
  modifiedAtMilliseconds: number;
}>;

export type CorpusDocumentTraversalPage = Readonly<{
  candidates: readonly CorpusDocumentCandidate[];
  nextCursor: string | null;
  complete: boolean;
  inspectedEntries: number;
}>;

export type CorpusPrefixCandidate = Readonly<{
  relativePath: string;
  documentCount: number;
  countComplete: boolean;
}>;

export type CorpusPrefixTraversalPage = Readonly<{
  directDocumentCount: number;
  prefixes: readonly CorpusPrefixCandidate[];
  countsComplete: boolean;
  nextCursor: string | null;
  inspectedEntries: number;
}>;

export type CorpusTraversalFailure =
  | "cancelled"
  | "capacity-exhausted"
  | "depth-exhausted"
  | "expired-cursor"
  | "malformed-cursor"
  | "replayed-cursor"
  | "unknown-cursor"
  | "wrong-owner";

export class CorpusTraversalError extends Error {
  public readonly failure: CorpusTraversalFailure;

  public constructor(failure: CorpusTraversalFailure) {
    super(failure);
    this.name = "CorpusTraversalError";
    this.failure = failure;
  }
}

type ManagedDirectoryHandle = Readonly<{
  read(): Promise<string | null>;
  close(): Promise<void>;
}>;

type TraversalFrame = Readonly<{
  handle: ManagedDirectoryHandle;
  resolvedPath: string;
  relativeSegments: readonly string[];
}>;

type BaseTraversalState = {
  readonly owner: CorpusTraversalOwner;
  readonly root: CorpusTraversalRoot;
  readonly pathPolicy: CorpusTraversalPathPolicy;
  readonly prefixSegments: readonly string[];
  readonly rootPath: string;
  readonly frames: TraversalFrame[];
  cursor: string | null;
  idleSince: number | null;
  inUse: boolean;
  cancelled: boolean;
  closed: boolean;
  openHandleCount: number;
  operationInspectedEntries: number;
};

type DocumentTraversalState = BaseTraversalState & {
  readonly kind: "documents";
  initialized: boolean;
  complete: boolean;
};

type PrefixTraversalState = BaseTraversalState & {
  readonly kind: "prefixes";
  phase: "discover" | "count" | "complete";
  initialized: boolean;
  directDocumentCount: number;
  activeChild: Readonly<{
    relativePath: string;
    documentCount: number;
  }> | null;
};

type TraversalState = DocumentTraversalState | PrefixTraversalState;

type TraversalRegistryOptions = Readonly<{
  fileSystem: CorpusTraversalFileSystem;
  now?: () => number;
  cursorBytes?: () => Uint8Array;
  idleTtlMilliseconds?: number;
  maxStates?: number;
  maxFrames?: number;
  maxHandles?: number;
  maxTombstones?: number;
  workLimit?: number;
}>;

function newCursor(cursorBytes: () => Uint8Array): string {
  const bytes = cursorBytes();
  if (bytes.byteLength !== 24) {
    throw new Error("cursor source must return exactly 24 bytes");
  }
  return `c1_${Buffer.from(bytes).toString("base64url")}`;
}

function isMarkdown(entryName: string): boolean {
  return entryName.toLowerCase().endsWith(".md");
}

function isUsableEntryName(entryName: string): boolean {
  return entryName.length > 0 && entryName !== "." && entryName !== "..";
}

export function createCorpusTraversalOwner(): CorpusTraversalOwner {
  return Object.freeze({ capability: Symbol("corpus-traversal-owner") });
}

export class CorpusTraversalRegistry {
  readonly #fileSystem: CorpusTraversalFileSystem;
  readonly #now: () => number;
  readonly #cursorBytes: () => Uint8Array;
  readonly #idleTtlMilliseconds: number;
  readonly #maxStates: number;
  readonly #maxFrames: number;
  readonly #maxHandles: number;
  readonly #maxTombstones: number;
  readonly #workLimit: number;
  readonly #states = new Set<TraversalState>();
  readonly #statesByCursor = new Map<string, TraversalState>();
  readonly #tombstones = new Map<string, Readonly<{
    owner: CorpusTraversalOwner;
    failure: "expired-cursor" | "replayed-cursor";
  }>>();
  readonly #closeWaiters = new Map<TraversalState, Array<() => void>>();
  #openHandleCount = 0;
  #closed = false;

  public constructor(options: TraversalRegistryOptions) {
    this.#fileSystem = options.fileSystem;
    this.#now = options.now ?? (() => performance.now());
    this.#cursorBytes = options.cursorBytes ?? (() => randomBytes(24));
    this.#idleTtlMilliseconds = options.idleTtlMilliseconds ?? CORPUS_TRAVERSAL_IDLE_TTL_MILLISECONDS;
    this.#maxStates = options.maxStates ?? CORPUS_TRAVERSAL_MAX_STATES;
    this.#maxFrames = options.maxFrames ?? CORPUS_TRAVERSAL_MAX_FRAMES;
    this.#maxHandles = options.maxHandles ?? CORPUS_TRAVERSAL_MAX_HANDLES;
    this.#maxTombstones = options.maxTombstones ?? CORPUS_TRAVERSAL_MAX_TOMBSTONES;
    this.#workLimit = options.workLimit ?? CORPUS_TRAVERSAL_WORK_LIMIT;
  }

  public async documents(
    owner: CorpusTraversalOwner,
    request: Readonly<{
      cursor?: string;
      root?: CorpusTraversalRoot;
      pathPolicy?: CorpusTraversalPathPolicy;
      prefixSegments?: readonly string[];
      rootPath?: string;
      limit: number;
    }>,
  ): Promise<CorpusDocumentTraversalPage> {
    const state = request.cursor === undefined
      ? this.reserveDocumentState(owner, request)
      : this.consumeCursor(owner, request.cursor, "documents");
    state.operationInspectedEntries = 0;
    try {
      const candidates = await this.readDocumentPage(state, request.limit);
      const nextCursor = state.complete ? null : this.publishSuccessor(state);
      if (state.complete) await this.closeState(state);
      return {
        candidates,
        nextCursor,
        complete: state.complete,
        inspectedEntries: state.operationInspectedEntries,
      };
    } catch (error: unknown) {
      await this.closeState(state);
      throw error;
    } finally {
      await this.finishUse(state);
    }
  }

  public async prefixes(
    owner: CorpusTraversalOwner,
    request: Readonly<{
      cursor?: string;
      root?: CorpusTraversalRoot;
      pathPolicy?: CorpusTraversalPathPolicy;
      prefixSegments?: readonly string[];
      rootPath?: string;
      limit: number;
    }>,
  ): Promise<CorpusPrefixTraversalPage> {
    const state = request.cursor === undefined
      ? this.reservePrefixState(owner, request)
      : this.consumeCursor(owner, request.cursor, "prefixes");
    state.operationInspectedEntries = 0;
    try {
      const prefixes = await this.readPrefixPage(state, request.limit);
      const countsComplete = state.phase === "complete";
      const nextCursor = countsComplete ? null : this.publishSuccessor(state);
      if (countsComplete) await this.closeState(state);
      return {
        directDocumentCount: state.directDocumentCount,
        prefixes,
        countsComplete,
        nextCursor,
        inspectedEntries: state.operationInspectedEntries,
      };
    } catch (error: unknown) {
      await this.closeState(state);
      throw error;
    } finally {
      await this.finishUse(state);
    }
  }

  public async releaseCursor(owner: CorpusTraversalOwner, cursor: string): Promise<void> {
    const state = this.#statesByCursor.get(cursor);
    if (state === undefined || state.owner !== owner) return;
    await this.closeState(state);
  }

  public cursorInfo(
    owner: CorpusTraversalOwner,
    cursor: string,
    expectedKind: TraversalState["kind"],
  ): Readonly<{
    root: CorpusTraversalRoot;
    prefixSegments: readonly string[];
  }> {
    this.expireIdleStates();
    if (!CURSOR_PATTERN.test(cursor)) throw new CorpusTraversalError("malformed-cursor");
    const state = this.#statesByCursor.get(cursor);
    if (state === undefined) {
      const tombstone = this.#tombstones.get(cursor);
      if (tombstone !== undefined) {
        throw new CorpusTraversalError(tombstone.owner === owner ? tombstone.failure : "wrong-owner");
      }
      throw new CorpusTraversalError("unknown-cursor");
    }
    if (state.owner !== owner) throw new CorpusTraversalError("wrong-owner");
    if (state.kind !== expectedKind) throw new CorpusTraversalError("replayed-cursor");
    return { root: state.root, prefixSegments: state.prefixSegments };
  }

  public async releaseOwner(owner: CorpusTraversalOwner): Promise<void> {
    const releases: Promise<void>[] = [];
    for (const state of this.#states) {
      if (state.owner !== owner) continue;
      state.cancelled = true;
      this.removePublishedCursor(state);
      releases.push(state.inUse ? this.waitForClose(state) : this.closeState(state));
    }
    await Promise.all(releases);
  }

  public async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.all([...this.#states].map(async (state) => {
      state.cancelled = true;
      this.removePublishedCursor(state);
      if (state.inUse) await this.waitForClose(state);
      else await this.closeState(state);
    }));
    this.#tombstones.clear();
  }

  public diagnostics(): Readonly<{
    liveStates: number;
    openHandles: number;
    replayTombstones: number;
    peakFrames: number;
  }> {
    let peakFrames = 0;
    for (const state of this.#states) peakFrames = Math.max(peakFrames, state.frames.length);
    return {
      liveStates: this.#states.size,
      openHandles: this.#openHandleCount,
      replayTombstones: this.#tombstones.size,
      peakFrames,
    };
  }

  private reserveDocumentState(
    owner: CorpusTraversalOwner,
    request: Readonly<{
      root?: CorpusTraversalRoot;
      pathPolicy?: CorpusTraversalPathPolicy;
      prefixSegments?: readonly string[];
      rootPath?: string;
    }>,
  ): DocumentTraversalState {
    const base = this.reserveBaseState(owner, request);
    const state: DocumentTraversalState = {
      ...base,
      kind: "documents",
      initialized: false,
      complete: false,
    };
    this.#states.add(state);
    return state;
  }

  private reservePrefixState(
    owner: CorpusTraversalOwner,
    request: Readonly<{
      root?: CorpusTraversalRoot;
      pathPolicy?: CorpusTraversalPathPolicy;
      prefixSegments?: readonly string[];
      rootPath?: string;
    }>,
  ): PrefixTraversalState {
    const base = this.reserveBaseState(owner, request);
    const state: PrefixTraversalState = {
      ...base,
      kind: "prefixes",
      phase: "discover",
      initialized: false,
      directDocumentCount: 0,
      activeChild: null,
    };
    this.#states.add(state);
    return state;
  }

  private reserveBaseState(
    owner: CorpusTraversalOwner,
    request: Readonly<{
      root?: CorpusTraversalRoot;
      pathPolicy?: CorpusTraversalPathPolicy;
      prefixSegments?: readonly string[];
      rootPath?: string;
    }>,
  ): BaseTraversalState {
    this.expireIdleStates();
    if (this.#closed) throw new CorpusTraversalError("cancelled");
    if (this.#states.size >= this.#maxStates) throw new CorpusTraversalError("capacity-exhausted");
    if (request.root === undefined
      || request.pathPolicy === undefined
      || request.prefixSegments === undefined
      || request.rootPath === undefined) {
      throw new CorpusTraversalError("unknown-cursor");
    }
    return {
      owner,
      root: request.root,
      pathPolicy: request.pathPolicy,
      prefixSegments: request.prefixSegments,
      rootPath: request.rootPath,
      frames: [],
      cursor: null,
      idleSince: null,
      inUse: true,
      cancelled: false,
      closed: false,
      openHandleCount: 0,
      operationInspectedEntries: 0,
    };
  }

  private consumeCursor(
    owner: CorpusTraversalOwner,
    cursor: string,
    expectedKind: "documents",
  ): DocumentTraversalState;
  private consumeCursor(
    owner: CorpusTraversalOwner,
    cursor: string,
    expectedKind: "prefixes",
  ): PrefixTraversalState;
  private consumeCursor(
    owner: CorpusTraversalOwner,
    cursor: string,
    expectedKind: TraversalState["kind"],
  ): TraversalState {
    this.expireIdleStates();
    if (!CURSOR_PATTERN.test(cursor)) throw new CorpusTraversalError("malformed-cursor");
    const state = this.#statesByCursor.get(cursor);
    if (state === undefined) {
      const tombstoneOwner = this.#tombstones.get(cursor);
      if (tombstoneOwner !== undefined) {
        throw new CorpusTraversalError(
          tombstoneOwner.owner === owner ? tombstoneOwner.failure : "wrong-owner",
        );
      }
      throw new CorpusTraversalError("unknown-cursor");
    }
    if (state.owner !== owner) throw new CorpusTraversalError("wrong-owner");
    if (state.kind !== expectedKind) throw new CorpusTraversalError("replayed-cursor");
    this.#statesByCursor.delete(cursor);
    state.cursor = null;
    state.idleSince = null;
    state.inUse = true;
    this.addTombstone(cursor, owner, "replayed-cursor");
    return state;
  }

  private async readDocumentPage(
    state: DocumentTraversalState,
    requestedLimit: number,
  ): Promise<readonly CorpusDocumentCandidate[]> {
    const limit = Math.min(requestedLimit, CORPUS_TRAVERSAL_PAGE_LIMIT);
    const candidates: CorpusDocumentCandidate[] = [];
    if (!state.initialized) {
      state.initialized = true;
      const rootFrame = await this.openFrame(state, state.rootPath, state.prefixSegments);
      if (rootFrame === null) {
        state.complete = true;
        return candidates;
      }
      state.frames.push(rootFrame);
    }
    while (candidates.length < limit && state.operationInspectedEntries < this.#workLimit) {
      this.assertActive(state);
      const frame = state.frames.at(-1);
      if (frame === undefined) {
        state.complete = true;
        break;
      }
      const entryName = await frame.handle.read();
      this.assertActive(state);
      if (entryName === null) {
        state.frames.pop();
        await frame.handle.close();
        continue;
      }
      state.operationInspectedEntries += 1;
      const candidate = await this.inspectDocumentEntry(state, frame, entryName);
      if (candidate !== null) candidates.push(candidate);
    }
    return candidates;
  }

  private async inspectDocumentEntry(
    state: DocumentTraversalState,
    frame: TraversalFrame,
    entryName: string,
  ): Promise<CorpusDocumentCandidate | null> {
    if (!isUsableEntryName(entryName)) return null;
    const relativeSegments = [...frame.relativeSegments, entryName];
    const relativePath = relativeSegments.join("/");
    if (!state.pathPolicy.isValidRelativePath(relativePath) || relativeSegments[0] === "_inbox") return null;
    const entryPath = state.pathPolicy.join(frame.resolvedPath, entryName);
    const inspected = await this.inspectPath(state, entryPath);
    if (inspected === null) return null;
    if (inspected.stat.isDirectory()) {
      if (inspected.isSymbolicLink) return null;
      const childFrame = await this.openFrame(state, inspected.resolvedPath, relativeSegments);
      if (childFrame !== null) state.frames.push(childFrame);
      return null;
    }
    if (!inspected.stat.isFile() || !isMarkdown(entryName)) return null;
    return {
      relativePath,
      entryName,
      resolvedPath: inspected.resolvedPath,
      modifiedAtMilliseconds: inspected.stat.mtimeMs,
    };
  }

  private async readPrefixPage(
    state: PrefixTraversalState,
    requestedLimit: number,
  ): Promise<readonly CorpusPrefixCandidate[]> {
    const limit = Math.min(requestedLimit, CORPUS_TRAVERSAL_PAGE_LIMIT);
    const prefixes: CorpusPrefixCandidate[] = [];
    if (!state.initialized) {
      state.initialized = true;
      const rootFrame = await this.openFrame(state, state.rootPath, state.prefixSegments);
      if (rootFrame === null) {
        state.phase = "complete";
        return prefixes;
      }
      state.frames.push(rootFrame);
    }
    while (
      prefixes.length < limit
      && state.operationInspectedEntries < this.#workLimit
      && state.phase !== "complete"
    ) {
      this.assertActive(state);
      if (state.phase === "discover") {
        const countingStarted = await this.discoverPrefixEntry(state, prefixes);
        if (countingStarted && prefixes.length > 0) break;
      } else {
        await this.countPrefixEntry(state, prefixes);
      }
    }
    return prefixes;
  }

  private async discoverPrefixEntry(
    state: PrefixTraversalState,
    prefixes: CorpusPrefixCandidate[],
  ): Promise<boolean> {
    const frame = state.frames[0];
    if (frame === undefined) {
      state.phase = "complete";
      return false;
    }
    const entryName = await frame.handle.read();
    this.assertActive(state);
    if (entryName === null) {
      state.frames.pop();
      await frame.handle.close();
      state.phase = "count";
      const countFrame = await this.openFrame(state, state.rootPath, state.prefixSegments);
      if (countFrame === null) state.phase = "complete";
      else state.frames.push(countFrame);
      return state.phase === "count";
    }
    state.operationInspectedEntries += 1;
    if (!isUsableEntryName(entryName)) return false;
    const relativeSegments = [...frame.relativeSegments, entryName];
    const relativePath = relativeSegments.join("/");
    if (!state.pathPolicy.isValidRelativePath(relativePath) || relativeSegments[0] === "_inbox") return false;
    const inspected = await this.inspectPath(state, state.pathPolicy.join(frame.resolvedPath, entryName));
    if (inspected === null) return false;
    if (inspected.stat.isDirectory() && !inspected.isSymbolicLink) {
      prefixes.push({ relativePath, documentCount: 0, countComplete: false });
    } else if (inspected.stat.isFile() && isMarkdown(entryName)) {
      state.directDocumentCount += 1;
    }
    return false;
  }

  private async countPrefixEntry(
    state: PrefixTraversalState,
    prefixes: CorpusPrefixCandidate[],
  ): Promise<void> {
    if (state.activeChild !== null) {
      await this.continueChildCount(state, prefixes);
      return;
    }
    const parentFrame = state.frames[0];
    if (parentFrame === undefined) {
      state.phase = "complete";
      return;
    }
    const entryName = await parentFrame.handle.read();
    this.assertActive(state);
    if (entryName === null) {
      state.frames.pop();
      await parentFrame.handle.close();
      state.phase = "complete";
      return;
    }
    state.operationInspectedEntries += 1;
    if (!isUsableEntryName(entryName)) return;
    const relativeSegments = [...parentFrame.relativeSegments, entryName];
    const relativePath = relativeSegments.join("/");
    if (!state.pathPolicy.isValidRelativePath(relativePath) || relativeSegments[0] === "_inbox") return;
    const inspected = await this.inspectPath(state, state.pathPolicy.join(parentFrame.resolvedPath, entryName));
    if (inspected === null || !inspected.stat.isDirectory() || inspected.isSymbolicLink) return;
    const childFrame = await this.openFrame(state, inspected.resolvedPath, relativeSegments);
    if (childFrame === null) {
      prefixes.push({ relativePath, documentCount: 0, countComplete: true });
      return;
    }
    state.activeChild = { relativePath, documentCount: 0 };
    state.frames.push(childFrame);
  }

  private async continueChildCount(
    state: PrefixTraversalState,
    prefixes: CorpusPrefixCandidate[],
  ): Promise<void> {
    const frame = state.frames.at(-1);
    if (frame === undefined || state.activeChild === null) throw new Error("prefix traversal state is inconsistent");
    if (state.frames.length === 1) {
      prefixes.push({ ...state.activeChild, countComplete: true });
      state.activeChild = null;
      return;
    }
    const entryName = await frame.handle.read();
    this.assertActive(state);
    if (entryName === null) {
      state.frames.pop();
      await frame.handle.close();
      if (state.frames.length === 1) {
        prefixes.push({ ...state.activeChild, countComplete: true });
        state.activeChild = null;
      }
      return;
    }
    state.operationInspectedEntries += 1;
    if (!isUsableEntryName(entryName)) return;
    const relativeSegments = [...frame.relativeSegments, entryName];
    const relativePath = relativeSegments.join("/");
    if (!state.pathPolicy.isValidRelativePath(relativePath) || relativeSegments[0] === "_inbox") return;
    const inspected = await this.inspectPath(state, state.pathPolicy.join(frame.resolvedPath, entryName));
    if (inspected === null) return;
    if (inspected.stat.isDirectory()) {
      if (inspected.isSymbolicLink) return;
      const childFrame = await this.openFrame(state, inspected.resolvedPath, relativeSegments);
      if (childFrame !== null) state.frames.push(childFrame);
    } else if (inspected.stat.isFile() && isMarkdown(entryName)) {
      state.activeChild = {
        relativePath: state.activeChild.relativePath,
        documentCount: state.activeChild.documentCount + 1,
      };
    }
  }

  private async inspectPath(
    state: TraversalState,
    entryPath: string,
  ): Promise<Readonly<{
    resolvedPath: string;
    stat: CorpusTraversalStat;
    isSymbolicLink: boolean;
  }> | null> {
    let resolvedPath: string;
    try {
      resolvedPath = await this.#fileSystem.realpath(entryPath);
    } catch (error: unknown) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
    if (!state.pathPolicy.isInsideFolder(resolvedPath) || state.pathPolicy.isRedacted(resolvedPath)) return null;
    let entryStat: CorpusTraversalStat;
    try {
      entryStat = await this.#fileSystem.stat(resolvedPath);
    } catch (error: unknown) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
    return { resolvedPath, stat: entryStat, isSymbolicLink: resolvedPath !== entryPath };
  }

  private async openFrame(
    state: TraversalState,
    directoryPath: string,
    relativeSegments: readonly string[],
  ): Promise<TraversalFrame | null> {
    if (state.frames.length >= this.#maxFrames) throw new CorpusTraversalError("depth-exhausted");
    if (this.#openHandleCount >= this.#maxHandles) throw new CorpusTraversalError("capacity-exhausted");
    this.#openHandleCount += 1;
    state.openHandleCount += 1;
    let sourceHandle: CorpusTraversalDirectoryHandle;
    try {
      sourceHandle = await this.#fileSystem.openDirectory(directoryPath);
    } catch (error: unknown) {
      this.releaseHandleReservation(state);
      if (isMissingPathError(error) || errorCode(error) === "ENOTDIR") return null;
      throw error;
    }
    let closed = false;
    const handle: ManagedDirectoryHandle = {
      read: async () => await sourceHandle.read(),
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await sourceHandle.close();
        } finally {
          this.releaseHandleReservation(state);
        }
      },
    };
    return { handle, resolvedPath: directoryPath, relativeSegments };
  }

  private releaseHandleReservation(state: TraversalState): void {
    state.openHandleCount -= 1;
    this.#openHandleCount -= 1;
  }

  private publishSuccessor(state: TraversalState): string {
    this.assertActive(state);
    let cursor = newCursor(this.#cursorBytes);
    while (this.#statesByCursor.has(cursor) || this.#tombstones.has(cursor)) {
      cursor = newCursor(this.#cursorBytes);
    }
    state.cursor = cursor;
    state.idleSince = this.#now();
    this.#statesByCursor.set(cursor, state);
    return cursor;
  }

  private async finishUse(state: TraversalState): Promise<void> {
    state.inUse = false;
    if (state.cancelled && !state.closed) await this.closeState(state);
  }

  private async closeState(state: TraversalState): Promise<void> {
    if (state.closed) return;
    state.cancelled = true;
    state.closed = true;
    this.removePublishedCursor(state);
    this.#states.delete(state);
    const frames = state.frames.splice(0);
    try {
      await Promise.all(frames.map(async (frame) => {
        try {
          await frame.handle.close();
        } catch {
          // Cleanup continues so every reserved handle is released exactly once.
        }
      }));
    } finally {
      const waiters = this.#closeWaiters.get(state) ?? [];
      this.#closeWaiters.delete(state);
      for (const resolveWaiter of waiters) resolveWaiter();
    }
  }

  private async waitForClose(state: TraversalState): Promise<void> {
    if (state.closed) return;
    await new Promise<void>((resolveClose) => {
      const waiters = this.#closeWaiters.get(state) ?? [];
      waiters.push(resolveClose);
      this.#closeWaiters.set(state, waiters);
    });
  }

  private removePublishedCursor(state: TraversalState): void {
    if (state.cursor === null) return;
    this.#statesByCursor.delete(state.cursor);
    state.cursor = null;
    state.idleSince = null;
  }

  private expireIdleStates(): void {
    const now = this.#now();
    for (const state of [...this.#states]) {
      if (state.inUse || state.idleSince === null) continue;
      if (now - state.idleSince < this.#idleTtlMilliseconds) continue;
      const expiredCursor = state.cursor;
      void this.closeState(state);
      if (expiredCursor !== null) this.addTombstone(expiredCursor, state.owner, "expired-cursor");
    }
  }

  private addTombstone(
    cursor: string,
    owner: CorpusTraversalOwner,
    failure: "expired-cursor" | "replayed-cursor",
  ): void {
    this.#tombstones.delete(cursor);
    this.#tombstones.set(cursor, { owner, failure });
    while (this.#tombstones.size > this.#maxTombstones) {
      const oldestCursor = this.#tombstones.keys().next().value;
      if (oldestCursor === undefined) break;
      this.#tombstones.delete(oldestCursor);
    }
  }

  private assertActive(state: TraversalState): void {
    if (state.cancelled || state.closed || this.#closed) throw new CorpusTraversalError("cancelled");
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function isMissingPathError(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}
