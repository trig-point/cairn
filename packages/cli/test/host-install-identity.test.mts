import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { BACKUP_GITHUB_SSH_HOST, configSchema } from "@cairn/contract/config";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { parseInstallArguments } from "../src/cli-main.ts";
import { runHostInstall, runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import { fixtureInstallPlatform, prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
import { withSharedPowerShell } from "@cairn/host-service";

const domain = ["example", "test"].join(".");

type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & {
  root: string;
  paths: ReturnType<typeof resolveHostInstallPaths>;
};

const installedFixture = (nodeId: string, body: (fixture: Fixture) => Promise<void>): Promise<void> => withSharedPowerShell(() => installedFixtureOnce(nodeId, body));
async function installedFixtureOnce(nodeId: string, body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-host-identity-"));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await mkdir(join(root, "home"));
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: fixtureInstallPlatform, repositoryRoot, runningNodeVersion: "v22.23.4",
      environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } };
    const fixture = await prepareHostFixture(context);
    const initial = await runInstall({ role: "host", nodeId, overwrite: false,
      browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
      corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node" }, fixture.context);
    assert.equal(initial.status, "written", initial.status === "refused" ? initial.reason : "");
    await body({ ...fixture, root, paths: resolveHostInstallPaths(context.environment, nodeId) });
  } finally { await rm(root, { recursive: true, force: true }); }
}

function serviceOperations(fixture: Fixture): readonly string[] {
  return fixture.scheduler?.operations ?? fixture.launchctl.calls
    .filter((call) => call[1] === "bootstrap" || call[1] === "bootout")
    .map((call) => call.join(" "));
}

const entryPoints = { runInstall, runHostInstall };

const identityPairs = [
  { saved: "saved-host", hostname: "other-host" },
  { saved: "saved-host", hostname: "Saved-Host" },
  { saved: "SaVeD-Host", hostname: "saved-host" },
  { saved: "saved-host", hostname: "saved-host" },
];

for (const [name, install] of Object.entries(entryPoints)) {

  for (const { saved, hostname } of identityPairs) {
    void test(`${name} keeps saved ${saved} on no-ID reruns with default ${hostname}`, async () => {
      await installedFixture(saved, async (fixture) => {
        const before = await treeBytes(fixture.root);
        const credential = await readFile(fixture.paths.credentialPath);
        const operations = [...serviceOperations(fixture)];
        for (const repetition of ["first", "second"]) {
          const parsed = parseInstallArguments(["install", "--role", "host"], hostname);
          assert.equal(parsed.role, "host");
          if (parsed.role !== "host") assert.fail("expected a host request");
          const outcome = await install(parsed, fixture.context);
          assert.equal(outcome.status, "written", `${repetition}: ${outcome.status === "refused" ? outcome.reason : outcome.status}`);
          if (outcome.status !== "written") assert.fail("rerun refused");
          assert.equal(outcome.nodeId, saved);
          const config = configSchema.parse(JSON.parse(await readFile(fixture.paths.configPath, "utf8")));
          assert.equal(config.daemon.nodeId, saved);
          assert.ok(config.sidecar.fleet?.machines.some((machine) => machine.nodeId === saved && machine.credentialPath === fixture.paths.credentialPath));
          assert.equal(resolveHostInstallPaths(fixture.context.environment, outcome.nodeId).credentialPath, fixture.paths.credentialPath);
          assert.deepEqual(await readFile(fixture.paths.credentialPath), credential);
          assert.deepEqual(await treeBytes(fixture.root), before);
          assert.deepEqual(serviceOperations(fixture), operations);
        }
      });
    });
  }

  for (const overwrite of [false, true]) {
    for (const explicit of ["other-host", "Saved-Host"]) {
      void test(`${name} refuses explicit ${explicit} before writes with overwrite=${String(overwrite)}`, async () => {
        await installedFixture("saved-host", async (fixture) => {
          const before = await treeBytes(fixture.root);
          const calls = [...fixture.launchctl.calls];
          const operations = [...serviceOperations(fixture)];
          const parsed = parseInstallArguments(["install", "--role", "host", "--node-id", explicit, ...(overwrite ? ["--overwrite"] : [])], "unused-host");
          if (parsed.role !== "host") assert.fail("expected a host request");
          const outcome = await install(parsed, fixture.context);
          assert.deepEqual(outcome, { status: "refused", reason: `${fixture.paths.configPath}:daemon.nodeId cannot change` });
          assert.deepEqual(await treeBytes(fixture.root), before);
          assert.deepEqual(fixture.launchctl.calls, calls);
          assert.deepEqual(serviceOperations(fixture), operations);
        });
      });
    }
  }
}
