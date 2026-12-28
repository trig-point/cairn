import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { readConnectorRuntimeDigest, readSidecarRuntimeDigest } from "../src/config.ts";
import { readReleaseDigests } from "../src/runtime-release.ts";

const readSidecarRuntimeDigestParallel = async (...[root, observe, readBytes]: [string, undefined?, ((path: string) => Promise<Buffer>)?]) =>
  (await readReleaseDigests(root, true, observe, readBytes)).sidecar();

type RuntimeFixture = Readonly<{ parent: string; repositoryRoot: string }>;

function createRuntimeFixture(options: Readonly<{ emptyWorkspace?: boolean; missingEntry?: boolean; context?: TestContext }> = {}): RuntimeFixture {
  const parent = mkdtempSync(join(tmpdir(), "cairn-runtime-release-test-"));
  options.context?.after(() => rmSync(parent, { recursive: true, force: true }));
  const repositoryRoot = join(parent, "release");
  const sidecarRoot = join(repositoryRoot, "packages", "sidecar");
  const adapterRoot = join(repositoryRoot, "packages", "adapter");
  const nestedRoot = join(repositoryRoot, "packages", "nested-runner");
  const sidecarModules = join(sidecarRoot, "node_modules");
  const adapterModules = join(adapterRoot, "node_modules");
  const wsRoot = join(sidecarModules, "ws");
  const joseRoot = join(wsRoot, "node_modules", "jose");
  const leafRoot = join(joseRoot, "node_modules", "onnxruntime-node");
  const typeFestRoot = join(wsRoot, "node_modules", "type-fest");
  const adapterLink = join(sidecarModules, "@cairn", "adapter");
  const nestedLink = join(adapterModules, "@cairn", "nested-runner");

  writeJson(join(sidecarRoot, "package.json"), {
    name: "@cairn/sidecar",
    bin: { "cairn-sidecar": "./dist/bin.js" },
    dependencies: { "@cairn/adapter": "workspace:*", jose: "6.2.12", ws: "8.21.3" },
  });
  writeJson(join(adapterRoot, "package.json"), {
    name: "@cairn/adapter",
    dependencies: { "@cairn/nested-runner": "workspace:*" },
  });
  writeJson(join(nestedRoot, "package.json"), { name: "@cairn/nested-runner" });
  writeJson(join(wsRoot, "package.json"), {
    name: "ws",
    main: "index.cjs",
    dependencies: { jose: "6.2.12", "type-fest": "0.13.1" },
  });
  writeJson(join(joseRoot, "package.json"), {
    name: "jose",
    main: "index.js",
    dependencies: { "onnxruntime-node": "1.30.0" },
  });
  writeJson(join(leafRoot, "package.json"), { name: "onnxruntime-node", main: "index.node" });
  writeJson(join(typeFestRoot, "package.json"), { name: "type-fest", types: "index.d.ts" });
  writeFile(join(sidecarRoot, "dist", "entry.d.ts"), "export declare const entry: string;\n");
  writeFile(join(sidecarRoot, "dist", "entry.js.map"), "map one\n");
  writeFile(join(sidecarRoot, "dist", "settings.json"), "{\"mode\":\"runtime\"}\n");
  if (!options.missingEntry) {
    writeFile(join(sidecarRoot, "dist", "bin.js"), "import './settings.json';\n");
  }
  if (options.emptyWorkspace) {
    writeFile(join(adapterRoot, "dist", "entry.d.ts"), "export declare const entry: string;\n");
    writeFile(join(adapterRoot, "dist", "entry.js.map"), "map only\n");
  } else {
    writeFile(join(adapterRoot, "dist", "index.js"), "export const adapter = true;\n");
  }
  writeFile(join(nestedRoot, "dist", "index.mjs"), "export const nested = true;\n");
  writeFile(join(wsRoot, "index.cjs"), "module.exports = {};\n");
  writeFile(join(joseRoot, "index.js"), "export const jose = true;\n");
  writeFile(join(leafRoot, "index.node"), "native fixture bytes\n");
  writeFile(join(repositoryRoot, "apps", "web", "dist", "index.html"), "<!doctype html>\n");
  writeFile(join(repositoryRoot, "apps", "web", "dist", "assets", "app.js"), "export const page = 1;\n");
  writeFile(join(typeFestRoot, "index.d.ts"), "export type Value = string;\n");
  mkdirSync(dirname(adapterLink), { recursive: true });
  mkdirSync(dirname(nestedLink), { recursive: true });
  symlinkSync(adapterRoot, adapterLink, "junction");
  symlinkSync(nestedRoot, nestedLink, "junction");
  symlinkSync(joseRoot, join(sidecarModules, "jose"), "junction");
  return { parent, repositoryRoot };
}

function writeJson(filePath: string, value: unknown): void {
  writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writeFile(filePath: string, contents: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents);
}

function withRuntimeFixture(
  callback: (fixture: RuntimeFixture) => void,
  options: Readonly<{ emptyWorkspace?: boolean; missingEntry?: boolean }> = {},
): void {
  const fixture = createRuntimeFixture(options);
  try {
    callback(fixture);
  } finally {
    rmSync(fixture.parent, { recursive: true, force: true });
  }
}

void test("sidecar runtime digest is deterministic and follows workspace and installed dependencies", () => {
  withRuntimeFixture(({ repositoryRoot }) => {
    const firstDigest = readSidecarRuntimeDigest(repositoryRoot);
    assert.match(firstDigest, /^[0-9a-f]{64}$/u);
    assert.equal(readSidecarRuntimeDigest(repositoryRoot), firstDigest);
  });
});

void test("parallel runtime reads can finish in reverse path order without changing the digest", async (context) => {
  const { repositoryRoot } = createRuntimeFixture({ context });
  const settingsFinished = Promise.withResolvers<void>();
  const completed: string[] = [];
  const digest = await readSidecarRuntimeDigestParallel(repositoryRoot, undefined, async (path) => {
    const name = basename(path);
    if (name === "bin.js") await settingsFinished.promise;
    const bytes = await readFile(path);
    if (name === "settings.json" || name === "bin.js") completed.push(name);
    if (name === "settings.json") settingsFinished.resolve();
    return bytes;
  });
  assert.deepEqual(completed, ["settings.json", "bin.js"]);
  assert.equal(digest, readSidecarRuntimeDigest(repositoryRoot));
  writeFile(join(repositoryRoot, "packages/sidecar/dist/settings.json"), "{}\n");
  const changed = await readSidecarRuntimeDigestParallel(repositoryRoot);
  assert.notEqual(changed, digest);
  assert.equal(changed, readSidecarRuntimeDigest(repositoryRoot));
});

void test("parallel runtime read failure rejects and stops scheduling files", async (context) => {
  const { repositoryRoot } = createRuntimeFixture({ context });
  for (let index = 0; index < 64; index += 1) writeFile(join(repositoryRoot, "packages/sidecar/dist", `file-${index}.js`), "export {};\n");
  const failure = Object.assign(new Error("file read denied"), { code: "EACCES" });
  let reads = 0;
  await assert.rejects(readSidecarRuntimeDigestParallel(repositoryRoot, undefined, () => {
    reads += 1;
    return Promise.reject(failure);
  }), (error) => error === failure);
  assert.ok(reads > 0 && reads < 64, `started ${reads} reads`);
  const escape = join(repositoryRoot, "packages/sidecar/dist/escape");
  symlinkSync(join(repositoryRoot, "packages/adapter/dist"), escape, "junction");
  const rejectRead = () => assert.fail("invalid paths must fail before reading runtime files");
  await assert.rejects(readSidecarRuntimeDigestParallel(repositoryRoot, undefined, rejectRead), /outside its allowed root/u);
});

void test("parallel runtime reads refuse a directory redirected after the walk", async (context) => {
  const { parent, repositoryRoot } = createRuntimeFixture({ context });
  const nested = join(repositoryRoot, "packages/sidecar/dist/last");
  writeFile(join(nested, "index.js"), "inside");
  for (let index = 0; index < 64; index += 1) writeFile(join(dirname(nested), `first-${index}.js`), "export {};\n");
  let redirected = false;
  await assert.rejects(readSidecarRuntimeDigestParallel(repositoryRoot, undefined, (path) => {
    if (!redirected) {
      renameSync(nested, join(parent, "previous"));
      symlinkSync(join(repositoryRoot, "packages/adapter/dist"), nested, "junction");
      redirected = true;
    }
    return readFile(path);
  }), /outside its allowed root/u);
});

void test("same-path runtime and transitive dependency changes alter the digest", () => {
  withRuntimeFixture(({ repositoryRoot }) => {
    const firstDigest = readSidecarRuntimeDigest(repositoryRoot);
    writeFile(join(repositoryRoot, "packages/sidecar/dist/bin.js"), "import './settings.json';\nexport {};\n");
    let previousDigest = readSidecarRuntimeDigest(repositoryRoot);
    assert.notEqual(previousDigest, firstDigest);

    writeFile(join(repositoryRoot, "packages/adapter/dist/index.js"), "export const adapter = false;\n");
    const changedWorkspaceDigest = readSidecarRuntimeDigest(repositoryRoot);
    assert.notEqual(changedWorkspaceDigest, previousDigest);
    previousDigest = changedWorkspaceDigest;

    writeFile(join(repositoryRoot, "packages/sidecar/node_modules/ws/index.cjs"), "module.exports = { changed: true };\n");
    const changedWsDigest = readSidecarRuntimeDigest(repositoryRoot);
    assert.notEqual(changedWsDigest, previousDigest);
    previousDigest = changedWsDigest;

    writeFile(
      join(repositoryRoot, "packages/sidecar/node_modules/ws/node_modules/jose/node_modules/onnxruntime-node/index.node"),
      "changed native runtime bytes\n",
    );
    const changedNativeDigest = readSidecarRuntimeDigest(repositoryRoot);
    assert.notEqual(changedNativeDigest, previousDigest);

    writeFile(join(repositoryRoot, "packages/nested-runner/dist/index.mjs"), "export const nested = false;\n");
    const changedWorkspaceModuleDigest = readSidecarRuntimeDigest(repositoryRoot);
    assert.notEqual(changedWorkspaceModuleDigest, changedNativeDigest);

    writeFile(join(repositoryRoot, "packages/sidecar/dist/settings.json"), "{\"mode\":\"changed\"}\n");
    assert.notEqual(readSidecarRuntimeDigest(repositoryRoot), changedWorkspaceModuleDigest);
  });
});

void test("declaration and source map changes do not affect runtime content digest", () => {
  withRuntimeFixture(({ repositoryRoot }) => {
    const firstDigest = readSidecarRuntimeDigest(repositoryRoot);
    writeFile(join(repositoryRoot, "packages/sidecar/dist/entry.d.ts"), "different declaration\n");
    writeFile(join(repositoryRoot, "packages/sidecar/dist/entry.js.map"), "different map\n");
    assert.equal(readSidecarRuntimeDigest(repositoryRoot), firstDigest);
  });
});

void test("ONNX identity omits other platforms and architectures while retaining matching payloads and other layouts", () => {
  withRuntimeFixture(({ repositoryRoot }) => {
    const modules = join(repositoryRoot, "packages/sidecar/node_modules/ws/node_modules/jose/node_modules");
    const native = join(modules, "onnxruntime-node");
    const otherPlatform = process.platform === "win32" ? "darwin" : "win32";
    const otherArch = process.arch === "x64" ? "arm64" : "x64";
    for (const [file, changes, skippedFiles] of [
      [join(native, `bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`), true, 0],
      [join(native, `bin/napi-v6/${otherPlatform}/${process.arch}/onnxruntime_binding.node`), false, 1],
      [join(native, `bin/napi-v3/${process.platform}/${otherArch}/onnxruntime.dll`), false, 2],
      [join(native, "models/data.json"), true, 2],
      [join(native, `bin/other/${otherPlatform}/${otherArch}/data.json`), true, 2],
      [join(repositoryRoot, `packages/sidecar/node_modules/ws/bin/napi-v6/${otherPlatform}/${otherArch}/index.node`), true, 2],
    ] as const) {
      writeFile(file, "first");
      const before = readSidecarRuntimeDigest(repositoryRoot);
      writeFile(file, "changed");
      let skipped: readonly number[] = [];
      assert.equal(readSidecarRuntimeDigest(repositoryRoot, (reading) => { skipped = [reading.skippedFiles, reading.skippedBytes]; }) !== before, changes, file);
      assert.deepEqual(skipped, [skippedFiles, skippedFiles * 7]);
    }
    for (const [aliasPath, targetPath] of [
      [`bin/napi-v0/${otherPlatform}/${process.arch}`, `bin/napi-v6/${process.platform}/${process.arch}`],
      [`bin/napi-v1/${otherPlatform}`, `bin/napi-v6/${process.platform}`],
    ] as const) {
      const alias = join(native, aliasPath);
      mkdirSync(dirname(alias), { recursive: true });
      symlinkSync(join(native, targetPath), alias, "junction");
      const before = readSidecarRuntimeDigest(repositoryRoot);
      writeFile(join(native, `bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`), targetPath);
      assert.notEqual(readSidecarRuntimeDigest(repositoryRoot), before, aliasPath);
    }
  });
});

void test("missing entrypoints and empty workspace runtime output fail closed", () => {
  withRuntimeFixture(({ repositoryRoot }) => {
    rmSync(join(repositoryRoot, "packages/sidecar/node_modules/@cairn/adapter"));
    assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /dependency is missing: @cairn\/adapter/u);
  });

  withRuntimeFixture(({ repositoryRoot }) => {
    rmSync(join(repositoryRoot, "packages/sidecar/node_modules/ws/index.cjs"));
    assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /no runtime files: ws/u);
  });

  withRuntimeFixture(({ repositoryRoot }) => {
    assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /ENOENT/u);
  }, { missingEntry: true });

  withRuntimeFixture(({ repositoryRoot }) => {
    assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /no runtime files: @cairn\/adapter/u);
  }, { emptyWorkspace: true });
});

void test("runtime directory junctions outside their allowed roots fail closed", () => {
  for (const target of ["packages/adapter/dist", ".."]) withRuntimeFixture(({ repositoryRoot }) => {
    symlinkSync(join(repositoryRoot, target), join(repositoryRoot, "packages/sidecar/dist/escape"), "junction");
    assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /outside its allowed root/u);
  });
  withRuntimeFixture(({ repositoryRoot }) => {
    const native = join(repositoryRoot, `packages/sidecar/node_modules/ws/node_modules/jose/node_modules/onnxruntime-node/bin/napi-v6/${process.platform === "win32" ? "darwin" : "win32"}/${process.arch}`);
    mkdirSync(native, { recursive: true });
    symlinkSync(join(repositoryRoot, "packages/adapter/dist"), join(native, "payload"), "junction");
    assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /outside its allowed root/u);
  });
});

void test("package manifest changes alter the digest", () => {
  withRuntimeFixture(({ repositoryRoot }) => {
    const firstDigest = readSidecarRuntimeDigest(repositoryRoot);
    writeJson(join(repositoryRoot, "packages/sidecar/package.json"), {
      name: "@cairn/sidecar",
      bin: { "cairn-sidecar": "./dist/bin.js" },
      dependencies: { "@cairn/adapter": "workspace:^", jose: "6.2.12", ws: "8.21.3" },
    });
    const changedSidecarManifestDigest = readSidecarRuntimeDigest(repositoryRoot);
    assert.notEqual(changedSidecarManifestDigest, firstDigest);

    writeJson(join(repositoryRoot, "packages/adapter/package.json"), {
      name: "@cairn/adapter",
      version: "0.1.1",
      dependencies: { "@cairn/nested-runner": "workspace:*" },
    });
    assert.notEqual(readSidecarRuntimeDigest(repositoryRoot), changedSidecarManifestDigest);
  });
});

void test("the sidecar digest follows every web build file, and a missing, empty or linked build fails", async (context) => {
  const { parent, repositoryRoot } = createRuntimeFixture({ context });
  const web = join(repositoryRoot, "apps", "web", "dist");
  const before = readSidecarRuntimeDigest(repositoryRoot);
  assert.equal(await readSidecarRuntimeDigestParallel(repositoryRoot), before);
  writeFile(join(web, "assets", "app.js"), "export const page = 2;\n");
  const changed = readSidecarRuntimeDigest(repositoryRoot);
  assert.notEqual(changed, before);
  assert.equal(await readSidecarRuntimeDigestParallel(repositoryRoot), changed);
  writeFile(join(web, "assets", "extra.css"), "body {}\n");
  assert.notEqual(readSidecarRuntimeDigest(repositoryRoot), changed);
  const outside = join(parent, "outside");
  writeFile(join(outside, "planted.js"), "planted\n");
  symlinkSync(outside, join(web, "linked"), "junction");
  assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /web build holds a link: apps\/web\/dist\/linked/u);
  await assert.rejects(readSidecarRuntimeDigestParallel(repositoryRoot), /web build holds a link/u);
  rmSync(join(web, "linked"));
  rmSync(web, { recursive: true });
  assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /web build is missing: apps\/web\/dist/u);
  mkdirSync(web);
  assert.throws(() => readSidecarRuntimeDigest(repositoryRoot), /web build is empty/u);
});

for (const parallel of [true, false]) void test(`one release read serves every service, and a service it cannot read fails alone (parallel ${parallel})`, async (context) => {
  const { repositoryRoot } = createRuntimeFixture({ context });
  const connector = join(repositoryRoot, "packages", "connector");
  writeJson(join(connector, "package.json"), { name: "@cairn/connector", dependencies: { "@cairn/adapter": "workspace:*" } });
  writeFile(join(connector, "dist", "bin.js"), "export const connector = true;\n");
  writeFile(join(repositoryRoot, "packages", "mcp", "dist", "server.mjs"), "export const server = 1;\n");
  mkdirSync(join(connector, "node_modules", "@cairn"), { recursive: true });
  symlinkSync(join(repositoryRoot, "packages", "adapter"), join(connector, "node_modules", "@cairn", "adapter"), "junction");
  const read: string[] = [];
  let files = 0;
  const digests = await readReleaseDigests(repositoryRoot, parallel, (reading) => { files = reading.files; }, (path) => { read.push(path); return readFile(path); });
  assert.equal(digests.sidecar(), readSidecarRuntimeDigest(repositoryRoot));
  assert.equal(digests.connector(), readConnectorRuntimeDigest(repositoryRoot));
  assert.throws(() => digests.modelRelay(), /ENOENT/u);
  assert.throws(() => digests.notification(), /ENOENT/u);
  assert.deepEqual(digests.unreadable, ["modelRelay", "notification"]);
  assert.equal(new Set(read).size, read.length, "no file is read twice");
  // Seven manifests, seven package files, two page files, the connector's own two files and the MCP bundle.
  assert.equal(files, 19);
});

void test("the connector digest follows the corpus MCP bundle it hands agents, and fails without it", (context) => {
  const parent = mkdtempSync(join(tmpdir(), "cairn-connector-release-test-"));
  context.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "release");
  writeJson(join(root, "packages", "connector", "package.json"), { name: "@cairn/connector", bin: { "cairn-connector": "./dist/bin.js" } });
  writeFile(join(root, "packages", "connector", "dist", "bin.js"), "export const connector = true;\n");
  writeFile(join(root, "packages", "mcp", "dist", "server.mjs"), "export const server = 1;\n");
  const before = readConnectorRuntimeDigest(root);
  writeFile(join(root, "packages", "mcp", "dist", "server.mjs"), "export const server = 2;\n");
  assert.notEqual(readConnectorRuntimeDigest(root), before);
  rmSync(join(root, "packages", "mcp"), { recursive: true });
  assert.throws(() => readConnectorRuntimeDigest(root));
});
