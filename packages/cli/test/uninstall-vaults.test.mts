import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { eraseUninstallVaults, type CredentialVaultOperations } from "@cairn/sidecar/credential-vault";
import { put, sandbox, uninstall } from "./support/uninstall-fixture.mts";

/** Both app vaults' entries and their probes', beside one older vault's. As over ssh, an entry can be erased but not read while it is there. */
function fakeKeychain(stuck?: string, silent = false) {
  const entries = new Map([["cairn-github-apps", "saved"], ["cairn-github-apps-probe", "left by a crash"], ["cairn-github-workflow-push", "saved"], ["cairn-github-workflow-push-probe", "left"], ["cairn-github-access", "older vault"]]);
  const unused = () => Promise.reject(new Error("not used on macOS"));
  const operations: CredentialVaultOperations = {
    platform: "darwin",
    keychain: (request, operation) => {
      const name = /^host=(.*)\.invalid$/mu.exec(request)![1]!;
      if (operation === "erase") {
        if (name === stuck) return Promise.reject(new Error("locked"));
        if (!silent) entries.delete(name);
        return Promise.resolve("");
      }
      return entries.has(name) && !silent ? Promise.reject(new Error("User interaction is not allowed")) : Promise.resolve("");
    },
    keychainEntryExists: (host) => Promise.resolve(entries.has(host.replace(/\.invalid$/u, ""))), userData: unused, inspectFile: unused, createPrivateDirectory: unused, replaceFile: unused,
  };
  return { entries, eraseVaultEntries: (state: string) => eraseUninstallVaults(state, operations) };
}

void test("uninstall erases the GitHub app keys from the Keychain with their folder, and nothing else there", async () => sandbox(async (fixture) => {
  const folder = join(fixture.paths.cairnState, "github-apps");
  await put(join(folder, "write.sqlite"), "");
  const keychain = fakeKeychain();
  assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
  assert.deepEqual([...keychain.entries.keys()], ["cairn-github-access"]);
  await assert.rejects(lstat(folder), { code: "ENOENT" });
  const lost = fixture.output.indexOf("Deleted for good:");
  assert.ok(lost >= 0 && fixture.output[lost + 1] === "  GitHub app keys" && lost < fixture.output.indexOf("Erased the GitHub app keys from the Keychain."), fixture.output.join("\n"));
}));

void test("CAI-7539: uninstall names the saved GitHub and Linear keys it leaves, with the command that removes them", async () => sandbox(async (fixture) => {
  const state = fixture.paths.cairnState, folders = ["github-access", "linear-connections", "linear-webhooks"].map((name) => join(state, name));
  for (const folder of folders) await put(join(folder, "write.sqlite"), "");
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  for (const folder of folders) assert.ok((await lstat(folder)).isDirectory(), folder);
  const kept = fixture.output.slice(fixture.output.indexOf("Kept:"));
  const account = createHash("sha256").update(state).digest("hex");
  const entries = ["cairn-github-access", "cairn-linear-connections", "cairn-linear-webhooks"].map((name) => `security delete-internet-password -s ${name}.invalid -a ${account}; `);
  assert.deepEqual(kept.slice(0, 5), ["Kept:", `  GitHub keys: ${folders[0]}`, `  Linear keys: ${folders[1]}`, `  Linear webhook keys: ${folders[2]}`,
    `  To delete the saved keys: ${entries.join("")}rm -rf ${folders.map((folder) => `'${folder}'`).join(" ")}`], fixture.output.join("\n"));
}));

void test("CAI-7539: a key folder with nothing in it is on neither list, and its Keychain entry is still erased", async () => sandbox(async (fixture) => {
  for (const name of ["github-apps", "github-workflow-push", "github-access"]) await mkdir(join(fixture.paths.cairnState, name), { recursive: true });
  const keychain = fakeKeychain();
  assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Kept:") && !fixture.output.includes("Deleted for good:"), fixture.output.join("\n"));
  assert.deepEqual([...keychain.entries.keys()], ["cairn-github-access"]);
}));

void test("uninstall fails and keeps the app vault's folder when the Keychain entry cannot be erased", async () => sandbox(async (fixture) => {
  const folder = join(fixture.paths.cairnState, "github-apps");
  await put(join(folder, "write.sqlite"), "");
  const keychain = fakeKeychain("cairn-github-apps");
  // A locked Keychain: the erase reports no error and does nothing, and "get" prints nothing.
  const locked = fakeKeychain(undefined, true);
  for (const extra of [{ eraseVaultEntries: keychain.eraseVaultEntries }, { eraseVaultEntries: locked.eraseVaultEntries }, {}]) {
    assert.equal(await uninstall(fixture, extra), 1, fixture.output.join("\n"));
    assert.equal((await lstat(folder)).isDirectory(), true);
    for (const path of [fixture.paths.configPath, fixture.paths.recordPath]) assert.equal((await lstat(path)).isFile(), true, path);
  }
  assert.deepEqual([...keychain.entries.keys()], ["cairn-github-apps", "cairn-github-access"]);
  const working = fakeKeychain();
  assert.equal(await uninstall(fixture, { eraseVaultEntries: working.eraseVaultEntries }), 0, fixture.output.join("\n"));
  await assert.rejects(lstat(folder), { code: "ENOENT" });
  assert.deepEqual([...working.entries.keys()], ["cairn-github-access"]);
}));

void test("uninstall erases both app vaults' entries when only the workflow-push folder is there", async () => sandbox(async (fixture) => {
  const folder = join(fixture.paths.cairnState, "github-workflow-push");
  await put(join(folder, "write.sqlite"), "");
  const keychain = fakeKeychain();
  assert.equal(await uninstall(fixture, { eraseVaultEntries: keychain.eraseVaultEntries }), 0, fixture.output.join("\n"));
  assert.deepEqual([...keychain.entries.keys()], ["cairn-github-access"]);
  await assert.rejects(lstat(folder), { code: "ENOENT" });
  assert.ok(fixture.output.includes("  GitHub app keys"), fixture.output.join("\n"));
}));
