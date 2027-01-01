import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { installRunner, readCurrentRunner, readPointer } from "./host-deploy-pointer.mts";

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
