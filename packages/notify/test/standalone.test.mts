import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { checkStandalonePlacement, readStandaloneNotificationConfig, startStandaloneNotificationWorker } from "../src/standalone.ts";
import { startNotificationWorker } from "../src/worker.ts";
import { NOTIFICATION_TEST_HANG_CEILING, config, sandbox, standaloneInput } from "./support.mts";

async function writeStandalone(root: string, contents: string): Promise<string> {
  const path = join(root, "standalone.json");
  await writeFile(path, contents, { mode: 0o600 });
  return path;
}

void test("standalone file failures name missing, unreadable, empty, malformed, plane-field and invalid files", async () => sandbox(async (root) => {
  const input = standaloneInput(root);
  assert.throws(() => readStandaloneNotificationConfig(undefined), /^Error: standalone-config-path-invalid$/u);
  assert.throws(() => readStandaloneNotificationConfig("relative/standalone.json"), /^Error: standalone-config-path-invalid$/u);
  assert.throws(() => readStandaloneNotificationConfig(join(root, "absent.json")), /^Error: standalone-config-missing$/u);
  await mkdir(join(root, "directory.json"));
  assert.throws(() => readStandaloneNotificationConfig(join(root, "directory.json")), /^Error: standalone-config-unreadable$/u);
  for (const blank of ["", " \n\t"]) {
    const path = await writeStandalone(root, blank);
    assert.throws(() => readStandaloneNotificationConfig(path), /^Error: standalone-config-empty$/u);
  }
  const malformed = await writeStandalone(root, "{\"bindHost\":");
  assert.throws(() => readStandaloneNotificationConfig(malformed), /^Error: standalone-config-malformed$/u);
  const planeBlock = await writeStandalone(root, JSON.stringify({ ...input, hostNodeId: "notification-host" }));
  assert.throws(() => readStandaloneNotificationConfig(planeBlock), /^Error: standalone-config-has-host-node-id$/u);
  const short = await writeStandalone(root, JSON.stringify({ ...input, sources: { email: "short" } }));
  assert.throws(() => readStandaloneNotificationConfig(short), /^Error: standalone-config-invalid$/u);
  const settings = readStandaloneNotificationConfig(await writeStandalone(root, JSON.stringify(input)));
  assert.equal(settings.bindHost, input.bindHost);
  assert.ok(!JSON.stringify(settings).includes((input.ntfy as { token: string }).token));
}));

async function standaloneStartup(root: string, flags: readonly string[]): Promise<Readonly<{ exit: number | null; stderr: string; record: unknown }>> {
  const configHome = join(root, "config");
  await mkdir(join(configHome, "cairn"), { recursive: true });
  const plane = buildHostInstallConfig({ nodeId: "notification-host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test",
    tunnelName: "test", reviewResearchHostNodeId: "notification-host", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "unused" });
  plane.notifications = { ...standaloneInput(root), hostNodeId: "notification-host" };
  await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify(plane), { mode: 0o600 });
  // A worker that wrongly falls back to the plane block keeps listening; the hang ceiling ends it so the test fails rather than hangs.
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), ...flags], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: join(root, "state") }, stdio: ["ignore", "ignore", "pipe"],
    signal: AbortSignal.timeout(NOTIFICATION_TEST_HANG_CEILING),
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const exit = await new Promise<number | null>((resolve) => { child.once("error", () => undefined); child.once("close", resolve); });
  // Node 22 also prints its SQLite experimental warning on stderr; the startup record is the one JSON line.
  const records = stderr.split("\n").filter((line) => line.startsWith("{"));
  assert.equal(records.length, 1, stderr);
  return { exit, stderr, record: JSON.parse(records[0]!) as unknown };
}

// Each cold worker start needs its own hang ceiling under load.
void test("a standalone start with a missing file fails even when a valid plane block exists", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async () => sandbox(async (root) => {
  const missing = await standaloneStartup(root, ["--standalone-config", join(root, "absent.json"), "--state-root", root]);
  assert.equal(missing.exit, 1);
  assert.deepEqual(missing.record, { decision: "standalone-config-missing", attempt: 0, status: "failed" });
}));

void test("standalone placement refuses a foreign bind address and a state directory outside the root, symlinks included", async () => sandbox(async (root) => {
  const stateRoot = join(root, "service-state");
  const outside = join(root, "elsewhere");
  await mkdir(stateRoot, { recursive: true });
  await mkdir(outside, { recursive: true });
  const lan = standaloneInput(root).bindHost as string;
  const settings = { ...config(join(stateRoot, "notifications")), bindHost: lan };
  checkStandalonePlacement(settings, stateRoot, ["127.0.0.1", lan]);
  checkStandalonePlacement({ ...settings, stateDirectory: join(stateRoot, "not", "yet", "created") }, stateRoot, [lan]);
  assert.throws(() => checkStandalonePlacement(settings, stateRoot, ["127.0.0.1"]), /^Error: notification-bind-address-unavailable$/u);
  assert.throws(() => checkStandalonePlacement(settings, undefined, [lan]), /^Error: standalone-state-root-invalid$/u);
  assert.throws(() => checkStandalonePlacement(settings, "service-state", [lan]), /^Error: standalone-state-root-invalid$/u);
  for (const stateDirectory of [outside, root, join(stateRoot, "..", "elsewhere")]) {
    assert.throws(() => checkStandalonePlacement({ ...settings, stateDirectory }, stateRoot, [lan]), /^Error: notification-state-path-outside-root$/u, stateDirectory);
  }
  await symlink(outside, join(stateRoot, "escape"), "junction");
  assert.throws(() => checkStandalonePlacement({ ...settings, stateDirectory: join(stateRoot, "escape", "notifications") }, stateRoot, [lan]),
    /^Error: notification-state-path-outside-root$/u);
}));

void test("an occupied standalone port fails with its reason and releases the account lock", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async () => sandbox(async (root) => {
  const occupant = createServer();
  await new Promise<void>((resolve) => occupant.listen(0, "127.0.0.1", resolve));
  try {
    const address = occupant.address();
    assert.ok(address !== null && typeof address === "object");
    const lockPath = join(root, "lock", "notification-lock.db");
    const settings = { ...config(join(root, "notifications")), port: address.port };
    await assert.rejects(startStandaloneNotificationWorker(settings, { lockPath, publish: () => Promise.resolve({ accepted: false, status: "network" } as const) }),
      /^Error: notification-port-in-use$/u);
    const worker = await startNotificationWorker({ ...settings, port: 0 }, { lockPath, publish: () => Promise.resolve({ accepted: false, status: "network" } as const) });
    await worker.close();
  } finally { await new Promise<void>((resolve) => occupant.close(() => resolve())); }
}));
