import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { eraseUninstallVaults, type CredentialVaultOperations } from "@cairn/sidecar/credential-vault";
import { put, sandbox, uninstall } from "./support/uninstall-fixture.mts";

/** The app vault's two entries. As over ssh, an entry can be erased but not read while it is there. */
function fakeKeychain(stuck?: string) {
  const entries = new Map([["cairn-github-apps", "saved"], ["cairn-github-apps-probe", "left by a crash"], ["cairn-github-access", "older vault"]]);
  const unused = () => Promise.reject(new Error("not used on macOS"));
  const operations: CredentialVaultOperations = {
    platform: "darwin",
    keychain: (request, operation) => {
      const name = /^host=(.*)\.invalid$/mu.exec(request)![1]!;
      if (operation === "erase") {
        if (name === stuck) return Promise.reject(new Error("locked"));
        entries.delete(name);
        return Promise.resolve("");
      }
      return entries.has(name) ? Promise.reject(new Error("User interaction is not allowed")) : Promise.resolve("");
    },
    keychainEntryExists: unused, userData: unused, inspectFile: unused, createPrivateDirectory: unused, replaceFile: unused,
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
}));

void test("uninstall fails and keeps the app vault's folder when the Keychain entry cannot be erased", async () => sandbox(async (fixture) => {
  const folder = join(fixture.paths.cairnState, "github-apps");
  await put(join(folder, "write.sqlite"), "");
  const keychain = fakeKeychain("cairn-github-apps");
  for (const extra of [{ eraseVaultEntries: keychain.eraseVaultEntries }, {}]) {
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
