import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { inspectNativeFile, securePrivateDirectory } from "@cairn/host-service";
import { writeGatewayCaFile } from "../src/gateway-ca.ts";
import { writeClientKey } from "../src/model-gateway/key-file.ts";
import { powershellPrivacy } from "../src/model-gateway/windows-privacy.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { makePrivateFixtureDirectory, privateFixtureTest as test, profileScratchParent } from "./support/native-private-fixture.mts";

const KEY = "gateway-client-key-0123456789";
const windowsOnly = {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  skip: process.platform !== "win32" ? "Windows DACL access and inheritance are unavailable on POSIX" : false,
};
const posixOnly = { timeout: CONNECTOR_TEST_HANG_CEILING_MS, skip: process.platform === "win32" ? "POSIX modes do not apply on Windows" : false };

async function fixture(context: { after(callback: () => Promise<void>): void; diagnostic(message: string): void }): Promise<string> {
  const root = await makePrivateFixtureDirectory("cairn-key-folder-", profileScratchParent());
  context.diagnostic(`created private fixture: ${root}`);
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
    assert.ok(!existsSync(root), `private fixture still present: ${root}`);
  });
  return root;
}

/** The member install's certificate step: make the folder private, then write the certificate into it. */
async function saveCertificate(folder: string): Promise<void> {
  await securePrivateDirectory(folder);
  const written = writeGatewayCaFile(join(folder, "fleet-claude-ca.pem"), { bundle: "-----BEGIN CERTIFICATE-----\n", gatewayNodeId: "gateway-node" });
  assert.deepEqual(written, { written: true });
}

void test("on Windows, the key is stored in a folder the certificate step created first", windowsOnly, async (context) => {
  const folder = join(await fixture(context), "state", "model-gateway");
  await saveCertificate(folder);
  assert.equal(await writeClientKey(join(folder, "client-key"), KEY, { platform: "win32", windowsPrivacy: powershellPrivacy() }), true);
});

void test("on Windows, the stored key is owned by this user, even in an elevated process", windowsOnly, async (context) => {
  const folder = join(await fixture(context), "state", "model-gateway");
  await saveCertificate(folder);
  assert.equal(await writeClientKey(join(folder, "client-key"), KEY, { platform: "win32", windowsPrivacy: powershellPrivacy() }), true);
  const reading = await inspectNativeFile(join(folder, "client-key"), "file");
  assert.equal(reading.kind === "read" && reading.owner === reading.user, true, JSON.stringify(reading));
});

void test("on Windows, a folder an earlier install left inheriting its access list is made private and the key is stored", windowsOnly, async (context) => {
  const folder = join(await fixture(context), "model-gateway");
  await mkdir(folder);
  writeGatewayCaFile(join(folder, "fleet-claude-ca.pem"), { bundle: "-----BEGIN CERTIFICATE-----\n", gatewayNodeId: "gateway-node" });
  await saveCertificate(folder);
  assert.equal(await writeClientKey(join(folder, "client-key"), KEY, { platform: "win32", windowsPrivacy: powershellPrivacy() }), true);
});

void test("on Windows, the key write still refuses a folder that inherits its access list", windowsOnly, async (context) => {
  const folder = join(await fixture(context), "model-gateway");
  await mkdir(folder);
  assert.equal(await writeClientKey(join(folder, "client-key"), KEY, { platform: "win32", windowsPrivacy: powershellPrivacy() }), false);
  assert.ok(!existsSync(join(folder, "client-key")), "a refused store left a key behind");
});

void test("on Windows, a folder open to another account is refused by the certificate step, not made private", windowsOnly, async (context) => {
  const folder = join(await fixture(context), "model-gateway");
  await mkdir(folder);
  execFileSync("icacls", [folder, "/grant", "*S-1-5-32-545:(OI)(CI)R"], { stdio: "ignore", windowsHide: true });
  await assert.rejects(securePrivateDirectory(folder), /untrusted raw entry/u);
});

void test("on POSIX, the certificate step creates the key folder owner-only and the key is stored", posixOnly, async (context) => {
  const folder = join(await fixture(context), "state", "model-gateway");
  await saveCertificate(folder);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(await writeClientKey(join(folder, "client-key"), KEY), true);
});
