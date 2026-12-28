import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundleInstallDrivers } from "../support/install-bundle.mts";

void test("the install drivers can be bundled for the test machines", async context => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "cairn-install-bundle-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const out = join(folder, "drivers");
  await bundleInstallDrivers(out);
  const written = await readdir(out);
  for (const driver of ["install-macos-host-guest.mjs", "install-windows.mjs"]) assert.ok(written.includes(driver), driver);
});
