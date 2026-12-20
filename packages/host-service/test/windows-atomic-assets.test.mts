import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { readPackagedAsset, verifyAtomicPackage, withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";

await test("packed atomic assets verify only intact supported package bytes", async (context) => {
  await withAtomicPackage(async (fixture) => {
    await context.test("extracted real index and asset stay inside packed dist with exact committed bytes", async () => {
      await verifyAtomicPackage(fixture);
    });
    for (const filename of ["manifest.json", "cairn-atomic-launcher.exe"]) {
      await context.test(`missing, malformed and changed ${filename} refuse in a fresh process`, async () => {
        const path = join(fixture.packageRoot, "dist/windows-atomic", filename);
        const original = await readFile(path);
        try {
          await rm(path);
          await assert.rejects(readPackagedAsset(fixture));
          await writeFile(path, filename.endsWith(".json") ? "{" : Buffer.alloc(0));
          await assert.rejects(readPackagedAsset(fixture));
          let changed: Buffer;
          if (filename.endsWith(".json")) {
            const manifest: unknown = JSON.parse(original.toString("utf8"));
            assert.ok(manifest && typeof manifest === "object" && !Array.isArray(manifest));
            const field = Object.keys(manifest)[0];
            assert.ok(field);
            changed = Buffer.from(JSON.stringify({ ...manifest, [field]: null }));
          } else {
            changed = Buffer.from(original);
            changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
          }
          await writeFile(path, changed);
          await assert.rejects(readPackagedAsset(fixture));
        } finally {
          await writeFile(path, original);
        }
      });
    }
  });
});

await test("ordinary asset verification needs no SDK and refuses source or asset drift", async () => {
  const execute = promisify(execFile);
  const scratch = await mkdtemp(join(tmpdir(), "cairn-atomic-verify-"));
  const packageRoot = resolve(import.meta.dirname, "..");
  const tool = join(scratch, "scripts/windows-atomic-assets.mts");
  const verify = () => execute(process.execPath, [tool, "verify"], { env: { ...process.env, PATH: scratch }, windowsHide: true });
  try {
    for (const name of ["scripts/windows-atomic-assets.mts", "src/windows-atomic-job.ts", "src/windows-atomic-guardian.ts",
      "src/windows-atomic-session.ts", "src/windows-atomic-streams.ts", "src/windows-atomic-relay.ts", "src/windows-atomic-launcher.ts", "src/windows-atomic-directory.ts", "src/windows-atomic-staging.ts", "src/windows-atomic-metadata.ts", "assets/windows-atomic/manifest.json",
      "assets/windows-atomic/cairn-atomic-launcher.exe", "scripts/windows-pe-header.mts", "src/windows-task-host.ts", "src/windows-job.ts", "src/windows-stop-pipe.ts", "src/windows-task-name.ts", "src/windows-powershell.ts", "src/command-policy.ts",
      "src/windows-task-host-metadata.ts", "assets/windows-task-host/manifest.json", "assets/windows-task-host/cairn-task-host.exe"]) {
      const destination = join(scratch, name);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(packageRoot, name), destination);
    }
    const dependencyScope = join(scratch, "node_modules/@cairn");
    await mkdir(dependencyScope, { recursive: true });
    await symlink(resolve(packageRoot, "..", "contract"), join(dependencyScope, "contract"), process.platform === "win32" ? "junction" : "dir");
    await verify();
    const source = join(scratch, "src/windows-atomic-launcher.ts");
    const originalSource = await readFile(source, "utf8");
    await writeFile(source, originalSource.replace("CairnAtomicLauncher", "CairnChangedLauncher"));
    await assert.rejects(verify(), /Source drift/);
    await writeFile(source, originalSource);
    for (const name of ["manifest.json", "cairn-atomic-launcher.exe"]) {
      const path = join(scratch, "assets/windows-atomic", name);
      const original = await readFile(path);
      await rm(path);
      await assert.rejects(verify(), /ENOENT/);
      await writeFile(path, name.endsWith(".json") ? "{}" : Buffer.alloc(0));
      await assert.rejects(verify(), /manifest differs|digest mismatch/);
      await writeFile(path, original);
    }
    for (const [filename, before, after] of [
      ["windows-task-host.ts", "CairnTaskHost", "CairnChangedHost"],
      ["windows-job.ts", "CairnTaskJob", "CairnChangedJob"],
    ] as const) {
      const hostSource = join(scratch, "src", filename);
      const originalHostSource = await readFile(hostSource, "utf8");
      await writeFile(hostSource, originalHostSource.replace(before, after));
      await assert.rejects(verify(), /Source drift/);
      await writeFile(hostSource, originalHostSource);
    }
    for (const name of ["manifest.json", "cairn-task-host.exe"]) {
      const path = join(scratch, "assets/windows-task-host", name);
      const original = await readFile(path);
      await rm(path);
      await assert.rejects(verify(), /ENOENT/);
      await writeFile(path, name.endsWith(".json") ? "{}" : Buffer.alloc(0));
      await assert.rejects(verify(), /manifest differs|digest mismatch/);
      await writeFile(path, original);
    }
    // A console image with a matching digest is refused by the PE check alone.
    const hostExe = join(scratch, "assets/windows-task-host/cairn-task-host.exe");
    const hostManifest = join(scratch, "assets/windows-task-host/manifest.json");
    const hostMetadata = join(scratch, "src/windows-task-host-metadata.ts");
    const [exe, manifestText, metadataText] = [await readFile(hostExe), await readFile(hostManifest, "utf8"), await readFile(hostMetadata, "utf8")];
    const consoleImage = Buffer.from(exe);
    consoleImage.writeUInt16LE(3, consoleImage.readInt32LE(0x3c) + 24 + 68);
    const [before, after] = [exe, consoleImage].map((bytes) => createHash("sha256").update(bytes).digest("hex"));
    assert.ok(before && after && before !== after);
    await writeFile(hostExe, consoleImage);
    await writeFile(hostManifest, manifestText.replace(before, after));
    await writeFile(hostMetadata, metadataText.replace(before, after));
    await assert.rejects(verify(), /expected subsystem/);
    await writeFile(hostExe, exe);
    await writeFile(hostManifest, manifestText);
    await writeFile(hostMetadata, metadataText);
    await verify();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
