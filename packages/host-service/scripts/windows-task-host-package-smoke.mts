#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { withAtomicPackage, type AtomicPackageFixture } from "./windows-atomic-package-smoke.mts";

const execute = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const executable = "cairn-task-host.exe";

/** Loads the task host through the packed package's own index in a fresh process, as a consumer would. */
export async function readPackagedHost(fixture: AtomicPackageFixture, platform = "win32", architecture = "x64") {
  return execute(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    const entry = ${JSON.stringify(fixture.indexUrl.href)};
    assert.throws(() => createRequire(entry).resolve("ws"), { code: "MODULE_NOT_FOUND" },
      "the extracted index must load the task host without ws");
    const api = await import(entry);
    const { url, bytes, sources } = await api.windowsTaskHostAsset({ platform: ${JSON.stringify(platform)}, arch: ${JSON.stringify(architecture)} });
    process.stdout.write(JSON.stringify({ url: String(url), bytes: bytes.toString("base64"), sources: [...sources.keys()] }));
  `], { env: { ...process.env, NODE_PATH: "" }, windowsHide: true });
}

export async function verifyHostPackage(fixture: AtomicPackageFixture): Promise<Buffer> {
  const result: unknown = JSON.parse((await readPackagedHost(fixture)).stdout);
  assert.ok(typeof result === "object" && result !== null && "url" in result && "bytes" in result && "sources" in result);
  assert.ok(typeof result.url === "string" && typeof result.bytes === "string");
  const dist = await realpath(join(fixture.packageRoot, "dist"));
  const inside = relative(dist, await realpath(fileURLToPath(result.url)));
  assert.ok(inside !== ".." && !inside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(inside), "asset outside packed dist");
  const bytes = Buffer.from(result.bytes, "base64");
  for (const directory of ["assets", "dist"]) assert.deepEqual(bytes, await readFile(join(packageRoot, directory, "windows-task-host", executable)));
  assert.deepEqual(result.sources, ["host"]);
  return bytes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await withAtomicPackage(async (fixture) => { await verifyHostPackage(fixture); });
  console.log("Windows task host package: extracted index, linked dependencies and verified asset bytes passed");
}
