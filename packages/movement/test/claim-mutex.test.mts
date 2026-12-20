import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import {  mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {  linkDirectory } from "../../../test-support/symlink.mts";
import fc from "fast-check";
import {  SessionAlreadyExistsError } from "../src/index.ts";
import { acquireClaimMutex, claimMutexDatabasePath } from "../src/claim-mutex.ts";

const childScriptPath = fileURLToPath(new URL("./claim-mutex-child.mts", import.meta.url));

interface LockFixture {
  readonly root: string;
  readonly lockPath: string;
}

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

async function createLockFixture(): Promise<LockFixture> {
  const root = await mkdtemp(join(tmpdir(), "cairn-claim-mutex-test-"));
  return { root, lockPath: join(root, "claim") };
}

async function removeLockFixture(fixture: LockFixture): Promise<void> {
  await rm(fixture.root, { recursive: true, force: true });
}

function startLockHolder(lockPath: string): {
  readonly child: ChildProcessWithoutNullStreams;
  readonly holderPid: Promise<number>;
} {
  const child = spawn(process.execPath, [childScriptPath, lockPath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const outputLines = createInterface({ input: child.stdout });
  const holderPid = new Promise<number>((resolveHolderPid, rejectHolderPid) => {
    outputLines.once("line", (line) => {
      const parsedPid = Number(line);
      if (!Number.isSafeInteger(parsedPid) || parsedPid <= 0) {
        rejectHolderPid(new Error(`claim mutex child printed an invalid pid: ${line}`));
        return;
      }
      resolveHolderPid(parsedPid);
    });
    child.once("error", rejectHolderPid);
    child.once("exit", (code, signal) => {
      rejectHolderPid(new Error(`claim mutex child exited before acquiring: ${code ?? signal}`));
    });
  });
  return { child, holderPid };
}

async function waitForChildExit(child: ChildProcessWithoutNullStreams): Promise<ChildExit> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  const [code, signal] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
  return { code, signal };
}

async function releaseChild(child: ChildProcessWithoutNullStreams): Promise<ChildExit> {
  child.stdin.end("release\n");
  return waitForChildExit(child);
}

function stagingBusyError(lockPath: string): (holderPid: number | undefined) => Error {
  return (holderPid) => new SessionAlreadyExistsError("mutex-test", lockPath, holderPid ?? null);
}

void test("cross-process acquisition returns the typed busy error", async () => {
  const fixture = await createLockFixture();
  const { child, holderPid } = startLockHolder(fixture.lockPath);
  try {
    await holderPid;
    await assert.rejects(
      acquireClaimMutex(fixture.lockPath, stagingBusyError(fixture.lockPath)),
      (error: unknown) => error instanceof SessionAlreadyExistsError,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      await releaseChild(child);
    }
    await removeLockFixture(fixture);
  }
});

void test("symlinked Claude homes use one lock file and contend on the same lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-claim-mutex-home-alias-"));
  const realClaudeHome = join(root, "real-home");
  const linkedClaudeHome = join(root, "linked-home");
  const realClaimedPath = join(realClaudeHome, ".cairn-staging", "session-123");
  const linkedClaimedPath = join(linkedClaudeHome, ".cairn-staging", "session-123");
  const realDatabasePath = claimMutexDatabasePath(realClaimedPath, realClaudeHome);
  const linkedDatabasePath = claimMutexDatabasePath(linkedClaimedPath, linkedClaudeHome);
  let holderLease: Awaited<ReturnType<typeof acquireClaimMutex>> | undefined;
  let contenderLease: Awaited<ReturnType<typeof acquireClaimMutex>> | undefined;
  try {
    await mkdir(realClaudeHome);
    await linkDirectory(realClaudeHome, linkedClaudeHome);
    assert.equal(basename(realDatabasePath), basename(linkedDatabasePath));
    holderLease = await acquireClaimMutex(
      linkedDatabasePath,
      stagingBusyError(linkedDatabasePath),
    );
    assert.equal(await realpath(realDatabasePath), await realpath(linkedDatabasePath));
    await assert.rejects(
      acquireClaimMutex(realDatabasePath, stagingBusyError(realDatabasePath)).then((lease) => {
        contenderLease = lease;
        return lease;
      }),
      (error: unknown) => error instanceof SessionAlreadyExistsError,
    );
  } finally {
    if (contenderLease !== undefined) await contenderLease.release();
    if (holderLease !== undefined) await holderLease.release();
    await rm(root, { recursive: true, force: true });
  }
});

void test("SIGKILL releases the SQLite claim lock after the child exit event", async () => {
  const fixture = await createLockFixture();
  const { child, holderPid } = startLockHolder(fixture.lockPath);
  try {
    await holderPid;
    child.kill("SIGKILL");
    const childExit = await waitForChildExit(child);
    assert.equal(childExit.signal, "SIGKILL");
    const lease = await acquireClaimMutex(fixture.lockPath, stagingBusyError(fixture.lockPath));
    await lease.release();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await waitForChildExit(child);
    }
    await removeLockFixture(fixture);
  }
});

void test("random in-process acquire and release batches never exceed one holder", async () => {
  const fixture = await createLockFixture();
  const batchSchedule = fc.array(fc.integer({ min: 1, max: 8 }), {
    minLength: 1,
    maxLength: 12,
  });
  try {
    await fc.assert(
      fc.asyncProperty(batchSchedule, async (acquisitionBatches) => {
        let holderCount = 0;
        let maximumHolderCount = 0;
        for (const acquisitionCount of acquisitionBatches) {
          const queuedAcquisitions = Array.from(
            { length: acquisitionCount },
            async (): Promise<Awaited<ReturnType<typeof acquireClaimMutex>>> => {
              const lease = await acquireClaimMutex(
                fixture.lockPath,
                stagingBusyError(fixture.lockPath),
              );
              holderCount += 1;
              maximumHolderCount = Math.max(maximumHolderCount, holderCount);
              return lease;
            },
          );
          for (const queuedAcquisition of queuedAcquisitions) {
            const lease = await queuedAcquisition;
            holderCount -= 1;
            await lease.release();
          }
        }
        assert.ok(maximumHolderCount <= 1, `observed ${maximumHolderCount} simultaneous holders`);
      }), { numRuns: 20 },
    );
  } finally {
    await removeLockFixture(fixture);
  }
});
