#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "..");
const executable = "cairn-atomic-launcher.exe";

export interface AtomicPackageFixture {
  packageRoot: string;
  indexUrl: URL;
}

export async function readPackagedAsset(fixture: AtomicPackageFixture, platform = "win32", architecture = "x64") {
  return execute(process.execPath, ["--input-type=module", "--eval", `
    const api = await import(${JSON.stringify(fixture.indexUrl.href)});
    const asset = await api.windowsAtomicAsset({platform:${JSON.stringify(platform)},arch:${JSON.stringify(architecture)}});
    const {url,bytes,sources} = asset;
    const href = String(url);
    const base64 = bytes.toString('base64');
    const names = [...sources.keys()];
    const response = {url:href,bytes:base64,sources:names};
    process.stdout.write(JSON.stringify(response));
  `], { env: { ...process.env, NODE_PATH: "" }, windowsHide: true });
}

export async function withAtomicPackage(inspect: (fixture: AtomicPackageFixture) => Promise<void>): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "cairn-atomic-package-"));
  try {
    const packed = join(scratch, "packed");
    const extracted = join(scratch, "extracted");
    await mkdir(packed);
    await mkdir(extracted);
    const packArguments = ["--dir", packageRoot, "pack", "--pack-destination", packed];
    const packageManager = process.env.npm_execpath;
    assert.ok(packageManager || process.platform !== "win32", "Run Windows package proof through its package script");
    await execute(packageManager ? process.execPath : "pnpm", packageManager ? [packageManager, ...packArguments] : packArguments, { windowsHide: true });
    const archives = (await readdir(packed)).filter((name) => name.endsWith(".tgz"));
    assert.equal(archives.length, 1);
    const archive = archives[0];
    assert.ok(archive);
    // Relative, because Git's GNU tar reads backslash sequences such as \a in a -C folder as escapes.
    await execute("tar", ["-xf", archive, "-C", "../extracted"], { cwd: packed, windowsHide: true });
    const fixture = { packageRoot: join(extracted, "package"), indexUrl: pathToFileURL(join(extracted, "package/dist/index.js")) };
    await assert.rejects(readPackagedAsset(fixture), /ERR_MODULE_NOT_FOUND/);
    console.log("RED CONFIRMED extracted package without dependency links: ERR_MODULE_NOT_FOUND");
    const scope = join(extracted, "node_modules/@cairn");
    await mkdir(scope, { recursive: true });
    for (const dependency of ["agent-environment", "contract"]) {
      await symlink(resolve(packageRoot, "..", dependency), join(scope, dependency), process.platform === "win32" ? "junction" : "dir");
    }
    await inspect(fixture);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function verifyAtomicPackage(fixture: AtomicPackageFixture): Promise<void> {
  const result: unknown = JSON.parse((await readPackagedAsset(fixture)).stdout);
  assert.ok(typeof result === "object" && result !== null && "url" in result && "bytes" in result && "sources" in result);
  assert.equal(typeof result.url, "string");
  assert.equal(typeof result.bytes, "string");
  assert.ok(typeof result.url === "string" && typeof result.bytes === "string");
  const dist = await realpath(join(fixture.packageRoot, "dist"));
  for (const candidate of [fileURLToPath(fixture.indexUrl), fileURLToPath(result.url)]) {
    const inside = relative(dist, await realpath(candidate));
    assert.ok(inside !== ".." && !inside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(inside));
  }
  const bytes = Buffer.from(result.bytes, "base64");
  for (const directory of ["assets", "dist"]) {
    assert.deepEqual(bytes, await readFile(join(packageRoot, directory, "windows-atomic", executable)));
  }
  assert.deepEqual(result.sources, ["native.cs", "guardian.cs", "session.cs", "launcher.cs"]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await withAtomicPackage(verifyAtomicPackage);
  console.log("Windows atomic package: extracted index, linked dependencies and verified asset bytes passed");
}
