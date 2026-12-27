import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import files, { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { resolveFleetStateLockPaths, resolveMachineReportsPath } from "@cairn/contract/config";
import { readReportedMachines, SERVER_LOCK_COMMAND } from "../src/reported-machines.ts";
import { readRunLockHolder, tryTakeRunLock } from "../src/run-lock.ts";

const NO_START = "Cairn's server isn't running on the host, or couldn't save its start. Restart it.";
const machine = (nodeId: string, credentialGeneration: number, index: number) => ({ nodeId, credentialGeneration, secretHash: String(index).repeat(64) });

/** A host's fleet folder with the files its server writes; `start` takes the lock as the server does. */
async function host(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "reported-machines-")));
  const statePath = join(root, "fleet.json");
  const { runLockPath } = resolveFleetStateLockPaths(statePath);
  const reportsPath = resolveMachineReportsPath(statePath);
  const save = (path: string, value: unknown) => writeFile(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  const locks: { release(): void }[] = [];
  context.after(async () => { for (const lock of locks) lock.release(); await rm(root, { recursive: true, force: true }); });
  const start = async (command = SERVER_LOCK_COMMAND) => {
    const attempt = await tryTakeRunLock(runLockPath, command);
    assert.ok(attempt.kind === "held");
    locks.push(attempt.lock);
    return attempt.lock;
  };
  const admit = (...admitted: object[]) => save(statePath, { version: 1, generation: 9, admitted, revokedHashes: [] });
  return { statePath, runLockPath, reportsPath, holderPath: `${runLockPath}.holder.json`, witnessPath: `${runLockPath}.holder.db`, save, start, admit };
}

void test("an admitted machine counts as reported only with this start's ID and its present credential", async (context) => {
  const { statePath, reportsPath, save, start, admit } = await host(context);
  const earlier = await start();
  earlier.release();
  const { acquisitionId } = await start();
  assert.ok(acquisitionId);
  assert.notEqual(acquisitionId, earlier.acquisitionId, "each start has its own ID");
  await admit(...["reported", "earlier-start", "never", "rejoined", "silent"].map((nodeId, index) => machine(nodeId, nodeId === "rejoined" ? 2 : 1, index)));
  assert.deepEqual((await readReportedMachines(statePath)), { kind: "read", machines: ["reported", "earlier-start", "never", "rejoined", "silent"].map((nodeId) => ({ nodeId, hasReported: false })) });
  const row = (nodeId: string, reportedStart?: string) => ({ nodeId, credentialGeneration: 1, build: "build", ...(reportedStart === undefined ? {} : { reportedStart }) });
  await save(reportsPath, { machines: [row("reported", acquisitionId), row("earlier-start", earlier.acquisitionId), row("never"), row("rejoined", acquisitionId), row("removed", acquisitionId)] });
  assert.deepEqual(await readReportedMachines(statePath), { kind: "read", machines: [
    { nodeId: "reported", hasReported: true }, { nodeId: "earlier-start", hasReported: false }, { nodeId: "never", hasReported: false },
    { nodeId: "rejoined", hasReported: false }, { nodeId: "silent", hasReported: false }] });
});

void test("nobody counts as reported without a running server's saved start, or when a file can't be read", async (context) => {
  const { statePath, runLockPath, reportsPath, holderPath, witnessPath, save, start, admit } = await host(context);
  const reason = async () => {
    const reading = await readReportedMachines(statePath);
    return reading.kind === "unreadable" ? reading.reason : reading;
  };
  const lock = await start();
  await admit(machine("one", 1, 1));
  await save(reportsPath, { machines: [{ nodeId: "one", credentialGeneration: 1, build: "build", reportedStart: lock.acquisitionId }] });
  assert.deepEqual(await reason(), { kind: "read", machines: [{ nodeId: "one", hasReported: true }] });

  for (const [path, damaged, named] of [[holderPath, "{", runLockPath], [reportsPath, "{", reportsPath],
    [reportsPath, { machines: [{ nodeId: "one", credentialGeneration: 1, reportedStart: lock.acquisitionId }] }, reportsPath], [statePath, "{", statePath]] as const) {
    const before = await readFile(path, "utf8");
    await save(path, damaged);
    const said = await reason();
    assert.ok(typeof said === "string" && said.startsWith(`Can't read ${named}: `), JSON.stringify(said));
    await save(path, before);
  }
  const registry = await readFile(statePath, "utf8");
  await rm(statePath);
  const missing = await reason();
  assert.ok(typeof missing === "string" && missing.startsWith(`Can't read ${statePath}: `), "a missing registry is not a fleet without machines");
  await save(statePath, registry);

  for (const path of [holderPath, witnessPath]) await copyFile(path, `${path}.left`);
  lock.release();
  assert.equal(await reason(), NO_START);
  // What a killed server leaves behind.
  for (const path of [holderPath, witnessPath]) await copyFile(`${path}.left`, path);
  assert.equal(await reason(), NO_START);
  await writeFile(witnessPath, "damaged".repeat(200));
  const damaged = await reason();
  assert.ok(typeof damaged === "string" && damaged.startsWith(`Can't read ${runLockPath}: `), JSON.stringify(damaged));
  await start("cairn tracked-work");
  assert.equal(await reason(), NO_START, "a command that holds the lock while the server is stopped is no start");
});

void test("a machine that joins and a server that restarts between the reads never count by the earlier state", async (context) => {
  const { statePath, reportsPath, save, start, admit } = await host(context);
  const lock = await start();
  const row = (nodeId: string) => ({ nodeId, credentialGeneration: 1, build: "build", reportedStart: lock.acquisitionId });
  await save(reportsPath, { machines: ["stays", "rejoins"].map(row) });
  await admit(machine("stays", 1, 1), machine("rejoins", 1, 2));
  let between = async () => { await admit(machine("stays", 1, 1), machine("rejoins", 2, 3), machine("joins", 1, 4)); };
  const { open } = files;
  context.mock.method(files, "open", async (...args: Parameters<typeof open>) => {
    if (args[0] === reportsPath) await between();
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await readReportedMachines(statePath), { kind: "read", machines: [
      { nodeId: "stays", hasReported: true }, { nodeId: "rejoins", hasReported: false }, { nodeId: "joins", hasReported: false }] });
    between = async () => { lock.release(); await start(); };
    assert.deepEqual(await readReportedMachines(statePath), { kind: "unreadable", reason: "Cairn's server just restarted on the host. Try again." });
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); }
});

/** Holds a read lock on the file until a writer waits for it, which a new reader sees as "busy". */
const READER = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const reader = new DatabaseSync(workerData, { readOnly: true });
reader.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
parentPort.postMessage("reading");
for (let waits = false; !waits;) {
  const probe = new DatabaseSync(workerData, { readOnly: true });
  try { probe.exec("PRAGMA busy_timeout = 0; SELECT count(*) FROM sqlite_schema"); } catch { waits = true; } finally { probe.close(); }
}
reader.close();`;

void test("a start is saved although a reader holds the earlier start's witness for a moment", async (context) => {
  const { runLockPath, witnessPath, start } = await host(context);
  await writeFile(witnessPath, "");
  const reader = new Worker(READER, { eval: true, workerData: witnessPath });
  const { unlinkSync } = fs;
  try {
    await once(reader, "message");
    // As on Windows, where a file that is open can't be removed.
    context.mock.method(fs, "unlinkSync", (path: string) => {
      if (path === witnessPath) throw Object.assign(new Error("in use"), { code: "EBUSY" });
      unlinkSync(path);
    });
    syncBuiltinESMExports();
    const { acquisitionId } = await start();
    assert.ok(acquisitionId, "the start is saved");
    assert.equal((await readRunLockHolder(runLockPath))?.command, SERVER_LOCK_COMMAND);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
    await reader.terminate();
  }
});
