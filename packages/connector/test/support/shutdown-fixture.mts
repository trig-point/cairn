import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { TestContext } from "node:test";
import { FleetConnector, type FleetConnectorOptions } from "../../src/connector.ts";
import { fakeSocket } from "./fake-socket.mts";
import { makePrivateFixtureDirectory, profileScratchParent } from "./native-private-fixture.mts";

export async function privateShutdownRoot(context: TestContext, prefix: string) {
  const root = await makePrivateFixtureDirectory(prefix, profileScratchParent());
  context.diagnostic(`created private shutdown fixture: ${root}`);
  const cleanup: Array<() => void | Promise<void>> = [];
  context.after(async () => {
    const failures: unknown[] = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    try {
      await rm(root, { recursive: true, force: true });
      assert.equal(existsSync(root), false, "the private shutdown fixture must be removed");
      context.diagnostic(`removed private shutdown fixture: ${root}`);
    } catch (error) { failures.push(error); }
    if (failures.length > 0) throw new AggregateError(failures, "shutdown fixture cleanup failed");
  });
  return { root, onCleanup: (close: () => void | Promise<void>) => { cleanup.push(close); } };
}

export async function waitForShutdownPhase(phase: Promise<void>, work: Promise<Readonly<{ kind: string; code?: string }>>, label: string): Promise<void> {
  await Promise.race([phase, work.then(result => {
    throw new Error(`${label} settled before its expected phase: kind=${result.kind}${result.code === undefined ? "" : ` code=${result.code}`}`);
  })]);
}

export function nextShutdownMessage(child: ChildProcess): Promise<unknown> {
  const stopped = (code: number | null, signal: NodeJS.Signals | null) => new Error(`shutdown child exited before its next message: code=${code} signal=${signal}`);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.reject(stopped(child.exitCode, child.signalCode));
  return new Promise((resolve, reject) => {
    const cleanup = () => { child.off("message", message); child.off("exit", exit); child.off("error", error); };
    const message = (value: unknown) => { cleanup(); resolve(value); };
    const exit = (code: number | null, signal: NodeJS.Signals | null) => { cleanup(); reject(stopped(code, signal)); };
    const error = (failure: Error) => { cleanup(); reject(failure); };
    child.once("message", message);
    child.once("exit", exit);
    child.once("error", error);
  });
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => { resolve = finish; });
  return { promise, resolve };
}

export function shutdownFixture(overrides: Partial<FleetConnectorOptions> = {}, realUplink = false) {
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: "gateway", secret: "fixture-shutdown-secret-00001" },
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1000, maxFrameBytes: 4194304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65536, reobserveBudget: 4, reobserveWindowMs: 60000, baselineTimeoutMs: 1000 },
    feedSource: { nodeId: "gateway", subscribe: () => () => undefined },
    ...(realUplink ? {} : { socketFactory: () => fakeSocket() }),
    reconnectInitialDelayMs: 5, reconnectMaxDelayMs: 5,
    ...overrides,
  });
}
