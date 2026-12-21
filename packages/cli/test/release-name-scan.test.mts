import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { withSharedPowerShell } from "@cairn/host-service";
import { hostServiceTarget, sidecarServiceSpec } from "../src/host-install-services.ts";
import type { HostInstallRequest } from "../src/install-host.ts";
import { runInstall, type InstallContext } from "./support/isolated-install-commands.mts";
import { prepareHostFixture, fixtureInstallPlatform } from "./host-install-fixture.mts";
import { releaseNameLeaks, textNamesRelease } from "./support/release-name-scan.mts";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();

const DOMAIN = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "host-node", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`,
  corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node", overwrite: false };
const NAME = `cairn-${"5".repeat(40)}`;
const windowsOnly = { skip: process.platform === "win32" ? false : "the release link exists only on a Windows host" };

type Installed = Awaited<ReturnType<typeof prepareHostFixture>> & { root: string; paths: ReturnType<typeof resolveHostInstallPaths>; releases: string; launcher: string };

/** `linked` installs from a canonical folder under `%LOCALAPPDATA%\Cairn\tools\releases`, which turns link mode on. */
const installedHost = (linked: boolean, body: (installed: Installed) => Promise<void>): Promise<void> => withSharedPowerShell(async () => {
  const directory = await privateTempDirectory(join(scratchBase, "cairn-release-scan-"));
  const root = process.platform === "win32" ? directory : await realpath(directory);
  try {
    const localAppData = join(root, "local-app-data");
    const releases = join(localAppData, "Cairn", "tools", "releases");
    const repositoryRoot = linked ? join(releases, NAME) : join(root, "repository");
    await mkdir(repositoryRoot, { recursive: true });
    if (fixtureInstallPlatform === "win32") await mkdir(join(root, "home"));
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), LOCALAPPDATA: localAppData };
    const servedRevision = () => Promise.resolve(readFileSync(join(releases, "current", "apps", "web", "dist", "source-sha.txt"), "utf8").trim());
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: fixtureInstallPlatform, repositoryRoot, runningNodeVersion: "v22.23.4", environment,
      host: { servicePrefix: `cairn-sandbox-${randomUUID().slice(0, 8)}.`, servedRevision } };
    const fixture = await prepareHostFixture(context);
    await writeFile(join(repositoryRoot, "apps", "web", "dist", "source-sha.txt"), `${"5".repeat(40)}\n`);
    const outcome = await runInstall(request, fixture.context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    await body({ ...fixture, root, paths: resolveHostInstallPaths(environment, request.nodeId), releases, launcher: join(localAppData, "Cairn", "bin", "cairn.mjs") });
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function seed(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

void test("a Windows host install from a release folder leaves no persisted output naming it", windowsOnly, () => installedHost(true, async ({ root, paths, context, releases, launcher }) => {
  // The fixture keeps its fake agent tools inside the release; a real host's tools live elsewhere.
  const fixtureFolders = ["agents", "fixture-tools"].map((name) => join(context.repositoryRoot, name));
  const { scanned, leaks } = await releaseNameLeaks(root, { skip: [releases], exemptFiles: [launcher], fixtureFolders });
  assert.deepEqual(leaks, []);
  // The config is also the planeConfigDigest input, so scanning it covers that input.
  for (const written of [paths.configPath, paths.recordPath]) assert.ok(scanned.includes(written.slice(root.length)), `the scan never read ${written}`);
  const recordText = await readFile(paths.recordPath, "utf8");
  const record = JSON.parse(recordText) as { services: Record<string, { recorded: unknown }> };
  assert.ok(Object.values(record.services).some((service) => service.recorded !== null), "the record holds no task definitions to scan");
  assert.ok(recordText.includes(JSON.stringify(join(releases, "current")).slice(1, -1)), "the definitions do not run from the link");
  const target = hostServiceTarget({ platform: context.platform, servicePrefix: context.host!.servicePrefix! }, "sidecar");
  const rendered = await context.host!.manager!.render(sidecarServiceSpec({ ...context, nodeProgram: process.execPath }, paths, target));
  assert.equal(rendered.status, "rendered");
  assert.deepEqual(textNamesRelease(rendered.status === "rendered" ? rendered.definitions.map((definition) => definition.text).join("\n") : NAME), [], "admit's re-render names the release");
}));

void test("the scan reports a seeded leak and only the seeded leak", () => installedHost(false, async ({ root, paths, context, launcher }) => {
  const release = join(root, "local-app-data", "Cairn", "tools", "releases", NAME);
  const leaked = join(dirname(paths.configPath), "leak.json");
  await seed(leaked, JSON.stringify({ serverPath: join(release, "packages", "mcp", "dist", "server.mjs") }));
  const definition = join(root, "state", "cairn", "launchers", "leak.ps1");
  await seed(definition, `& node "${join(release, "packages", "sidecar", "dist", "bin.js")}"\r\n`);
  const record = JSON.parse(await readFile(paths.recordPath, "utf8")) as Record<string, unknown>;
  await writeFile(paths.recordPath, JSON.stringify({ ...record, releaseRoot: release }));
  const naming = (entry: string) => `import "${join(release, ...entry.split("/"))}";\n`;
  // Exempt on purpose: the host launcher, a Codex hook dispatcher in its profile folder, and keys that name real releases by design.
  await seed(launcher, naming("packages/cli/dist/bin.js"));
  await seed(join(root, "home", ".codex", ".cairn-profile", "dispatch-0a1b.mjs"), naming("packages/connector/dist/codex-profile-hook.js"));
  await seed(join(root, "state", "cairn", "slots.json"), JSON.stringify({ releaseSlot: release, startedRelease: release, releaseLink: { lastGood: release } }));
  // Not exempt: the same names in other folders, and a folder whose name only starts like the skipped one.
  const lookalikes = [join(root, "home", "elsewhere", "cairn.mjs"), join(root, "home", "elsewhere", "dispatch-0a1b.mjs")];
  await seed(lookalikes[0]!, naming("packages/cli/dist/bin.js"));
  await seed(lookalikes[1]!, naming("packages/connector/dist/codex-profile-hook.js"));
  const sibling = join(`${context.repositoryRoot}-copy`, "leak.json");
  await seed(sibling, JSON.stringify({ serverPath: release }));
  const { leaks } = await releaseNameLeaks(root, { skip: [context.repositoryRoot], exemptFiles: [launcher] });
  assert.deepEqual(leaks.map((leak) => leak.path).sort(), [definition, leaked, paths.recordPath, lookalikes[0]!, lookalikes[1]!, sibling].map((path) => path.slice(root.length)).sort());
  for (const leak of leaks) assert.deepEqual(leak.names, [NAME]);
}));

void test("an admit re-render is scanned the same way", () => installedHost(false, async ({ paths, context }) => {
  const manager = context.host!.manager!;
  const target = hostServiceTarget({ platform: context.platform, servicePrefix: context.host!.servicePrefix! }, "sidecar");
  const render = async (repositoryRoot: string) => {
    const rendered = await manager.render(sidecarServiceSpec({ repositoryRoot, nodeProgram: process.execPath, platform: context.platform, environment: context.environment }, paths, target));
    assert.equal(rendered.status, "rendered");
    return rendered.status === "rendered" ? rendered.definitions.map((definition) => definition.text).join("\n") : "";
  };
  assert.deepEqual(textNamesRelease(await render(context.repositoryRoot)), []);
  assert.deepEqual(textNamesRelease(await render(join(dirname(context.repositoryRoot), "releases", NAME))), [NAME], "a seeded release root is caught");
  // Windows paths ignore case, so an uppercase spelling still names the folder.
  assert.deepEqual(textNamesRelease(`C:\\releases\\${NAME.toUpperCase()}\\apps`), [NAME]);
}));

void test("a fixture folder is removed only as a whole path component, so a sibling with a longer name is still scanned", async () => {
  const root = await privateTempDirectory(join(scratchBase, "cairn-release-scan-folder-"));
  try {
    const release = join(root, "releases", NAME);
    const note = join(root, "state", "note.txt");
    await seed(note, `${join(release, "agents", "tool.mjs")}\n${join(release, "agents-backup", "tool.mjs")}\n`);
    const { leaks } = await releaseNameLeaks(root, { fixtureFolders: [join(release, "agents")] });
    assert.deepEqual(leaks, [{ path: note.slice(root.length), names: [NAME] }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
