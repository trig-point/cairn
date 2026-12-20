import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { launchFixture, waitForCorpusDaemonExit } from "./support/corpus-launch-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

void test("E2 EPERM requires the namespace socket to disappear before shutdown completes", options, async (context) => {
  const fixture = await launchFixture();
  const socketPath = join(fixture.home, "mcp-mux-muxd.ctl.sock");
  let inspections = 0;
  let observed!: () => void;
  const inspectedAgain = new Promise<void>(resolve => { observed = resolve; });
  context.mock.method(process, "kill", () => {
    if (++inspections === 2) observed();
    throw Object.assign(new Error("Foreign PID"), { code: "EPERM" });
  });
  try {
    await writeFile(socketPath, "socket still owned");
    const waiting = waitForCorpusDaemonExit(12345, context.signal, fixture.home);
    const checked = Promise.race([inspectedAgain, waiting.then(() => assert.fail("Socket was still present"))]);
    await checked;
    await rm(socketPath);
    await waiting;
    assert.ok(inspections >= 2);
    await waitForCorpusDaemonExit(12345, context.signal, fixture.home);
  } finally { await fixture.cleanup(); }
});
