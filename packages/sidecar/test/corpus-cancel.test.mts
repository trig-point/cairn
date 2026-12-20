import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CORPUS_FOLDER_PROTOCOL_VERSION_MIN, type CorpusReadMessage, type ServerMessage } from "@cairn/contract";
import WebSocket from "ws";
import {
  HostFolderCorpusReader,
  nodeFolderFileSystem,
  type CorpusReaderPort,
} from "../src/corpus/index.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import {
  FeedLeaseRouterController,
  MessageRouter,
  type RouterHandlerContext,
} from "../src/router/index.ts";
import type { SidecarConnection } from "../src/sidecar.ts";
import { withTestDeadline } from "./helpers.mts";

const NODE_ID = "node-corpus-cancel";

type CorpusCancelRequest = Readonly<{
  type: "corpus.cancel";
  requestId: string;
  nodeId: string;
}>;

type CancelDisposition = Readonly<{
  kind: "handler";
  handle(message: CorpusCancelRequest, context: RouterHandlerContext): void | Promise<void>;
}>;

class DeferredValue<TValue> {
  public readonly promise: Promise<TValue>;
  #resolve: ((value: TValue) => void) | undefined;
  #reject: ((error: unknown) => void) | undefined;

  public constructor() {
    this.promise = new Promise<TValue>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
  }

  public resolve(value: TValue): void {
    this.#resolve?.(value);
  }

  public reject(error: unknown): void {
    this.#reject?.(error);
  }
}

class HeldDocumentRead {
  readonly #started = new DeferredValue<void>();
  readonly #released = new DeferredValue<void>();
  #signal: AbortSignal | undefined;

  public waitUntilStarted(): Promise<void> {
    return this.#started.promise;
  }

  public release(): void {
    this.#released.resolve();
  }

  public wasAborted(): boolean {
    return this.#signal?.aborted === true;
  }

  public async read(path: string, signal: AbortSignal | undefined): Promise<Readonly<{ content: string; identity: string }>> {
    this.#signal = signal;
    this.#started.resolve();
    let removeAbortListener = (): void => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new Error("document read aborted", { cause: signal.reason }));
        return;
      }
      const abort = (): void => reject(new Error("document read aborted", { cause: signal?.reason }));
      signal?.addEventListener("abort", abort, { once: true });
      removeAbortListener = () => signal?.removeEventListener("abort", abort);
    });
    try {
      await Promise.race([this.#released.promise, aborted]);
      return await nodeFolderFileSystem.readFile(path, signal);
    } finally {
      removeAbortListener();
    }
  }
}

class ScriptedSocket extends EventEmitter {
  public readyState = WebSocket.OPEN;
  public readonly messages: ServerMessage[] = [];

  public send(data: string, callback?: (error?: Error) => void): void {
    this.messages.push(JSON.parse(data) as ServerMessage);
    callback?.();
  }

  public sendClient(message: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }

  public close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }

  public terminate(): void {
    this.close();
  }
}

type CorpusCancelFixture = Readonly<{
  controller: FeedLeaseRouterController;
  context: RouterHandlerContext;
  documentRead: HeldDocumentRead;
  messages: ServerMessage[];
  readCallCount(): number;
  read(message: CorpusReadMessage): Promise<void>;
  close(): Promise<void>;
}>;

async function createFixture(): Promise<CorpusCancelFixture> {
  const root = await mkdtemp(join(tmpdir(), "cairn-corpus-cancel-test-"));
  const documentPath = join(root, "docs", "readme.md");
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(documentPath, "# Cancel me\n", "utf8");
  const resolvedDocumentPath = await realpath(documentPath);

  const documentRead = new HeldDocumentRead();
  const reader = new HostFolderCorpusReader({
    nodeId: NODE_ID,
    folder: { kind: "configured", path: root },
    fileSystem: {
      ...nodeFolderFileSystem,
      readFile: async (path, signal) => path === resolvedDocumentPath
        ? await documentRead.read(path, signal)
        : await nodeFolderFileSystem.readFile(path, signal),
    },
    diagnostics: () => undefined,
  });
  let readCallCount = 0;
  const corpusReaderPort: CorpusReaderPort = {
    read: async (message, signal) => {
      readCallCount += 1;
      return await reader.read(message, signal);
    },
    list: () => Promise.reject(new Error("listing is not part of this fixture")),
    prefixes: () => Promise.reject(new Error("listing is not part of this fixture")),
    status: async (message) => await reader.status(message),
  };
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    corpusReaderPort,
  });
  const messages: ServerMessage[] = [];
  const context: RouterHandlerContext = {
    ownerId: "corpus-cancel-owner",
    nodeIdDefault: NODE_ID,
    version: CORPUS_FOLDER_PROTOCOL_VERSION_MIN,
    peerCapabilities: [],
    send: (message) => messages.push(message),
    sendWithCompletion: () => Promise.resolve(),
    terminate: () => undefined,
  };
  controller.openConnection(context);
  const readDisposition = controller.createDispositionTable()["corpus.read"];
  if (readDisposition.kind !== "handler") throw new Error("corpus.read must be configured");
  return {
    controller,
    context,
    documentRead,
    messages,
    readCallCount: () => readCallCount,
    read: async (message) => await readDisposition.handle(message, context),
    close: async () => {
      controller.closeConnection(context);
      controller.close();
      consumer.close();
      await rm(root, { force: true, recursive: true });
    },
  };
}

function cancelDisposition(controller: FeedLeaseRouterController): CancelDisposition {
  const dispositions = controller.createDispositionTable() as unknown as Record<string, unknown>;
  const disposition = dispositions["corpus.cancel"] as CancelDisposition | undefined;
  assert.equal(disposition?.kind, "handler", "corpus.cancel must be configured");
  return disposition;
}

function readRequest(requestId: string): CorpusReadMessage {
  return {
    type: "corpus.read",
    requestId,
    nodeId: NODE_ID,
    relativePath: "docs/readme.md",
  };
}

function cancelRequest(requestId: string): CorpusCancelRequest {
  return { type: "corpus.cancel", requestId, nodeId: NODE_ID };
}

async function waitForHeldRead(
  fixture: CorpusCancelFixture,
  readPromise: Promise<void>,
): Promise<void> {
  try {
    await withTestDeadline(Promise.race([
      fixture.documentRead.waitUntilStarted(),
      readPromise.then(() => {
        throw new Error(`corpus.read settled before the body read: ${JSON.stringify(fixture.messages)}`);
      }),
    ]), "held body read");
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "held body read timed out") {
      throw new Error("timed out waiting for the held body read", { cause: error });
    }
    throw error;
  }
}

async function waitForCondition(
  condition: () => boolean | Promise<boolean>,
  failureMessage: string,
): Promise<void> {
  let polling = true;
  const conditionPolling = (async () => {
    while (polling) {
      if (await condition()) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })();
  try {
    await withTestDeadline(conditionPolling, "corpus cancel condition");
  } catch (error: unknown) {
    if (error instanceof Error && error.message === "corpus cancel condition timed out") {
      throw new Error(failureMessage, { cause: error });
    }
    throw error;
  } finally {
    polling = false;
  }
}

void test("a stray corpus.cancel neither replies nor aborts a concurrent read", async () => {
  const fixture = await createFixture();
  const readPromise = fixture.read(readRequest("live-read"));
  try {
    await waitForHeldRead(fixture, readPromise);
    await cancelDisposition(fixture.controller).handle(
      cancelRequest("never-seen"),
      fixture.context,
    );
    assert.equal(fixture.documentRead.wasAborted(), false);
    assert.deepEqual(fixture.messages, []);
    fixture.documentRead.release();
    await readPromise;
    assert.equal(fixture.messages.length, 1);
    assert.equal(fixture.messages[0]?.type, "corpus.document");
  } finally {
    fixture.documentRead.release();
    await readPromise;
    await fixture.close();
  }
});

void test("the router handles corpus.cancel out of band without reordering queued frames", async () => {
  const fixture = await createFixture();
  const router = new MessageRouter({
    dispositions: fixture.controller.createDispositionTable(),
    nodeIdDefault: NODE_ID,
    diagnostics: () => undefined,
    onConnectionOpen: (context) => fixture.controller.openConnection(context),
    onConnectionClose: (context) => fixture.controller.closeConnection(context),
  });
  const socket = new ScriptedSocket();
  router.onConnection({
    socket: socket as unknown as WebSocket,
    version: CORPUS_FOLDER_PROTOCOL_VERSION_MIN,
    peerCapabilities: [],
    ownerId: "router-corpus-cancel-owner",
  } satisfies SidecarConnection);
  try {
    socket.sendClient(readRequest("router-held-read"));
    await fixture.documentRead.waitUntilStarted();
    socket.sendClient({
      type: "corpus.status",
      requestId: "queued-status",
      nodeId: NODE_ID,
    });
    socket.sendClient(cancelRequest("router-held-read"));
    await waitForCondition(
      () => fixture.documentRead.wasAborted(),
      "corpus.cancel stayed behind the held read in the serial queue",
    );
    assert.equal(socket.messages.some((message) => message.requestId === "router-held-read"), false);
    fixture.documentRead.release();
    await waitForCondition(
      () => socket.messages.some((message) => message.requestId === "queued-status"),
      "the frame queued after corpus.read was not dispatched",
    );
    assert.deepEqual(
      socket.messages.map((message) => "requestId" in message ? message.requestId : undefined),
      ["queued-status"],
    );
  } finally {
    fixture.documentRead.release();
    socket.close();
    router.close();
    await fixture.close();
  }
});
