import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";

import {
  CorpusTraversalError,
  CorpusTraversalRegistry,
  createCorpusTraversalOwner,
  type CorpusTraversalDirectoryHandle,
  type CorpusTraversalFileSystem,
  type CorpusTraversalPathPolicy,
  type CorpusTraversalRoot,
  type CorpusTraversalStat,
} from "../src/corpus/traversal.ts";

const SNAPSHOT_PATH = "/snapshot";
const SNAPSHOT: CorpusTraversalRoot = { folderPath: SNAPSHOT_PATH, identity: "1:1" };

const PATH_POLICY: CorpusTraversalPathPolicy = {
  join: (...parts) => posix.join(...parts),
  isValidRelativePath: (relativePath) => !relativePath.startsWith("/") && !relativePath.includes(".."),
  isInsideFolder: (candidatePath) => candidatePath === SNAPSHOT_PATH
    || candidatePath.startsWith(`${SNAPSHOT_PATH}/`),
  isRedacted: (candidatePath) => candidatePath === `${SNAPSHOT_PATH}/_inbox`
    || candidatePath.startsWith(`${SNAPSHOT_PATH}/_inbox/`),
};

type Deferred<Value> = Readonly<{
  promise: Promise<Value>;
  resolve(value: Value): void;
  reject(error: unknown): void;
}>;

function deferred<Value>(): Deferred<Value> {
  let resolvePromise: (value: Value) => void = () => undefined;
  let rejectPromise: (error: unknown) => void = () => undefined;
  const promise = new Promise<Value>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function pathError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function directoryStat(): CorpusTraversalStat {
  return { mtimeMs: 0, isDirectory: () => true, isFile: () => false };
}

function fileStat(): CorpusTraversalStat {
  return { mtimeMs: 1_000, isDirectory: () => false, isFile: () => true };
}

class MemoryTraversalFileSystem implements CorpusTraversalFileSystem {
  readonly #directories = new Map<string, readonly string[]>();
  readonly #files = new Set<string>();
  readonly #resolvedPaths = new Map<string, string>();
  readonly #openBlockers = new Map<string, Deferred<CorpusTraversalDirectoryHandle>>();
  readonly #readBlockers = new Map<string, Deferred<string | null>>();
  readonly openedPaths: string[] = [];
  readonly closedPaths: string[] = [];

  public addDirectory(path: string, entries: readonly string[]): this {
    this.#directories.set(path, entries);
    return this;
  }

  public addFile(path: string): this {
    this.#files.add(path);
    return this;
  }

  public alias(path: string, target: string): this {
    this.#resolvedPaths.set(path, target);
    return this;
  }

  public blockOpen(path: string): Deferred<CorpusTraversalDirectoryHandle> {
    const blocker = deferred<CorpusTraversalDirectoryHandle>();
    this.#openBlockers.set(path, blocker);
    return blocker;
  }

  public blockNextRead(path: string): Deferred<string | null> {
    const blocker = deferred<string | null>();
    this.#readBlockers.set(path, blocker);
    return blocker;
  }

  public async openDirectory(path: string): Promise<CorpusTraversalDirectoryHandle> {
    this.openedPaths.push(path);
    const openBlocker = this.#openBlockers.get(path);
    if (openBlocker !== undefined) {
      this.#openBlockers.delete(path);
      return await openBlocker.promise;
    }
    return this.createHandle(path);
  }

  public createHandle(path: string): CorpusTraversalDirectoryHandle {
    const entries = this.#directories.get(path);
    if (entries === undefined) throw pathError("ENOENT");
    let entryIndex = 0;
    let closed = false;
    return {
      read: async () => {
        assert.equal(closed, false, `read after close for ${path}`);
        const readBlocker = this.#readBlockers.get(path);
        if (readBlocker !== undefined) {
          this.#readBlockers.delete(path);
          return await readBlocker.promise;
        }
        const entryName = entries[entryIndex] ?? null;
        entryIndex += 1;
        return entryName;
      },
      close: () => {
        if (closed) return Promise.resolve();
        closed = true;
        this.closedPaths.push(path);
        return Promise.resolve();
      },
    };
  }

  public realpath(path: string): Promise<string> {
    const resolvedPath = this.#resolvedPaths.get(path) ?? path;
    if (!this.#directories.has(resolvedPath) && !this.#files.has(resolvedPath)) {
      return Promise.reject(pathError("ENOENT"));
    }
    return Promise.resolve(resolvedPath);
  }

  public stat(path: string): Promise<CorpusTraversalStat> {
    if (this.#directories.has(path)) return Promise.resolve(directoryStat());
    if (this.#files.has(path)) return Promise.resolve(fileStat());
    return Promise.reject(pathError("ENOENT"));
  }
}

function cursorSource(): () => Uint8Array {
  let sequence = 0;
  return () => {
    sequence += 1;
    const bytes = new Uint8Array(24);
    new DataView(bytes.buffer).setUint32(20, sequence);
    return bytes;
  };
}

function documentRequest(cursor?: string, limit = 500): Readonly<{
  cursor?: string;
  root?: CorpusTraversalRoot;
  pathPolicy?: CorpusTraversalPathPolicy;
  prefixSegments?: readonly string[];
  rootPath?: string;
  limit: number;
}> {
  if (cursor !== undefined) return { cursor, limit };
  return {
    root: SNAPSHOT,
    pathPolicy: PATH_POLICY,
    prefixSegments: [],
    rootPath: SNAPSHOT_PATH,
    limit,
  };
}

async function expectTraversalFailure(
  action: Promise<unknown>,
  failure: CorpusTraversalError["failure"],
): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof CorpusTraversalError);
    assert.equal(error.failure, failure);
    return true;
  });
}

void test("wrong-owner and concurrent replay refusals leave the owning traversal usable", async () => {
  const fileSystem = new MemoryTraversalFileSystem()
    .addDirectory(SNAPSHOT_PATH, ["first.md", "second.md", "third.md"])
    .addFile(`${SNAPSHOT_PATH}/first.md`)
    .addFile(`${SNAPSHOT_PATH}/second.md`)
    .addFile(`${SNAPSHOT_PATH}/third.md`);
  const registry = new CorpusTraversalRegistry({
    fileSystem,
    cursorBytes: cursorSource(),
    workLimit: 1,
  });
  const owner = createCorpusTraversalOwner();
  const otherOwner = createCorpusTraversalOwner();
  const firstPage = await registry.documents(owner, documentRequest());
  assert.ok(firstPage.nextCursor !== null);

  await expectTraversalFailure(
    registry.documents(otherOwner, documentRequest(firstPage.nextCursor)),
    "wrong-owner",
  );
  const acceptedConsume = registry.documents(owner, documentRequest(firstPage.nextCursor));
  await expectTraversalFailure(
    registry.documents(owner, documentRequest(firstPage.nextCursor)),
    "replayed-cursor",
  );
  const secondPage = await acceptedConsume;
  assert.deepEqual(secondPage.candidates.map((candidate) => candidate.relativePath), ["second.md"]);
  assert.ok(secondPage.nextCursor !== null);
  await registry.releaseCursor(owner, secondPage.nextCursor);
  assert.equal(registry.diagnostics().liveStates, 0);
  await registry.close();
});

void test("owner release during directory read defers close and prevents cursor resurrection", async () => {
  const fileSystem = new MemoryTraversalFileSystem()
    .addDirectory(SNAPSHOT_PATH, ["first.md"])
    .addFile(`${SNAPSHOT_PATH}/first.md`);
  const readBlocker = fileSystem.blockNextRead(SNAPSHOT_PATH);
  const registry = new CorpusTraversalRegistry({ fileSystem, cursorBytes: cursorSource(), workLimit: 1 });
  const owner = createCorpusTraversalOwner();
  const pagePromise = registry.documents(owner, documentRequest());
  await Promise.resolve();
  await Promise.resolve();
  const releasePromise = registry.releaseOwner(owner);
  assert.deepEqual(fileSystem.closedPaths, []);

  readBlocker.resolve("first.md");
  await expectTraversalFailure(pagePromise, "cancelled");
  await releasePromise;
  assert.deepEqual(fileSystem.closedPaths, [SNAPSHOT_PATH]);
  assert.equal(registry.diagnostics().liveStates, 0);
  assert.equal(registry.diagnostics().openHandles, 0);
  await registry.close();
});

void test("a work slice may return no documents with a successor and later reaches the document", async () => {
  const fileSystem = new MemoryTraversalFileSystem()
    .addDirectory(SNAPSHOT_PATH, ["notes.txt", "empty", "target.md"])
    .addFile(`${SNAPSHOT_PATH}/notes.txt`)
    .addDirectory(`${SNAPSHOT_PATH}/empty`, [])
    .addFile(`${SNAPSHOT_PATH}/target.md`);
  const registry = new CorpusTraversalRegistry({
    fileSystem,
    cursorBytes: cursorSource(),
    workLimit: 2,
  });
  const owner = createCorpusTraversalOwner();
  const firstPage = await registry.documents(owner, documentRequest());
  assert.deepEqual(firstPage.candidates, []);
  assert.equal(firstPage.complete, false);
  assert.ok(firstPage.nextCursor !== null);

  let cursor: string | null = firstPage.nextCursor;
  const observedPaths: string[] = [];
  while (cursor !== null) {
    const page = await registry.documents(owner, documentRequest(cursor));
    observedPaths.push(...page.candidates.map((candidate) => candidate.relativePath));
    cursor = page.nextCursor;
  }
  assert.deepEqual(observedPaths, ["target.md"]);
  assert.equal(registry.diagnostics().liveStates, 0);
  assert.equal(registry.diagnostics().openHandles, 0);
  await registry.close();
});
