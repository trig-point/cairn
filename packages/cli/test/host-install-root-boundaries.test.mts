import { linkDirectory } from "../../../test-support/symlink.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import type { HostInstallRequest } from "../src/install-types.ts";
import { prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
const domain = ["example", "test"].join(".");
const request: HostInstallRequest = {
  role: "host", nodeId: "host-node", browserOrigin: `https://browser.${domain}`,
  uplinkHostname: `uplink.${domain}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`,
  reviewResearchHost: "research-node", overwrite: false,
};
type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & {
  root: string; physicalHome: string; paths: ReturnType<typeof resolveHostInstallPaths>;
};
type JsonObject = Record<string, unknown>;
async function sandbox(linkDepth: "parent" | "higher" | "none", body: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-root-boundaries-")));
  try {
    const physicalParent = join(root, "physical");
    await mkdir(physicalParent);
    const alias = join(root, "alias");
    if (linkDepth !== "none") await linkDirectory(physicalParent, alias);
    const suffix = linkDepth === "higher" ? "nested/home" : "home";
    const physicalHome = join(physicalParent, suffix);
    const home = join(linkDepth === "none" ? physicalParent : alias, suffix);
    const repositoryRoot = join(root, "checkout");
    await mkdir(repositoryRoot);
    await mkdir(physicalHome, { recursive: true });
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local/state"), XDG_DATA_HOME: join(home, ".local/share") };
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: "darwin", runningNodeVersion: "v22.23.4", repositoryRoot, environment };
    const prepared = await prepareHostFixture(context);
    const fixture = { ...prepared, root, physicalHome, paths: resolveHostInstallPaths(environment, request.nodeId) };
    const fresh = await runInstall(request, fixture.context);
    assert.equal(fresh.status, "written", "identical fresh roots under the linked prefix must install");
    await body(fixture);
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function saveRoots(fixture: Fixture, hostRoot: string, publisherRoot: string, authoringRoot?: string): Promise<void> {
  const host = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as JsonObject;
  const publisher = JSON.parse(await readFile(fixture.paths.publisherConfigPath, "utf8")) as JsonObject;
  (host.paths as JsonObject).corpusRoot = hostRoot;
  publisher.corpusHome = publisherRoot;
  if (authoringRoot !== undefined) {
    (publisher.canonical as JsonObject).authoringRoot = authoringRoot;
    (host.corpus as JsonObject).authoringRoot = authoringRoot;
  }
  await writeFile(fixture.paths.configPath, JSON.stringify(host));
  await writeFile(fixture.paths.publisherConfigPath, JSON.stringify(publisher));
}

async function stableTree(root: string): Promise<Record<string, string>> {
  return Object.fromEntries(Object.entries(await treeBytes(root)).filter(([path]) => !path.endsWith("/install-lock.db")));
}

async function assertRefusal(fixture: Fixture, reason: RegExp): Promise<void> {
  const before = await stableTree(fixture.root);
  const serviceWrites = fixture.launchctl.calls.filter((call) => ["bootstrap", "bootout"].includes(call[1]!));
  for (const overwrite of [false, true]) {
    const result = await runInstall({ role: "host", nodeId: request.nodeId, overwrite }, fixture.context);
    assert.equal(result.status, "refused", "unsafe saved roots must refuse");
    if (result.status === "refused") assert.match(result.reason, reason, "refusal must identify the root safety problem");
    assert.ok(isDeepStrictEqual(await stableTree(fixture.root), before), "refusal preserves config and material bytes");
    assert.deepEqual(fixture.launchctl.calls.filter((call) => ["bootstrap", "bootout"].includes(call[1]!)), serviceWrites, "refusal preserves services");
  }
}

for (const linkDepth of ["parent", "higher"] as const) {
  for (const linkedSetting of ["host", "publisher"] as const) void test(`different saved spellings through a link at ${linkDepth} above HOME in ${linkedSetting} refuse before writes`, async () => {
    await sandbox(linkDepth, async (fixture) => {
      const lexicalRoot = join(fixture.paths.home, "corpus");
      const physicalRoot = join(fixture.physicalHome, "corpus");
      await mkdir(physicalRoot);
      assert.equal(await realpath(lexicalRoot), await realpath(physicalRoot));
      await saveRoots(fixture, linkedSetting === "host" ? lexicalRoot : physicalRoot, linkedSetting === "publisher" ? lexicalRoot : physicalRoot);
      await assertRefusal(fixture, /link or junction|without a link/u);
    });
  });
  void test(`identical saved spellings under the ${linkDepth} linked prefix remain valid`, async () => {
    await sandbox(linkDepth, async (fixture) => {
      for (const overwrite of [false, true]) {
        const result = await runInstall({ role: "host", nodeId: request.nodeId, overwrite }, fixture.context);
        assert.equal(result.status, "written", "identical saved spellings keep the trusted HOME boundary");
      }
    });
  });
}

for (const nesting of ["authoring inside snapshot", "snapshot inside authoring"] as const) {
  void test(`equal saved snapshot roots refuse ${nesting} before writes`, async () => {
    await sandbox("none", async (fixture) => {
      const outer = join(fixture.physicalHome, "overlap");
      const inner = join(outer, "nested");
      await mkdir(inner, { recursive: true });
      const snapshot = nesting === "authoring inside snapshot" ? outer : inner;
      const authoring = nesting === "authoring inside snapshot" ? inner : outer;
      await saveRoots(fixture, snapshot, snapshot, authoring);
      await assertRefusal(fixture, /canonical\.authoringRoot=.*overlaps the snapshot root/u);
    });
  });
}
