import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably, type DurableWriteOperations } from "../src/durable-write.ts";
import { inspectGatewayCaFile, readGatewayCaFile, validatedGatewayCa, writeGatewayCaFile } from "../src/gateway-ca.ts";

const CA_A = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
const CA_B = await readFile(new URL("./fixtures/gateway-ca-b.pem", import.meta.url), "utf8");
const bundle = (pem: string) => { const reading = validatedGatewayCa(pem); assert.equal(reading.kind, "ok"); return reading.kind === "ok" ? reading.bundle : ""; };
const failure = (code: string) => Object.assign(new Error(code), { code });

async function scratch(body: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "durable-write-"));
  try { await body(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

/** The directory holds the target and nothing else, so no temporary file was left behind. */
async function onlyTarget(directory: string): Promise<void> {
  assert.deepEqual(await readdir(directory), ["target"]);
}

function withOperations(overrides: Partial<DurableWriteOperations>): DurableWriteOperations {
  return { ...SYSTEM_DURABLE_WRITE_OPERATIONS, ...overrides };
}

void test("a write that returns fewer bytes than asked keeps writing until every byte is on disk", async () => scratch(async (directory) => {
  const path = join(directory, "target");
  const calls: number[] = [];
  const outcome = writeFileDurably(path, CA_A, 0o644, withOperations({
    write: (descriptor, buffer, offset, length) => { const count = fs.writeSync(descriptor, buffer, offset, Math.min(length, 4)); calls.push(count); return count; },
  }));
  assert.deepEqual(outcome, { written: true });
  assert.equal(await readFile(path, "utf8"), CA_A);
  assert.ok(calls.length > 1 && calls.every((count) => count <= 4), "the short writes were not exercised");
  await onlyTarget(directory);
}));

void test("a full disk is returned as the failure, never thrown, and the target is unchanged", async () => scratch(async (directory) => {
  const path = join(directory, "target");
  await writeFile(path, "old\n");
  let outcome: ReturnType<typeof writeFileDurably> | undefined;
  assert.doesNotThrow(() => { outcome = writeFileDurably(path, CA_A, 0o644, withOperations({ write: () => { throw failure("ENOSPC"); } })); });
  assert.deepEqual(outcome, { written: false, error: "ENOSPC" });
  assert.equal(await readFile(path, "utf8"), "old\n");
  await onlyTarget(directory);
}));

void test("a failed rename is returned, the target is unchanged, and the temporary file is removed", async () => scratch(async (directory) => {
  const path = join(directory, "target");
  await writeFile(path, "old\n");
  const outcome = writeFileDurably(path, CA_A, 0o644, withOperations({ rename: () => { throw failure("EXDEV"); } }));
  assert.deepEqual(outcome, { written: false, error: "EXDEV" });
  assert.equal(await readFile(path, "utf8"), "old\n");
  await onlyTarget(directory);
}));

void test("a crash between the write and the rename leaves the old CA in force, and the next write replaces it", async () => scratch(async (directory) => {
  const path = join(directory, "target");
  assert.deepEqual(writeGatewayCaFile(path, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" }), { written: true });
  // The process dies before the rename and runs no cleanup, so the flushed temporary file stays.
  const crashed = writeFileDurably(path, `# cairn-gateway-node: gateway-a\n${bundle(CA_B)}`, 0o644, withOperations({
    rename: () => { throw failure("crash"); }, remove: () => { throw failure("crash"); },
  }));
  assert.equal(crashed.written, false);
  assert.equal((await readdir(directory)).length, 2, "the crash left no temporary file to recover from");
  assert.deepEqual(readGatewayCaFile(path), { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" });
  assert.deepEqual(writeGatewayCaFile(path, { bundle: bundle(CA_B), gatewayNodeId: "gateway-a" }), { written: true });
  assert.equal(inspectGatewayCaFile(path).kind, "ok");
  assert.deepEqual(readGatewayCaFile(path), { bundle: bundle(CA_B), gatewayNodeId: "gateway-a" });
}));

void test("a directory flush that fails after the rename is reported, not taken as success", async () => scratch(async (directory) => {
  const path = join(directory, "target");
  const outcome = writeFileDurably(path, CA_A, 0o644, withOperations({ syncDirectory: () => { throw failure("EIO"); } }));
  assert.deepEqual(outcome, { written: false, error: "EIO after the rename; the new file may not survive a crash" });
  assert.equal(await readFile(path, "utf8"), CA_A, "the rename itself did not happen");
}));

void test("a failed cleanup is reported beside the first error, and no step's failure is thrown", () => {
  const steps = ["mkdir", "open", "write", "fsync", "close", "read", "rename", "syncDirectory"] as const;
  const healthy: DurableWriteOperations = {
    mkdir: () => undefined, open: () => 3, write: (_descriptor, _buffer, _offset, length) => length, fsync: () => undefined,
    close: () => undefined, read: () => Buffer.from("text"), rename: () => undefined, syncDirectory: () => undefined, remove: () => undefined,
  };
  for (const step of steps) {
    const outcome = writeFileDurably("/state/target", "text", 0o644, { ...healthy, [step]: () => { throw failure(`E-${step}`); }, remove: () => { throw failure("EACCES unlink"); } });
    assert.equal(outcome.written, false, step);
    assert.match(outcome.written ? "" : outcome.error, new RegExp(`^E-${step}`, "u"), step);
  }
  const outcome = writeFileDurably("/state/target", "text", 0o644, { ...healthy, rename: () => { throw failure("EACCES rename"); }, remove: () => { throw failure("EACCES unlink"); } });
  assert.deepEqual(outcome, { written: false, error: "EACCES rename; cleanup also failed: EACCES unlink" });
});

void test("the CA file is whole after the system write returns short counts", async () => scratch(async (directory) => {
  const path = join(directory, "fleet-claude-ca.pem");
  const realWrite = fs.writeSync;
  mock.method(fs, "writeSync", (descriptor: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const offset = typeof data === "string" || typeof rest[0] !== "number" ? 0 : rest[0];
    return realWrite(descriptor, bytes, offset, Math.min(4, bytes.length - offset));
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(writeGatewayCaFile(path, { bundle: bundle(CA_A), gatewayNodeId: "gateway-a" }), { written: true });
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(path, "utf8"), `# cairn-gateway-node: gateway-a\n${bundle(CA_A)}`, "a short write replaced the CA and reported success");
}));
