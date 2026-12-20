import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configSchema, loadConfig, notificationConfigSchema, readNotificationConfig, SecretValue, standaloneNotificationConfigSchema } from "../src/config.ts";
import { serializeConfig } from "../src/config-writer.ts";
import { buildHostInstallConfig } from "../src/install-config.ts";

function notificationInput() {
  return { hostNodeId: "host", bindHost: "10.0.0.208", port: 8791,
    ntfy: { serverUrl: "https://ntfy.example.test", topic: "glasses", token: randomBytes(32).toString("hex") },
    sources: { email: randomBytes(32).toString("hex") }, stateDirectory: join(tmpdir(), "notification-state") };
}

void test("notification config independently requires private LAN, HTTPS origin, valid topic, distinct credentials and an absolute state path", () => {
  const valid = notificationInput();
  const mutations = [null, {}, { ...valid, bindHost: "127.0.0.1" }, { ...valid, bindHost: "0.0.0.0" }, { ...valid, bindHost: "8.8.8.8" },
    { ...valid, port: 0 }, { ...valid, stateDirectory: "relative" }, { ...valid, unknown: true },
    { ...valid, ntfy: { ...valid.ntfy, serverUrl: "http://ntfy.example.test" } },
    { ...valid, ntfy: { ...valid.ntfy, serverUrl: "not a URL" } },
    { ...valid, ntfy: { ...valid.ntfy, topic: "glasses/other" } },
    { ...valid, ntfy: { ...valid.ntfy, serverUrl: "https://ntfy.example.test/path" } },
    { ...valid, sources: { email: valid.ntfy.token } }, { ...valid, sources: { email: "short" } }];
  for (const mutation of mutations) assert.equal(readNotificationConfig(mutation).kind, "invalid");
  const reading = readNotificationConfig(valid);
  assert.equal(reading.kind, "configured");
  if (reading.kind === "configured") {
    assert.ok(reading.config.ntfy.token instanceof SecretValue);
    assert.ok(!JSON.stringify(reading).includes(valid.ntfy.token));
    assert.ok(!JSON.stringify(reading).includes(valid.sources.email));
  }
  assert.equal(notificationConfigSchema.safeParse(valid).success, true);
  for (const path of ["hostNodeId", "bindHost", "port", "stateDirectory", "ntfy.serverUrl", "ntfy.topic", "ntfy.token", "sources.email"]) {
    const missing = structuredClone(valid) as Record<string, unknown>;
    const parts = path.split(".");
    const parent = parts.length === 1 ? missing : missing[parts[0]!] as Record<string, unknown>;
    delete parent[parts.at(-1)!];
    assert.equal(readNotificationConfig(missing).kind, "invalid", path);
  }
});

void test("the standalone schema takes the plane block's settings without hostNodeId and refuses the same invalid settings", () => {
  const { hostNodeId, ...standalone } = notificationInput();
  assert.equal(standaloneNotificationConfigSchema.safeParse(standalone).success, true);
  assert.equal(standaloneNotificationConfigSchema.safeParse({ ...standalone, hostNodeId }).success, false);
  assert.equal(notificationConfigSchema.safeParse(standalone).success, false);
  const changes = [{ bindHost: "127.0.0.1" }, { port: 0 }, { stateDirectory: "relative" }, { unknown: true }, { sources: { email: "short" } },
    { sources: { email: standalone.ntfy.token } }, { sources: { email: standalone.sources.email, unknown: standalone.sources.email } }];
  for (const change of changes) {
    assert.equal(standaloneNotificationConfigSchema.safeParse({ ...standalone, ...change }).success, false, JSON.stringify(Object.keys(change)));
    assert.equal(notificationConfigSchema.safeParse({ ...standalone, ...change, hostNodeId }).success, false, JSON.stringify(Object.keys(change)));
  }
});

void test("missing or malformed notification block never prevents shared plane config loading; the writer refuses malformed new config", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-notification-config-"));
  try {
    const raw = buildHostInstallConfig({ nodeId: "host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test",
      tunnelName: "cairn", reviewResearchHostNodeId: "host", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
    const path = join(root, "config.json");
    await writeFile(path, JSON.stringify(raw));
    assert.equal((await loadConfig({ configPath: path })).notifications, undefined);
    const credential = randomBytes(32).toString("hex");
    const invalid = { ...raw, notifications: { ntfy: { token: credential }, sources: { email: credential } } };
    await writeFile(path, JSON.stringify(invalid));
    const loaded = await loadConfig({ configPath: path });
    assert.equal(loaded.notifications?.kind, "invalid");
    if (loaded.notifications?.kind === "invalid") assert.equal(loaded.notifications.reason, "invalid-notification-config");
    assert.ok(!JSON.stringify(loaded).includes(credential));
    assert.throws(() => serializeConfig(invalid, path), /invalid-notification-config/u);
    const valid = { ...raw, notifications: notificationInput() };
    assert.equal(configSchema.parse(valid).notifications?.kind, "configured");
    assert.ok(serializeConfig(valid, path).includes('"notifications"'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
