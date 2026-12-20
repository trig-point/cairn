import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareHostFixture } from "./host-install-fixture.mts";
import { fixtureDeployKey } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const { runInstall } = await import("./support/isolated-install-commands.mts");

await test("host admission readiness is reported before install returns and never on refusal", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform === "win32" ? "A simulated macOS host install checks its directories by POSIX mode bits, which Windows does not have" : false }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "setup-host-ready-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const repositoryRoot = join(root, "repository"); await mkdir(repositoryRoot); await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") }, platform: "darwin", repositoryRoot, runningNodeVersion: "22.23.4", host: { keyRunner: fixtureDeployKey().keyRunner } });
  let readyCalls = 0;
  const input = { ...fixture.context, onHostReady: () => { readyCalls += 1; } };
  const request = { role: "host" as const, nodeId: "host", overwrite: false, browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test", corpusRepository: "git@github.com:tester/corpus.git", reviewResearchHost: "host" };
  const outcome = await runInstall(request, input);
  assert.equal(outcome.status, "written", JSON.stringify(outcome));
  assert.equal(readyCalls, 1, "Setup checks for cancellation at the host admission readiness event.");
  const refusal = await runInstall(request, { ...input, runningNodeVersion: "0.0.0" });
  assert.equal(refusal.status, "refused"); assert.equal(readyCalls, 1);
  const unready = await runInstall(request, { ...input, host: { ...input.host, readiness: () => Promise.resolve({ ready: false, reason: "Host feed unavailable." }) } });
  assert.equal(unready.status, "refused"); assert.equal(readyCalls, 1);
});
