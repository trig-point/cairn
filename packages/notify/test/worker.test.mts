import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, symlink } from "node:fs/promises";
import test from "node:test";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { configSchema } from "@cairn/contract/config";
import { localNotificationConfig } from "../src/worker.ts";
import { config, sandbox } from "./support.mts";

void test("worker names missing, malformed, wrong-host, port and governed-state configuration failures", async () => sandbox(async (root) => {
  const raw = buildHostInstallConfig({ nodeId: "notification-host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test",
    tunnelName: "test", reviewResearchHostNodeId: "notification-host", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "unused" });
  const plane = configSchema.parse(raw);
  assert.throws(() => localNotificationConfig(plane), /notifications-not-configured/u);
  assert.throws(() => localNotificationConfig(configSchema.parse({ ...raw, notifications: {} })), /invalid-notification-config/u);
  const notifications = { ...config(join(root, "notifications")), bindHost: "10.0.0.208", port: 8791 };
  const configured = { ...plane, notifications: { kind: "configured" as const, config: notifications } };
  assert.equal(localNotificationConfig(configured), notifications);
  assert.throws(() => localNotificationConfig({ ...configured, daemon: { ...plane.daemon, nodeId: "other-host" } }), /notification-host-mismatch/u);
  assert.throws(() => localNotificationConfig({ ...configured, sidecar: { ...plane.sidecar, port: notifications.port } }), /notification-port-conflict/u);
  assert.throws(() => localNotificationConfig({ ...configured, sidecar: { ...plane.sidecar,
    fleet: { machines: [], uplink: { bindHost: "127.0.0.1", port: notifications.port } } } }), /notification-port-conflict/u);
  for (const stateDirectory of [plane.paths.corpusRoot, join(plane.paths.corpusRoot, "nested"), join(plane.paths.corpusRoot, "..cache"), root]) {
    assert.throws(() => localNotificationConfig({ ...configured, notifications: { kind: "configured", config: { ...notifications, stateDirectory } } }), /notification-state-path-conflict/u);
  }
  await mkdir(plane.paths.corpusRoot, { recursive: true });
  const alias = join(root, "state-alias");
  await symlink(plane.paths.corpusRoot, alias, "junction");
  assert.throws(() => localNotificationConfig({ ...configured, notifications: { kind: "configured", config: { ...notifications, stateDirectory: join(alias, "new") } } }), /notification-state-path-conflict/u);
}));
