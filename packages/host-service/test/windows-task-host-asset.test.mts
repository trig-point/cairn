import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";
import { readPackagedHost, verifyHostPackage } from "../scripts/windows-task-host-package-smoke.mts";
import { TASK_HOST_SOURCE } from "../src/windows-task-host.ts";
import { WINDOWS_TASK_HOST_METADATA } from "../src/windows-task-host-metadata.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");




await test("the packed task host loader returns only the intact pinned bytes", async (context) => {
  await withAtomicPackage(async (fixture) => {
    const directory = join(fixture.packageRoot, "dist/windows-task-host");
    await context.test("extracted real index and asset stay inside packed dist with exact committed bytes", async () => {
      await verifyHostPackage(fixture);
    });
    await context.test("a missing, malformed or changed manifest refuses", async () => {
      const manifest = join(directory, "manifest.json");
      const original = await readFile(manifest, "utf8");
      try {
        await rm(manifest);
        await assert.rejects(readPackagedHost(fixture), /ENOENT/);
        await writeFile(manifest, "{");
        await assert.rejects(readPackagedHost(fixture), /SyntaxError/);
        await writeFile(manifest, JSON.stringify({ ...JSON.parse(original) as object, extra: true }));
        await assert.rejects(readPackagedHost(fixture), /manifest mismatch/);
        await writeFile(manifest, JSON.stringify({ ...JSON.parse(original) as object, executable: "other.exe" }));
        await assert.rejects(readPackagedHost(fixture), /manifest mismatch/);
      } finally {
        await writeFile(manifest, original);
      }
      await verifyHostPackage(fixture);
    });
    await context.test("a missing, empty or changed executable refuses", async () => {
      const path = join(directory, "cairn-task-host.exe");
      const original = await readFile(path);
      try {
        await rm(path);
        await assert.rejects(readPackagedHost(fixture), /ENOENT/);
        await writeFile(path, Buffer.alloc(0));
        await assert.rejects(readPackagedHost(fixture), /digest mismatch/);
        const changed = Buffer.from(original);
        changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
        await writeFile(path, changed);
        await assert.rejects(readPackagedHost(fixture), /digest mismatch/);
      } finally {
        await writeFile(path, original);
      }
      await verifyHostPackage(fixture);
    });
    await context.test("a pinned source digest that no longer matches the source refuses", async () => {
      const manifest = join(directory, "manifest.json");
      const metadata = join(fixture.packageRoot, "dist/windows-task-host-metadata.js");
      const [manifestText, metadataText] = [await readFile(manifest, "utf8"), await readFile(metadata, "utf8")];
      const pinned = WINDOWS_TASK_HOST_METADATA.sourceDigests.host;
      assert.ok(manifestText.includes(pinned) && metadataText.includes(pinned), "the packed copy pins the host source digest");
      try {
        await writeFile(manifest, manifestText.replace(pinned, digest("changed source")));
        await writeFile(metadata, metadataText.replace(pinned, digest("changed source")));
        await assert.rejects(readPackagedHost(fixture), /source digest mismatch/);
      } finally {
        await writeFile(manifest, manifestText);
        await writeFile(metadata, metadataText);
      }
      await verifyHostPackage(fixture);
    });
  });
});

await test("the pinned task host metadata describes the checked-in source", () => {
  assert.equal(WINDOWS_TASK_HOST_METADATA.sourceDigests["host"], digest(TASK_HOST_SOURCE));
  assert.equal(WINDOWS_TASK_HOST_METADATA.executable, "cairn-task-host.exe");
  assert.equal(WINDOWS_TASK_HOST_METADATA.architecture, "x64");
  assert.equal(WINDOWS_TASK_HOST_METADATA.subsystem, "windows");
});
