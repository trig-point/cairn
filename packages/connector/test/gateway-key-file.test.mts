import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { makePrivateFixtureDirectory, privateFixtureTest as test } from "./support/native-private-fixture.mts";
import { powershellPrivacy } from "../src/model-gateway/windows-privacy.ts";
import { keyFingerprint, machineGatewayKeys } from "../src/model-gateway/key-actions.ts";
import { writeClientKey } from "../src/model-gateway/key-file.ts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const writeOptions = { windowsPrivacy: powershellPrivacy() };
const KEY = "fixture-key:file:test:0001";

async function scratch(): Promise<string> {
  return await makePrivateFixtureDirectory("cairn-gateway-key-");
}

void test("a stored key is owner-only, replaces the old file whole, and reads back as that key", options, async (context) => {
  const root = await scratch();
  try {
    const path = join(root, "gateway-client-key");
    writeFileSync(path, "old-key-value-00000000\n", { mode: 0o600 });
    assert.equal(await writeClientKey(path, KEY, writeOptions), true);
    assert.equal(readFileSync(path, "utf8"), `${KEY}\n`);
    await context.test("owner-only POSIX mode", { skip: process.platform === "win32" ? "Windows enforces owner-only access with ACLs" : false }, () => {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    });
    assert.deepEqual(readdirSync(root), ["gateway-client-key"], "no temp file is left behind");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a link at the key path is replaced by a regular file, never written through", { ...options, skip: fileSymlinkSkip }, async () => {
  const root = await scratch();
  try {
    const target = join(root, "elsewhere");
    writeFileSync(target, "untouched");
    const path = join(root, "gateway-client-key");
    symlinkSync(target, path);
    assert.equal(await writeClientKey(path, KEY, writeOptions), true);
    assert.equal(readFileSync(target, "utf8"), "untouched");
    assert.equal(readFileSync(path, "utf8"), `${KEY}\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a directory the connector cannot write to is a failed store", { ...options, skip: process.platform === "win32" ? "POSIX write permissions do not apply to Windows ACLs" : false }, async () => {
  const root = await scratch();
  try {
    chmodSync(root, 0o500);
    assert.equal(await writeClientKey(join(root, "gateway-client-key"), KEY, writeOptions), false);
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

void test("on Windows a directory that grants another account read is refused before any key byte is written", options, async () => {
  const root = await scratch();
  try {
    const directory = join(root, "keys");
    const path = join(directory, "gateway-client-key");
    const calls: string[] = [];
    const sharedDirectory = {
      makePrivateDirectory: async (target: string) => {
        calls.push(`protect ${target}`);
        return await Promise.resolve(false);
      },
      fileIsPrivate: async () => {
        calls.push("file check");
        return await Promise.resolve(true);
      },
      writePrivateFile: async () => {
        calls.push("write");
        return await Promise.resolve(true);
      },
    };
    assert.equal(await writeClientKey(path, KEY, { platform: "win32", windowsPrivacy: sharedDirectory }), false);
    assert.deepEqual(calls, [`protect ${directory}`], "the directory is judged first and nothing is written after it fails");
    assert.deepEqual(readdirSync(root), [], "no key file, temp file or directory was created");
    assert.equal(await writeClientKey(path, KEY, { platform: "win32" }), false, "no ACL check at all fails closed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("on Windows a key file that reads back as shared is removed with its temp file", options, async () => {
  const root = await scratch();
  try {
    const path = join(root, "gateway-client-key");
    const sharedFile = { makePrivateDirectory: async () => await Promise.resolve(true), fileIsPrivate: async () => await Promise.resolve(false), writePrivateFile: async (target: string, text: string) => { writeFileSync(target, text, { flag: "wx" }); return await Promise.resolve(true); } };
    assert.equal(await writeClientKey(path, KEY, { platform: "win32", windowsPrivacy: sharedFile }), false);
    assert.deepEqual(readdirSync(root), [], "neither the key file nor a temp file is left");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("on Windows the key bytes reach the file only through the private file writer", options, async (context) => {
  const root = await scratch();
  try {
    const path = join(root, "gateway-client-key");
    const writes: string[] = [];
    const recording = {
      makePrivateDirectory: async () => await Promise.resolve(true),
      fileIsPrivate: async () => await Promise.resolve(true),
      writePrivateFile: async (target: string, text: string) => {
        writes.push(text);
        writeFileSync(target, text, { flag: "wx" });
        return await Promise.resolve(true);
      },
    };
    assert.equal(await writeClientKey(path, KEY, { platform: "win32", windowsPrivacy: recording }), true);
    assert.deepEqual(writes, [`${KEY}\n`]);
    const replacement = "fixture-key:file:test:0003";
    await context.test("a private write that times out keeps the installed key and leaves no temp file", async () => {
      // The real writer answers false on abort, with part of the file possibly staged.
      const timingOut = { ...recording, writePrivateFile: async (target: string, text: string) => { writeFileSync(target, text.slice(0, 8), { flag: "wx" }); return await Promise.resolve(false); } };
      assert.equal(await writeClientKey(path, replacement, { platform: "win32", windowsPrivacy: timingOut }), false);
      assert.equal(readFileSync(path, "utf8"), `${KEY}\n`);
      assert.deepEqual(readdirSync(root), ["gateway-client-key"]);
    });
    await context.test("a temp file that cannot be removed is a failed store, not a rejection", async () => {
      writeFileSync(path, `${KEY}\n`);
      let temporary = "";
      // A directory at the temp path stands in for a file that cannot be deleted.
      const stuck = { ...recording, writePrivateFile: async (target: string) => { temporary = target; mkdirSync(target); return await Promise.resolve(false); } };
      assert.equal(await writeClientKey(path, replacement, { platform: "win32", windowsPrivacy: stuck }), false);
      assert.equal(readFileSync(path, "utf8"), `${KEY}\n`);
      assert.ok(statSync(temporary).isDirectory());
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("the report gives the key file's fingerprint, read at call time, and never the key", options, async (context) => {
  const root = await scratch();
  try {
    const path = join(root, "gateway-client-key");
    const keys = machineGatewayKeys({ nodeId: "alpha", clientKeyPath: path, write: writeOptions });
    assert.deepEqual(keys.keyReport(), { state: "missing" });
    assert.equal(await keys.store(KEY), keyFingerprint(KEY), "the store answers with the fingerprint it read back");
    assert.deepEqual(keys.keyReport(), { state: "present", fingerprint: keyFingerprint(KEY) });
    assert.ok(!JSON.stringify(keys.keyReport()).includes(KEY));
    writeFileSync(path, "fixture-key:file:test:0009\n", { mode: 0o600 });
    assert.deepEqual(keys.keyReport(), { state: "present", fingerprint: keyFingerprint("fixture-key:file:test:0009") }, "a changed file is reported as it is now");
    await context.test("shared POSIX mode is unsafe", { skip: process.platform === "win32" ? "POSIX file mode checks do not apply on Windows" : false }, () => {
      chmodSync(path, 0o644);
      assert.deepEqual(keys.keyReport(), { state: "unsafe" });
    });
    rmSync(path);
    assert.deepEqual(keys.keyReport(), { state: "missing" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("any key may be stored over any other: the store keeps no memory of what came before", options, async () => {
  const root = await scratch();
  try {
    const path = join(root, "gateway-client-key");
    const first = machineGatewayKeys({ nodeId: "alpha", clientKeyPath: path, write: writeOptions });
    assert.equal(await first.store("fixture-key:file:test:0002"), keyFingerprint("fixture-key:file:test:0002"));
    const restarted = machineGatewayKeys({ nodeId: "alpha", clientKeyPath: path, write: writeOptions });
    assert.equal(await restarted.store("fixture-key:file:test:0001"), keyFingerprint("fixture-key:file:test:0001"));
    assert.equal(readFileSync(path, "utf8"), "fixture-key:file:test:0001\n");
    assert.deepEqual(readdirSync(root), ["gateway-client-key"], "no metadata file beside the key");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a store that cannot be written answers with no fingerprint and leaves the folder as it was", options, async () => {
  const root = await scratch();
  try {
    const path = join(root, "gateway-client-key");
    const shared = { makePrivateDirectory: async () => await Promise.resolve(false), fileIsPrivate: async () => await Promise.resolve(true), writePrivateFile: async () => await Promise.resolve(false) };
    const keys = machineGatewayKeys({ nodeId: "alpha", clientKeyPath: path, write: { platform: "win32", windowsPrivacy: shared } });
    assert.equal(await keys.store(KEY), undefined);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
