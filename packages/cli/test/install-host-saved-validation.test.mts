import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, type CairnConfigInput } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import type { HostInstallRequest } from "../src/install-host.ts";
import { prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
const DOMAIN = ["example", "test"].join(".");
const request: HostInstallRequest = {
  role: "host", nodeId: "host-node", browserOrigin: `https://browser.${DOMAIN}`,
  uplinkHostname: `uplink.${DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`,
  reviewResearchHost: "research-node", overwrite: false,
};
const invalidSavedValues = [
  { name: "hostname", value: `-invalid.${DOMAIN}`, field: "tunnel.uplinkHostname", flag: "--uplink-hostname" },
  { name: "https remote", value: `https://${BACKUP_GITHUB_SSH_HOST}/tester/corpus.git`, field: "remoteUrl", flag: "--corpus-repository" },
  { name: "non-GitHub remote", value: `git@source.${DOMAIN}:tester/corpus.git`, field: "remoteUrl", flag: "--corpus-repository" },
] as const;
for (const invalid of invalidSavedValues) void test(`invalid saved ${invalid.name} refuses before lock and tool mutation`, async (context) => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-saved-validation-"));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const installContext: InstallContext = { docker: ABSENT_DOCKER,
      platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4",
      environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
    };
    const fixture = await prepareHostFixture(installContext);
    const paths = resolveHostInstallPaths(installContext.environment, request.nodeId);
    assert.equal((await runInstall(request, fixture.context)).status, "written");
    await rm(paths.lockPath);
    const source = invalid.name === "hostname" ? paths.configPath : paths.publisherConfigPath;
    const saved = JSON.parse(await readFile(source, "utf8")) as CairnConfigInput & { remoteUrl: string };
    if (invalid.name === "hostname") saved.tunnel.uplinkHostname = invalid.value;
    else saved.remoteUrl = invalid.value;
    await writeFile(source, `${JSON.stringify(saved, null, 2)}\n`);
    const before = await treeBytes(root);
    fixture.launchctl.calls.length = 0;
    const outcome = await runInstall({ role: "host", nodeId: request.nodeId, overwrite: false }, fixture.context);
    assert.equal(outcome.status, "refused");
    assert.ok(outcome.status === "refused" && outcome.reason.includes(invalid.field) && outcome.reason.includes(invalid.flag));
    await context.test("tree bytes remain unchanged", async () => {
      assert.deepEqual(await treeBytes(root), before);
    });
    await context.test("no service tool runs", () => { assert.deepEqual(fixture.launchctl.calls, []); });
  } finally { await rm(root, { recursive: true, force: true }); }
});
