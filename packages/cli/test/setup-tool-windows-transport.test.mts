import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";

async function fixture(context: TestContext, size: number) {
  const directory = await mkdtemp(join(tmpdir(), "job-transport-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const program = join(directory, "console.exe"); const header = Buffer.alloc(160);
  header.writeUInt16LE(0x5a4d, 0); header.writeUInt32LE(64, 60); header.writeUInt32LE(0x4550, 64); header.writeUInt16LE(3, 156);
  await writeFile(program, header);
  const bytes = Buffer.alloc(size, 65); const host = await import("@cairn/host-service");
  context.mock.module("@cairn/host-service", { namedExports: { ...host, windowsAtomicAsset: () => Promise.resolve({
    bytes, metadata: { sha256: createHash("sha256").update(bytes).digest("hex") }, url: pathToFileURL(program),
  }) } });
  const implementation = await import(new URL(`../src/setup-tool-windows-job.ts?transport=${size}`, import.meta.url).href) as typeof import("../src/setup-tool-windows-job.ts");
  const job = await implementation.prepareWindowsToolJob(program, [], { SYSTEMROOT: undefined, SystemRoot: "C:\\Windows", omitted: undefined }, directory);
  context.after(() => job.dispose());
  return { bytes, job };
}

await test("an asset at least as large as main's 29184 bytes prepares without an oversized environment variable", async context => {
  const { bytes, job } = await fixture(context, 29_184);
  assert.deepEqual(await readFile(join(job.directory, "atomic-job.bin")), bytes);
  for (const value of Object.values(job.invocation.options.env)) assert.ok(value === undefined || value.length < 32767);
  assert.equal(job.invocation.options.env.CAIRN_TOOL_ASSET, undefined);
});

await test("spawn environment drops undefined aliases before Windows de-duplicates SystemRoot", async context => {
  const { job } = await fixture(context, 1024);
  const environment = job.invocation.options.env;
  assert.deepEqual(Object.keys(environment).filter(key => key.toUpperCase() === "SYSTEMROOT"), ["SystemRoot"]);
  assert.equal(environment.SystemRoot, "C:\\Windows");
  assert.equal(Object.values(environment).some(value => value === undefined), false);
});
