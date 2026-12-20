#!/usr/bin/env node

import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import type {
  DurableRevocationStore,
  DurableRevocationStoreOptions,
  RevocationStateFilesystem,
} from "../src/connector-uplink/revocation-store.ts";

type WorkerMessage = Readonly<{
  type: string;
  ok?: boolean;
  pid?: number;
  lock?: string;
  error?: string;
  message?: string;
}>;

type WorkerCommand = Readonly<{
  command: "open" | "commit" | "release" | "start";
  generation?: number;
}>;

type WorkerClient = Readonly<{
  child: ChildProcess;
  closed: Promise<void>;
  pid: number;
  send: (command: WorkerCommand) => void;
  next: (messageType: string) => Promise<WorkerMessage>;
  rpc: (command: "open" | "commit", generation?: number) => Promise<WorkerMessage>;
}>;

type StartWorker = (directoryPath: string, bootId: string, mode?: "default" | "barrier" | "paused") => WorkerClient;

type StoreModule = Readonly<{
  DurableRevocationStore: new (options: DurableRevocationStoreOptions) => DurableRevocationStore;
  nodeRevocationStateFilesystem: RevocationStateFilesystem;
}>;

const currentFilePath = fileURLToPath(import.meta.url);
const defaultSourcePath = fileURLToPath(
  new URL("../src/connector-uplink/revocation-store.ts", import.meta.url),
);
const sourcePath = process.env["ROUND1_SOURCE_PATH"] ?? defaultSourcePath;
const scheduleHangCeiling = setTimeout;
const cancelHangCeiling = clearTimeout;

async function loadStoreModule(sourceFilePath: string): Promise<StoreModule> {
  return (await import(pathToFileURL(sourceFilePath).href)) as StoreModule;
}

function sendWorkerMessage(message: WorkerMessage): void {
  if (process.send === undefined) {
    throw new Error("worker IPC is unavailable");
  }
  process.send(message);
}

async function runWorker(): Promise<void> {
  const directoryPath = process.argv[3];
  const bootId = process.argv[4];
  const barrierEnabled = process.argv[5] === "barrier";
  if (directoryPath === undefined || bootId === undefined) {
    throw new Error("worker arguments are incomplete");
  }
  if (process.argv[5] === "paused") {
    await new Promise<void>((resolve) => {
      process.once("message", () => resolve());
      sendWorkerMessage({ type: "starting", pid: process.pid });
    });
  }
  const storeModule = await loadStoreModule(sourcePath);
  const statePath = join(directoryPath, "state.json");
  const lockPath = join(directoryPath, "state.lock");
  let releasePermission: (() => void) | undefined;
  const filesystem = barrierEnabled
    ? {
        ...storeModule.nodeRevocationStateFilesystem,
        releaseLock: async (releasePath: string, holder: string): Promise<void> => {
          sendWorkerMessage({ type: "before-release" });
          await new Promise<void>((resolve) => {
            releasePermission = resolve;
          });
          await storeModule.nodeRevocationStateFilesystem.releaseLock(releasePath, holder);
        },
      }
    : storeModule.nodeRevocationStateFilesystem;
  const store = new storeModule.DurableRevocationStore({
    statePath,
    lockPath,
    bootId,
    filesystem,
  });
  process.on("message", (message: WorkerCommand) => {
    void handleWorkerCommand(message);
  });
  sendWorkerMessage({ type: "ready", pid: process.pid });

  async function handleWorkerCommand(message: WorkerCommand): Promise<void> {
    if (message.command === "release") {
      const permission = releasePermission;
      releasePermission = undefined;
      permission?.();
      sendWorkerMessage({ type: "release", ok: true, pid: process.pid });
      return;
    }
    try {
      if (message.command === "open") {
        await store.open();
        sendWorkerMessage({
          type: "open",
          ok: true,
          pid: process.pid,
          lock: await readFile(lockPath, "utf8"),
        });
        return;
      }
      await store.commit({ generation: message.generation ?? 1, admitted: [], revokedHashes: [] });
      sendWorkerMessage({ type: "commit", ok: true, pid: process.pid });
    } catch (error: unknown) {
      sendWorkerMessage({
        type: message.command,
        ok: false,
        pid: process.pid,
        error: error instanceof Error ? error.name : "UnknownError",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function spawnWorker(
  directoryPath: string,
  bootId: string,
  mode: "default" | "barrier" | "paused",
  signal: AbortSignal,
): WorkerClient {
  const child = fork(
    currentFilePath,
    ["--worker", directoryPath, bootId, mode],
    {
      execArgv: process.execArgv.filter((argument) => argument !== "--test"),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  assert.ok(child.pid !== undefined);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const messageQueue: WorkerMessage[] = [];
  const messageWaiters = new Set<() => void>();
  let failure: Error | undefined;
  const notifyWaiters = (): void => {
    for (const waiter of [...messageWaiters]) {
      waiter();
    }
  };
  const fail = (error: Error): void => {
    failure = error;
    notifyWaiters();
  };
  child.once("error", fail);
  child.once("exit", (code, exitSignal) => fail(new Error(`worker exited (${code ?? exitSignal})`)));
  child.once("disconnect", () => fail(new Error("worker IPC disconnected")));
  child.on("message", (message: WorkerMessage) => {
    messageQueue.push(message);
    notifyWaiters();
  });
  child.stderr?.on("data", (data: Buffer) => process.stderr.write(data));
  function next(messageType: string): Promise<WorkerMessage> {
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        messageWaiters.delete(check);
        signal.removeEventListener("abort", check);
      };
      const check = (): void => {
        if (signal.aborted || failure !== undefined) {
          cleanup();
          reject(new Error(`worker stopped while waiting for ${messageType}`, { cause: failure ?? signal.reason }));
          return;
        }
        const messageIndex = messageQueue.findIndex((queuedMessage) => queuedMessage.type === messageType);
        if (messageIndex < 0) {
          return;
        }
        const [message] = messageQueue.splice(messageIndex, 1);
        cleanup();
        assert.ok(message !== undefined);
        resolve(message);
      };
      messageWaiters.add(check);
      signal.addEventListener("abort", check, { once: true });
      check();
    });
  }
  const client: WorkerClient = {
    child,
    closed,
    pid: child.pid,
    send: (command) => {
      child.send(command, (error) => {
        if (error !== null) fail(error);
      });
    },
    next,
    rpc: (command, generation = 1) => {
      client.send({ command, generation });
      return next(command);
    },
  };
  return client;
}

async function stopWorker(client: WorkerClient): Promise<void> {
  if (client.child.exitCode === null && client.child.signalCode === null) {
    client.child.kill("SIGKILL");
  }
  await client.closed;
}

async function withWorkers(
  action: (directoryPath: string, startWorker: StartWorker) => Promise<void>,
  controller = new AbortController(),
): Promise<void> {
  const { TEST_HANG_CEILING_MILLISECONDS } = await import("./helpers.mts");
  const directoryPath = await mkdtemp(join(tmpdir(), "cairn-round1-"));
  const workers: WorkerClient[] = [];
  let rejectCancellation: (reason: unknown) => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const onAbort = (): void => rejectCancellation(controller.signal.reason);
  controller.signal.addEventListener("abort", onAbort, { once: true });
  const ceiling = scheduleHangCeiling(() => {
    controller.abort(new Error("lock control exceeded package hang ceiling"));
  }, TEST_HANG_CEILING_MILLISECONDS);
  try {
    const operation = action(directoryPath, (workerDirectoryPath, bootId, mode = "default") => {
      controller.signal.throwIfAborted();
      const worker = spawnWorker(workerDirectoryPath, bootId, mode, controller.signal);
      workers.push(worker);
      return worker;
    });
    await Promise.race([operation, cancelled]);
  } finally {
    cancelHangCeiling(ceiling);
    controller.signal.removeEventListener("abort", onAbort);
    controller.abort(new Error("worker scope closed"));
    await Promise.all(workers.map(stopWorker));
    await rm(directoryPath, { recursive: true, force: true });
  }
}

async function runReadinessControl(context: TestContext): Promise<void> {
  await withWorkers(async (directoryPath, startWorker) => {
    const worker = startWorker(directoryPath, "stable-boot", "paused");
    await worker.next("starting");
    context.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const ready = worker.next("ready");
      context.mock.timers.tick(30_000);
      worker.send({ command: "start" });
      assert.equal((await ready).pid, worker.pid);
    } finally {
      context.mock.timers.reset();
    }
  });
}


if (process.argv[2] === "--worker") {
  await runWorker();
} else {
  void test("worker readiness follows IPC across clock advances", runReadinessControl);
}
