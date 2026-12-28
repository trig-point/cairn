import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { eraseUninstallVaults, type CredentialVaultOperations } from "@cairn/sidecar/credential-vault";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { put, sandbox, uninstall, uninstallContext, windowsServices, type Fixture } from "./support/uninstall-fixture.mts";

const SAVED = "made-up-saved-key";
const FILES = ["github-access/tokens.dpapi", "linear-connections/connections.dpapi", "linear-webhooks/webhooks.dpapi",
  "github-apps/apps.dpapi", "github-apps/probe.dpapi", "github-workflow-push/apps.dpapi", "github-workflow-push/probe.dpapi"];
const FOLDERS = ["github-access", "linear-connections", "linear-webhooks", "github-apps", "github-workflow-push"];
/** The Keychain's server name of a vault. */
const hostOf = (name: string) => `${name}.invalid`;
const HOSTS = ["cairn-github-access", "cairn-linear-connections", "cairn-linear-webhooks", "cairn-github-apps",
  "cairn-github-apps-probe", "cairn-github-workflow-push", "cairn-github-workflow-push-probe"].map(hostOf);
const NEIGHBOURS = [`${hostOf("cairn-github-access")} another-state-folder`, `${hostOf("git")} person`];

const LOST = ["  Saved GitHub and Linear keys", "  GitHub app keys"];

const ERASED = "Erased Cairn's saved keys from the Keychain.";

/** The lines under "Deleted for good:", which end the preview. */
const listed = (output: readonly string[]) => output.includes("Deleted for good:") ? output.slice(output.indexOf("Deleted for good:") + 1).filter((line) => line.startsWith("  ")) : [];
const accountOf = (fixture: Fixture) => createHash("sha256").update(fixture.paths.cairnState).digest("hex");
const foldersIn = (fixture: Fixture) => FOLDERS.map((folder) => join(fixture.paths.cairnState, folder));
async function plantFolders(fixture: Fixture) { for (const folder of foldersIn(fixture)) await put(join(folder, "write.sqlite"), ""); }
async function assertGone(paths: readonly string[]) { for (const path of paths) await assert.rejects(lstat(path), { code: "ENOENT" }, path); }

/** Every saved key of this state folder beside two entries that are not its own. As over ssh, an entry can be erased but not read. */
function fakeKeychain(fixture: Fixture, hosts: readonly string[] = HOSTS) {
  const entries = new Set([...hosts.map((host) => `${host} ${accountOf(fixture)}`), ...NEIGHBOURS]);
  const asked = new Set<string>();
  const stuck = { rejects: new Set<string>(), silent: false, blindAfter: new Map<string, number>() };
  const unused = () => Promise.reject(new Error("not used on macOS"));
  const operations: CredentialVaultOperations = {
    platform: "darwin",
    keychain: (request, operation) => {
      const [, host, account] = /^protocol=https\nhost=(.*)\nusername=(.*)\n$/u.exec(request)!;
      asked.add(`${host} ${account}`);
      if (operation !== "erase") return Promise.reject(new Error("User interaction is not allowed"));
      if (stuck.rejects.has(host!)) return Promise.reject(new Error(`locked: ${SAVED}`));
      if (!stuck.silent) entries.delete(`${host} ${account}`);
      return Promise.resolve("");
    },
    keychainEntryExists: (host, account) => {
      asked.add(`${host} ${account}`);
      const answers = stuck.blindAfter.get(host);
      if (answers === 0) return Promise.reject(new Error(`no answer: ${SAVED}`));
      if (answers !== undefined) stuck.blindAfter.set(host, answers - 1);
      return Promise.resolve(entries.has(`${host} ${account}`));
    },
    userData: unused, inspectFile: unused, createPrivateDirectory: unused, replaceFile: unused,
  };
  return { entries, asked, stuck, eraseVaultEntries: (state: string) => eraseUninstallVaults(state, operations) };
}

void test("uninstall erases every saved key from the Keychain with its folder, and asks about no other entry", async () => sandbox(async (fixture) => {
  await plantFolders(fixture);
  const keychain = fakeKeychain(fixture);
  assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
  assert.deepEqual([...keychain.entries], NEIGHBOURS);
  assert.deepEqual([...keychain.asked].sort(), HOSTS.map((host) => `${host} ${accountOf(fixture)}`).sort());
  await assertGone(foldersIn(fixture));
  assert.ok(fixture.output.indexOf("Deleted for good:") < fixture.output.indexOf(ERASED), fixture.output.join("\n"));
}));

void test("the preview names the saved keys as deleted for good before its one question, and a no changes nothing", async () => sandbox(async (fixture) => {
  await plantFolders(fixture);
  const keychain = fakeKeychain(fixture);
  const asked: string[][] = [];
  const ask = () => { asked.push([...fixture.output]); return Promise.resolve(false); };
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), ask, eraseVaultEntries: keychain.eraseVaultEntries }), 1);
  assert.equal(asked.length, 1);
  assert.deepEqual(listed(asked[0]!), LOST);
  assert.equal(asked[0]!.some((text) => text === "Kept:" || text.startsWith("Could not check for saved keys")), false, asked[0]!.join("\n"));
  assert.equal(keychain.asked.size, 0);
  for (const folder of foldersIn(fixture)) assert.equal((await lstat(folder)).isDirectory(), true, folder);
}));

void test("CAI-7539: a key folder with nothing in it is on neither list, and its Keychain entry is still erased", async () => sandbox(async (fixture) => {
  for (const folder of foldersIn(fixture)) await mkdir(folder, { recursive: true });
  const keychain = fakeKeychain(fixture);
  assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Kept:") && !fixture.output.includes("Deleted for good:"), fixture.output.join("\n"));
  assert.deepEqual([...keychain.entries], NEIGHBOURS);
}));

void test("uninstall names each key that stays in the Keychain, erases the others, and a second run finishes", async () => sandbox(async (fixture) => {
  await plantFolders(fixture);
  const keychain = fakeKeychain(fixture);
  const line = (label: string, host: string) => `Kept a saved ${label} key in the Keychain. Remove it with: security delete-internet-password -s ${host} -a ${accountOf(fixture)}`;
  keychain.stuck.rejects = new Set([hostOf("cairn-github-access"), hostOf("cairn-linear-webhooks")]);
  assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 1);
  assert.deepEqual(fixture.output.filter((text) => text.startsWith("Kept a saved")),
    [line("GitHub", hostOf("cairn-github-access")), line("Linear webhook", hostOf("cairn-linear-webhooks"))]);
  assert.ok(fixture.output.includes("Cairn uninstall incomplete: saved keys are still in the Keychain; unlock the login Keychain and run uninstall again."), fixture.output.join("\n"));
  assert.equal(fixture.output.join("\n").includes(SAVED), false);
  assert.deepEqual([...keychain.entries], [hostOf("cairn-github-access"), hostOf("cairn-linear-webhooks")].map((host) => `${host} ${accountOf(fixture)}`).concat(NEIGHBOURS));

  // A locked Keychain can also report no error and erase nothing.
  keychain.stuck.rejects.clear();
  keychain.stuck.silent = true;
  for (const extra of [{ eraseVaultEntries: keychain.eraseVaultEntries }, {}]) {
    assert.equal(await uninstall(fixture, extra), 1, fixture.output.join("\n"));
    for (const folder of foldersIn(fixture)) assert.equal((await lstat(folder)).isDirectory(), true, folder);
    for (const path of [fixture.paths.configPath, fixture.paths.recordPath]) assert.equal((await lstat(path)).isFile(), true, path);
  }

  keychain.stuck.silent = false;
  assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
  assert.deepEqual([...keychain.entries], NEIGHBOURS);
  await assertGone(foldersIn(fixture));
}));

void test("a Keychain lookup that fails is named as not checked, and a second run finishes", async () => {
  // The first look fails, or only the one after the erase.
  for (const answers of [0, 1]) await sandbox(async (fixture) => {
    await plantFolders(fixture);
    const keychain = fakeKeychain(fixture), host = hostOf("cairn-linear-connections");
    keychain.stuck.blindAfter.set(host, answers);
    assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 1);
    const said = fixture.output.join("\n");
    assert.ok(fixture.output.includes(`Could not check for a saved Linear key in the Keychain. If there is one, remove it with: security delete-internet-password -s ${host} -a ${accountOf(fixture)}`), said);
    assert.ok(fixture.output.includes("Cairn uninstall incomplete: the Keychain could not be checked; unlock the login Keychain and run uninstall again."), said);
    assert.ok(![ERASED, "Kept a saved", SAVED].some((text) => said.includes(text)), said);
    keychain.stuck.blindAfter.clear();
    assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
    assert.deepEqual([...keychain.entries], NEIGHBOURS);
  });
});

void test("without an install record, the preview names each key folder as not checked", async () => sandbox(async (fixture) => {
  await plantFolders(fixture);
  await rm(fixture.paths.recordPath);
  const keychain = fakeKeychain(fixture);
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), eraseVaultEntries: keychain.eraseVaultEntries }), 1);
  assert.deepEqual(fixture.output.filter((text) => text.startsWith("Could not check for saved keys")).sort(), foldersIn(fixture).map((folder) => `Could not check for saved keys at ${folder}.`).sort());
  assert.deepEqual([listed(fixture.output), keychain.asked.size], [[], 0]);
  for (const folder of foldersIn(fixture)) assert.equal((await lstat(folder)).isDirectory(), true, folder);
}));

void test("one vault folder is enough to erase its key, and without any folder the Keychain is not asked", async () => {
  for (const [index, folder] of FOLDERS.entries()) await sandbox(async (fixture) => {
    await put(join(fixture.paths.cairnState, folder, "write.sqlite"), "");
    const keychain = fakeKeychain(fixture, [[hostOf("cairn-github-access"), hostOf("cairn-linear-connections"), hostOf("cairn-linear-webhooks"), hostOf("cairn-github-apps"), hostOf("cairn-github-workflow-push")][index]!]);
    assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
    assert.deepEqual([...keychain.entries], NEIGHBOURS, folder);
    assert.deepEqual(listed(fixture.output), [folder.startsWith("github-apps") || folder === "github-workflow-push" ? LOST[1] : LOST[0]], folder);
  });
  await sandbox(async (fixture) => {
    const keychain = fakeKeychain(fixture);
    assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
    assert.equal(keychain.asked.size, 0);
  });
  await sandbox(async (fixture) => {
    await plantFolders(fixture);
    assert.equal(await uninstall(fixture, { eraseVaultEntries: fakeKeychain(fixture, []).eraseVaultEntries }), 0, fixture.output.join("\n"));
    assert.equal(fixture.output.includes(ERASED), false, fixture.output.join("\n"));
  });
});

void test("uninstall removes every saved key's file on Windows", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  const files = FILES.map((file) => join(fixture.paths.cairnState, file));
  for (const file of files) await put(file, SAVED);
  const asked: string[] = [];
  assert.equal(await uninstall(fixture, { ...windows.context, eraseVaultEntries: (state) => { asked.push(state); return Promise.resolve({ erased: 0, kept: [] }); } }), 0, fixture.output.join("\n"));
  await assertGone([...files, ...foldersIn(fixture)]);
  assert.deepEqual(asked, []);
  assert.deepEqual(listed(fixture.output), LOST);
  assert.equal(fixture.output.join("\n").includes(SAVED), false);
}));
