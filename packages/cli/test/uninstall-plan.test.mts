import { NO_LAUNCHD_JOBS } from "./support/fake-launchd.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { dirname, join } from "node:path";
import { receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { resolveSetupLockPath, resolveHostInstallPaths, resolveSnapshotProducerPaths } from "@cairn/contract/install-config";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { treeBytes } from "./host-install-fixture.mts";
import { absentCorpusSyncServiceManager } from "./support/corpus-sync-service-manager.mts";
import { tryTakeRunLock } from "@cairn/host-service";
import { type UninstallContext } from "../src/uninstall-plan.ts";
import { ALLOWED_TO_REMAIN } from "./support/install-footprint.mts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/herdr-signing/mac-tools.ts";
import "../src/install-shared-types.ts";
import "../src/model-gateway-install.ts";
import "../src/uninstall-mcp.ts";
import "../src/uninstall-mux.ts";
import "../src/uninstall-legacy-corpus.ts";
import "../src/uninstall-gateway.ts";
import "../src/model-gateway-runtime.ts";
import "../src/uninstall-bootstrap.ts";
import "../src/snapshot-key-marker.ts";
import "../src/host-install-materials.ts";
import "../src/corpus-init.ts";
import "../src/uninstall-services.ts";
import "../src/outside-command.ts";
import "../src/setup-command-runner.ts";
import "../src/uninstall-command.ts";
import "../src/uninstall-receipt.ts";
import { domain, request, type Fixture, sandbox, scratchHome, uninstallContext, uninstall, put, windowsServices, rootedPath, remainingFiles, knownLeftovers, plantInventory, assertSurvivors, fakeSigningTools, plantRollbackRecord } from "./support/uninstall-fixture.mts";

void test("CAI-3838 win32: without an install record, uninstall removes bootstrap and setup receipt paths", async () => scratchHome(async ({ environment }) => {
  const platform = "win32";
  const receipt = receiptPath(environment, platform)!;
  const bootstrap = join(dirname(receipt), "tools", "partial-release");
  const setup = join(resolveHostInstallPaths(environment, "").cairnState, "keys", "cairn-partial-corpus");
  await put(join(bootstrap, "cairn.mjs"), "partial bootstrap");
  await put(setup, "partial setup");
  await recordReceipt(environment, platform, "bootstrap", { kind: "folder", path: bootstrap }, "created");
  await recordReceipt(environment, platform, "setup", { kind: "file", path: setup }, "created");
  const output: string[] = [];
  assert.equal(await runUninstallCommand(["--yes"], { environment, platform, manager: absentCorpusSyncServiceManager,
    discoverLaunchdLabels: NO_LAUNCHD_JOBS, discoverWindowsTasks: (namePrefix) => Promise.resolve({ outcome: "no-matching-tasks", namePrefix, message: "none" }),
    docker: ABSENT_DOCKER, print: (line) => output.push(line) }), 0, output.join("\n"));
  for (const path of [bootstrap, setup, receipt]) await assert.rejects(lstat(path), { code: "ENOENT" });
}));

void test("CAI-3838 win32: without an install record, a config, corpus key and checkout do not block cleanup", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  const config = await readFile(fixture.paths.configPath, "utf8");
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0);
  fixture.output.length = 0;
  const key = resolveHostInstallPaths(fixture.context.environment, request.nodeId).keyPath;
  await put(key, "unverified private key");
  await put(fixture.paths.configPath, config);
  await put(join(fixture.paths.authoringRoot, ".git", "config"), `[remote "origin"]\nurl = git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git\n`);
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0, fixture.output.join("\n"));
  assert.equal(await readFile(key, "utf8"), "unverified private key");
  assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${key}:`)), fixture.output.join("\n"));
}));

void test("CAI-3700: missing macOS record removes bootstrap files and names unverified keys", async () => sandbox(async (fixture) => {
  assert.equal(await uninstall(fixture), 0);
  fixture.output.length = 0;
  const tools = join(fixture.paths.home, ".local", "share", "cairn", "tools");
  const launcher = join(fixture.paths.home, ".local", "bin", "cairn");
  const entry = `${launcher}.mjs`;
  const node = join(tools, "node-v22.23.4", "bin", "node");
  await put(launcher, "Cairn launcher\n");
  await put(entry, "Cairn entry\n");
  await put(node, "bundled Node\n");
  await put(join(tools, "launcher.json"), JSON.stringify(Object.fromEntries(await Promise.all([launcher, entry].map(async (path) =>
    [path, [createHash("sha256").update(await readFile(path)).digest("hex")]])))));
  await put(join(fixture.paths.home, ".local", "share", "cairn", "bootstrap-installs.json"), JSON.stringify({ version: 1, commandLineTools: true }));
  const key = join(fixture.paths.cairnState, "keys", "cairn-leftover-corpus");
  await put(key, "unverified key\n");
  const ownedKey = `${key}.pub`;
  await put(ownedKey, "receipt-owned public key\n");
  await recordReceipt(fixture.context.environment, "darwin", "bootstrap", { kind: "file", path: ownedKey }, "created");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  for (const path of [launcher, entry, node, tools]) await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.equal(await readFile(key, "utf8"), "unverified key\n");
  assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${key}:`) && line.includes("Remove it with:")), fixture.output.join("\n"));
  assert.ok(fixture.output.some((line) => line.startsWith("Kept the Command Line Tools") && line.endsWith("sudo rm -rf /Library/Developer/CommandLineTools")), fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Nothing to remove."));
  assert.ok(!fixture.output.some((line) => line.startsWith("Removed service")));
  await assert.rejects(lstat(ownedKey), { code: "ENOENT" });
  await assert.rejects(lstat(receiptPath(fixture.context.environment, "darwin")!), { code: "ENOENT" });
}));

// The shapes share one record-less machine. Each plants what it asserts on; what earlier shapes keep stays but is never asserted.
void test("CAI-3700: recordless cleanup preserves configured paths, shared receipt children and corpus keys", async (context) => sandbox(async (fixture) => {
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { fleet: { dispatchRosterPath?: string } };
  assert.equal(await uninstall(fixture), 0);
  for (const shape of ["external roster", "shared receipt child", "config and key"] as const) await context.test(shape, async () => {
    fixture.output.length = 0;
    const external = join(fixture.root, "work", "roster.json");
    const shared = join(fixture.paths.corpusHome, "snapshots", "shared.txt");
    const key = resolveHostInstallPaths(fixture.context.environment, request.nodeId).keyPath;
    if (shape === "external roster") {
      config.fleet.dispatchRosterPath = external;
      await put(external, "personal roster");
      await put(fixture.paths.configPath, JSON.stringify(config));
    } else if (shape === "shared receipt child") {
      await put(shared, "shared material");
      await recordReceipt(fixture.context.environment, "darwin", "bootstrap", { kind: "folder", path: dirname(shared) }, "created");
      await recordReceipt(fixture.context.environment, "darwin", "bootstrap", { kind: "file", path: shared }, "shared");
    } else {
      for (const [path, text] of [[key, "unverified private key"], [`${key}.pub`, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest corpus"]] as const) await put(path, text);
      await put(fixture.paths.configPath, JSON.stringify(config));
      await put(join(fixture.paths.authoringRoot, ".git", "config"), `[remote "origin"]\nurl = git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git\n`);
    }
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    if (shape === "external roster") assert.equal(await readFile(external, "utf8"), "personal roster");
    else if (shape === "shared receipt child") assert.equal(await readFile(shared, "utf8"), "shared material");
    else {
      assert.equal(await readFile(key, "utf8"), "unverified private key");
      assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${key}:`) && line.includes("Remove it with:")), fixture.output.join("\n"));
      assert.ok(!fixture.output.some((line) => /GitHub.*(?:delete|deletion)/u.test(line) && /(?:-corpus|AAAAC3)/u.test(line)), fixture.output.join("\n"));
    }
  });
}));

void test("uninstall preview keeps the authoring checkout and deletion boundaries", async () => sandbox(async (fixture) => {
  const before = await treeBytes(fixture.root);
  const loaded = [...fixture.launchctl.loaded];
  assert.equal(await runUninstallCommand([], { discoverLaunchdLabels: NO_LAUNCHD_JOBS, docker: ABSENT_DOCKER, environment: fixture.context.environment, platform: "darwin",
    manager: fixture.launchctl.manager, agentsDirectory: fixture.agents, print: (line) => fixture.output.push(line) }), 1);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual([...fixture.launchctl.loaded], loaded);
  const publicKey = (await readFile(`${fixture.paths.keyPath}.pub`, "utf8")).trim();
  const actual = fixture.output.join("\n").replaceAll(fixture.root, "<SCRATCH>").replaceAll(fixture.root.replaceAll("\\", "/"), "<SCRATCH>")
    .replace(/<SCRATCH>[^\s'"]*/gu, (path) => path.replaceAll("\\", "/")).replace(/<SCRATCH>\/home(?=[/'])/gu, "<HOME>").replaceAll(publicKey, "<PUBLIC_KEY>")
    .replaceAll(`https://${BACKUP_GITHUB_SSH_HOST}`, "<GITHUB>").replaceAll(domain, "<DOMAIN>");
  const snapshot = readFileSync(new URL("fixtures/uninstall/darwin-preview-fe39ac9e.txt", import.meta.url), "utf8").trimEnd();
  const kept = snapshot.indexOf("\nKept all other Git checkouts");
  assert.ok(kept > 0);
  // On Windows, the simulated plist carries a drive-letter config home, which never names this install's Herdr folder.
  const expected = process.platform === "win32"
    ? `${snapshot.slice(0, kept)}\nLeft Herdr sockets of cairn.herdr: its definition does not name this install's Herdr session.${snapshot.slice(kept)}` : snapshot;
  assert.equal(actual, expected);
}));

// Test contract corrected because: a login inside a Cairn folder now stops uninstall, since a rerun after config and the record are gone could not tell it from Cairn's state.
void test("CAI-3156: a login inside a Cairn folder stops every run before any change, however it is named", async () => {
  const cases: Array<[string, (fixture: Fixture) => Promise<[string, Partial<UninstallContext>]>]> = [
    ["CODEX_HOME in connector", (fixture) => {
      const login = join(fixture.paths.cairnState, "connector", "codex-home");
      return Promise.resolve([login, { environment: { ...fixture.context.environment, CODEX_HOME: login } }]);
    }],
    ["only config's transcript home", async (fixture) => {
      const login = join(fixture.paths.cairnState, "connector", "codex-home");
      const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { transcript?: object } };
      config.connector.transcript = { ...config.connector.transcript, codexHome: login };
      await writeFile(fixture.paths.configPath, JSON.stringify(config));
      return [login, {}];
    }],
  ];
  for (const [name, setup] of cases) await sandbox(async (fixture) => {
    const [login, extra] = await setup(fixture);
    await put(join(login, "auth.json"), "codex login bytes\n");
    const setupLock = await tryTakeRunLock(resolveSetupLockPath(fixture.context.environment));
    assert.equal(setupLock.kind, "held");
    setupLock.lock.release();
    const before = await treeBytes(fixture.root);
    // The second run is the rerun the uninstall-then-reinstall evidence makes.
    for (const run of [1, 2]) {
      fixture.output.length = 0;
      assert.equal(await uninstall(fixture, extra), 1, `${name}, run ${run}\n${fixture.output.join("\n")}`);
      assert.match(fixture.output.join("\n"), /agent login inside a Cairn folder/u);
    }
    assert.deepEqual(await treeBytes(fixture.root), before, name);
  });
});

void test("CAI-3156: a record-less machine left by an earlier uninstall is cleaned by name once its services are proven absent", { skip: process.platform === "win32" ? "Simulates macOS paths, which a Windows host cannot provide" : false }, async () => sandbox(async (fixture) => {
  const local = join(fixture.root, "local");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  const survivors = await plantInventory(fixture, "darwin", local);
  // With no record, a machine credential or key still means an unverified install, so this leftover set has neither.
  for (const entry of ["S/credentials/old-node.json", "S/keys/cairn-old-node-corpus"]) await rm(rootedPath(fixture, local, entry));
  // Test contract corrected because: cairn sign-herdr writes the rollback record with the .pre-sign copy, and CAI-3185 removes only a copy its record proves.
  await plantRollbackRecord(fixture, rootedPath(fixture, local, "H/.local/bin/herdr.pre-sign"));
  const signingTools = fakeSigningTools().run;
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), signingTools }), 1);
  assert.ok(fixture.output.includes(`Would remove ${join(fixture.paths.cairnState, "setup-cloudflare")}.`), fixture.output.join("\n"));
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { signingTools }), 0, fixture.output.join("\n"));
  await assertSurvivors(survivors);
  // Test contract corrected because: CAI-3198 keeps the snapshot key, its public half and marker while the snapshot clone stays,
  // and keeps a corpus record it cannot read while the authoring checkout stays, so both are kept for that reason on every run.
  const producerKey = resolveSnapshotProducerPaths(fixture.paths, process.platform).key;
  const adoptLine = `Kept ${producerKey}: a reinstall needs it to adopt ${join(fixture.paths.corpusHome, "repo")}.`;
  assert.ok(fixture.output.some((line) => line.startsWith(adoptLine) && line.includes("Remove it with: rm -rf")), fixture.output.join("\n"));
  assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${fixture.paths.corpusBootstrapPath}: a reinstall needs it to adopt`)), fixture.output.join("\n"));
  const leftovers = knownLeftovers("darwin");
  assert.deepEqual((await remainingFiles(fixture, local)).filter((entry) => !leftovers.has(entry)),
    [...ALLOWED_TO_REMAIN, "H/.config/aidb-corpus/id_ed25519", "H/.config/aidb-corpus/id_ed25519.pub", "H/.config/aidb-corpus/id_ed25519.cairn.json",
      "S/corpus-bootstrap.json", "S/corpus-write-lock.db", "S/corpus-write-lock.db-wal", "S/corpus-write-lock.db-shm", "S/install-lock.db", "S/setup-lock.db"].sort());
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove.") && fixture.output.some((line) => line.startsWith(adoptLine)), fixture.output.join("\n"));
}));

for (const state of ["missing"]) void test(`T6: ${state} record refuses removal with files and services unchanged`, async () => sandbox(async (fixture) => {
  await rm(fixture.paths.recordPath);
  const setupLock = await tryTakeRunLock(resolveSetupLockPath(fixture.context.environment));
  assert.equal(setupLock.kind, "held");
  setupLock.lock.release();
  const before = await treeBytes(fixture.root);
  const loaded = [...fixture.launchctl.loaded];
  assert.equal(await uninstall(fixture), 1);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual([...fixture.launchctl.loaded], loaded);
  for (const path of [fixture.paths.configPath, fixture.paths.publisherConfigPath, fixture.paths.tunnelConfigPath, fixture.paths.credentialPath, fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`, fixture.paths.recordPath, join(fixture.paths.corpusHome, "snapshots"), join(fixture.paths.corpusHome, "leases"), ...loaded.map((label) => join(fixture.agents, `${label}.plist`))]) {
    assert.ok(fixture.output.includes(`Left ${path}: install record ${state}; ownership is unverified.`), path);
  }
}));

void test("A1 safety: a symlinked ancestor refuses before any files or services change", async () => sandbox(async (fixture) => {
  const alias = join(fixture.root, "state-alias");
  await linkDirectory(fixture.context.environment.XDG_STATE_HOME!, alias);
  const before = await treeBytes(fixture.root);
  const loaded = [...fixture.launchctl.loaded];
  const result = await runUninstallCommand(["--yes"], { discoverLaunchdLabels: NO_LAUNCHD_JOBS, docker: ABSENT_DOCKER, environment: { ...fixture.context.environment, XDG_STATE_HOME: alias }, platform: "darwin", manager: fixture.launchctl.manager, agentsDirectory: fixture.agents, print: (line) => fixture.output.push(line) });
  assert.equal(result, 1);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual([...fixture.launchctl.loaded], loaded);
  assert.match(fixture.output.join("\n"), /symlinked uninstall path/u);
}));

// Each refusal leaves the machine unchanged, so both overlaps run on one install.
void test("A1/A10 safety: snapshot overlap with the authoring root or a removal path refuses before any change", async () => sandbox(async (fixture) => {
  for (const [kind, refusal] of [["authoring", /overlaps authoring root/u], ["removal", /snapshot root overlaps planned removal path/u]] as const) {
    fixture.output.length = 0;
    const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { paths: { corpusRoot: string } };
    config.paths.corpusRoot = kind === "authoring" ? fixture.paths.authoringRoot : join(fixture.paths.corpusHome, "snapshots");
    await writeFile(fixture.paths.configPath, JSON.stringify(config));
    const setupLock = await tryTakeRunLock(resolveSetupLockPath(fixture.context.environment));
    assert.equal(setupLock.kind, "held");
    setupLock.lock.release();
    const before = await treeBytes(fixture.root);
    const loaded = [...fixture.launchctl.loaded];
    assert.equal(await uninstall(fixture), 1, kind);
    assert.deepEqual(await treeBytes(fixture.root), before, kind);
    assert.deepEqual([...fixture.launchctl.loaded], loaded, kind);
    assert.match(fixture.output.join("\n"), refusal, kind);
  }
}));

await finishTests();
