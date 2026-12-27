import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveFleetStateLockPaths, resolveMachineReportsPath } from "@cairn/contract/config";
import { readReportedMachines } from "../src/reported-machines.ts";
import { readRunLockHolder, tryTakeRunLock } from "../src/run-lock.ts";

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
  const start = async () => {
    const attempt = await tryTakeRunLock(runLockPath, "cairn sidecar");
    assert.ok(attempt.kind === "held");
    locks.push(attempt.lock);
    return attempt.lock;
  };
  const admit = (...admitted: object[]) => save(statePath, { version: 1, generation: 9, admitted, revokedHashes: [] });
  return { statePath, reportsPath, holderPath: `${runLockPath}.holder.json`, witnessPath: `${runLockPath}.holder.db`, save, start, admit };
}

void test("an admitted machine counts as reported only with this start's ID and its present credential", async (context) => {
  const { statePath, reportsPath, save, start, admit } = await host(context);
  const earlier = await start();
  earlier.release();
  const { acquisitionId } = await start();
  assert.ok(acquisitionId);
  assert.notEqual(acquisitionId, earlier.acquisitionId, "two starts had one ID");
  await admit(...["reported", "earlier-start", "never", "rejoined", "silent"].map((nodeId, index) => machine(nodeId, nodeId === "rejoined" ? 2 : 1, index)));
  assert.deepEqual((await readReportedMachines(statePath)), { kind: "read", machines: ["reported", "earlier-start", "never", "rejoined", "silent"].map((nodeId) => ({ nodeId, hasReported: false })) });
  const row = (nodeId: string, reportedStart?: string) => ({ nodeId, credentialGeneration: 1, build: "build", ...(reportedStart === undefined ? {} : { reportedStart }) });
  await save(reportsPath, { machines: [row("reported", acquisitionId), row("earlier-start", earlier.acquisitionId), row("never"), row("rejoined", acquisitionId), row("removed", acquisitionId)] });
  assert.deepEqual(await readReportedMachines(statePath), { kind: "read", machines: [
    { nodeId: "reported", hasReported: true }, { nodeId: "earlier-start", hasReported: false }, { nodeId: "never", hasReported: false },
    { nodeId: "rejoined", hasReported: false }, { nodeId: "silent", hasReported: false }] });
});

void test("nobody counts as reported without a running server's saved start, or when a file can't be read", async (context) => {
  const { statePath, reportsPath, holderPath, witnessPath, save, start, admit } = await host(context);
  const reason = async () => {
    const reading = await readReportedMachines(statePath);
    return reading.kind === "unreadable" ? reading.reason : reading;
  };
  const lock = await start();
  await admit(machine("one", 1, 1));
  await save(reportsPath, { machines: [{ nodeId: "one", credentialGeneration: 1, build: "build", reportedStart: lock.acquisitionId }] });
  assert.deepEqual(await reason(), { kind: "read", machines: [{ nodeId: "one", hasReported: true }] });

  for (const [path, damaged] of [[holderPath, "{"], [reportsPath, "{"], [reportsPath, { machines: [{ nodeId: "one", credentialGeneration: 1, reportedStart: lock.acquisitionId }] }], [statePath, "{"]] as const) {
    const before = await readFile(path, "utf8");
    await save(path, damaged);
    const said = await reason();
    assert.ok(typeof said === "string" && said.startsWith(`Can't read ${path}: `), JSON.stringify(said));
    await save(path, before);
  }
  const registry = await readFile(statePath, "utf8");
  await rm(statePath);
  const missing = await reason();
  assert.ok(typeof missing === "string" && missing.startsWith(`Can't read ${statePath}: `), "a missing registry read as a fleet without machines");
  await save(statePath, registry);

  for (const path of [holderPath, witnessPath]) await copyFile(path, `${path}.left`);
  lock.release();
  assert.equal(await reason(), `No machine has reported since the host's start: Cairn's server is stopped or couldn't write ${holderPath}. Restart Cairn on the host.`);
  // What a killed server leaves behind.
  for (const path of [holderPath, witnessPath]) await copyFile(`${path}.left`, path);
  assert.equal(await reason(), "Cairn's server isn't running on this host.");
});

void test("a start is saved while a reader still has the earlier start's witness open", async (context) => {
  const { statePath, witnessPath, start } = await host(context);
  const { runLockPath } = resolveFleetStateLockPaths(statePath);
  await writeFile(witnessPath, "");
  const { DatabaseSync } = await import("node:sqlite");
  const reader = new DatabaseSync(witnessPath, { readOnly: true });
  try {
    const { acquisitionId } = await start();
    assert.ok(acquisitionId, "the start was not saved");
    assert.ok(existsSync(witnessPath));
    assert.equal((await readRunLockHolder(runLockPath))?.command, "cairn sidecar");
  } finally { reader.close(); }
});
