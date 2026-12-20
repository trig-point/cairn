import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { recordConnectorProcess, stopUnsupervisedConnector } from "../src/restart.ts";
import type { NodeLock } from "../src/actions/node-lock.ts";
import { nodeLockPath } from "../src/actions/node-lock.ts";

void test("a previous owner release preserves the replacement process record", async () => {
  await fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 2, maxLength: 2 }),
    async (processIds) => {
      const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-restart-owner-property-"));
      const nodeLock: NodeLock = {
        path: join(temporaryDirectory, "node-property"),
        release: () => Promise.resolve(),
      };
      const ownerPath = `${nodeLock.path}.connector-owner.json`;
      const firstProcessId = processIds[0]!;
      const replacementProcessId = processIds[1]!;

      try {
        const firstOwner = await recordConnectorProcess(
          nodeLock,
          "/connector/bin.mjs",
          firstProcessId,
          syntheticConnectorIdentity,
        );
        const replacementOwner = await recordConnectorProcess(
          nodeLock,
          "/connector/bin.mjs",
          replacementProcessId,
          syntheticConnectorIdentity,
        );

        await firstOwner.release();
        const currentRecord = JSON.parse(await readFile(ownerPath, "utf8")) as Readonly<{
          pid: number;
        }>;
        assert.equal(currentRecord.pid, replacementProcessId);

        await replacementOwner.release();
        await assert.rejects(stat(ownerPath), { code: "ENOENT" });
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    },
  ), { numRuns: 40 });
});

void test("Property: an entrypoint with an added argv suffix is never accepted", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-restart-argv-property-"));
  const nodeId = "argv-property";
  try {
    await fc.assert(fc.asyncProperty(
      fc.stringMatching(/^[a-z0-9]{1,12}$/u),
      async (pathSuffix) => {
        const ownerPath = `${nodeLockPath(temporaryDirectory, nodeId)}.connector-owner.json`;
        const recordedEntrypoint = resolve(temporaryDirectory, `connector-${pathSuffix}.js`);
        const backupEntrypoint = `${recordedEntrypoint}.backup`;
        const recordedStartTime = `synthetic-start-${pathSuffix}`;
        const commandLine = process.platform === "win32"
          ? `"${process.execPath}" "${backupEntrypoint}"`
          : `${process.execPath} ${backupEntrypoint}`;
        await writeFile(backupEntrypoint, "process.stdin.resume();\n");
        const child = spawn(process.execPath, [backupEntrypoint], {
          stdio: ["pipe", "ignore", "ignore"],
          windowsHide: true,
        });
        const childClosed = new Promise<void>((resolveClosed) => {
          child.once("close", () => resolveClosed());
          child.once("error", () => resolveClosed());
        });
        const childSpawned = new Promise<void>((resolveSpawned, rejectSpawned) => {
          child.once("spawn", resolveSpawned);
          child.once("error", rejectSpawned);
        });

        try {
          await childSpawned;
          const childProcessId = child.pid;
          assert.ok(childProcessId !== undefined);
          await writeFile(ownerPath, `${JSON.stringify({
            pid: childProcessId,
            entrypoint: recordedEntrypoint,
            ownerId: `owner-${pathSuffix}`,
            cwd: temporaryDirectory,
            startTime: recordedStartTime,
          })}\n`);

          let restartLock: NodeLock;
          try {
            restartLock = await stopUnsupervisedConnector({
              stateRoot: temporaryDirectory,
              nodeId,
              entrypoint: recordedEntrypoint,
              platform: process.platform,
              onCompromised: (error) => assert.fail(error.message),
              waitForExit: () => childClosed,
              readProcessIdentity: () => Promise.resolve({
                startTime: recordedStartTime,
                commandLine,
              }),
            });
          } catch (error: unknown) {
            assert.match(error instanceof Error ? error.message : String(error), /does not match|refusing to/u);
            assert.equal(child.exitCode, null);
            assert.equal(child.signalCode, null);
            return;
          }

          await restartLock.release();
          assert.fail("a backup argv token caused the restart to signal the recorded pid");
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          await childClosed;
        }
      },
    ), { numRuns: 40 });
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

function syntheticConnectorIdentity(pid: number): Promise<Readonly<{
  startTime: string;
  commandLine: string;
}>> {
  return Promise.resolve({
    startTime: `synthetic-start-${String(pid)}`,
    commandLine: `${process.execPath} /connector/bin.mjs`,
  });
}
