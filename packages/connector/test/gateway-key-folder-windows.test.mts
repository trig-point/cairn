import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { inspectNativeFile, securePrivateDirectory, withSharedPowerShell } from "@cairn/host-service";
import { isMarkedGeminiAgent, windowsHerdrIdentity } from "../src/gemini-agent-proof.ts";
import { writeGatewayCaFile } from "../src/gateway-ca.ts";
import { geminiChildEnvironment } from "../src/gemini-launch-env.ts";
import { readWindowsProcessStartedAtMs, readWindowsProcessTable } from "../src/windows-process-end.ts";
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

type FixtureContext = { after(callback: () => void | Promise<void>): void; diagnostic(message: string): void };

async function fixture(context: FixtureContext, ownHome = false): Promise<string> {
  const root = await makePrivateFixtureDirectory("cairn-key-folder-", profileScratchParent());
  context.diagnostic(`created private fixture: ${root}`);
  // Hooks run in order; if one throws, the rest are skipped, so the environment is restored before removing the folder.
  if (ownHome) useFixtureHome(context, root);
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
    assert.ok(!existsSync(root), `private fixture still present: ${root}`);
  });
  return root;
}

/** Gives the test its own home and state folder: narrowing a folder writes a record under the Cairn state home. */
function useFixtureHome(context: FixtureContext, root: string): void {
  // Set the keys in place: a plain copy of process.env loses Windows' case-insensitive lookup.
  const previous = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  process.env.HOME = root;
  process.env.XDG_STATE_HOME = join(root, "state-home");
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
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
  const root = await fixture(context, true);
  const folder = join(root, "model-gateway");
  await mkdir(folder);
  writeGatewayCaFile(join(folder, "fleet-claude-ca.pem"), { bundle: "-----BEGIN CERTIFICATE-----\n", gatewayNodeId: "gateway-node" });
  await saveCertificate(folder);
  // The narrowed-folder record lands in this test's state home ("narrowed-folders" is host-service's record folder name).
  assert.equal(readdirSync(join(root, "state-home", "cairn", "narrowed-folders")).length, 1);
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

void test("on Windows, the Gemini proof reads a real child process and the parent of a real shell", windowsOnly, async (context) => {
  const folder = join(await fixture(context), "gemini-start");
  const privacy = powershellPrivacy();
  assert.equal(await privacy.makePrivateDirectory(folder), true);
  // The session's own PowerShell worker is the harmless child: it is started by the first read and lives until the last.
  const clockBeforeStartMs = Date.now();
  await withSharedPowerShell(async () => {
    const readTable = async () => {
      // A fraction, as a deadline's remaining time is.
      const table = await readWindowsProcessTable(CONNECTOR_TEST_HANG_CEILING_MS - 0.5, 8_388_608, new AbortController().signal);
      assert.ok(table.kind === "ok");
      return table.rows;
    };
    const rows = await readTable();
    const clockAfterStartMs = Date.now();
    const child = rows.find((row) => row.kind === "valid" && row.parentPid === process.pid && row.startedAtMs >= clockBeforeStartMs);
    const pid = child?.pid;
    assert.ok(pid !== undefined);
    const startedAtMs = await readWindowsProcessStartedAtMs(pid, CONNECTOR_TEST_HANG_CEILING_MS - 0.5);
    assert.ok(startedAtMs !== undefined);
    const record = join(folder, "start.json");
    const argvDigest = "a".repeat(64);
    writeFileSync(record, JSON.stringify({ processId: pid, argvDigest, clockBeforeStartMs, clockAfterStartMs }));
    const marker = { link: process.execPath, script: "", argvDigest, record, childEnv: geminiChildEnvironment("http://127.0.0.1:18470") };
    const proven = await isMarkedGeminiAgent(marker, { pid, startedAtMs }, { platform: "win32", windowsPrivacy: privacy,
      readEnvironment: () => assert.fail("Windows never reads a process environment"),
      onDiagnostic: (message) => context.diagnostic(message) });
    const herdr = windowsHerdrIdentity(rows, pid);
    context.diagnostic(`child=${pid} startedAt=${startedAtMs} window=${clockBeforeStartMs}..${clockAfterStartMs} proven=${proven} parent=${herdr}`);
    assert.equal(proven, true);
    assert.ok(herdr?.startsWith(`windows:${process.pid}:`));
  });
});
