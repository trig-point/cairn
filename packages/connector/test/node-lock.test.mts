import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { connect, Server } from "node:net";
import { startSettingsResetServer } from "../src/settings-reset.ts";
import { ShutdownBudget } from "../src/shutdown.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { SteppedClock } from "./support/gateway-balancers.mts";
import type { FleetConnectorOptions } from "../src/connector.ts";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NodeLockUnavailableError,
  acquireNodeLock,
  nodeLockPath,
  type NodeLock,
} from "../src/actions/node-lock.ts";
import type { FleetConnector } from "../src/connector.ts";
import { stopUnsupervisedConnector } from "../src/restart.ts";

const PROBE = fileURLToPath(new URL("./node-lock-probe.mts", import.meta.url));
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

async function waitForOperation<TValue>(operation: Promise<TValue>, name: string): Promise<TValue> {
  let ceiling: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      ceiling = realSetTimeout(() => reject(new Error(`${name} exceeded the connector hang ceiling`)), CONNECTOR_TEST_HANG_CEILING_MS);
    })]);
  } finally {
    realClearTimeout(ceiling);
  }
}

type ProbeResult = Readonly<{
  lines: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}>;

type Probe = Readonly<{
  result: Promise<ProbeResult>;
  closed: Promise<void>;
  waitForLine(line: string): Promise<void>;
  kill(): void;
}>;

type LineWaiter = Readonly<{
  resolve(): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}>;

function runProbe(args: readonly string[]): Probe {
  const child = spawn(process.execPath, [PROBE, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const childClosed = new Promise<void>((resolveClosed) => child.once("close", () => resolveClosed()));
  const lines: string[] = [];
  const waiters = new Map<string, LineWaiter[]>();
  let buffered = "";
  let stderr = "";
  let closed = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline);
      lines.push(line);
      for (const waiter of waiters.get(line) ?? []) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      waiters.delete(line);
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const result = new Promise<ProbeResult>((resolveResult, rejectResult) => {
    const hangTimer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectResult(new Error(`node-lock probe ${args.join(" ")} did not exit before the hang ceiling`));
    }, CONNECTOR_TEST_HANG_CEILING_MS);
    child.once("error", (error) => {
      clearTimeout(hangTimer);
      rejectResult(error);
    });
    child.once("close", (code, signal) => {
      closed = true;
      clearTimeout(hangTimer);
      if (buffered.length > 0) {
        lines.push(buffered);
      }
      for (const [expectedLine, lineWaiters] of waiters) {
        for (const waiter of lineWaiters) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`probe exited before reporting ${expectedLine}`));
        }
      }
      waiters.clear();
      resolveResult({ lines, code, signal, stderr });
    });
  });
  void result.catch(() => undefined);

  return {
    result,
    closed: childClosed,
    waitForLine: (line): Promise<void> => {
      if (lines.includes(line)) {
        return Promise.resolve();
      }
      if (closed) {
        return Promise.reject(new Error(`probe exited before reporting ${line}`));
      }
      return new Promise<void>((resolveLine, rejectLine) => {
        const timer = setTimeout(() => {
          const lineWaiters = waiters.get(line) ?? [];
          waiters.set(line, lineWaiters.filter((waiter) => waiter.resolve !== resolveLine));
          rejectLine(new Error(`timed out waiting for probe line ${line}`));
        }, CONNECTOR_TEST_HANG_CEILING_MS);
        const waiter: LineWaiter = {
          resolve: resolveLine,
          reject: rejectLine,
          timer,
        };
        const lineWaiters = waiters.get(line) ?? [];
        lineWaiters.push(waiter);
        waiters.set(line, lineWaiters);
      });
    },
    kill: (): void => {
      child.kill("SIGKILL");
    },
  };
}

async function writeProcessRecord(
  stateRoot: string,
  nodeId: string,
  entrypoint: string,
  ownerId: string,
): Promise<void> {
  const lockPath = nodeLockPath(stateRoot, nodeId);
  await writeFile(`${lockPath}.connector-owner.json`, `${JSON.stringify({
    pid: 42_424,
    entrypoint: resolve(entrypoint),
    ownerId,
    cwd: stateRoot,
    startTime: "synthetic-process-start",
  })}\n`);
}

async function createTestConnector(
  nodeId: string,
  nodeLock: NodeLock,
  onRevoked: (error: Error) => void = () => undefined,
  fleetSettings?: FleetConnectorOptions["fleetSettings"],
  shutdown?: ShutdownBudget,
): Promise<FleetConnector> {
  const { FleetConnector } = await import("../src/connector.ts");
  return new FleetConnector({
    ...(shutdown === undefined ? {} : { shutdown }),
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId, secret: `${nodeId}-secret-value-for-lock-test` },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId, subscribe: () => () => undefined },
    nodeLock,
    ...(fleetSettings === undefined ? {} : { fleetSettings }),
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    onRevoked,
    socketFactory: () => ({
      isOpen: () => false,
      send: () => undefined,
      close: () => undefined,
      terminate: () => undefined,
      bufferedBytes: () => 0,
      onOpen: () => undefined,
      onMessage: () => undefined,
      onClose: () => undefined,
      onUnexpectedResponse: () => undefined,
      onError: () => undefined,
    }),
  });
}

void test("a live process holder refuses a second starter", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-process-"));
  const holder = runProbe(["hold", stateRoot, "node-process"]);
  try {
    await holder.waitForLine("acquired");

    const refused = await runProbe(["try", stateRoot, "node-process"]).result;
    assert.deepEqual(refused.lines, ["elocked"]);
    assert.equal(refused.code, 0);
  } finally {
    holder.kill();
    await holder.result.catch(() => undefined);
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("a SIGKILLed holder releases the lock as soon as its exit is observed", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-after-exit-"));
  const holder = runProbe(["hold", stateRoot, "node-process"]);
  try {
    await holder.waitForLine("acquired");

    holder.kill();
    const holderResult = await holder.result;
    assert.equal(holderResult.signal, "SIGKILL");

    const successor = await runProbe(["try", stateRoot, "node-process"]).result;
    assert.deepEqual(successor.lines, ["acquired", "released"]);
    assert.equal(successor.code, 0);
  } finally {
    holder.kill();
    await holder.result.catch(() => undefined);
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("a released lock keeps its database file and admits the next starter", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-release-"));
  try {
    const first = await acquireNodeLock({
      stateRoot,
      nodeId: "node-release",
      onCompromised: () => undefined,
    });
    const databasePath = `${first.path}.lock`;
    assert.equal((await stat(databasePath)).isFile(), true);

    await assert.rejects(
      async () => await acquireNodeLock({
        stateRoot,
        nodeId: "node-release",
        onCompromised: () => undefined,
      }),
      (error: unknown) => error instanceof NodeLockUnavailableError,
    );

    await first.release();
    assert.equal((await stat(databasePath)).isFile(), true);
    const successor = await acquireNodeLock({
      stateRoot,
      nodeId: "node-release",
      onCompromised: () => undefined,
    });
    await successor.release();
  } finally {
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("the lock creates a missing state root and keeps its database file", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const parent = await mkdtemp(join(tmpdir(), "cairn-node-lock-missing-"));
  const stateRoot = join(parent, "nested", "state");
  try {
    const lock = await acquireNodeLock({
      stateRoot,
      nodeId: "node-fresh",
      onCompromised: () => undefined,
    });
    assert.equal((await stat(`${lock.path}.lock`)).isFile(), true);
    await lock.release();
    assert.equal((await stat(`${lock.path}.lock`)).isFile(), true);
  } finally {
    await rm(parent, { force: true, recursive: true });
  }
});

void test("the best-effort path monitor reports a missing lock file", { timeout: CONNECTOR_TEST_HANG_CEILING_MS, skip: process.platform === "win32" ? "Windows will not rename or delete a lock database its holder has open, so the file cannot be replaced or go missing" : false }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-monitor-missing-"));
  const compromisedErrors: Error[] = [];
  let scheduledCheck: (() => Promise<void>) | undefined;
  try {
    const lock = await acquireNodeLock({
      stateRoot,
      nodeId: "node-monitor-missing",
      onCompromised: (error) => compromisedErrors.push(error),
      scheduleCheck: (check) => {
        scheduledCheck = check;
        return { unref: () => undefined, clear: () => undefined };
      },
    });
    await rm(`${lock.path}.lock`);
    assert.ok(scheduledCheck !== undefined);
    await scheduledCheck();
    assert.equal(compromisedErrors.length, 1);
    const compromisedError = compromisedErrors[0];
    assert.ok(compromisedError !== undefined);
    assert.match(compromisedError.message, /could not be verified/u);
    await lock.release();
  } finally {
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("stopping the connector releases its node lock", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const releases: string[] = [];
  const connector = await createTestConnector("node-release", {
    path: "/unused/node-release",
    release: () => {
      releases.push("released");
      return Promise.resolve();
    },
  });

  connector.start();
  await connector.stop();
  assert.deepEqual(releases, ["released"]);
});

void test("a lock compromise stops the connector, releases its lock, and reports a terminal outcome", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const { ConnectorLockCompromisedError } = await import("../src/connector.ts");
  const releases: string[] = [];
  const terminals: Error[] = [];
  const connector = await createTestConnector(
    "node-compromise",
    {
      path: "/unused/node-compromise",
      release: () => {
        releases.push("released");
        return Promise.resolve();
      },
    },
    (error) => terminals.push(error),
  );

  connector.start();
  connector.lockCompromised("the node lock path changed");
  await connector.stop();

  assert.equal(terminals.length, 1);
  assert.ok(terminals[0] instanceof ConnectorLockCompromisedError);
  assert.deepEqual(releases, ["released"]);
  assert.ok(connector.terminalOutcome instanceof ConnectorLockCompromisedError);
});

void test("plain startup refuses an older release directory and gives recovery instructions", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-legacy-startup-"));
  const lockDirectory = `${nodeLockPath(stateRoot, "node-legacy")}.lock`;
  try {
    await mkdir(lockDirectory);
    await assert.rejects(
      async () => await acquireNodeLock({
        stateRoot,
        nodeId: "node-legacy",
        onCompromised: () => undefined,
      }),
      (error: unknown) => {
        assert.ok(error instanceof NodeLockUnavailableError);
        assert.match(error.message, /older release's directory lock/u);
        assert.match(error.message, /stop every older connector/u);
        assert.match(error.message, /including one a supervisor manages/u);
        assert.match(error.message, /remove the empty directory .* by hand/u);
        return true;
      },
    );
    assert.equal((await stat(lockDirectory)).isDirectory(), true);
    assert.deepEqual(await readdir(lockDirectory), []);
  } finally {
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("restart acquires after its recorded process exits", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-restart-exit-"));
  const holder = runProbe(["hold-with-record", stateRoot, "node-restart"]);
  try {
    await holder.waitForLine("acquired");
    const ownerRecord = JSON.parse(await readFile(
      `${nodeLockPath(stateRoot, "node-restart")}.connector-owner.json`,
      "utf8",
    )) as Readonly<{ pid: number; entrypoint: string }>;
    assert.equal(ownerRecord.entrypoint, PROBE);

    holder.kill();
    const holderResult = await holder.result;
    assert.equal(holderResult.signal, "SIGKILL");

    const restartedLock = await stopUnsupervisedConnector({
      stateRoot,
      nodeId: "node-restart",
      entrypoint: PROBE,
      platform: process.platform,
      onCompromised: () => undefined,
    });
    assert.equal((await stat(`${restartedLock.path}.lock`)).isFile(), true);
    await restartedLock.release();
    assert.equal(ownerRecord.pid > 0, true);
  } finally {
    holder.kill();
    await holder.result.catch(() => undefined);
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("Test contract corrected because: A3 withdraws C2; restart cannot tell a live older holder from a dead one without a clock. restart refuses an older release lock directory and leaves it in place", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-legacy-"));
  const nodeId = "node-legacy";
  const lockPath = nodeLockPath(stateRoot, nodeId);
  const lockDirectory = `${lockPath}.lock`;
  try {
    await mkdir(lockDirectory);
    await writeProcessRecord(stateRoot, nodeId, PROBE, "dead-old-owner");

    await assert.rejects(
      async () => await stopUnsupervisedConnector({
        stateRoot,
        nodeId,
        entrypoint: PROBE,
        platform: process.platform,
        onCompromised: () => undefined,
        readProcessIdentity: () => Promise.resolve(undefined),
      }),
      (error: unknown) => {
        assert.ok(error instanceof NodeLockUnavailableError);
        assert.match(error.message, /stop every older connector/u);
        assert.match(error.message, /including one a supervisor manages/u);
        assert.match(error.message, /remove the empty directory .* by hand/u);
        return true;
      },
    );
    assert.equal((await stat(lockDirectory)).isDirectory(), true);
    assert.deepEqual(await readdir(lockDirectory), []);
  } finally {
    await rm(stateRoot, { force: true, recursive: true });
  }
});

void test("restart refuses a changed owner record while waiting for the lock", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-node-lock-restart-owner-change-"));
  const nodeId = "node-restart-owner-change";
  let clockMilliseconds = 0;
  try {
    const holder = await acquireNodeLock({
      stateRoot,
      nodeId,
      onCompromised: () => undefined,
    });
    await writeProcessRecord(stateRoot, nodeId, PROBE, "expected-old-owner");

    await assert.rejects(
      async () => await stopUnsupervisedConnector({
        stateRoot,
        nodeId,
        entrypoint: PROBE,
        platform: process.platform,
        onCompromised: () => undefined,
        readProcessIdentity: () => Promise.resolve(undefined),
        clock: {
          now: () => clockMilliseconds,
          sleep: async (milliseconds) => {
            clockMilliseconds += milliseconds;
            await writeProcessRecord(stateRoot, nodeId, PROBE, "replacement-owner");
          },
        },
      }),
      /changed while restart was waiting/u,
    );
    assert.equal(clockMilliseconds, 50);
    await holder.release();
  } finally {
    await rm(stateRoot, { force: true, recursive: true });
  }
});

type ProbeUnderTest = NonNullable<import("../src/connector.ts").FleetConnectorOptions["environmentProbe"]>;
type DaemonUnderTest = import("../src/connector.ts").FleetConnectorOptions["daemonClient"];

async function connectorWithProbe(
  events: string[],
  environmentProbe: ProbeUnderTest,
  extras: Readonly<{ daemonClient?: DaemonUnderTest; onLockReleased?: () => void }> = {},
) {
  const { FleetConnector } = await import("../src/connector.ts");
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: "node-probe-stop", secret: "node-probe-stop-secret-value" },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: "node-probe-stop", subscribe: () => () => undefined },
    nodeLock: {
      path: "/unused/node-probe-stop",
      release: async (): Promise<void> => {
        events.push("lock released");
        extras.onLockReleased?.();
        await Promise.resolve();
      },
    },
    environmentProbe,
    ...(extras.daemonClient === undefined ? {} : { daemonClient: extras.daemonClient }),
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    onRevoked: () => undefined,
    socketFactory: () => ({
      isOpen: () => false,
      send: () => undefined,
      close: () => undefined,
      terminate: () => undefined,
      bufferedBytes: () => 0,
      onOpen: () => undefined,
      onMessage: () => undefined,
      onClose: () => undefined,
      onUnexpectedResponse: () => undefined,
      onError: () => undefined,
    }),
  });
}

void test("a compromised lock halts the probe and releases the lock", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const events: string[] = [];
  const connector = await connectorWithProbe(events, {
    current: () => ({ anthropicApiKey: { status: "could-not-check", reason: "probe-pending" } }),
    start: () => undefined,
    stop: () => {
      events.push("probe halted");
    },
    generationChanged: () => undefined,
  });
  connector.start();
  connector.lockCompromised("another process took the node lock");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["probe halted", "lock released"]);
});

type SuccessorArrival = "before the reset cap" | "after the reset cap";

async function runResetSuccessor(context: TestContext, arrival: SuccessorArrival): Promise<void> {
  const stateRoot = await mkdtemp(join(tmpdir(), "reset-node-lock-"));
  const socketPath = join(stateRoot, "reset.sock");
  // The connectors' 500 ms reset cap runs on this clock, so a slow machine cannot expire it before the successor tries.
  const shutdownClock = new SteppedClock();
  const events: string[] = [];
  let announceStarted: () => void = () => undefined;
  let resetStarted = new Promise<void>((resolveStarted) => { announceStarted = resolveStarted; });
  let announceClosing: () => void = () => undefined;
  const closing = new Promise<void>((resolveClosing) => { announceClosing = resolveClosing; });
  let finishClose: () => void = () => undefined;
  const closeBarrier = new Promise<void>((resolveBarrier) => { finishClose = resolveBarrier; });
  const servers: Awaited<ReturnType<typeof startSettingsResetServer>>[] = [];
  const connectors: FleetConnector[] = [];
  let replySocket: ReturnType<typeof connect> | undefined;
  let delayedClose = false;
  const actualClose = Reflect.get(Server.prototype, "close");
  context.mock.method(Server.prototype, "close", function (this: Server, callback?: (error?: Error) => void): Server {
    if (this.address() === socketPath && !delayedClose) {
      delayedClose = true;
      void (async () => {
        await rename(socketPath, join(stateRoot, "retired.sock"));
        announceClosing();
        await waitForOperation(closeBarrier, "reset server close release");
        actualClose.call(this, callback);
      })().catch((error: Error) => actualClose.call(this, () => callback?.(error)));
      return this;
    }
    return actualClose.call(this, callback);
  });
  const acquire = async (): Promise<NodeLock> => await acquireNodeLock({
    stateRoot, nodeId: "reset-owner", onCompromised: () => undefined,
  });
  const makeSettings = (owner: string): NonNullable<FleetConnectorOptions["fleetSettings"]> => {
    let server: Awaited<ReturnType<typeof startSettingsResetServer>> | undefined;
    let starting: Promise<void> | undefined;
    return {
      receive: () => undefined,
      sample: () => ({ family: "models", appliedVersion: null, pinned: [], recordState: "absent", freshness: "stale" }),
      stop: () => undefined,
      startReset: () => {
        starting = startSettingsResetServer({ socketPath, reset: () => Promise.resolve({ owner }) })
          .then((started) => { server = started; servers.push(started); announceStarted(); });
        return starting;
      },
      stopReset: async () => {
        await starting;
        await server?.close();
        events.push(`${owner} reset closed`);
      },
    };
  };
  const startConnector = async (lock: NodeLock, owner: string): Promise<FleetConnector> => {
    const connector = await createTestConnector("reset-owner", lock, undefined, makeSettings(owner), new ShutdownBudget(shutdownClock));
    connectors.push(connector);
    connector.start();
    return connector;
  };
  // Teardown is this body's finally, not a context hook: a hook runs when the test ends, which can be
  // before the body stops, and a reset server started after it would keep the file's process alive (CAI-3107).
  try {
    const first = await startConnector(await acquire(), "first");
    await waitForOperation(resetStarted, "first reset server start");
    const stopping = first.stop();
    // Observed at once: an unobserved stop failure ends the test as an unhandled rejection mid-body.
    const stopSettled = stopping.then(() => undefined, () => undefined);
    await waitForOperation(closing, "first reset server closing");
    if (arrival === "after the reset cap") {
      assert.equal(shutdownClock.fireNext(), true, "the first connector's reset step armed its cap");
      await waitForOperation(stopSettled, "first connector stop after its reset cap");
    }
    let successorLock: NodeLock;
    try {
      successorLock = await acquire();
      events.push("second acquired before close");
    } catch (error: unknown) {
      assert.ok(error instanceof NodeLockUnavailableError);
      events.push("second waits for close");
      finishClose();
      await waitForOperation(stopping, "first connector stop before successor");
      successorLock = await acquire();
    }
    resetStarted = new Promise<void>((resolveStarted) => { announceStarted = resolveStarted; });
    const second = await startConnector(successorLock, "second");
    await waitForOperation(resetStarted, "second reset server start");
    finishClose();
    await waitForOperation(stopping, "first connector stop after successor");
    const reply = await waitForOperation(new Promise<string>((resolveReply, rejectReply) => {
      const socket = connect(socketPath);
      replySocket = socket;
      let text = "";
      socket.once("error", rejectReply);
      socket.once("connect", () => socket.end('{"key":"all"}\n'));
      socket.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
      socket.once("end", () => resolveReply(text));
    }), "successor reset socket reply");
    assert.deepEqual(JSON.parse(reply), { ok: true, result: { owner: "second" } });
    assert.deepEqual(events, ["second waits for close", "first reset closed"]);
    await waitForOperation(second.stop(), "second connector stop");
  } finally {
    finishClose();
    replySocket?.destroy();
    // allSettled waits for every close even after one fails; the body has already asserted the stops it needs.
    await waitForOperation(Promise.allSettled([
      ...servers.map(async (server) => await server.close()),
      ...connectors.map(async (connector) => await connector.stop()),
    ]), "reset-shutdown teardown");
    await rm(stateRoot, { recursive: true, force: true });
  }
}

void test("a successor waits for reset shutdown before owning the lock and keeps its live socket", {
  skip: process.platform === "win32",
}, async (context) => {
  await runResetSuccessor(context, "before the reset cap");
});
