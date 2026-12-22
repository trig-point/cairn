import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { windowsShortPath } from "../../../test-support/fixture-privacy.mts";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile, realpath, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, join, normalize, toNamespacedPath } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { runHostInstall, runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import type { HostInstallRequest } from "../src/install-host.ts";
import { prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
import { requireIsolatedInstallHome } from "./support/installation-home-guard.mts";

const domain = ["example", "test"].join(".");
const firstRequest: HostInstallRequest = {
  role: "host", nodeId: "host-node", browserOrigin: `https://browser.${domain}`,
  uplinkHostname: `uplink.${domain}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`,
  reviewResearchHost: "research-node", overwrite: false,
};
const rerunRequest: HostInstallRequest = { role: "host", nodeId: firstRequest.nodeId, overwrite: false };
type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & {
  root: string;
  paths: ReturnType<typeof resolveHostInstallPaths>;
};
type JsonObject = Record<string, unknown>;

async function sandbox(body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-corpus-paths-")));
  try {
    const home = join(root, "home");
    const repositoryRoot = join(home, "checkout");
    await mkdir(repositoryRoot, { recursive: true });
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_DATA_HOME: join(home, ".local", "share"),
    };
    const context: InstallContext = { docker: ABSENT_DOCKER,
      platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment,
    };
    const fixture = await prepareHostFixture(context);
    await body({ ...fixture, root, paths: resolveHostInstallPaths(environment, firstRequest.nodeId) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function install(fixture: Fixture, request = firstRequest): Promise<void> {
  const result = await runInstall(request, fixture.context);
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
}

async function parsed(path: string): Promise<JsonObject> {
  return JSON.parse(await readFile(path, "utf8")) as JsonObject;
}

async function hostConfig(fixture: Fixture): Promise<JsonObject> {
  return parsed(fixture.paths.configPath);
}

async function publisherConfig(fixture: Fixture): Promise<JsonObject> {
  return parsed(fixture.paths.publisherConfigPath);
}

function objectAt(value: JsonObject, key: string): JsonObject {
  const child = value[key];
  assert.equal(typeof child, "object", `${key} must be an object`);
  assert.ok(child !== null && !Array.isArray(child), `${key} must be an object`);
  return child as JsonObject;
}

async function stableTree(root: string): Promise<Record<string, string>> {
  const entries = await treeBytes(root);
  return Object.fromEntries(Object.entries(entries).filter(([path]) => !path.includes("/install-lock.db")));
}

async function configBytes(fixture: Fixture): Promise<readonly [string, string]> {
  return [
    await readFile(fixture.paths.configPath, "utf8"),
    await readFile(fixture.paths.publisherConfigPath, "utf8"),
  ];
}

void test("a Darwin fixture folder created under one spelling of its path keeps its simulated modes under its real path",
  { skip: process.platform === "win32" ? false : "Only Windows backs Darwin fixture modes with a path registry" }, async () => {
    const created = await darwinPrivateTempDirectory(join(toNamespacedPath(tmpdir()), "cairn-fixture-spelling-"));
    try {
      const realRoot = await realpath(created);
      assert.notEqual(realRoot, created);
      const state = join(realRoot, "state");
      await mkdir(state, { mode: 0o700 });
      assert.equal(((await lstat(state)).mode & 0o777).toString(8), "700");
    } finally {
      await rm(created, { recursive: true, force: true });
    }
  });

async function seedPair(fixture: Fixture): Promise<void> {
  await install(fixture);
}


void test("fresh host install writes one lexical corpus root to both independent config files", async () => {
  await sandbox(async (fixture) => {
    const operatorHome = realpathSync.native(userInfo().homedir);
    // Another spelling of the operator HOME: its 8.3 short name on Windows, else a link to it.
    let alternateHome = operatorHome;
    if (process.platform === "win32") {
      alternateHome = windowsShortPath(operatorHome);
      // Windows gives only a name over eight characters a short form; on CI its absence means this check weakened.
      assert.ok(!process.env.CI || basename(operatorHome).length <= 8 || alternateHome !== operatorHome, `no 8.3 short name for ${operatorHome}`);
    }
    if (alternateHome === operatorHome) {
      alternateHome = join(fixture.root, "operator-home-alias");
      await symlink(operatorHome, alternateHome, process.platform === "win32" ? "junction" : "dir");
    }
    try {
      for (const HOME of [operatorHome, alternateHome]) {
        assert.throws(() => requireIsolatedInstallHome({ ...fixture.context.environment, HOME }), /HOME resolves inside the operator HOME/u, HOME);
      }
    } finally {
      if (alternateHome === join(fixture.root, "operator-home-alias")) await rm(alternateHome);
    }
    await install(fixture);
    const host = await hostConfig(fixture);
    const publisher = await publisherConfig(fixture);
    const hostPaths = objectAt(host, "paths");
    assert.equal(hostPaths.corpusRoot, join(fixture.root, "home", ".local", "state", "cairn", "corpus"));
    assert.equal(hostPaths.corpusRoot, fixture.paths.corpusHome);
    assert.equal(publisher.corpusHome, fixture.paths.corpusHome);
    assert.equal(normalize(String(hostPaths.corpusRoot)), normalize(String(publisher.corpusHome)));
  });
});

void test("custom equal roots, canonical settings, timings and unrelated publisher fields survive each local rerun", async () => {
  await sandbox(async (fixture) => {
    await seedPair(fixture);
    const host = await hostConfig(fixture);
    const publisher = await publisherConfig(fixture);
    const customRoot = join(fixture.root, "home", "custom-corpus");
    await mkdir(customRoot);
    const publisherRootSpelling = `${customRoot}/./`;
    const hostPaths = objectAt(host, "paths");
    hostPaths.corpusRoot = customRoot;
    const savedCanonical = { host: "saved-canonical-host", authoringRoot: join(fixture.root, "home", "saved-authoring") };
    objectAt(host, "corpus").authoringRoot = savedCanonical.authoringRoot;
    const savedPublisher = {
      ...publisher,
      corpusHome: publisherRootSpelling,
      canonical: savedCanonical,
      remoteUrl: firstRequest.corpusRepository,
      fetchIntervalMinutes: 17,
      freshnessWindowMinutes: 43,
      unrelatedSavedSetting: { enabled: true, label: "keep" },
    };
    await writeFile(fixture.paths.configPath, `${JSON.stringify(host, null, 2)}\n`);
    await writeFile(fixture.paths.publisherConfigPath, `${JSON.stringify(savedPublisher, null, 2)}\n`);
    const tokenCountBefore = fixture.output.filter((line) => line.includes("Sidecar passphrase: ")).length;
    const jobCountBefore = fixture.launchctl.loaded.size;
    const producerBin = join(fixture.root, "home", ".config", "aidb-corpus", "bin");
    const savedPlist = join(fixture.root, "home", "Library", "LaunchAgents", "cairn.corpus-snapshot.plist");
    await mkdir(producerBin, { recursive: true });
    await mkdir(join(fixture.root, "home", "Library", "LaunchAgents"), { recursive: true });
    const savedFiles = [[join(producerBin, "install.mts"), "preserved producer runtime"], [savedPlist, "preserved saved schedule"]] as const;
    for (const [path, bytes] of savedFiles) await writeFile(path, bytes);

    for (const overwrite of [false, true]) {
      await install(fixture, { ...rerunRequest, overwrite });
      const rereadHost = await hostConfig(fixture);
      const rereadPublisher = await publisherConfig(fixture);
      assert.equal(objectAt(rereadHost, "paths").corpusRoot, customRoot);
      assert.equal(rereadPublisher.corpusHome, publisherRootSpelling);
      assert.equal(await realpath(String(objectAt(rereadHost, "paths").corpusRoot)), await realpath(String(rereadPublisher.corpusHome)));
      assert.deepEqual(rereadPublisher.canonical, savedCanonical);
      assert.equal(rereadPublisher.remoteUrl, undefined);
      assert.equal(rereadPublisher.fetchIntervalMinutes, 17);
      assert.equal(rereadPublisher.freshnessWindowMinutes, 43);
      assert.deepEqual(rereadPublisher.unrelatedSavedSetting, { enabled: true, label: "keep" });
      assert.equal(fixture.output.filter((line) => line.includes("Sidecar passphrase: ")).length, tokenCountBefore);
      assert.equal(fixture.launchctl.loaded.size, jobCountBefore);
      for (const [path, bytes] of savedFiles) assert.equal(await readFile(path, "utf8"), bytes);
    }
  });
});

for (const overwrite of [false, true]) {
  void test(`different saved roots refuse before writes and explain the two-path repair (overwrite=${String(overwrite)})`, async () => {
    await sandbox(async (fixture) => {
      await seedPair(fixture);
      const host = await hostConfig(fixture);
      const publisher = await publisherConfig(fixture);
      const hostRoot = join(fixture.root, "host-root");
      const publisherRoot = join(fixture.root, "publisher-root");
      await mkdir(hostRoot);
      await mkdir(publisherRoot);
      objectAt(host, "paths").corpusRoot = hostRoot;
      publisher.corpusHome = publisherRoot;
      await writeFile(fixture.paths.configPath, `${JSON.stringify(host, null, 2)}\n`);
      await writeFile(fixture.paths.publisherConfigPath, `${JSON.stringify(publisher, null, 2)}\n`);
      const before = await stableTree(fixture.root);
      const previousConfigs = await configBytes(fixture);
      const serviceWritesBefore = fixture.launchctl.calls.filter((call) => call[1] === "bootstrap" || call[1] === "bootout");
      const result = await runInstall({ ...rerunRequest, overwrite }, fixture.context);
      assert.equal(result.status, "refused");
      assert.ok(isDeepStrictEqual(await stableTree(fixture.root), before), "refusal preserves the entire tree");
      assert.ok(isDeepStrictEqual(await configBytes(fixture), previousConfigs), "refusal preserves both config files");
      assert.deepEqual(fixture.launchctl.calls.filter((call) => call[1] === "bootstrap" || call[1] === "bootout"), serviceWritesBefore);
      if (result.status === "refused") {
        for (const clue of [hostRoot, publisherRoot, "--overwrite", "same existing directory"]) assert.ok(result.reason.includes(clue), clue);
      }
    });
  });
}

void test("a write fault between publisher and host config commits reports partial state and retry adopts the saved root", async () => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-corpus-path-fault-"));
  try {
    const home = join(root, "home");
    const repositoryRoot = join(home, "checkout");
    await mkdir(repositoryRoot, { recursive: true });
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = {
      HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local", "state"), XDG_DATA_HOME: join(home, ".local", "share"),
    };
    const paths = resolveHostInstallPaths(environment, firstRequest.nodeId);
    const failingOperations = {
      ...nodeConfigWriteOperations,
      async commitWithoutReplacing(temporaryPath: string, targetPath: string): Promise<void> {
        if (targetPath === paths.configPath) throw new Error("injected host config commit fault");
        await nodeConfigWriteOperations.commitWithoutReplacing(temporaryPath, targetPath);
      },
    };
    const context: InstallContext = { docker: ABSENT_DOCKER,
      platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment,
      writeOperations: failingOperations,
    };
    const fixture = await prepareHostFixture(context);
    const firstResult = await runHostInstall(firstRequest, fixture.context, "configuration");
    assert.equal(firstResult.status, "refused");
    assert.equal(fixture.launchctl.loaded.size, 0);
    assert.equal(await readFile(paths.configPath, "utf8").then(() => true, () => false), false);
    const survivingPublisher = await publisherConfig({ ...fixture, root, paths });
    assert.equal(survivingPublisher.corpusHome, paths.corpusHome);
    const retry = await runInstall(firstRequest, { ...fixture.context, writeOperations: nodeConfigWriteOperations });
    assert.equal(retry.status, "written", retry.status === "refused" ? retry.reason : "");
    assert.equal(objectAt(await hostConfig({ ...fixture, root, paths }), "paths").corpusRoot, paths.corpusHome);
    assert.equal((await publisherConfig({ ...fixture, root, paths })).corpusHome, paths.corpusHome);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
