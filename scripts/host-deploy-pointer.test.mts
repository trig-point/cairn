import { isolatedHome } from "../test-support/isolated-home.mts";
import "../test-support/require-isolated-home.mts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { fileSymlinkSkip } from "../test-support/symlink.mts";
import { installRunner, readCurrentRunner, readPointer } from "./host-deploy-pointer.mts";

const environment = Object.fromEntries(isolatedHome.variables.map((name) => [name, process.env[name]!]));
Object.assign(environment, { PATH: process.env.PATH ?? "", TMPDIR: isolatedHome.root, TEMP: isolatedHome.root, TMP: isolatedHome.root });
if (process.env.NODE_TEST_CONTEXT !== undefined) environment.NODE_TEST_CONTEXT = process.env.NODE_TEST_CONTEXT;
if (process.platform === "win32" && process.env.SystemRoot !== undefined) environment.SystemRoot = process.env.SystemRoot;
for (const name of Object.keys(process.env)) delete process.env[name];
Object.assign(process.env, environment);

function fixture(context: { after: (action: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "cairn-version-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const installed = join(root, "installed");
  mkdirSync(source);
  mkdirSync(installed);
  const names = ["host-deploy-runner.mts", "run-journal.mts", "windows-run-job-type.mts"];
  for (const name of names) writeFileSync(join(source, name), name);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const bundleHash = hash(names.map((name) => hash(name)).join(""));
  const files = [...names.map((name) => ({ name, source: join(source, name) })),
    ...["host-deploy-pointer.mts", "host-deploy-start.mts"].map((name) => ({ name, source: fileURLToPath(new URL(`./${name}`, import.meta.url)) }))];
  return { root, source, installed, names, bundleHash, files };
}

void test("registration repairs a damaged version without changing the pointer", async (context) => {
  const { installed, names, bundleHash, files } = fixture(context);
  const selfTest = () => Promise.resolve();
  await installRunner(installed, files, bundleHash, process.execPath, selfTest);
  const pointer = readFileSync(join(installed, "pointer.json"));
  const file = join(installed, "versions", bundleHash, names[1]!);
  writeFileSync(file, "damaged");
  await installRunner(installed, files, bundleHash, process.execPath, selfTest);
  assert.equal(readFileSync(file, "utf8"), names[1]);
  assert.deepEqual(readFileSync(join(installed, "pointer.json")), pointer);
  assert.equal(readCurrentRunner(installed).version.bundleHash, bundleHash);
});

void test("registration restores the old folder if installing a repair fails", async (context) => {
  const { installed, names, bundleHash, files } = fixture(context);
  await installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve());
  const folder = join(installed, "versions", bundleHash);
  const file = join(folder, names[1]!);
  writeFileSync(file, "damaged");
  const pointer = readFileSync(join(installed, "pointer.json"));
  const filesystem = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const original = filesystem.renameSync;
  const rename = context.mock.method(filesystem, "renameSync", (...args: Parameters<typeof filesystem.renameSync>) => {
    if (String(args[0]).includes(".install-") && String(args[1]) === folder) throw Object.assign(new Error("replacement blocked"), { code: "EACCES" });
    return Reflect.apply(original, filesystem, args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve()), /replacement blocked/u);
    assert.equal(readFileSync(file, "utf8"), "damaged");
    assert.deepEqual(readFileSync(join(installed, "pointer.json")), pointer);
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
});

void test("registration checks the staged hash before running a self-test", async (context) => {
  const { source, installed, names, bundleHash, files } = fixture(context);
  writeFileSync(join(source, names[1]!), "changed");
  let selfTests = 0;
  await assert.rejects(installRunner(installed, files, bundleHash, process.execPath, () => { selfTests += 1; return Promise.resolve(); }), /hash/u);
  assert.equal(selfTests, 0);
});

void test("registration reports elapsed time while the runner self-test waits", async (context) => {
  const { installed, bundleHash, files } = fixture(context);
  context.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
  const log = context.mock.method(console, "error", () => {});
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const operation = installRunner(installed, files, bundleHash, process.execPath, () => { entered.resolve(); return release.promise; });
  try {
    await Promise.race([entered.promise, operation.then(() => { throw new Error("Self-test did not start"); })]);
    assert.match(String(log.mock.calls[0]?.arguments[0]), /Checking runner version/u);
    context.mock.timers.tick(2_000);
    assert.match(String(log.mock.calls[1]?.arguments[0]), /2 s/u);
  } finally { release.resolve(); await operation; context.mock.timers.reset(); }
});

void test("registration flushes version files before publishing the pointer", async (context) => {
  const { installed, names, bundleHash, files } = fixture(context);
  const filesystem = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const original = filesystem.writeFileSync;
  const flushed: string[] = [];
  const mock = context.mock.method(filesystem, "writeFileSync", (...args: Parameters<typeof writeFileSync>) => {
    const [path, , options] = args;
    if (typeof path === "string" && path.includes(".install-") && typeof options === "object" && options !== null && "flush" in options && options.flush === true) flushed.push(path);
    return Reflect.apply(original, filesystem, args);
  });
  syncBuiltinESMExports();
  try {
    await installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve());
    assert.deepEqual(flushed.map((path) => names.find((name) => path.endsWith(name))).sort(), [...names].sort());
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

void test("registration retries a held rename without waiting on real time", async (context) => {
  const { installed, bundleHash, files } = fixture(context);
  const filesystem = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const original = filesystem.renameSync;
  let attempts = 0;
  const retried = new Set<string>();
  const waits: number[] = [];
  const rename = context.mock.method(filesystem, "renameSync", (...args: Parameters<typeof filesystem.renameSync>) => {
    attempts += 1;
    if (attempts <= 2) throw Object.assign(new Error("held"), { code: attempts === 1 ? "EPERM" : "EBUSY" });
    const destination = String(args[1]);
    if (["pointer.json", "host-deploy-pointer.mts", "host-deploy-runner.mts"].some((name) => destination.endsWith(name)) && !retried.has(destination)) {
      retried.add(destination);
      throw Object.assign(new Error("held"), { code: "EBUSY" });
    }
    return Reflect.apply(original, filesystem, args);
  });
  // eslint-disable-next-line cairn/no-test-sleep -- The mock records delays and never waits.
  const pause = context.mock.method(Atomics, "wait", (_array: Int32Array, _index: number, _value: number, milliseconds: number | undefined) => { waits.push(milliseconds ?? 0); return "timed-out"; });
  syncBuiltinESMExports();
  try {
    await installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve());
    assert.equal(readCurrentRunner(installed).version.bundleHash, bundleHash);
    assert.deepEqual(waits, [20, 40, 20, 20, 20]);
  // eslint-disable-next-line cairn/no-test-sleep -- Restore the mocked wait.
  } finally { rename.mock.restore(); pause.mock.restore(); syncBuiltinESMExports(); }
});

void test("the pointer refuses a version folder linked outside versions", (context) => {
  const { root, installed, names, bundleHash } = fixture(context);
  const versions = join(installed, "versions");
  const outside = join(root, "outside");
  mkdirSync(versions);
  mkdirSync(outside);
  for (const name of names) writeFileSync(join(outside, name), name);
  const folder = join(versions, bundleHash);
  writeFileSync(join(installed, "pointer.json"), JSON.stringify({ current: { bundleHash, nodePath: process.execPath }, previous: null }));
  symlinkSync(outside, folder, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => readCurrentRunner(installed), new RegExp(bundleHash, "u"));
});

void test("the pointer refuses a version file linked outside its folder", { skip: fileSymlinkSkip }, (context) => {
  const { root, installed, names, bundleHash } = fixture(context);
  const versions = join(installed, "versions");
  const outside = join(root, "outside");
  mkdirSync(versions);
  mkdirSync(outside);
  for (const name of names) writeFileSync(join(outside, name), name);
  const folder = join(versions, bundleHash);
  writeFileSync(join(installed, "pointer.json"), JSON.stringify({ current: { bundleHash, nodePath: process.execPath }, previous: null }));
  mkdirSync(folder);
  for (const name of names) {
    if (name === names[1]) symlinkSync(join(outside, name), join(folder, name), "file");
    else writeFileSync(join(folder, name), name);
  }
  assert.throws(() => readCurrentRunner(installed), new RegExp(bundleHash, "u"));
});

void test("the pointer selects the intact runner and refuses a damaged version", (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-pointer-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ["host-deploy-runner.mts", "run-journal.mts", "windows-run-job-type.mts"];
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const bundleHash = hash(files.map((name) => hash(name)).join(""));
  const version = join(root, "versions", bundleHash);
  mkdirSync(version, { recursive: true });
  for (const name of files) writeFileSync(join(version, name), name);
  const pointer = join(root, "pointer.json");
  assert.throws(() => readCurrentRunner(root));
  for (const malformed of ["", "{}", JSON.stringify({ current: { bundleHash: "../outside", nodePath: process.execPath }, previous: null })]) {
    writeFileSync(pointer, malformed);
    assert.throws(() => readCurrentRunner(root));
  }
  writeFileSync(pointer, JSON.stringify({ current: { bundleHash, nodePath: process.execPath }, previous: null }));
  assert.equal(readCurrentRunner(root).runner, join(version, files[0]!));
  writeFileSync(join(version, files[1]!), "damaged");
  assert.throws(() => readCurrentRunner(root), new RegExp(bundleHash, "u"));
  assert.equal(readFileSync(join(version, files[1]!), "utf8"), "damaged");
});

void test("registration recovers when it stops after writing the pointer", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-registration-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const installed = join(root, "installed");
  mkdirSync(source);
  mkdirSync(installed);
  const names = ["host-deploy-runner.mts", "run-journal.mts", "windows-run-job-type.mts"];
  const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
  const bundleHash = hash(names.map((name) => hash(name)).join(""));
  for (const name of names) writeFileSync(join(source, name), name);
  const pointerSource = fileURLToPath(new URL("./host-deploy-pointer.mts", import.meta.url));
  const startSource = join(source, "start.mts");
  const files = [...names.map((name) => ({ name, source: join(source, name) })),
    { name: "host-deploy-pointer.mts", source: pointerSource }, { name: "host-deploy-start.mts", source: startSource }];
  const oldRunner = join(installed, names[0]!);
  writeFileSync(oldRunner, "old runner");
  await assert.rejects(installRunner(installed, files, bundleHash, process.execPath, () => Promise.reject(new Error("self-test failed"))), /self-test failed/u);
  assert.equal(readFileSync(oldRunner, "utf8"), "old runner");
  assert.equal(existsSync(join(installed, "pointer.json")), false);
  mkdirSync(join(installed, "host-deploy-pointer.mts"));
  await assert.rejects(installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve()));
  assert.equal(readFileSync(oldRunner, "utf8"), "old runner");
  assert.equal(existsSync(join(installed, "pointer.json")), false);
  rmSync(join(installed, "host-deploy-pointer.mts"), { recursive: true });
  await assert.rejects(installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve()));
  assert.equal(readFileSync(oldRunner, "utf8"), "old runner");
  assert.equal(readPointer(installed).current.bundleHash, bundleHash);
  writeFileSync(startSource, "stable launcher");
  await installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve());
  assert.equal(readFileSync(oldRunner, "utf8"), "stable launcher");
  assert.equal(readPointer(installed).previous, null);
  await installRunner(installed, files, bundleHash, "/another/node", () => Promise.resolve());
  assert.equal(readFileSync(oldRunner, "utf8"), "stable launcher");
  assert.equal(readPointer(installed).current.nodePath, "/another/node");
  assert.deepEqual(readPointer(installed).previous, { bundleHash, nodePath: process.execPath });
  writeFileSync(join(source, names[0]!), "second runner");
  const nextHash = hash(["second runner", ...names.slice(1)].map((contents) => hash(contents)).join(""));
  await installRunner(installed, files, nextHash, process.execPath, () => Promise.resolve());
  assert.deepEqual(readPointer(installed).previous, { bundleHash, nodePath: "/another/node" });
});

void test("manual commands reach the selected runner through the launcher", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-launcher-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const installed = join(root, "installed");
  mkdirSync(source);
  mkdirSync(installed);
  const output = join(root, "command.txt");
  const names = ["host-deploy-runner.mts", "run-journal.mts", "windows-run-job-type.mts"];
  writeFileSync(join(source, names[0]!), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(output)}, process.argv.slice(2).join(" "));`);
  for (const name of names.slice(1)) writeFileSync(join(source, name), name);
  const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  const bundleHash = hash(names.map((name) => hash(readFileSync(join(source, name)))).join(""));
  const files = [...names.map((name) => ({ name, source: join(source, name) })),
    ...["host-deploy-pointer.mts", "host-deploy-start.mts"].map((name) => ({ name, source: fileURLToPath(new URL(`./${name}`, import.meta.url)) }))];
  await installRunner(installed, files, bundleHash, process.execPath, () => Promise.resolve());
  writeFileSync(join(installed, "pointer.json"), JSON.stringify({ current: { bundleHash, nodePath: "/another/node" }, previous: null }));
  const launch = (args: string[]) => new Promise<number>((resolve, reject) => {
    const worker = new Worker(pathToFileURL(join(installed, names[0]!)), { argv: args });
    worker.on("error", reject);
    worker.on("exit", resolve);
  });
  assert.equal(await launch(["end", "digest"]), 0);
  assert.equal(readFileSync(output, "utf8"), "end digest");
  assert.equal(await launch(["close-journal", "digest", "stayed"]), 0);
  assert.equal(readFileSync(output, "utf8"), "close-journal digest stayed");
  copyFileSync(join(source, names[1]!), join(installed, "versions", bundleHash, names[0]!));
  await assert.rejects(launch(["end", "digest"]), new RegExp(bundleHash, "u"));
  assert.equal(readFileSync(output, "utf8"), "close-journal digest stayed");
});
