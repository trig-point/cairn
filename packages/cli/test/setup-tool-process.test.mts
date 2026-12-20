import assert from "node:assert/strict";
import test from "node:test";
import { runToolProgram } from "../src/setup-tool-platform.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { SteppedClock } from "./support/setup-clock.mts";
import { setupProcessTree } from "./support/setup-process-tree.mts";

for (const mode of ["abort", "deadline"] as const) {
  void test(`${mode} terminates an installer's whole process tree before settling`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
    const tree = await setupProcessTree(context);
    const controller = new AbortController();
    const clock = new SteppedClock();
    context.after(() => { controller.abort(); });
    const pending = runToolProgram({ platform: process.platform, architecture: process.arch, environment: process.env, signal: controller.signal }, process.execPath, ["--input-type=module", "-e", tree.program], process.env, {
      clock,
    });
    const rejection = assert.rejects(pending, mode === "abort" ? /cancelled|abort/iu : /stopped at 300000 ms/u);
    await tree.connected;
    tree.assertRunning();
    tree.expectInterruption();
    if (mode === "abort") controller.abort();
    else clock.step();
    await tree.waitForStopped();
    clock.step();
    await rejection;
    await tree.waitForStopped();
  });
}
