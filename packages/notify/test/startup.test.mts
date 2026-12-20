import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { NOTIFICATION_TEST_HANG_CEILING, assertOwnerOnlyMode, sandbox } from "./support.mts";

async function invalidStartup(root: string): Promise<string> {
  const configHome = join(root, "config");
  await mkdir(join(configHome, "cairn"), { recursive: true });
  const config = buildHostInstallConfig({ nodeId: "notification-host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test",
    tunnelName: "test", reviewResearchHostNodeId: "notification-host", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "unused" });
  config.notifications = { private: "must-not-appear" };
  await writeFile(join(configHome, "cairn", "config.json"), JSON.stringify(config), { mode: 0o600 });
  const path = join(root, "notify-startup.log");
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/bin.js", import.meta.url)), "--startup-log", path], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: join(root, "state") }, stdio: "ignore",
    windowsHide: true,
  });
  const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(exit, 1);
  return path;
}

void test("malformed notification config records its named startup reason before worker logging exists", { timeout: NOTIFICATION_TEST_HANG_CEILING }, async (context) => sandbox(async (root) => {
  const path = await invalidStartup(root);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { decision: "invalid-notification-config", attempt: 0, status: "failed" });
  await assertOwnerOnlyMode(context, path);
}));
